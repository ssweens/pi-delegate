import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ActivityCoordinator, renderActivityLines, renderRecapSectionLines } from "../src/ui/activity.ts";
import { addTask, emptyState, startTask } from "../src/todo.ts";

const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;

const sections = [
	["Agents · 1 active", "  ● Trace the route"],
	["Todos · 0/2", "  └─ ☐ Keep the task visible"],
	["Path · updating", "  └─ Improve the activity outline"],
];

test("overview includes all current agents, complete todos, empty headings, and uncapped recap", () => {
	const styler = { fg: (_c: string, s: string) => s, bold: (s: string) => s, strikethrough: (s: string) => s } as any;
	const owner = new ActivityCoordinator();
	const empty = owner.renderOverview(styler, 50).join("\n");
	for (const heading of ["Agents", "Todos", "Path", "Recap"]) assert.match(empty, new RegExp(heading));
	const runs = Array.from({ length: 7 }, (_, i) => ({ id: String(i), task: `Agent ${i}`, status: "complete", settled: true, endedAt: Date.now(), depth: i + 1 }));
	owner.install({ mode: "print" } as any, { all: () => runs } as any, async () => {});
	owner.setTodos({ phases: [{ name: "Closed", tasks: [{ content: "DONE-END", status: "completed" }] }, { name: "Empty", tasks: [] },
		{ name: "Abandoned", tasks: [{ content: "ABANDONED-END", status: "abandoned" }] },
		{ name: "Blocked", tasks: [{ content: `Full content ${"detail ".repeat(20)}TASK-END`, status: "blocked", blocker: `${"waiting ".repeat(30)}BLOCKER-END` }] }] });
	owner.setRecap(`${"recap ".repeat(80)}RECAP-END`);
	owner.setRecap(undefined);
	const lines = owner.renderOverview(styler, 50), screen = lines.join("\n");
	for (let i = 0; i < 7; i++) assert.match(screen, new RegExp(`Agent ${i}`));
	for (const word of ["completed", "abandoned", "blocked", "Empty", "No tasks", "TASK-END", "BLOCKER-END", "RECAP-END"]) assert.match(screen, new RegExp(word));
	assert.ok(lines.every(line => visibleWidth(line) <= 46));
	owner.setTodos({ phases: [{ name: "All done", tasks: [{ content: "Still visible", status: "completed" }] }] });
	assert.match(owner.renderOverview(styler, 50).join("\n"), /Still visible/);
	owner.dispose();
});

test("overview uses the widget's prompt cutoff without its four-row cap", (t) => {
	const now = t.mock.method(Date, "now", () => 100);
	const owner = new ActivityCoordinator();
	const styler = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as any;
	const runs = [
		{ id: "old", task: "OLD-SETTLED", status: "complete", settled: true, endedAt: 150 },
		{ id: "boundary", task: "BOUNDARY-SETTLED", status: "complete", settled: true, endedAt: 200 },
		...Array.from({ length: 7 }, (_, i) => ({ id: String(i), task: `CURRENT-${i}`, status: "running", settled: false, output: "" })),
	];
	owner.install({ mode: "print" } as any, { all: () => runs } as any, async () => {});
	assert.match(owner.renderOverview(styler, 80).join("\n"), /OLD-SETTLED/);
	now.mock.mockImplementation(() => 200);
	owner.markPrompt();
	const screen = owner.renderOverview(styler, 80).join("\n");
	assert.doesNotMatch(screen, /OLD-SETTLED/);
	assert.match(screen, /BOUNDARY-SETTLED/);
	for (let i = 0; i < 7; i++) assert.match(screen, new RegExp(`CURRENT-${i}`));
	runs.splice(0, runs.length, { id: "old", task: "OLD-SETTLED", status: "complete", settled: true, endedAt: 150 });
	assert.match(owner.renderOverview(styler, 80).join("\n"), /No current agents\./);
	owner.dispose();
});

