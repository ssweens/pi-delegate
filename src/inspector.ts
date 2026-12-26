/** Live work stays pinned; history is on demand. Both open the same child conversation. */
import { CustomEditor, getSelectListTheme, keyHint, type KeybindingsManager, type SettingsManager, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, isKeyRelease, matchesKey, SelectList, type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { ChildTranscript, type ChildActivity } from "./transcript.js";
import { formatDuration } from "./util/format.ts";
import { errorMessage } from "./util/text.ts";
import { FilterInput, filterBy } from "./ui/filter.ts";
import { agentListHint, chordLabel, hint, joinHints, keyLabel } from "./ui/hints.ts";
import { navKeys } from "./ui/keys.ts";
import { keepInView, moveIndex, stepFor } from "./ui/scroll.ts";
import { fit, fitPad, indent, padTo } from "./ui/text.ts";
import { agentDetail, agentProgress, agentState, agentWarning, progressText, frame, runTitle, statusMark, withLegend, processLine, processText, type RunView } from "./render.js";
import type { ProcessRunView } from "./process-backend.js";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { renderTodoOverviewLines } from "./todo-render.ts";

export interface LiveSource {
	all(): RunView[];
	processes?(): ProcessRunView[];
	activity(id: string): ChildActivity;
	subscribe(listener: () => void): () => void;
	steer(id: string, message: string): Promise<void>;
	cancel(id: string): Promise<void>;
}

/** Preserve source order within each group, without moving an active child behind a finished parent. */
export function currentExecutions(src: LiveSource | undefined, settledBefore: number) {
	const agents: RunView[] = [], finishedAgents: RunView[] = [];
	const processes: ProcessRunView[] = [], finishedProcesses: ProcessRunView[] = [];
	for (const run of src?.all() ?? []) {
		if (!run.settled) agents.push(run);
		else if ((run.endedAt ?? 0) >= settledBefore) finishedAgents.push(run);
	}
	for (const run of src?.processes?.() ?? []) {
		if (run.status === "running") processes.push(run);
		else if ((run.endedAt ?? 0) >= settledBefore) finishedProcesses.push(run);
	}
	return { agents, finishedAgents, processes, finishedProcesses };
}

const TICK_MS = 250;
const LIST_ROWS = 4;
const STOP_KEY = "ctrl+x", LATEST_KEY = "ctrl+end";

function icon(v: RunView, theme: Theme): string {
	const { color, glyph } = statusMark(v);
	return theme.fg(color, glyph);
}

/** The main editor, when it is what has focus: Pi's editor exposes its cursor and autocomplete state. */
type EditorLike = Component & { getCursor(): { line: number; col: number }; getText(): string; isShowingAutocomplete?(): boolean };
const isEditor = (c: Component | null): c is EditorLike =>
	Boolean(c) && typeof (c as Partial<EditorLike>).getCursor === "function" && typeof (c as Partial<EditorLike>).getText === "function";

/**
 * Live executions stay pinned, with the runs they started indented beneath them, and runs that settled
 * since the person's last prompt stay listed (dimmed) so their reports are one keypress away. ← at the
 * start of the editor's draft enters the list; ↑↓ select, → or Enter opens a child, ← or Esc returns.
 */
export interface ExternalNav {
	has(): boolean;
	active(): boolean;
	enter(): void;
	handleInput(data: string): "stay" | "back" | "release";
	release(): void;
	legend(): string | undefined;
}

export class AgentsPanel implements Component, Focusable {
	focused = false;
	/** The active model set (`delegate.modelSet`), named in the header while one is on; "" when none. */
	modelSet = "";
	externalNav?: ExternalNav;
	private selectedId?: string;
	private settledBefore = 0;
	private offset = 0;
	private previousFocus: Component | null = null;
	private timer?: ReturnType<typeof setInterval>;
	private unsubscribe: () => void;
	private removeInputListener: () => void;
	private opening = false;

	constructor(private src: LiveSource, private theme: Theme, private tui: TUI, private openChild: (id: string) => Promise<void>, private focusTarget?: Component & Focusable) {
		this.unsubscribe = src.subscribe(() => this.update());
		// Fullscreen transcript navigation runs before focused-component input. Consume list
		// navigation here so Home/PageDown cannot move the parent transcript behind the list.
		this.removeInputListener = tui.addInputListener((data) => {
			if (isKeyRelease(data)) return { consume: true };
			if (tui.hasOverlay()) return;
			if (!this.focused) {
				if (navKeys(data) !== "left" || this.opening || (!this.rows().length && !this.externalNav?.has())) return;
				// Only from the very start of the draft, with no completion menu open: anywhere else ← moves the cursor.
				const editor = (tui as TUI & { getFocusedComponent(): Component | null }).getFocusedComponent();
				if (!isEditor(editor) || editor.isShowingAutocomplete?.()) return;
				const { line, col } = editor.getCursor();
				if (line !== 0 || col !== 0) return;
				this.focus();
				return { consume: true };
			}
			this.handleInput(data);
			return { consume: true };
		});
		this.update();
	}

	private rows(): (RunView | ProcessRunView)[] {
		const { agents, finishedAgents, processes, finishedProcesses } = currentExecutions(this.src, this.settledBefore);
		return [...agents, ...processes, ...finishedAgents, ...finishedProcesses];
	}

	/** Settled runs that ended before this time are no longer listed: the person has moved on. */
	hideSettledBefore(time: number) {
		this.settledBefore = time;
		if (this.focused && !this.rows().length && !this.externalNav?.has()) this.release();
	}

	focus() {
		if (this.opening || this.tui.hasOverlay()) return;
		if (this.focused) { this.release(); return; }
		const rows = this.rows();
		if (!rows.length && !this.externalNav?.has()) return;
		if (!rows.length) this.externalNav?.enter();
		else if (!rows.some(r => r.id === this.selectedId)) this.selectedId = rows[0].id;
		// Both Pi renderers expose this public TuiBase method; the TUI interface omits it.
		this.previousFocus = (this.tui as TUI & { getFocusedComponent(): Component | null }).getFocusedComponent();
		this.tui.setFocus(this.focusTarget ?? this);
		this.tui.requestRender();
	}

	private release() {
		this.focused = false;
		this.externalNav?.release();
		this.tui.setFocus(this.previousFocus);
		this.tui.requestRender();
	}

	private update() {
		const rows = this.rows();
		const active = rows.some(v => v.backend === "process" ? v.status === "running" : !v.settled);
		if (active && !this.timer) this.timer = setInterval(() => this.tui.requestRender(), TICK_MS);
		if (!active && this.timer) { clearInterval(this.timer); this.timer = undefined; }
		if (!rows.length && !this.externalNav?.has() && this.focused && !this.opening) this.release();
		this.tui.requestRender();
	}

	handleInput(data: string) {
		const rows = this.rows();
		// Typing is for the editor: a printable key leaves the list and lands in the draft, never lost here.
		if (!this.opening && data.length > 0 && !/[\x00-\x1f\x7f]/.test(data)) {
			const editor = this.previousFocus;
			this.release();
			editor?.handleInput?.(data);
			return;
		}
		if (this.externalNav?.active()) {
			const next = this.externalNav.handleInput(data);
			if (next === "release") { this.release(); return; }
			if (next === "back") {
				if (rows.length) this.selectedId = rows.at(-1)!.id;
				else { this.release(); return; }
			}
			this.tui.requestRender();
			return;
		}
		let index = Math.max(0, rows.findIndex((r) => r.id === this.selectedId));
		const nav = navKeys(data);
		if (nav === "cancel" || nav === "left" || matchesKey(data, "ctrl+j")) { this.release(); return; }
		const step = stepFor(nav, LIST_ROWS);
		if (step !== undefined) {
			if (step > 0 && index === rows.length - 1 && this.externalNav?.has()) {
				this.externalNav.enter();
				this.tui.requestRender();
				return;
			}
			index = moveIndex(index, step, rows.length);
		}
		else if ((nav === "confirm" || nav === "right") && rows[index] && !this.opening) {
			this.selectedId = rows[index].id;
			this.opening = true;
			void this.openChild(this.selectedId).finally(() => {
				this.opening = false;
				// Back from the child: stay in the list, so → and ← walk between children and the editor.
				if (this.rows().length) { this.tui.setFocus(this.focusTarget ?? this); this.tui.requestRender(); }
				else this.release();
			});
			return;
		}
		this.selectedId = rows[index]?.id;
		this.tui.requestRender();
	}

	private section(rows: readonly RunView[], width: number, compact = false) {
		if (!rows.length) return undefined;
		const index = this.focused ? rows.findIndex(r => r.id === this.selectedId) : -1;
		const count = Math.min(LIST_ROWS, Math.max(1, this.tui.terminal.rows - 10 - (index >= 0 ? 1 : 0)), rows.length);
		this.offset = index < 0 ? 0 : keepInView(this.offset, index, count, rows.length);
		const inner = Math.max(1, width - 4);
		const roleWidth = 8;
		const titleWidth = Math.min(30, Math.max(16, Math.floor(inner * 0.28)));
		const shown = rows.slice(this.offset, this.offset + count);
		// Launch-time model identity yields to progress at ordinary terminal widths.
		const modelWidth = width >= 160 && shown.some((v) => v.model) ? 24 : 0;
		const now = Date.now();
		const activeBody: string[] = [], finishedBody: string[] = [];
		const renderRow = (v: RunView) => {
			const selected = this.focused && !this.externalNav?.active() && v.id === this.selectedId;
			// Indent by depth even when the parent has already moved to the finished group.
			const level = Math.max(0, Math.min(4, (v.depth ?? 1) - 1));
			const branch = level ? this.theme.fg("dim", `${indent(level - 1)}└ `) : "";
			const prefix = `${selected ? this.theme.fg("accent", "›") : " "} ${branch}${icon(v, this.theme)} `;
			const time = formatDuration(v.durationMs);
			const title = this.theme.fg(selected ? "accent" : v.settled ? "muted" : "text", progressText(runTitle(v)));
			const detail = selected ? ["    " + (inner < 65 ? agentProgress(v, this.theme, Math.max(1, inner - 4), now) : agentDetail(v, this.theme, Math.max(1, inner - 4), now))] : [];
			const warning = agentWarning(v, this.theme, inner);
			if (inner < 65) {
				const state = agentState(v, this.theme, Math.floor(inner / 2));
				return [fitPad(`${prefix}${title}`, Math.max(1, inner - time.length - visibleWidth(state) - 2)) + ` ${state} ${time}`, ...warning, ...detail];
			}
			const model = modelWidth ? fitPad(this.theme.fg("muted", v.model), modelWidth) + " " : "";
			const activityWidth = Math.max(1, inner - visibleWidth(prefix) - titleWidth - roleWidth - visibleWidth(model) - time.length - 3);
			const activity = agentState(v, this.theme, activityWidth);
			const role = progressText(v.work?.role ?? v.role);
			return [prefix + fitPad(title, titleWidth) + " " + fitPad(this.theme.fg("muted", role), roleWidth) + " " + model + fitPad(activity, activityWidth) + " " + this.theme.fg("dim", time), ...warning, ...detail];
		};
		for (const run of shown) (run.settled ? finishedBody : activeBody).push(...renderRow(run).map(line => fit(line, inner)));
		const range = rows.length > count ? ` · ${this.offset + 1}–${this.offset + count}/${rows.length}` : "";
		// A queued prompt in the parent editor is otherwise unexplained: say when its turn is blocked here.
		const joined = rows.some((v) => v.joinedWaiters);
		const active = rows.filter((v) => !v.settled).length, done = rows.length - active;
		const counts = [active ? `${active} active` : "", done ? `${done} done` : ""].filter(Boolean).join(" · ");
		const title = this.theme.bold(this.theme.fg("accent", "Agents"));
		// The set's name is the value to notice: plain accent, beside the muted label, under the bold title.
		const set = this.modelSet ? this.theme.fg("muted", " · set: ") + this.theme.fg("accent", this.modelSet) : "";
		const header = title + set + this.theme.fg("muted", ` · ${counts}${range}`)
			+ (joined ? this.theme.fg("warning", " · parent blocked in wait") : "");
		const compactHeader = title + set + this.theme.fg("muted", ` · ${active}/${rows.length}`);
		return { header: compact ? compactHeader : header, activeBody, finishedBody, active };
	}

	private processSection(rows: readonly ProcessRunView[], width: number, compact: boolean) {
		if (!rows.length) return undefined;
		const active = rows.filter(v => v.status === "running").length;
		const header = this.theme.bold(this.theme.fg("accent", "Processes")) + this.theme.fg("muted", ` · ${active}/${rows.length}`);
		const index = this.focused ? rows.findIndex(v => v.id === this.selectedId) : -1;
		const offset = Math.max(0, index - LIST_ROWS + 1);
		const activeBody: string[] = [], finishedBody: string[] = [];
		if (!compact) for (const v of rows.slice(offset, offset + LIST_ROWS)) {
			(v.status === "running" ? activeBody : finishedBody).push(`${this.focused && !this.externalNav?.active() && v.id === this.selectedId ? this.theme.fg("accent", "›") : " "} ${processLine(v, this.theme, Math.max(1, width - 6))}`);
		}
		return { header, active, activeBody, finishedBody };
	}

	renderSections(width: number, compact = false): string[][] {
		const { agents, finishedAgents, processes, finishedProcesses } = currentExecutions(this.src, this.settledBefore);
		const running: string[][] = [], done: string[][] = [];
		const include = (section: ReturnType<AgentsPanel["section"]>, finishedLabel: string) => {
			if (!section) return;
			const { header, active, activeBody, finishedBody } = section;
			if (compact) { (active ? running : done).push([header]); return; }
			if (activeBody.length) running.push([header, ...activeBody]);
			if (finishedBody.length) done.push([activeBody.length ? this.theme.fg("muted", finishedLabel) : header, ...finishedBody]);
		};
		include(this.section([...agents, ...finishedAgents], width, compact), "Finished agents");
		include(this.processSection([...processes, ...finishedProcesses], width, compact), "Finished processes");
		return [...running, ...done];
	}

	render(width: number): string[] {
		const { agents, finishedAgents } = currentExecutions(this.src, this.settledBefore);
		const section = this.section([...agents, ...finishedAgents], width);
		if (!section) return [];
		const border = this.focused ? "borderAccent" : "borderMuted";
		const help = this.focused ? agentListHint() : joinHints(hint.left("agents"), "/agents history");
		return withLegend(frame(section.header, [...section.activeBody, ...section.finishedBody], border, this.theme, width), help, border, this.theme, width);
	}
	invalidate() {}
	dispose() {
		if (this.focused) this.release();
		if (this.timer) clearInterval(this.timer);
		this.unsubscribe();
		this.removeInputListener();
	}
}

/** A snapshot picker, not another persistent dashboard. Selecting a row only opens its transcript; typing filters it. */
export class AgentHistory implements Component {
	private list!: SelectList;
	private readonly filter: FilterInput;

	constructor(private runs: RunView[], private theme: Theme, private tui: TUI, private done: (id?: string) => void) {
		this.filter = new FilterInput({ prompt: "Filter: ", placeholder: "title, role or status", typeToSearch: true, enterSelects: true, onChange: query => this.show(query) });
		this.filter.focused = true;
		this.show("");
	}

	/** The list again with only the runs matching `query`. */
	private show(query: string) {
		const runs = filterBy(this.runs, query, v => `${runTitle(v)} ${v.role} ${v.status} ${v.nativeSessionId ?? ""}`);
		this.list = new SelectList(runs.map((v) => ({
			value: v.id,
			label: `${icon(v, this.theme)} ${runTitle(v)}`,
			description: `${v.role}${v.backend === "acp" && v.nativeSessionId ? ` ${v.nativeSessionId}` : ""} · ${v.status} · ${formatDuration(v.durationMs)}`,
		})), Math.max(1, Math.min(8, this.tui.terminal.rows - 6)), {
			selectedPrefix: (s) => this.theme.fg("accent", s),
			selectedText: (s) => this.theme.fg("accent", s),
			description: (s) => this.theme.fg("muted", s),
			scrollInfo: (s) => this.theme.fg("dim", s),
			noMatch: (s) => this.theme.fg("dim", s),
		});
		this.list.onSelect = (item) => this.done(item.value);
		this.list.onCancel = () => this.done();
	}

	handleInput(data: string) {
		// Esc closes the filter first, then the picker; Enter and the list keys always reach the list.
		if (!this.filter.handle(data)) this.list.handleInput(data);
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - 4);
		const body = [...(this.filter.active || this.filter.query ? [this.filter.render(inner)] : []), ...this.list.render(inner)];
		return withLegend(frame(this.theme.bold("Finished agents"), body, "borderAccent", this.theme, width), joinHints(hint.move("select"), hint.enter("open"), "type to filter", hint.cancel("back")), "borderAccent", this.theme, width);
	}
	invalidate() { this.list.invalidate(); }
}

