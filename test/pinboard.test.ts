import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { ActivityCoordinator } from "../src/ui/activity.ts";
import { PINBOARD_CUSTOM_TYPE, addPin, closePin, emptyPinboard, loadPinboard, parsePinboard, removePin, updatePin } from "../src/pinboard.ts";
import { installPinboard } from "../src/pinboard-ext.ts";
import { fakePi } from "./capture.ts";

const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text, strikethrough: (text: string) => text } as unknown as Theme;
const live = { all: () => [], processes: () => [], activity: () => ({ messages: [], activeTools: new Map() }), subscribe: () => () => {}, steer: async () => {}, cancel: async () => {} };

function widgetHarness() {
	let factory: ((tui: any, theme: Theme) => any) | undefined;
	const tui = { terminal: { columns: 100, rows: 30 }, requestRender: () => {}, getClearOnShrink: () => false, setClearOnShrink: () => {},
		addInputListener: () => () => {}, hasOverlay: () => false, setFocus: () => {}, getFocusedComponent: () => null } as any;
	const ui = { setWidget: (key: string, value: unknown) => { if (key === "pi-delegate.activity" && typeof value === "function") factory = value as typeof factory; },
		notify: () => {}, copy: async () => {} };
	const context = { mode: "tui", hasUI: true, ui, sessionManager: { getBranch: () => [] } } as any;
	const activity = new ActivityCoordinator();
	activity.install(context, live as any, async () => {});
	const widget = factory!(tui, theme);
	return { activity, context, widget, dispose: () => activity.dispose() };
}

test("pinboard state validates snapshots, keeps branch-local history, and supports close/update/remove", () => {
	let state = addPin(emptyPinboard(), { kind: "resource", title: "Review report", target: "/tmp/report.html", detail: "Check the mobile layout" }, 10, "pin-report");
	state = updatePin(state, "pin-report", { detail: "", target: "https://example.test/report" }, 20);
	assert.deepEqual(state.pins[0], { id: "pin-report", kind: "resource", title: "Review report", target: "https://example.test/report", status: "open", createdAt: 10, updatedAt: 20 });
	const entry = { type: "custom", customType: PINBOARD_CUSTOM_TYPE, data: state };
	assert.deepEqual(loadPinboard({ getBranch: () => [entry] }), state);
	assert.deepEqual(loadPinboard({ getBranch: () => [entry, { ...entry, data: { pins: "corrupt" } }] }), state, "invalid latest snapshots do not hide a valid branch record");
	assert.equal(parsePinboard({ pins: [{ ...state.pins[0], status: "answered", answer: "legacy inline answer" }] }), undefined, "answers are not stored on pins");
	state = closePin(state, "pin-report", 30);
	assert.equal(state.pins[0]?.status, "closed");
	assert.deepEqual(removePin(state, "pin-report"), emptyPinboard());
});

