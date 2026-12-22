import "./setup.ts"; // First: isolates this file from the real home even when run on its own.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { provider, sandbox, deferred } from "./fixture.ts";
import { textOf } from "../src/util/text.ts";
import { QUIET_TURNS } from "../src/maintenance.ts";

const api = await provider(), box = sandbox(api.url);
const socket = `delegate-qc-${process.pid}`;
const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle/cli.js");
const fixture = resolve(import.meta.dirname, "terminal-fixture.ts");
const tmux = (...args: string[]) => execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8", timeout: 10000 });
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const capture = () => tmux("capture-pane", "-p", "-t", "pi");
const save = (name: string) => {
	const file = join(box.root, `${name}.txt`);
	writeFileSync(file, capture());
	writeFileSync(join(box.root, `${name}.ansi`), tmux("capture-pane", "-e", "-p", "-t", "pi"));
};
async function expect(pattern: RegExp, absent = false) {
	const deadline = Date.now() + 15000;
	let screen = "";
	while (Date.now() < deadline) {
		screen = capture();
		if (pattern.test(screen) !== absent) return screen;
		await sleep(50);
	}
	throw new Error(`Terminal ${absent ? "still contains" : "missing"} ${pattern}\n${screen}`);
}
const key = (...keys: string[]) => tmux("send-keys", "-t", "pi", ...keys);
const text = (value: string) => tmux("send-keys", "-t", "pi", "-l", value);
const mouse = (button: number, row: number) => text(`\x1b[<${button};3;${row}M${button === 0 ? `\x1b[<0;3;${row}m` : ""}`);
async function command(value: string) { text(value); key("Enter"); }
async function checkModelReview(mode: string) {
	const settingsPath = join(box.agentDir, "pi-delegate.json");
	const previous = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : undefined;
	writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(previous ?? "{}"), defaults: { approved: {
		reviewer: { spec: "fixture/retired", approvedAt: Date.now() },
		scout: { spec: "fixture/agent-1.2-mini", approvedAt: Date.now(), cost: { input: 0, output: 0 } },
	} } }));
	try {
		api.script("Review delegate defaults", { tool: { name: "delegate_ctl", arguments: { action: "models" } } }, { text: "MODEL-REVIEW-SEEN" });
		key("C-u"); await command("Review delegate defaults");
		await expect(/MODEL-REVIEW-SEEN/);
		assert.match(capture(), /1 blocking issue · 1 upgrade option · 1 notice/);
		save(`${mode}-model-review`);
		key("C-o"); await expect(/newer same-family\/tier candidate/);
		assert.match(capture(), /blocked\s+scout: new upgrade candidate: fixture\/agent-1.3-mini/);
		assert.match(capture(), /upgrades\s+scout: fixture\/agent-1.3-mini/);
		assert.match(capture(), /notices\s+reviewer: fixture\/retired unavailable/);
		save(`${mode}-model-review-expanded`); key("C-o");
	} finally {
		if (previous === undefined) rmSync(settingsPath);
		else writeFileSync(settingsPath, previous);
	}
}

