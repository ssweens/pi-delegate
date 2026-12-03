// Polling a file until a condition holds, for the watch jobs: Chonk's watch.ts, with a file where Chonk has a tmux pane.
// A process started through delegate writes its output to a file, so this watches a process's output as well as any
// log or a file that is yet to be written. When a process ends is delegate's own news (its completion notice,
// `delegate_ctl wait`), so there is no `exit` here: a watcher on a process run ends with it (logic.ts).
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { WatchSpec } from "./scheduler.ts";

/**
 * What one look carries to the next: how far the file is read (to the end of its last whole line), and when it last
 * changed. `seen` is false while the file is not there. Kept in memory, not in the conversation: a look every few
 * seconds is not history.
 */
export interface PollState { offset: number; size: number; mtimeMs: number; changedAt: number; seen: boolean }
/** The most one look reads. More than this written between looks is read at the next ones: nothing is skipped. */
const LOOK = 1024 * 1024;
const TAIL_BYTES = 64 * 1024;
const TAIL_LINES = 40;
const LINE = 500;

function bytes(fd: number, from: number, to: number): Buffer {
  const buffer = Buffer.allocUnsafe(Math.max(0, to - from));
  return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, from));
}
const tail = (fd: number, size: number): string => bytes(fd, Math.max(0, size - TAIL_BYTES), size).toString("utf8").replace(/\n$/, "").split("\n").slice(-TAIL_LINES).join("\n");

/**
 * One look at the file: the report when the condition holds, the file cannot be read or the watch timed out; else the
 * state to carry on with.
 * - `match` tries the pattern on the whole lines written since the last look, so a line is not missed when a screenful
 *   arrives between looks, and not cut in two when a look lands mid-line (a last line left without its newline is tried
 *   once the file stops growing, or at the `final` look, when its writer has ended). The first look starts at the file's start (`from: start`) or its end (`now`).
 * - `idle` is no change in size or modification time for `idleSeconds`. A file that is not there is not quiet.
 * - `exists` is the file being there. `match` and `idle` wait for a file that is not there yet.
 */
export function pollFile(spec: WatchSpec, note: string, previous: PollState | undefined, now: number, final = false): { report: string } | { next: PollState } {
  const header = (reason: string) => `[watch ${spec.target}] ${reason}${note ? ` · ${note}` : ""}`;
  const timedOut = now >= spec.deadline;
  let stat: ReturnType<typeof statSync>;
  try { stat = statSync(spec.file); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return { report: header(`the file cannot be read (${code ?? String(error)})`) };
    if (timedOut) return { report: header("the watch timed out; the file was never there") };
    return { next: { offset: 0, size: 0, mtimeMs: 0, changedAt: now, seen: false } };
  }
  if (!stat.isFile()) return { report: header("the target is not a regular file") };
  const fd = openSync(spec.file, "r");
  try {
    const { size, mtimeMs } = stat;
    const report = (reason: string, matched?: string) => {
      const last = tail(fd, size);
      return { report: `${header(reason)}${matched === undefined ? "" : `\n\nmatched: ${matched.length > LINE ? `${matched.slice(0, LINE)}…` : matched}`}${last ? `\n\n${last}` : ""}` };
    };
    if (spec.until === "exists") return report("the file exists");
    // A file that was not there before is all new. One shorter than it was read to was truncated or replaced.
    const start = !previous ? (spec.from === "start" ? 0 : size) : !previous.seen || size < previous.offset ? 0 : previous.offset;
    const changed = !previous?.seen || size !== previous.size || mtimeMs !== previous.mtimeMs;
    const changedAt = changed ? now : previous!.changedAt;
    let offset = start;
    if (spec.until === "match" && spec.pattern && offset < size) {
      const chunk = bytes(fd, offset, Math.min(size, offset + LOOK));
      const newline = chunk.lastIndexOf(0x0a);
      // Whole lines only, unless the line is longer than a look or the file has stopped growing.
      const end = final || chunk.length === LOOK || (newline < 0 && !changed) ? chunk.length : newline + 1;
      const text = chunk.subarray(0, end).toString("utf8");
      offset += end;
      const found = new RegExp(spec.pattern, "mu").exec(text);
      if (found) {
        const from = text.lastIndexOf("\n", found.index - 1) + 1, to = text.indexOf("\n", found.index + found[0].length);
        return report(`output matched /${spec.pattern}/`, text.slice(from, to < 0 ? undefined : to));
      }
    }
    if (spec.until === "idle" && now - changedAt >= spec.idleSeconds * 1000) return report(`no new output for ${spec.idleSeconds}s`);
    if (timedOut) return report("the watch timed out");
    return { next: { offset, size, mtimeMs, changedAt, seen: true } };
  } finally { closeSync(fd); }
}