test("activity coordinator gives agents, todos, and Path one outline", () => {
	const lines = renderActivityLines(sections, theme, 72);
	assert.equal(lines.filter(line => line.includes("╭")).length, 1);
	assert.equal(lines.filter(line => line.includes("╰")).length, 1);
	assert.match(lines[0]!, /Activity/);
	assert.match(lines.join("\n"), /Agents · 1 active/);
	assert.match(lines.join("\n"), /Todos · 0\/2/);
	assert.match(lines.join("\n"), /Path · updating/);
	assert.ok(lines.every(line => visibleWidth(line) <= 72));
});

test("activity outline stays visible when the widget is not focused", () => {
	const colored = { fg: (color: string, text: string) => `<${color}>${text}` } as unknown as Theme;
	const lines = renderActivityLines(sections, colored, 72);
	assert.match(lines[0]!, /^<borderAccent>╭─/);
	assert.match(lines.at(-1)!, /^<borderAccent>╰─/);
});

test("activity legend stays inside the frame at narrow widths", () => {
	for (let width = 8; width <= 72; width++) {
		const lines = renderActivityLines(sections, theme, width);
		assert.ok(lines.every(line => visibleWidth(line) <= width), `line exceeds width ${width}`);
		assert.match(lines.at(-1)!, /╯$/, `missing right corner at width ${width}`);
	}
});

test("compact mode keeps every Activity section represented in one shared box", () => {
	let factory: any;
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text, strikethrough: (text: string) => text } as any;
	const tui = { terminal: { columns: 100, rows: 30 }, requestRender: () => {}, getClearOnShrink: () => false, setClearOnShrink: () => {},
		addInputListener: () => () => {}, hasOverlay: () => false } as any;
	const context = { mode: "tui", ui: { setWidget: (key: string, value: unknown) => { if (key === "pi-delegate.activity" && typeof value === "function") factory = value; } } } as any;
	const run = { id: "agent-1", segment: 1, stopped: false, settled: false, role: "scout", model: "fixture", cwd: "/tmp", thinking: "", context: "fresh",
		status: "running", task: "Review the routing", output: "", turns: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0,
		durationMs: 1000, segmentDurationMs: 1000, changedFiles: [], droppedTools: [], toolCalls: [], revision: 0, depth: 1 };
	const live = { all: () => [run], processes: () => [{ id: "process-1", backend: "process", command: "sleep 30", task: "Background build", status: "running", startedAt: Date.now() }], activity: () => ({ messages: [], activeTools: new Map() }), subscribe: () => () => {}, steer: async () => {}, cancel: async () => {} } as any;
	const coordinator = new ActivityCoordinator();
	coordinator.install(context, live, async () => {});
	const state = startTask(addTask(addTask(emptyState(), "Tasks", "Keep the current task"), "Tasks", "Hide this detail"), "Keep the current task");
	coordinator.setTodos(state);
	coordinator.setCompact(true);
	coordinator.setMom(() => ({ status: "up to date", summary: "Saved work", compact: true }));
	coordinator.setRecap("※ recap: Continue the routing review.");
	const widget = factory(tui, theme);
	const lines = widget.render(100);
	const screen = lines.join("\n");
	assert.match(screen, /Agents · 1\/1 │ Processes · 1\/1 │ Todos · 0\/2 │ Path · up to date/);
	assert.doesNotMatch(screen, /Hide this detail/);
	assert.equal(lines.filter((line: string) => line.startsWith("│")).length, 1, "compact body is one line");
	assert.equal(screen.split("╭").length - 1, 1, "all compact sections share one outer frame");
	const click = { type: "click", button: "left", x: 3, y: 1, screenX: 3, screenY: 1, width: 100, height: lines.length, shift: false, alt: false, ctrl: false } as const;
	assert.deepEqual(widget.handleMouse(click), { handled: true });
	assert.equal(coordinator.isCompact(), false, "a click expands the box");
	const expanded = widget.render(100);
	assert.ok(expanded.length > lines.length);
	assert.match(expanded.join("\n"), /Background build.*running/);
	const processRow = expanded.find((line: string) => line.includes("Background build"));
	assert.doesNotMatch(processRow, /Thinking|fixture|scout|tokens|\$/);
	assert.equal(widget.handleMouse({ ...click, type: "move" }), undefined);
	widget.handleMouse(click);
	assert.equal(coordinator.isCompact(), true, "a second click compacts it again");
	coordinator.dispose();
});

