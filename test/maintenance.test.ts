import assert from "node:assert/strict";
import { test } from "node:test";
import { MAINTENANCE_CUSTOM_TYPE, QUIET_MS, QUIET_TURNS, installMaintenance, maintenanceNote } from "../src/maintenance.ts";
import { PINBOARD_CUSTOM_TYPE } from "../src/pinboard.ts";
import { fakePi } from "./capture.ts";

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const user = (at: number) => ({ type: "message", message: { role: "user" }, timestamp: iso(at) });
const note = (at: number) => ({ type: "custom_message", customType: MAINTENANCE_CUSTOM_TYPE, content: "note", display: false, timestamp: iso(at) });
const compaction = (at: number) => ({ type: "compaction", timestamp: iso(at) });
const pin = (id: string, updatedAt: number, status = "open") => ({ id, kind: "question", title: `Title ${id}`, status, createdAt: updatedAt, updatedAt });
const board = (at: number, ...pins: object[]) => ({ type: "custom", customType: PINBOARD_CUSTOM_TYPE, data: { pins }, timestamp: iso(at) });
const prompts = (from: number, count: number) => Array.from({ length: count }, (_, i) => user(from + i + 1));
const run = (fields: object) => ({ id: "run-1", task: "Child task", role: "worker", status: "complete", settled: true, durationMs: 0, ...fields }) as any;

test("clean or fresh state adds no note", () => {
	assert.equal(maintenanceNote([], [], 0), undefined);
	const fresh = [board(1000, pin("fresh", 1000)), ...prompts(1000, QUIET_TURNS - 2)];
	assert.equal(maintenanceNote(fresh, [], 1000 + 60 * MIN), undefined, "a pin touched within the last 10 prompts is not stale");
	const warning = run({ blockedWarning: { reason: "Needs a key", at: 5000 }, endedAt: 5000 });
	assert.equal(maintenanceNote([], [warning], 6000), undefined, "a warning from the child's latest report is current");
});

test("an open pin untouched for 10 prompts is listed alone", () => {
	const branch = [board(1000, pin("stale", 1000), pin("closed", 1000, "closed")), ...prompts(1000, QUIET_TURNS - 1), board(5000, pin("stale", 1000), pin("closed", 1000, "closed"), pin("recent", 5000))];
	const text = maintenanceNote(branch, [], 10 * MIN)!;
	assert.match(text, /Pin stale \(question\) "Title stale": open and untouched for 10 user prompts/);
	assert.doesNotMatch(text, /recent|closed/, "only items that tripped a trigger are listed");
	assert.match(text, /not from the user/);
});

test("notes wait for both 10 prompts and 15 minutes since the previous note", () => {
	const start = 1000;
	const stale = [board(start, pin("stale", start)), ...prompts(start, 20)];
	const noteAt = start + 30;
	const base = [...stale, note(noteAt)];
	assert.equal(maintenanceNote([...base, ...prompts(noteAt, QUIET_TURNS - 2)], [], noteAt + 2 * QUIET_MS), undefined, "9 prompts since the note is too soon");
	assert.equal(maintenanceNote([...base, ...prompts(noteAt, QUIET_TURNS - 1)], [], noteAt + QUIET_MS - 1), undefined, "10 prompts but under 15 minutes is too soon");
	assert.match(maintenanceNote([...base, ...prompts(noteAt, QUIET_TURNS - 1)], [], noteAt + QUIET_MS)!, /Pin stale/);
});

test("a blocking warning is stale once its child has moved on", () => {
	const settledLater = run({ blockedWarning: { reason: "Needs a key", at: 5000 }, endedAt: 9000 });
	assert.match(maintenanceNote([], [settledLater], 10_000)!, /Blocking warning on run-1 "Child task": "Needs a key"; the child has moved on/);
	const steered = run({ status: "running", settled: false, blockedWarning: { reason: "Needs a key", at: 5000 }, endedAt: 5000, durationMs: 1000 });
	assert.match(maintenanceNote([], [steered], 10_000)!, /moved on/, "a segment that started after the warning");
	const sameSegment = run({ status: "running", settled: false, blockedWarning: { reason: "Todo blocked", at: 5000 }, durationMs: 8000 });
	assert.equal(maintenanceNote([], [sameSegment], 10_000), undefined, "a blocker raised mid-segment is current until the segment ends");
});

test("pins and warnings that predate the latest compaction are listed once", () => {
	const before = [board(1000, pin("old", 1000)), user(1001), compaction(2000)];
	const warning = run({ blockedWarning: { reason: "Needs a key", at: 1500 }, endedAt: 1500 });
	const text = maintenanceNote(before, [warning], 3000)!;
	assert.match(text, /Pin old .*still open after context compaction/);
	assert.match(text, /Needs a key"; still shown after context compaction/);
	const delivered = [user(1001), compaction(2000), note(2500), ...prompts(2500, QUIET_TURNS - 1)];
	assert.equal(maintenanceNote(delivered, [warning], 2500 + QUIET_MS), undefined, "a delivered note consumes the compaction trigger");
	assert.equal(maintenanceNote([compaction(2000), board(3000, pin("new", 3000))], [], 4000), undefined, "a pin created after compaction is not listed");
});

test("the note rides on the user prompt as a hidden custom message", () => {
	const { pi, handlers } = fakePi();
	const branch = [board(1000, pin("stale", 1000)), ...prompts(1000, QUIET_TURNS - 1)];
	installMaintenance(pi as any, { all: () => [] }, () => 10 * MIN);
	const ctx = { sessionManager: { getBranch: () => branch } };
	const result = handlers.get("before_agent_start")![0]!({ type: "before_agent_start", prompt: "hi", systemPromptOptions: { sections: {} } }, ctx) as any;
	assert.equal(result.message.customType, MAINTENANCE_CUSTOM_TYPE);
	assert.equal(result.message.display, false);
	assert.match(result.message.content, /Pin stale/);
	assert.equal(result.systemPrompt, undefined, "the system prompt is not touched");
	branch.splice(0);
	assert.equal(handlers.get("before_agent_start")![0]!({ type: "before_agent_start", prompt: "hi", systemPromptOptions: { sections: {} } }, ctx), undefined);
});
