import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Scheduler, runLimit, exhausted, DEFAULT_MAX_RUNS, HARD_MAX_RUNS, type Job, type Origin, type Request, scheduleLabel } from "./scheduler.ts";
import { ConversationStorage } from "./storage.ts";
import { pollFile, type PollState } from "./watch.ts";
import type { ActivityCoordinator } from "../ui/activity.ts";
import { processRun } from "../process-backend.ts";

export const SNAPSHOT_TYPE = "pi-spur:snapshot";
export const PROMPT_TYPE = "pi-spur:prompt";
/** `checkin`, `cron` or `watch`: the tool that makes this job. */
export const kindOf = (job: Job): "checkin" | "cron" | "watch" => (job.timing.kind === "cron" ? "cron" : job.timing.kind === "watch" ? "watch" : "checkin");

/**
 * What a run posts: `[check-in <id>] <note>` or `[cron <id>] <note>`, as Chonk's jobs do (its intent 0055). A repeating
 * job adds which run this is and how to stop it; a run that reaches a limit says what became of the job. Read after admit.
 */
export function firedPrompt(job: Job): string {
  // A watcher posts its report, once: `[watch <target>] <reason> · <note>` over the file's last lines.
  if (job.timing.kind === "watch") return job.report ?? `[watch ${job.timing.target}] ${job.prompt}`;
  const runs = job.runs ?? 0, total = job.totalRuns ?? 0, limit = runLimit(job);
  const ends = exhausted(job), pauses = !ends && runs >= limit;
  const kind = kindOf(job);
  const again = job.timing.kind === "interval" && !ends && !pauses ? ` · again in ${job.timing.milliseconds / 60_000} min` : "";
  const text = `[${kind === "cron" ? "cron" : "check-in"} ${job.id}] ${job.prompt}${again}`;
  if (ends) return `${text}\n\n[Run ${total} of ${HARD_MAX_RUNS}, the most a job runs: this job has ended. Do what the note asks. If the work truly still needs it, set a new one.]`;
  if (pauses) return `${text}\n\n[Run ${runs} of ${limit}, its run limit: this job is now paused. Do what the note asks. Do not resume it on your own: if it is still needed, tell the user, who can resume it for ${limit} more runs.]`;
  if (job.timing.kind === "once") return text;
  const cancel = `cancel it: ${kind} {"action":"cancel","id":"${job.id}"}`;
  const stop = job.origin === "agent" ? `Then, if its purpose is met, blocked, or no longer useful, ${cancel}.`
    : job.origin === "user" ? "Do not cancel or pause it yourself: the user made it. If it seems no longer needed, ask them."
    : `Then, if you made this job and its purpose is met, blocked, or no longer useful, ${cancel}. If the user made it, ask first.`;
  return `${text}\n\n[Run ${runs} of ${limit}${total > runs ? ` (${total} of ${HARD_MAX_RUNS} in all)` : ""}. Do what the note asks first. ${stop}]`;
}
/** First line of a set result: what was made, and plainly whether it repeats. */
export function setSummary(job: Job): string {
  const made = `${job.id} set (${scheduleLabel(job)}).`;
  return job.timing.kind === "once" ? made : `${made} It REPEATS until cancelled, at most ${runLimit(job)} runs before it pauses: cancel it when its purpose is met.`;
}

