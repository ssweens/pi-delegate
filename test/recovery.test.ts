import "./setup.ts"; // First: isolates this file from the real home even when run on its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
import { harness, provider, sandbox, type Sandbox } from "./fixture.ts";

test("a codemode wait carries settled receipts through a filtered script result and parent restart", { timeout: 20_000 }, async () => {
	const api = await provider(), box = sandbox(api.url);
	const hooks = { tools: ["delegate", "delegate_ctl", "codemode"], register(pi: any) { createCodemodeExtension({ models: false })(pi); } };
	let h = await harness(box, undefined, hooks);
	try {
		api.script("Join in a script", { tool: { name: "codemode", arguments: { code: `
			const launch = await tools.delegate({role:"scout",task:"Inner work",model:"fixture/fixture:off"});
			const runId = launch.match(/scout-[a-f0-9-]+/)[0];
			const result = await tools.delegate_ctl({action:"wait",runId});
			return result.includes("INNER-DONE");
		` } } }, { text: "ACK" });
		api.script("Inner work", { text: "INNER-DONE" });
		api.onUnscripted(() => ({ text: "UNEXPECTED" }));
		await h.runtime.session.prompt("Join in a script");
		const msg = h.ctx().sessionManager.getEntries().find((entry: any) => entry.message?.toolName === "codemode").message;
		assert.equal(msg.isError, false);
		assert.equal(msg.details.calls.length, 2, "the original trace is intact");
		const [run] = h.state().runs.values();
		assert.deepEqual(msg.details.piDelegateReceipts, [{ id: run.id, segment: 1, completionReceipt: true }]);
		assert.equal(run.acknowledged, true);
		const parent = h.parent;
		await h.runtime.dispose();
		h = await harness(box, parent, hooks);
		await h.runtime.session.agent.waitForIdle();
		assert.deepEqual(h.notices, []);
		assert.equal(h.state().runs.get(run.id).acknowledged, true);
		assert.equal(api.requests.length, 3, "no restart turn for either parent or child");
	} finally { await h.runtime.dispose(); await api.close(); rmSync(box.root, { recursive: true, force: true }); }
});

async function run(box: Sandbox, mode: string) {
	const child = spawn(process.execPath, ["--import", "tsx", "test/recovery-worker.ts", box.root, mode, box.agentDir], { env: box.env, stdio: ["ignore", "pipe", "pipe"], timeout: 30000, killSignal: "SIGKILL" });
	let output = ""; child.stdout.on("data", (s) => output += s); child.stderr.on("data", (s) => output += s);
	const [code, signal] = await once(child, "exit");
	return { code, signal, output };
}
test("SIGKILL before delivery and before receipt persistence recovers once without child execution", { timeout: 45000 }, async () => {
	const api = await provider(), box = sandbox(api.url);
	try {
		const scenarios = ["crash-before-delivery", "crash-receipt"].map((mode) => ({ mode, box: sandbox(api.url, join(box.root, mode), { ownAgentDir: true }) }));
		api.script("Crash child", { text: "CRASH-RESULT" }, { text: "CRASH-RESULT" });
		const crashes = await Promise.all(scenarios.map(({ box, mode }) => run(box, mode)));
		for (const crash of crashes) assert.equal(crash.signal, "SIGKILL", crash.output);
		assert.equal(api.requests.length, 2);
		// The crashed owner's pid is dead, so the next process adopts its runs at once.
		api.onUnscripted((request) => {
			assert.match(JSON.stringify(request.messages.at(-1)), /delegate finished.*CRASH-RESULT/s);
			return { text: "RECOVERED-ACK" };
		});
		for (const { box } of scenarios) {
			const recovered = await run(box, "recover"); assert.equal(recovered.code, 0, recovered.output); assert.match(recovered.output, /RECOVERY-PASS/);
			const replayed = await run(box, "reopen"); assert.equal(replayed.code, 0, replayed.output); assert.match(replayed.output, /RECOVERY-PASS/);
		}
		assert.equal(api.requests.length, 4, "two child requests, two parent acknowledgements, no replay");
		assert.deepEqual(api.errors, []);
	} finally { await api.close(); rmSync(box.root, { recursive: true, force: true }); }
});