const focusedSmoke = process.env.DELEGATE_FOCUSED_SMOKE;
async function checkBlockedWarning(mode: string) {
	const task = "Blocked warning walk";
	api.onUnscripted(() => ({ text: "COMPLETION-ACK" }));
	const gate = deferred();
	try {
		api.script(task, { text: "STATUS: blocked\nGAPS: first blocker" });
		await command(`/fixture-spawn ${task}`);
		await expect(/Blocked warning walk[^\n]*\n[^\n]*⚠ blocked \d\d:\d\d · first blocker/);
		const runId = JSON.parse(readFileSync(join(box.root, "trace.jsonl"), "utf8").trim().split("\n").findLast((line) => line.includes('"launch"'))!).details.id;
		const control = (action: string, message?: string) => command(`/fixture-control ${JSON.stringify({ action, runId, message })}`);
		api.script("Try the next step", { text: "STATUS: blocked · latest blocker", gate });
		await control("steer", "Try the next step");
		const resumed = /Blocked warning walk[^\n]*running[^\n]*\n[^\n]*⚠ blocked \d\d:\d\d · first blocker/;
		console.log(`${mode} resumed:\n${(await expect(resumed)).match(resumed)![0]}`);
		gate.resolve();
		const blocked = /Blocked warning walk[^\n]*\n[^\n]*⚠ blocked \d\d:\d\d · latest blocker/;
		console.log(`${mode} blocked again:\n${(await expect(blocked)).match(blocked)![0]}`);
		await control("dismiss");
		await expect(/⚠ blocked \d\d:\d\d · latest blocker/, true);
		api.script("Try after dismissal", { text: "STATUS: blocked · a new blocker" });
		await control("steer", "Try after dismissal");
		await expect(/⚠ blocked \d\d:\d\d · a new blocker/);
		api.script("Finish cleanly", { text: "STATUS: complete" });
		await control("steer", "Finish cleanly");
		await expect(/⚠ blocked \d\d:\d\d · a new blocker/, true);
		await expect(/Blocked warning walk[^\n]*complete/);
	} finally {
		gate.resolve();
		api.onUnscripted(undefined);
	}
}
async function checkPinboard(mode: string) {
	await command("/fixture-pinboard");
	await expect(/PIN-QUESTION: which artifact\?/);
	save(`${mode}-pinboard-widget`);
	text("\x1b[107;6u"); await expect(/Pins · 1 to answer · \? PIN-QUESTION/);
	save(`${mode}-pinboard-compact`);
	text("\x1b[107;6u");
	await command("/fixture-activity");
	text("\x1b[106;6u"); await expect(/F5 Activity/);
	key("2"); await expect(/Choose the reviewed HTML variant/);
	save(`${mode}-pinboard-tab`);
	const add = readFileSync(join(box.root, "trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).findLast((event: any) => event.event === "pinboard-add")!;
	const pin = add.details.state.pins[0];
	key("Enter"); await expect(/Answer questions in chat/);
	key("d"); await expect(/The agent closes pins after addressing them/);
	assert.match(capture(), /PIN-QUESTION: which artifact\?/);
	assert.doesNotMatch(capture(), /Answer: ▏|D dismisses a pin/);
	save(`${mode}-pinboard-read-only`);
	key("Escape"); await expect(/FIXTURE-READY/); key("C-u");
	const answer = "Use the reviewed variant.", requestStart = api.requests.length;
	api.script(answer,
		{ tool: { name: "pinboard", arguments: { op: "close", id: pin.id } } },
		{ text: "PIN-ANSWER-ACK" });
	text(answer); key("Enter"); await expect(/PIN-ANSWER-ACK/);
	save(`${mode}-pinboard-normal-chat-answer`);
	assert.equal(api.requests.slice(requestStart).reduce((count: number, request: any) => count + housekeeping(request).length, 0), 0, "a fresh pin earns no housekeeping note");
	const calls = api.requests.slice(requestStart).flatMap((request: any) => request.messages.flatMap((message: any) => message.tool_calls ?? []));
	const closeCall = calls.find((call: any) => call.function?.name === "pinboard" && JSON.parse(call.function.arguments).op === "close");
	assert.equal(JSON.parse(closeCall?.function.arguments ?? "{}").id, pin.id, "the model closes the same pin through its tool");
	const traceCount = readFileSync(join(box.root, "trace.jsonl"), "utf8").trim().split("\n").length;
	await command("/fixture-pinboard-view");
	const deadline = Date.now() + 15000;
	let view: any;
	while (Date.now() < deadline) {
		const events = readFileSync(join(box.root, "trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
		view = events.slice(traceCount).findLast((event: any) => event.event === "pinboard-view");
		if (view?.details.state.pins[0]?.id === pin.id) break;
		await sleep(50);
	}
	assert.equal(view?.details.state.pins[0]?.status, "closed");
	await command("/fixture-activity"); text("\x1b[106;6u"); await expect(/F5 Activity/); key("2");
	await expect(/✓ PIN-QUESTION: which artifact\? +done/);
	save(`${mode}-pinboard-closed`);
	key("Escape"); await expect(/FIXTURE-READY/); key("C-u");
	// Cadence: a pin left open earns one note on the 10th user prompt after it was last touched, attached to
	// that prompt as a non-system message, and none on the next prompt.
	await command("/fixture-pinboard"); await expect(/Pins · 1 to answer/);
	const stale = readFileSync(join(box.root, "trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).findLast((event: any) => event.event === "pinboard-add")!.details.state.pins.at(-1);
	for (let i = 1; i <= QUIET_TURNS + 1; i++) {
		const prompt = `STALE-PROMPT-${i}`, start = api.requests.length;
		api.script(prompt, { text: `STALE-ACK-${i}` });
		// The fixture keys replies on the last user-role message, which the attached note becomes.
		api.onUnscripted(request => {
			assert.match(textOf(request.messages.findLast((message: any) => message.role === "user")?.content), /\[pi-delegate housekeeping/);
			return { text: `STALE-ACK-${i}` };
		});
		text(prompt); key("Enter"); await expect(new RegExp(`STALE-ACK-${i}\\b`));
		api.onUnscripted(undefined);
		const request = api.requests[start];
		assert.doesNotMatch(textOf(request.messages.find((message: any) => message.role === "system")?.content), /housekeeping/, "the system prompt is never changed");
		const notes = housekeeping(request);
		assert.equal(notes.length, i < QUIET_TURNS ? 0 : 1, `prompt ${i}: ${notes.length} housekeeping notes`);
		if (i === QUIET_TURNS) {
			assert.match(textOf(notes[0].content), new RegExp(`Pin ${stale.id} \\(question\\)[^\\n]*untouched for 10 user prompts`));
			const messages = request.messages;
			assert.ok(messages.indexOf(notes[0]) > messages.findLastIndex((message: any) => message.role === "user" && textOf(message.content) === prompt), "the note follows the user's prompt");
			save(`${mode}-pinboard-housekeeping`);
		}
	}
}
/** Housekeeping notes the model received in one request, outside the system prompt. */
const housekeeping = (request: any) => request.messages.filter((message: any) => message.role !== "system" && textOf(message.content).includes("[pi-delegate housekeeping"));

async function checkRoles(mode: string) {
	// Control-tool output uses Pi's own tool shape: titled line, clipped preview, expandable.
	api.script("Show the roles", { tool: { name: "delegate_ctl", arguments: { action: "roles" } } }, { text: "ROLES-SEEN" });
	key("C-u"); await command("Show the roles");
	await expect(/ROLES-SEEN/);
	const listed = capture();
	assert.match(listed, /delegate_ctl roles 5/);
	// One aligned row per role, no wrapped wall of paths.
	for (const role of ["oracle", "reviewer", "scout", "ui", "worker"]) assert.match(listed, new RegExp(`\\n\\s+${role} +(fresh|fork)`));
	assert.match(listed, /scout +fresh:low +needs approval +writes · 7 tools/);
	assert.match(listed, /ui +fresh:medium +this session +writes · 8 tools/);
	assert.match(listed, /worker +fresh:medium +needs approval +writes · 8 tools/);
	// Prose written for the model does not survive a column; no row ends mid-word.
	assert.doesNotMatch(listed, /Read-only recon of code/);
	assert.doesNotMatch(listed, /roles\/scout\.md/, "sources belong behind the expand, not in the collapsed row");
	save(`${mode}-control-collapsed`);
	key("C-o");
	await expect(/roles\/scout\.md/);
	assert.match(capture(), /Recon of code the parent has not seen/, "the full purpose is what the expand is for");
	save(`${mode}-control-expanded`); key("C-o");
}

async function checkModelSet(mode: string) {
	const settingsPath = join(box.agentDir, "pi-delegate.json");
	const previous = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : undefined;
	writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(previous ?? "{}"), delegate: { modelSet: "claude" } }));
	const gate = deferred();
	try {
		// The active set is read at the next turn; a prompt starts one.
		api.script("Model set turn", { text: "SET-ACK" });
		await command("Model set turn"); await expect(/SET-ACK/);
		api.script("Model set scout", { text: "SET-SCOUT-OK", gate });
		await command("/fixture-spawn Model set scout");
		await expect(/Agents · set: claude · 1 active/);
		save(`${mode}-model-set`);
		text("\x1b[107;6u"); await expect(/Agents · set: claude · 1\/1/);
		save(`${mode}-model-set-compact`);
		text("\x1b[107;6u");
	} finally {
		gate.resolve();
		if (previous === undefined) rmSync(settingsPath); else writeFileSync(settingsPath, previous);
	}
}

async function checkActiveFirst(mode: string) {
	for (let i = 1; i <= 5; i++) {
		const task = `Finished scout ${i}`;
		api.script(task, { text: "FINISHED-OK" });
		await command(`/fixture-spawn ${task}`);
		await expect(new RegExp(`Agents.*${i} done`));
		await command("/fixture-process printf 'FINISHED-PROCESS\\n'");
		await expect(new RegExp(`Processes.*0/${i}`));
	}
	const gate = deferred();
	const task = "Still running scout";
	const release = join(box.root, `${mode}-activity.release`);
	api.script(task, { text: "ACTIVE-OK", gate });
	try {
		await command(`/fixture-spawn ${task}`);
		await expect(/Agents.*1 active.*5 done/);
		await command(`/fixture-process while [ ! -f ${quote(release)} ]; do sleep 0.05; done`);
		const active = await expect(/Process terminal walk.*running/);
		assert.match(active, /Still running scout[\s\S]*Process terminal walk[^\n]*running[\s\S]*Finished scout 1/);
		save(`${mode}-activity-active-first`);
		key("Left"); await expect(/›.*Still running scout/);
		for (let i = 0; i < 11; i++) key("Down");
		await expect(/›.*Process terminal walk.*done/);
		key("Escape");
		const back = await expect(/Still running scout[\s\S]*Process terminal walk[^\n]*running[\s\S]*Finished scout 1/);
		assert.doesNotMatch(back, /›.*Process terminal walk/);
		save(`${mode}-activity-active-after-focus`);
	} finally {
		gate.resolve();
		writeFileSync(release, "");
	}
	await expect(/Processes.*0\/6/);
	await expect(/Agents.*6 done/);
}
try {
	writeFileSync(join(box.cwd, "sample.ts"), Array.from({ length: 36 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n"));
	// The setup the README documents: Ctrl+J belongs to the Agents frame, the newline keeps Shift+Enter.
	writeFileSync(join(box.agentDir, "keybindings.json"), JSON.stringify({ "tui.input.newLine": ["shift+enter"] }));
	const modelPath = join(box.agentDir, "models.json");
	const modelConfig = JSON.parse(readFileSync(modelPath, "utf8"));
	const fixtureModels = modelConfig.providers.fixture.models;
	fixtureModels.push(...["agent-1.2-mini", "agent-1.3-mini"].map(id => ({ ...fixtureModels[0], id, name: id })));
	writeFileSync(modelPath, JSON.stringify(modelConfig));
	for (const mode of ["regular", "fullscreen"]) {
		const release = join(box.root, `${mode}.release`);
		const finalGate = deferred();
		api.script("Native detail", {
			text: "# Inspecting the child\n\n**Native formatting** with `inline code`.\n\n```ts\nconst answer = 42;\n```",
			tool: { name: "read", arguments: { path: "sample.ts" } },
		}, {
			tool: { name: "bash", arguments: { command: `printf '%s\\n' ${Array.from({ length: 30 }, (_, i) => `'OUTPUT-${i + 1}'`).join(" ")}; while [ ! -f ${quote(release)} ]; do sleep 0.05; done; printf 'TOOL-LIVE-END\\n'` } },
		}, { text: Array.from({ length: 35 }, (_, i) => `Streaming line ${i + 1}`).join("\n"), gate: finalGate, after: "\n\n**LATEST-END**" });
		const args = [process.execPath, cli, "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--extension", fixture, "--model", "fixture/fixture", "--thinking", "off", "--tui-mode", mode, "--session-dir", join(box.root, `parents-${mode}`)];
		const launch = join(box.root, `launch-${mode}.sh`);
		// Only environment overrides; avoid recording inherited credentials in the launcher.
		writeFileSync(launch, `#!/bin/sh\ncd ${quote(box.cwd)}\nexec env HOME=${quote(box.root)} PI_CODING_AGENT_DIR=${quote(box.agentDir)} PI_OFFLINE=1 PI_TELEMETRY=0 DELEGATE_SMOKE_ROOT=${quote(box.root)} ${args.map(quote).join(" ")}\n`, { mode: 0o700 });
		tmux("new-session", "-d", "-s", "pi", "-x", "110", "-y", "36", `sh ${quote(launch)}`);
		await expect(/FIXTURE-READY/);
		// Startup diagnostics are failures. An [Extension issues] banner sat in every capture
		// one evening while this suite kept passing; never again.
		assert.doesNotMatch(capture(), /\[Extension issues\]/);
		assert.doesNotMatch(capture(), /shortcut conflict/);
		if (focusedSmoke) {
			if (focusedSmoke === "roles") await checkRoles(mode);
			else if (focusedSmoke === "model-review") await checkModelReview(mode);
			else if (focusedSmoke === "active-first") await checkActiveFirst(mode);
			else if (focusedSmoke === "blocked-warning") await checkBlockedWarning(mode);
			else if (focusedSmoke === "pinboard") await checkPinboard(mode);
			else if (focusedSmoke === "model-set") await checkModelSet(mode);
			else throw new Error(`Unknown focused smoke: ${focusedSmoke}`);
			tmux("kill-session", "-t", "pi"); continue;
		}
		await command("/fixture-process");
		await expect(/Processes.*1\/1/);
		await expect(/Process terminal walk.*running/);
		save(`${mode}-process-running`);
		key("Left"); key("Enter");
		await expect(/command: printf/); await expect(/PID: \d+/); await expect(/outputFile:/); await expect(/PROCESS-LIVE/);
		save(`${mode}-process-detail`);
		key("C-x"); await expect(/cancelled.*exit null.*SIGTERM/);
		save(`${mode}-process-stopped-detail`);
		key("Escape"); await expect(/╭─ Process ─/, true);
		await expect(/Process terminal walk.*cancelled/);
		key("Escape"); await expect(/← agents/);
		text("\x1b[107;6u"); await expect(/Processes.*0\/1.*Path/);
		save(`${mode}-process-compact`);
		text("\x1b[107;6u");
		if (process.env.DELEGATE_PROCESS_SMOKE_ONLY === "1") { tmux("kill-session", "-t", "pi"); continue; }
		const opening = "RECAP-OPEN: build persistent background agent management.";
		api.script(opening, { text: "RECAP-OPEN-ACK. Preserve native session references." });
		await command(opening); await expect(/RECAP-OPEN-ACK/);
		for (let i = 0; i < 12; i++) {
			const prompt = `RECAP-MIDDLE-${i}: retain the session tree. ${"older detail ".repeat(80)}`.trimEnd();
			api.script(prompt, { text: `RECAP-ACK-${i}. ${"recorded outcome ".repeat(20)}` });
			await command(prompt); await expect(new RegExp(`RECAP-ACK-${i}\\.`));
		}
		const current = "RECAP-CURRENT: recap uses a task anchor and recent dialogue. Next, verify cancellation.";
		api.script(current, { text: "RECAP-CURRENT-ACK. Keep the five-minute default." });
		await command(current); await expect(/RECAP-CURRENT-ACK/);
		let heldRecap: ReturnType<typeof deferred<void>> | undefined;
		api.onUnscripted(request => {
			const system = textOf(request.messages.find((message: any) => message.role === "system")?.content);
			assert.match(system, /The user stepped away/);
			const packet = textOf(request.messages.at(-1).content);
			assert.ok(system.length + packet.length <= 8000, "recap input stays bounded in the real provider request");
			assert.match(packet, /RECAP-OPEN/);
			assert.match(packet, /RECAP-CURRENT/);
			assert.doesNotMatch(packet, /RECAP-MIDDLE-0:/);
			return heldRecap ? { text: "STALE-LIVE-RECAP", gate: heldRecap }
				: { text: "Building persistent agent management with bounded away recaps. Next, verify cancellation when you return." };
		});
		await command("/recap test");
		await expect(/※ recap: Building persistent agent/);
		save(`${mode}-recap-bounded`);
		heldRecap = deferred<void>();
		const requested = api.requests.length;
		await command("/recap test");
		for (const deadline = Date.now() + 15000; api.requests.length === requested && Date.now() < deadline; await sleep(25)) {}
		assert.equal(api.requests.length, requested + 1);
		text("RECAP-RETURN-DRAFT"); await expect(/RECAP-RETURN-DRAFT/);
		await expect(/FAILED: Recap (?:snapshot became stale|was cancelled)/);
		heldRecap.resolve();
		assert.doesNotMatch(capture(), /※ recap: STALE-LIVE-RECAP/);
		save(`${mode}-recap-cancelled`);
		key("C-u");
		api.onUnscripted(undefined);
		await command("/fixture-mom-settings");
		await expect(/Path settings/);
		assert.match(capture(), /Background tracking/);
		assert.match(capture(), /work map in the background/);
		save(`${mode}-mom-settings`);
		key("Down"); await expect(/eligible findings from Path's map/);
		save(`${mode}-mom-settings-suggestions`);
		// A chooser takes the screen: the list and the setting's help give way to it.
		key("Down"); key("Down"); key("Down"); key("Enter"); await expect(/Enter to select/);
		assert.doesNotMatch(capture(), /Choose how Path keeps its notes|Background tracking/);
		save(`${mode}-mom-settings-chooser`);
		key("Escape"); await expect(/Choose how Path keeps its notes/);
		key("Escape"); await expect(/Path settings/, true);
		await command("/fixture-spawn Native detail");
		await expect(/Agents.*1 active/);
		await command("/fixture-activity");
		text("\x1b[106;6u");
		await expect(/F5 Activity/);
		for (const label of [/F1 Overview/, /F2 Trail/, /F3 Status/, /F4 Settings/, /F5 Activity/]) assert.match(capture(), label);
		save(`${mode}-activity-tabs`);
		key("F1"); await expect(/Current work/); assert.match(capture(), /Terminal verification/); save(`${mode}-tab-overview`);
		key("F2"); await expect(/Trail held steady/); assert.match(capture(), /Verify the original Path tabs/); save(`${mode}-tab-trail`);
		key("F3"); await expect(/Raw records/); assert.match(capture(), /Ranges awaiting review/); save(`${mode}-tab-status`);
		key("F4"); await expect(/Background tracking/);
		key("Enter"); await expect(/Background tracking: off/);
		key("Enter"); await expect(/Background tracking: on/); save(`${mode}-tab-settings`);
		key("F5"); await expect(/Home\/End/);
		key("F1"); await expect(/Current work/);
		text("\x1b[15;1:1~"); await expect(/Home\/End/); save(`${mode}-tab-kitty-f5`);
		assert.match(capture(), /Agents/);
		assert.match(capture(), /Native detail.*running/);
		for (const status of ["completed", "abandoned", "pending", "in_progress", "blocked"]) assert.match(capture(), new RegExp(`\\[${status}\\]`));
		assert.match(capture(), /Empty phase/);
		assert.match(capture(), /No tasks/);
		assert.match(capture(), /BLOCKER-END/);
		save(`${mode}-activity-top`);
		key("NPage"); await sleep(100); save(`${mode}-activity-page`);
		key("End"); await expect(/RECAP-END/);
		assert.match(capture(), /Overview task 24/);
		assert.match(capture(), /Path/);
		save(`${mode}-activity-end`);
		tmux("resize-window", "-t", "pi", "-x", "54", "-y", "20");
		await sleep(150); key("End"); await expect(/RECAP-END/); save(`${mode}-activity-resize`);
		key("Home"); await expect(/Completed-only task/);
		key("Escape"); await expect(/OVERVIEW-PARENT-DRAFT/);
		tmux("resize-window", "-t", "pi", "-x", "110", "-y", "36");
		key("C-u"); await command("/path"); await expect(/F1.*Overview/);
		assert.doesNotMatch(capture(), /Completed-only task|Full recap detail/);
		save(`${mode}-path-only`); key("Escape");
		text("\x1b[106;6u"); await expect(/Home\/End/);
		key("End"); text("!"); await expect(/LIVE-RECAP-END/);
		assert.match(capture(), /\[completed\] LIVE-COMPLETED-TASK/);
		assert.match(capture(), /Live empty phase/);
		save(`${mode}-activity-live-completed`);
		text("\x1b[106;6u"); await expect(/Home\/End/, true);
		await command("/fixture-activity clear");
		text("PARENT-DRAFT"); key("C-j"); key("Enter");
		await expect(/^\s+OUTPUT-30\s*$/m); save(`${mode}-collapsed-live`);
		assert.doesNotMatch(capture(), /"command":|"path":/);
		assert.match(capture(), /earlier lines|more lines/);
		// Like Pi itself, regular mode leaves mouse handling to the terminal emulator.
		if (mode === "fullscreen") {
			mouse(0, capture().split("\n").findIndex((line) => /^\s+OUTPUT-30\s*$/.test(line)) + 1);
			await expect(/earlier lines/, true); save(`${mode}-mouse-expanded`);
		}
		key("C-o"); key("PPage"); await expect(/^\s+OUTPUT-(?:1|2)\s*$/m); save(`${mode}-expanded`);
		key("C-o"); key("C-End");
		// Esc leaves the child for the Agents list; ← returns to the editor, and ← at the start of the draft re-enters the list.
		text("CHILD-DRAFT"); key("Escape"); await expect(/PARENT-DRAFT/); await expect(/→ open · ← editor/);
		key("Left"); await expect(/← agents · /);
		// Ctrl+A, not Home: fullscreen mode gives Home to the transcript.
		key("C-a"); text("\x1b[1;1:1D"); text("\x1b[1;1:3D");
		await expect(/→ open · ← editor/); await sleep(800);
		assert.match(capture(), /→ open · ← editor/, "Kitty Left release must not leave Agents");
		save(`${mode}-agents-kitty-release`);
		key("Right"); await expect(/CHILD-DRAFT/); key("C-u");
		writeFileSync(release, "release");
		await expect(/Streaming line 35/); save(`${mode}-streaming-latest`);
		key("PPage"); await expect(/scroll paused/);
		finalGate.resolve(); await expect(/complete ·/);
		assert.doesNotMatch(capture(), /LATEST-END/); save(`${mode}-paused-after-complete`);
		key("C-End"); await expect(/LATEST-END/); save(`${mode}-latest`);
		key("NPage"); assert.match(capture(), /LATEST-END/);
		if (mode === "fullscreen") { mouse(64, 6); await expect(/scroll paused/); key("C-End"); }
		tmux("resize-window", "-t", "pi", "-x", "54", "-y", "20");
		await expect(/LATEST-END/); save(`${mode}-narrow`);
		// The settled child stays listed (dimmed) until the next prompt; ← returns to the editor.
		key("Escape"); await expect(/PARENT-DRAFT/); await expect(/Agents.*active/, true); await expect(/Agents · 1 done/);
		key("Left"); await expect(/← agents · /); key("C-e");
		// A launch must hand off before the child finishes; it must never freeze the parent turn.
		tmux("resize-window", "-t", "pi", "-x", "110", "-y", "36");
		const joinGate = deferred();
		api.script("Join a child", { tool: { name: "delegate", arguments: { role: "scout", context: "fresh", model: "fixture/fixture:off", cwd: box.cwd, task: "Joined child\nReply JOINED-DONE." } } }, { text: "PARENT-SAW-RESULT" });
		api.script("Joined child\nReply JOINED-DONE.", { text: "JOINED-DONE", gate: joinGate });
		api.onUnscripted(() => ({ text: "COMPLETION-ACK" }));
		key("C-u"); await command("Join a child");
		await expect(/PARENT-SAW-RESULT/);
		await expect(/Waiting for a new scout/, true);
		await expect(/parent blocked in wait/, true); save(`${mode}-background`);
		joinGate.resolve(); await expect(/✓ Joined child/);
		// The Agents frame lists the settled run too; the transcript records its outcome once.
		assert.equal(capture().split("\n").filter((line) => /✓ Joined child/.test(line) && !line.startsWith("│")).length, 1, "the outcome is recorded once, not reprinted");
		await checkRoles(mode);
		await checkModelReview(mode);
		// A long text report previews its head — what it leads with — not its tail.
		api.script("Show all runs", { tool: { name: "delegate_ctl", arguments: { action: "status" } } }, { text: "STATUS-SEEN" });
		key("C-u"); await command("Show all runs");
		await expect(/STATUS-SEEN/);
		const statusView = capture();
		assert.match(statusView, /delegate_ctl status/);
		assert.match(statusView, /delegate_ctl status 2 children/);
		assert.match(statusView, /✓ Native detail\s+scout · /, "one styled row per child, not a summary wall");
		save(`${mode}-control-status`);
		// A child's full report stays one line until ctrl+o, however long the report is.
		const lastLaunch = JSON.parse(readFileSync(join(box.root, "trace.jsonl"), "utf8").trim().split("\n").filter((l) => l.includes('"launch"')).pop()!).details.id;
		api.script("Show that report", { tool: { name: "delegate_ctl", arguments: { action: "result", runId: lastLaunch } } }, { text: "REPORT-SEEN" });
		key("C-u"); await command("Show that report");
		await expect(/REPORT-SEEN/);
		assert.doesNotMatch(capture(), /LATEST-END/, "the report is collapsed to its outcome line");
		save(`${mode}-control-report`);
		key("C-o"); await expect(/LATEST-END/); save(`${mode}-control-report-expanded`); key("C-o");
		key("C-u"); await command("/agents"); await expect(/Finished agents/); key("Enter"); await expect(/LATEST-END/);
		api.script("Resume detail", { text: "**RESUMED-SAME-CHILD**" });
		await command("Resume detail"); await expect(/RESUMED-SAME-CHILD/); save(`${mode}-resumed`);
		api.script("Stop detail", { text: "STOP-LIVE", gate: deferred() });
		await command("Stop detail"); await expect(/STOP-LIVE/); key("C-x"); await expect(/Enter restart/);
		api.script("Restart detail", { text: "RESTARTED-SAME-CHILD" });
		await command("Restart detail"); await expect(/RESTARTED-SAME-CHILD/); save(`${mode}-restarted`);
		key("Escape"); await expect(/FIXTURE-READY/);
		await command("/reload");
		await expect(/Reloaded .*extensions/); // the real completion line; a persisting footer proves nothing
		await expect(/Agents.*active/, true);
		assert.doesNotMatch(capture(), /\[Extension issues\]/);
		// Ctrl+J is taken, so a multiline draft must still work through the remaining newline key.
		// tmux cannot send Shift+Enter without extended-keys; send its modifyOtherKeys encoding.
		text("MULTI-A"); text("\x1b[27;2;13~"); text("MULTI-B");
		await expect(/MULTI-A[^\n]*\n[^\n]*MULTI-B/); // two lines, not one submitted or joined draft
		save(`${mode}-multiline`);
		key("C-c"); await expect(/MULTI-B/, true);
		tmux("kill-session", "-t", "pi");
	}
	const events = focusedSmoke ? [] : readFileSync(join(box.root, "trace.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	for (const launch of events.filter((e) => e.event === "launch")) {
		const outcomes = events.filter((e) => e.event === "complete" && e.details.id === launch.details.id);
		assert.deepEqual(outcomes.map((e) => e.details.segment), [1, 2, 3, 4]);
		assert.deepEqual(outcomes.map((e) => e.details.status), ["complete", "complete", "cancelled", "complete"]);
		assert.equal(new Set(outcomes.map((e) => e.details.sessionFile)).size, 1);
	}
	assert.deepEqual(api.errors, []);
	if (focusedSmoke) console.log(`PASS real Pi regular/fullscreen: ${focusedSmoke}.\nEvidence: ${box.root}`);
	else if (process.env.DELEGATE_PROCESS_SMOKE_ONLY === "1") console.log(`PASS real Pi regular/fullscreen: process launch, Activity row, detail command/cwd/PID/outputFile/output, Ctrl+X stop with signal/exit facts, compact process count.\nEvidence: ${box.root}`);
	else console.log(`PASS real Pi regular/fullscreen: all five original/Activity tabs, Settings row saves, standard/Kitty F5, full Activity overview, complete todo states/blockers, scroll/end/resize, live completed-only redraw, preserved draft, Path-only command, Kitty key-release focus, bounded recap input, visible recap, cancellation on return, clean startup, native collapsed/expanded tools, streaming latest, paused scrolling, narrow resize, drafts, same-ID revival, hidden finished frame.\nEvidence: ${box.root}`);
} catch (error) {
	try { save("failure"); } catch { /* process may already have exited */ }
	console.error(`Evidence: ${box.root}`); throw error;
} finally {
	try { execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore", timeout: 10000 }); } catch { /* no remaining fixture */ }
	await api.close();
}
