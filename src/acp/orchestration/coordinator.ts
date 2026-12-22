import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, realpath } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { join, resolve } from "node:path";
import type { Profile, RequestRecord, RuntimeHandle, RuntimePort, RuntimeStatus, RuntimeTerminal, RuntimeTurn, StringsResponse, TurnUsage, UsageBreakdown, UsageCost, WorkerKind, WorkerRecord, WorktreeIdentity, NativeSessionDescription, SessionOrigin } from "../domain/types.js";
import { failure, StringsError } from "../domain/errors.js";
import { ACP_DEFAULTS, defaultProfile, loadProfiles } from "../domain/config.js";
import { withTimeout } from "../../util/async.ts";
import { errorMessage } from "../../util/text.ts";
import { requireCwdUnowned, requireIsolatedWriter, requireWriterUnowned } from "../domain/worktree.js";
import { acceptanceContract, parseAcceptanceReport, roleContract, WORKER_CONTRACT } from "../domain/roles.js";
import { AcpxRuntimePort } from "../runtime/acpx-runtime.js";
import { fallbackModelOptions, optionIds } from "../model-catalog.js";
import { StateStore, type SessionProvenance, type StoredWorker } from "../persistence/state-store.js";
import { Claims, nativeTurnClaim, sessionClaim, writerClaims, type Claim } from "../persistence/claims.js";
import { coordinatorHome, describeOwner, legacyStateDir, processStateDir, stateDirHolder } from "../persistence/home.js";

const NAME = /^[a-z][a-z0-9-]{0,47}$/;
const STALL_THRESHOLD = 4;
const DRAIN_PUMP_TURNS = 2;

interface CoordinatorTerminal {
  status: "failed";
  code: string;
  message: string;
}

type Action = Record<string, unknown> & { action: string };
type TimedRequest = RequestRecord & { grantMs: number; deadlineAt: number };

/** claims: the machine-wide claims this worker holds (its writer cwd, its native session), released when it closes. */
interface LiveWorker { record: WorkerRecord; runtime: RuntimePort; claims?: string[]; turn?: RuntimeTurn; pending?: { requestId: string }; deadline?: NodeJS.Timeout; timeoutCleanup?: Promise<boolean>; stopObservation?: () => void }
type RuntimeFactory = (cwd: string, stateDir: string, profile: Profile, origin?: SessionOrigin) => RuntimePort;
const ownedSessionKey = (session: SessionProvenance) => JSON.stringify([session.agent, session.profileName, session.role, session.cwd, session.sessionId]);
const nativeSessionKey = (agent: string, native: NativeSessionDescription) => JSON.stringify([agent.toLowerCase(), native.scope, native.id]);
/** The session ID another binding would name: an opened worker's native ID, a created one's agent (else ACP) session ID. */
const boundSessionId = (record: WorkerRecord): string | undefined => record.origin === "opened" ? record.native?.id : record.handle.agentSessionId ?? record.handle.backendSessionId;
/** The codes a claim fails with when another live process holds it. */
const HELD_ELSEWHERE = new Set(["WRITER_CWD_OWNED", "WRITER_WORKTREE_OWNED", "SESSION_IN_USE"]);
/** In-process tail gates complement the machine-wide native-turn claim. */
const nativeTurnQueues = new Map<string, Promise<void>>();

const workerClaims = (record: WorkerRecord): Claim[] => {
  // Opened Amp sessions are shared observations; only an active turn takes the short-lived
  // native-turn claim. Created sessions remain exclusively owned for resume/identity safety.
  const session = record.origin === "opened" && record.profile.agent.toLowerCase() === "amp" ? undefined : boundSessionId(record);
  return [...(record.role === "writer" ? writerClaims(record.cwd, record.worktree) : []), ...(session ? [sessionClaim(record.profile.agent, session)] : [])];
};

export function resumeIdentityMatches(provenance: SessionProvenance, profile: Profile, cwd: string, profileName: string): boolean {
  return provenance.agent === profile.agent && provenance.role === profile.role && provenance.cwd === cwd && provenance.profileName === profileName;
}

export interface CoordinatorOptions {
  /**
   * The Coordinator home shared by every Pi process: <home>/proc/<pid>-<token> is this process's
   * state dir, <home>/locks its machine-wide claims, <home>/state.json the legacy single state.
   * Default <agentDir>/pi-strings.
   */
  home?: string;
  /** Exactly this state dir instead of the process's own. Without a home, its claims live in <stateDir>/locks and there is no legacy state. */
  stateDir?: string;
  runtimeFactory?: RuntimeFactory;
  profiles?: Record<string, Profile>;
}

export class Coordinator {
  private readonly workers = new Map<string, LiveWorker>();
  private readonly requests = new Map<string, RequestRecord>();
  /** The same records by worker, in send order, so snapshot() reads one worker without scanning every request. */
  private readonly requestsByWorker = new Map<string, RequestRecord[]>();
  private readonly sessions = new Map<string, SessionProvenance>();
  private readonly completions = new Map<string, Promise<void>>();
  private readonly terminalSignals = new Set<string>();
  private profiles: Record<string, Profile> | undefined;
  /** This Coordinator's own state dir. One live process at a time can hold it. */
  readonly stateDir: string;
  /** The single state dir from before per-process state, adopted from like a dead process's dir. */
  private readonly legacyDir: string | undefined;
  private readonly claims: Claims;
  private readonly stateStore: StateStore;
  private readonly runtimeFactory: RuntimeFactory;
  private initializePromise?: Promise<void>;
  private initialized = false;
  private shuttingDown = false;
  private persistenceEnabled = true;
  private actionTail: Promise<void> = Promise.resolve();

  constructor(private readonly parentCwd: string, options: CoordinatorOptions = {}) {
    const home = options.home ?? (options.stateDir ? undefined : coordinatorHome());
    this.stateDir = options.stateDir ?? processStateDir(home!);
    this.legacyDir = options.home ?? (options.stateDir ? undefined : legacyStateDir());
    this.claims = new Claims(join(home ?? this.stateDir, "locks"), this.stateDir);
    this.stateStore = new StateStore(this.stateDir);
    this.runtimeFactory = options.runtimeFactory ?? ((cwd, stateDir, profile, origin) => new AcpxRuntimePort(cwd, stateDir, profile, origin));
    this.profiles = options.profiles;
  }

