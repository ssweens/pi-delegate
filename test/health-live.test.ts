import "./setup.ts"; // First: isolates this file from the real home even when run on its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { runHealth } from "../src/health.ts";
import { healthAlert } from "../src/pi-backend.ts";
import { deferred, harness, provider, sandbox } from "./fixture.ts";

test("live budgets count from now, and a timeout leaves a salvage (loopback provider)", { timeout: 60000 }, async (t) => {
	const api = await provider();
	const box = sandbox(api.url);
	const h = await harness(box);
	try {
		await t.test("a running child's extension ends that long from now", async () => {
			const gate = deferred(), arrived = api.script("Budget from now", { text: "WORKING", gate });
			api.script("More time", { text: "DONE-LATER" });
			const { details: { id } } = await h.launch("Budget from now", { timeoutMs: 1500 });
			await arrived;
			await sleep(400);
			const run = h.state().runs.get(id);
			assert.ok(run.lastProgressAt >= run.segmentStartedAt, "a segment start counts as progress");
			await h.ctl("steer", id, { message: "More time", timeoutMs: 60000 });
			const spent = Date.now() - run.segmentStartedAt;
			assert.ok(spent >= 400);
			const left = run.timeoutMs - spent;
			assert.ok(left > 59000 && left <= 60000, `budget left ${left}`);
			assert.ok(Math.abs(runHealth(run).budgetLeftMs! - 60000) < 1000);
			assert.equal(JSON.parse(readFileSync(run.recordPath, "utf8")).timeoutMs, run.timeoutMs);
			gate.resolve();
			const done = await h.ctl("wait", id);
			assert.equal(done.details.status, "complete", done.content[0].text);
			assert.equal(h.state().runs.get(id).turnStartedAt, undefined);
		});
		await t.test("a long grant alerts a waiting parent once; renewal neither prompts nor revives the child", async () => {
			const gate = deferred(), arrived = api.script("Long grant", { text: "FINISHED", gate });
			const hour = 3_600_000;
			const { details: { id } } = await h.launch("Long grant", { timeoutMs: hour });
			await arrived;
			const run = h.state().runs.get(id);
			// Advance only this segment's clock, not transport and parent timers.
			run.segmentStartedAt -= 50 * 60_000;
			const initialEnd = run.segmentStartedAt + hour;
			assert.equal((await h.ctl("renew", id, { timeoutMs: hour + 1 })).details.error.code, "INPUT_INVALID");
			assert.equal((await h.ctl("renew", id, { timeoutMs: 1000 })).details.error.code, "INPUT_INVALID");
			assert.equal(run.segmentStartedAt + run.timeoutMs, initialEnd);
			const waiting = deferred();
			const off = h.runtime.session.subscribe(event => {
				if (event.type === "tool_execution_start" && event.toolName === "delegate_ctl") waiting.resolve();
			});
			api.script("Join long grant", { tool: { name: "delegate_ctl", arguments: { action: "wait", runId: id, timeoutMs: 3000 } } });
			let response = 0;
			api.onUnscripted(() => ++response === 1 ? { tool: { name: "delegate_ctl", arguments: { action: "renew", runId: id } } } : { text: "RENEWED" });
			const parent = h.runtime.session.prompt("Join long grant");
			await waiting.promise;
			off();
			await sleep(30);
			healthAlert(run);
			healthAlert(run);
			await parent;
			assert.equal(h.notices.filter(m => m.details.kind === "budget" && m.details.runId === id).length, 1);
			const messages = JSON.stringify(api.requests.at(-1).messages.filter((m: any) => m.role === "tool" || m.role === "user"));
			assert.match(messages, /wait interrupted/);
			assert.match(messages, /10 min left.*delegate_ctl.*renew/);
			assert.match(messages, /renewed until/);
			const record = JSON.parse(readFileSync(run.recordPath, "utf8"));
			assert.equal(record.segment, 1);
			assert.ok(record.timeoutMs >= hour + 50 * 60_000);
			assert.equal(record.grantMs, hour);
			assert.ok(Math.abs(runHealth(run).budgetLeftMs! - hour) < 3000);
			api.onUnscripted();
			gate.resolve();
			const done = await h.ctl("wait", id);
			assert.equal(done.details.output, "FINISHED");
			assert.equal((await h.ctl("renew", id)).details.error.code, "RUN_NOT_RUNNING");
			api.script("Resume renewed", { text: "DONE" });
			await h.ctl("steer", id, { message: "Resume renewed" });
			assert.equal((await h.ctl("wait", id)).details.status, "complete");
			assert.equal(run.timeoutMs, hour, "a later segment never inherits cumulative elapsed time");
		});
		await t.test("a timeout's error carries the salvage", async () => {
			api.script("Salvage work", { text: "Looking around first.", tool: { name: "ls", arguments: { path: "." } } });
			api.onUnscripted(() => ({ text: "Still going", gate: deferred() }));
			const timedOut = await h.waitLaunch("Salvage work", { timeoutMs: 1500 });
			api.onUnscripted();
			assert.equal(timedOut.details.status, "timeout", timedOut.content[0].text);
			const error: string = timedOut.details.error;
			assert.match(error, /Stopped after its 0 min budget/);
			assert.match(error, /\nSalvage:\nlast words: /);
			assert.match(error, /last tools: ls \./);
			assert.match(error, new RegExp(`Resume: delegate_ctl steer runId=${timedOut.details.id} timeoutMs=<ms from now> message=<what remains>`));
		});
	} finally {
		await h.runtime.dispose(); await api.close(); rmSync(box.root, { recursive: true, force: true });
	}
});