test("the Agents header names the active model set, styled apart, only while one is on", () => {
	let factory: any;
	const theme = { fg: (color: string, text: string) => `<${color}>${text}</>`, bold: (text: string) => `<b>${text}</b>`, strikethrough: (text: string) => text } as any;
	const tui = { terminal: { columns: 100, rows: 30 }, requestRender: () => {}, getClearOnShrink: () => false, setClearOnShrink: () => {},
		addInputListener: () => () => {}, hasOverlay: () => false } as any;
	const context = { mode: "tui", ui: { setWidget: (key: string, value: unknown) => { if (key === "pi-delegate.activity" && typeof value === "function") factory = value; } } } as any;
	const run = { id: "a", status: "running", settled: false, task: "Review", role: "scout", model: "m", durationMs: 1, toolCalls: [], depth: 1 };
	const live = { all: () => [run, { ...run, id: "b" }], processes: () => [], activity: () => ({ messages: [], activeTools: new Map() }), subscribe: () => () => {}, steer: async () => {}, cancel: async () => {} } as any;
	const coordinator = new ActivityCoordinator();
	coordinator.install(context, live, async () => {});
	coordinator.setModelSet("claude");
	const widget = factory(tui, theme);
	const header = () => widget.render(100).find((line: string) => line.includes("Agents"))!;
	assert.match(header(), /<b><accent>Agents<\/><\/b><muted> · set: <\/><accent>claude<\/><muted> · 2 active<\/>/);
	coordinator.setCompact(true);
	assert.match(header(), /<b><accent>Agents<\/><\/b><muted> · set: <\/><accent>claude<\/><muted> · 2\/2<\/>/);
	coordinator.setCompact(false);
	coordinator.setModelSet("");
	assert.doesNotMatch(header(), /set:/);
	assert.match(header(), /Agents<\/><\/b><muted> · 2 active/);
	coordinator.dispose();
});

test("Scheduled and Pins rows fit inside the widget frame instead of wrapping", () => {
	let factory: any;
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text, strikethrough: (text: string) => text } as any;
	const tui = { terminal: { columns: 110, rows: 30 }, requestRender: () => {}, getClearOnShrink: () => false, setClearOnShrink: () => {},
		addInputListener: () => () => {}, hasOverlay: () => false } as any;
	const context = { mode: "tui", ui: { setWidget: (key: string, value: unknown) => { if (key === "pi-delegate.activity" && typeof value === "function") factory = value; } } } as any;
	const live = { all: () => [], processes: () => [], activity: () => ({ messages: [], activeTools: new Map() }), subscribe: () => () => {}, steer: async () => {}, cancel: async () => {} } as any;
	const coordinator = new ActivityCoordinator();
	coordinator.install(context, live, async () => {});
	const job = { id: "job_b827d4baf5f4", prompt: "First live run EXA-1 on example-app: when it ends", timing: { kind: "watch", target: "process-95e2a1c5-19e7-47bc-9fbc-3998bb1c1306", run: "process-95e2a1c5-19e7-47bc-9fbc-3998bb1c1306", until: "match", pattern: ".*run ended.*", deadline: Date.now() + 60_000, intervalSeconds: 10 }, nextAt: null, enabled: true, phase: { kind: "idle" } };
	coordinator.setSpur({ version: 1, paused: false, jobs: [job as any] });
	const widget = factory(tui, theme);
	for (const width of [60, 110]) {
		const lines: string[] = widget.render(width);
		assert.ok(lines.every(line => visibleWidth(line) <= width), `line exceeds width ${width}`);
		assert.equal(lines.length, 4, `frame, heading, one job row, legend at width ${width}: ${lines.join("\n")}`);
		assert.ok(lines[2]!.endsWith("│"), "the job row is cut to fit, not wrapped");
		assert.doesNotMatch(lines[2]!, /job_b827d4baf5f4|95e2a1c5-19e7|run ended|no next run|\[idle\]/);
	}
	const wide = widget.render(110).join("\n");
	assert.match(wide, /Scheduled · 1/);
	assert.match(wide, /First live run EXA-1 on example-app: when it ends  waiting for a match · times out in 1m/);
	{
	}
	coordinator.setSpur({ version: 1, paused: false, jobs: [] });
	coordinator.setPins([{ id: "pin-1", kind: "question", title: `Which ${"long ".repeat(30)}artifact?`, status: "open", createdAt: Date.now(), updatedAt: 1 }]);
	const pinned: string[] = widget.render(60);
	assert.ok(pinned.every(line => visibleWidth(line) <= 60));
	assert.equal(pinned.length, 4, `frame, heading, one cut pin row, legend: ${pinned.join("\n")}`);
	assert.match(pinned[2]!, /^│ {3}\? Which long long .*long… +now │$/, "a long title is cut to one row, not wrapped");
	coordinator.dispose();
});