export class ProcessView implements Component {
	private offset = 0;
	private error?: string;
	private unsubscribe: () => void;
	private timer: ReturnType<typeof setInterval>;
	constructor(private id: string, private src: LiveSource, private theme: Theme, private tui: TUI, private done: () => void) {
		this.unsubscribe = src.subscribe(() => tui.requestRender());
		this.timer = setInterval(() => tui.requestRender(), TICK_MS);
	}
	handleInput(data: string): void {
		const nav = navKeys(data);
		if (nav === "cancel" || nav === "left") { setImmediate(this.done); return; }
		if (matchesKey(data, STOP_KEY)) {
			void this.src.cancel(this.id).catch(e => { this.error = errorMessage(e); }).finally(() => this.tui.requestRender());
			return;
		}
		const step = stepFor(nav, Math.max(1, this.tui.terminal.rows - 6));
		if (step !== undefined) this.offset = Math.max(0, this.offset + step);
		this.tui.requestRender();
	}
	render(width: number): string[] {
		const run = this.src.processes?.().find(v => v.id === this.id);
		const lines = wrapTextWithAnsi(run ? processText(run) : `${this.id}: unavailable`, Math.max(1, width - 4));
		if (this.error) lines.push(this.error);
		const count = Math.max(1, this.tui.terminal.rows - 6);
		this.offset = Math.min(this.offset, Math.max(0, lines.length - count));
		const visible = withLegend(frame("Process", lines.slice(this.offset, this.offset + count), "borderAccent", this.theme, width), "↑↓ scroll · ctrl+x stop · Esc back", "borderAccent", this.theme, width);
		while (visible.length < this.tui.terminal.rows) visible.push("");
		return visible.map(line => fitPad(line, width));
	}
	invalidate(): void {}
	dispose(): void { clearInterval(this.timer); this.unsubscribe(); }
}

