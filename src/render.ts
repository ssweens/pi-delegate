import { stripVTControlCharacters } from "node:util";
import { todoProgress, type TodoState, type WorkContext } from "./todo.ts";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme, keyHint } from "@earendil-works/pi-coding-agent";
import { formatPercent, type DealsDetails, type DealRow } from "./deals.js";
import { type Component, Markdown, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatDuration, formatTokens } from "./util/format.ts";
import { BROWSE_CALLS, budgetText, clock, runHealth, type Health } from "./health.ts";
import { textOf } from "./util/text.ts";
import { BOX, GLYPH } from "./ui/glyphs.ts";
import { cut, fit, fitAlign, fitPad } from "./ui/text.ts";
import { tildify } from "./util/path.ts";
import type { AcpRunView } from "./backend.js";
import type { ProcessRunView } from "./process-backend.js";

export interface RunView {
	id: string;
	segment: number;
	completionReceipt?: true;
	stopped: boolean;
	settled: boolean;
	haltNote?: string;
	stopIntent?: { cause: "timeout" | "cancelled"; at: number; segment: number };
	role: string;
	model: string;
	cwd: string;
	thinking: string;
	context: "fork" | "fresh";
	forkedMessages?: number;
	contextWindow?: number;
	/** idle: an opened ACP session with no turn of its own yet. Pi runs are never idle. expired: an oven run's slice expired (OVEN_EXPIRES). */
	status: "running" | "complete" | "error" | "cancelled" | "timeout" | "interrupted" | "idle" | "expired";
	task: string;
	output: string;
	outputAt?: number;
	blockedWarning?: { reason: string; at: number };
	todos?: TodoState;
	work?: WorkContext;
	turns: number;
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
	cost: number;
	/** Wall time spent on the current task/segment. */
	durationMs: number;
	/** Compatibility alias for the current task duration. */
	segmentDurationMs: number;
	changedFiles: string[];
	droppedTools: string[];
	failedAttempts?: number;
	lastAttemptError?: string;
	providerRetryMs?: number;
	providerRetry?: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string; startedAt: number };
	toolCalls: { name: string; args: Record<string, unknown>; at?: number }[];
	activeTool?: { name: string; args: Record<string, unknown> };
	activeToolCount?: number;
	joinedWaiters?: number;
	revision: number;
	lastTool?: string;
	error?: string;
	sessionFile?: string;
	/** Pi runs: 1 for a child of the root parent, one more per delegating child above it. */
	depth?: number;
	/** Pi runs started by a delegating child: that child's run ID. */
	parentRunId?: string;
	/** When the current segment settled. The Agents frame keeps runs that settled since the person's last prompt. */
	endedAt?: number;
	/** Started by the person with /delegate: its completion is shown without starting a model turn. */
	userStarted?: true;
	/** Display facts of an ACP run (acpRowView). Absent on pi runs, which are the default. */
	backend?: "pi" | "acp";
	agent?: string;
	origin?: "created" | "opened";
	nativeSessionId?: string;
	executionEnvironment?: string;
	closed?: boolean;
	/** The parent exited and the session was released; steer reopens it. */
	parked?: boolean;
	turn?: { requestId: string; status: string; delivery: string; providerOutcome?: string; truncated: boolean };
}

/** An ACP run's tokens and cost, summed over its turns. An Amp run's cost is its thread's, as last read (`amp threads usage`). */
export function processText(v: ProcessRunView, output = true): string {
	return [
		`${v.id} ${v.status} · ${v.task ?? v.command} · ${formatDuration((v.endedAt ?? Date.now()) - v.startedAt)}${v.exitCode !== undefined ? ` · exit ${v.exitCode}` : ""}${v.signal ? ` · ${v.signal}` : ""}`,
		...(v.parentRunId ? [`under: ${v.parentRunId} (depth ${v.depth})`] : []),
		`command: ${v.command}`, `cwd: ${v.cwd}`, `PID: ${v.pid ?? "unknown"}`, `outputFile: ${v.outputFile}`,
		v.error, v.observationError, output && v.truncated ? "[output tail truncated]" : "", output ? v.output : "",
	].filter(Boolean).join("\n");
}

export function processLine(v: ProcessRunView, theme: Theme, width: number): string {
	const { color, glyph } = statusMark(v);
	const facts = `${v.status} · ${formatDuration((v.endedAt ?? Date.now()) - v.startedAt)}${v.exitCode !== undefined ? ` · exit ${v.exitCode}` : ""}${v.parentRunId ? ` · under ${v.parentRunId}` : ""}`;
	return fit(`${theme.fg(color, glyph)} ${fit((v.task ?? v.command).split("\n")[0]!, Math.max(4, width - facts.length - 5))}  ${theme.fg("muted", facts)}`, width);
}

export function processLines(v: ProcessRunView, expanded: boolean, theme: Theme, width: number): string[] {
	return [processLine(v, theme, width), ...(expanded ? wrapTextWithAnsi(processText(v), width) : [])];
}

export function acpUsage(v: Pick<AcpRunView, "turns" | "usage">): Pick<RunView, "tokens" | "cost"> {
	const turns = v.turns;
	const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	let cost = 0;
	for (const t of turns) {
		const b = t.usage?.breakdown;
		tokens.input += b?.inputTokens ?? 0;
		tokens.output += b?.outputTokens ?? 0;
		tokens.cacheRead += b?.cachedReadTokens ?? 0;
		tokens.cacheWrite += b?.cachedWriteTokens ?? 0;
		cost += t.usage?.cost?.amount ?? 0;
	}
	return { tokens, cost: v.usage?.cost?.amount ?? cost };
}

/** An ACP run in the shape every run surface draws: one line, the Agents frame, history, the child view. */
export function currentAcpTaskDurationMs(v: Pick<AcpRunView, "turns">): number {
	const latest = v.turns.at(-1);
	if (!latest) return 0;
	const started = Date.parse(latest.startedAt);
	if (!Number.isFinite(started)) return 0;
	const finished = latest.finishedAt ? Date.parse(latest.finishedAt) : Date.now();
	return Math.max(0, (Number.isFinite(finished) ? finished : Date.now()) - started);
}

