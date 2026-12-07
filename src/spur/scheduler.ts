import { Cron } from "croner";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

const Timestamp = Type.Number({ minimum: 0, maximum: 8.64e15 });
const TimingSchema = Type.Union([
  Type.Object({ kind: Type.Literal("interval"), milliseconds: Type.Number({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) }),
  Type.Object({ kind: Type.Literal("once"), at: Timestamp }),
  Type.Object({ kind: Type.Literal("cron"), expression: Type.String(), timezone: Type.Optional(Type.String()) }),
  // A watcher has no time of its own: it runs once, when its file meets the condition or `deadline` passes (watch.ts).
  Type.Object({
    kind: Type.Literal("watch"), target: Type.String({ minLength: 1 }), until: Type.Union([Type.Literal("idle"), Type.Literal("match"), Type.Literal("exists")]), pattern: Type.Optional(Type.String()),
    /** The file looked at, absolute: `target` itself, or the output file of the process run `target` names. */
    file: Type.String({ minLength: 1 }),
    /** The delegate process run `target` names: when it ends, so does the watch, without a message of its own. */
    run: Type.Optional(Type.String()),
    /** match: whether what the file held when the watch was set counts (`start`) or only what is written after (`now`). */
    from: Type.Union([Type.Literal("start"), Type.Literal("now")]),
    idleSeconds: Type.Number({ minimum: 1 }), intervalSeconds: Type.Number({ minimum: 1 }), deadline: Timestamp,
  }),
]);
const PhaseSchema = Type.Union([
  Type.Object({ kind: Type.Literal("idle") }),
  Type.Object({ kind: Type.Literal("pending"), since: Timestamp }),
  Type.Object({ kind: Type.Literal("active"), startedAt: Timestamp }),
  Type.Object({ kind: Type.Literal("uncertain"), startedAt: Timestamp, reason: Type.String() }),
]);
export const JobSchema = Type.Object({
  id: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$" }),
  name: Type.Optional(Type.String({ minLength: 1 })),
  prompt: Type.String({ minLength: 1 }),
  timing: TimingSchema,
  nextAt: Type.Union([Timestamp, Type.Null()]),
  enabled: Type.Boolean(),
  phase: PhaseSchema,
  lastRun: Type.Optional(Type.Object({ startedAt: Timestamp, endedAt: Timestamp, aborted: Type.Boolean() })),
  // Absent on jobs saved before these fields existed: unknown creator, no runs counted, default limit.
  origin: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("user")])),
  runs: Type.Optional(Type.Integer({ minimum: 0 })),
  totalRuns: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Paused because the user stopped a turn one of its runs started. Cleared when it is paused or resumed by hand. */
  stopped: Type.Optional(Type.Boolean()),
  /** A watcher's report, once its condition held: what its one run posts. Present: it has finished watching. */
  report: Type.Optional(Type.String()),
  maxRuns: Type.Optional(Type.Integer({ minimum: 1 })),
});
export const DEFAULT_MAX_RUNS = 25;
/** The most a job ever runs. Not configurable and not reset by resume. */
export const HARD_MAX_RUNS = 100;
export const SnapshotSchema = Type.Object({ version: Type.Literal(1), paused: Type.Boolean(), jobs: Type.Array(JobSchema) });
export type Job = Static<typeof JobSchema>;
export type Timing = Job["timing"];
export type Snapshot = Static<typeof SnapshotSchema>;
export type WatchSpec = Omit<Extract<Timing, { kind: "watch" }>, "kind">;
export type Action = "set" | "list" | "remove" | "pause" | "resume" | "run";
export type Origin = NonNullable<Job["origin"]>;
export interface Request { action: Action; id?: string; name?: string; schedule?: string; prompt?: string; timezone?: string; maxRuns?: number; /** set, a repeating interval: when its first run is, if not one interval from now. */ firstAt?: number; /** set: make a watcher instead of a timed job. */ watch?: WatchSpec }
/** Runs allowed since creation or the last resume from the limit; reaching it pauses the job. */
export function runLimit(job: Job): number { return Math.min(job.maxRuns ?? DEFAULT_MAX_RUNS, HARD_MAX_RUNS); }
/** True once a job has run the most a job ever runs; it can then only be listed, changed, or cancelled. */
export function exhausted(job: Job): boolean { return (job.totalRuns ?? 0) >= HARD_MAX_RUNS; }
const exhaustedMessage = (id: string): string => `${id} has run ${HARD_MAX_RUNS} times, the most a job runs, and has ended. If the work truly still needs it, set a new one.`;

