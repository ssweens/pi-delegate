import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { provider, sandbox, harness } from "./fixture.ts";

for (const kind of ["default", "custom"]) test(`only human input promotes a child to its ${kind} session directory`, { timeout: 30000 }, async () => {
	const api = await provider();
	const box = sandbox(api.url);
	const workspace = join(box.root, "workspace");
	mkdirSync(workspace);
	const custom = kind === "custom" ? join(box.root, "parents") : undefined;
	const parent = SessionManager.create(box.cwd, custom);
	mkdirSync(parent.getSessionDir(), { recursive: true });
	const h = await harness(box, parent);
	try {
		api.script("Promotion seed", { text: "SEED-OK" });
		const started = await h.waitLaunch("Promotion seed", { cwd: workspace });
		const run = h.state().runs.get(started.details.id);
		const original = run.sessionFile as string;
		assert.equal(dirname(original), join(realpathSync(custom ?? join(box.agentDir, "sessions")), "subsessions"));

		api.script("Agent continuation", { text: "AGENT-OK" });
		await h.ctl("steer", run.id, { message: "Agent continuation" });
		await h.ctl("wait", run.id);
		assert.equal(run.sessionFile, original, "model-authored steering does not promote");

		const owner = [...h.state().owners.values()].find((candidate: any) => candidate.binding);
		assert.equal(typeof owner?.live?.steer, "function");
		api.script("Human contribution", { text: "HUMAN-OK" });
		await owner.live.steer(run.id, "Human contribution");
		const done = await h.ctl("wait", run.id);
		assert.equal(done.details.status, "complete", done.content[0].text);
		assert.equal(done.details.output, "HUMAN-OK");
		assert.notEqual(run.sessionFile, original);
		assert.equal(dirname(run.sessionFile), realpathSync(custom ?? SessionManager.create(realpathSync(workspace)).getSessionDir()));
		assert.equal(existsSync(original), false, "promotion removes the subsessions copy");
		assert.match(readFileSync(run.sessionFile, "utf8"), /Human contribution/);
		assert.equal(JSON.parse(readFileSync(run.recordPath, "utf8")).sessionFile, run.sessionFile);
	} finally {
		await h.runtime.dispose();
		await api.close();
		rmSync(box.root, { recursive: true, force: true });
	}
});