test("Path's spinner repaints on its own clock while it works, and the clock stops when Path is idle", async () => {
	const { glance } = await import("../src/trail/projection.ts");
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, bg: (_c: string, t: string) => t } as any;
	let factory: any, renders = 0;
	const tui = { terminal: { columns: 100, rows: 30 }, requestRender: () => { renders++; }, getClearOnShrink: () => false, setClearOnShrink: () => {},
		addInputListener: () => () => {}, hasOverlay: () => false } as any;
	const context = { mode: "tui", ui: { setWidget: (key: string, value: unknown) => { if (key === "pi-delegate.activity" || typeof value === "function") factory ??= value; } } } as any;
	const live = { all: () => [], activity: () => ({}), subscribe: () => () => {}, steer: async () => {}, cancel: async () => {} } as any;
	const coordinator = new ActivityCoordinator();
	coordinator.install(context, live, async () => {});
	const widget = factory(tui, theme);
	const trail = { glance: glance({ waypoints: [], struck: [] }), count: 0 };
	let status = "updating ▰▱▱▱▱ · thinking 2s";
	coordinator.setMom(() => ({ status, summary: "", trail }));
	try {
		assert.match(widget.render(100).join("\n"), /Path [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] thinking/, "the spinner sits beside the Path title");
		const before = renders;
		await new Promise(resolve => setTimeout(resolve, 700));
		assert.ok(renders - before >= 2, `the spinner asked for repaints on its own (${renders - before})`);
		status = "up to date";
		widget.render(100);
		const stopped = renders;
		await new Promise(resolve => setTimeout(resolve, 500));
		assert.equal(renders, stopped, "no repaint clock once Path is idle");
	} finally { coordinator.dispose(); }
});

