import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { ActivityCoordinator } from "../src/ui/activity.ts";
import { PINBOARD_CUSTOM_TYPE, addPin, closePin, emptyPinboard, loadPinboard, parsePinboard, removePin, updatePin } from "../src/pinboard.ts";
import { installPinboard } from "../src/pinboard-ext.ts";
import { fakePi } from "./capture.ts";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text, strikethrough: (text: string) => text } as unknown as Theme;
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
	assert.match(activity.renderOverview(theme, 100).join("\n"), /Which artifact should ship\? · closed/);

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