function cron(timing: Extract<Timing, { kind: "cron" }>): Cron {
  return new Cron(timing.expression, { timezone: timing.timezone, paused: true });
}

export class ScheduleError extends Error {
  readonly field: "schedule" | "timezone";
  constructor(field: "schedule" | "timezone", message: string) {
    super(message);
    this.name = "ScheduleError";
    this.field = field;
  }
}

export function parseSchedule(schedule: string, now: number, timezone?: string, expected?: Timing["kind"]): Timing {
  if (timezone) {
    try { new Intl.DateTimeFormat("en", { timeZone: timezone }); }
    catch { throw new ScheduleError("timezone", "Timezone: enter a valid IANA name, such as America/New_York, or leave it blank for local time."); }
  }
  try {
    const timing = parseTiming(schedule, now, timezone);
    if (expected && timing.kind !== expected) throw new Error("Schedule does not match the selected kind");
    return timing;
  } catch (error) {
    const message = expected === "cron" ? "Cron: enter a valid five-field cron expression." : expected === "interval" ? "Repeat amount: enter a positive number without a + sign or units." : expected === "once" ? "Once: enter a valid positive amount or date and time." : String(error instanceof Error ? error.message : error);
    throw new ScheduleError("schedule", message);
  }
}

function parseTiming(schedule: string, now: number, timezone?: string): Timing {
  const text = schedule.trim();
  const duration = /^(\+)?(\d+(?:\.\d+)?)(ms|s|m|h|d|w)$/.exec(text);
  if (duration) {
    if (timezone) throw new Error("Timezone is only valid for cron");
    const units: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
    const milliseconds = Number(duration[2]) * units[duration[3]];
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 1 || now + milliseconds > 8.64e15) throw new Error("Invalid duration");
    return duration[1] ? { kind: "once", at: now + milliseconds } : { kind: "interval", milliseconds };
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    if (timezone) throw new Error("Timezone is only valid for cron");
    const at = Date.parse(text);
    // Date.parse normalizes impossible dates such as February 30.
    const day = Number(text.slice(8, 10));
    const month = Number(text.slice(5, 7));
    const days = new Date(Date.UTC(Number(text.slice(0, 4)), month, 0)).getUTCDate();
    if (!Number.isFinite(at) || at < 0 || day < 1 || day > days) throw new Error("Invalid timestamp");
    return { kind: "once", at };
  }
  // Five fields only: a seconds field makes a job that runs every few seconds. Saved six-field jobs still load (restore).
  if (text.split(/\s+/).length !== 5) throw new Error("a cron expression has 5 fields (minute hour day-of-month month day-of-week)");
  const timing: Timing = { kind: "cron", expression: text, ...(timezone ? { timezone } : {}) };
  cron(timing);
  return timing;
}

function next(timing: Timing, now: number): number | null {
  if (timing.kind === "watch") return null;
  if (timing.kind === "once") return timing.at;
  if (timing.kind === "interval") return now + timing.milliseconds;
  return cron(timing).nextRun(new Date(now))?.getTime() ?? null;
}

export class Scheduler {
  state: Snapshot = { version: 1, paused: false, jobs: [] };

  restore(value: unknown): void {
    if (!Check(SnapshotSchema, value)) throw new Error("Invalid spur snapshot");
    if (new Set(value.jobs.map((job) => job.id)).size !== value.jobs.length) throw new Error("Duplicate spur IDs in snapshot");
    if (value.jobs.filter((job) => job.phase.kind === "active").length > 1) throw new Error("Multiple active jobs in snapshot");
    for (const job of value.jobs) if (job.timing.kind === "cron") cron(job.timing);
    this.state = structuredClone(value);
    // Finished jobs saved before they were removed on finishing: a reported watcher whose run settled, one marked
    // `retired` when its process ended, and a one-time job that ran or whose time passed.
    this.state.jobs = this.state.jobs.filter((job) => !(job.timing.kind === "watch" && ("retired" in job || (job.report !== undefined && job.phase.kind === "idle" && job.lastRun))));
    this.prune();
    for (const job of this.state.jobs) {
      if (job.phase.kind === "active") job.phase = { kind: "uncertain", startedAt: job.phase.startedAt, reason: "Recovered active run; effects may already have occurred. Use run to acknowledge rerun risk." };
    }
  }

