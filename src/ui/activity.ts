import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { type Component, type Focusable, matchesKey, type TUI, type TuiMouseEvent, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { AgentsPanel, currentExecutions, type ExternalNav, type LiveSource } from "../inspector.js";
import { agentProgress, agentWarning, frame, runLine, withLegend, processLine } from "../render.js";
import { renderTodoOverviewLines, renderTodoSectionLines } from "../todo-render.js";
import type { TodoState } from "../todo.js";
import { GLYPH } from "./glyphs.ts";
import { COMPACT_KEY, FOCUS_KEY, momSectionLines, type PanelView } from "./panel.ts";
import { agentListHint, chordLabel, hint, joinHints } from "./hints.ts";
import { cut, fit, fitPad, padTo, selectedRow } from "./text.ts";
import { keepInView, moveIndex, stepFor } from "./scroll.ts";
import { SPIN_MS, spinning } from "./trail-view.ts";
import type { SettingsRow } from "./settings-panel.ts";
import { type Job, type Request, type Snapshot, scheduleLabel, runLimit, exhausted, HARD_MAX_RUNS } from "../spur/scheduler.ts";
import { navKeys } from "./keys.ts";
import { errorMessage } from "../util/text.ts";
import { formatDuration } from "../util/format.ts";
import type { Pin } from "../pinboard.ts";

export const ACTIVITY_WIDGET_KEY = "pi-delegate.activity";
export const ACTIVITY_SECTION_EVENT = "pi-delegate:activity.section.v1";
export const ACTIVITY_READY_EVENT = "pi-delegate:activity.ready.v1";
export const ACTIVITY_CLOSED_EVENT = "pi-delegate:activity.closed.v1";
// Keep the existing cross-extension key so a reload or a separately loaded Path host preserves the mode.
const COMPACT_STATE = Symbol.for("@ssweens/pi-tether/compact");

export interface ExternalActivityItem {
	id: string;
	state: "running" | "done" | "waiting" | "failed" | "stopped" | "idle";
	label: string;
	tag?: string;
	status: string;
	age?: string;
	detail?: string[];
}

export interface ExternalActivitySection {
	id: string;
	title: string;
	summary: string;
	subtitle?: string;
	hint?: string;
	maxRows?: number;
	items: ExternalActivityItem[];
	open?: () => void;
	ack?: () => void;
}

export type ExternalActivityPayload = ExternalActivitySection | { id: string; clear: true };

const EXTERNAL_VIEW_ROWS = 8;
const EXTERNAL_DEFAULT_ROWS = 3;

function externalMark(state: ExternalActivityItem["state"]): { glyph: string; color: "accent" | "success" | "error" | "warning" | "muted" } {
	if (state === "running") return { glyph: GLYPH.running, color: "accent" };
	if (state === "done") return { glyph: GLYPH.done, color: "success" };
	if (state === "failed") return { glyph: GLYPH.failed, color: "error" };
	if (state === "stopped") return { glyph: GLYPH.stopped, color: "warning" };
	return { glyph: GLYPH.idle, color: "muted" };
}

function externalRow(item: ExternalActivityItem, theme: Theme, width: number, selected = false, labelWidth = 18): string {
	const { glyph, color } = externalMark(item.state);
	const age = item.age ?? "";
	const marker = selected ? theme.fg("accent", GLYPH.crumb) : " ";
	const prefix = `${marker} ${theme.fg(color, glyph)} `;
	const bodyWidth = Math.max(1, width - visibleWidth(prefix) - (age ? visibleWidth(age) + 2 : 0));
	const labelCol = Math.min(labelWidth, Math.max(8, Math.floor(bodyWidth * 0.42)));
	const label = fitPad(selected ? theme.bold(theme.fg("accent", oneLine(item.label))) : oneLine(item.label), labelCol);
	const tag = item.tag ? `  ${theme.fg("dim", oneLine(item.tag))}` : "";
	const statusRoom = Math.max(0, bodyWidth - visibleWidth(label) - visibleWidth(tag) - 2);
	const status = statusRoom > 0 ? `  ${theme.fg(item.state === "failed" ? "error" : "muted", fit(oneLine(item.status), statusRoom))}` : "";
	return fit(padTo(`${prefix}${label}${tag}${status}`, width - visibleWidth(age)) + (age ? theme.fg("dim", age) : ""), width);
}

function externalHeading(section: ExternalActivitySection, theme: Theme, width: number, compact = false, selected = false): string {
	const prefix = selected ? `${theme.fg("accent", GLYPH.crumb)} ` : "";
	const title = theme.bold(theme.fg("accent", oneLine(section.title)));
	const parts = compact
		? [section.summary].filter((p): p is string => Boolean(p)).map(oneLine)
		: [section.subtitle, section.summary, section.hint].filter((p): p is string => Boolean(p)).map(oneLine);
	return fit(prefix + title + (parts.length ? theme.fg("muted", ` · ${parts.join(" · ")}`) : ""), width);
}

/** Recap is another unframed section; the coordinator supplies the outer Activity frame. */
export function renderRecapSectionLines(recap: string, theme: Theme, width: number, compact = false): string[] {
	const inner = Math.max(1, Math.floor(width) - 4);
	const maxLine = Math.max(1, inner - 2);
	const lines = wrapTextWithAnsi(recap, maxLine);
	const body = compact ? [truncateToWidth(lines.join(" "), maxLine, "…")] : lines.slice(0, 2);
	if (!compact && lines.length > 2) body[1] = `${truncateToWidth(body[1]!, Math.max(0, inner - 3), "")}…`;
	return [theme.bold(theme.fg("accent", "Recap")), ...body.map(line => `  ${line}`)];
}

function formatCountdown(nextAt: number | null | undefined): string {
  if (!nextAt) return 'no next run';
  const d = nextAt - Date.now();
  if (d <= 0) return 'due';
  const m = Math.ceil(d / 60000);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  if (h >= 48) return `in ${Math.floor(h / 24)}d`;
  const mm = m % 60;
  return `in ${h}h${mm ? `${mm}m` : ''}`;
}

const ACTIVITY_VIEWS = ["All", "Pins", "Agents", "Processes", "Todos", "Path", "Schedules", "Recap", "Swarm"] as const;
type ActivityView = typeof ACTIVITY_VIEWS[number];

function jobState(job: Job): string {
  if (job.timing.kind === "watch") return job.report === undefined ? "watching" : "reporting";
  if (exhausted(job)) return `ended after ${HARD_MAX_RUNS} runs`;
  if (!job.enabled) return (job.runs ?? 0) >= runLimit(job) ? "paused at its run limit" : job.stopped ? "paused after you stopped its run" : "paused";
  if (job.phase.kind === "pending") return "waiting for idle";
  if (job.phase.kind === "active") return "running";
  return job.phase.kind;
}

function jobDetailLines(job: Job, theme: Theme, width: number): string[] {
  const field = (label: string, value: string) => wrapTextWithAnsi(`${theme.fg("muted", `${label}:`)} ${value}`, width);
  const lines = [
    ...field("Job", job.name && job.name !== job.id ? `${job.name} (${job.id})` : job.id),
    ...field("Schedule", scheduleLabel(job)),
    ...field("Next run", job.nextAt ? `${new Date(job.nextAt).toLocaleString()} · ${formatCountdown(job.nextAt)}` : "none"),
    ...field("State", jobState(job)),
    ...field("Runs", `${job.runs ?? 0} of ${runLimit(job)} · ${job.totalRuns ?? 0} of ${HARD_MAX_RUNS} in all${job.origin ? ` · created by ${job.origin === "agent" ? "the agent" : "you"}` : ""}`),
  ];
  if (job.phase.kind === "uncertain") lines.push(...field("Why uncertain", job.phase.reason));
  const last = job.lastRun;
  lines.push(...field("Last run", last ? `${new Date(last.startedAt).toLocaleString()} · took ${formatDuration(last.endedAt - last.startedAt)}${last.aborted ? " · aborted" : ""}` : "never"));
  lines.push(theme.fg("muted", "Prompt:"), ...job.prompt.split("\n").flatMap(line => wrapTextWithAnsi(line, Math.max(1, width - 2)).map(part => `  ${part}`)));
  return lines;
}

/** What a job is for: its name, else its prompt's first line. Ids belong in the detail panel, not the row. */
function jobLabel(job: Job): string {
  return (job.name && job.name !== job.id ? job.name : job.prompt.split("\n", 1)[0]!.trim()) || job.id;
}

/** Where it stands, in words: what a watcher waits for, or a timed job's schedule and next run. */
function jobStatus(job: Job): string {
  if (job.timing.kind === "watch") {
    if (job.phase.kind === "active") return "reporting now";
    if (job.report !== undefined) return "report queued";
    const { target, run, until, idleSeconds, deadline } = job.timing;
    // A process is known by its task in the Processes section, so its id adds nothing here; a file is named.
    const file = run === undefined ? basename(target) : undefined;
    const waiting = until === "exists" ? `${file ?? "it"} to appear` : `${until === "match" ? "a match" : `${idleSeconds}s of quiet`}${file ? ` in ${file}` : ""}`;
    return `waiting for ${waiting} · times out ${formatCountdown(deadline)}`;
  }
  const state = jobState(job);
  return `${scheduleLabel(job)} · ${state === "idle" ? formatCountdown(job.nextAt) : state}`;
}

/** One job per row: its purpose in a shared column, then its status, both cut to fit `width`. */
function jobRows(jobs: readonly Job[], theme: Theme, width: number, selected = -1): string[] {
  const labels = jobs.map(jobLabel), statuses = jobs.map(jobStatus);
  const room = width - 4;
  const widest = (texts: string[]) => Math.max(...texts.map(text => visibleWidth(text)));
  // The status keeps its full width when it can; the label gets the rest, and never less than about a third.
  const column = Math.max(1, Math.min(widest(labels), Math.max(room - widest(statuses), Math.floor(room * 0.35))));
  return jobs.map((_job, index) => {
    const chosen = index === selected;
    const label = fitPad(labels[index]!, column);
    const status = fit(statuses[index]!, room - column);
    return `${chosen ? theme.fg("accent", "›") : " "} ${chosen ? theme.bold(theme.fg("accent", label)) : label}  ${theme.fg("muted", status)}`;
  });
}

const WIDGET_JOBS = 5;

function renderSpurSectionLines(jobs: Job[], theme: Theme, width: number, compact = false): string[] {
  const heading = theme.bold(theme.fg("accent", "Scheduled")) + theme.fg("muted", ` · ${jobs.length}`);
  if (compact) return [heading];
  const shown = jobRows(jobs.slice(0, WIDGET_JOBS), theme, Math.max(1, width - 4));
  const more = jobs.length - WIDGET_JOBS;
  return [heading, ...shown, ...(more > 0 ? [theme.fg("muted", `  … ${more} more in Activity · Schedules`)] : [])];
}

const WIDGET_PINS = 3;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
/** The longest run of `chars` from the start (or the end, `fromEnd`) that fits in `width` columns. Pin text is plain: the tool rejects control characters. */
function takeWidth(text: string, width: number, fromEnd = false): string {
	const chars = [...text];
	if (fromEnd) chars.reverse();
	let taken = "", used = 0;
	for (const char of chars) {
		used += visibleWidth(char);
		if (used > width) break;
		taken = fromEnd ? char + taken : taken + char;
	}
	return taken;
}
/** Prose cut to `width` with `…`, no space stranded before it. */
const fitProse = (text: string, width: number): string => visibleWidth(text) <= width ? text : width > 0 ? `${takeWidth(text, width - 1).trimEnd()}…` : "";
/** A path or URL cut from the front, so it keeps its file name: `…/reports/run.diff`. */
const fitTail = (text: string, width: number): string => visibleWidth(text) <= width ? text : width > 0 ? `…${takeWidth(text, width - 1, true)}` : "";
/** How long ago, in one short token: `now`, `4m`, `2h`, `3d`. */
function pinAge(at: number, now: number): string {
	const minutes = Math.floor(Math.max(0, now - at) / 60_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** What a pin asks of the person, as its glyph and colour: a question waits on them, a resource is there to look at. */
function pinMark(pin: Pin): { glyph: string; color: "warning" | "accent" | "dim" } {
	if (pin.status === "closed") return { glyph: "✓", color: "dim" };
	return pin.kind === "question" ? { glyph: "?", color: "warning" } : { glyph: "↗", color: "accent" };
}

/** Columns left for a pin's title in a row of `width`: glyph and space on the left, the age column on the right. */
const titleRoom = (width: number, age: string) => Math.max(1, width - 2 - (age.length + 2));

/**
 * One pin in one row, built like an Agents row: coloured glyph, bold title, the target's file name in dim when there
 * is room, and the age right-aligned. A closed pin is dim throughout.
 */
function pinRow(pin: Pin, theme: Theme, width: number, now: number): string {
	const { glyph, color } = pinMark(pin), closed = pin.status === "closed";
	const age = closed ? "done" : pinAge(pin.createdAt, now);
	const room = titleRoom(width, age);
	const title = fitProse(oneLine(pin.title), room);
	const spare = room - visibleWidth(title) - 2;
	const file = pin.target && spare >= 8 ? fitTail(basename(pin.target.replace(/\/+$/, "")) || pin.target, spare) : "";
	const left = `${theme.fg(color, glyph)} ${closed ? theme.fg("dim", title) : theme.bold(title)}${file ? theme.fg("dim", `  ${file}`) : ""}`;
	return padTo(left, width - age.length) + theme.fg("dim", age);
}

/** The Pins header: what is waiting on the person first, in warning colour; what is there to review; then closed. */
function pinHeading(pins: readonly Pin[], theme: Theme, withClosed: boolean): string {
	const open = pins.filter(pin => pin.status === "open");
	const questions = open.filter(pin => pin.kind === "question").length, resources = open.length - questions;
	const closed = pins.length - open.length;
	const sep = theme.fg("muted", " · ");
	const parts = [
		questions ? theme.fg("warning", `${questions} to answer`) : "",
		resources ? theme.fg("muted", `${resources} to review`) : "",
		withClosed && closed ? theme.fg("dim", `${closed} closed`) : "",
	].filter(Boolean);
	return theme.bold(theme.fg("accent", "Pins")) + (parts.length ? sep + parts.join(sep) : theme.fg("muted", " · none open"));
}

/** The selected pin's body for the Pins tab: its full title only when the row cut it, its detail, and its target. */
function pinDetailLines(pin: Pin, theme: Theme, width: number, titleCut: boolean): string[] {
	const lines: string[] = [];
	if (titleCut) lines.push(...wrapTextWithAnsi(theme.bold(pin.title), width));
	if (pin.detail) for (const paragraph of pin.detail.split("\n")) lines.push(...(paragraph.trim() ? wrapTextWithAnsi(paragraph, width) : [""]));
	if (pin.target) {
		const name = basename(pin.target.replace(/\/+$/, "")), dir = name ? pin.target.slice(0, pin.target.lastIndexOf(name)) : pin.target;
		const styled = theme.fg("dim", dir) + theme.fg("accent", name);
		if (lines.length) lines.push("");
		// A path has no spaces to wrap at: wrap it alone and hang the glyph, so the glyph never ends up on a line by itself.
		lines.push(...wrapTextWithAnsi(styled, Math.max(1, width - 2)).map((part, index) => `${index ? "  " : `${theme.fg("accent", "↗")} `}${part}`));
	}
	return lines;
}

/** Path's settings panel, built for a submenu: `close` returns to the panel that opened it. Undefined until it is connected. */
/** Path's rows of the settings panel; undefined until Path is connected. */
export type MomRowsFactory = (context: ExtensionContext, tui: TUI) => SettingsRow[] | undefined;
export interface ActivityPinActions { copy(target: string): Promise<void> }

/** Compose one outer frame around already-unframed section rows. */
export function renderActivityLines(sections: readonly (readonly string[])[], theme: Theme, width: number, focused = false, legend?: string): string[] {
	const outer = Math.max(0, Math.floor(width));
	const body: string[] = [];
	for (const section of sections) {
		if (!section.length) continue;
		if (body.length) body.push(theme.fg("borderMuted", ""));
		body.push(...section);
	}
	if (!body.length) return [];
	const lines = frame("Activity", body, "borderAccent", theme, outer);
	const help = legend ?? (focused ? agentListHint() : joinHints(hint.left("agents"), `${chordLabel(FOCUS_KEY)} Activity`, `${chordLabel(COMPACT_KEY)} compact`));
	return withLegend(lines, help, "borderAccent", theme, outer);
}

/** The widget is the focus target; AgentsPanel remains the section renderer and input delegate. */
class ActivityWidget implements Component, Focusable {
	private panel?: AgentsPanel;
	constructor(private readonly owner: ActivityCoordinator) {}
	attach(panel: AgentsPanel): void { this.panel = panel; }
	get focused(): boolean { return Boolean(this.panel?.focused); }
	set focused(value: boolean) { if (this.panel) this.panel.focused = value; }
	handleInput(data: string): void { this.panel?.handleInput(data); }
	/** A click anywhere on the box expands or collapses it, like a tool result. */
	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		this.owner.toggleCompact();
		return { handled: true };
	}
	render(width: number): string[] { return this.owner.renderWidget(width); }
	invalidate(): void {}
}

/** One persistent above-editor activity surface. Child sections never draw their own frame. */
export class ActivityCoordinator {
	private context?: ExtensionContext;
	private live?: LiveSource;
	private openChild?: (id: string) => Promise<void>;
	private todos?: TodoState;
	private recap?: string;
	private overviewRecap?: string;
	private compact = Reflect.get(globalThis, COMPACT_STATE) === true;
	private mom?: () => PanelView;
	private panel?: AgentsPanel;
	private widget?: ActivityWidget;
	private tui?: TUI;
	private theme?: Theme;
	private clearOnShrink?: boolean;
	private installed = false;
	private settledBefore = Date.now();
	private spur: Snapshot = { version: 1, paused: false, jobs: [] };
	private spurControl?: (request: Request) => string;
	private view: ActivityView = "All";
	private selectedJob = 0;
	private confirmRemove?: string;
	private spurNotice = "";
	private pins: Pin[] = [];
	private pinActions?: ActivityPinActions;
	private selectedPinId?: string;
	private pinNotice = "";
	private modelSet = "";
	private momRowsFactory?: MomRowsFactory;
	private spinner?: ReturnType<typeof setInterval>;
	private external = new Map<string, ExternalActivitySection>();
	private externalMode: "none" | "header" | "detail" = "none";
	private selectedExternalId?: string;
	private selectedExternalItem = 0;
	private externalOffset = 0;
	private eventBus?: ExtensionAPI["events"];
	private unbindEvents?: () => void;

	private externalNav(): ExternalNav {
		return {
			has: () => this.external.size > 0,
			active: () => this.externalMode !== "none" && this.external.size > 0,
			enter: () => {
				const first = [...this.external.keys()][0];
				if (!first) return;
				this.selectedExternalId = this.external.has(this.selectedExternalId ?? "") ? this.selectedExternalId : first;
				this.externalMode = "header";
			},
			release: () => {
				this.externalMode = "none";
			},
			legend: () => {
				if (this.externalMode === "detail") return joinHints("↑↓ select", "→/Enter board", "←/Esc back");
				if (this.externalMode === "header") return joinHints("↑↓ select", "← view", "→/Enter board", "Esc back");
				return undefined;
			},
			handleInput: (data: string) => this.handleExternalInput(data),
		};
	}

	private handleExternalInput(data: string): "stay" | "back" | "release" {
		const ids = [...this.external.keys()];
		if (!ids.length) { this.externalMode = "none"; return "release"; }
		const index = Math.max(0, ids.indexOf(this.selectedExternalId ?? ids[0]!));
		const section = this.external.get(ids[index]!)!;
		const nav = navKeys(data);
		if (matchesKey(data, "ctrl+j")) { this.externalMode = "none"; return "release"; }
		if (this.externalMode === "header") {
			if (nav === "cancel") { this.externalMode = "none"; return "release"; }
			if (nav === "left") {
				this.externalMode = "detail";
				this.selectedExternalItem = Math.min(this.selectedExternalItem, Math.max(0, section.items.length - 1));
				this.externalOffset = 0;
				return "stay";
			}
			if (nav === "right" || nav === "confirm") {
				if (section.open) section.open();
				else { this.externalMode = "detail"; this.selectedExternalItem = 0; this.externalOffset = 0; }
				return "stay";
			}
			if (nav === "up") {
				if (index > 0) { this.selectedExternalId = ids[index - 1]; return "stay"; }
				this.externalMode = "none";
				return "back";
			}
			if (nav === "down" && index < ids.length - 1) this.selectedExternalId = ids[index + 1];
			return "stay";
		}
		if (nav === "cancel" || nav === "left") { this.externalMode = "header"; return "stay"; }
		const step = stepFor(nav, EXTERNAL_VIEW_ROWS);
		if (step !== undefined && section.items.length) {
			this.selectedExternalItem = moveIndex(this.selectedExternalItem, step, section.items.length);
			return "stay";
		}
		if ((nav === "right" || nav === "confirm") && section.open) section.open();
		return "stay";
	}

	bindEvents(pi: ExtensionAPI): void {
		this.unbindEvents?.();
		this.eventBus = pi.events;
		this.unbindEvents = pi.events.on(ACTIVITY_SECTION_EVENT, (payload: unknown) => {
			if (!payload || typeof payload !== "object" || typeof (payload as { id?: unknown }).id !== "string") return;
			const entry = payload as ExternalActivityPayload;
			if ("clear" in entry && entry.clear) this.clearExternalSection(entry.id);
			else this.setExternalSection(entry as ExternalActivitySection);
		});
		if (this.installed) pi.events.emit(ACTIVITY_READY_EVENT, {});
	}

	setExternalSection(section: ExternalActivitySection): void {
		this.external.set(section.id, section);
		if (!this.selectedExternalId) this.selectedExternalId = section.id;
		if (this.selectedExternalId === section.id) {
			this.selectedExternalItem = Math.min(this.selectedExternalItem, Math.max(0, section.items.length - 1));
		}
		section.ack?.();
		this.tui?.requestRender();
	}

	clearExternalSection(id: string): void {
		if (!this.external.delete(id)) return;
		if (this.selectedExternalId === id) {
			const next = [...this.external.keys()][0];
			this.selectedExternalId = next;
			this.selectedExternalItem = 0;
			this.externalOffset = 0;
			if (!next) this.externalMode = "none";
			else if (this.externalMode === "detail") this.externalMode = "header";
		}
		this.tui?.requestRender();
	}

	install(context: ExtensionContext, live: LiveSource, openChild: (id: string) => Promise<void>): void {
		this.context = context;
		this.live = live;
		this.openChild = openChild;
		if (context.mode !== "tui" || this.installed) return;
		this.installed = true;
		context.ui.setWidget(ACTIVITY_WIDGET_KEY, (tui, theme) => {
			this.tui = tui;
			this.clearOnShrink = tui.getClearOnShrink();
			tui.setClearOnShrink(true);
			this.theme = theme;
			this.panel?.dispose();
			this.widget = new ActivityWidget(this);
			this.panel = new AgentsPanel(this.live!, theme, tui, id => this.openChild!(id), this.widget);
			this.panel.externalNav = this.externalNav();
			this.panel.modelSet = this.modelSet;
			this.panel.hideSettledBefore(this.settledBefore);
			this.widget.attach(this.panel);
			return this.widget;
		}, { placement: "aboveEditor" });
		context.ui.setWidget("delegate-agents", undefined);
		context.ui.setWidget("pi-delegate.todo", undefined);
		context.ui.setWidget("pi-omp.todo", undefined);
		this.eventBus?.emit(ACTIVITY_READY_EVENT, {});
		this.tui?.requestRender();
	}

	setTodos(state: TodoState): void {
		this.todos = structuredClone(state);
		this.tui?.requestRender();
	}

	setPins(pins: readonly Pin[]): void {
		this.pins = structuredClone([...pins]);
		const rows = this.pinRows();
		if (!rows.some(pin => pin.id === this.selectedPinId)) this.selectedPinId = rows[0]?.id;
		this.tui?.requestRender();
	}

	setPinActions(actions: ActivityPinActions): void { this.pinActions = actions; }

	/** The active model set, shown in the Agents header; "" when none is on. */
	setModelSet(name: string): void {
		if (name === this.modelSet) return;
		this.modelSet = name;
		if (this.panel) this.panel.modelSet = name;
		this.tui?.requestRender();
	}

	setRecap(recap: string | undefined): void {
		this.recap = recap;
		if (recap !== undefined) this.overviewRecap = recap;
		this.tui?.requestRender();
	}

	resetRecap(): void {
		this.overviewRecap = undefined;
		this.setRecap(undefined);
	}


	setSpur(state: Snapshot): void {
		this.spur = state;
		this.tui?.requestRender();
	}

	/** The checkin and cron tools' own `manage`, so the Schedules tab changes jobs through the same validation and save. */
	setSpurControl(control: (request: Request) => string): void { this.spurControl = control; }

	/** Keys for the full-size Activity tab. Returns false for keys the Path view should handle. */
	activityInput(data: string): boolean {
		if (this.confirmRemove) {
			const id = this.confirmRemove;
			this.confirmRemove = undefined;
			if (data === "y") this.control({ action: "remove", id }, `Removed ${id}.`);
			else this.spurNotice = "Remove cancelled.";
			return true;
		}
		const nav = navKeys(data);
		if (nav === "left" || nav === "right") {
			const index = ACTIVITY_VIEWS.indexOf(this.view) + (nav === "left" ? -1 : 1);
			this.showView(ACTIVITY_VIEWS[(index + ACTIVITY_VIEWS.length) % ACTIVITY_VIEWS.length]!);
			return true;
		}
		if (/^[1-9]$/.test(data)) { this.showView(ACTIVITY_VIEWS[Number(data) - 1]!); return true; }
		if (this.view === "Pins") return this.pinInput(data, nav);
		if (this.view === "Swarm") {
			const section = this.external.get("pi-swarm") ?? [...this.external.values()][0];
			if (!section) return false;
			if ((nav === "up" || nav === "down") && section.items.length) {
				this.selectedExternalItem = Math.max(0, Math.min(section.items.length - 1, this.selectedExternalItem + (nav === "up" ? -1 : 1)));
				return true;
			}
			if (nav === "confirm" && section.open) { section.open(); return true; }
			return false;
		}
		if (this.view !== "Schedules") return false;
		const jobs = this.spur.jobs;
		if ((nav === "up" || nav === "down") && jobs.length) {
			this.selectedJob = Math.max(0, Math.min(jobs.length - 1, this.selectedJob + (nav === "up" ? -1 : 1)));
			this.spurNotice = "";
			return true;
		}
		if (data === "g") {
			const paused = this.spur.paused;
			this.control({ action: paused ? "resume" : "pause" }, paused ? "Scheduling resumed." : "Scheduling paused; no job starts until you resume.");
			return true;
		}
		const job = jobs[this.selectedJob];
		if (!job) return false;
		if (data === "p") this.control({ action: job.enabled ? "pause" : "resume", id: job.id }, job.enabled ? `Paused ${job.id}.` : `Resumed ${job.id}.`);
		else if (data === "n") {
			if (!job.enabled && !exhausted(job)) this.spurNotice = `Resume ${job.id} first; Run now does not override a paused job.`;
			else this.control({ action: "run", id: job.id }, this.spur.paused ? `Queued ${job.id}; it waits until scheduling resumes (G).` : `Queued ${job.id}; it runs when Pi is idle.`);
		}
		else if (data === "d") { this.confirmRemove = job.id; this.spurNotice = `Remove ${job.id}? Y removes it; any other key cancels. Active work is not stopped.`; }
		else return false;
		return true;
	}

	activityHints(): string {
		const tabs = "←/→ or 1–9 tabs";
		if (this.view === "Pins") {
			const selected = this.pinRows().find(pin => pin.id === this.selectedPinId);
			return joinHints(tabs, this.pins.length > 1 && "↑↓ select", selected?.target && "Enter/C copy path", selected?.kind === "question" && selected.status === "open" && "answer in chat");
		}
		if (this.view === "Swarm") {
			const section = this.external.get("pi-swarm") ?? [...this.external.values()][0];
			return joinHints(tabs, (section?.items.length ?? 0) > 1 && "↑↓ select", section?.open && "Enter board");
		}
		if (this.view !== "Schedules") return tabs;
		const any = this.spur.jobs.length > 0;
		return joinHints(tabs, any && "↑↓ select", any && "P pause/resume", any && "N run now", any && "D remove", this.spur.paused ? "G resume all" : "G pause all");
	}

	private showView(view: ActivityView): void {
		this.view = view;
		this.confirmRemove = undefined;
		this.spurNotice = "";
		this.pinNotice = "";
	}

	private pinRows(): Pin[] {
		const rank = (pin: Pin) => pin.status === "open" ? (pin.kind === "question" ? 0 : 1) : 2;
		return this.pins.map((pin, index) => ({ pin, index })).sort((a, b) => rank(a.pin) - rank(b.pin) || a.index - b.index).map(row => row.pin);
	}

	/**
	 * The widget: a header, then one row per open pin (at most WIDGET_PINS). The Pins tab: every pin one row per pin,
	 * the selected row highlighted, a rule, then that pin's body. Every row is cut to `width`; only the body wraps.
	 */
	private pinLines(theme: Theme, width: number, detailed = false, compact = false): string[] {
		const rows = this.pinRows(), open = rows.filter(pin => pin.status === "open"), now = Date.now();
		if (!detailed && !open.length) return [];
		const heading = pinHeading(rows, theme, detailed);
		if (compact) {
			// One line beside the other sections: the header, and the first pin waiting on the person.
			const first = open[0];
			return [heading + (first ? theme.fg("muted", " · ") + theme.fg(pinMark(first).color, `${pinMark(first).glyph} ${oneLine(first.title)}`) : "")];
		}
		const lines = [fit(heading, width)];
		if (!detailed) {
			for (const pin of open.slice(0, WIDGET_PINS)) lines.push(`  ${pinRow(pin, theme, Math.max(1, width - 2), now)}`);
			if (open.length > WIDGET_PINS) lines.push(theme.fg("dim", fit(`  … ${open.length - WIDGET_PINS} more · ${chordLabel(FOCUS_KEY)}`, width)));
			return lines;
		}
		if (!rows.length) return [...lines, "", theme.fg("muted", "Nothing pinned.")];
		lines.push("");
		for (const pin of rows) {
			const row = pinRow(pin, theme, Math.max(1, width - 2), now);
			lines.push(pin.id === this.selectedPinId ? selectedRow(theme, `${theme.fg("accent", "›")} ${row}`, width) : `  ${row}`);
		}
		const selected = rows.find(pin => pin.id === this.selectedPinId);
		if (selected) {
			const age = selected.status === "closed" ? "done" : pinAge(selected.createdAt, now);
			const body = pinDetailLines(selected, theme, width, visibleWidth(oneLine(selected.title)) > titleRoom(width - 2, age));
			if (body.length) lines.push(theme.fg("borderMuted", "─".repeat(width)), ...body);
		}
		if (this.pinNotice) lines.push("", ...wrapTextWithAnsi(theme.fg("accent", this.pinNotice), width));
		return lines;
	}

	private pinInput(data: string, nav: ReturnType<typeof navKeys>): boolean {
		const rows = this.pinRows();
		if ((nav === "up" || nav === "down") && rows.length) {
			const index = Math.max(0, rows.findIndex(pin => pin.id === this.selectedPinId));
			this.selectedPinId = rows[Math.max(0, Math.min(rows.length - 1, index + (nav === "up" ? -1 : 1)))]?.id;
			this.pinNotice = "";
			return true;
		}
		const pin = rows.find(item => item.id === this.selectedPinId) ?? rows[0];
		if (!pin) return false;
		if (nav === "confirm") {
			if (pin.target) void this.copyPinTarget(pin);
			else this.pinNotice = "Answer questions in chat; the agent closes pins after addressing them.";
			return true;
		}
		if (data === "d") { this.pinNotice = "The agent closes pins after addressing them."; return true; }
		if (data === "c") { void this.copyPinTarget(pin); return true; }
		return false;
	}

	private async copyPinTarget(pin: Pin): Promise<void> {
		if (!pin.target) { this.pinNotice = "This pin has no target to copy."; this.tui?.requestRender(); return; }
		try {
			if (!this.pinActions) throw new Error("Pin actions are unavailable.");
			await this.pinActions.copy(pin.target); this.pinNotice = `Copied: ${pin.target}`;
		}
		catch (error) { this.pinNotice = errorMessage(error); }
		this.tui?.requestRender();
	}

	private control(request: Request, done: string): void {
		if (!this.spurControl) { this.spurNotice = "Scheduling is not ready in this session."; return; }
		try { this.spurControl(request); this.spurNotice = done; }
		catch (error) { this.spurNotice = errorMessage(error); }
	}

	private scheduleLines(theme: Theme, width: number, detailed: boolean): string[] {
		const jobs = this.spur.jobs;
		const lines = wrapTextWithAnsi(theme.bold(theme.fg("accent", "Schedules")) + theme.fg("muted", ` · scheduling ${this.spur.paused ? "paused" : "on"}`), width);
		if (!jobs.length) return [...lines, ...wrapTextWithAnsi(theme.fg("muted", "No scheduled jobs. Ask the agent to schedule one with its checkin or cron tool."), width),
			...(detailed && this.spurNotice ? ["", ...wrapTextWithAnsi(theme.fg("accent", this.spurNotice), width)] : [])];
		this.selectedJob = Math.min(this.selectedJob, jobs.length - 1);
		lines.push(...jobRows(jobs, theme, width, detailed ? this.selectedJob : -1));
		if (!detailed) return lines;
		lines.push("", ...jobDetailLines(jobs[this.selectedJob]!, theme, width));
		if (this.spurNotice) lines.push("", ...wrapTextWithAnsi(theme.fg(this.confirmRemove ? "warning" : "accent", this.spurNotice), width));
		return lines;
	}


	setCompact(compact: boolean): void {
		this.compact = compact;
		Reflect.set(globalThis, COMPACT_STATE, compact);
		this.tui?.requestRender();
	}

	isCompact(): boolean { return this.compact; }
	toggleCompact(): void { this.setCompact(!this.compact); }

	setMom(view: () => PanelView): void {
		this.mom = view;
		this.tui?.requestRender();
	}

	clearMom(): void {
		this.mom = undefined;
		this.spin(false);
		this.tui?.requestRender();
	}

	/** Path's spinner repaints on its own clock while the last frame drew one; a state change alone would leave it frozen. */
	private spin(on: boolean): void {
		if (on && !this.spinner) { this.spinner = setInterval(() => this.tui?.requestRender(), SPIN_MS); this.spinner.unref?.(); }
		if (!on && this.spinner) { clearInterval(this.spinner); this.spinner = undefined; }
	}

	private externalSectionLines(section: ExternalActivitySection, theme: Theme, width: number, detailed: boolean, compact: boolean): string[] {
		const selectedHeader = Boolean(this.panel?.focused) && this.externalMode === "header" && this.selectedExternalId === section.id;
		const heading = externalHeading(section, theme, width, compact, selectedHeader);
		if (compact) return [heading];
		const items = section.items;
		const labelWidth = Math.min(20, Math.max(8, ...items.map(item => visibleWidth(oneLine(item.label)))));
		if (!detailed) {
			const cap = Math.max(0, section.maxRows ?? EXTERNAL_DEFAULT_ROWS);
			const lines = [heading];
			for (const item of items.slice(0, cap)) lines.push(externalRow(item, theme, width, false, labelWidth));
			const more = items.length - cap;
			if (more > 0) lines.push(theme.fg("dim", fit(`  … ${more} more (${selectedHeader ? "← view" : `← ${section.title}`})`, width)));
			return lines;
		}
		if (!items.length) return [heading, theme.fg("muted", "No swarm members.")];
		const selectedIndex = Math.max(0, Math.min(items.length - 1, this.selectedExternalItem));
		const windowSize = Math.min(EXTERNAL_VIEW_ROWS, items.length);
		this.externalOffset = keepInView(this.externalOffset, selectedIndex, windowSize, items.length);
		const range = items.length > windowSize ? ` · ${this.externalOffset + 1}–${this.externalOffset + windowSize}/${items.length}` : "";
		const lines = [externalHeading({ ...section, summary: `${section.summary}${range}` }, theme, width, false, false)];
		for (let i = this.externalOffset; i < this.externalOffset + windowSize; i++) {
			lines.push(externalRow(items[i]!, theme, width, i === selectedIndex, labelWidth));
		}
		const detail = items[selectedIndex]?.detail ?? [];
		if (detail.length) {
			lines.push(theme.fg("borderMuted", "─".repeat(width)));
			for (const line of detail) lines.push(...wrapTextWithAnsi(line, width));
		}
		return lines;
	}

	renderOverview(theme: Theme, width: number): string[] {
		const inner = Math.max(1, Math.floor(width) - 4);
		const heading = (text: string) => theme.bold(theme.fg("accent", text));
		const { agents, finishedAgents, processes, finishedProcesses } = currentExecutions(this.live, this.settledBefore);
		const agentSection = (label: string, runs: typeof agents) => {
			const lines = [heading(label)];
			for (const run of runs) {
				const indent = "  ".repeat(Math.max(0, (run.depth ?? 1) - 1));
				const width = Math.max(1, inner - indent.length);
				lines.push(indent + runLine(run, theme, width));
				for (const warning of agentWarning(run, theme, width)) lines.push(indent + warning);
				lines.push(`${indent}  ${agentProgress(run, theme, Math.max(1, width - 2))}`);
			}
			if (!runs.length) lines.push(theme.fg("muted", "No current agents."));
			return lines;
		};
		const processSection = (label: string, runs: typeof processes) =>
			[heading(label), ...(runs.length ? runs.map(run => processLine(run, theme, inner)) : [theme.fg("muted", "No current processes.")])];
		const sections: Record<Exclude<ActivityView, "All">, () => string[]> = {
			Pins: () => this.pinLines(theme, inner, true),
			Agents: () => agentSection("Agents", [...agents, ...finishedAgents]),
			Processes: () => processSection("Processes", [...processes, ...finishedProcesses]),
			Todos: () => renderTodoOverviewLines(this.todos, theme, width),
			Path: () => { const mom = this.mom?.(); return mom ? momSectionLines(mom, theme, width, false) : [heading("Path"), theme.fg("muted", "Path is unavailable.")]; },
			Schedules: () => this.scheduleLines(theme, inner, this.view === "Schedules"),
			Recap: () => [heading("Recap"), ...wrapTextWithAnsi(this.overviewRecap || "No recap yet.", inner)],
			Swarm: () => {
				const section = this.external.get("pi-swarm") ?? [...this.external.values()][0];
				return section ? this.externalSectionLines(section, theme, inner, true, false) : [heading("Swarm"), theme.fg("muted", "No active swarm.")];
			},
		};
		const tabs = ACTIVITY_VIEWS.map((view, index) => view === this.view
			? theme.bold(theme.fg("accent", `[${index + 1} ${view}]`)) : theme.fg("muted", ` ${index + 1} ${view} `)).join("");
		const externalAll = [...this.external.values()].map(section => this.externalSectionLines({ ...section, maxRows: section.items.length }, theme, inner, false, false));
		const body = this.view === "All" ? [
			this.pinLines(theme, inner),
			...(agents.length ? [agentSection("Agents", agents)] : []),
			...(processes.length ? [processSection("Processes", processes)] : []),
			...externalAll,
			...(finishedAgents.length || !agents.length ? [agentSection(agents.length ? "Finished agents" : "Agents", finishedAgents)] : []),
			...(finishedProcesses.length ? [processSection(processes.length ? "Finished processes" : "Processes", finishedProcesses)] : []),
			...(["Todos", "Path", "Schedules", "Recap"] as const).map(view => sections[view]()),
		].filter(lines => lines.length).flatMap((lines, index) => index ? ["", ...lines] : lines) : sections[this.view]();
		return [...wrapTextWithAnsi(tabs, inner), "", ...body];
	}

	focusAgents(): void {
		this.panel?.focus();
	}

	/** The person sent a prompt: runs that settled before it leave the Agents section. */
	markPrompt(): void {
		this.settledBefore = Date.now();
		this.panel?.hideSettledBefore(this.settledBefore);
		this.tui?.requestRender();
	}

	/** Path offers its settings panel here, so /delegate settings can open it as a submenu. */
	setMomRows(factory: MomRowsFactory | undefined): void { this.momRowsFactory = factory; }
	momRows(context: ExtensionContext, tui: TUI): SettingsRow[] | undefined { return this.momRowsFactory?.(context, tui); }

	dispose(): void {
		this.spin(false);
		this.eventBus?.emit(ACTIVITY_CLOSED_EVENT, {});
		this.unbindEvents?.();
		this.unbindEvents = undefined;
		this.eventBus = undefined;
		this.external.clear();
		this.externalMode = "none";
		this.panel?.dispose();
		this.panel = undefined;
		this.widget = undefined;
		this.recap = undefined;
		this.overviewRecap = undefined;
		this.setCompact(false);
		if (this.tui && this.clearOnShrink !== undefined) this.tui.setClearOnShrink(this.clearOnShrink);
		this.clearOnShrink = undefined;
		if (this.context?.mode === "tui") this.context.ui.setWidget(ACTIVITY_WIDGET_KEY, undefined);
		this.tui = undefined;
		this.theme = undefined;
		this.installed = false;
	}

	renderWidget(width: number): string[] {
		const theme = this.theme;
		if (!theme) return [];
		const terminalWidth = process.stdout.isTTY && Number.isInteger(process.stdout.columns) ? process.stdout.columns : this.tui?.terminal.columns ?? Math.floor(width);
		const outer = Math.max(0, Math.min(Math.floor(width), terminalWidth));
		const inner = Math.max(1, outer - 4);
		if (this.externalMode === "detail" && this.panel?.focused) {
			const section = this.external.get(this.selectedExternalId ?? "");
			if (section) {
				const lines = this.externalSectionLines(section, theme, inner, true, false);
				return renderActivityLines([lines], theme, outer, true, this.externalNav().legend()).map(line => cut(line, outer));
			}
			this.externalMode = "none";
		}
		const sections: string[][] = [];
		const mom = this.mom?.();
		sections.push(this.pinLines(theme, inner, false, this.compact));
		if (this.panel) sections.push(...this.panel.renderSections(inner + 4, this.compact));
		for (const section of this.external.values()) {
			sections.push(this.externalSectionLines(section, theme, inner, false, this.compact));
		}
		if (this.todos) sections.push(renderTodoSectionLines(this.todos, theme, inner + 4, this.compact));
		this.spin(Boolean(mom?.trail && spinning(mom.status)));
		if (mom) sections.push(momSectionLines(mom, theme, inner + 4, this.compact));
		if (this.recap && !this.compact) sections.push(renderRecapSectionLines(this.recap, theme, inner + 4, this.compact));
		if (this.spur.jobs.length) sections.push(renderSpurSectionLines(this.spur.jobs, theme, inner + 4, this.compact));
		if (this.compact) {
			// One line: each section's title and count, side by side.
			const parts = sections.filter(section => section.length).map(section => section[0]!);
			if (this.recap) parts.push(theme.fg("muted", this.recap.replace(/\s+/g, " ")));
			sections.length = 0;
			if (parts.length) sections.push([cut(parts.join(theme.fg("dim", " │ ")), inner)]);
		}
		const legend = this.panel?.focused ? this.externalNav().legend() : undefined;
		return renderActivityLines(sections, theme, outer, Boolean(this.panel?.focused), legend).map(line => cut(line, outer));
	}
}

const coordinators = new WeakMap<ExtensionAPI, ActivityCoordinator>();

export function activityFor(pi: ExtensionAPI): ActivityCoordinator {
	let coordinator = coordinators.get(pi);
	if (!coordinator) {
		coordinator = new ActivityCoordinator();
		coordinators.set(pi, coordinator);
	}
	return coordinator;
}