export function acpRowView(v: AcpRunView): RunView {
	const latest = v.turns.at(-1);
	const { tokens, cost } = acpUsage(v);
	const taskDurationMs = currentAcpTaskDurationMs(v);
	return {
		id: v.id, segment: v.turns.length, stopped: false, settled: v.status !== "running",
		role: `acp ${v.session.agent}`, model: v.model ?? "", cwd: v.cwd, thinking: "", context: "fresh",
		status: v.status, task: v.task ?? "", output: v.output, turns: v.turns.length, tokens, cost,
		durationMs: taskDurationMs, segmentDurationMs: taskDurationMs, changedFiles: [], droppedTools: [], toolCalls: [],
		revision: v.turns.length * 1_000_003 + v.output.length * 2 + (v.status === "running" ? 0 : 1),
		...(v.error ? { error: v.error } : {}),
		...(latest?.finishedAt && v.status !== "running" ? { endedAt: Date.parse(latest.finishedAt) } : v.endedAt && v.status !== "running" ? { endedAt: v.endedAt } : {}),
		backend: "acp", agent: v.session.agent, origin: v.session.origin,
		...(v.session.nativeSessionId ? { nativeSessionId: v.session.nativeSessionId } : {}),
		...(v.session.executionEnvironment ? { executionEnvironment: v.session.executionEnvironment } : {}),
		...(v.closed ? { closed: true } : {}),
		...(v.parked ? { parked: true } : {}),
		...(latest ? { turn: { requestId: latest.requestId, status: latest.status, delivery: latest.delivery, truncated: latest.truncated, ...(latest.providerOutcome ? { providerOutcome: latest.providerOutcome } : {}) } } : {}),
	};
}

/** Recorded details of either backend, as a run view, or undefined when they are not a run. */
export function asRunView(details: any): RunView | undefined {
	if (details?.backend === "process") return undefined;
	if (details?.backend === "acp" && details.session && typeof details.session === "object" && Array.isArray(details.turns) && typeof details.id === "string") return acpRowView(details);
	return details && typeof details === "object" && typeof details.id === "string" ? details : undefined;
}

/** A supplied title, not a guessed summary of the brief. */
export function runTitle(v: Pick<RunView, "task" | "role">): string {
	return String(v.task ?? "").trim().split("\n", 1)[0] || v.role || "(untitled)";
}


/** The durable outcome. No live status, frame, or duplicate dispatch record. */
/** Status colour and glyph, shared by every surface that shows a child. */
export function statusMark(v: { status: RunView["status"] | ProcessRunView["status"] }): { color: ThemeColor; glyph: string } {
	if (v.status === "running") return { color: "accent", glyph: GLYPH.running };
	if (v.status === "complete" || v.status === "done") return { color: "success", glyph: GLYPH.done };
	if (v.status === "idle") return { color: "muted", glyph: GLYPH.idle };
	if (v.status === "error") return { color: "error", glyph: GLYPH.failed };
	return { color: "warning", glyph: GLYPH.stopped };
}

/**
 * One child on one line: glyph and title carry the state, the facts behind it are dimmed so the
 * eye lands on what changed rather than on punctuation.
 */
export function runLine(v: RunView, theme: Theme, width: number, now = Date.now()): string {
	const { color, glyph } = statusMark(v);
	const dim = (text: string) => theme.fg("dim", text);
	const facts = [
		// The glyph already says "complete"; only a status worth reacting to earns a word.
		v.status === "running" ? theme.fg("accent", v.activeTool?.name ?? v.lastTool ?? "thinking") : v.status === "complete" ? "" : theme.fg(color, v.status),
		theme.fg("muted", v.role ?? ""),
		v.backend === "acp" && v.nativeSessionId ? dim(v.nativeSessionId) : "",
		dim(formatDuration(v.durationMs ?? 0)),
		v.turns ? dim(`${v.turns} turn${v.turns === 1 ? "" : "s"}`) : "",
		v.cost ? theme.fg("muted", `$${(v.cost ?? 0).toFixed(4)}`) : "",
		v.providerRetry ? theme.fg("warning", `retry ${v.providerRetry.attempt}/${v.providerRetry.maxAttempts}`) : "",
		v.failedAttempts ? theme.fg("warning", `${v.failedAttempts} failed`) : "",
		v.changedFiles?.length ? theme.fg("success", `${v.changedFiles.length} changed`) : "",
	].filter(Boolean);
	const suffix = dim("  ") + facts.join(dim(" · "));
	const title = fit(runTitle(v), Math.max(4, width - 2 - visibleWidth(suffix)));
	void now;
	return fit(`${theme.fg(color, glyph)} ${theme.bold(title)}${suffix}`, width);
}

/** A bounded, plain-text excerpt of model commentary, never a claim of verification. */
export function progressText(text: string): string {
	const line = stripVTControlCharacters(text).split(/\r?\n/, 8).find((line) => line.trim() && !/^\s*```/.test(line)) ?? "";
	return line.replace(/[\x00-\x1f\x7f-\x9f]/g, "").replace(/^\s{0,3}(?:#{1,6}\s+|>\s*)/, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\*\*|`/g, "").trim();
}

export function agentWarning(v: RunView, theme: FrameTheme, width: number): string[] {
	const warning = v.blockedWarning;
	if (!warning) return [];
	const at = new Date(warning.at);
	const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
	return [fit(theme.fg("warning", `  ⚠ blocked ${time} · ${progressText(warning.reason)}`), width)];
}

/** Execution state for the main Agents row. */
export function agentState(v: RunView, theme: FrameTheme, width: number): string {
	if (v.status !== "running" || v.providerRetry) return fit(agentProgress(v, theme, width), width);
	if (v.backend === "acp") return fit(theme.fg("accent", `running · session ${v.nativeSessionId ?? "pending"}`), width);
	const tool = v.activeTool?.name;
	return fit(theme.fg("accent", tool ? `running · ${tool}` : "running"), width);
}

/** Semantic progress for the selected detail and overview. */
export function agentProgress(v: RunView, theme: FrameTheme, width: number, now = Date.now()): string {
	if (v.haltNote) return fit(theme.fg("warning", `${v.status} · release unconfirmed`), width);
	if (!v.settled && v.status !== "running") return theme.fg("warning", "Stopping…");
	if (v.status !== "running") return theme.fg(v.status === "complete" ? "dim" : "warning", v.status);
	if (v.providerRetry) return theme.fg("warning", `retry ${v.providerRetry.attempt}/${v.providerRetry.maxAttempts}`);
	if (v.backend === "acp") return fit(theme.fg("dim", `session ${v.nativeSessionId ?? "pending"}`), width);
	const todo = todoProgress(v.todos);
	const phase = todo?.phase ? fit(progressText(todo.phase), width >= 44 ? Math.min(20, Math.floor(width / 3)) : 10) : "";
	const count = todo ? `${phase ? `${phase} ` : ""}${todo.done}/${todo.total}${width >= 44 ? " tasks" : ""}` : "";
	const note = progressText(v.output);
	const activity = note || (todo?.now ? progressText(todo.now) : v.activeTool ? formatToolCall(v.activeTool.name, v.activeTool.args, theme as Theme) : "Thinking…");
	const age = note && v.outputAt !== undefined ? ` · ${formatDuration(Math.max(0, now - v.outputAt))} ago` : "";
	const prefix = count ? `${count} · ` : "";
	return fit(theme.fg("muted", prefix) + fit(note ? theme.fg("dim", activity) : activity, Math.max(1, width - visibleWidth(prefix) - visibleWidth(age))) + theme.fg("dim", age), width);
}