test("full-size Activity has a tab per section and Schedules controls jobs through spur", () => {
	const styler = { fg: (_c: string, s: string) => s, bold: (s: string) => s, bg: (_c: string, s: string) => s, strikethrough: (s: string) => s } as any;
	const owner = new ActivityCoordinator();
	const job = { id: "sugg-watch", prompt: "Check the two Harness suggestion runs\nand report changes.", timing: { kind: "interval" as const, milliseconds: 360_000 },
		nextAt: Date.now() + 300_000, enabled: true, phase: { kind: "idle" as const } };
	owner.setSpur({ version: 1, paused: false, jobs: [job] });
	const requests: unknown[] = [];
	owner.setSpurControl(request => { requests.push(request); return ""; });
	const all = owner.renderOverview(styler, 80).join("\n");
	for (const tab of ["1 All", "2 Pins", "3 Agents", "4 Processes", "5 Todos", "6 Path", "7 Schedules", "8 Recap"]) assert.match(all, new RegExp(tab));
	assert.match(all, /  Check the two Harness suggestion runs  Every 6 minutes · in 5m/);
	assert.doesNotMatch(all, /sugg-watch|idle/, "rows show purpose and status, not ids or phases");
	assert.doesNotMatch(all, /Prompt:/);
	assert.equal(owner.activityInput("7"), true);
	const schedules = owner.renderOverview(styler, 80).join("\n");
	assert.match(schedules, /› Check the two Harness suggestion runs/);
	assert.match(schedules, /Job: sugg-watch/, "the id stays in the detail panel");
	assert.match(schedules, /Schedule: Every 6 minutes/);
	assert.match(schedules, /Last run: never/);
	assert.match(schedules, /Runs: 0 of 25 · 0 of 100 in all/);
	assert.match(schedules, /and report changes\./);
	assert.doesNotMatch(schedules, /Agents\n/);
	assert.equal(owner.activityInput("p"), true);
	assert.equal(owner.activityInput("n"), true);
	assert.equal(owner.activityInput("d"), true);
	assert.match(owner.renderOverview(styler, 80).join("\n"), /Remove sugg-watch\?/);
	assert.equal(owner.activityInput("x"), true);
	assert.equal(owner.activityInput("d"), true);
	assert.equal(owner.activityInput("y"), true);
	assert.equal(owner.activityInput("g"), true);
	assert.deepEqual(requests, [{ action: "pause", id: "sugg-watch" }, { action: "run", id: "sugg-watch" }, { action: "remove", id: "sugg-watch" }, { action: "pause" }]);
	assert.equal(owner.activityInput("q"), false);
	assert.equal(owner.activityInput("1"), true);
	assert.match(owner.renderOverview(styler, 80).join("\n"), /Agents/);
	owner.dispose();
});

