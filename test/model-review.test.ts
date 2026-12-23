import "./setup.ts";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { modelTerms, reviewCatalog, reviewDefault } from "../src/model-review.ts";
import { availableModels } from "../src/registry.ts";
import { harness, provider, sandbox } from "./fixture.ts";

const now = Date.parse("2026-11-21T00:00:00Z");
const catalog = (...rows: any[]) => ({ byId: new Map(rows.map((row) => [row.id, row])) });

test("a new minor version is mentioned, a major one blocks unless a set is selected; keeping the current default acknowledges the reviewed candidates", () => {
	const current = { provider: "fixture", id: "agent-1.9-mini", cost: { input: 1, output: 2 } };
	const candidates = [current, ...["agent-1.10-mini", "agent-9.0", "agent-9.0-mini-preview", "agent-9.0-mini:free", "agent-1.8-mini"].map(id => ({ ...current, id })),
		{ ...current, provider: "other", id: "agent-9.0-mini" }];
	const approval = { spec: "fixture/agent-1.9-mini:off", approvedAt: now - 40 * 86400_000, cost: { input: 1, output: 2 } };
	const reviewed = reviewDefault(approval, candidates.toReversed(), undefined, now);
	assert.deepEqual(reviewed.blockers, []);
	assert.match(reviewed.mentions[0], /new upgrade candidate: fixture\/agent-1\.10-mini/);
	assert.match(reviewed.notices[0], /40d old/);
	assert.equal(reviewed.upgrade?.offering.id, "agent-1.10-mini");
	const keep = { ...approval, catalogAtApproval: reviewCatalog(candidates) };
	assert.deepEqual(reviewDefault(keep, candidates, undefined, now).blockers, []);
	assert.deepEqual(reviewDefault(keep, candidates, undefined, now).mentions, []);
	const withMajor = [...candidates, { ...current, id: "agent-2.0-mini" }];
	assert.match(reviewDefault(keep, withMajor, undefined, now).blockers[0], /agent-2\.0-mini/);
	const inSet = reviewDefault(keep, withMajor, undefined, now, true);
	assert.deepEqual(inSet.blockers, []);
	assert.match(inSet.mentions[0], /agent-2\.0-mini/);
	assert.equal(reviewDefault(approval, candidates.filter(m => m.id !== "agent-1.10-mini"), undefined, now).upgrade, undefined);
});

test("a price rise above 10% blocks even in a set; one of 10% or less is mentioned; free to paid always blocks", () => {
	const at = (input: number) => [{ provider: "fixture", id: "agent-1", cost: { input, output: 10 } }];
	const review = (from: number, to: number, set: boolean) => reviewDefault({ spec: "fixture/agent-1", approvedAt: now, cost: { input: from, output: 10 }, costSource: "registry" }, at(to), undefined, now, set);
	for (const set of [false, true]) {
		assert.match(review(2, 2.21, set).blockers[0]!, /price increased/);
		for (const to of [2.01, 2.2]) {
			assert.deepEqual(review(2, to, set).blockers, []);
			assert.match(review(2, to, set).mentions[0]!, /price increased/);
		}
		assert.match(review(0, 0.01, set).blockers[0]!, /price increased/, "any rise from free");
	}
});

