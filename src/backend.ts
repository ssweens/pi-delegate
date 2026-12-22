/**
 * Backend-neutral delegation contract (todo 040, ADR docs/adr/0001-delegate-backends.md).
 *
 * Types and pure validation only. Nothing here runs a child or touches a Coordinator: 042 wires
 * `delegate`/`delegate_ctl` to a backend, 043 maps the lifecycle controls (acp-backend.ts).
 *
 * Rules this file pins:
 * - `backend` is "pi" (default), "acp" (Coordinator workers), or "process" (OS commands).
 *   An unknown backend fails. Nothing ever falls back from acp to pi.
 * - ACP-only fields are rejected on pi, and pi-only fields are rejected on acp, never ignored.
 * - A run keeps its delegate run ID, one provider request ID per turn, the native session ID,
 *   delivery and the provider outcome as separate fields. Accepted is not finished.
 * - An action a backend cannot do fails with ACTION_UNSUPPORTED. It never degrades to a different action.
 */
import type { AcpModelOption, AcpModelSource, NativeSessionDescription, RequestRecord, RuntimeHandle, SessionOrigin, UsageCost, WorkerRole } from "./acp/domain/types.js";
import type { RunView } from "./render.js";
import { parseWorkContext, type WorkContext } from "./todo.ts";
import type { ProcessStartInput, ProcessRunView } from "./process-backend.js";

// ---------------------------------------------------------------------------------------------
// Backend selection and inputs

export const BACKENDS = ["pi", "acp", "process"] as const;
export type BackendName = (typeof BACKENDS)[number];
/** Omitting `backend` means pi, the current behavior. This is a default, not a fallback. */
export const DEFAULT_BACKEND: BackendName = "pi";

export const PI_LAUNCH_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const EXECUTION_ENVIRONMENTS = ["local", "orb"] as const;
export type ExecutionEnvironment = (typeof EXECUTION_ENVIRONMENTS)[number];

/** Accepted only with backend "acp". On pi each one is an error. */
export const ACP_ONLY_FIELDS = ["agent", "sessionId", "executionEnvironment", "mode"] as const;
/** Accepted only with backend "acp" and agent "amp". On any other agent each one is an error. */
export const AMP_ONLY_FIELDS = ["mode"] as const;
/** Accepted only with backend "pi". An ACP child cannot receive the parent conversation. */
export const PI_ONLY_FIELDS = ["context", "runtime", "tui", "omitAgentsMd", "work", "set"] as const;
/** Opening an existing native session keeps its settings: these are creation-only (Coordinator rule). */
export const OPEN_FORBIDDEN_FIELDS = ["role", "model", "mode"] as const;

interface CommonStartInput {
	cwd?: string;
	/** Per-turn budget. On acp this is the request timeout of each turn. */
	timeoutMs?: number;
	reason?: string;
}

/** `delegate` on the pi backend: unchanged from today. */
export interface PiStartInput extends CommonStartInput {
	backend: "pi";
	/** A pi-delegate role name (delegate_ctl roles). */
	role: string;
	task: string;
	/** provider/id[:thinking] */
	model?: string;
	/** A named model set to take this launch's approved default from, instead of the active set. Not with `model`. */
	set?: string;
	/** Override only reasoning effort on an in-process Pi launch. */
	thinking?: (typeof PI_LAUNCH_THINKING_LEVELS)[number];
	context?: "fork" | "fresh";
	/** Explicit workflow and work-role labels, separate from the tool-permission role. */
	work?: WorkContext;
	omitAgentsMd?: boolean;
	/** Overrides the role's runtime: an in-process Pi child, or an oven slice. */
	runtime?: "in-process" | "oven";
	/** Run the child as this agent's own TUI hosted by oven (a tui slice); implies runtime "oven". Overrides the role's `tui` line. */
	tui?: "pi" | "claude" | "amp";
	/** Minutes from each segment's start by which the first file should be written (health.ts firstDeliverableAt). */
	firstDeliverableMin?: number;
}

/** `delegate` on acp without `sessionId`: create a Coordinator worker and send `task` as its first turn. */
export interface AcpCreateInput extends CommonStartInput {
	backend: "acp";
	origin: Extract<SessionOrigin, "created">;
	agent: string;
	task: string;
	/** ACP worker permission role. Not a pi-delegate role name. The Coordinator defaults it to read-only. */
	role?: WorkerRole;
	/** The agent's own model ID. */
	model?: string;
	/** Where the session runs. Required for Amp: local or Orb is always an explicit choice, never an adapter default. */
	executionEnvironment?: ExecutionEnvironment;
	/** Amp only: its agent mode (low, medium, high, ultra or a plugin mode), `amp --mode` on every turn of the thread. */
	mode?: string;
}

/**
 * `delegate` on acp with `sessionId`: open an exact provider-native session (for example an Amp T-ID)
 * without taking ownership. `task`, when given, is sent as a native turn. Without it the run only
 * attaches, so status/result can observe the session without posting into it.
 */