test("external Swarm section renders max 3 rows expanded, 1-line compact, interim view on left arrow, and tab 9", () => {
	let factory: any;
	let inputListener: ((data: string) => unknown) | undefined;
	let focused: any;
	const events = new Map<string, Set<(data: unknown) => void>>();
	const pi = {
		events: {
			on: (name: string, fn: (data: unknown) => void) => {
				let set = events.get(name);
				if (!set) events.set(name, (set = new Set()));
				set.add(fn);
				return () => set!.delete(fn);
			},
			emit: (name: string, data: unknown) => {
				for (const fn of events.get(name) ?? []) fn(data);
			},
		},
	} as any;
	const editor = { getCursor: () => ({ line: 0, col: 0 }), getText: () => "", handleInput: () => {} };
	focused = editor;
	const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s, bg: (_c: string, s: string) => s, strikethrough: (s: string) => s } as any;
	const tui = {
		terminal: { columns: 90, rows: 30 },
		requestRender: () => {},
		getClearOnShrink: () => false,
		setClearOnShrink: () => {},
		hasOverlay: () => false,
		getFocusedComponent: () => focused,
		setFocus: (target: any) => {
			if (focused && "focused" in focused) focused.focused = false;
			focused = target;
			if (target && "focused" in target) target.focused = true;
		},
		addInputListener: (fn: (data: string) => unknown) => { inputListener = fn; return () => { inputListener = undefined; }; },
	} as any;
	const context = { mode: "tui", ui: { setWidget: (key: string, value: unknown) => { if (key === "pi-delegate.activity" && typeof value === "function") factory = value; } } } as any;
	const live = { all: () => [], processes: () => [], activity: () => ({ messages: [], activeTools: new Map() }), subscribe: () => () => {}, steer: async () => {}, cancel: async () => {} } as any;

	let readyCount = 0;
	let closedCount = 0;
	let ackCount = 0;
	let openCount = 0;
	pi.events.on("pi-delegate:activity.ready.v1", () => { readyCount++; });
	pi.events.on("pi-delegate:activity.closed.v1", () => { closedCount++; });

	const owner = new ActivityCoordinator();
	owner.bindEvents(pi);
	owner.install(context, live, async () => {});
	assert.equal(readyCount, 1);

	const widget = factory(tui, theme);
	pi.events.emit("pi-delegate:activity.section.v1", {
		id: "pi-swarm",
		title: "Swarm",
		subtitle: "esports audit",
		summary: "4 working, 1 failed · #23",
		hint: "alt+s board",
		maxRows: 3,
		items: [
			{ id: "w1", state: "failed", label: "lexer", tag: "blind", status: "failed · quota", age: "1m", detail: ["model: m1", "last #10: boom"] },
			{ id: "w2", state: "running", label: "parser", status: "working", age: "30s", detail: ["model: m2"] },
			{ id: "w3", state: "running", label: "tests", tag: "blind", status: "working", age: "20s", detail: ["model: m3"] },
			{ id: "w4", state: "waiting", label: "docs", status: "waiting (#12)", age: "2m", detail: ["model: m4"] },
			{ id: "w5", state: "waiting", label: "monitor", status: "waiting", age: "5m", detail: ["model: m5"] },
		],
		open: () => { openCount++; },
		ack: () => { ackCount++; },
	});
	assert.equal(ackCount, 1);

	// Expanded live widget shows heading + 3 rows + overflow hint, within width.
	const expanded = widget.render(90);
	const expandedText = expanded.join("\n");
	assert.ok(expanded.every((line: string) => visibleWidth(line) <= 90));
	assert.match(expandedText, /Swarm · esports audit · 4 working, 1 failed · #23 · alt\+s board/);
	assert.match(expandedText, /lexer/);
	assert.match(expandedText, /parser/);
	assert.match(expandedText, /tests/);
	assert.doesNotMatch(expandedText, /docs/);
	assert.match(expandedText, /… 2 more \(← Swarm\)/);

	// Compact preview shows one-line Swarm summary.
	owner.setCompact(true);
	const compact = widget.render(90);
	assert.equal(compact.filter((line: string) => line.startsWith("│")).length, 1);
	assert.match(compact.join("\n"), /Swarm · 4 working, 1 failed · #23/);

	// Left arrow from empty editor focuses Swarm header; first left arrow from Swarm header opens interim Swarm view (even while compact!).
	assert.deepEqual(inputListener!("\x1b[D"), { consume: true });
	assert.equal(focused, widget);
	assert.match(widget.render(90).join("\n"), /› Swarm/);

	assert.deepEqual(inputListener!("\x1b[D"), { consume: true });
	const detail0 = widget.render(90).join("\n");
	assert.match(detail0, /docs/);
	assert.match(detail0, /monitor/);
	assert.match(detail0, /model: m1/);
	assert.match(detail0, /last #10: boom/);

	// Down moves selection and updates detail; Enter calls open; Left exits back to header; Esc returns to editor.
	inputListener!("\x1b[B");
	assert.match(widget.render(90).join("\n"), /model: m2/);
	inputListener!("\r");
	assert.equal(openCount, 1);
	inputListener!("\x1b[D");
	assert.match(widget.render(90).join("\n"), /› Swarm/);
	inputListener!("\x1b");
	assert.equal(focused, editor);

	// Overview tab 9 shows Swarm view.
	assert.match(owner.renderOverview(theme, 90).join("\n"), /9 Swarm/);
	assert.equal(owner.activityInput("9"), true);
	const tab9 = owner.renderOverview(theme, 90).join("\n");
	assert.match(tab9, /lexer/);
	assert.match(tab9, /monitor/);
	assert.equal(owner.activityInput("\r"), true);
	assert.equal(openCount, 2);

	pi.events.emit("pi-delegate:activity.section.v1", { id: "pi-swarm", clear: true });
	assert.deepEqual(widget.render(90), []);
	owner.dispose();
	assert.equal(closedCount, 1);
});