/** One extra row only while selected; the full checklist remains in the child inspector. */
export function agentDetail(v: RunView, theme: FrameTheme, width: number, now = Date.now()): string {
	const todo = todoProgress(v.todos);
	const work = v.work?.mode ? [progressText(v.work.mode)] : [];
	const tool = v.activeTool ? formatToolCall(v.activeTool.name, v.activeTool.args, theme as Theme) + ((v.activeToolCount ?? 0) > 1 ? ` +${v.activeToolCount! - 1}` : "") : "";
	const details = [...work, todo?.now ? `now: ${progressText(todo.now)}` : "", tool].filter(Boolean);
	if (!details.length) details.push(agentProgress(v, theme, width, now));
	return fit(theme.fg("dim", `↳ ${details.join(" · ")}`), width);
}

/** What a board line reads off a Pi run; Run satisfies it, and the optional ones are the live-progress facts. */
export type BoardRun = Pick<RunView, "id" | "task" | "role" | "status" | "durationMs" | "changedFiles" | "tokens" | "lastTool"> & {
	segmentStartedAt?: number; timeoutMs?: number; providerRetry?: RunView["providerRetry"]; lastProgressAt?: number; turnStartedAt?: number; runtime?: "oven"; tools?: string[]; writer?: boolean;
	extendRequest?: { minutes?: number; reason?: string; at?: number };
	/** delegate_ctl steers' read receipts, oldest first. */
	steers?: { queuedAt: number; readAt?: number; interrupt?: true }[];
};