export interface AcpOpenInput extends CommonStartInput {
	backend: "acp";
	origin: Extract<SessionOrigin, "opened">;
	agent: string;
	sessionId: string;
	task?: string;
	/** Amp only: a verification hint. The provider's executor metadata decides. */
	executionEnvironment?: ExecutionEnvironment;
}

export type AcpStartInput = AcpCreateInput | AcpOpenInput;
export type StartInput = PiStartInput | AcpStartInput | ProcessStartInput;
export type StartInputFor<B extends BackendName> = B extends "pi" ? PiStartInput : B extends "process" ? ProcessStartInput : AcpStartInput;

/** delegate_ctl steer: the next turn on the same run, transcript and run ID. */
export interface SteerRequest {
	message: string;
	/** pi: provider/id[:thinking]. acp created: the agent's model ID. Rejected on opened sessions. */
	model?: string;
	timeoutMs?: number;
	/** pi only: restart an explicitly stopped child. */
	restart?: boolean;
	/**
	 * pi in-process runs only, while running: abort the current turn and deliver `message` as the next prompt,
	 * in the same segment and budget. Without it a running child reads a steer at its next turn boundary.
	 */
	interrupt?: boolean;
}

/** delegate_ctl wait. A timeout ends the wait only. It never cancels a run. */
export interface WaitRequest {
	runIds: readonly string[];
	mode: "any" | "all";
	timeoutMs?: number;
}

export interface CancelRequest {
	reason?: string;
}