/** Full-viewport detail. The parent's editor instance, draft, and cursor are never replaced. */
export class ChildView implements Component, Focusable {
	private editor: CustomEditor;
	private transcript: ChildTranscript;
	private revision = -1;
	private top: number | undefined;
	private pageRows = 1;
	private viewport = { head: 0, start: 0, editor: 0, editorRows: 0 };
	private notice = "";
	private sending = false;
	private cache?: { revision: number; width: number; lines: string[] };
	private unsubscribe: () => void;
	private timer: ReturnType<typeof setInterval>;

	get focused() { return this.editor.focused; }
	set focused(value: boolean) { this.editor.focused = value; }

	constructor(private id: string, private src: LiveSource, private theme: Theme, private tui: TUI, private keybindings: KeybindingsManager, settings: SettingsManager, private done: () => void, draft: string, private saveDraft: (text: string) => void) {
		this.transcript = new ChildTranscript(tui, this.current()!.cwd, settings);
		this.editor = new CustomEditor(tui, {
			borderColor: theme.getThinkingBorderColor((this.current()!.thinking ?? "off") as Parameters<Theme["getThinkingBorderColor"]>[0]),
			selectList: getSelectListTheme(),
		}, keybindings, { paddingX: settings.getEditorPaddingX(), autocompleteMaxVisible: settings.getAutocompleteMaxVisible() });
		this.editor.setText(draft);
		this.editor.onSubmit = (text) => { void this.send(text); };
		this.unsubscribe = src.subscribe(() => tui.requestRender());
		this.timer = setInterval(() => { if (this.current()?.status === "running") tui.requestRender(); }, TICK_MS);
	}

