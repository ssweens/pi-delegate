import "./setup.ts"; // First: isolates this file from the real home even when run on its own.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { deferred, harness, provider, sandbox } from "./fixture.ts";

const text = (content: any) => typeof content === "string" ? content : (content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
const lastUser = (request: any) => text(request.messages.findLast((m: any) => m.role === "user")?.content);
const system = (request: any) => text(request.messages.find((m: any) => m.role === "system" || m.role === "developer")?.content);
const isParent = (request: any) => /Deterministic verification parent/.test(system(request));
const toolDescription = (request: any, name: string) => (request.tools ?? []).find((t: any) => t.function?.name === name)?.function?.description ?? "";
const toolNames = (request: any): string[] => (request.tools ?? []).map((t: any) => t.function?.name);

test("delegate settings: limits, mode, model lists and completion delivery (real SDK, loopback provider)", { timeout: 90_000 }, async (t) => {
	const api = await provider();
	const box = sandbox(api.url);
	const settings = (delegate: Record<string, unknown>) => writeFileSync(join(box.agentDir, "pi-delegate.json"), JSON.stringify({ delegate }));
	mkdirSync(join(box.cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(join(box.cwd, ".pi", "agents", "picky.md"), "---\nname: picky\ndescription: Prefers a model that is not configured.\ntools: read\ncontext: fresh\nmodel: absent/model, fixture/fixture:off\n---\n\nYou read.\n");
	writeFileSync(join(box.cwd, ".pi", "agents", "stuck.md"), "---\nname: stuck\ndescription: Lists only models that are not configured.\ntools: read\ncontext: fresh\nmodel: absent/one, absent/two\n---\n\nYou read.\n");
	writeFileSync(join(box.cwd, ".pi", "agents", "lead.md"), "---\nname: lead\ndescription: Could delegate.\ntools: read, delegate, delegate_ctl\ncontext: fresh\n---\n\nYou lead.\n");
	const h = await harness(box, undefined, { tools: ["delegate", "delegate_ctl", "write"] });
	try {
		await t.test("a start over maxConcurrent is refused with CONCURRENCY_LIMIT and nothing is started", async () => {
			settings({ maxConcurrent: 1 });
			const gate = deferred(), arrived = api.script("Hold the slot", { text: "HELD", gate });
			const first = await h.launch("Hold the slot"); await arrived;
			const refused = await h.launch("Over the limit");
			assert.equal(refused.isError, true);
			assert.match(refused.content[0].text, /CONCURRENCY_LIMIT: 1 runs are already running, the limit set in \/delegate settings is 1/);
			assert.equal([...h.state().runs.values()].filter((r: any) => r.task === "Over the limit").length, 0, "nothing was started");
			gate.resolve();
			assert.equal((await h.ctl("wait", first.details.id)).details.status, "complete");
			api.script("After the slot frees", { text: "FREED" });
			assert.equal((await h.waitLaunch("After the slot frees")).details.status, "complete");
			// Parallel calls in one assistant message: each passes the first check before any run exists.
			const gates = [deferred(), deferred()];
			api.script("Parallel A", { text: "A", gate: gates[0] }); api.script("Parallel B", { text: "B", gate: gates[1] });
			const both = await Promise.all([h.launch("Parallel A"), h.launch("Parallel B")]);
			assert.equal(both.filter((r: any) => r.isError && /CONCURRENCY_LIMIT/.test(r.content[0].text)).length, 1, "exactly one of two parallel starts is refused");
			for (const gate of gates) gate.resolve();
			const started = both.find((r: any) => !r.isError)!;
			assert.equal((await h.ctl("wait", started.details.id)).details.status, "complete");
		});

		await t.test("maxDepth 1 launches a delegating role without delegation tools", async () => {
			settings({ maxDepth: 1 });
			api.script("Lead at the limit", { text: "LIMITED" });
			const result = await h.waitLaunch("Lead at the limit", { role: "lead" });
			assert.equal(result.details.status, "complete", result.content[0].text);
			const request = api.requests.find((r) => lastUser(r) === "Lead at the limit");
			const names = (request.tools ?? []).map((tool: any) => tool.function?.name);
			assert.deepEqual(names, ["read"], "delegate and delegate_ctl are withheld at the limit");
			assert.match(system(request), /delegation depth limit, 1/);
		});

		await t.test("a role's model list runs on the first usable entry and says why it skipped the others", async () => {
			settings({});
			api.script("Picky work", { text: "PICKED" });
			const result = await h.waitLaunch("Picky work", { role: "picky", model: undefined });
			assert.equal(result.details.status, "complete", result.content[0].text);
			assert.equal(result.details.model, "fixture/fixture");
			assert.match(result.content[0].text, /model picked: fixture\/fixture:off \(role list; skipped absent\/model: no credentials or not in the catalog\)/);
			const none = await h.launch("Stuck work", { role: "stuck", model: undefined });
			assert.equal(none.isError, true);
			assert.match(none.content[0].text, /MODEL_UNAVAILABLE: none of the role's models can be used: absent\/one: .*; absent\/two: /);
		});

		await t.test("an unavailable approved default returns an availability error, not drift", async () => {
			const path = join(box.agentDir, "pi-delegate.json");
			writeFileSync(path, JSON.stringify({ defaults: { approved: {
				scout: { spec: "fixture/missing:off", approvedAt: Date.now() },
			} } }));
			const refused = await h.launch("Missing approved offering", { model: undefined });
			assert.equal(refused.isError, true);
			assert.match(refused.content[0].text, /MODEL_UNAVAILABLE: .*fixture\/missing.*unavailable/);
			assert.equal([...h.state().runs.values()].some((r: any) => r.task === "Missing approved offering"), false);

			const approved = await h.ctl("approve", undefined, { role: "scout", model: "fixture/fixture:off", message: "Verified fixture" });
			assert.match(approved.content[0].text, /saved as default/);
			api.script("Approved offering works", { text: "APPROVED" });
			const launched = await h.waitLaunch("Approved offering works", { model: undefined });
			assert.equal(launched.details.status, "complete", launched.content[0].text);
			assert.equal(launched.details.model, "fixture/fixture");
			settings({});
		});

		await t.test("a model set overlays the base default when active or named by the launch; other roles keep the base", async () => {
			const path = join(box.agentDir, "pi-delegate.json");
			const file = () => JSON.parse(readFileSync(path, "utf8"));
			// The base default is unusable, so a completed launch proves the set's entry was used.
			writeFileSync(path, JSON.stringify({ defaults: { approved: { scout: { spec: "fixture/missing:off", approvedAt: Date.now() } } } }));
			const unknown = await h.launch("Unknown set", { model: undefined, set: "codex" });
			assert.match(unknown.content[0].text, /INPUT_INVALID: unknown model set "codex"\. none is defined/);
			const saved = await h.ctl("approve", undefined, { role: "scout", model: "fixture/fixture:off", set: "codex", message: "Codex set" });
			assert.match(saved.content[0].text, /scout \u2192 fixture\/fixture:off saved in model set "codex" \(not active/);
			assert.equal(file().defaults.approved.scout.spec, "fixture/missing:off", "the base default is untouched");
			assert.equal(file().defaults.sets.codex.scout.spec, "fixture/fixture:off");

			assert.match((await h.launch("Base while no set is active", { model: undefined })).content[0].text, /MODEL_UNAVAILABLE: .*fixture\/missing/);
			api.script("Named set", { text: "NAMED" });
			const named = await h.waitLaunch("Named set", { model: undefined, set: "codex" });
			assert.equal(named.details.status, "complete", named.content[0].text);
			assert.equal(named.details.model, "fixture/fixture");
			assert.match((await h.launch("Both", { model: "fixture/fixture", set: "codex" })).content[0].text, /INPUT_INVALID: set picks/);

			await h.commands.get("delegate").handler("set nope", h.ctx());
			assert.equal(file().delegate?.modelSet, undefined, "an unknown set is not made active");
			await h.commands.get("delegate").handler("set codex", h.ctx());
			assert.equal(file().delegate.modelSet, "codex");
			api.script("Active set", { text: "ACTIVE" });
			const active = await h.waitLaunch("Active set", { model: undefined });
			assert.equal(active.details.status, "complete", active.content[0].text);
			const report = await h.ctl("models");
			assert.deepEqual(report.details.defaults.approved.map((a: any) => a.role), ["scout", "codex/scout"]);
			assert.match(report.content[0].text, /MODEL SETS: codex; active: codex\./);
			assert.match((await h.ctl("roles")).content[0].text, /^active model set: codex\n/);
			// A role the set does not name still resolves as before: its own list.
			api.script("Picky in a set", { text: "PICKED" });
			assert.equal((await h.waitLaunch("Picky in a set", { role: "picky", model: undefined })).details.model, "fixture/fixture");
			await h.commands.get("delegate").handler("set none", h.ctx());
			assert.equal(file().delegate.modelSet, "");
			settings({});
		});

		await t.test("mode off parks the delegation tools; orchestrator describes itself and refuses the parent's own writes", async () => {
			settings({ mode: "off" });
			const off = await h.launch("Refused while off");
			assert.equal(off.isError, true);
			assert.match(off.content[0].text, /DELEGATION_OFF/);
			api.script("Turn while off", { text: "OFF" });
			await h.runtime.session.prompt("Turn while off");
			assert.deepEqual(toolNames(api.requests.filter(isParent).at(-1)).filter((n) => n.startsWith("delegate")), [], "the model is not offered delegation tools");
			const parked = h.runtime.session.sessionManager.getBranch().findLast((e: any) => e.type === "custom" && e.customType === "pi-delegate.parked") as any;
			assert.deepEqual(parked?.data.tools.sort(), ["delegate", "delegate_ctl"], "what was parked is recorded on the branch, for a restart");
			settings({ mode: "orchestrator" });
			api.script("Write it yourself", { tool: { name: "write", arguments: { path: "orchestrated.txt", content: "x" } } }, { text: "UNDERSTOOD" });
			await h.runtime.session.prompt("Write it yourself");
			const parent = api.requests.filter(isParent);
			assert.match(toolDescription(parent.at(-1), "delegate"), /Delegation mode: orchestrator/);
			assert.deepEqual(toolNames(parent.at(-1)).filter((n) => n.startsWith("delegate")).sort(), ["delegate", "delegate_ctl"], "leaving off brings the parked tools back");
			const refusal = parent.at(-1).messages.findLast((m: any) => m.role === "tool");
			assert.match(text(refusal?.content), /Delegation mode is orchestrator: the main session does not write files/);
			settings({ mode: "opportunistic" });
			api.script("Back to normal", { text: "NORMAL" });
			await h.runtime.session.prompt("Back to normal");
			assert.doesNotMatch(toolDescription(api.requests.filter(isParent).at(-1), "delegate"), /Delegation mode: orchestrator/);
		});

		await t.test("a child that finishes while the parent is mid-run reaches that run at its next model request", async () => {
			settings({});
			const childGate = deferred(), arrived = api.script("Finishes mid-run", { text: "MID-RUN-REPORT", gate: childGate });
			const id = (await h.launch("Finishes mid-run")).details.id;
			await arrived;
			const busy = deferred();
			const parentStart = api.requests.filter(isParent).length;
			// The parent is in a long run: its first response is still streaming when the child settles.
			api.script("Long parent run", { tool: { name: "delegate_ctl", arguments: { action: "roles" } }, gate: busy }, { text: "SAW-THE-REPORT" });
			const turn = h.runtime.session.prompt("Long parent run");
			while (api.requests.filter(isParent).length === parentStart) await new Promise((resolve) => setTimeout(resolve, 10));
			childGate.resolve();
			const run = h.state().runs.get(id);
			while (!run.completion.settled || !h.notices.some((n: any) => n.details?.id === id)) await new Promise((resolve) => setTimeout(resolve, 10));
			busy.resolve();
			await turn;
			const inRun = api.requests.filter(isParent).slice(parentStart);
			assert.equal(inRun.length, 2, "no extra turn: the report rode the run's own next request");
			assert.match(JSON.stringify(inRun[1].messages), new RegExp(id), "the run's next request carries the report");
			const receipts = h.runtime.session.sessionManager.getEntries().filter((e: any) => e.type === "custom_message" && e.details?.id === id);
			assert.equal(receipts.length, 1, "delivered once");
		});

		await t.test("a report the person's abort cleared from Pi's queue is still recorded, without a new turn", async () => {
			const childGate = deferred(), arrived = api.script("Finishes before an abort", { text: "ABORT-REPORT", gate: childGate });
			const id = (await h.launch("Finishes before an abort")).details.id;
			await arrived;
			const parentStart = api.requests.filter(isParent).length;
			api.script("Run that gets aborted", { text: "NEVER-FINISHES", gate: deferred() });
			const turn = h.runtime.session.prompt("Run that gets aborted").catch(() => undefined);
			while (api.requests.filter(isParent).length === parentStart) await new Promise((resolve) => setTimeout(resolve, 10));
			childGate.resolve();
			const run = h.state().runs.get(id);
			while (!run.completion.settled || !h.notices.some((n: any) => n.details?.id === id)) await new Promise((resolve) => setTimeout(resolve, 10));
			// What Esc does: queued messages are cleared, then the run is aborted.
			(h.runtime.session as any).clearQueue();
			await h.runtime.session.abort();
			await turn;
			await h.runtime.session.agent.waitForIdle();
			await new Promise((resolve) => setTimeout(resolve, 50));
			const receipts = h.runtime.session.sessionManager.getEntries().filter((e: any) => e.type === "custom_message" && e.details?.id === id);
			assert.equal(receipts.length, 1, "the report is in the conversation, once");
			assert.equal(api.requests.filter(isParent).length, parentStart + 1, "no turn started after the person stopped the run");
		});
	} finally {
		await h.runtime.dispose();
		await api.close();
	}
});

test("ui inherits worker models at each layer and accepts optional UI overrides", { timeout: 90_000 }, async (t) => {
	const api = await provider();
	const box = sandbox(api.url);
	const modelPath = join(box.agentDir, "models.json");
	const modelConfig = JSON.parse(readFileSync(modelPath, "utf8"));
	const fixtureModel = modelConfig.providers.fixture.models[0];
	modelConfig.providers.fixture.models.push(...["worker-model", "set-worker-model", "ui-model"].map((id) => ({ ...fixtureModel, id, name: id })));
	writeFileSync(modelPath, JSON.stringify(modelConfig));
	mkdirSync(join(box.cwd, ".pi", "agents"), { recursive: true });
	const h = await harness(box, undefined, { tools: ["delegate", "delegate_ctl", "write"] });
	const settingsPath = join(box.agentDir, "pi-delegate.json");
	const catalogAtApproval = ["fixture", "worker-model", "set-worker-model", "ui-model"].map((id) => `fixture/${id}`);
	const approval = (id: string) => ({ spec: `fixture/${id}:off`, approvedAt: Date.now(), cost: { input: 0, output: 0 }, catalogAtApproval });
	const save = (defaults: Record<string, unknown>, modelSet = "") => writeFileSync(settingsPath, JSON.stringify({ delegate: { modelSet }, defaults }));
	const launch = async (task: string, extra: Record<string, unknown> = {}) => {
		api.script(task, { text: "DONE" });
		const result = await h.waitLaunch(task, { role: "ui", model: undefined, ...extra });
		assert.equal(result.details.status, "complete", result.content[0].text);
		return result;
	};
	try {
		await t.test("base defaults try UI then worker and the roles report names the inheritance", async () => {
			save({ approved: { worker: approval("worker-model") } });
			const inherited = await launch("UI base worker");
			assert.equal(inherited.details.model, "fixture/worker-model");
			const roles = await h.ctl("roles");
			assert.match(roles.content[0].text, /ui\s+\[fresh:medium\]\s+default: fixture\/worker-model:off \(via worker\)/);

			save({ approved: { worker: approval("worker-model"), ui: approval("ui-model") } });
			assert.equal((await launch("UI base override")).details.model, "fixture/ui-model");
		});

		await t.test("a set tries its UI entry then its worker entry before base defaults", async () => {
			const base = { worker: approval("worker-model"), ui: approval("ui-model") };
			save({ approved: base, sets: { design: { worker: approval("set-worker-model") } } });
			assert.equal((await launch("UI set worker", { set: "design" })).details.model, "fixture/set-worker-model", "the set worker wins even over a base UI approval");

			save({ approved: base, sets: { design: { worker: approval("set-worker-model"), ui: approval("ui-model") } } });
			assert.equal((await launch("UI set override", { set: "design" })).details.model, "fixture/ui-model");
		});

		await t.test("an explicit launch model beats every approval", async () => {
			save({ approved: { worker: approval("worker-model") }, sets: { design: { worker: approval("set-worker-model"), ui: approval("ui-model") } } }, "design");
			assert.equal((await launch("UI explicit model", { model: "fixture/fixture:off" })).details.model, "fixture/fixture");
		});

		await t.test("with no approvals, UI uses the worker role file's model list", async () => {
			writeFileSync(settingsPath, JSON.stringify({}));
			writeFileSync(join(box.cwd, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: Fixture worker\ntools: read\ncontext: fresh\nmodel: absent/model, fixture/worker-model:off\n---\n\nYou work.\n");
			const inherited = await launch("UI worker role list");
			assert.equal(inherited.details.model, "fixture/worker-model");
			assert.match(inherited.content[0].text, /model picked: fixture\/worker-model:off \(worker role list; skipped absent\/model: no credentials or not in the catalog\)/);
		});
	} finally {
		await h.runtime.dispose();
		await api.close();
	}
});