test("Activity is read-only; the agent closes a question after addressing the normal-chat answer", async () => {
	const { pi, tools, entries, sent, fire } = fakePi();
	const harness = widgetHarness();
	const activity = harness.activity;
	const context = { ...harness.context, sessionManager: { getBranch: () => entries } };
	installPinboard(pi as any, activity);
	fire("session_start", { type: "session_start" }, context);
	assert.deepEqual([...tools.keys()], ["pinboard"]);

	const tool = tools.get("pinboard");
	const added = await tool.execute("add-question", { op: "add", kind: "question", title: "Which artifact should ship?", detail: "Choose the reviewed HTML variant." }, undefined, undefined, context);
	assert.equal(entries.at(-1)?.customType, PINBOARD_CUSTOM_TYPE);
	assert.equal(added.details.state.pins[0]?.status, "open");
	activity.setCompact(true);
	assert.match(harness.widget.render(100).join("\n"), /Which artifact should ship\?/);
	activity.setCompact(false);

	activity.activityInput("2");
	assert.match(activity.renderOverview(theme, 100).join("\n"), /Choose the reviewed HTML variant/);
	activity.activityInput("\r");
	assert.match(activity.renderOverview(theme, 100).join("\n"), /Answer questions in chat/);
	assert.doesNotMatch(activity.renderOverview(theme, 100).join("\n"), /Answer: ▏/);
	activity.activityInput("d");
	assert.equal(loadPinboard({ getBranch: () => entries }).pins[0]?.status, "open", "the UI cannot dismiss a pin");
	assert.equal(sent.length, 0, "Activity does not inject answers or dismissal messages");

	const id = added.details.state.pins[0]!.id;
	await tool.execute("close-question", { op: "close", id }, undefined, undefined, context);
	assert.equal(loadPinboard({ getBranch: () => entries }).pins[0]?.status, "closed", "the agent closes the addressed question through its tool");
	assert.equal(sent.length, 0, "model-driven close does not create a new user message");
	assert.match(activity.renderOverview(theme, 100).join("\n"), /✓ Which artifact should ship\? +done/);

	const sibling = [{ type: "custom", customType: PINBOARD_CUSTOM_TYPE, data: { pins: [{ id: "pin-sibling", kind: "resource", title: "Sibling artifact", target: "/tmp/sibling.html", status: "open", createdAt: 1, updatedAt: 1 }] } }];
	const siblingContext = { ...context, sessionManager: { getBranch: () => sibling } };
	fire("session_tree", { type: "session_tree" }, siblingContext);
	assert.match(activity.renderOverview(theme, 100).join("\n"), /Sibling artifact/);
	assert.doesNotMatch(activity.renderOverview(theme, 100).join("\n"), /Which artifact should ship\?/);
	activity.activityInput("d");
	assert.equal(loadPinboard({ getBranch: () => sibling }).pins[0]?.status, "open", "D cannot close a pin on another branch either");
	await tool.execute("close-resource", { op: "close", id: "pin-sibling" }, undefined, undefined, siblingContext);
	assert.equal((entries.at(-1)?.data as { pins: { status: string }[] }).pins[0]?.status, "closed");
	assert.equal(sent.length, 0);
	harness.dispose();
});

test("Pins tab copies the selected resource target with Enter or C", async () => {
	const activity = new ActivityCoordinator();
	activity.setPins([{ id: "resource-1", kind: "resource", title: "Review artifact", target: "/tmp/review.html", status: "open", createdAt: 1, updatedAt: 1 }]);
	const copied: string[] = [];
	activity.setPinActions({ copy: async target => { copied.push(target); } });
	activity.activityInput("2");
	activity.activityInput("c");
	await new Promise(resolve => setImmediate(resolve));
	activity.activityInput("\r");
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(copied, ["/tmp/review.html", "/tmp/review.html"]);
});

test("pinboard tool edits and closes an item without dropping its history", async () => {
	const { pi, tools, entries, fire } = fakePi();
	const context = { sessionManager: { getBranch: () => entries }, ui: { notify: () => {} } } as any;
	installPinboard(pi as any);
	fire("session_start", { type: "session_start" }, context);
	const tool = tools.get("pinboard");
	await tool.execute("add-resource", { op: "add", kind: "resource", title: "Review", target: "/tmp/review.html" }, undefined, undefined, context);
	const id = loadPinboard(context.sessionManager).pins[0]!.id;
	await tool.execute("update-resource", { op: "update", id, target: "", detail: "Check the keyboard flow" }, undefined, undefined, context);
	assert.equal(loadPinboard(context.sessionManager).pins[0]?.target, undefined);
	await tool.execute("close-resource", { op: "close", id }, undefined, undefined, context);
	assert.equal(loadPinboard(context.sessionManager).pins[0]?.status, "closed");
	const view = await tool.execute("view", { op: "view" }, undefined, undefined, context);
	assert.match(view.content[0]!.text, /closed resource: Review/);
	await assert.rejects(tool.execute("bad", { op: "add", title: "Missing kind" }, undefined, undefined, context), /kind: question or resource/);
});

// The pins from a real session whose widget dumped every detail in full and repeated the first title in the header.
const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;
const DEPLOY = { id: "pin-deploy", kind: "question", title: "When do we deploy tonight's work to the live factory?", status: "open", createdAt: minutesAgo(47), updatedAt: 1,
	detail: "Everything from tonight is on main but not live. Deploy = check no run is active, quit Badger.app, back up both databases, update the 5 live checkouts, start the new Badger, then you do the GitHub App clicks (Settings → GitHub App → Create GitHub App → Create → All repositories → Install, ~1 min), then Loon starts.\nOptions: after the 3 running workers land (~1 h), or wait for more changes." } as const;