  apply(request: Request, now: number, origin: Origin = "user"): void {
    const { action, id } = request;
    if (action === "list") return;
    if ((action === "pause" || action === "resume") && id === undefined) {
      this.state.paused = action === "pause";
      // Runs that came due while all scheduling was paused are skipped: each job goes on at its next one.
      if (action === "resume") { for (const job of this.state.jobs) if (job.enabled) this.advance(job, now); this.prune(); }
      return;
    }
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) throw new Error("A stable ID of 1-64 letters, digits, dots, underscores, or hyphens is required");
    const job = this.state.jobs.find((item) => item.id === id);
    if (action === "set") {
      if (!request.prompt?.trim()) throw new Error("set requires prompt");
      if (job?.timing.kind === "watch" || (job && request.watch)) throw new Error(`${id} cannot be changed into or from a watcher: cancel it and set a new one`);
      if (!job && request.schedule === undefined && !request.watch) throw new Error("Creating a job requires schedule");
      if (request.schedule === undefined && request.timezone !== undefined) throw new Error("Changing timezone requires schedule");
      const timing: Timing | undefined = request.watch ? { kind: "watch", ...request.watch } : request.schedule === undefined ? undefined : parseSchedule(request.schedule, now, request.timezone);
      const nextAt = timing ? (timing.kind === "interval" && request.firstAt !== undefined ? request.firstAt : next(timing, now)) : undefined;
      if (timing?.kind === "cron" && nextAt === null) throw new ScheduleError("schedule", "Cron: this expression has no future occurrence.");
      const schedule = timing ? { timing, nextAt } : {};
      if (request.name !== undefined && !request.name.trim()) throw new Error("Name must not be blank");
      const name = request.name === undefined ? {} : { name: request.name.trim() };
      if (request.maxRuns !== undefined && (!Number.isSafeInteger(request.maxRuns) || request.maxRuns < 1 || request.maxRuns > HARD_MAX_RUNS)) throw new Error(`maxRuns must be a whole number from 1 to ${HARD_MAX_RUNS}`);
      const limit = request.maxRuns === undefined ? {} : { maxRuns: request.maxRuns };
      if (job) Object.assign(job, { ...name, ...limit, prompt: request.prompt, ...schedule });
      else this.state.jobs.push({ id, ...name, ...limit, prompt: request.prompt, timing: timing!, nextAt: schedule.nextAt!, enabled: true, phase: { kind: "idle" }, origin, runs: 0, totalRuns: 0 });
      return;
    }
    if (!job) throw new Error(`no job ${id}`);
    if (job.timing.kind === "watch" && action !== "remove") throw new Error(`${id} is a watcher: it can only be cancelled`);
    switch (action) {
      case "remove": this.state.jobs.splice(this.state.jobs.indexOf(job), 1); break;
      case "pause": job.enabled = false; delete job.stopped; break;
      case "resume":
        if (exhausted(job)) throw new Error(exhaustedMessage(id));
        job.enabled = true;
        delete job.stopped;
        // A run that came due while it was paused is skipped: it goes on at its next one, as Chonk's jobs do.
        this.advance(job, now);
        // Resuming a job stopped by its limit grants a fresh allowance.
        if ((job.runs ?? 0) >= runLimit(job)) job.runs = 0;
        // A one-time job whose time passed while it was paused can no longer run.
        this.prune();
        break;
      case "run":
        if (exhausted(job)) throw new Error(exhaustedMessage(id));
        if (job.phase.kind === "idle" || job.phase.kind === "uncertain") job.phase = { kind: "pending", since: now };
        break;
    }
  }

  /** One-time jobs that will never run again: idle with no next run. A run in flight, queued or uncertain stays. */
  private prune(): void {
    this.state.jobs = this.state.jobs.filter((job) => !(job.timing.kind === "once" && job.nextAt === null && job.phase.kind === "idle"));
  }

  private advance(job: Job, now: number): boolean {
    if (job.nextAt === null || job.nextAt > now) return false;
    if (job.timing.kind === "once" || job.timing.kind === "watch") job.nextAt = null;
    else if (job.timing.kind === "cron") job.nextAt = next(job.timing, now);
    else job.nextAt += (Math.floor((now - job.nextAt) / job.timing.milliseconds) + 1) * job.timing.milliseconds;
    return true;
  }

  tick(now: number): boolean {
    let changed = false;
    // While all scheduling is paused nothing comes due; resume skips what was missed.
    if (this.state.paused) return changed;
    for (const job of this.state.jobs) {
      if (!job.enabled) continue;
      const dueAt = job.nextAt;
      if (this.advance(job, now)) {
        changed = true;
        if (job.phase.kind === "idle") job.phase = { kind: "pending", since: dueAt! };
      }
    }
    return changed;
  }

  admit(now: number): Job | undefined {
    if (this.state.paused || this.state.jobs.some((job) => job.phase.kind === "active")) return;
    let first: Job | undefined;
    for (const job of this.state.jobs) {
      if (job.phase.kind !== "pending" || !job.enabled) continue;
      if (!first || (first.phase.kind === "pending" && job.phase.since < first.phase.since)) first = job;
    }
    if (first) {
      first.phase = { kind: "active", startedAt: now };
      first.runs = (first.runs ?? 0) + 1;
      first.totalRuns = (first.totalRuns ?? 0) + 1;
      if (first.runs >= runLimit(first) || exhausted(first)) first.enabled = false;
    }
    return first;
  }

  /**
   * The active run ended. Aborted: a repeating job is paused, since the user stopped it; the others go on. A watcher
   * has posted its one report and a one-time job has had its run: both are removed. Returns the job it paused.
   */
  settle(now: number, aborted: boolean): Job | undefined {
    let stopped: Job | undefined;
    for (let i = this.state.jobs.length - 1; i >= 0; i--) {
      const job = this.state.jobs[i]!;
      if (job.phase.kind !== "active") continue;
      if (job.timing.kind === "watch" || job.timing.kind === "once") { this.state.jobs.splice(i, 1); continue; }
      this.advance(job, now);
      job.lastRun = { startedAt: job.phase.startedAt, endedAt: now, aborted };
      job.phase = { kind: "idle" };
      if (aborted && job.enabled) {
        job.enabled = false;
        job.stopped = true;
        stopped = job;
      }
    }
    return stopped;
  }

  /** A watcher's condition held (or its deadline passed): its report waits to be posted, and it watches no more. */
  report(id: string, text: string, now: number): boolean {
    const job = this.state.jobs.find((item) => item.id === id);
    if (!job || job.timing.kind !== "watch" || job.report !== undefined) return false;
    job.report = text;
    if (job.phase.kind === "idle") job.phase = { kind: "pending", since: now };
    return true;
  }

  /** A watcher's process ended before its condition held: it is removed and posts nothing; Pi's completion notice says how the process ended. */
  retire(id: string): boolean {
    const index = this.state.jobs.findIndex((item) => item.id === id && item.timing.kind === "watch" && item.report === undefined);
    if (index < 0) return false;
    this.state.jobs.splice(index, 1);
    return true;
  }

  orphan(): boolean {
    let changed = false;
    for (const job of this.state.jobs) if (job.phase.kind === "active") {
      job.phase = { kind: "uncertain", startedAt: job.phase.startedAt, reason: "Pi became idle without settlement; admission may have failed. Use run to acknowledge rerun risk." };
      changed = true;
    }
    return changed;
  }
}