const Action = Type.Union(["set", "list", "cancel", "pause", "resume", "run"].map((action) => Type.Literal(action)));
const Id = Type.Optional(Type.String({ description: "A job id (job_…) from list. With set: change that job instead of making a new one. With pause or resume: that job; without it, all scheduling." }));
const Note = Type.Optional(Type.String({ description: "What to do or check when it runs: the message you get. Say in it when the job is finished." }));
const MaxRuns = Type.Optional(Type.Integer({ minimum: 1, maximum: HARD_MAX_RUNS, description: `The job pauses itself after this many runs. Default ${DEFAULT_MAX_RUNS}, at most ${HARD_MAX_RUNS}. Raise it only when the work needs more runs.` }));
const CheckinParameters = Type.Object({
  action: Action,
  minutes: Type.Optional(Type.Number({ minimum: 0.05, description: "Run once after this many minutes; with everyMinutes, the first run." })),
  everyMinutes: Type.Optional(Type.Number({ minimum: 0.05, description: "Repeat at this interval until cancelled." })),
  at: Type.Optional(Type.String({ description: "Run once at this moment: an ISO date and time with its offset, as 2027-06-01T09:00:00-04:00." })),
  note: Note, maxRuns: MaxRuns, id: Id,
});
const CronParameters = Type.Object({
  action: Action,
  cron: Type.Optional(Type.String({ description: "A standard 5-field expression: minute hour day-of-month month day-of-week." })),
  timezone: Type.Optional(Type.String({ description: "An IANA time zone the expression is read in, as America/New_York. Absent: this machine's." })),
  note: Note, maxRuns: MaxRuns, id: Id,
});
/** Said in both tools, in Chonk's words (its intent 0055): what a run costs, when to cancel, the limits. */
const STOP = `A repeating job costs a turn at every run: say in the note when it is finished, and cancel it as soon as its purpose is met. It pauses itself after maxRuns runs (default ${DEFAULT_MAX_RUNS}); resume allows that many more, and it ends for good after ${HARD_MAX_RUNS} runs in all. Do not resume a job paused at its limit, or raise maxRuns to keep it going, unless the user asks; tell them it stopped. `;
const ACTIONS = "set with an `id` changes that job (its note, schedule or maxRuns) and keeps its run count. list: all jobs. cancel: remove job `id`. pause and resume: stop and restart job `id`'s runs, or all scheduling without an id (a paused job skips its due runs; a resume goes on at the next one). run: run job `id` once when Pi is idle. ";
/** Which tool a need calls for, said in both so the choice is made before a job exists (Chonk's intent 0055). */
const WHICH = "Which to use: to wait for a delegate child or a process to finish, delegate_ctl wait; to be told when a process prints a line or goes quiet, or when a file appears, watch; to look once later, checkin with minutes or at; to look again and again for a while, checkin with everyMinutes or cron, cancelled when the work is done. A schedule the user wants to keep (every morning, every weekday) does not belong here: these jobs stop when Pi closes and pause at their run limit, so say so and let the user set it up outside this conversation. ";
const WatchParameters = Type.Object({
  action: Type.Optional(Type.Union(["set", "list", "cancel"].map((action) => Type.Literal(action)))),
  target: Type.Optional(Type.String({ description: "What to watch: the runId of a process you started with delegate (its output), or a file path (a log, or a file something is yet to write)." })),
  until: Type.Optional(Type.Union([Type.Literal("match"), Type.Literal("idle"), Type.Literal("exists")])),
  pattern: Type.Optional(Type.String({ description: "until=match: a regular expression, tried on each whole line." })),
  from: Type.Optional(Type.Union([Type.Literal("start"), Type.Literal("now")], { description: "until=match: whether lines already in the file count (start) or only lines written from now on (now). Default: start for a runId, now for a file path." })),
  idleSeconds: Type.Optional(Type.Number({ default: 60, minimum: 5 })),
  intervalSeconds: Type.Optional(Type.Number({ default: 10, minimum: 2 })),
  timeoutMinutes: Type.Optional(Type.Number({ default: 240, minimum: 1 })),
  note: Type.Optional(Type.String({ description: "Reminder to yourself of why you are watching, included in the report." })),
  id: Type.Optional(Type.String({ description: "A job id (job_…) from list, for cancel." })),
});
type WatchParams = { action?: string; target?: string; until?: string; pattern?: string; from?: "start" | "now"; idleSeconds?: number; intervalSeconds?: number; timeoutMinutes?: number; note?: string; id?: string };
type Params = { action: string; id?: string; note?: string; maxRuns?: number; minutes?: number; everyMinutes?: number; at?: string; cron?: string; timezone?: string };