/** delegate_ctl close (new). */
export interface CloseRequest {
	/** Close a run that has an active turn: cancel it first, with grace. */
	force?: boolean;
	/** Created ACP sessions only. An opened session is only disconnected, never archived or deleted. */
	discardPersistentState?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Capabilities

export const LIFECYCLE_ACTIONS = ["create", "open", "steer", "renew", "wait", "result", "status", "cancel", "close"] as const;
export type LifecycleAction = (typeof LIFECYCLE_ACTIONS)[number];

export type Unsupported = { supported: false; reason: string };
export type Capability<Detail extends object = {}> = ({ supported: true; note?: string } & Detail) | Unsupported;
/** "run": cancel stops the whole run. "own-turns": only a turn this run started can be cancelled. */
export type CancelScope = "run" | "own-turns";
/** "dispose": end the session this run created. "disconnect": leave the native session as it is. */
export type CloseEffect = "dispose" | "disconnect";

/** What a backend can do for one run. Check it before acting; never substitute another action. */
export interface BackendCapabilities {
	backend: BackendName;
	create: Capability;
	open: Capability;
	steer: Capability;
	renew: Capability;
	wait: Capability;
	result: Capability;
	status: Capability;
	cancel: Capability<{ scope: CancelScope }>;
	close: Capability<{ effect: CloseEffect }>;
}

export const PI_CAPABILITIES: Readonly<BackendCapabilities> = {
	backend: "pi",
	create: { supported: true },
	open: { supported: false, reason: "pi runs are in-process children; there is no external session to open by sessionId" },
	steer: { supported: true, note: "queued into a running child, or resumes a finished one in the background" },
	renew: { supported: true },
	wait: { supported: true },
	result: { supported: true },
	status: { supported: true },
	cancel: { supported: true, scope: "run", note: "stops the child and disables automatic revival" },
	close: { supported: false, reason: "an in-process run holds no external process or session; use cancel" },
};

/** An oven run is reported as the pi backend, but it holds an external slice: only the `close` refusal's words differ. */
export const OVEN_CAPABILITIES: Readonly<BackendCapabilities> = {
	...PI_CAPABILITIES,
	close: { supported: false, reason: "an oven run's slice is ended with cancel, which halts it in oven; its conversation and copy stay there" },
};

/** The capability report for one ACP run. Cancel never reaches a turn someone else started. */
export function acpCapabilities(run: { origin: SessionOrigin; agent: string }): BackendCapabilities {
	const opened = run.origin === "opened";
	const amp = run.agent.toLowerCase() === "amp";
	return {
		backend: "acp",
		create: { supported: true },
		open: { supported: true, note: "fails NATIVE_OPEN_UNSUPPORTED when the adapter cannot verify native identity and disconnect" },
		steer: opened
			? { supported: true, note: "native send, undecorated, never retried; a parked run first reopens the same native ID" }
			: { supported: true, note: "next turn on the same ACP session; a parked run is first resumed, which fails RUN_NOT_RESUMABLE unless the adapter supports session/resume or session/load" },
		renew: { supported: true },
		wait: { supported: true },
		result: { supported: true },
		status: { supported: true },
		cancel: { supported: true, scope: "own-turns", note: "ACP session cancel, with grace" },
		close: opened ? { supported: true, effect: "disconnect" } : { supported: true, effect: "dispose" },
	};
}

// ---------------------------------------------------------------------------------------------
// Run views: identity, turns and outcomes stay distinct

/** Run status as the delegate tools and renderer know it. */
export type RunStatus = RunView["status"];
/** An opened ACP run with no turn of its own yet is idle. */
export type AcpRunStatus = RunStatus | "idle";
export type Delivery = NonNullable<RequestRecord["delivery"]>;

/** One provider request, which is one ACP turn. A projection of the Coordinator's RequestRecord. */
export type AcpTurnView = { requestId: RequestRecord["id"]; delivery: Delivery } & Pick<
	RequestRecord,
	"status" | "providerOutcome" | "startedAt" | "deadlineAt" | "finishedAt" | "truncated" | "failure" | "stopReason" | "usage" | "requestedModel"
>;

/** Where an ACP run's session lives. None of these IDs is the delegate run ID. */
export interface AcpSessionView {
	agent: string;
	origin: SessionOrigin;
	/** Coordinator worker name. Internal to the backend; callers address the run by its run ID. */
	worker: string;
	/** Provider-native session ID, for example an Amp T-ID. Equals handle.agentSessionId when known. */
	nativeSessionId?: string;
	executionEnvironment?: NativeSessionDescription["executionEnvironment"];
	handle: Pick<RuntimeHandle, "runtimeSessionName" | "acpxRecordId" | "backendSessionId" | "agentSessionId">;
	/** Opened sessions: what the provider reported when the run attached. Created Amp sessions: what the adapter reported once it learned the T-ID. */
	native?: NativeSessionDescription;
	/** Created Amp threads: the labels delegate added once the T-ID was known (`amp threads label`). Opened threads are never labeled. */
	labels?: string[];
}

/**
 * An Amp thread's display cost, from `amp threads usage <T-ID>` (todo 058). Refreshed only by
 * delegate_ctl status/result for one run, and cached here with when it was read. Without `cost`
 * it is unknown: no thread ID yet, or the command failed. With `cost` and `error`, the latest read
 * failed and `cost` is the one read at `at`. It covers the whole thread, so an opened thread's cost
 * includes other participants' work.
 */
export interface AmpThreadUsage {
	cost?: UsageCost;
	/** When `cost` was read (ms); without a cost, when the read was tried. */
	at: number;
	threadId?: string;
	/** Why the latest read gave no cost. */
	error?: string;
}

/**
 * The agent's own model IDs, as one bounded Coordinator status read them for a delegate_ctl
 * status/result call on one run. Never read when a view renders. Without `current` and
 * `available` the models are unknown: the adapter does not report them, the read failed, or it
 * did not answer in time (`error` says which). An opened session reports only its current model:
 * it keeps its native model, and steer refuses `model` there.
 */
export interface AcpModelsView {
	current?: string;
	/** Created sessions only: the IDs steer `model` can switch to. */
	available?: string[];
	/** Labels and descriptions for the available IDs, when the adapter or fallback catalog has them. */
	options?: AcpModelOption[];
	/** Whether the choices came from ACP metadata or a maintained agent catalog. */
	source?: AcpModelSource;
	error?: string;
}

export interface AcpRunView {
	backend: "acp";
	/** The delegate run ID. */
	id: string;
	status: AcpRunStatus;
	task?: string;
	cwd: string;
	role?: WorkerRole;
	model?: string;
	/** Created Amp runs: the agent mode delegate was given. */
	mode?: string;
	startedAt: number;
	endedAt?: number;
	session: AcpSessionView;
	/** One entry per provider request, in send order. */
	turns: AcpTurnView[];
	/** The latest turn's output, and whether the Coordinator truncated it. */
	output: string;
	truncated: boolean;
	capabilities: BackendCapabilities;
	error?: string;
	/** Set once delegate_ctl close released the session (disposed or disconnected, per capabilities.close). Final. */
	closed?: true;
	/**
	 * Set while the run is parked: its parent exited (or that process died) and the session was
	 * released the way close releases it, without the run being closed. Its record stays readable,
	 * and steer reopens it. `interruptedTurn` is a turn that was still running at that moment.
	 */
	parked?: { at: number; interruptedTurn?: string };
	/** Owned by another live Pi process: a read-only snapshot here. */
	foreign?: { ownerPid: number; ownerHost: string };
	/** Present on status/result for an opened Amp run: what that call's one export showed. */
	observation?: AmpObservation;
	/** Amp runs: the thread's cost as last read. It fills the run's cost; absent means it was never read. */
	usage?: AmpThreadUsage;
	/** Present only when this status/result call for one run read the agent's model IDs. */
	models?: AcpModelsView;
	/** Side effects that failed without failing the run, such as labeling a created Amp thread. */
	notes?: string[];
}

// ---------------------------------------------------------------------------------------------
// Observation of an opened Amp thread (todo 044)

/** One thread message as the export reported it. A field the export did not carry is "unknown", never inferred. */
export interface ObservedMessage {
	/** Amp's messageId, as text. */
	messageId: string;
	/** "user" or "assistant" as Amp labels it. Amp may label tool results as user messages. */
	role: string;
	/** Who sent it. The export has no per-message author today, so this is "unknown" unless it carries one. */
	author: string;
	createdAt: string;
	/** Text blocks verbatim; other blocks as a [type] marker. */
	text: string;
	/** This message's text was cut to fit the output bound. */
	truncated?: true;
	/** The rest of a message an earlier observation cut: `text` starts where that one ended. */
	continued?: true;
}

/**
 * The result of one `amp threads export` for a status/result call.
 * - changed: messages after this run's cursor (possibly none, when only the thread version moved).
 * - unchanged: the thread's v and updatedAt match the last observation, which left nothing unread.
 * - unknown: the export failed or was unreadable. The cursor did not move. Nothing is inferred.
 */
export interface AmpObservation {
	threadId: string;
	/** When the export ran (ISO). */
	at: string;
	state: "changed" | "unchanged" | "unknown";
	/** The thread's version counter (export `v`), when present. */
	version?: number;
	updatedAt?: string;
	/** Messages after the last one this run was shown, oldest first. */
	messages: ObservedMessage[];
	/** Messages after these that the output bound left for the next observe. */
	remaining: number;
	/** The bound cut this observation short: either `remaining` > 0 or a message's text was cut. */
	truncated: boolean;
	/** The bound in bytes (the session's maxOutputBytes). */
	maxBytes: number;
	/** The saved cursor was not in this export, so messages are listed from the start of the thread. */
	cursorReset?: true;
	/** Why the state is unknown. */
	error?: string;
}

export type PiRunView = RunView & { backend: "pi" };
export type DelegateRunView = PiRunView | AcpRunView | ProcessRunView;
export type RunViewFor<B extends BackendName> = B extends "pi" ? PiRunView : B extends "process" ? ProcessRunView : AcpRunView;

export interface WaitOutcome<V> {
	/** settled: the mode is satisfied. timeout: runs keep going. interrupted: queued parent messages. lost: a run stopped without settling. */
	reason: "settled" | "timeout" | "interrupted" | "lost";
	settled: V[];
	pending: string[];
}

// ---------------------------------------------------------------------------------------------
// The backend interface

/**
 * Agent backends implement this. ProcessBackend exposes supported controls without session methods. The tool layer validates input with this module, picks the backend
 * by `backend` (start) or by the run's recorded backend (every other action), checks capabilities,
 * then calls exactly one method.
 */
export interface DelegateBackend<B extends BackendName = BackendName> {
	readonly name: B;
	/** For one run, or for a new run when omitted. */
	capabilities(run?: RunViewFor<B>): BackendCapabilities;
	/** Create a run, or (acp) open an existing native session, and send its first turn when there is a task. */
	start(input: StartInputFor<B>, signal?: AbortSignal): Promise<RunViewFor<B>>;
	/** Send the next turn on the same run. */
	steer(runId: string, input: SteerRequest): Promise<RunViewFor<B>>;
	/** Move the active deadline later without sending a prompt. Returns the new wall-clock deadline. */
	renew(runId: string, timeoutMs: number): Promise<number>;
	/** Join runs. Never cancels them, including on timeout or abort. */
	wait(request: WaitRequest, signal?: AbortSignal): Promise<WaitOutcome<RunViewFor<B>>>;
	/** The current report without waiting. */
	result(runId: string): Promise<RunViewFor<B>>;
	/** The named runs, or every run this parent owns when runIds is omitted. */
	status(runIds?: readonly string[]): Promise<RunViewFor<B>[]>;
	/** Cooperative, with grace. Scope is in capabilities().cancel. */
	cancel(runId: string, input: CancelRequest): Promise<RunViewFor<B>>;
	/** Release the run's session. Effect is in capabilities().close. */
	close(runId: string, input: CloseRequest): Promise<RunViewFor<B>>;
}

// ---------------------------------------------------------------------------------------------
// Pure validation

export type ContractErrorCode =
	| "UNKNOWN_BACKEND"
	| "FIELD_REQUIRES_ACP"
	| "FIELD_NOT_ON_ACP"
	| "FIELD_REQUIRES_AMP"
	| "OPEN_OVERRIDE_FORBIDDEN"
	| "INPUT_INVALID"
	| "ACTION_UNSUPPORTED";

export interface ContractError {
	code: ContractErrorCode;
	message: string;
	field?: string;
}

export type Validated<T> = { ok: true; value: T } | { ok: false; error: ContractError };

const fail = (code: ContractErrorCode, message: string, field?: string): { ok: false; error: ContractError } =>
	({ ok: false, error: field === undefined ? { code, message } : { code, message, field } });

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/**
 * ACP agents whose own model IDs never contain "/", so a slash means a pi `provider/id` was passed
 * by mistake. Claude advertises aliases (`default`, `opus`, `sonnet[1m]`), Codex `model[effort]`
 * IDs (`gpt-5.5`, `gpt-5.5[high]`), Amp its modes (`low`…`ultra`). Every other agent may use
 * slashes: pi-acp advertises pi's own `provider/id`, OpenCode and Kilo Code `provider/model`, and
 * the rest are unverified, so their IDs are passed through for the agent to accept or refuse.
 */
export const ACP_SLASHLESS_MODEL_AGENTS: readonly string[] = ["claude", "codex", "amp"];

/** A pi `provider/id` given as an ACP agent's `model`. */
function piModelOnAcp(agent: string | undefined, model: string): { ok: false; error: ContractError } | undefined {
	if (agent === undefined || !ACP_SLASHLESS_MODEL_AGENTS.includes(acpAgentName(agent)) || !model.includes("/")) return undefined;
	return fail("INPUT_INVALID", `\`model\` on acp is the agent's own model ID (see delegate_ctl status); \`${model}\` looks like a pi provider/id — use backend pi for pi offerings`, "model");
}
/** An ACP agent name as the backend starts it. Validation and start both read it through this. */
export const acpAgentName = (agent: string): string => agent.trim().toLowerCase();
const isOneOf = <T extends string>(values: readonly T[], value: unknown): value is T => typeof value === "string" && (values as readonly string[]).includes(value);

export const MAX_AGENT_TIMEOUT_MS = 60 * 60_000;

/** A grant is time from now, not the total time the agent has worked. */
export function validateTimeout(value: unknown, backend: BackendName): Validated<number> {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fail("INPUT_INVALID", "timeoutMs must be a positive number", "timeoutMs");
	if (backend !== "process" && value > MAX_AGENT_TIMEOUT_MS)
		return fail("INPUT_INVALID", `timeoutMs is at most ${MAX_AGENT_TIMEOUT_MS} (1 hour) per agent grant. For longer work, use delegate_ctl renew before expiry.`, "timeoutMs");
	return { ok: true, value };
}

/** Long grants get one parent reminder, ahead of the child's wrap-up. */
export function renewalDue(grantMs: number, endsAt: number, warnedUntil: number | undefined, now: number): boolean {
	return grantMs >= 30 * 60_000 && endsAt !== warnedUntil && now < endsAt && endsAt - now <= 10 * 60_000;
}

function commonFields(raw: Record<string, unknown>, backend: BackendName): Validated<CommonStartInput> {
	const out: CommonStartInput = {};
	if (raw.cwd !== undefined) {
		if (!isNonEmptyString(raw.cwd)) return fail("INPUT_INVALID", "cwd must be a non-empty string", "cwd");
		out.cwd = raw.cwd;
	}
	if (raw.timeoutMs !== undefined) {
		const timeout = validateTimeout(raw.timeoutMs, backend);
		if (!timeout.ok) return timeout;
		out.timeoutMs = timeout.value;
	}
	if (raw.sync !== undefined) return fail("INPUT_INVALID", "delegate always launches in the background; remove sync", "sync");
	if (raw.reason !== undefined) {
		if (typeof raw.reason !== "string") return fail("INPUT_INVALID", "reason must be a string", "reason");
		out.reason = raw.reason;
	}
	return { ok: true, value: out };
}

/** The largest firstDeliverableMin a delegate call may set. */
export const FIRST_DELIVERABLE_MAX_MIN = 8 * 60;

/**
 * Why a firstDeliverableMin is unusable, or undefined when it is fine: a positive number of minutes, at most
 * FIRST_DELIVERABLE_MAX_MIN, and before the budget ends. `timeoutMs` is the run's budget when known; the launch checks
 * it again against the role's default budget.
 */
export function firstDeliverableError(minutes: unknown, timeoutMs: number | undefined): string | undefined {
	if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return "firstDeliverableMin must be a positive number of minutes";
	if (minutes > FIRST_DELIVERABLE_MAX_MIN) return `firstDeliverableMin is at most ${FIRST_DELIVERABLE_MAX_MIN} minutes`;
	if (timeoutMs !== undefined && minutes * 60_000 >= timeoutMs) return `firstDeliverableMin (${minutes} min) must be before the timeout (${Math.round(timeoutMs / 60_000 * 10) / 10} min)`;
	return undefined;
}

/** Read `backend`. Omitted means pi; unknown names fail without fallback. */
export function selectBackend(raw: Record<string, unknown>): Validated<BackendName> {
	if (raw.backend === undefined) return { ok: true, value: DEFAULT_BACKEND };
	if (!isOneOf(BACKENDS, raw.backend)) return fail("UNKNOWN_BACKEND", `unknown backend ${JSON.stringify(raw.backend)}; use "pi", "acp" or "process"`, "backend");
	return { ok: true, value: raw.backend };
}

/** Validate raw `delegate` parameters into a typed start input. Pure: no IO, no defaults beyond `backend`. */
export function validateStartInput(raw: Record<string, unknown>): Validated<StartInput> {
	const backend = selectBackend(raw);
	if (!backend.ok) return backend;
	const common = commonFields(raw, backend.value);
	if (!common.ok) return common;

	if (backend.value === "process") {
		for (const field of ["role", "model", "thinking", "context", "omitAgentsMd", "agent", "sessionId", "runtime", "tui", "mode", "firstDeliverableMin", "executionEnvironment", "reason", "work", "set"]) {
			if (raw[field] !== undefined) return fail("INPUT_INVALID", `${field} is not supported on backend process`, field);
		}
		if (!isNonEmptyString(raw.command)) return fail("INPUT_INVALID", "command is required with backend process", "command");
		if (raw.task !== undefined && !isNonEmptyString(raw.task)) return fail("INPUT_INVALID", "task must be a non-empty title", "task");
		if (common.value.timeoutMs !== undefined && !Number.isSafeInteger(common.value.timeoutMs)) return fail("INPUT_INVALID", "timeoutMs must be a positive safe integer", "timeoutMs");
		return { ok: true, value: { backend: "process", command: raw.command, ...(raw.task !== undefined ? { task: raw.task as string } : {}), ...common.value } };
	}
	if (raw.command !== undefined) return fail("INPUT_INVALID", "command requires backend process", "command");
	if (backend.value === "pi") {
		for (const field of ACP_ONLY_FIELDS) {
			if (raw[field] !== undefined) return fail("FIELD_REQUIRES_ACP", `${field} is ACP-only; pass backend "acp" to use it`, field);
		}
		if (!isNonEmptyString(raw.role)) return fail("INPUT_INVALID", "role is required: a pi-delegate role name", "role");
		if (!isNonEmptyString(raw.task)) return fail("INPUT_INVALID", "task is required", "task");
		const value: PiStartInput = { backend: "pi", role: raw.role, task: raw.task, ...common.value };
		if (raw.work !== undefined) {
			const work = parseWorkContext(raw.work);
			if (!work) return fail("INPUT_INVALID", "work must contain only mode/role labels of 1–80 plain-text characters", "work");
			value.work = work;
		}
		if (raw.runtime !== undefined) {
			if (raw.runtime !== "in-process" && raw.runtime !== "oven") return fail("INPUT_INVALID", 'runtime is "in-process" or "oven"', "runtime");
			value.runtime = raw.runtime;
		}
		if (raw.tui !== undefined) {
			if (raw.tui !== "pi" && raw.tui !== "claude" && raw.tui !== "amp") return fail("INPUT_INVALID", 'tui is "pi", "claude" or "amp"', "tui");
			if (raw.runtime === "in-process") return fail("INPUT_INVALID", 'a tui child runs in oven; runtime "in-process" does not apply', "runtime");
			value.tui = raw.tui;
		}
		if (raw.model !== undefined) {
			if (!isNonEmptyString(raw.model)) return fail("INPUT_INVALID", "model must be a non-empty string", "model");
			value.model = raw.model;
		}
		if (raw.set !== undefined) {
			if (!isNonEmptyString(raw.set)) return fail("INPUT_INVALID", "set must be a non-empty model set name", "set");
			if (raw.model !== undefined) return fail("INPUT_INVALID", "set picks the role's approved model from a model set; model already names one. Pass one of them", "set");
			if (raw.tui !== undefined) return fail("INPUT_INVALID", "a tui child's model comes from its agent template; set does not apply", "set");
			value.set = raw.set;
		}
		if (raw.thinking !== undefined) {
			if (!isOneOf(PI_LAUNCH_THINKING_LEVELS, raw.thinking)) return fail("INPUT_INVALID", `thinking must be one of ${PI_LAUNCH_THINKING_LEVELS.join(", ")}`, "thinking");
			value.thinking = raw.thinking;
		}
		if (raw.context !== undefined) {
			if (raw.context !== "fork" && raw.context !== "fresh") return fail("INPUT_INVALID", 'context must be "fork" or "fresh"', "context");
			value.context = raw.context;
		}
		if (raw.omitAgentsMd !== undefined) {
			if (typeof raw.omitAgentsMd !== "boolean") return fail("INPUT_INVALID", "omitAgentsMd must be a boolean", "omitAgentsMd");
			value.omitAgentsMd = raw.omitAgentsMd;
		}
		if (raw.firstDeliverableMin !== undefined) {
			const due = firstDeliverableError(raw.firstDeliverableMin, value.timeoutMs);
			if (due) return fail("INPUT_INVALID", due, "firstDeliverableMin");
			value.firstDeliverableMin = raw.firstDeliverableMin as number;
		}
		return { ok: true, value };
	}

	if (raw.thinking !== undefined) return fail("FIELD_NOT_ON_ACP", "thinking is only supported on in-process Pi launches", "thinking");
	for (const field of PI_ONLY_FIELDS) {
		if (raw[field] !== undefined) return fail("FIELD_NOT_ON_ACP", `${field} is pi-only; an ACP child cannot receive the parent conversation`, field);
	}
	if (raw.firstDeliverableMin !== undefined) return fail("FIELD_NOT_ON_ACP", "firstDeliverableMin is pi-only; ACP runs have no first-deliverable watch", "firstDeliverableMin");
	if (!isNonEmptyString(raw.agent)) return fail("INPUT_INVALID", "agent is required with backend \"acp\"", "agent");
	const agent = acpAgentName(raw.agent);
	if (agent !== "amp") {
		for (const field of AMP_ONLY_FIELDS) {
			if (raw[field] !== undefined) return fail("FIELD_REQUIRES_AMP", `${field} is Amp-only; agent ${agent} has no ${field}`, field);
		}
	}
	let executionEnvironment: ExecutionEnvironment | undefined;
	if (raw.executionEnvironment !== undefined) {
		if (!isOneOf(EXECUTION_ENVIRONMENTS, raw.executionEnvironment)) return fail("INPUT_INVALID", 'executionEnvironment must be "local" or "orb"', "executionEnvironment");
		executionEnvironment = raw.executionEnvironment;
	}
	if (raw.task !== undefined && !isNonEmptyString(raw.task)) return fail("INPUT_INVALID", "task must be a non-empty string", "task");
	const task = raw.task as string | undefined;

	if (raw.sessionId !== undefined) {
		if (!isNonEmptyString(raw.sessionId)) return fail("INPUT_INVALID", "sessionId must be a non-empty string", "sessionId");
		for (const field of OPEN_FORBIDDEN_FIELDS) {
			if (raw[field] !== undefined) return fail("OPEN_OVERRIDE_FORBIDDEN", `opening keeps native settings; ${field} is creation-only`, field);
		}
		if (executionEnvironment && agent !== "amp") return fail("OPEN_OVERRIDE_FORBIDDEN", "only Amp accepts an executionEnvironment hint when opening a native session", "executionEnvironment");
		const value: AcpOpenInput = { backend: "acp", origin: "opened", agent, sessionId: raw.sessionId, ...common.value };
		if (task !== undefined) value.task = task;
		if (executionEnvironment) value.executionEnvironment = executionEnvironment;
		return { ok: true, value };
	}

	if (task === undefined) return fail("INPUT_INVALID", "task is required unless sessionId opens an existing session", "task");
	const value: AcpCreateInput = { backend: "acp", origin: "created", agent, task, ...common.value };
	if (raw.role !== undefined) {
		if (raw.role !== "read-only" && raw.role !== "writer") return fail("INPUT_INVALID", 'ACP role is "read-only" or "writer", not a pi-delegate role name', "role");
		value.role = raw.role;
	}
	if (raw.model !== undefined) {
		if (!isNonEmptyString(raw.model)) return fail("INPUT_INVALID", "model must be a non-empty string", "model");
		const piModel = piModelOnAcp(agent, raw.model);
		if (piModel) return piModel;
		value.model = raw.model;
	}
	if (raw.mode !== undefined) {
		// `amp --mode` takes the value as its own argument: a value that reads as an option is refused.
		if (!isNonEmptyString(raw.mode) || raw.mode.trim().startsWith("-") || /[\r\n]/.test(raw.mode)) return fail("INPUT_INVALID", "mode must be an Amp mode name: low, medium, high, ultra or a plugin mode", "mode");
		// model on Amp selects the same mode from the advertised list; one field decides.
		if (value.model !== undefined) return fail("INPUT_INVALID", "on Amp, mode and model both select the agent mode; pass mode", "mode");
		value.mode = raw.mode.trim();
	}
	// Amp runs either on this machine or in an Orb; a new Amp session names which, never an adapter default.
	if (!executionEnvironment && agent === "amp") return fail("INPUT_INVALID", 'creating an Amp session needs executionEnvironment "local" or "orb"', "executionEnvironment");
	if (executionEnvironment) value.executionEnvironment = executionEnvironment;
	return { ok: true, value };
}

/** A failure the tool layer reports by code: a contract violation, or a Coordinator error passed through. */
export class DelegateError extends Error {
	constructor(readonly code: string, message: string, readonly field?: string, readonly runId?: string) {
		super(message);
		this.name = "DelegateError";
	}
}

/** The validated value, or its contract error thrown as a DelegateError. */
export function unwrap<T>(validated: Validated<T>): T {
	if (!validated.ok) throw new DelegateError(validated.error.code, validated.error.message, validated.error.field);
	return validated.value;
}

/** Fail explicitly when the backend cannot do `action` for this run. */
export function requireAction(capabilities: BackendCapabilities, action: LifecycleAction): Validated<Capability> {
	const capability: Capability = capabilities[action];
	if (!capability.supported) return fail("ACTION_UNSUPPORTED", `${action} is not supported on the ${capabilities.backend} backend: ${capability.reason}`);
	return { ok: true, value: capability };
}

/** Validate delegate_ctl steer for a run's backend and origin. */
export function validateSteer(run: { backend: BackendName; origin?: SessionOrigin; agent?: string }, raw: Record<string, unknown>): Validated<SteerRequest> {
	if (!isNonEmptyString(raw.message)) return fail("INPUT_INVALID", "steer requires message", "message");
	const value: SteerRequest = { message: raw.message };
	if (raw.restart !== undefined) {
		if (run.backend !== "pi") return fail("FIELD_NOT_ON_ACP", "restart is pi-only", "restart");
		if (typeof raw.restart !== "boolean") return fail("INPUT_INVALID", "restart must be a boolean", "restart");
		value.restart = raw.restart;
	}
	if (raw.interrupt !== undefined) {
		if (run.backend !== "pi") return fail("FIELD_NOT_ON_ACP", "interrupt is pi-only; an ACP turn is stopped with cancel, then steered", "interrupt");
		if (typeof raw.interrupt !== "boolean") return fail("INPUT_INVALID", "interrupt must be a boolean", "interrupt");
		if (raw.interrupt) value.interrupt = true;
	}
	if (raw.model !== undefined) {
		if (run.backend === "acp" && run.origin === "opened") return fail("OPEN_OVERRIDE_FORBIDDEN", "an opened session keeps its native model", "model");
		if (!isNonEmptyString(raw.model)) return fail("INPUT_INVALID", "model must be a non-empty string", "model");
		const piModel = run.backend === "acp" ? piModelOnAcp(run.agent, raw.model) : undefined;
		if (piModel) return piModel;
		value.model = raw.model;
	}
	if (raw.timeoutMs !== undefined) {
		const timeout = validateTimeout(raw.timeoutMs, run.backend);
		if (!timeout.ok) return timeout;
		value.timeoutMs = timeout.value;
	}
	return { ok: true, value };
}

/** Cancel reaches only what the backend's scope allows. `activeTurn` says who started the turn that is running. */
export function checkCancel(capabilities: BackendCapabilities, activeTurn: "own" | "foreign" | "none"): Validated<Capability<{ scope: CancelScope }>> {
	const cancel = capabilities.cancel;
	if (!cancel.supported) return fail("ACTION_UNSUPPORTED", `cancel is not supported on the ${capabilities.backend} backend: ${cancel.reason}`);
	if (cancel.scope === "own-turns" && activeTurn === "foreign") return fail("ACTION_UNSUPPORTED", "cancelling a turn this run did not start is unsupported");
	return { ok: true, value: cancel };
}

/** Close never discards an opened session's state. */
export function checkClose(capabilities: BackendCapabilities, request: CloseRequest): Validated<Capability<{ effect: CloseEffect }>> {
	const close = capabilities.close;
	if (!close.supported) return fail("ACTION_UNSUPPORTED", `close is not supported on the ${capabilities.backend} backend: ${close.reason}`);
	if (close.effect === "disconnect" && request.discardPersistentState === true) return fail("OPEN_OVERRIDE_FORBIDDEN", "disconnect cannot discard a native session", "discardPersistentState");
	return { ok: true, value: close };
}

// ---------------------------------------------------------------------------------------------
// Pure projections

/** Project a Coordinator request. A missing delivery is "unknown", never "accepted". */
export function turnView(record: RequestRecord): AcpTurnView {
	const view: AcpTurnView = { requestId: record.id, delivery: record.delivery ?? "unknown", status: record.status, startedAt: record.startedAt, truncated: record.truncated };
	if (record.providerOutcome !== undefined) view.providerOutcome = record.providerOutcome;
	if (record.deadlineAt !== undefined) view.deadlineAt = record.deadlineAt;
	if (record.finishedAt !== undefined) view.finishedAt = record.finishedAt;
	if (record.failure !== undefined) view.failure = record.failure;
	if (record.stopReason !== undefined) view.stopReason = record.stopReason;
	if (record.usage !== undefined) view.usage = record.usage;
	if (record.requestedModel !== undefined) view.requestedModel = record.requestedModel;
	return view;
}

const REQUEST_TO_RUN: Record<RequestRecord["status"], RunStatus> = {
	running: "running",
	completed: "complete",
	cancelled: "cancelled",
	timed_out: "timeout",
	failed: "error",
};

/** Run status from the latest turn. Delivery does not finish a run: accepted and running is running. */
export function acpRunStatus(turns: readonly Pick<AcpTurnView, "status">[]): AcpRunStatus {
	const last = turns.at(-1);
	return last ? REQUEST_TO_RUN[last.status] : "idle";
}