/** The latest steer's receipt: pending for how long while the child has not taken it in, else the local time it did. */
function steerReceipt(steers: BoardRun["steers"], now: number): string {
	const last = steers?.at(-1);
	if (!last) return "";
	if (last.readAt === undefined) return `steer pending ${Math.floor(Math.max(0, now - last.queuedAt) / 60_000)}m`;
	const at = new Date(last.readAt);
	return `steer read ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** True when the status board should list this run: still going, unacknowledged, or settled since the person's last prompt. */
export const onBoard = (r: { status: string; acknowledged?: boolean; endedAt?: number }, promptAt: number): boolean =>
	r.status === "running" || !r.acknowledged || (r.endedAt ?? 0) >= promptAt;

/** One run on one plain-text line for the model: title, verdict, budget, progress facts. Settled runs are terse. */
export function boardLine(r: BoardRun, now = Date.now()): string {
	const files = `${r.changedFiles.length} file${r.changedFiles.length === 1 ? "" : "s"}`;
	if (r.status !== "running") return `${runTitle(r)} · ${r.status} · ${formatDuration(r.durationMs)} · ${files} · id ${r.id}`;
	// A Run passed here also carries toolCalls, writer and firstDeliverableMin, which the looping, no-artifact and browsing verdicts read.
	const h: Health = r.segmentStartedAt !== undefined && r.timeoutMs !== undefined ? runHealth({ ...r, status: "running", segmentStartedAt: r.segmentStartedAt, timeoutMs: r.timeoutMs }, now) : { verdict: "moving", turnMs: 0 };
	const budget = h.budgetLeftMs !== undefined && r.timeoutMs !== undefined ? `${Math.round((r.timeoutMs - h.budgetLeftMs) / 60_000)}m/${Math.round(r.timeoutMs / 60_000)}m (${budgetText(h).split(" (")[0]})` : "";
	const ask = r.extendRequest ? `asks +${r.extendRequest.minutes ?? "?"} min${r.extendRequest.reason ? `: ${r.extendRequest.reason}` : ""}` : "";
	const due = h.verdict === "browsing" ? `${BROWSE_CALLS} calls without an edit`
		: h.dueAt === undefined ? "" : `first deliverable ${h.verdict === "no-artifact" ? "was due" : "due"} ${clock(h.dueAt)}`;
	return [
		runTitle(r), h.verdict, budget, due,
		h.sinceProgressMs !== undefined ? `last output ${formatDuration(h.sinceProgressMs)} ago` : "",
		h.turnMs ? `turn ${formatDuration(h.turnMs)}` : "",
		files, `out ${formatTokens(r.tokens.output)}`, r.lastTool ? `last: ${r.lastTool}` : "", ask, steerReceipt(r.steers, now), `id ${r.id}`,
	].filter(Boolean).join(" · ");
}

export function resultLines(v: RunView, expanded: boolean, theme: Theme, width: number): string[] {
	const color = v.status === "complete" ? "success" : v.status === "error" ? "error" : "warning";
	const lines = [runLine(v, theme, width)];
	if (!expanded) return lines;
	const outputText = typeof v.output === "string" ? v.output : "";
	if (outputText.trim()) {
		const output = new Markdown(outputText.trim(), 0, 0, getMarkdownTheme()).render(Math.max(1, width - 2));
		lines.push(...output.map((l) => `  ${l}`));
	}
	if (v.providerRetry) lines.push(theme.fg("warning", `provider retrying · retry ${v.providerRetry.attempt}/${v.providerRetry.maxAttempts} · backoff ${v.providerRetry.delayMs}ms · last: ${v.providerRetry.errorMessage}`));
	if (v.providerRetryMs) lines.push(theme.fg("dim", `provider retry wall ${Math.round(v.providerRetryMs / 1000)}s`));
	if (v.failedAttempts) lines.push(theme.fg("warning", `${v.failedAttempts} failed provider attempt${v.failedAttempts === 1 ? "" : "s"} before this (last: ${v.lastAttemptError})`));
	if (v.haltNote) lines.push(...wrapTextWithAnsi(theme.fg("warning", v.haltNote), Math.max(1, width)));
	if (v.error) lines.push(...wrapTextWithAnsi(theme.fg("error", String(v.error)), Math.max(1, width)));
	if (v.backend === "acp") {
		lines.push(theme.fg("dim", "id ") + theme.fg("muted", v.id) + theme.fg("dim", "  backend ") + theme.fg("muted", "acp") + theme.fg("dim", "  agent ") + theme.fg("muted", v.agent ?? "")
			+ (v.model ? theme.fg("dim", "  model ") + theme.fg("muted", v.model) : ""));
		lines.push(theme.fg("dim", `${v.origin === "opened" ? "opened session" : "session"} `) + theme.fg("muted", v.nativeSessionId ?? "pending")
			+ (v.executionEnvironment ? theme.fg("dim", ` (${v.executionEnvironment})`) : "") + (v.closed ? theme.fg("dim", v.origin === "opened" ? "  disconnected" : "  closed") : v.parked ? theme.fg("dim", "  parked: steer reopens it") : ""));
		if (v.turn) lines.push(theme.fg("dim", "turn ") + theme.fg("muted", v.turn.requestId) + theme.fg("dim", ` ${v.turn.status} · delivery ${v.turn.delivery}${v.turn.providerOutcome ? ` · outcome ${v.turn.providerOutcome}` : ""}`)
			+ (v.turn.truncated ? theme.fg("warning", " · output truncated") : ""));
		else lines.push(theme.fg("dim", "idle: attached without sending a turn"));
	} else lines.push(theme.fg("dim", "id ") + theme.fg("muted", v.id) + theme.fg("dim", "  model ") + theme.fg("muted", `${v.model ?? ""}${v.thinking ? `:${v.thinking}` : ""}`) + theme.fg("dim", `  ${v.context ?? ""}`));
	if (v.changedFiles?.length) lines.push(theme.fg("dim", "changed ") + theme.fg("success", v.changedFiles.join(", ")));
	if (v.sessionFile) lines.push(theme.fg("dim", `session ${v.sessionFile}`));
	if (v.droppedTools?.length) lines.push(theme.fg("warning", `Unavailable tools: ${v.droppedTools.join(", ")}`));
	return lines.flatMap((l) => wrapTextWithAnsi(l, Math.max(1, width)));
}

export function formatToolCall(name: string, args: Record<string, unknown>, theme: Theme): string {
	const short = (p: unknown) => (typeof p === "string" ? tildify(p) : String(p ?? "…"));
	switch (name) {
		case "bash":
			return theme.fg("muted", "$ ") + theme.fg("toolOutput", String(args.command ?? "…").replace(/\s+/g, " "));
		case "read": case "edit": case "write":
			return theme.fg("muted", `${name} `) + theme.fg("accent", short(args.path ?? args.file_path));
		case "ls":
			return theme.fg("muted", "ls ") + theme.fg("accent", short(args.path ?? "."));
		case "find": case "grep":
			return theme.fg("muted", `${name} `) + theme.fg("accent", String(args.pattern ?? "")) + theme.fg("dim", ` in ${short(args.path ?? ".")}`);
		default:
			return theme.fg("accent", name);
	}
}

/** What a frame needs of a theme; Pi's `Theme` and the todo panel's styler both fit. */
export interface FrameTheme { fg(color: ThemeColor, text: string): string }

export interface FrameOptions {
	/** Cut long lines to the width instead of wrapping them onto more rows. */
	truncate?: boolean;
}

/** Rounded OMP-style frame, including terminals narrower than the usual layout. */
export function frame(header: string, body: string[], border: ThemeColor, theme: FrameTheme, width: number, options: FrameOptions = {}): string[] {
	if (width < 6) return [header, ...body].map((l) => cut(l, width));
	const b = (s: string) => theme.fg(border, s);
	const inner = width - 4;
	const label = fit(` ${header} `, width - 4);
	const rows = [b(`${BOX.topLeft}${BOX.h}`) + label + b(BOX.h.repeat(Math.max(0, width - 3 - visibleWidth(label))) + BOX.topRight)];
	for (const line of body) {
		for (const part of options.truncate ? [line] : wrapTextWithAnsi(line, inner)) {
			rows.push(`${b(BOX.v)} ${fitPad(part, inner)} ${b(BOX.v)}`);
		}
	}
	rows.push(b(`${BOX.bottomLeft}${BOX.h.repeat(width - 2)}${BOX.bottomRight}`));
	return rows;
}

/** Replace the frame's bottom border with its navigation legend, in the colour the frame above was drawn in. */
export function withLegend(lines: string[], legend: string, border: ThemeColor, theme: FrameTheme, width: number): string[] {
	if (width < 8 || lines.length === 0) return lines;
	const label = fit(` ${legend} `, width - 3);
	lines[lines.length - 1] = theme.fg(border, `${BOX.bottomLeft}${BOX.h}`) + theme.fg("dim", label)
		+ theme.fg(border, BOX.h.repeat(Math.max(0, width - 3 - visibleWidth(label))) + BOX.bottomRight);
	return lines;
}

export function empty(): Component {
	return { render: () => [], invalidate() {} };
}

/**
 * Control reports lead with what matters — defaults, drift, counts — so a preview keeps the
 * head, unlike a command whose tail is the interesting part. Returns the lines to show and how
 * many were withheld.
 */
export function previewLines(lines: string[], max: number): { shown: string[]; hidden: number } {
	if (lines.length <= max) return { shown: lines, hidden: 0 };
	return { shown: lines.slice(0, max), hidden: lines.length - max };
}


/**
 * Tool results are foreign input. This transcript holds records written by earlier versions of
 * this extension, and every one of them is re-rendered after /reload — so a renderer that trusts
 * today's `details` shape crashes the whole app on last week's record. Anything shape-dependent
 * checks its shape first and otherwise falls back to the text path, which is complete by
 * construction: the text the model gets is the text a human gets.
 */
export interface ControlResultLike {
	content?: { type: string; text?: string }[];
	details?: any;
	isError?: boolean;
}

const CONTROL_PREVIEW_LINES = 8;

const isRoleRow = (r: any) => Boolean(r) && typeof r === "object"
	&& typeof r.name === "string" && typeof r.mode === "string" && typeof r.model === "string"
	&& typeof r.description === "string" && typeof r.source === "string"
	&& Array.isArray(r.tools) && r.tools.every((t: any) => typeof t === "string");

const isRunRow = (r: any) => Boolean(r) && typeof r === "object"
	&& typeof r.id === "string" && typeof r.status === "string" && typeof r.task === "string";

/** Artificial Analysis indices as OpenRouter lists them; an absent index stays absent. */
export interface AAIndices { intel?: number; coding?: number; agentic?: number }

/** OpenRouter's current word on one registry offering. `notes` is the report's own wording. */
export interface LiveFacts {
	listed: boolean;
	notes: string[];
	tiered: boolean;
	livePrice?: string;
	expires?: string;
	aa?: AAIndices;
	endpoints?: string[];
	endpointsError?: string;
}

export interface ModelRow {
	key: string;
	current: boolean;
	reasoning: boolean;
	contextWindow?: number;
	cost?: { input: number; output: number };
	live?: LiveFacts;
	rating?: { score: number; source: string; note?: string };
}

/** The facts behind a models report, so a human gets a table instead of the model's text. */
export interface ModelsDetails {
	kind: "models";
	filter: string;
	total: number;
	providers: [string, number][];
	matched: number;
	unratedHidden: number;
	endpointCap?: number;
	rows: ModelRow[];
	defaults: {
		approved: { role: string; spec: string; ageDays: number; reason?: string }[];
		drift: string[];
		upgrades?: string[];
		notices?: string[];
		newModelIds?: Record<string, string[]>;
		/** Defined model set names and the active one ("" is none); a set's rows in `approved` read `set/role`. */
		sets?: string[];
		activeSet?: string;
	};
	ratings: string;
	openrouter: { summary: string; error: boolean };
	liveOnly: { count: number; rows: { id: string; price: string; aa?: AAIndices }[] };
}

const isStrings = (v: any) => Array.isArray(v) && v.every((s) => typeof s === "string");

const isModelRow = (r: any) => Boolean(r) && typeof r === "object"
	&& typeof r.key === "string" && typeof r.current === "boolean" && typeof r.reasoning === "boolean"
	&& (r.contextWindow === undefined || typeof r.contextWindow === "number")
	&& (r.cost === undefined || (typeof r.cost?.input === "number" && typeof r.cost?.output === "number"))
	&& (r.rating === undefined || (typeof r.rating?.score === "number" && typeof r.rating?.source === "string"))
	&& (r.live === undefined || (typeof r.live?.listed === "boolean" && isStrings(r.live.notes)
		&& (r.live.endpoints === undefined || isStrings(r.live.endpoints))));

const isModelsDetails = (d: any): d is ModelsDetails => d?.kind === "models"
	&& Array.isArray(d.rows) && d.rows.every(isModelRow)
	&& typeof d.filter === "string" && typeof d.total === "number" && typeof d.matched === "number" && typeof d.unratedHidden === "number"
	&& Array.isArray(d.providers) && d.providers.every((p: any) => Array.isArray(p) && typeof p[0] === "string" && typeof p[1] === "number")
	&& Array.isArray(d.defaults?.approved) && isStrings(d.defaults.drift)
	&& (d.defaults.upgrades === undefined || isStrings(d.defaults.upgrades))
	&& (d.defaults.notices === undefined || isStrings(d.defaults.notices))
	&& d.defaults.approved.every((a: any) => typeof a?.role === "string" && typeof a?.spec === "string" && typeof a?.ageDays === "number")
	&& typeof d.ratings === "string" && typeof d.openrouter?.summary === "string"
	&& typeof d.liveOnly?.count === "number" && Array.isArray(d.liveOnly.rows)
	&& d.liveOnly.rows.every((r: any) => typeof r?.id === "string" && typeof r?.price === "string");

const MODEL_PREVIEW_ROWS = 6;
const FIELD_LABEL = 13;

/** Exceptions only: a column of "reasoning yes" would be noise, a missing one is a fact. */
function modelNotes(r: ModelRow, theme: Theme): string {
	const l = r.live;
	const n = l?.endpoints?.length ?? 0;
	return [
		r.current ? theme.fg("accent", "current") : "",
		r.reasoning ? "" : theme.fg("muted", "no reasoning"),
		l && !l.listed ? theme.fg("warning", "not listed on OpenRouter now") : "",
		l?.livePrice ? theme.fg("warning", `live ${l.livePrice}`) : "",
		l?.tiered ? theme.fg("dim", "tiered pricing") : "",
		l?.expires ? theme.fg("warning", `expires ${l.expires}`) : "",
		n ? theme.fg("dim", `${n} endpoint${n === 1 ? "" : "s"}`) : "",
		l?.endpointsError ? theme.fg("warning", "endpoints unavailable") : "",
	].filter(Boolean).join(theme.fg("dim", " \u00b7 "));
}

/** Wrapped text whose continuation lines keep the indent of the first. */
function indented(text: string, indent: number, width: number): string[] {
	return wrapTextWithAnsi(text, Math.max(1, width - indent)).map((l) => " ".repeat(indent) + l);
}

/** A list wraps between its entries, never inside one like "anthropic 15". */
function packed(entries: string[], width: number, theme: Theme): string[] {
	const lines: string[] = [];
	let line = "";
	entries.forEach((raw, i) => {
		// A line that continues ends in " ·", two columns it must leave free; only the last may fill.
		const room = i === entries.length - 1 ? width : width - 2;
		const entry = fit(raw, Math.max(1, width - 2));
		const next = line ? `${line}${theme.fg("dim", " \u00b7 ")}${entry}` : entry;
		if (line && visibleWidth(next) > room) { lines.push(line + theme.fg("dim", " \u00b7")); line = entry; } else line = next;
	});
	return line ? [...lines, line] : lines;
}

function modelTable(rows: ModelRow[], expanded: boolean, theme: Theme, width: number): string[] {
	const num = (v: unknown) => (v == null ? "" : String(v));
	const cols: { head: string; right?: true; cell: (r: ModelRow) => [string, ThemeColor] }[] = [
		{ head: "ctx", right: true, cell: (r) => [r.contextWindow ? `${Math.round(r.contextWindow / 1000)}k` : "?", "muted"] },
		{ head: "$/M in/out", cell: (r) => [r.cost ? `$${r.cost.input}/${r.cost.output}` : "$?", "text"] },
	];
	const has = (pick: (r: ModelRow) => unknown) => rows.some((r) => pick(r) != null);
	if (has((r) => r.live?.aa?.intel)) cols.push({ head: "intel", right: true, cell: (r) => [num(r.live?.aa?.intel), "text"] });
	if (has((r) => r.live?.aa?.coding)) cols.push({ head: "coding", right: true, cell: (r) => [num(r.live?.aa?.coding), "muted"] });
	if (has((r) => r.live?.aa?.agentic)) cols.push({ head: "agentic", right: true, cell: (r) => [num(r.live?.aa?.agentic), "muted"] });
	if (has((r) => r.rating)) cols.push({ head: "rated", right: true, cell: (r) => [num(r.rating?.score), "accent"] });
	const cells = rows.map((r) => cols.map((c) => c.cell(r)));
	const widths = cols.map((c, i) => Math.max(visibleWidth(c.head), ...cells.map((row) => visibleWidth(row[i][0]))));
	// The id is what you choose by: scores give way from the right before it is cut, and notes
	// only get what is left. Context and price always stay.
	const keyNeed = Math.max(8, ...rows.map((r) => visibleWidth(r.key)));
	const span = (n: number) => widths.slice(0, n).reduce((sum, w) => sum + w + 2, 2);
	let keep = cols.length;
	while (keep > 2 && keyNeed + span(keep) > width) keep--;
	cols.length = keep;
	const keyWidth = Math.max(12, Math.min(keyNeed, width - span(keep)));
	// Notes take only what the columns leave; a clipped row must never cut into a price.
	const line = (key: string, rest: string, notes: string) => {
		const base = `  ${key}${rest}`;
		const room = width - visibleWidth(base) - 2;
		return fit(notes && room >= 4 ? `${base}  ${fit(notes, room)}` : base, width);
	};
	const out = [line(theme.fg("dim", fitAlign("offering", keyWidth)), cols.map((c, i) => `  ${theme.fg("dim", fitAlign(c.head, widths[i], c.right))}`).join(""), "")];
	rows.forEach((r, n) => {
		const key = fitAlign(r.key, keyWidth);
		out.push(line(r.current ? theme.bold(theme.fg("accent", key)) : theme.fg("text", key),
			cols.map((c, i) => `  ${theme.fg(cells[n][i][1], fitAlign(cells[n][i][0], widths[i], c.right))}`).join(""), modelNotes(r, theme)));
		if (!expanded) return;
		const l = r.live;
		const detail = [
			...(l?.notes ?? []).map((note) => theme.fg("dim", note)),
			...(r.rating ? [theme.fg("accent", `rated ${r.rating.score}`) + theme.fg("dim", ` \u2014 ${r.rating.source}${r.rating.note ? ` \u2014 ${r.rating.note}` : ""}`)] : []),
			...(l?.endpointsError ? [theme.fg("warning", `endpoints: fetch failed (${l.endpointsError})`)] : []),
			...(l?.endpoints ?? []).map((e) => theme.fg("dim", `\u21b3 ${e}`)),
		];
		for (const d of detail) out.push(...indented(d, 4, width));
	});
	return out;
}

function modelsView(title: string, subject: string, d: ModelsDetails, expanded: boolean, theme: Theme, width: number): string[] {
	const dim = (s: string) => theme.fg("dim", s);
	const sep = dim(" \u00b7 ");
	const { approved, drift, upgrades, notices } = d.defaults;
	const shown = expanded ? d.rows : d.rows.slice(0, MODEL_PREVIEW_ROWS);
	const out = [fit(theme.fg("toolTitle", theme.bold(title)) + ` ${theme.fg("accent", "models")}` + (subject ? theme.fg("muted", ` ${subject}`) : "")
		+ theme.fg("muted", `  ${d.matched}${d.filter ? "" : " rated"} of ${d.total} offerings`), width)];
	const findings = [
		drift.length ? theme.fg("warning", notices ? `${drift.length} blocking issue${drift.length === 1 ? "" : "s"}` : `${drift.length} change${drift.length === 1 ? "" : "s"} since approval`) : "",
		upgrades?.length ? theme.fg("accent", `${upgrades.length} upgrade option${upgrades.length === 1 ? "" : "s"}`) : "",
		notices?.length ? dim(`${notices.length} notice${notices.length === 1 ? "" : "s"}`) : "",
		d.openrouter.error ? theme.fg("warning", `OpenRouter ${d.openrouter.summary}`) : "",
	].filter(Boolean);
	const showTable = () => {
		if (shown.length) out.push(...modelTable(shown, expanded, theme, width));
		else out.push("  " + theme.fg("muted", d.filter ? `no registry offering matches "${d.filter}"` : "no rated offerings yet"));
	};
	if (!expanded) {
		if (findings.length) out.push(fit(`  ${findings.join(sep)}`, width));
		out.push(fit("  " + dim("defaults ")
			+ (approved.length ? approved.map((a) => theme.fg("text", a.role) + dim(" → ") + theme.fg("muted", a.spec)).join(sep) : dim("none approved")), width));
		showTable();
		const hidden = d.matched - shown.length;
		const withheld = [
			hidden > 0 ? `\u2026 ${hidden} more` : "",
			d.filter && d.liveOnly.count ? `${d.liveOnly.count} on OpenRouter but not in your registry` : "",
		].filter(Boolean).join(" \u00b7 ");
		out.push(...indented(withheld ? `${dim(`${withheld},`)} ${keyHint("app.tools.expand", "to expand")}` : keyHint("app.tools.expand", "for pricing detail and providers"), 2, width));
		return out;
	}
	const valueWidth = Math.max(1, width - FIELD_LABEL - 2);
	const field = (label: string, value: string | string[]) => {
		const lines = typeof value === "string" ? wrapTextWithAnsi(value, valueWidth) : value;
		lines.forEach((l, i) => out.push((i ? " ".repeat(FIELD_LABEL + 2) : `  ${dim(label.padEnd(FIELD_LABEL))}`) + l));
	};
	if (!approved.length) field("defaults", dim("none approved"));
	for (const a of approved) {
		field(a === approved[0] ? "defaults" : "", theme.fg("text", a.role) + dim(" \u2192 ") + theme.fg("muted", a.spec) + dim(` \u00b7 approved ${a.ageDays}d ago`));
		if (a.reason) field("", dim(a.reason));
	}
	drift.forEach((x, i) => field(i ? "" : notices ? "blocked" : "drift", theme.fg("warning", x)));
	upgrades?.forEach((x, i) => field(i ? "" : "upgrades", theme.fg("accent", x)));
	notices?.forEach((x, i) => field(i ? "" : "notices", dim(x)));
	out.push("");
	showTable();
	if (d.matched > d.rows.length) out.push("  " + dim(`… ${d.matched - d.rows.length} more beyond the first ${d.rows.length}; a filter narrows them`));
	field("OpenRouter", theme.fg(d.openrouter.error ? "warning" : "muted", d.openrouter.summary)
		+ (d.endpointCap ? dim(` \u00b7 endpoints for the first ${d.endpointCap} matches only`) : ""));
	field("ratings", theme.fg("muted", d.ratings));
	if (d.unratedHidden) field("unrated", dim(`${d.unratedHidden} offerings without a rating or AA index are not listed`));
	if (d.liveOnly.count) {
		field("unregistered", dim(`${d.liveOnly.count} on OpenRouter, not in your registry \u2014 add to ~/.pi/agent/models.json to use`));
		for (const r of d.liveOnly.rows) {
			const aa = [r.aa?.intel != null ? `intel ${r.aa.intel}` : "", r.aa?.coding != null ? `coding ${r.aa.coding}` : "", r.aa?.agentic != null ? `agentic ${r.aa.agentic}` : ""].filter(Boolean).join(" ");
			field("", theme.fg("text", r.id) + theme.fg("muted", `  ${r.price}`) + (aa ? dim(`  ${aa}`) : ""));
		}
	}
	field("providers", packed(d.providers.map(([name, n]) => theme.fg("muted", name) + dim(` ${n}`)), valueWidth, theme));
	return out;
}

function isDealsDetails(d: any): d is DealsDetails {
	return d?.kind === "deals" && typeof d.evaluatedAt === "string" && typeof d.eligible === "number"
		&& typeof d.endpointsChecked === "number" && typeof d.endpointFailures === "number"
		&& [d.discounts, d.offPeak, d.frontier, d.light].every((rows) => Array.isArray(rows) && rows.every((r: any) =>
			typeof r?.id === "string" && typeof r.price === "string" && typeof r.reason === "string"
			&& typeof r.context === "number" && typeof r.configured === "boolean"));
}

export type DealMetric = "discount" | "saving" | "basket";
export const displayDealId = (id: string): string => id.startsWith("openrouter/") ? id.slice("openrouter/".length) : id;
export const displayDealProvider = (provider: string | undefined): string => {
	if (!provider) return "listed rate";
	const tag = /^(.*?) \[([^\]]+)\]$/.exec(provider);
	if (!tag) return provider;
	const suffix = tag[2].split("/").at(-1)!;
	return tag[1].toLowerCase().replace(/[^a-z0-9]/g, "") === suffix.toLowerCase().replace(/[^a-z0-9]/g, "") ? tag[1] : `${tag[1]} · ${suffix}`;
};
/** UI-only rounding. Exact numeric rates and provider identifiers remain in the saved details. */
export const displayDealRate = (n: number | undefined): string => n === undefined ? "—" : n === 0 ? "0" : n > 0 && n < 0.01 ? "<0.01" : n.toFixed(2);
const windowClock = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" });
export function displayDealWindow(start: string, end: string): string {
	const point = (iso: string) => {
		const date = new Date(iso);
		if (Number.isNaN(date.valueOf())) return undefined;
		const parts = windowClock.formatToParts(date);
		const get = (key: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === key)?.value ?? "";
		return { day: `${get("weekday")} ${get("day")}`, hour: `${get("hour")}${get("minute") === "00" ? "" : `:${get("minute")}`}`, zone: get("timeZoneName") };
	};
	const a = point(start), b = point(end);
	if (!a || !b) return "time unavailable";
	return `${a.day} ${a.hour}–${a.day === b.day ? "" : `${b.day} `}${b.hour} ${a.zone === b.zone ? a.zone : `${a.zone}→${b.zone}`}`;
}
export const dealRowHeight = (width: number, metric: DealMetric): number => metric === "saving" ? width < 103 ? 5 : 2 : metric === "discount" ? width < 92 ? 3 : 1 : width < 76 ? 3 : 1;

/** The model/provider identity leads; timed rows reserve their second line for visible Pacific hours. */
export function dealTableLines(rows: DealRow[], metric: DealMetric, theme: Theme, width: number, selected = -1): string[] {
	const score = (n: number | undefined) => n === undefined ? "—" : String(n);
	const value = (r: DealRow) => metric === "basket" ? displayDealRate(r.basket) : (metric === "discount" ? r.discount : r.saving) === undefined ? "—" : formatPercent((metric === "discount" ? r.discount : r.saving)!);
	const state = (r: DealRow) => r.period === "off-peak" ? "Off" : r.period === "peak" ? "Peak" : r.period === "unlisted" ? "No rate" : "—";
	const windows = (r: DealRow) => r.timing ? [
		`Off ${displayDealWindow(r.timing.off.start, r.timing.off.end)}`,
		`Peak ${displayDealWindow(r.timing.peak.start, r.timing.peak.end)}`,
	] : [r.reason, ""];
	const cell = (s: string, size: number, right = false) => fitAlign(s, Math.max(1, size), right);
	const narrow = width < (metric === "saving" ? 103 : metric === "discount" ? 92 : 76);
	const label = metric === "discount" ? "Disc" : metric === "saving" ? "Save" : "Basket";
	if (narrow) {
		const out = [theme.fg("dim", metric === "saving" ? "  Model · next windows (Pacific)" : "  Model · USD/M in/out · AA I/C")];
		for (const [i, r] of rows.entries()) {
			const [off, peak] = windows(r);
			out.push(theme.fg(i === selected ? "accent" : "text", `${i === selected ? "› " : "  "}${displayDealId(r.id)}`));
			out.push(theme.fg("muted", `  ${metric === "saving" ? `${state(r)} at scan · ${value(r)} saved · ${displayDealProvider(r.provider)}` : `${label} ${value(r)} · ${displayDealProvider(r.provider)}`}`));
			if (metric === "saving") out.push(theme.fg("muted", `  ${off}`), theme.fg("muted", `  ${peak}`));
			out.push(theme.fg("text", `  In ${displayDealRate(r.input)}  Out ${displayDealRate(r.output)}  · AA ${score(r.quality)}/${score(r.coding)}`));
		}
		return out.map((line) => fit(line, width));
	}
	const rateWidth = Math.max(6, ...rows.flatMap((r) => [displayDealRate(r.input).length, displayDealRate(r.output).length]));
	const providerWidth = width >= (metric === "saving" ? 103 : 92) ? 16 : 0;
	const columns = [providerWidth, rateWidth, rateWidth, 7, 6, 6, ...(metric === "saving" ? [8] : [])].filter((w) => w > 0);
	const modelWidth = Math.min(44, width - 2 - columns.reduce((sum, n) => sum + n, 0) - 2 * columns.length);
	const cols = (model: string, provider: string, input: string, output: string, amount: string, intel: string, coding: string, status: string) =>
		`  ${cell(model, modelWidth)}${providerWidth ? `  ${cell(provider, providerWidth)}` : ""}  ${cell(input, rateWidth, true)}  ${cell(output, rateWidth, true)}  ${cell(amount, 7, true)}  ${cell(intel, 6, true)}  ${cell(coding, 6, true)}${metric === "saving" ? `  ${cell(status, 8)}` : ""}`;
	const out = [theme.fg("dim", cols("Model", "Provider", "In", "Out", label, "AA I", "AA C", "At scan"))];
	for (const [i, r] of rows.entries()) {
		out.push(cols(theme.fg(i === selected ? "accent" : "text", `${i === selected ? "›" : " "}${displayDealId(r.id)}`),
			displayDealProvider(r.provider), displayDealRate(r.input), displayDealRate(r.output), value(r), score(r.quality), score(r.coding), state(r)));
		if (metric === "saving") out.push(theme.fg("muted", `    ${windows(r).filter(Boolean).join("  ·  ")}`));
	}
	return out.map((line) => fit(line, width));
}

function dealsView(title: string, d: DealsDetails, expanded: boolean, theme: Theme, width: number): string[] {
	const dim = (text: string) => theme.fg("dim", text);
	const out = [theme.fg("toolTitle", theme.bold(title)) + ` ${theme.fg("accent", "deals")}`
		+ dim(` · ${d.eligible} models · ${d.endpointsChecked} endpoint catalogs`)];
	if (d.endpointFailures) out.push(theme.fg("warning", `  promotions incomplete: ${d.endpointFailures} failed`));
	const group = (label: string, rows: DealRow[], metric: DealMetric, cap: number) => {
		const shown = rows.slice(0, expanded ? 12 : cap);
		out.push(dim(`  ${label} · ${rows.length} offer${rows.length === 1 ? "" : "s"}${rows.length > shown.length ? ` · ${rows.length - shown.length} more in /deals` : ""}`));
		if (!rows.length) { out.push(dim("    none with available evidence")); return; }
		out.push(...dealTableLines(shown, metric, theme, width));
		if (expanded) for (const r of shown) out.push(...indented(dim(`${displayDealId(r.id)} · ${r.reason} · ctx ${Math.round(r.context / 1000)}k${r.configured ? "" : " · add to models.json"}`), 4, width));
	};
	group("provider discounts (already in endpoint price)", d.discounts, "discount", 4);
	group("timed rates (next Pacific off-peak / peak)", d.offPeak, "saving", 3);
	group(`frontier value · AA top 15% (≥${d.frontierFloor ?? "?"})`, d.frontier, "basket", 2);
	group(`light value · AA next 35% (≥${d.lightFloor ?? "?"})`, d.light, "basket", 2);
	if (expanded) out.push(...indented(dim(`AA = Artificial Analysis Intelligence / Coding indices, not percentages. Endpoint discount % is already in that provider's price, not a comparison to the model-wide price. Off-peak saving % is against the highest-priced UTC window; off-peak $/M is the cheaper window's rate, not necessarily the active rate. At scan means the active rate when evaluated. Window times are Pacific (PDT/PST). Evaluated ${d.evaluatedAt}; catalog/endpoints may be cached up to 10m. Basket = 1M input + 250k output. No model selected.`), 2, width));
	else out.push(...indented(dim("/deals opens the full sortable sheet · ") + keyHint("app.tools.expand", "for evidence"), 2, width));
	return out.map((line) => fit(line, width));
}

export function resultView(
	title: string,
	action: string | undefined,
	subject: string,
	result: ControlResultLike,
	opts: { expanded?: boolean },
	theme: Theme,
	width: number,
): string[] {
	const inner = Math.max(1, width);
	if (result.details?.backend === "process") {
		if ((title === "delegate" || action === "wait") && result.details.status === "running") return [];
		return processLines(result.details, Boolean(opts.expanded), theme, inner);
	}
	if (result.details?.kind === "runs" && result.details.rows?.some((v: any) => v.backend === "process")) {
		return result.details.rows.flatMap((v: any) => v.backend === "process" ? processLines(v, false, theme, inner) : resultLines(asRunView(v)!, false, theme, inner));
	}
	const single = asRunView(result.details) ?? asRunView(result.details?.run);
	if (single) {
		// Async launch stays invisible in chat; its completion message is the one outcome record.
		if ((title === "delegate" || action === "wait") && single.status === "running") return [];
		return resultLines(single, Boolean(opts.expanded), theme, inner);
	}

	const rows = Array.isArray(result.details?.rows) && result.details?.kind === "runs" ? result.details.rows.map((r: any) => asRunView(r) ?? r) : result.details?.rows;
	if (result.details?.kind === "runs" && Array.isArray(rows) && rows.every(isRunRow)) {
		const running = rows.filter((r) => r.status === "running").length;
		return [
			theme.fg("toolTitle", theme.bold(title)) + ` ${theme.fg("accent", "status")}`
				+ theme.fg("muted", ` ${rows.length} child${rows.length === 1 ? "" : "ren"}`)
				+ (running ? theme.fg("accent", ` · ${running} running`) : ""),
			...rows.map((r) => `  ${runLine(r, theme, inner - 2)}`),
		];
	}

	if (result.details?.kind === "roles" && Array.isArray(rows) && rows.every(isRoleRow)) {
		const pad = (value: string, to: number) => value.padEnd(to);
		const nameWidth = Math.max(...rows.map((r) => r.name.length), 4);
		const modeWidth = Math.max(...rows.map((r) => r.mode.length), 4);
		const modelWidth = Math.max(...rows.map((r) => r.model.length), 5);
		// What a role does to your tree and what it costs to run it are the facts you pick by.
		// Its prose is written for the model and does not survive a column, so it waits for the expand.
		return [
			theme.fg("toolTitle", theme.bold(title)) + ` ${theme.fg("accent", "roles")}` + theme.fg("muted", ` ${rows.length}`),
			...rows.map((r) => fit("  "
				+ theme.fg("text", pad(r.name, nameWidth)) + "  "
				+ theme.fg("muted", pad(r.mode, modeWidth)) + "  "
				+ theme.fg(r.approved === true ? "dim" : "warning", pad(r.model, modelWidth)) + "  "
				// A delegating role's own tools may be read-only; the children it starts may write.
				+ theme.fg(r.writes === true || r.delegates === true ? "warning" : "success", r.writes === true ? (r.delegates === true ? "writes; delegates" : "writes") : r.delegates === true ? "delegates; can write via children" : "read-only")
				+ theme.fg("dim", r.tools.length === 1 && r.tools[0] === "*" ? " · every tool" : ` · ${r.tools.length} tools`)
				+ (r.timeoutMs ? theme.fg("dim", ` · ${Math.round(r.timeoutMs / 60000)}m`) : "")
				+ ((r.dropped?.length ?? 0) ? theme.fg("warning", ` · ${r.dropped.length} unavailable`) : ""),
				inner)),
			...(opts.expanded
				? rows.flatMap((r) => [
					"",
					theme.fg("text", `  ${r.name}`) + theme.fg("dim", `  ${r.tools.join(" ")}`),
					...(r.via ? [theme.fg("dim", `  model via ${r.via}`)] : []),
					...wrapTextWithAnsi(theme.fg("dim", `  ${r.description}`), inner),
					theme.fg("dim", `  ${r.source}`),
				])
				: [theme.fg("muted", "  ") + keyHint("app.tools.expand", "what each role is for, and where it comes from")]),
		];
	}

	// Pi exits on any line wider than the terminal, and this record is re-rendered at whatever width
	// the terminal has after a reload. The view wraps to fit; the clamp makes that a guarantee.
	if (action === "models" && isModelsDetails(result.details)) {
		return modelsView(title, subject, result.details, Boolean(opts.expanded), theme, inner).map((l) => fit(l, inner));
	}
	if (action === "deals" && isDealsDetails(result.details)) {
		return dealsView(title, result.details, Boolean(opts.expanded), theme, inner);
	}

	const text = textOf(result.content).trim();
	const header = theme.fg("toolTitle", theme.bold(title))
		+ (action ? ` ${theme.fg("accent", action)}` : "")
		+ (subject ? theme.fg("muted", ` ${subject}`) : "");
	const styled = text.split("\n").map((line) => theme.fg(result.isError ? "error" : "toolOutput", line)).join("\n");
	const all = text ? wrapTextWithAnsi(styled, inner) : [];
	if (opts.expanded) return [header, ...all];
	const { shown, hidden } = previewLines(all, CONTROL_PREVIEW_LINES);
	return [header, ...shown, ...(hidden
		? [theme.fg("muted", `\u2026 ${hidden} more line${hidden === 1 ? "" : "s"},`) + ` ${keyHint("app.tools.expand", "to expand")}`]
		: [])];
}

export function framed(build: (width: number) => string[]): Component {
	return { render: build, invalidate() {} };
}