test("five new usable IDs are advisory before, at, and after a week; duplicate routes, classifiers, and batch models do not count", () => {
	const current = { provider: "fixture", id: "approved", cost: { input: 1, output: 2 } };
	const approval = { spec: "fixture/approved", approvedAt: now - 7 * 86400_000, catalogAtApproval: ["fixture/approved", "another/known"] };
	const unrelated = Array.from({ length: 5 }, (_, i) => ({ ...current, id: `unrelated-${i}` }));
	const available = [current, { provider: "fixture", id: "known" }, { provider: "another", id: "unrelated-0" },
		{ provider: "fixture", id: "classifier", type: "classifier" }, { provider: "fixture", id: "scheduled:batch" }, ...unrelated.slice(0, 4)];
	assert.doesNotMatch(reviewDefault(approval, available, undefined, now).notices.join(" "), /new models/);
	for (const days of [6, 7, 40]) {
		const review = reviewDefault(approval, [...available, unrelated[4]!], undefined, approval.approvedAt + days * 86400_000);
		assert.deepEqual(review.blockers, [], `catalog growth at ${days} days must not interrupt work`);
		assert.match(review.notices.join(" "), /5 new models since this role's last review/);
	}
	const upgrade = reviewDefault({ ...approval, spec: "fixture/agent-1", approvedAt: now }, [{ ...current, id: "agent-1" }, { ...current, id: "agent-2" }], undefined, now);
	assert.match(upgrade.blockers[0], /new upgrade candidate: fixture\/agent-2/, "a direct upgrade still blocks within the week");
});

test("OpenRouter price verification ignores window transitions, rejects material increases and never treats failed data as current", () => {
	const model = { provider: "openrouter", id: "vendor/agent-1.2", cost: { input: 100, output: 200 } };
	const overrides = [{ utc_start: 100, utc_end: 200, prompt: "0.000001", completion: "0.000002" },
		{ min_prompt_tokens: 262144, prompt: "0.1", completion: "0.1" }];
	const rates = (prompt: string, completion: string, expiration_date?: string) => catalog({ id: model.id, pricing: { prompt, completion, overrides }, expiration_date });
	const approval = { spec: "openrouter/vendor/agent-1.2", approvedAt: now, ...modelTerms(model, rates("0.0000005", "0.000001")) };
	assert.deepEqual(approval.cost, { input: 1, output: 2 });
	assert.equal(approval.costSource, "openrouter");
	const verify = (live: ReturnType<typeof catalog> & { error?: string }) => reviewDefault(approval, [model], live, now);
	assert.deepEqual(verify(rates("0.000001", "0.000002")).blockers, []);
	assert.deepEqual(verify(rates("0.000001", "0.00000219")).blockers, []);
	assert.match(verify(rates("0.000001", "0.0000022")).mentions[0]!, /price increased/);
	assert.match(verify(rates("0.000001", "0.000003")).blockers[0]!, /price increased/);
	assert.deepEqual(verify(rates("0.000001", "0.000002", "2026-11-20")).blockers, [], "retirement does not trigger model review");
	assert.deepEqual(verify(catalog()).blockers, [], "an absent live listing is not catalog growth or a price rise");
	const failed = verify({ ...rates("0.000002", "0.000003"), error: "offline" });
	assert.deepEqual(failed.blockers, []);
	assert.match(failed.notices[0], /unverified/);
});

test("Pi launches approved defaults and named sets despite catalog growth and minor upgrades; major price increases still block", { timeout: 30_000 }, async (t) => {
	const api = await provider(), box = sandbox(api.url);
	const modelFile = join(box.agentDir, "models.json"), settings = join(box.agentDir, "pi-delegate.json");
	const config = JSON.parse(readFileSync(modelFile, "utf8"));
	const model = config.providers.fixture.models[0];
	const oldId = "fixture/agent-1.9-mini", nextId = "fixture/agent-1.10-mini";
	config.providers.openrouter = { ...config.providers.fixture, models: [oldId, nextId].map(id => ({ ...model, id, name: id })) };
	const growthIds = ["catalog-a", "catalog-b", "catalog-c", "catalog-d", "catalog-e"];
	config.providers.fixture.models.push(...growthIds.map(id => ({ ...model, id, name: id })));
	writeFileSync(modelFile, JSON.stringify(config));
	const details = { spec: `openrouter/${oldId}:off`, cost: { input: 0.5, output: 3 }, approvedAt: Date.now() - 8 * 86400_000 };
	// Old approvals share a baseline until they are reapproved. It must survive another role's approval.
	const approved = { scout: details, reviewer: { ...details, spec: "fixture/fixture:off" } };
	const payload = { data: [oldId, nextId, "fixture/agent-2.0-mini"].map((id, i) => ({ id, pricing: { prompt: i ? "0.000002" : "0.000001", completion: "0.000003" },
		benchmarks: { artificial_analysis: { intelligence_index: 45 + i } } })) };
	const nativeFetch = globalThis.fetch;
	const catalogFetch: typeof globalThis.fetch = (input, init) => String(input) === "https://openrouter.ai/api/v1/models" ? Promise.resolve(Response.json(payload)) : nativeFetch(input, init);
	const fetch = t.mock.method(globalThis, "fetch", catalogFetch);
	const h = await harness(box);
	try {
		delete process.env.PI_OFFLINE; // The fixture still routes model work to loopback; the public catalog is intercepted.
		const added = new Set([`openrouter/${nextId}`, ...growthIds.map(id => `fixture/${id}`)]);
		const catalogAtApproval = reviewCatalog(availableModels(h.ctx())).filter(key => !added.has(key));
		const sets = { night: { scout: { ...approved.reviewer, catalogAtApproval }, reviewer: { ...details, cost: { input: 1, output: 3 }, catalogAtApproval } } };
		writeFileSync(settings, JSON.stringify({ defaults: { approved, catalogAtApproval, sets } }));
		const refused = await h.launch("Do not start on changed terms", { model: undefined });
		assert.match(refused.content[0].text, /MODEL_REVIEW_REQUIRED.*price increased.*Nothing started/);
		assert.equal(h.state().runs.size, 0);
		for (const choice of [{ role: "reviewer" }, { role: "scout", set: "night" }]) {
			api.script("Continue overnight", { text: "DONE" });
			const result = await h.waitLaunch("Continue overnight", { ...choice, model: undefined });
			assert.equal(result.details.status, "complete", result.content[0].text);
			assert.equal(result.details.model, "fixture/fixture");
		}
		// A minor upgrade: the child starts, and the reply says so once.
		for (const noted of [true, false]) {
			api.script("Minor upgrade", { text: "DONE" });
			const started = await h.launch("Minor upgrade", { role: "reviewer", set: "night", model: undefined });
			assert.equal(/Model note \(not blocking.*new upgrade candidate: openrouter\/fixture\/agent-1\.10-mini.*If they are present/.test(started.content[0].text), noted, started.content[0].text);
			assert.equal((await h.ctl("wait", started.details.id)).details.model, `openrouter/${oldId}`);
		}
		assert.doesNotMatch(refused.content[0].text, /new models/);
		assert.equal(fetch.mock.calls.filter(c => String(c.arguments[0]).endsWith("/api/v1/models")).length, 1, "launch checked the catalog without a prior models call");

		const report = await h.ctl("models");
		assert.match(report.content[0].text, /scout: .*price increased/);
		assert.match(report.content[0].text, /NOTICES \(non-blocking\):[\s\S]*reviewer: 6 new models/);
		assert.doesNotMatch(report.details.defaults.drift.join(" "), /new models/);
		assert.deepEqual(report.details.defaults.newModelIds["night/scout"], [...growthIds, nextId]);
		assert.deepEqual(report.details.defaults.newModelIds.reviewer, [...growthIds, nextId]);
		assert.match(report.details.defaults.upgrades[0], /scout: openrouter\/fixture\/agent-1\.10-mini.*candidate \$2\/3\/M.*AA.*46/);
		assert.doesNotMatch(report.details.defaults.upgrades.join(" "), /agent-2\.0|irrelevant/);

		api.script("Try the successor once", { text: "TRIED" });
		assert.equal((await h.waitLaunch("Try the successor once", { model: `openrouter/${nextId}:off` })).details.model, `openrouter/${nextId}`);
		assert.equal(JSON.parse(readFileSync(settings, "utf8")).defaults.approved.scout.spec, `openrouter/${oldId}:off`);

		const other = await h.ctl("approve", undefined, { role: "reviewer", model: "fixture/fixture", message: "Separate role" });
		assert.match(other.content[0].text, /saved as default/);
		const afterOther = (await h.ctl("models")).details.defaults;
		assert.deepEqual(afterOther.upgrades, report.details.defaults.upgrades, "another role's approval cannot erase the candidate");
		assert.ok(afterOther.notices.some((n: string) => n.startsWith("scout: 6 new models")), "another role's approval cannot erase catalog notices");
		assert.ok(afterOther.notices.every((n: string) => !n.startsWith("reviewer:")));
		const agreed = await h.ctl("approve", undefined, { role: "scout", model: `openrouter/${oldId}:off`, message: "Keep current after reviewing candidates and new rates" });
		assert.match(agreed.content[0].text, /saved as default/);
		const saved = JSON.parse(readFileSync(settings, "utf8")).defaults.approved.scout;
		assert.equal(saved.costSource, "openrouter");
		assert.deepEqual(saved.cost, { input: 1, output: 3 });
		assert.ok(saved.catalogAtApproval.includes(`openrouter/${nextId}`));
		assert.deepEqual((await h.ctl("models")).details.defaults.drift, []);
		api.script("Launch after reapproval", { text: "LAUNCHED" });
		const launched = await h.waitLaunch("Launch after reapproval", { model: undefined });
		assert.equal(launched.details.status, "complete", launched.content[0].text);
		assert.equal(launched.details.model, `openrouter/${oldId}`, "the visible upgrade did not replace the default");
	} finally {
		process.env.PI_OFFLINE = "1";
		await h.runtime.dispose();
		await api.close();
		rmSync(box.root, { recursive: true, force: true });
	}
});
