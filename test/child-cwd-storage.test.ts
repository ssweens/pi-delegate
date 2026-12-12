import "./setup.ts"; // First: isolates this file from the real home even when run on its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { provider, sandbox, harness, tempDir } from "./fixture.ts";
import { storagePathForManager } from "../src/storage.js";

for (const kind of ["default", "custom"]) {
	test(`first turn attaches once with a missing ${kind} session directory`, { timeout: 30000 }, async (t) => {
		const api = await provider();
		t.after(() => api.close());
		const box = sandbox(api.url, tempDir("delegate-fresh-", t));
		const custom = kind === "custom" ? join(box.root, "parents") : undefined;
		const manager = SessionManager.create(box.cwd, custom);
		const dir = manager.getSessionDir();
		// Pi 0.99 creates this empty directory eagerly; Pi 1.10 defers it until the first message.
		if (existsSync(dir)) rmdirSync(dir);
		const h = await harness(box, manager);
		try {
			assert.equal(existsSync(h.parent), false, "startup leaves the parent transcript to Pi");
			manager.appendMessage({ role: "user", content: "First turn", timestamp: Date.now() });
			const statuses = await Promise.all([h.ctl("status"), h.ctl("status")]);
			for (const status of statuses) assert.deepEqual(status.details.rows, []);
			assert.equal(h.state().owners.size, 1);
			const store = join(realpathSync(custom ?? dirname(dir)), "subsessions");
			assert.equal(existsSync(store), false, "status does not create delegate storage");

			api.script("First review", { text: "FIRST-OK" });
			const result = await h.waitLaunch("First review", { role: "reviewer" });
			assert.equal(result.details.status, "complete", result.content[0].text);
			assert.equal(dirname(h.state().runs.get(result.details.id).sessionFile), store);
		} finally { await h.runtime.dispose(); }
	});
}

test("a child in another cwd leaves the project clean: run state uses the configured session directory", { timeout: 30000 }, async () => {
	const api = await provider();
	const box = sandbox(api.url);
	const workspace = join(box.root, "workspace");
	mkdirSync(workspace, { recursive: true });
	const h = await harness(box);
	try {
		api.script("Work elsewhere", { text: "ELSEWHERE-OK" });
		const result = await h.waitLaunch("Work elsewhere", { cwd: workspace });
		assert.equal(result.details.status, "complete", result.content[0].text);
		assert.equal(existsSync(join(workspace, ".agents")), false, "the child's cwd stays clean");
		const run = h.state().runs.get(result.details.id);
		const parentStore = storagePathForManager(h.ctx().sessionManager);
		assert.ok(run.recordPath.startsWith(parentStore), run.recordPath);
		assert.ok(run.sessionFile.startsWith(parentStore), run.sessionFile);
		assert.equal(JSON.parse(readFileSync(run.sessionFile, "utf8").split("\n")[0]).cwd, realpathSync(workspace), "the child still runs in its own cwd");
	} finally {
		await h.runtime.dispose();
		await api.close();
	}
});