const units = [
  { label: "Minutes", suffix: "m", milliseconds: 60000 },
  { label: "Hours", suffix: "h", milliseconds: 3600000 },
  { label: "Seconds", suffix: "s", milliseconds: 1000 },
  { label: "Days", suffix: "d", milliseconds: 86400000 },
  { label: "Weeks", suffix: "w", milliseconds: 604800000 },
  { label: "Milliseconds", suffix: "ms", milliseconds: 1 },
];
function durationUnit(milliseconds: number) {
  let best = units[units.length - 1];
  for (const unit of units) if (milliseconds % unit.milliseconds === 0 && unit.milliseconds > best.milliseconds) best = unit;
  return best;
}
function timingLabel(timing: Timing): string {
  if (timing.kind === "watch") return `watch ${timing.target} until ${timing.until}${timing.pattern ? ` /${timing.pattern}/` : ""}`;
  if (timing.kind === "once") return `Once at ${new Date(timing.at).toLocaleString()}`;
  if (timing.kind === "cron") return `Cron ${timing.expression}${timing.timezone ? ` · ${timing.timezone}` : ""}`;
  const unit = durationUnit(timing.milliseconds);
  return `Every ${timing.milliseconds / unit.milliseconds} ${unit.label.toLowerCase()}`;
}
export function scheduleLabel(job: Job): string { return timingLabel(job.timing); }