export function installSpur(pi: ExtensionAPI, activity: ActivityCoordinator): void {
  let scheduler = new Scheduler();
  let context: ExtensionContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let generation = 0;
  let storage: ConversationStorage | undefined;
  let storageError: string | undefined;
  let savedState = "";
  let agentRunning = false;
  let reservation: { generation: number; phase: "admitting" | "started" } | undefined;
  /** Each watcher's last look and when its next one is due. In memory: after a reload a watcher starts looking afresh. */
  const looks = new Map<string, { state?: PollState; nextAt: number }>();
  const pathOf = (target: string): string => resolve(context?.cwd ?? process.cwd(), target.startsWith("~/") ? homedir() + target.slice(1) : target);
  /** Look at the files of the watchers that are due; true when one of them reported or ended. */
  const watch = (now: number): boolean => {
    let changed = false;
    for (const job of scheduler.state.jobs) {
      if (job.timing.kind !== "watch" || job.report !== undefined || job.retired !== undefined) { looks.delete(job.id); continue; }
      const look = looks.get(job.id) ?? { nextAt: 0 };
      if (now < look.nextAt) continue;
      // Its process ended before the condition held: Pi's completion notice says how, with the output's end, so the
      // watcher ends without a message of its own instead of waking the agent a second time at its deadline.
      const run = job.timing.run === undefined ? undefined : processRun(job.timing.run);
      if (run && run.status !== "running") {
        // What it wrote last is read to its end first, so a line printed just before it ended is not lost.
        let state = look.state, last: ReturnType<typeof pollFile> | undefined;
        try { for (let i = 0; i < 64; i++) { last = pollFile(job.timing, job.prompt, state, now, true); if ("report" in last || last.next.offset >= last.next.size) break; state = last.next; } }
        catch { last = undefined; }
        if (last && "report" in last && !/the watch timed out/.test(last.report.split("\n")[0]!)) { changed = scheduler.report(job.id, last.report, now) || changed; looks.delete(job.id); continue; }
        changed = scheduler.retire(job.id, `its process ended (${run.status}${run.exitCode === undefined || run.exitCode === null ? "" : `, exit ${run.exitCode}`})`) || changed;
        looks.delete(job.id);
        continue;
      }
      let result: ReturnType<typeof pollFile>;
      try { result = pollFile(job.timing, job.prompt, look.state, now); }
      catch (error) { result = { report: `[watch ${job.timing.target}] the watch failed: ${error instanceof Error ? error.message : String(error)}${job.prompt ? ` · ${job.prompt}` : ""}` }; }
      if ("report" in result) { changed = scheduler.report(job.id, result.report, now) || changed; looks.delete(job.id); }
      else looks.set(job.id, { state: result.next, nextAt: now + job.timing.intervalSeconds * 1000 });
    }
    for (const id of looks.keys()) if (!scheduler.state.jobs.some((job) => job.id === id)) looks.delete(id);
    return changed;
  };

  const describe = (): string => {
    const lines = [`Scheduling: ${scheduler.state.paused ? "paused (resume without an id restarts it)" : "on"}`];
    for (const job of scheduler.state.jobs) {
      const runs = job.runs ?? 0, limit = runLimit(job), total = job.totalRuns ?? 0;
      if (job.timing.kind === "watch") {
        lines.push(`${job.id} watch: ${scheduleLabel(job)} · ${job.retired !== undefined ? `stopped: ${job.retired}` : job.report !== undefined ? (job.phase.kind === "idle" ? "reported" : "reporting") : `watching, gives up ${new Date(job.timing.deadline).toLocaleString()}`}${job.prompt ? ` · ${job.prompt}` : ""}`);
        continue;
      }
      const state = exhausted(job) ? `ended after ${HARD_MAX_RUNS} runs` : !job.enabled ? (runs >= limit ? "paused at its run limit" : job.stopped ? "paused after the user stopped its run" : "paused") : job.phase.kind;
      lines.push(`${job.id} ${kindOf(job)}: ${scheduleLabel(job)} · run ${runs} of ${limit}${total > runs ? ` (${total} of ${HARD_MAX_RUNS} in all)` : ""} · ${state} · next ${job.nextAt === null ? "none" : new Date(job.nextAt).toLocaleString()}${job.origin ? ` · made by ${job.origin === "agent" ? "you" : "the user"}` : ""} · ${job.prompt}`);
      if (job.lastRun) lines.push(`  last run: ${new Date(job.lastRun.startedAt).toLocaleString()} to ${new Date(job.lastRun.endedAt).toLocaleString()}${job.lastRun.aborted ? " (aborted)" : ""}`);
      if (job.phase.kind === "uncertain") lines.push(`  ${job.phase.reason}`);
    }
    if (!scheduler.state.jobs.length) lines.push("(no jobs)");
    return lines.join("\n");
  };
  const save = (): void => {
    if (storageError) throw new Error(storageError);
    const nativeFile = context?.sessionManager.getSessionFile();
    const native = !!nativeFile && existsSync(nativeFile);
    if (!native) storage?.save(scheduler.state, false);
    pi.appendEntry(SNAPSHOT_TYPE, structuredClone(scheduler.state));
    savedState = JSON.stringify(scheduler.state);
    if (native) storage?.save(scheduler.state, true);
    updateActivity();
  };
  const updateActivity = (): void => activity.setSpur(structuredClone(scheduler.state));
  const notify = (text: string, type: "info" | "warning" | "error" = "info"): void => context?.ui.notify(text, type);
  const stop = (): void => {
    generation++;
    if (timer) clearInterval(timer);
    timer = undefined;
    context = undefined;
    reservation = undefined;
    agentRunning = false;
    storage?.close();
    storage = undefined;
  };
  const dispatch = (epoch: number): void => {
    if (epoch !== generation || !context) return;
    try {
      const now = Date.now();
      let changed = scheduler.tick(now);
      if (!scheduler.state.paused) changed = watch(now) || changed;
      if (reservation?.phase === "admitting" && context.isIdle()) {
        changed = scheduler.orphan() || changed;
        reservation = undefined;
        notify("A scheduled job did not start cleanly. Check Schedules in the Activity view for uncertain jobs.", "warning");
      }
      if (changed) save();
      if (agentRunning || !context.isIdle() || context.hasPendingMessages() || reservation !== undefined) return;
      const job = scheduler.admit(now);
      if (!job) return;
      reservation = { generation: epoch, phase: "admitting" };
      save();
      if (exhausted(job)) notify(`Scheduled job ${job.id} has run ${HARD_MAX_RUNS} times, the most a job runs, and has ended.`, "warning");
      else if (!job.enabled) notify(`Scheduled job ${job.id} reached its limit of ${runLimit(job)} runs and is paused. Resume it in the Activity view (Schedules, P) to allow ${runLimit(job)} more.`, "warning");
      pi.sendMessage({
        customType: PROMPT_TYPE,
        content: firedPrompt(job),
        display: true,
        details: { id: job.id, startedAt: now },
      }, { triggerTurn: true });
    } catch (error) {
      scheduler.state.paused = true;
      notify(`Scheduling paused: ${String(error)}`, "error");
      if (timer) clearInterval(timer);
      timer = undefined;
    }
  };
  const restore = (ctx: ExtensionContext, tree = false): void => {
    stop();
    context = ctx;
    scheduler = new Scheduler();
    storageError = undefined;
    const branch = ctx.sessionManager.getBranch();
    try {
      storage = new ConversationStorage({ sessionId: ctx.sessionManager.getSessionId(), nativeFile: ctx.sessionManager.getSessionFile(), cwd: ctx.sessionManager.getCwd(), sessionDir: ctx.sessionManager.getSessionDir() });
      let snapshotFound = false;
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry.type !== "custom" || entry.customType !== SNAPSHOT_TYPE) continue;
        scheduler.restore(entry.data);
        snapshotFound = true;
        break;
      }
      if (!snapshotFound && !tree) {
        const snapshot = storage.loadPrechat();
        if (snapshot) {
          scheduler.restore(snapshot);
          pi.appendEntry(SNAPSHOT_TYPE, structuredClone(scheduler.state));
        }
      }
      savedState = JSON.stringify(scheduler.state);
      const nativeFile = ctx.sessionManager.getSessionFile();
      if (nativeFile && existsSync(nativeFile)) storage.markNative();
    } catch (error) {
      storageError = String(error);
      scheduler.state.paused = true;
      notify(`Scheduled jobs cannot be restored from their newest snapshot: ${String(error)}`, "error");
      return;
    }
    if (scheduler.state.jobs.some((job) => job.phase.kind === "uncertain")) notify("A scheduled job was running when Pi last stopped; its effects may already have happened. Run now in the Activity view (Schedules) runs it again.", "warning");
    const epoch = generation;
    timer = setInterval(() => dispatch(epoch), 250);
    timer.unref();
    updateActivity();
  };
  const manage = (request: Request, origin?: Origin): string => {
    if (!context) throw new Error("Spur session is not ready");
    const previous = structuredClone(scheduler.state);
    try {
      scheduler.apply(request, Date.now(), origin);
      if (request.action !== "list") save();
    } catch (error) { scheduler.state = previous; throw error; }
    return describe();
  };

  activity.setSpurControl(manage);
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx, true));
  pi.on("message_end", () => {
    const nativeFile = context?.sessionManager.getSessionFile();
    if (nativeFile && existsSync(nativeFile)) {
      try { storage?.markNative(); } catch (error) { storageError = String(error); notify(storageError, "error"); }
    }
  });
  pi.on("session_shutdown", () => {
    try { if (context && !storageError && JSON.stringify(scheduler.state) !== savedState) save(); }
    finally { stop(); }
  });
  pi.on("agent_start", () => {
    agentRunning = true;
    if (reservation?.generation === generation) reservation.phase = "started";
  });
  pi.on("agent_settled", (event) => {
    if (!context) { agentRunning = false; return; }
    try {
      const isOurTurn = reservation?.generation === generation;
      const ev = event as any;
      const abortingOurActive = ev.aborted && scheduler.state.jobs.some((j) => j.phase.kind === "active");
      if (isOurTurn || abortingOurActive) {
        const stopped = scheduler.settle(Date.now(), ev.aborted);
        reservation = undefined;
        try { save(); }
        catch (error) { storageError = String(error); scheduler.state.paused = true; notify(storageError, "error"); }
        if (stopped) notify(`Scheduled job ${stopped.id} is paused, since you stopped its run. Resume it in the Activity view (Schedules, P).`, "warning");
      }
    } finally { agentRunning = false; }
  });
  /** One tool call, for either tool: the action's own checks, then the scheduler through `manage`. Returns the result text. */
  const act = (kind: "checkin" | "cron", params: Params): string => {
    const { action, id } = params;
    if (action === "list") return manage({ action: "list" });
    const job = id === undefined ? undefined : scheduler.state.jobs.find((item) => item.id === id);
    if (id !== undefined && !job) throw new Error(`no job ${id}\n\n${describe()}`);
    if (job?.timing.kind === "watch" && action !== "cancel") throw new Error(`${job.id} is a watcher: it can only be cancelled`);
    if (action === "pause" || action === "resume") return `${action === "pause" ? "paused" : "resumed"} ${id ?? "all scheduling"}${action === "resume" && job && !job.enabled && (job.runs ?? 0) >= runLimit(job) && !exhausted(job) ? ` for ${runLimit(job)} more runs` : ""}\n\n${manage({ action, id }, "agent")}`;
    if (action !== "set") {
      if (!job) throw new Error(`${action} needs an id\n\n${describe()}`);
      const listing = manage({ action: action === "cancel" ? "remove" : "run", id }, "agent");
      return `${action === "cancel" ? `cancelled ${id}` : `${id} runs once when Pi is idle; its schedule did not move`}\n\n${listing}`;
    }
    const now = Date.now();
    const milliseconds = (minutes: number) => Math.round(minutes * 60_000);
    let schedule: string | undefined, firstAt: number | undefined, timezone: string | undefined;
    if (kind === "cron") {
      timezone = params.timezone;
      schedule = params.cron ?? (timezone !== undefined && job?.timing.kind === "cron" ? job.timing.expression : undefined);
    } else if (params.at !== undefined) {
      if (params.minutes !== undefined) throw new Error("give `at` or `minutes`, not both");
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(params.at.trim())) throw new Error("`at` is an ISO date and time with its offset, as 2027-06-01T09:00:00-04:00");
      if (!(Date.parse(params.at.trim()) > now)) throw new Error("`at` is in the past, or not a date that exists");
      schedule = params.at;
    } else if (params.everyMinutes !== undefined) {
      schedule = `${milliseconds(params.everyMinutes)}ms`;
      if (params.minutes !== undefined) firstAt = now + milliseconds(params.minutes);
    } else if (params.minutes !== undefined) {
      // A repeating check-in keeps repeating: `minutes` alone moves its next run.
      if (job?.timing.kind === "interval") { schedule = `${job.timing.milliseconds}ms`; firstAt = now + milliseconds(params.minutes); }
      else schedule = `+${milliseconds(params.minutes)}ms`;
    }
    const request = { action: "set" as const, ...(schedule === undefined ? {} : { schedule }), ...(timezone === undefined ? {} : { timezone }), ...(firstAt === undefined ? {} : { firstAt }), ...(params.maxRuns === undefined ? {} : { maxRuns: params.maxRuns }) };
    if (job) {
      if (kindOf(job) !== kind) throw new Error(`${job.id} is a ${kindOf(job)}: change it with the ${kindOf(job)} tool`);
      return `changed ${job.id}\n\n${manage({ ...request, id: job.id, prompt: params.note?.trim() ? params.note : job.prompt }, "agent")}`;
    }
    if (!params.note?.trim() || schedule === undefined) throw new Error(kind === "cron" ? "set needs a cron expression and a note" : "set needs a note and minutes, everyMinutes or at");
    const made = `job_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const listing = manage({ ...request, id: made, prompt: params.note }, "agent");
    return `${setSummary(scheduler.state.jobs.find((item) => item.id === made)!)}\n\n${listing}`;
  };
  const execute = (kind: "checkin" | "cron") => async (_id: string, params: Params) => ({ content: [{ type: "text" as const, text: act(kind, params) }], details: structuredClone(scheduler.state) });
  pi.registerTool({
    name: "checkin",
    label: "Check-in",
    description: "Timed check-ins in this conversation while Pi stays open: at the time you set you get a message `[check-in <id>] <note>`, so you can look at progress without the user asking. set: once after `minutes`, or once at `at` (an ISO date and time with its offset); with `everyMinutes` it repeats (first after `minutes` when given, else after `everyMinutes`). The `note` says what to check. "
      + WHICH + STOP + ACTIONS,
    promptSnippet: "Timed check-ins in this conversation: a message back to you once (minutes, at) or repeatedly (everyMinutes) while Pi stays open.",
    promptGuidelines: [
      "checkin and cron schedule messages to yourself in this conversation while Pi stays open: checkin for once (minutes or at) or a repeat (everyMinutes), cron for calendar or wall-clock times. list before changing jobs; set with an id changes that job and keeps its run count, rather than making a duplicate.",
      "A repeating checkin or cron costs a full turn at every run. Say in the note when it is finished, and cancel a job you made as soon as its purpose is met. Prefer a one-time check-in when one look is enough, and a tool that waits (delegate_ctl wait for a delegate child or process, watch for a line in a process's output, quiet output, or a file to appear) over a repeating job when you are waiting for something to finish. Never cancel or pause a job the user made: ask.",
      `Every checkin or cron job pauses itself after maxRuns runs (default ${DEFAULT_MAX_RUNS}) and ends for good after ${HARD_MAX_RUNS} runs in all. Do not resume a job paused at its limit, or raise maxRuns to keep it going, unless the user asks; tell the user it stopped.`,
      "checkin and cron pause/resume without an id stop and restart all scheduling; with an id, one job. Neither pause nor cancel stops a run already in progress. A resumed job goes on at its next run. run does not override a paused job or paused scheduling: say so instead of pretending it ran. Escape during a job's turn pauses that job: never resume a job or scheduling the user paused unless they ask.",
      "Scheduled runs that come due while one is pending or active are absorbed, and missed runs happen once, not as a backlog; a successful set or run is not proof the job ran. For a job listed as uncertain, use run only after the user accepts possible duplicate effects. Jobs belong to this conversation and stop when Pi closes.",
    ],
    parameters: CheckinParameters,
    execute: execute("checkin"),
  });
  const watchAct = (params: WatchParams): string => {
    const action = params.action ?? "set";
    if (action === "list") return manage({ action: "list" });
    if (action === "cancel") {
      if (!params.id) throw new Error(`cancel needs an id\n\n${describe()}`);
      return `cancelled ${params.id}\n\n${manage({ action: "remove", id: params.id }, "agent")}`;
    }
    if (!params.target || !params.until) throw new Error("set needs a target and until.");
    if ((params.until as string) === "exit") throw new Error("until is match, idle or exists. When a process or a delegate child ends you are told without a watch, and a watch on a process run ends with it.");
    if (params.until !== "idle" && params.until !== "match" && params.until !== "exists") throw new Error("until is match, idle or exists.");
    if (params.until === "match") {
      if (!params.pattern) throw new Error("until=match needs a pattern.");
      try { new RegExp(params.pattern, "mu"); }
      catch (error) { throw new Error(`bad pattern: ${error instanceof Error ? error.message : String(error)}`); }
    }
    const run = processRun(params.target);
    if (run && run.status !== "running") throw new Error(`${params.target} has already ended (${run.status}): read its result with delegate_ctl instead of watching it`);
    // Shaped like a run id and not a process this session knows: a typo, or an agent's run. Not a file to wait hours for.
    if (!run && /^[a-z][a-z-]*-[0-9a-f]{8}-[0-9a-f]{4}-/.test(params.target) && !existsSync(pathOf(params.target))) throw new Error(`${params.target} is not a process run of this session. watch takes the runId of a process started with delegate, or a file path; when a delegate child agent ends you are told without a watch.`);
    const file = run ? run.outputFile : pathOf(params.target);
    // A file that is not there yet is waited for; something that is there and is not a file is refused.
    if (existsSync(file) && !statSync(file).isFile()) throw new Error(`${file} is not a regular file`);
    const made = `job_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const note = params.note?.trim() ? params.note : `watch ${params.target} until ${params.until}`;
    const listing = manage({ action: "set", id: made, prompt: note, watch: {
      target: params.target, file, ...(run ? { run: params.target } : {}), from: params.from ?? (run ? "start" : "now"),
      until: params.until, ...(params.pattern ? { pattern: params.pattern } : {}),
      idleSeconds: params.idleSeconds ?? 60, intervalSeconds: params.intervalSeconds ?? 10, deadline: Date.now() + (params.timeoutMinutes ?? 240) * 60_000,
    } }, "agent");
    return `Watching ${params.target} until ${params.until}, as ${made}.${run ? " It ends with the process, whose own completion notice you still get." : existsSync(file) ? "" : ` ${file} is not there yet: the watch waits for it.`} You get a message when it happens.\n\n${listing}`;
  };
  pi.registerTool({
    name: "watch",
    label: "Watch",
    description: "Watch a process's output or a file in the background and get one message back when something happens, so you can answer the user now and react later. target: the runId of a process you started with delegate, or a file path. until: match (a whole line matches the regex pattern; for a runId every line since it started counts, for a file path only lines written from now on, unless `from` says otherwise), idle (nothing is written for idleSeconds: a sign of a stall or a pause, not proof that the work finished, since healthy work can be silent), or exists (the file is there). match and idle wait for a file that is not there yet. The report arrives in this conversation as a new message starting with [watch <target>], with the matched line and the output's last lines, when the condition holds or after timeoutMinutes; a watcher reports once and cannot run away. A watch on a runId ends silently when its process ends first: the completion notice you get anyway carries the exit status and the output's end, so 'tell me when it prints X or dies' is one watch. It is one of your jobs: list shows them, cancel (id) removes one. Not for a delegate child agent (you are told when it ends) or for something remote, such as CI: run that provider's own wait command as a delegate process. Watchers look only while Pi is open and scheduling is on; output written while it is paused is read on resume, the deadline keeps running, and after a reload a watcher starts again from where `from` says.",
    promptSnippet: "Watch a process's output or a file in the background: one message back when a line matches, it goes quiet, or the file appears.",
    parameters: WatchParameters,
    execute: async (_id: string, params: WatchParams) => ({ content: [{ type: "text" as const, text: watchAct(params) }], details: structuredClone(scheduler.state) }),
  });
  pi.registerTool({
    name: "cron",
    label: "Cron",
    description: "Recurring jobs on a cron schedule in this conversation while Pi stays open: `cron` is a standard 5-field expression (minute hour day-of-month month day-of-week), read in this machine's local time zone unless `timezone` names another (an IANA name, as America/New_York), and each time it matches you get a message `[cron <id>] <note>`. set: needs `cron` and a `note` saying what to do. "
      + WHICH + STOP + ACTIONS
      + "A cron that came due while Pi was busy or closed runs once, not once per missed run.",
    promptSnippet: "Recurring jobs on a cron schedule in this conversation: a message back to you at calendar or wall-clock times while Pi stays open.",
    parameters: CronParameters,
    execute: execute("cron"),
  });
  pi.registerCommand("spur", {
    description: "Where scheduled jobs are: the Activity view",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui") { ctx.ui.notify("Scheduled jobs are managed with the checkin and cron tools.", "error"); return; }
      ctx.ui.notify("Scheduled jobs appear in the Activity view, on the Schedules tab; the agent makes and changes them with its checkin and cron tools.", "info");
    },
  });
}