	private current() { return this.src.all().find((v) => v.id === this.id); }

	private async send(text: string) {
		if (!text.trim() || this.sending) return;
		this.sending = true;
		this.editor.disableSubmit = true;
		const running = this.current()?.status === "running";
		this.notice = "Sending…";
		this.tui.requestRender();
		try {
			await this.src.steer(this.id, text);
			this.notice = running ? "Message queued for the child's next turn." : "Child resumed in the same session.";
			this.top = undefined;
		} catch (e) {
			this.editor.setText(text);
			this.notice = `Message not sent: ${errorMessage(e)}`;
		} finally {
			this.sending = false;
			this.editor.disableSubmit = false;
			this.tui.requestRender();
		}
	}

	handleInput(data: string) {
		// Close after this key's dispatch: fullscreen mode runs input listeners after the focused component,
		// and the Agents list, focused again once this view closes, would take the same Esc as its own.
		const nav = navKeys(data);
		if (this.keybindings.matches(data, "app.interrupt")) { setImmediate(this.done); return; }
		if (this.keybindings.matches(data, "app.tools.expand")) { this.transcript.toggleTools(); this.cache = undefined; }
		else if (this.keybindings.matches(data, "app.thinking.toggle")) { this.transcript.toggleThinking(); this.cache = undefined; }
		else if (nav === "pageUp") this.top = Math.max(0, (this.top ?? Math.max(0, (this.cache?.lines.length ?? 0) - this.pageRows)) - this.pageRows);
		else if (nav === "pageDown") {
			if (this.top !== undefined) {
				const next = this.top + this.pageRows;
				this.top = next >= (this.cache?.lines.length ?? 0) - this.pageRows ? undefined : next;
			}
		} else if (matchesKey(data, LATEST_KEY)) this.top = undefined;
		else if (matchesKey(data, STOP_KEY)) {
			if (this.current()?.status === "running") {
				this.notice = "Stopping this child…";
				void this.src.cancel(this.id).then(() => { this.notice = "Child stopped."; this.tui.requestRender(); }).catch((e) => { this.notice = String(e); this.tui.requestRender(); });
			}
		} else this.editor.handleInput(data);
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent) {
		if (event.type === "wheel") {
			const max = Math.max(0, (this.cache?.lines.length ?? 0) - this.pageRows);
			const next = Math.max(0, Math.min(max, (this.top ?? max) + (event.wheelDelta ?? 0)));
			this.top = next === max ? undefined : next;
			this.tui.requestRender();
			return { handled: true };
		}
		const { head, start, editor, editorRows } = this.viewport;
		if (event.y >= head && event.y < head + this.pageRows) {
			const result = this.transcript.handleMouse({ ...event, y: event.y - head + start, height: this.cache?.lines.length ?? 0 });
			if (result?.handled) { this.tui.requestRender(); return { handled: true }; }
		} else if (event.y >= editor && event.y < editor + editorRows) {
			return this.editor.handleMouse({ ...event, y: event.y - editor, height: editorRows });
		}
		return undefined;
	}