  execute(input: Action): Promise<StringsResponse> {
    if (this.shuttingDown) return Promise.resolve(failure(input.action, new StringsError("COORDINATOR_SHUTTING_DOWN", "The coordinator is shutting down.")));
    if (input.action === "wait" || input.action === "list" || input.action === "result") {
      return this.executeAction(input);
    }
    const result = this.actionTail.then(() => {
      if (this.shuttingDown) return failure(input.action, new StringsError("COORDINATOR_SHUTTING_DOWN", "The coordinator is shutting down."));
      return this.executeAction(input);
    });
    this.actionTail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async executeAction(input: Action): Promise<StringsResponse> {
    try {
      await this.initialize();
      switch (input.action) {
        case "list": return this.list(input);
        case "status": return await this.status(input);
        case "spawn": return await this.spawn(input);
        case "send": return await this.send(input);
        case "renew": return await this.renew(input);
        case "wait": return await this.wait(input);
        case "result": return this.result(input);
        case "cancel": return await this.cancel(input);
        case "close": return await this.close(input);
        case "resume": return await this.resume(input);
        case "adopt": return await this.adopt(input);
        default: throw new StringsError("ACTION_INVALID", `Unknown strings action: ${input.action}`);
      }
    } catch (error) { return failure(input.action, error); }
  }

  private async getProfiles(): Promise<Record<string, Profile>> { return this.profiles ??= await loadProfiles(this.parentCwd); }

  private async admitWriter(profile: Profile, cwd: string): Promise<WorktreeIdentity | undefined> {
    if (profile.role !== "writer") return undefined;
    const isolation = profile.isolation ?? "shared";
    const peers = [...this.workers.values()].map(worker => worker.record);
    if (isolation === "worktree") {
      const worktree = await requireIsolatedWriter(cwd, this.parentCwd);
      requireWriterUnowned(peers, worktree);
      return worktree;
    }
    requireCwdUnowned(peers, cwd);
    return undefined;
  }

  private decoratePrompt(profile: Profile, prompt: string): string {
    const kind: WorkerKind = profile.kind ?? "free";
    return prompt + WORKER_CONTRACT + roleContract(kind) + acceptanceContract(kind);
  }

  private initialize(): Promise<void> {
    return this.initializePromise ??= this.initializeState();
  }

  private async initializeState(): Promise<void> {
    await this.stateStore.acquire();
    const [state, profiles] = await Promise.all([this.stateStore.load(), this.getProfiles()]);
    for (const session of state.sessions ?? []) this.sessions.set(ownedSessionKey(session), session);
    for (const request of state.requests) {
      if (request.status === "running") {
        request.status = "failed";
        request.finishedAt = new Date().toISOString();
        request.failure = { code: "PARENT_PROCESS_LOST", message: "Pi exited before this request reached a terminal result.", retryable: request.delivery === undefined };
        if (request.delivery !== undefined) request.delivery = "unknown";
      }
      this.addRequest(request);
    }
    for (const stored of state.workers) {
      const opened = stored.origin === "opened";
      const configuredProfile = opened ? undefined : profiles[stored.profileName];
      const direct = stored.profileName.startsWith("direct:") && stored.handle.agent ? directProfile(stored.handle.agent, stored.role, stored.tools) : undefined;
      const baseProfile = configuredProfile ?? direct ?? defaultProfile(stored.handle.agent ?? "unavailable", stored.role);
      const restoredProfile: Profile = stored.handle.agent && stored.handle.agent !== baseProfile.agent ? { ...baseProfile, agent: stored.handle.agent } : baseProfile;
      const profile: Profile = stored.model ? { ...restoredProfile, model: stored.model } : restoredProfile;
      const wasActive = stored.status === "running" || stored.status === "spawning" || stored.status === "closing" || stored.activeRequestId !== undefined;
      const status = wasActive ? "failed" : stored.status;
      const record: WorkerRecord = { ...stored, origin: stored.origin ?? "created", profile, role: profile.role, status };
      delete record.activeRequestId;
      if (record.role === "writer") {
        if (record.worktree) requireWriterUnowned([...this.workers.values()].map(worker => worker.record), record.worktree);
        else requireCwdUnowned([...this.workers.values()].map(worker => worker.record), record.cwd);
      }
      // Another live process may hold its cwd or session meanwhile: then it is never reconnected here.
      const claims = await this.claimRestored(record);
      if (!claims) record.status = "failed";
      const runtime = this.runtimeFactory(record.cwd, this.stateDir, profile, record.origin);
      if (!claims) { /* failed above */ } else if (opened) {
        if (!record.native || !runtime.openSession || !runtime.describeNativeSession || !runtime.disconnect) {
          record.status = "failed";
        } else if (!wasActive && record.status === "idle") {
          try {
            const native = await runtime.describeNativeSession(profile.agent, record.native.id, {
              cwd: record.native.cwd,
              executionEnvironment: record.native.executionEnvironment,
            });
            this.requireSameNative(record.native, native);
            record.handle = await runtime.openSession({ name: record.name, agent: profile.agent, native, handle: record.handle });
            record.native = native;
          } catch { record.status = "failed"; }
        }
      } else if (!resumeIdentityMatches({ sessionId: stored.handle.backendSessionId ?? stored.handle.agentSessionId ?? "", agent: stored.handle.agent ?? profile.agent, role: stored.role, cwd: stored.cwd, profileName: stored.profileName }, profile, record.cwd, record.profileName)) {
        record.status = "failed";
      } else if (!configuredProfile && !direct) {
        record.status = "failed";
      } else if (!wasActive && (record.status === "idle" || record.status === "failed")) {
        const resumeSessionId = record.handle.backendSessionId ?? record.handle.agentSessionId;
        if (resumeSessionId) {
          try {
            const reconnected = await runtime.ensureSession({ name: record.name, agent: profile.agent, cwd: record.cwd, profile, resumeSessionId });
            const oldSession = record.handle.backendSessionId ?? record.handle.agentSessionId;
            const newSession = reconnected.backendSessionId ?? reconnected.agentSessionId;
            if (oldSession && newSession && oldSession !== newSession) throw new StringsError("SESSION_IDENTITY_CHANGED", `Worker ${record.name} resumed with a different session identity.`);
            record.handle = { ...record.handle, ...reconnected, agent: profile.agent, role: profile.role, profileName: record.profileName, cwd: record.cwd };
            record.status = "idle";
          } catch { record.status = "failed"; }
        }
      }
      const sessionId = record.handle.backendSessionId ?? record.handle.agentSessionId;
      if (sessionId && !opened) {
        const provenance = { sessionId, agent: profile.agent, profileName: record.profileName, role: profile.role, cwd: record.cwd };
        this.sessions.set(ownedSessionKey(provenance), provenance);
      }
      this.workers.set(record.name, { record, runtime, ...(claims ? { claims } : {}) });
    }
    await this.persist();
    this.initialized = true;
  }

  /**
   * A restored worker's claims. Held by another live process: undefined, and the worker fails.
   * Anything else (a claim mutex still busy, an I/O error) is retried once before it fails.
   */
  private async claimRestored(record: WorkerRecord): Promise<string[] | undefined> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.claims.acquireAll(workerClaims(record)); }
      catch (error) {
        const heldElsewhere = error instanceof StringsError && HELD_ELSEWHERE.has(error.code);
        if (heldElsewhere || attempt > 0) return undefined;
      }
    }
  }

  private addRequest(request: RequestRecord): void {
    this.requests.set(request.id, request);
    const byWorker = this.requestsByWorker.get(request.workerName);
    if (byWorker) byWorker.push(request); else this.requestsByWorker.set(request.workerName, [request]);
  }

  private persist(): Promise<void> {
    if (!this.persistenceEnabled) return Promise.resolve();
    const workers: StoredWorker[] = [...this.workers.values()].map(({ record }) => {
      const { profile: _profile, ...stored } = record;
      return record.profileName.startsWith("direct:") ? { ...stored, tools: [...record.profile.tools] } : stored;
    });
    return this.stateStore.save(workers, [...this.requests.values()], [...this.sessions.values()]);
  }

  async shutdown(): Promise<void> {
    if (!this.initializePromise || this.shuttingDown) return;
    this.shuttingDown = true;
    const actionTail = this.actionTail;
    await actionTail.catch(() => undefined);
    await this.initializePromise.catch(() => undefined);
    if (this.initialized) {
      for (const worker of this.workers.values()) {
        if (worker.record.origin === "opened") {
          const active = Boolean(worker.turn);
          try { await this.disconnectOpened(worker, "coordinator shutdown"); }
          catch { worker.record.status = "failed"; }
          if (active) worker.record.status = "failed";
          continue;
        }
        if (worker.turn) {
          try { await this.cancelWorker(worker, "coordinator shutdown", false); } catch { /* terminal state is persisted below */ }
        }
        const closed = await settlesWithin(worker.runtime.close(worker.record.handle, "coordinator shutdown", false), worker.record.profile.cancellationGraceMs).catch(() => false);
        if (!closed) worker.record.status = "failed";
      }
      await this.persist();
    }
    this.persistenceEnabled = false;
    await this.claims.releaseAll();
    await this.stateStore.close();
  }

  /**
   * Synchronous read of one worker and its requests, for views that render on every frame.
   * Copies only: no IO, no serialization, no state change. The worker is absent once closed.
   */
  snapshot(name: string): { worker?: WorkerRecord; requests: RequestRecord[] } {
    const live = this.workers.get(name)?.record;
    const worker = live ? { ...live, handle: { ...live.handle }, ...(live.native ? { native: { ...live.native } } : {}) } : undefined;
    const requests = (this.requestsByWorker.get(name) ?? []).map(request => ({ ...request }));
    return { ...(worker ? { worker } : {}), requests };
  }

  private list(input: Action): StringsResponse {
    let records = [...this.workers.values()].map(({ record }) => record);
    let requests = [...this.requests.values()];
    let selected: Set<string> | undefined;
    if (Array.isArray(input.names)) {
      const names = input.names.map((name) => String(name));
      for (const name of names) {
        if (!this.workers.has(name)) throw new StringsError("WORKER_NOT_FOUND", `Unknown worker: ${name}`);
      }
      selected = new Set(names);
      records = records.filter(record => selected!.has(record.name));
      requests = requests.filter(request => selected!.has(request.workerName));
    }
    return { ok: true, action: "list", details: { workers: records.map(record => this.publicWorker(record)), requests: requests.map((r) => ({ ...r })) } };
  }

  private async spawn(input: Action): Promise<StringsResponse> {
    const name = requiredString(input.name, "name");
    const profileNameInput = optionalString(input.profile);
    const agentInput = optionalString(input.agent);
    if (!NAME.test(name)) throw new StringsError("WORKER_NAME_INVALID", `Invalid worker name: ${name}`);
    if (this.workers.has(name)) throw new StringsError("WORKER_EXISTS", `Worker ${name} already exists.`);
    if (input.resumeSessionId !== undefined) throw new StringsError("INPUT_INVALID", "Use sessionId for native opening; resumeSessionId is no longer a public parameter.");
    const nativeId = optionalString(input.sessionId);
    if (nativeId) return this.openNative(input, name, agentInput ?? "pi", nativeId);
    const profiles = await this.getProfiles();
    let profileName: string;
    let configuredProfile: Profile | undefined;
    if (profileNameInput) {
      configuredProfile = profiles[profileNameInput];
      if (!configuredProfile) throw new StringsError("PROFILE_NOT_FOUND", `Unknown profile: ${profileNameInput}`);
      if (agentInput) configuredProfile = { ...configuredProfile, agent: agentInput };
      profileName = profileNameInput;
    } else {
      const agent = agentInput ?? "pi";
      profileName = `direct:${agent}`;
      configuredProfile = directProfile(agent, input.role, input.tools);
    }
    if (!configuredProfile) throw new StringsError("PROFILE_INVALID", `Worker ${name} has no resolved profile.`);
    const requestedModel = optionalModel(input.model);
    if ((input.mode !== undefined || input.title !== undefined) && configuredProfile.agent.toLowerCase() !== "amp") throw new StringsError("INPUT_INVALID", "mode and title are Amp-only.");
    if (input.mode !== undefined && requestedModel !== undefined) throw new StringsError("INPUT_INVALID", "On Amp, model and mode both select the agent mode; pass one.");
    const mode = optionalString(input.mode);
    // A caller's mode decides the agent mode: a profile's Amp model (the same option) gives way to it.
    const { model: _profileModel, ...modeless } = configuredProfile;
    const profile: Profile = requestedModel !== undefined ? { ...configuredProfile, model: requestedModel } : mode ? modeless : configuredProfile;
    const cwd = await realpath(typeof input.cwd === "string" ? input.cwd : this.parentCwd);
    const worktree = await this.admitWriter(profile, cwd);
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const claims = await this.claims.acquireAll(profile.role === "writer" ? writerClaims(cwd, worktree) : []);
    try {
      const runtime = this.runtimeFactory(cwd, this.stateDir, profile);
      const executionEnvironment = optionalString(input.executionEnvironment);
      const title = optionalString(input.title);
      let handle: RuntimeHandle | undefined;
      try {
        handle = await runtime.ensureSession({ name, agent: profile.agent, cwd, profile, ...(executionEnvironment ? { executionEnvironment } : {}), ...(mode ? { mode } : {}), ...(title ? { title } : {}) });
        if (profile.model) await this.requireSelectedModel(runtime, handle, profile.model, profile.agent);
      } catch (error) {
        if (handle) await runtime.close(handle, "model selection failed", true).catch(() => undefined);
        if (profile.model && isRequestedModelUnsupported(error)) {
          throw new StringsError("MODEL_UNAVAILABLE", `Requested model ${profile.model} is not available for this worker.`);
        }
        throw error;
      }
      if (!handle) throw new StringsError("SESSION_INIT_FAILED", `Worker ${name} did not return a runtime session handle.`);
      const now = new Date().toISOString();
      const record: WorkerRecord = { origin: "created", name, profileName, profile, role: profile.role, ...(profile.model ? { model: profile.model } : {}), ...(mode ? { mode } : {}), status: "idle", cwd, ...(worktree ? { worktree } : {}), handle: { ...handle, agent: profile.agent, profileName, role: profile.role, cwd }, createdAt: now, updatedAt: now };
      claims.push(...await this.claimSession(record, runtime));
      const sessionId = record.handle.backendSessionId ?? record.handle.agentSessionId;
      if (sessionId) {
        const provenance = { sessionId, agent: profile.agent, profileName, role: profile.role, cwd };
        this.sessions.set(ownedSessionKey(provenance), provenance);
      }
      this.workers.set(name, { record, runtime, claims });
    } catch (error) { await this.claims.release(claims); throw error; }
    await this.persist();
    return { ok: true, action: "spawn", details: this.publicWorker(this.getWorker(name).record) };
  }

  /** Claim a created worker's session once its handle names it. Held elsewhere: the new handle is closed, never discarded. */
  private async claimSession(record: WorkerRecord, runtime: RuntimePort): Promise<string[]> {
    const session = boundSessionId(record);
    if (!session) return [];
    try { return await this.claims.acquireAll([sessionClaim(record.profile.agent, session)]); }
    catch (error) { await runtime.close(record.handle, "session held elsewhere", false).catch(() => undefined); throw error; }
  }

  private requireSameNative(expected: NativeSessionDescription, actual: NativeSessionDescription): void {
    if (expected.id !== actual.id || expected.scope !== actual.scope || expected.cwd !== actual.cwd || expected.executionEnvironment !== actual.executionEnvironment || expected.model !== actual.model) {
      throw new StringsError("SESSION_IDENTITY_CHANGED", "Native identity, storage/account scope, workspace, or executor changed.");
    }
  }

  private async openNative(input: Action, name: string, agent: string, sessionId: string): Promise<StringsResponse> {
    const executionEnvironment = optionalString(input.executionEnvironment);
    for (const key of ["profile", "role", "tools", "model", "thinking", "mode", "title"]) {
      if (input[key] !== undefined) throw new StringsError("OPEN_OVERRIDE_FORBIDDEN", `Opening preserves native settings; ${key} is creation-only.`);
    }
    if (executionEnvironment && agent.toLowerCase() !== "amp") {
      throw new StringsError("OPEN_OVERRIDE_FORBIDDEN", "Only Amp accepts an execution environment hint while opening a native ID.");
    }
    const profile = directProfile(agent, "read-only", undefined);
    const runtime = this.runtimeFactory(this.parentCwd, this.stateDir, profile, "opened");
    if (!runtime.describeNativeSession || !runtime.openSession || !runtime.disconnect) throw new StringsError("NATIVE_OPEN_UNSUPPORTED", "The adapter cannot yet verify native opening and disconnect.");
    const native = await runtime.describeNativeSession(agent, sessionId, {
      ...(typeof input.cwd === "string" ? { cwd: await realpath(requiredString(input.cwd, "cwd")) } : {}),
      ...(executionEnvironment ? { executionEnvironment } : {}),
    });
    if (native.id !== sessionId) throw new StringsError("SESSION_IDENTITY_CHANGED", "Adapter returned a different native ID.");
    if (agent.toLowerCase() === "amp" && native.executionEnvironment !== "local" && native.executionEnvironment !== "orb") {
      throw new StringsError("NATIVE_OPEN_UNSUPPORTED", "Amp could not establish the native thread executor; provide a provider lookup with executor metadata.");
    }
    if (input.cwd !== undefined && await realpath(requiredString(input.cwd, "cwd")) !== native.cwd) throw new StringsError("SESSION_WORKSPACE_MISMATCH", "cwd does not match the native workspace.");
    if (agent.toLowerCase() !== "amp") {
      for (const worker of this.workers.values()) {
        const duplicate = worker.record.native
          ? nativeSessionKey(worker.record.profile.agent, worker.record.native) === nativeSessionKey(agent, native)
          : worker.record.profile.agent.toLowerCase() === agent.toLowerCase() && (worker.record.handle.agentSessionId ?? worker.record.handle.backendSessionId) === sessionId;
        if (duplicate) throw new StringsError("SESSION_IN_USE", `Native session is already bound to ${worker.record.name}.`);
      }
    }
    const claims = agent.toLowerCase() === "amp" ? [] : await this.claims.acquireAll([sessionClaim(agent, native.id)]);
    try {
      const handle = await runtime.openSession({ name, agent, native });
      if (handle.agentSessionId !== sessionId) {
        await runtime.disconnect(handle);
        throw new StringsError("SESSION_IDENTITY_CHANGED", "Runtime did not verify the requested native ID.");
      }
      const now = new Date().toISOString();
      const record: WorkerRecord = { origin: "opened", native, name, profileName: `direct:${agent}`, profile,
        role: "read-only", status: "idle", cwd: native.cwd,
        handle: { ...handle, agent, cwd: native.cwd }, createdAt: now, updatedAt: now };
      this.workers.set(name, { record, runtime, claims });
    } catch (error) { await this.claims.release(claims); throw error; }
    const record = this.getWorker(name).record;
    await this.persist();
    return { ok: true, action: "spawn", details: this.publicWorker(record) };
  }

  /**
   * Internal owned reconnect (not an op_* action): reopen a session this Coordinator created and
   * then closed without discarding it, under the same worker name. Requires coordinator-owned
   * provenance and adapter support for session/resume or session/load; never creates a new session.
   */
  private async resume(input: Action): Promise<StringsResponse> {
    const name = requiredString(input.name, "name");
    if (!NAME.test(name)) throw new StringsError("WORKER_NAME_INVALID", `Invalid worker name: ${name}`);
    if (this.workers.has(name)) throw new StringsError("WORKER_EXISTS", `Worker ${name} already exists.`);
    const agent = requiredString(input.agent, "agent");
    const sessionId = requiredString(input.sessionId, "sessionId");
    const cwd = await realpath(requiredString(input.cwd, "cwd"));
    const profileName = `direct:${agent}`;
    const base = directProfile(agent, input.role, input.tools);
    const model = optionalModel(input.model);
    const profile: Profile = model === undefined ? base : { ...base, model };
    if (!this.sessions.has(ownedSessionKey({ sessionId, agent, profileName, role: profile.role, cwd }))) {
      throw new StringsError("RESUME_PROVENANCE_UNKNOWN", `This coordinator has no record of creating session ${sessionId} for ${agent} in ${cwd}; only an owned session can be resumed.`);
    }
    const worktree = await this.admitWriter(profile, cwd);
    const runtime = this.runtimeFactory(cwd, this.stateDir, profile);
    if (!runtime.resumeSession) throw new StringsError("RESUME_UNSUPPORTED", "The worker runtime cannot resume a created session.");
    const claims = await this.claims.acquireAll(profile.role === "writer" ? writerClaims(cwd, worktree) : []);
    try {
      const handle = await runtime.resumeSession({ name, agent, cwd, profile, sessionId });
      if ((handle.backendSessionId ?? handle.agentSessionId) !== sessionId) {
        await runtime.close(handle, "resume identity changed", false).catch(() => undefined);
        throw new StringsError("SESSION_IDENTITY_CHANGED", `Worker ${name} resumed with a different session identity.`);
      }
      const now = new Date().toISOString();
      const record: WorkerRecord = { origin: "created", name, profileName, profile, role: profile.role, ...(profile.model ? { model: profile.model } : {}), status: "idle", cwd, ...(worktree ? { worktree } : {}), handle: { ...handle, agent, profileName, role: profile.role, cwd }, createdAt: now, updatedAt: now };
      claims.push(...await this.claimSession(record, runtime));
      this.workers.set(name, { record, runtime, claims });
    } catch (error) { await this.claims.release(claims); throw error; }
    const record = this.getWorker(name).record;
    await this.persist();
    return { ok: true, action: "resume", details: this.publicWorker(record) };
  }

  /**
   * Internal (not an op_* action): take over what a worker left in another process's state dir,
   * so this Coordinator can resume or reopen it. Each Pi process has its own state dir; a parked
   * run may come back in a different process. The other dir is only read, never locked or changed:
   * the created session's provenance and the runtime's saved session record are copied here.
   * Refused while the other dir's process is alive and still holds the worker. With no stateDir,
   * the legacy single state dir is the source. Nothing to take over is not an error.
   */
  private async adopt(input: Action): Promise<StringsResponse> {
    const name = requiredString(input.name, "name");
    const from = typeof input.stateDir === "string" ? resolve(input.stateDir) : this.legacyDir;
    const none = { ok: true as const, action: "adopt", details: { adopted: false } };
    if (!from || from === resolve(this.stateDir) || this.workers.has(name)) return none;
    const sessionId = optionalString(input.sessionId);
    let state: Awaited<ReturnType<typeof StateStore.peek>>;
    try { state = await StateStore.peek(from); }
    catch (error) {
      // Only a created session's provenance is taken from the dir; an opened run's native session is claimed when it reopens.
      if (!sessionId && error instanceof StringsError && error.code === "STATE_CORRUPT") return none;
      throw error;
    }
    if (!state) return none;
    const stored = state.workers.find(worker => worker.name === name);
    if (stored && stored.status !== "closed") {
      const holder = await stateDirHolder(from);
      if (holder.live) throw new StringsError("RUN_OWNED_ELSEWHERE", `Worker ${name} is still held by ${describeOwner(holder.owner)} (its Coordinator state: ${from}).`);
    }
    const agent = optionalString(input.agent);
    const imported = sessionId ? state.sessions.filter(session => session.sessionId === sessionId && (!agent || session.agent === agent)) : [];
    for (const session of imported) this.sessions.set(ownedSessionKey(session), session);
    if (imported.length) {
      const runtime = this.runtimeFactory(imported[0]!.cwd, this.stateDir, directProfile(imported[0]!.agent, imported[0]!.role, undefined));
      await runtime.adoptSession?.({ name, fromStateDir: from });
      await this.persist();
    }
    return { ok: true, action: "adopt", details: { adopted: true, from, sessions: imported.length } };
  }

  /** Move only this request's deadline, never send another prompt or take over a later turn. */
  private async renew(input: Action): Promise<StringsResponse> {
    const worker = this.getWorker(requiredString(input.name, "name"));
    const requestId = requiredString(input.requestId, "requestId");
    const request = this.requests.get(requestId);
    const now = Date.now();
    if (worker.record.activeRequestId !== requestId || request?.status !== "running" || this.terminalSignals.has(requestId)
        || request.cancellationRequestedAt || !request.deadlineAt || now >= request.deadlineAt)
      throw new StringsError("WORKER_NOT_RUNNING", "This turn has no active deadline to renew.");
    const grantMs = optionalPositive(input.requestTimeoutMs, worker.record.profile.timeoutMs);
    if (now + grantMs <= request.deadlineAt)
      throw new StringsError("INPUT_INVALID", "renew must move the deadline later. timeoutMs counts from now.");
    request.grantMs = grantMs;
    request.deadlineAt = now + grantMs;
    await this.persist();
    return { ok: true, action: "renew", details: { requestId, deadlineAt: request.deadlineAt } };
  }

  private async send(input: Action): Promise<StringsResponse> {
    const worker = this.getWorker(requiredString(input.name, "name"));
    if (worker.record.status !== "idle") throw new StringsError("WORKER_BUSY", `Worker ${worker.record.name} is ${worker.record.status}.`);
    if (worker.record.role === "writer") this.revalidateWriter(worker);
    const opened = worker.record.origin === "opened";
    const prompt = opened ? requiredPrompt(input.prompt) : requiredString(input.prompt, "prompt");
    if (opened) {
      if (input.model !== undefined || input.predecessorRequestId !== undefined) throw new StringsError("OPEN_OVERRIDE_FORBIDDEN", "Opened sessions do not accept model overrides or automatic reassignment.");
      const native = await worker.runtime.describeNativeSession!(worker.record.profile.agent, worker.record.native!.id, {
        cwd: worker.record.native!.cwd,
        executionEnvironment: worker.record.native!.executionEnvironment,
      });
      this.requireSameNative(worker.record.native!, native);
    }
    if (input.model !== undefined && worker.record.mode !== undefined) throw new StringsError("INPUT_INVALID", "On Amp, model and mode both select the agent mode; this worker keeps the mode it was created with.");
    const requestedModel = opened ? undefined : input.model === undefined ? worker.record.profile.model : optionalModel(input.model);
    if (requestedModel) await this.requireSelectedModel(worker.runtime, worker.record.handle, requestedModel, worker.record.profile.agent);
    const timeoutMs = optionalPositive(input.requestTimeoutMs, worker.record.profile.timeoutMs);
    const requestId = `req_${randomUUID()}`;
    const requestDir = join(this.stateDir, "requests");
    await mkdir(requestDir, { recursive: true, mode: 0o700 });
    await chmod(requestDir, 0o700);
    const eventPath = join(requestDir, `${requestId}.ndjson`);
    const predecessorRequestId = typeof input.predecessorRequestId === "string" ? input.predecessorRequestId : undefined;
    const predecessor = predecessorRequestId ? this.requests.get(predecessorRequestId) : undefined;
    if (predecessorRequestId && !predecessor) throw new StringsError("REQUEST_NOT_FOUND", `Unknown predecessor request: ${predecessorRequestId}`);
    if (predecessor && predecessor.status !== "cancelled" && predecessor.status !== "failed" && predecessor.status !== "timed_out") throw new StringsError("REASSIGNMENT_INVALID", "Only cancelled, failed, or timed-out work can be reassigned.");
    if (predecessor?.supersededBy) throw new StringsError("REASSIGNMENT_INVALID", `Request ${predecessor.id} already has successor ${predecessor.supersededBy}.`);
    if (predecessor && this.workers.has(predecessor.workerName)) throw new StringsError("REASSIGNMENT_INVALID", "Close the predecessor worker before reassigning its work.");
    const lineageId = predecessor?.lineageId ?? `lineage_${randomUUID()}`;
    const attempt = [...this.requests.values()].filter(candidate => candidate.lineageId === lineageId).reduce((highest, candidate) => Math.max(highest, candidate.attempt ?? 0), 0) + 1;
    const record: TimedRequest = { id: requestId, workerName: worker.record.name, status: "running", grantMs: timeoutMs, deadlineAt: Date.now() + timeoutMs, startedAt: new Date().toISOString(), output: "", truncated: false, eventPath, lineageId, attempt, ...(requestedModel ? { requestedModel } : {}), ...(predecessorRequestId ? { predecessorRequestId } : {}) };
    if (predecessor) predecessor.supersededBy = requestId;
    if (opened) record.delivery = "unknown";
    this.addRequest(record);
    worker.record.status = "running";
    worker.record.activeRequestId = requestId;
    worker.record.updatedAt = new Date().toISOString();
    const decorated = opened ? prompt : this.decoratePrompt(worker.record.profile, prompt);
    if (opened && worker.record.profile.agent.toLowerCase() === "amp") {
      // Opened Amp attachments are shared: enqueue the native execution immediately, then let
      // the per-TID gate acquire Amp's short-lived execution lease before starting the ACP turn.
      worker.pending = { requestId };
      const observationEnd = new Promise<void>(resolve => { worker.stopObservation = resolve; });
      const completion = this.runQueuedOpenedRequest(worker, record, prompt);
      this.completions.set(requestId, Promise.race([completion, observationEnd]));
      await this.persist();
      return { ok: true, action: "send", details: { requestId, worker: worker.record.name, status: "queued", lineageId, attempt, session: worker.record.handle.backendSessionId ?? worker.record.handle.agentSessionId, decoratedPromptSuffix: "" } };
    }
    let turn: RuntimeTurn;
    try {
      turn = worker.runtime.startTurn({ handle: worker.record.handle, prompt: decorated, requestId, timeoutMs });
    } catch (error) {
      record.status = "failed";
      record.finishedAt = new Date().toISOString();
      record.failure = { code: "TURN_START_FAILED", message: errorMessage(error), retryable: false };
      worker.record.status = "idle";
      delete worker.record.activeRequestId;
      await this.persist();
      throw error;
    }
    worker.turn = turn;
    void turn.result.then(() => this.terminalSignals.add(requestId), () => this.terminalSignals.add(requestId));
    const observationEnd = new Promise<void>(resolve => { worker.stopObservation = resolve; });
    const completion = this.runRequest(worker, record, turn, prompt, requestedModel);
    this.completions.set(requestId, opened ? Promise.race([completion, observationEnd]) : completion);
    await this.persist();
    return { ok: true, action: "send", details: { requestId, worker: worker.record.name, status: "running", lineageId, attempt, ...(requestedModel ? { requestedModel } : {}), session: worker.record.handle.backendSessionId ?? worker.record.handle.agentSessionId, decoratedPromptSuffix: decorated.slice(prompt.length) } };
  }

  private revalidateWriter(worker: LiveWorker): void {
    const isolation = worker.record.profile.isolation ?? "shared";
    const peers = [...this.workers.values()].map(candidate => candidate.record);
    if (isolation === "worktree") {
      const current = worker.record.worktree;
      if (!current) throw new StringsError("WRITER_ISOLATION_CHANGED", "Writer was spawned without a worktree identity.");
      requireWriterUnowned(peers, current, worker.record.name);
    } else {
      requireCwdUnowned(peers, worker.record.cwd, worker.record.name);
    }
  }

  private nativeTurnKey(worker: LiveWorker): string {
    const native = worker.record.native;
    if (!native) throw new StringsError("SESSION_IDENTITY_CHANGED", `Worker ${worker.record.name} has no native session identity.`);
    return `${worker.record.profile.agent.toLowerCase()}:${native.scope}:${native.id}`;
  }

  /** Run one opened Amp request after every earlier request for the same T-ID has settled. */
  private async withNativeTurn(worker: LiveWorker, request: TimedRequest, task: (remainingMs: number) => Promise<void>): Promise<void> {
    const key = this.nativeTurnKey(worker);
    const previous = nativeTurnQueues.get(key) ?? Promise.resolve();
    let releaseLocal!: () => void;
    const gate = new Promise<void>(resolve => { releaseLocal = resolve; });
    const tail = previous.then(() => gate);
    nativeTurnQueues.set(key, tail);
    try {
      while (request.status === "running") {
        const left = request.deadlineAt - Date.now();
        if (left <= 0) { this.settleQueuedTimeout(worker, request); return; }
        if (await settlesWithin(previous, left)) break;
        // The owner may have renewed the queued request during this wait.
      }
      let claims: string[] | undefined;
      while (request.status === "running") {
        const remaining = request.deadlineAt - Date.now();
        if (remaining <= 0) {
          this.settleQueuedTimeout(worker, request);
          return;
        }
        try {
          claims = await this.claims.acquireAll([nativeTurnClaim(worker.record.profile.agent, worker.record.native!.id)]);
          if (Date.now() >= request.deadlineAt || request.status !== "running") {
            await this.claims.release(claims);
            claims = undefined;
            if (request.status === "running") this.settleQueuedTimeout(worker, request);
            return;
          }
          break;
        } catch (error) {
          if (!(error instanceof StringsError) || error.code !== "SESSION_TURN_BUSY") throw error;
          await sleep(Math.min(100, remaining));
        }
      }
      if (request.status !== "running") return;
      try { await task(Math.max(1, request.deadlineAt - Date.now())); }
      finally { if (claims) await this.claims.release(claims); }
    } finally {
      releaseLocal();
      if (nativeTurnQueues.get(key) === tail) nativeTurnQueues.delete(key);
    }
  }

  private settleQueuedTimeout(worker: LiveWorker, request: RequestRecord): void {
    if (request.status !== "running") return;
    request.status = "timed_out";
    request.finishedAt = new Date().toISOString();
    request.stopReason = "timed_out";
    request.failure = { code: "TURN_TIMEOUT", message: "Coordinator deadline exceeded before the queued native turn started.", retryable: false };
    if (worker.record.status !== "closing" && worker.record.status !== "closed") worker.record.status = "idle";
    delete worker.record.activeRequestId;
    worker.stopObservation?.();
    delete worker.stopObservation;
    worker.record.updatedAt = new Date().toISOString();
  }

  private settleQueuedFailure(worker: LiveWorker, request: RequestRecord, error: unknown): void {
    if (request.status !== "running") return;
    request.status = "failed";
    request.finishedAt = new Date().toISOString();
    request.failure = { code: "TURN_START_FAILED", message: errorMessage(error), retryable: false };
    if (worker.record.status !== "closing" && worker.record.status !== "closed") worker.record.status = "idle";
    delete worker.record.activeRequestId;
    worker.record.updatedAt = new Date().toISOString();
  }

  private async runQueuedOpenedRequest(worker: LiveWorker, request: TimedRequest, prompt: string): Promise<void> {
    try {
      await this.withNativeTurn(worker, request, async remainingMs => {
        if (request.status !== "running") return;
        let turn: RuntimeTurn;
        try {
          turn = worker.runtime.startTurn({ handle: worker.record.handle, prompt, requestId: request.id, timeoutMs: remainingMs });
        } catch (error) {
          this.settleQueuedFailure(worker, request, error);
          return;
        }
        worker.turn = turn;
        void turn.result.then(() => this.terminalSignals.add(request.id), () => this.terminalSignals.add(request.id));
        await this.runRequest(worker, request, turn, prompt);
      });
    } catch (error) {
      this.settleQueuedFailure(worker, request, error);
    } finally {
      if (worker.pending?.requestId === request.id) delete worker.pending;
      await this.persist();
      this.completions.delete(request.id);
    }
  }

  private async runRequest(worker: LiveWorker, request: TimedRequest, firstTurn: RuntimeTurn, prompt: string, requestedModel?: string): Promise<void> {
    const profile = worker.record.profile;
    const opened = worker.record.origin === "opened";
    const maxAttempts = opened ? 1 : profile.maxAttempts ?? 1;
    const fallback = opened ? [] : profile.fallbackModels ?? [];
    const retryEnabled = maxAttempts > 1 || fallback.length > 0;
    const timeoutFailure = () => ({ code: "TURN_TIMEOUT", message: `Coordinator deadline exceeded after ${request.grantMs}ms.`, retryable: !opened });
    const onDeadline = async (): Promise<void> => {
      if (this.terminalSignals.has(request.id) || request.status !== "running") return;
      // Renew only moves the deadline later. Recheck it before stopping work.
      const left = request.deadlineAt - Date.now();
      if (left > 0) {
        worker.deadline = setTimeout(() => { void onDeadline(); }, left).unref();
        return;
      }
      const turn = worker.turn;
      request.status = "timed_out";
      request.finishedAt = new Date().toISOString();
      request.stopReason = "timed_out";
      request.failure = timeoutFailure();
      if (opened) {
        worker.stopObservation?.();
        await this.persist();
        return; // Stop waiting; the native turn still owns its execution lifetime.
      }
      worker.record.status = "failed";
      // The report can reach the parent before cancellation finishes. A same-session resume
      // must never race a late runtime.close on the old handle.
      worker.timeoutCleanup = (async () => {
        await this.persist();
        if (!turn) return false;
        const grace = worker.record.profile.cancellationGraceMs;
        await settlesWithin(turn.cancel("coordinator deadline"), grace).catch(() => false);
        const cleanup = await Promise.allSettled([
          turn.closeStream("coordinator deadline exceeded"),
          worker.runtime.close(worker.record.handle, "coordinator deadline exceeded", false),
        ]);
        worker.record.updatedAt = new Date().toISOString();
        await this.persist();
        return cleanup.every(result => result.status === "fulfilled");
      })().catch(() => false);
    };
    worker.deadline = setTimeout(() => { void onDeadline(); }, request.deadlineAt - Date.now()).unref();
    request.attemptModels = [];
    let attempts = 0;
    try {
      let turn = firstTurn;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (Date.now() >= request.deadlineAt) {
          if (request.status === "running") {
            request.status = "timed_out";
            request.finishedAt = new Date().toISOString();
            request.stopReason = "timed_out";
            request.failure = timeoutFailure();
            worker.record.status = "failed";
          }
          break;
        }
        attempts = attempt;
        // Attempt one uses the already selected primary/profile model, if any.
        // Fallback index zero belongs to retry attempt two, never attempt one.
        const model = attempt === 1 ? requestedModel : fallback[attempt - 2];
        if (model) request.attemptModels.push(model);
        if (attempt > 1 && !model) break;
        if (attempt > 1 && model) {
          try {
            await this.requireSelectedModel(worker.runtime, worker.record.handle, model, worker.record.profile.agent);
          } catch (error) {
            if (request.status === "running") {
              request.status = "failed";
              request.finishedAt = new Date().toISOString();
              request.failure = { code: error instanceof StringsError ? error.code : "MODEL_SELECTION_FAILED", message: errorMessage(error), retryable: false };
              worker.record.status = "failed";
            }
            break;
          }
        }
        worker.turn = turn;
        const coordinatorTerminal = await this.drainAttempt(worker, request, turn);
        if (coordinatorTerminal) { this.applyCoordinatorTerminal(worker, request, coordinatorTerminal); break; }
        if (request.status === "completed" || request.status === "cancelled" || request.status === "timed_out") break;
        // request.status === "failed": retry only on a retryable provider failure with a fallback model remaining.
        if (!retryEnabled) break;
        const failure = request.failure;
        if (!failure?.retryable) break;
        if (attempt >= maxAttempts) break;
        // Re-arm for the next attempt on the same persistent session.
        worker.record.status = "running";
        request.status = "running";
        delete request.finishedAt;
        delete request.failure;
        // The prior attempt's terminal signal is stale for the new turn; clear it
        // so the deadline handler can still fire if the new turn gets stuck.
        this.terminalSignals.delete(request.id);
        const remaining = request.deadlineAt - Date.now();
        try {
          turn = worker.runtime.startTurn({ handle: worker.record.handle, prompt: this.decoratePrompt(profile, prompt), requestId: request.id, timeoutMs: remaining });
          void turn.result.then(() => this.terminalSignals.add(request.id), () => this.terminalSignals.add(request.id));
        } catch (error) {
          if (request.status === "running") {
            request.status = "failed";
            request.finishedAt = new Date().toISOString();
            request.failure = { code: "TURN_START_FAILED", message: errorMessage(error), retryable: false };
            worker.record.status = "failed";
          }
          break;
        }
      }
      request.attempts = attempts;
    } finally {
      if (worker.deadline) { clearTimeout(worker.deadline); delete worker.deadline; }
      delete worker.record.activeRequestId;
      worker.record.updatedAt = new Date().toISOString();
      delete worker.turn;
      worker.stopObservation?.();
      delete worker.stopObservation;
      this.completions.delete(request.id);
      await this.persist();
    }
  }

  private async drainAttempt(worker: LiveWorker, request: RequestRecord, turn: RuntimeTurn): Promise<CoordinatorTerminal | undefined> {
    const profile = worker.record.profile;
    const maxTurns = profile.maxTurns;
    let toolCount = 0;
    let lastToolFingerprint = "";
    let stallCount = 0;
    const seenToolCallIds = new Set<string>();
    const completedToolCallIds = new Set<string>();
    const toolCallFingerprints = new Map<string, string>();
    let coordinatorTerminal: CoordinatorTerminal | undefined;
    try {
      let streamFailure: unknown;
      let appendTail = Promise.resolve();
      const eventDrain = (async () => {
        try {
          for await (const event of turn.events) {
            if (event.type === "tool" && worker.record.origin === "created") {
              const isNewCall = !event.toolCallId || !seenToolCallIds.has(event.toolCallId);
              if (event.toolCallId) {
                seenToolCallIds.add(event.toolCallId);
                if (event.toolFingerprint) toolCallFingerprints.set(event.toolCallId, event.toolFingerprint);
              }
              if (isNewCall) {
                toolCount += 1;
                if (maxTurns !== undefined && toolCount >= maxTurns) {
                  coordinatorTerminal = { status: "failed", code: "TURN_BUDGET_EXCEEDED", message: `Worker exceeded its turn budget of ${maxTurns} tool calls.` };
                  void turn.cancel("turn budget exceeded");
                  break;
                }
              }
              const completed = isCompletedToolEvent(event.status);
              const alreadyCompleted = event.toolCallId !== undefined && completedToolCallIds.has(event.toolCallId);
              if (completed && !alreadyCompleted) {
                if (event.toolCallId) completedToolCallIds.add(event.toolCallId);
                const fingerprint = event.toolFingerprint ?? (event.toolCallId ? toolCallFingerprints.get(event.toolCallId) : undefined) ?? event.text;
                if (fingerprint === lastToolFingerprint) stallCount += 1; else { stallCount = 1; lastToolFingerprint = fingerprint; }
                if (stallCount >= STALL_THRESHOLD) {
                  coordinatorTerminal = { status: "failed", code: "STALLED", message: `Worker repeated an identical tool call ${STALL_THRESHOLD} times.` };
                  void turn.cancel("stall detected");
                  break;
                }
              }
            }
            // Status notifications (session, usage, command updates) are adapter metadata: logged, never part of the reply.
            appendTail = appendTail.then(() => this.append(request, event.type === "text" ? event.text : event.type === "status" ? undefined : `\n[${event.type}] ${event.text}\n`, profile.maxOutputBytes, event));
          }
        } catch (error) {
          streamFailure = error;
          throw error;
        }
      })();
      // A broken stream before the terminal result is a transport failure. Once
      // the result wins, record that fact before cleanup so its deadline cannot
      // replace it; drain already queued events before committing the record.
      // When the deadline handler closes the stream from outside, the request is
      // already terminal — exit without waiting for a result that won't arrive.
      let externalTerminal = false;
      const terminal = await Promise.race([
        turn.result,
        eventDrain.then(
          () => {
            if (request.status !== "running") {
              externalTerminal = true;
              return;
            }
            return new Promise<never>(() => undefined);
          },
          error => Promise.reject(error),
        ),
      ]);
      if (streamFailure) throw streamFailure;
      if (externalTerminal) return undefined;
      this.terminalSignals.add(request.id);
      // Give the event drain a bounded number of macrotasks to pull any events
      // the runtime already emitted before ACPX clears its queue on close.
      for (let i = 0; i < DRAIN_PUMP_TURNS; i += 1) await new Promise<void>(resolve => setImmediate(resolve));
      const closeSettled = await settlesWithin(turn.closeStream("terminal result"), profile.cancellationGraceMs).catch(() => false);
      const streamSettled = await settlesWithin(Promise.all([eventDrain, appendTail]).then(() => undefined), profile.cancellationGraceMs).catch(() => false);
      if (coordinatorTerminal) return coordinatorTerminal;
      // A created Amp session learns its native thread ID (T-ID) from its first execution, and the
      // adapter reports it with the turn's result. Record it before the request settles, so every
      // reader of the settled request also sees the native identity. The status action does the same.
      // Bounded like the stream close above: a stalled status never keeps the turn from settling.
      if (worker.record.origin === "created" && !worker.record.native && worker.record.profile.agent.toLowerCase() === "amp") await settlesWithin(this.learnNative(worker), profile.cancellationGraceMs);
      // terminal came from turn.result (the eventDrain guard hangs when the
      // request is still running), so it is defined here.
      this.applyTerminal(worker, request, terminal as RuntimeTerminal);
      const usage = mergeUsage(request.usage, (terminal as RuntimeTerminal).usage);
      if (usage) request.usage = usage;
      if (worker.record.origin === "created") request.acceptance = parseAcceptanceReport(request.output);
      if (!closeSettled || !streamSettled) worker.record.status = "failed";
      return undefined;
    } catch (error) {
      if (request.status === "running") {
        request.status = "failed";
        request.finishedAt = new Date().toISOString();
        request.failure = { code: "TRANSPORT_FAILED", message: errorMessage(error), retryable: worker.record.origin === "created" };
        worker.record.status = "failed";
      }
      return undefined;
    }
  }

  /** Best effort: a status the runtime cannot give leaves the identity unknown, never fails the turn. */
  private async learnNative(worker: LiveWorker): Promise<void> {
    try {
      const status = await worker.runtime.getStatus?.(worker.record.handle);
      if (status?.native) worker.record.native = status.native;
    } catch { /* unknown until a later status */ }
  }

  private applyTerminal(worker: LiveWorker, request: RequestRecord, terminal: RuntimeTerminal): void {
    // The provider's own terminal result is the only delivery signal a runtime gives: a prompt it
    // completed was accepted. Nothing reports acceptance at submission, so any other outcome
    // (failed, cancelled, transport loss) leaves delivery unknown, for created and opened turns alike.
    request.providerOutcome = terminal.status;
    if (terminal.status === "completed") request.delivery = "accepted";
    if (worker.record.origin === "opened") {
      if (request.status !== "running") {
        if (worker.record.status === "running") worker.record.status = terminal.status === "failed" ? "failed" : "idle";
        return;
      }
    }
    if (request.status !== "running") return;
    request.finishedAt = new Date().toISOString();
    if (terminal.status === "completed" && request.cancellationRequestedAt) {
      request.status = "cancelled";
      request.stopReason = "cancelled";
    } else if (terminal.status === "completed" || terminal.status === "cancelled") {
      request.status = terminal.status;
      if (terminal.stopReason !== undefined) request.stopReason = terminal.stopReason;
    } else {
      const isTimeout = terminal.error.code === "TIMEOUT" || terminal.error.detailCode?.toLowerCase().includes("timeout") === true;
      request.status = isTimeout ? "timed_out" : "failed";
      request.failure = {
        code: terminal.error.code ?? (isTimeout ? "TURN_TIMEOUT" : "RUNTIME_FAILED"),
        message: terminal.error.message,
        retryable: worker.record.origin === "opened" ? false : terminal.error.retryable ?? isTimeout,
        ...(terminal.error.detailCode ? { detailCode: terminal.error.detailCode } : {}),
      };
    }
    if (worker.record.status !== "closing" && worker.record.status !== "closed") {
      worker.record.status = request.status === "completed" || request.status === "cancelled" ? "idle" : "failed";
    }
  }

  private applyCoordinatorTerminal(worker: LiveWorker, request: RequestRecord, terminal: CoordinatorTerminal): void {
    request.status = "failed";
    request.finishedAt = new Date().toISOString();
    request.stopReason = terminal.code.toLowerCase();
    request.failure = { code: terminal.code, message: terminal.message, retryable: false };
    request.acceptance = parseAcceptanceReport(request.output);
    if (worker.record.status !== "closing" && worker.record.status !== "closed") worker.record.status = "failed";
  }

  private async append(request: RequestRecord, text: string | undefined, max: number, event: unknown): Promise<void> {
    await appendFile(request.eventPath, `${JSON.stringify({ observedAt: new Date().toISOString(), event })}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(request.eventPath, 0o600);
    if (request.status !== "running" || text === undefined) return;
    const remaining = max - Buffer.byteLength(request.output);
    if (remaining <= 0) { request.truncated = true; return; }
    const chunk = Buffer.from(text);
    const retained = safeUtf8Prefix(chunk, remaining);
    request.output += retained.toString("utf8");
    if (chunk.length > retained.length) request.truncated = true;
  }

  private async status(input: Action): Promise<StringsResponse> {
    const worker = this.getWorker(requiredString(input.name, "name"));
    const status = await this.readModelStatus(worker.runtime, worker.record.handle, worker.record.profile.agent, worker.record.origin === "opened");
    if (status?.native && worker.record.origin === "created") {
      worker.record.native = status.native;
      worker.record.updatedAt = new Date().toISOString();
      await this.persist();
    }
    return {
      ok: true,
      action: "status",
      details: {
        ...this.publicWorker(worker.record),
        worker: worker.record.name,
        currentModelId: status?.currentModelId,
        availableModelIds: status?.availableModelIds ?? [],
        ...(status?.modelOptions ? { modelOptions: status.modelOptions } : {}),
        ...(status?.modelSource ? { modelSource: status.modelSource } : {}),
      },
    };
  }

  private async readModelStatus(runtime: RuntimePort, handle: RuntimeHandle, agent: string, allowUnsupported = false): Promise<RuntimeStatus> {
    if (!runtime.getStatus) {
      if (allowUnsupported) return { modelDiscoverySupported: false, availableModelIds: [] };
      throw new StringsError("MODEL_DISCOVERY_UNSUPPORTED", "The worker runtime does not support model discovery.");
    }
    try {
      const status = await runtime.getStatus(handle);
      if (status.modelDiscoverySupported) return status;
      const fallback = fallbackModelOptions(agent);
      if (!fallback.length) {
        if (allowUnsupported) return status;
        throw new StringsError("MODEL_DISCOVERY_UNSUPPORTED", "The worker runtime did not advertise model discovery.");
      }
      return {
        ...status,
        modelDiscoverySupported: true,
        modelSource: "fallback",
        modelOptions: [...fallback],
        availableModelIds: optionIds(fallback),
      };
    } catch (error) {
      if (error instanceof StringsError) throw error;
      throw new StringsError("MODEL_DISCOVERY_FAILED", `Model discovery failed: ${errorMessage(error)}`);
    }
  }

  private async requireSelectedModel(runtime: RuntimePort, handle: RuntimeHandle, model: string, agent: string): Promise<void> {
    let status = await this.readModelStatus(runtime, handle, agent);
    if (!status.availableModelIds.includes(model)) {
      throw new StringsError("MODEL_UNAVAILABLE", `Requested model ${model} is not available for this worker. Available models: ${status.availableModelIds.join(", ") || "none advertised"}.`);
    }
    if (status.currentModelId === model) return;
    if (!runtime.setModel && !runtime.setConfigOption) throw new StringsError("MODEL_SELECTION_UNSUPPORTED", "The worker runtime does not support model selection.");
    try {
      if (runtime.setModel) await runtime.setModel({ handle, model });
      else await runtime.setConfigOption!({ handle, key: status.modelConfigId ?? "model", value: model });
      status = await this.readModelStatus(runtime, handle, agent);
    } catch (error) {
      if (error instanceof StringsError) throw error;
      throw new StringsError("MODEL_SELECTION_FAILED", `Model selection failed for ${model}: ${errorMessage(error)}`);
    }
    if (status.currentModelId !== model) throw new StringsError("MODEL_SELECTION_FAILED", `The worker runtime did not select requested model ${model}.`);
  }

  private async wait(input: Action): Promise<StringsResponse> {
    const ids = this.selectedRequestIds(input);
    const mode = input.mode === undefined ? "all" : input.mode;
    if (mode !== "any" && mode !== "all") throw new StringsError("INPUT_INVALID", "wait mode must be any or all.");
    const pending = ids.map((id) => this.completions.get(id)).filter((p): p is Promise<void> => p !== undefined);
    const timeoutMs = optionalPositive(input.waitTimeoutMs, ACP_DEFAULTS.shortTimeoutMs);
    const target = mode === "any" ? Promise.race(pending) : Promise.allSettled(pending).then(() => undefined);
    const timedOut = pending.length > 0 && !(await settlesWithin(target, timeoutMs));
    const selected = ids.map((id) => this.requests.get(id)).filter((request): request is RequestRecord => request !== undefined);
    const requests = mode === "any" && !timedOut ? selected.filter(request => isTerminal(request.status)) : selected;
    return { ok: true, action: "wait", details: { mode, timedOut, requests: requests.map(request => ({ ...request })) } };
  }

  private result(input: Action): StringsResponse {
    const id = requiredString(input.requestId, "requestId");
    const request = this.requests.get(id);
    if (!request) throw new StringsError("REQUEST_NOT_FOUND", `Unknown request: ${id}`);
    return { ok: true, action: "result", details: { ...request } };
  }

  private async cancel(input: Action): Promise<StringsResponse> {
    const worker = this.getWorker(requiredString(input.name, "name"));
    const { requestId, escalated } = await this.cancelWorker(worker, typeof input.reason === "string" ? input.reason : "cancel requested", false);
    if (escalated) throw new StringsError("CANCEL_ESCALATED", `Worker ${worker.record.name} did not settle after cancellation; its runtime was closed and the request was terminalized as cancelled.`, true);
    return { ok: true, action: "cancel", details: { worker: worker.record.name, requestId, status: this.requests.get(requestId)?.status ?? "cancelled" } };
  }

  private async cancelWorker(worker: LiveWorker, reason: string, discardPersistentState: boolean): Promise<{ requestId: string; escalated: boolean }> {
    if (!worker.record.activeRequestId) throw new StringsError("WORKER_NOT_RUNNING", `Worker ${worker.record.name} has no active turn.`);
    const requestId = worker.record.activeRequestId;
    const request = this.requests.get(requestId);
    if (!worker.turn && worker.pending?.requestId === requestId && request?.status === "running") {
      request.cancellationRequestedAt = new Date().toISOString();
      request.status = "cancelled";
      request.finishedAt = new Date().toISOString();
      request.stopReason = "cancelled";
      worker.record.status = "idle";
      delete worker.record.activeRequestId;
      worker.stopObservation?.();
      delete worker.stopObservation;
      await this.persist();
      return { requestId, escalated: false };
    }
    if (!worker.turn) throw new StringsError("WORKER_NOT_RUNNING", `Worker ${worker.record.name} has no active turn.`);
    const turn = worker.turn;
    if (request) request.cancellationRequestedAt = new Date().toISOString();
    await this.persist();
    const cancelAcknowledged = await settlesWithin(turn.cancel(reason), worker.record.profile.cancellationGraceMs).catch(() => false);
    const completion = worker.record.origin === "opened" ? turn.result.then(() => undefined) : this.completions.get(requestId);
    const settled = cancelAcknowledged && (!completion || await settlesWithin(completion, worker.record.profile.cancellationGraceMs));
    if (!settled) {
      if (worker.record.origin === "opened") {
        if (request?.status === "running") {
          request.status = "failed";
          request.finishedAt = new Date().toISOString();
          request.failure = { code: "CANCEL_UNCONFIRMED", message: "Stop was requested but provider completion is unconfirmed.", retryable: false };
        }
        worker.stopObservation?.();
        await this.persist();
        throw new StringsError("CANCEL_UNCONFIRMED", "Native stop remains unconfirmed; no destructive cleanup was attempted.");
      }
      if (request?.status === "running") {
        request.status = "cancelled";
        request.finishedAt = new Date().toISOString();
        request.stopReason = "cancelled";
      }
      delete worker.record.activeRequestId;
      delete worker.turn;
      this.completions.delete(requestId);
      await this.persist();
      const cleanup = await withTimeout(Promise.allSettled([
        turn.closeStream("cancellation grace expired"),
        worker.runtime.close(worker.record.handle, "cancellation grace expired", discardPersistentState),
      ]), worker.record.profile.cancellationGraceMs);
      if (!cleanup) {
        worker.record.status = "failed";
        await this.persist();
        throw new StringsError("CANCEL_CLEANUP_TIMEOUT", `Request ${requestId} was cancelled, but runtime cleanup exceeded ${worker.record.profile.cancellationGraceMs}ms.`, true);
      }
      const cleanupFailure = cleanup.find(result => result.status === "rejected");
      worker.record.status = cleanupFailure ? "failed" : "closed";
      await this.persist();
      if (cleanupFailure?.status === "rejected") {
        throw new StringsError("CANCEL_CLEANUP_FAILED", `Request ${requestId} was cancelled, but runtime cleanup failed: ${errorMessage(cleanupFailure.reason)}`, true);
      }
      return { requestId, escalated: true };
    }
    await this.persist();
    return { requestId, escalated: false };
  }

  private async disconnectOpened(worker: LiveWorker, reason: string): Promise<void> {
    const request = worker.record.activeRequestId ? this.requests.get(worker.record.activeRequestId) : undefined;
    if (request?.status === "running") {
      request.status = "failed";
      request.finishedAt = new Date().toISOString();
      request.failure = { code: "PARTICIPATION_CLOSED", message: `${reason}; native delivery/result may be unknown.`, retryable: false };
    }
    worker.stopObservation?.();
    if (worker.deadline) { clearTimeout(worker.deadline); delete worker.deadline; }
    if (worker.turn) await worker.turn.closeStream(reason);
    if (!worker.runtime.disconnect) throw new StringsError("DISCONNECT_UNSUPPORTED", "Runtime has no disconnect-only operation.");
    const settled = await settlesWithin(worker.runtime.disconnect(worker.record.handle), worker.record.profile.cancellationGraceMs);
    if (!settled) throw new StringsError("DISCONNECT_TIMEOUT", "Local disconnect has not settled.");
    await this.persist();
  }

  private async close(input: Action): Promise<StringsResponse> {
    const worker = this.getWorker(requiredString(input.name, "name"));
    if (worker.record.origin === "opened") {
      if (input.discardPersistentState === true) throw new StringsError("OPEN_OVERRIDE_FORBIDDEN", "Disconnect cannot discard a native session.");
      worker.record.status = "closing";
      try { await this.disconnectOpened(worker, "op_close"); }
      catch (error) { worker.record.status = "failed"; await this.persist(); throw error; }
      worker.record.status = "closed";
      const details = this.publicWorker(worker.record);
      this.workers.delete(worker.record.name);
      await this.claims.release(worker.claims ?? []);
      await this.persist();
      return { ok: true, action: "close", details };
    }
    if (worker.record.status === "running" && input.force !== true) throw new StringsError("WORKER_BUSY", "Use force=true to close an active worker.");
    let alreadyClosed = false;
    if (worker.timeoutCleanup) {
      const released = await withTimeout(worker.timeoutCleanup, worker.record.profile.cancellationGraceMs);
      if (released === undefined) throw new StringsError("CLOSE_FAILED", `Worker ${worker.record.name} is still releasing its timed-out turn. Wait before resuming.`, true);
      alreadyClosed = released && input.discardPersistentState !== true;
    } else if (worker.turn) {
      const cancelled = await this.cancelWorker(worker, "worker close", input.discardPersistentState === true);
      alreadyClosed = cancelled.escalated;
    }
    worker.record.status = "closing";
    worker.record.updatedAt = new Date().toISOString();
    await this.persist();
    try {
      if (!alreadyClosed) {
        const closed = await settlesWithin(worker.runtime.close(worker.record.handle, "pi-strings close", input.discardPersistentState === true), worker.record.profile.cancellationGraceMs).catch(() => false);
        if (!closed) throw new Error(`cleanup exceeded ${worker.record.profile.cancellationGraceMs}ms`);
      }
    } catch (error) {
      worker.record.status = "failed";
      worker.record.updatedAt = new Date().toISOString();
      await this.persist();
      throw new StringsError("CLOSE_FAILED", `Worker ${worker.record.name} cleanup failed: ${errorMessage(error)}`, true);
    }
    worker.record.status = "closed";
    worker.record.updatedAt = new Date().toISOString();
    const details = this.publicWorker(worker.record);
    this.workers.delete(worker.record.name);
    await this.claims.release(worker.claims ?? []);
    await this.persist();
    return { ok: true, action: "close", details };
  }

  private selectedRequestIds(input: Action): string[] {
    if (typeof input.requestId === "string") {
      if (!this.requests.has(input.requestId)) throw new StringsError("REQUEST_NOT_FOUND", `Unknown request: ${input.requestId}`);
      return [input.requestId];
    }
    if (Array.isArray(input.names)) return input.names.flatMap((name) => {
      const workerName = String(name);
      const worker = this.workers.get(workerName);
      if (!worker) throw new StringsError("WORKER_NOT_FOUND", `Unknown worker: ${workerName}`);
      if (worker.record.activeRequestId) return [worker.record.activeRequestId];
      const latest = [...this.requests.values()].reverse().find(request => request.workerName === workerName);
      return latest ? [latest.id] : [];
    });
    if (input.all === true) return [...this.completions.keys()];
    throw new StringsError("WAIT_SELECTOR_REQUIRED", "wait requires requestId, names, or all=true.");
  }

  private getWorker(name: string): LiveWorker { const worker = this.workers.get(name); if (!worker) throw new StringsError("WORKER_NOT_FOUND", `Unknown worker: ${name}`); return worker; }
  private publicWorker(record: WorkerRecord): Record<string, unknown> { return {
    name: record.name, origin: record.origin, agent: record.profile.agent,
    ...(record.origin === "created" ? { profile: record.profileName, role: record.role } : { policy: "provider-native" }),
    ...(record.native ? { native: record.native } : {}),
    ...(record.model ? { model: record.model } : {}), ...(record.mode ? { mode: record.mode } : {}), status: record.status, cwd: record.cwd, activeRequestId: record.activeRequestId,
    session: record.handle.backendSessionId ?? record.handle.agentSessionId, nativeSessionId: record.native?.id ?? record.handle.agentSessionId,
  }; }
}

const DIRECT_READ_TOOLS = ["read", "grep", "find", "ls"];
const DIRECT_WRITE_TOOLS = [...DIRECT_READ_TOOLS, "bash", "edit", "write"];
function directProfile(agent: string, rawRole: unknown, rawTools: unknown): Profile {
  const role = rawRole === undefined ? "read-only" : rawRole;
  if (role !== "read-only" && role !== "writer") throw new StringsError("INPUT_INVALID", "role must be read-only or writer.");
  const tools = rawTools === undefined ? (role === "writer" ? DIRECT_WRITE_TOOLS : DIRECT_READ_TOOLS) : rawTools;
  if (!Array.isArray(tools) || tools.length === 0 || !tools.every((tool): tool is string => typeof tool === "string" && tool.trim() !== "")) {
    throw new StringsError("INPUT_INVALID", "tools must be a non-empty string array when provided.");
  }
  if (role === "read-only" && tools.some(tool => !DIRECT_READ_TOOLS.includes(tool))) {
    throw new StringsError("POLICY_UNENFORCEABLE", "Read-only workers may only use read, grep, find, and ls.");
  }
  return defaultProfile(agent, role, tools);
}
function optionalString(value: unknown, name?: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") throw new StringsError("INPUT_INVALID", name ? `${name} must be a non-empty string when provided.` : "String values must be non-empty when provided.");
  return value.trim();
}

function isCompletedToolEvent(status: string | undefined): boolean {
  return status === undefined || status === "completed" || status === "done";
}

function safeUtf8Prefix(chunk: Buffer, maxBytes: number): Buffer {
  if (chunk.length <= maxBytes) return chunk;
  let end = maxBytes;
  while (end > 0) {
    try { new TextDecoder("utf-8", { fatal: true }).decode(chunk.subarray(0, end)); return chunk.subarray(0, end); }
    catch { end -= 1; }
  }
  return chunk.subarray(0, 0);
}
function isTerminal(status: RequestRecord["status"]): boolean { return status === "completed" || status === "cancelled" || status === "timed_out" || status === "failed"; }
function requiredString(value: unknown, name: string): string { if (typeof value !== "string" || value.trim() === "") throw new StringsError("INPUT_INVALID", `${name} is required.`); return value.trim(); }
function requiredPrompt(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw new StringsError("INPUT_INVALID", "prompt is required.");
  return value;
}
function optionalPositive(value: unknown, fallback: number): number { if (value === undefined) return fallback; if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new StringsError("INPUT_INVALID", "timeoutMs must be positive."); return value; }
function isRequestedModelUnsupported(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "ACP_MODEL_UNSUPPORTED" || code === "MODEL_UNAVAILABLE";
}
const optionalModel = (value: unknown): string | undefined => optionalString(value, "model");

const USAGE_TOKEN_KEYS = ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"] as const;
function mergeUsage(prev: TurnUsage | undefined, next: TurnUsage | undefined): TurnUsage | undefined {
  if (!prev) return next;
  if (!next) return prev;
  const a = prev.breakdown ?? {};
  const b = next.breakdown ?? {};
  const breakdown: UsageBreakdown = {};
  for (const key of USAGE_TOKEN_KEYS) {
    const x = a[key]; const y = b[key];
    if (typeof x === "number" || typeof y === "number") breakdown[key] = (x ?? 0) + (y ?? 0);
  }
  const ca = prev.cost; const cb = next.cost;
  let cost: UsageCost | undefined;
  if (ca || cb) {
    cost = {};
    if (typeof ca?.amount === "number" || typeof cb?.amount === "number") cost.amount = (ca?.amount ?? 0) + (cb?.amount ?? 0);
    if (typeof cb?.currency === "string") cost.currency = cb.currency;
    else if (typeof ca?.currency === "string") cost.currency = ca.currency;
  }
  return { breakdown, ...(cost ? { cost } : {}) };
}

/** Whether the promise fulfills within the bound; a rejection still rejects. */
const settlesWithin = async (promise: Promise<void>, timeoutMs: number): Promise<boolean> => await withTimeout(promise.then(() => true), timeoutMs) ?? false;