const FLOWS = { id: "pin-flows", kind: "resource", title: "Held flows changes — push after the next Loon deploy", status: "open", createdAt: minutesAgo(12), updatedAt: 2,
	detail: "flows main is live, so these wait until the new Loon runs: (1) workers/walkthrough.md — tells the walkthrough model it works in the PR's machine.",
	target: "/Users/someone/src/reports/factory-ui-proof-2026-12-15/held-flows-workers-walkthrough.diff" } as const;
const OLD = { id: "pin-old", kind: "question", title: "Keep the legacy sweep on the backlog?", status: "closed", createdAt: minutesAgo(300), updatedAt: 3 } as const;
const RULE = (width: number) => "─".repeat(width);
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
/**
 * Marks each colour role with escape codes, which take no width, so rows lay out as in the terminal;
 * `roles` then spells them as <warning>…</>, <b>…</b> and […] for the selection background.
 */
const ROLES = ["accent", "muted", "dim", "warning", "text", "borderMuted"];
const tagged = {
	fg: (color: string, text: string) => `\x1b[38;5;${ROLES.indexOf(color) + 1}m${text}\x1b[39m`,
	bg: (_color: string, text: string) => `\x1b[48;5;1m${text}\x1b[49m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as unknown as Theme;
const roles = (text: string) => text.replace(/\x1b\[38;5;(\d+)m/g, (_, id) => `<${ROLES[Number(id) - 1]}>`).replace(/\x1b\[39m/g, "</>")
	.replace(/\x1b\[1m/g, "<b>").replace(/\x1b\[22m/g, "</b>").replace(/\x1b\[48;5;1m/g, "[").replace(/\x1b\[49m/g, "]").replace(/\x1b\[[0-9;]*m/g, "");
const pinsWidget = (pins: readonly unknown[], width: number) => {
	const harness = widgetHarness();
	harness.activity.setPins(pins as any);
	const lines: string[] = harness.widget.render(width);
	harness.dispose();
	return lines;
};
const inner = (lines: string[]) => lines.slice(1, -1).map(line => stripAnsi(line).slice(2, -2).trimEnd());

test("the Pins widget shows each open pin in exactly one row: glyph, title, file name, age", () => {
	const lines = pinsWidget([DEPLOY, FLOWS, OLD], 100);
	assert.ok(lines.every(line => visibleWidth(line) === 100), "every row fills the frame exactly");
	assert.deepEqual(inner(lines), [
		"Pins · 1 to answer · 1 to review",
		"  ? When do we deploy tonight's work to the live factory?                                    47m",
		"  ↗ Held flows changes — push after the next Loon deploy  …d-flows-workers-walkthrough.diff  12m",
	], lines.join("\n"));
	assert.doesNotMatch(lines.join("\n"), /Everything from tonight|flows main is live|\/Users\/someone|legacy sweep/, "no detail, no full path, no closed pin in the widget");
});

test("a narrow widget drops the file name before it cuts the title, and keeps the age", () => {
	const rows = inner(pinsWidget([FLOWS], 50));
	assert.equal(rows[1], "  ↗ Held flows changes — push after the…   12m");
});

test("the Pins widget caps its rows and points to Activity for the rest", () => {
	const many = Array.from({ length: 5 }, (_, i) => ({ id: `q${i}`, kind: "question", title: `Question ${i}`, status: "open", createdAt: minutesAgo(i), updatedAt: i }));
	const rows = inner(pinsWidget(many, 80));
	assert.equal(rows[0], "Pins · 5 to answer");
	assert.deepEqual(rows.slice(1).map(row => row.replace(/\s+\S+$/, "")), ["  ? Question 0", "  ? Question 1", "  ? Question 2", "  … 2 more ·"]);
	assert.match(rows.at(-1)!, /… 2 more · Ctrl\+Shift\+J$/);
});

test("colour carries meaning: questions in warning, resources in accent, titles bold, metadata dim", () => {
	const activity = new ActivityCoordinator();
	activity.setPins([DEPLOY, FLOWS, OLD] as any);
	activity.activityInput("2");
	const text = roles(activity.renderOverview(tagged, 120).join("\n"));
	assert.match(text, /<b><accent>Pins<\/><\/b><muted> · <\/><warning>1 to answer<\/><muted> · <\/><muted>1 to review<\/><muted> · <\/><dim>1 closed<\/>/);
	assert.match(text, /<warning>\?<\/> <b>When do we deploy tonight's work to the live factory\?<\/b> +<dim>47m<\/>/);
	assert.match(text, /<accent>↗<\/> <b>Held flows changes — push after the next Loon deploy<\/b><dim> {2}held-flows-workers-walkthrough\.diff<\/> +<dim>12m<\/>/);
	assert.match(text, /<dim>✓<\/> <dim>Keep the legacy sweep on the backlog\?<\/> +<dim>done<\/>/);
	assert.match(text, /\[<accent>›<\/> <warning>\?<\/>/, "the selected row sits on the selection background");
});

test("compact Pins is one line that names the first pin waiting on the person", () => {
	const harness = widgetHarness();
	harness.activity.setPins([FLOWS, DEPLOY] as any);
	harness.activity.setCompact(true);
	const lines: string[] = harness.widget.render(120);
	harness.dispose();
	assert.equal(lines.length, 3, lines.join("\n"));
	assert.match(stripAnsi(lines[1]!), /Pins · 1 to answer · 1 to review · \? When do we deploy/);
});

test("the Pins tab: one row per pin, then only the selected pin's body under a rule", () => {
	const activity = new ActivityCoordinator();
	activity.setPins([FLOWS, OLD, DEPLOY] as any);
	activity.activityInput("2");
	const tab = () => activity.renderOverview(theme, 90).slice(2);
	let lines = tab();
	assert.ok(lines.every(line => visibleWidth(line) <= 86));
	assert.deepEqual(lines.slice(0, 6).map(line => line.trimEnd()), [
		"Pins · 1 to answer · 1 to review · 1 closed",
		"",
		"› ? When do we deploy tonight's work to the live factory?                          47m",
		"  ↗ Held flows changes — push after the next Loon deploy  …rkers-walkthrough.diff  12m",
		"  ✓ Keep the legacy sweep on the backlog?                                         done",
		RULE(86),
	], "questions, then resources, then closed; a rule before the body");
	assert.equal(lines[6], "Everything from tonight is on main but not live. Deploy = check no run is active, quit", "the body starts right under the rule; the title is not repeated");
	assert.ok(lines.includes("Options: after the 3 running workers land (~1 h), or wait for more changes."), "paragraphs are kept");
	assert.doesNotMatch(lines.join("\n"), /flows main is live/, "an unselected pin's body is not shown");
	assert.match(activity.activityHints(), /answer in chat/);
	assert.doesNotMatch(activity.activityHints(), /copy/, "a pin without a target offers no copy");

	activity.activityInput("\x1b[B");
	lines = tab();
	assert.match(lines[3]!, /^› ↗ Held flows/);
	const body = lines.slice(lines.indexOf(RULE(86)) + 1);
	assert.equal(body[0], "flows main is live, so these wait until the new Loon runs: (1) workers/walkthrough.md");
	assert.deepEqual(body.slice(body.lastIndexOf("") + 1), ["↗ /Users/someone/src/reports/factory-ui-proof-2026-12-15/held-flows-workers-walkthroug", "  h.diff"],
		"the full target closes the body, glyph hung in front of it");
	assert.match(activity.activityHints(), /Enter\/C copy path/);
});

test("a title too long for its row is shown in full above the body", () => {
	const activity = new ActivityCoordinator();
	const long = { ...DEPLOY, title: `Which ${"very ".repeat(30)}long question?` };
	activity.setPins([long] as any);
	activity.activityInput("2");
	const raw = activity.renderOverview(theme, 80);
	const lines = raw.slice(raw.indexOf("") + 1);
	assert.match(lines[2]!, /^› \? Which very .*…\s+47m$/);
	assert.match(lines.slice(lines.indexOf(RULE(76)) + 1).join(" "), /^Which (very ){30}long question\? Everything from tonight/);
});