	private activityLines(v: RunView, width: number): string[] {
		// Native tool renderers can invalidate themselves (elapsed time, image conversion)
		// without a child event. Let their own caches own rendering, not the run revision.
		if (this.revision !== v.revision) {
			this.transcript.update(this.src.activity(this.id));
			this.revision = v.revision ?? 0;
		}
		const checklist = v.todos ? renderTodoOverviewLines(v.todos, this.theme, width) : ["Checklist unavailable for this run"];
		const lines = [...this.transcript.render(width), "", ...checklist];
		this.cache = { revision: v.revision ?? 0, width, lines };
		return lines;
	}

	render(width: number): string[] {
		const height = Math.max(1, this.tui.terminal.rows);
		const v = this.current();
		if (!v) return [fitPad(`Child unavailable · ${keyLabel("app.interrupt")} parent`, width), ...Array(Math.max(0, height - 1)).fill(padTo("", width))];
		const inner = Math.max(1, width - 4);
		const work = [v.work?.mode, v.work?.role ?? v.role].filter(Boolean).map((label) => progressText(label!)).join(" · ");
		const header = `${icon(v, this.theme)} ${this.theme.bold(progressText(runTitle(v)))}${this.theme.fg("muted", ` · ${work}`)}`;
		const meta = v.backend === "acp"
			? [v.status, formatDuration(v.durationMs), `acp ${v.agent ?? ""}`, `${v.origin === "opened" ? "opened session" : "session"} ${v.nativeSessionId ?? "pending"}${v.executionEnvironment ? ` (${v.executionEnvironment})` : ""}`, v.model].filter(Boolean).join(" · ")
			: `${v.status} · ${formatDuration(v.durationMs)} · ${v.model}${v.thinking ? `:${v.thinking}` : ""}${v.work?.role && v.work.role !== v.role ? ` · permission role: ${progressText(v.role)}` : ""}`;
		const head = frame(header, [fit(meta, inner)], "borderMuted", this.theme, width);
		const editor = this.editor.render(width);
		const footer = [
			...(this.notice ? [this.theme.fg("dim", this.notice)] : []),
			...editor,
			this.theme.fg("dim", `${joinHints(`${keyLabel("app.interrupt")} parent`, `${keyLabel("tui.input.submit")} ${v.stopped ? "restart" : v.settled ? "resume" : "steer"}`, keyHint("app.tools.expand", "tools"), `${chordLabel(STOP_KEY)} stop`)}`),
			this.theme.fg("dim", joinHints(hint.scroll(), `${chordLabel(LATEST_KEY)} latest`, this.top === undefined ? "following" : "scroll paused")),
		];
		this.pageRows = Math.max(1, height - head.length - footer.length);
		const lines = this.activityLines(v, width);
		const start = this.top === undefined ? Math.max(0, lines.length - this.pageRows) : Math.min(this.top, Math.max(0, lines.length - this.pageRows));
		this.viewport = { head: head.length, start, editor: head.length + this.pageRows + (this.notice ? 1 : 0), editorRows: editor.length };
		const visible = lines.slice(start, start + this.pageRows);
		while (visible.length < this.pageRows) visible.push("");
		// Every cell is covered: neither the parent transcript nor its agents frame shows through.
		return [...head, ...visible, ...footer].slice(-height).map((l) => fitPad(l, width));
	}

	invalidate() { this.cache = undefined; this.transcript.invalidate(); this.editor.invalidate(); }
	dispose() {
		this.transcript.dispose();
		this.saveDraft(this.editor.getExpandedText());
		clearInterval(this.timer);
		this.unsubscribe();
	}
}
