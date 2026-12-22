import assert from "node:assert/strict";
import { test } from "node:test";
import type { RequestRecord } from "../src/acp/domain/types.ts";
import {
	ACP_ONLY_FIELDS,
	ACP_SLASHLESS_MODEL_AGENTS,
	acpCapabilities,
	acpRunStatus,
	type AcpRunView,
	type AcpStartInput,
	type AcpTurnView,
	type BackendCapabilities,
	checkCancel,
	checkClose,
	type DelegateBackend,
	FIRST_DELIVERABLE_MAX_MIN,
	firstDeliverableError,
	type DelegateRunView,
	LIFECYCLE_ACTIONS,
	PI_CAPABILITIES,
	type PiStartInput,
	requireAction,
	selectBackend,
	turnView,
	validateStartInput,
	validateSteer,
} from "../src/backend.ts";

const errorOf = (result: { ok: boolean; error?: { code: string; message?: string; field?: string } }) => {
	assert.equal(result.ok, false, "expected a contract error");
	return result.error!;
};

// --- backend selection --------------------------------------------------------------------

test("omitting backend selects pi, the current behavior", () => {
	assert.deepEqual(selectBackend({}), { ok: true, value: "pi" });
	const result = validateStartInput({ role: "scout", task: "look" });
	assert.deepEqual(result, { ok: true, value: { backend: "pi", role: "scout", task: "look" } });
});

test("an unknown backend fails instead of falling back", () => {
	for (const backend of ["ACP", "amp", "", null, 1]) {
		const error = errorOf(validateStartInput({ backend, role: "scout", task: "t", agent: "amp" }));
		assert.equal(error.code, "UNKNOWN_BACKEND");
		assert.equal(error.field, "backend");
	}
});

// --- pi backend --------------------------------------------------------------------------

test("pi rejects every ACP-only field, including when backend is omitted", () => {
	const values = { agent: "amp", sessionId: "T-123", executionEnvironment: "orb", mode: "high" } as const;
	for (const field of ACP_ONLY_FIELDS) {
		for (const backend of ["pi", undefined]) {
			const error = errorOf(validateStartInput({ backend, role: "scout", task: "t", [field]: values[field] }));
			assert.equal(error.code, "FIELD_REQUIRES_ACP");
			assert.equal(error.field, field);
		}
	}
});

test("pi keeps today's fields and requires a role name and a task", () => {
	const ok = validateStartInput({ backend: "pi", role: "worker", task: "do it", model: "openai/gpt-5:high", context: "fresh", cwd: "/repo", timeoutMs: 60_000, reason: "cheap" });
	assert.deepEqual(ok, { ok: true, value: { backend: "pi", role: "worker", task: "do it", model: "openai/gpt-5:high", context: "fresh", cwd: "/repo", timeoutMs: 60_000, reason: "cheap" } });
	const sync = validateStartInput({ backend: "pi", role: "worker", task: "do it", sync: true });
	assert.deepEqual(sync, { ok: false, error: { code: "INPUT_INVALID", message: "delegate always launches in the background; remove sync", field: "sync" } });
	assert.equal(errorOf(validateStartInput({ task: "t" })).field, "role");
	assert.equal(errorOf(validateStartInput({ role: "scout" })).field, "task");
	assert.equal(errorOf(validateStartInput({ role: "scout", task: "t", context: "shared" })).field, "context");
	assert.equal(errorOf(validateStartInput({ role: "scout", task: "t", timeoutMs: -1 })).field, "timeoutMs");
});

test("thinking is a validated Pi-only launch field independent of model", () => {
	assert.deepEqual(validateStartInput({ role: "worker", task: "t", thinking: "low" }),
		{ ok: true, value: { backend: "pi", role: "worker", task: "t", thinking: "low" } });
	for (const thinking of ["default", "large", null, 1]) {
		assert.equal(errorOf(validateStartInput({ role: "worker", task: "t", thinking })).field, "thinking");
	}
	assert.equal(errorOf(validateStartInput({ backend: "process", command: "true", thinking: "low" })).field, "thinking");
	assert.equal(errorOf(validateStartInput({ backend: "acp", agent: "pi", task: "t", thinking: "low" })).code, "FIELD_NOT_ON_ACP");
});

test("work labels are explicit, bounded and Pi-only", () => {
	assert.deepEqual(validateStartInput({ role: "worker", task: "t", work: { mode: "Werkit", role: "Op" } }),
		{ ok: true, value: { backend: "pi", role: "worker", task: "t", work: { mode: "Werkit", role: "Op" } } });
	for (const work of [null, "Op", { role: " " }, { role: "x".repeat(81) }, { role: "\u001b[31mOp" }, { phase: "Verify" }]) {
		assert.equal(errorOf(validateStartInput({ role: "worker", task: "t", work })).field, "work");
	}
	assert.equal(errorOf(validateStartInput({ backend: "acp", agent: "claude", task: "t", work: { role: "Op" } })).field, "work");
	assert.equal(errorOf(validateStartInput({ backend: "process", command: "true", work: { role: "Op" } })).field, "work");
});

test("firstDeliverableMin: positive minutes, at most the cap, before the timeout; pi only", () => {
	assert.deepEqual(validateStartInput({ role: "worker", task: "t", timeoutMs: 60 * 60_000, firstDeliverableMin: 10 }),
		{ ok: true, value: { backend: "pi", role: "worker", task: "t", timeoutMs: 60 * 60_000, firstDeliverableMin: 10 } });
	assert.equal((validateStartInput({ role: "worker", task: "t", firstDeliverableMin: 2.5 }) as any).value.firstDeliverableMin, 2.5, "no timeoutMs: the launch checks the role's budget");
	for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "10", null]) {
		const error = errorOf(validateStartInput({ role: "worker", task: "t", firstDeliverableMin: bad }));
		assert.deepEqual(error, { code: "INPUT_INVALID", message: "firstDeliverableMin must be a positive number of minutes", field: "firstDeliverableMin" });
	}
	assert.equal(errorOf(validateStartInput({ role: "worker", task: "t", firstDeliverableMin: FIRST_DELIVERABLE_MAX_MIN + 1 })).message, `firstDeliverableMin is at most ${FIRST_DELIVERABLE_MAX_MIN} minutes`);
	assert.equal(errorOf(validateStartInput({ role: "worker", task: "t", timeoutMs: 20 * 60_000, firstDeliverableMin: 20 })).message, "firstDeliverableMin (20 min) must be before the timeout (20 min)");
	assert.equal(errorOf(validateStartInput({ role: "worker", task: "t", timeoutMs: 20 * 60_000, firstDeliverableMin: 30 })).field, "firstDeliverableMin");
	assert.equal(firstDeliverableError(19, 20 * 60_000), undefined);
	const acp = errorOf(validateStartInput({ backend: "acp", agent: "amp", task: "t", executionEnvironment: "local", firstDeliverableMin: 5 }));
	assert.deepEqual([acp.code, acp.field], ["FIELD_NOT_ON_ACP", "firstDeliverableMin"]);
});

// --- acp backend -------------------------------------------------------------------------

test("acp create requires an explicit agent and a task, and never defaults to pi", () => {
	const ok = validateStartInput({ backend: "acp", agent: "amp", task: "fix it", role: "writer", model: "gpt-5", cwd: "/repo", executionEnvironment: "local" });
	assert.deepEqual(ok, { ok: true, value: { backend: "acp", origin: "created", agent: "amp", task: "fix it", role: "writer", model: "gpt-5", cwd: "/repo", executionEnvironment: "local" } });
	assert.equal(errorOf(validateStartInput({ backend: "acp", task: "t" })).field, "agent");
	assert.equal(errorOf(validateStartInput({ backend: "acp", agent: "pi" })).field, "task");
});

test("acp rejects pi-only context and pi role names", () => {
	const context = errorOf(validateStartInput({ backend: "acp", agent: "amp", task: "t", context: "fork" }));
	assert.deepEqual([context.code, context.field], ["FIELD_NOT_ON_ACP", "context"]);
	const role = errorOf(validateStartInput({ backend: "acp", agent: "amp", task: "t", role: "scout" }));
	assert.deepEqual([role.code, role.field], ["INPUT_INVALID", "role"]);
});

test("executionEnvironment is local or orb", () => {
	const error = errorOf(validateStartInput({ backend: "acp", agent: "amp", task: "t", executionEnvironment: "cloud" }));
	assert.deepEqual([error.code, error.field], ["INPUT_INVALID", "executionEnvironment"]);
});

test("a new Amp session names local or orb; other agents and opening may omit it", () => {
	const missing = errorOf(validateStartInput({ backend: "acp", agent: "Amp", task: "t" }));
	assert.deepEqual([missing.code, missing.field], ["INPUT_INVALID", "executionEnvironment"]);
	assert.equal(validateStartInput({ backend: "acp", agent: "amp", task: "t", executionEnvironment: "orb" }).ok, true);
	assert.equal(validateStartInput({ backend: "acp", agent: "pi", task: "t" }).ok, true);
	assert.equal(validateStartInput({ backend: "acp", agent: "amp", sessionId: "T-019a" }).ok, true, "opening takes the executor Amp reports");
});

test("the agent name is normalized as the backend starts it: a padded Amp is Amp", () => {
	const padded = errorOf(validateStartInput({ backend: "acp", agent: "amp ", task: "t" }));
	assert.deepEqual([padded.code, padded.field], ["INPUT_INVALID", "executionEnvironment"]);
	const opened = validateStartInput({ backend: "acp", agent: " Amp", sessionId: "T-019a", executionEnvironment: "orb" });
	assert.deepEqual(opened, { ok: true, value: { backend: "acp", origin: "opened", agent: "amp", sessionId: "T-019a", executionEnvironment: "orb" } });
});

test("acp open-existing takes sessionId, keeps native settings and may skip the task", () => {
	const ok = validateStartInput({ backend: "acp", agent: "amp", sessionId: "T-019a", executionEnvironment: "orb" });
	assert.deepEqual(ok, { ok: true, value: { backend: "acp", origin: "opened", agent: "amp", sessionId: "T-019a", executionEnvironment: "orb" } });
	const withTask = validateStartInput({ backend: "acp", agent: "amp", sessionId: "T-019a", task: "next step" });
	assert.equal(withTask.ok && withTask.value.backend === "acp" && withTask.value.origin === "opened" && withTask.value.task, "next step");
	for (const field of ["role", "model"]) {
		const error = errorOf(validateStartInput({ backend: "acp", agent: "amp", sessionId: "T-019a", [field]: field === "role" ? "writer" : "gpt-5" }));
		assert.deepEqual([error.code, error.field], ["OPEN_OVERRIDE_FORBIDDEN", field]);
	}
	const hint = errorOf(validateStartInput({ backend: "acp", agent: "pi", sessionId: "abc", executionEnvironment: "local" }));
	assert.deepEqual([hint.code, hint.field], ["OPEN_OVERRIDE_FORBIDDEN", "executionEnvironment"]);
});

test("mode is Amp's agent mode: created Amp threads only, never with model, never another agent or pi", () => {
	const created = validateStartInput({ backend: "acp", agent: "amp", task: "t", executionEnvironment: "local", mode: "ultra" });
	assert.deepEqual(created, { ok: true, value: { backend: "acp", origin: "created", agent: "amp", task: "t", executionEnvironment: "local", mode: "ultra" } });
	const plugin = validateStartInput({ backend: "acp", agent: " Amp ", task: "t", executionEnvironment: "orb", mode: " Deep Research " });
	assert.equal(plugin.ok && plugin.value.backend === "acp" && plugin.value.origin === "created" && plugin.value.mode, "Deep Research", "a plugin mode, by key or label, passes through");
	for (const agent of ["codex", "pi", "claude"]) {
		for (const extra of [{ task: "t" }, { sessionId: "abc" }]) {
			const error = errorOf(validateStartInput({ backend: "acp", agent, mode: "high", ...extra }));
			assert.deepEqual([error.code, error.field], ["FIELD_REQUIRES_AMP", "mode"], `${agent} ${JSON.stringify(extra)}`);
		}
	}
	const opened = errorOf(validateStartInput({ backend: "acp", agent: "amp", sessionId: "T-019a", mode: "high" }));
	assert.deepEqual([opened.code, opened.field], ["OPEN_OVERRIDE_FORBIDDEN", "mode"], "an opened thread keeps its native mode");
	const both = errorOf(validateStartInput({ backend: "acp", agent: "amp", task: "t", executionEnvironment: "local", mode: "high", model: "low" }));
	assert.deepEqual([both.code, both.field], ["INPUT_INVALID", "mode"], "one field decides the mode");
	for (const mode of ["", "  ", "--dangerously-allow-all", "a\nb", 3]) {
		assert.deepEqual(errorOf(validateStartInput({ backend: "acp", agent: "amp", task: "t", executionEnvironment: "local", mode })).code, "INPUT_INVALID", JSON.stringify(mode));
	}
	const modeled = validateStartInput({ backend: "acp", agent: "amp", task: "t", executionEnvironment: "local", model: "high" });
	assert.equal(modeled.ok && modeled.value.backend === "acp" && modeled.value.origin === "created" && modeled.value.model, "high", "model on Amp keeps working as before");
});

test("agent grants cap at one hour on launch and steer, not on commands", () => {
	const hour = 3_600_000;
	for (const start of [{ backend: "pi" as const, role: "worker" }, { backend: "acp" as const, agent: "pi" }]) {
		assert.equal(validateStartInput({ ...start, task: "work", timeoutMs: hour }).ok, true);
		assert.equal(validateSteer(start, { message: "continue", timeoutMs: hour }).ok, true);
		assert.match(errorOf(validateStartInput({ ...start, task: "work", timeoutMs: hour + 1 })).message ?? "", /delegate_ctl renew/);
		assert.equal(errorOf(validateSteer(start, { message: "continue", timeoutMs: hour + 1 })).field, "timeoutMs");
	}
	assert.equal(validateStartInput({ backend: "process", command: "build", timeoutMs: 2 * hour }).ok, true);
});

// --- capabilities --------------------------------------------------------------------------

test("every capability report covers every lifecycle action for both backends", () => {
	const reports = [PI_CAPABILITIES, acpCapabilities({ origin: "created", agent: "pi" }), acpCapabilities({ origin: "opened", agent: "amp" })];
	for (const report of reports) {
		for (const action of LIFECYCLE_ACTIONS) {
			const capability = report[action];
			assert.equal(typeof capability.supported, "boolean", `${report.backend} ${action}`);
			if (!capability.supported) assert.ok(capability.reason.length > 0, `${report.backend} ${action} needs a reason`);
		}
	}
});

test("unsupported actions fail explicitly with the backend's reason", () => {
	const open = errorOf(requireAction(PI_CAPABILITIES, "open"));
	assert.equal(open.code, "ACTION_UNSUPPORTED");
	assert.equal(errorOf(requireAction(PI_CAPABILITIES, "close")).code, "ACTION_UNSUPPORTED");
	assert.equal(requireAction(PI_CAPABILITIES, "steer").ok, true);
});

test("ACP cancel covers only turns this run started", () => {
	const caps = acpCapabilities({ origin: "opened", agent: "amp" });
	assert.equal(checkCancel(caps, "own").ok, true);
	const foreign = errorOf(checkCancel(caps, "foreign"));
	assert.equal(foreign.code, "ACTION_UNSUPPORTED");
	assert.equal(checkCancel(PI_CAPABILITIES, "own").ok, true);
});

test("close disposes created ACP sessions and only disconnects opened ones", () => {
	const created = acpCapabilities({ origin: "created", agent: "pi" });
	const opened = acpCapabilities({ origin: "opened", agent: "amp" });
	assert.deepEqual(checkClose(created, { discardPersistentState: true }), { ok: true, value: created.close });
	assert.equal(created.close.supported && created.close.effect, "dispose");
	assert.equal(opened.close.supported && opened.close.effect, "disconnect");
	assert.equal(checkClose(opened, {}).ok, true);
	const discard = errorOf(checkClose(opened, { discardPersistentState: true }));
	assert.deepEqual([discard.code, discard.field], ["OPEN_OVERRIDE_FORBIDDEN", "discardPersistentState"]);
	assert.equal(errorOf(checkClose(PI_CAPABILITIES, {})).code, "ACTION_UNSUPPORTED");
});

test("steer validation follows the run's backend and origin", () => {
	assert.deepEqual(validateSteer({ backend: "pi" }, { message: "go", restart: true, model: "a/b" }), { ok: true, value: { message: "go", restart: true, model: "a/b" } });
	assert.equal(errorOf(validateSteer({ backend: "acp", origin: "created" }, { message: "go", restart: true })).code, "FIELD_NOT_ON_ACP");
	assert.equal(validateSteer({ backend: "acp", origin: "created" }, { message: "go", model: "gpt-5" }).ok, true);
	assert.equal(errorOf(validateSteer({ backend: "acp", origin: "opened" }, { message: "go", model: "gpt-5" })).code, "OPEN_OVERRIDE_FORBIDDEN");
	assert.equal(errorOf(validateSteer({ backend: "pi" }, {})).field, "message");
});

test("a pi provider/id as an ACP model fails on agents whose own IDs have no slash; others pass it through", () => {
	assert.deepEqual([...ACP_SLASHLESS_MODEL_AGENTS], ["claude", "codex", "amp"]);
	const create = (agent: string, model: string) => validateStartInput({ backend: "acp", agent, task: "t", model, ...(agent === "amp" ? { executionEnvironment: "local" } : {}) });
	for (const agent of ["claude", "codex", "amp", " Codex "]) {
		const error = errorOf(create(agent, "anthropic/claude-sonnet-5"));
		assert.deepEqual([error.code, error.field], ["INPUT_INVALID", "model"], agent);
		assert.equal(error.message, "`model` on acp is the agent's own model ID (see delegate_ctl status); `anthropic/claude-sonnet-5` looks like a pi provider/id — use backend pi for pi offerings");
		const steer = errorOf(validateSteer({ backend: "acp", origin: "created", agent }, { message: "go", model: "openai/gpt-5.5" }));
		assert.deepEqual([steer.code, steer.field], ["INPUT_INVALID", "model"], `${agent} steer`);
	}
	// The agents' own IDs: Claude aliases, Codex model[effort], Amp modes.
	for (const [agent, model] of [["claude", "opus"], ["claude", "sonnet[1m]"], ["codex", "gpt-5.5"], ["codex", "gpt-5.5[high]"], ["amp", "high"]] as const) {
		assert.equal(create(agent, model).ok, true, `${agent} ${model}`);
		assert.equal(validateSteer({ backend: "acp", origin: "created", agent }, { message: "go", model }).ok, true, `${agent} steer ${model}`);
	}
	// pi-acp advertises pi's provider/id; OpenCode provider/model; an unverified agent is passed through.
	for (const agent of ["pi", "opencode", "kilocode", "gemini", "fixture"]) {
		assert.equal(create(agent, "anthropic/claude-sonnet-5").ok, true, agent);
		assert.equal(validateSteer({ backend: "acp", origin: "created", agent }, { message: "go", model: "anthropic/claude-sonnet-5" }).ok, true, `${agent} steer`);
	}
	// pi keeps its provider/id; a steer that does not name the agent is not checked; opened still refuses model first.
	assert.equal(validateStartInput({ backend: "pi", role: "worker", task: "t", model: "anthropic/claude-sonnet-5:high" }).ok, true);
	assert.equal(validateSteer({ backend: "pi" }, { message: "go", model: "anthropic/claude-sonnet-5" }).ok, true);
	assert.equal(validateSteer({ backend: "acp", origin: "created" }, { message: "go", model: "a/b" }).ok, true);
	assert.equal(errorOf(validateSteer({ backend: "acp", origin: "opened", agent: "codex" }, { message: "go", model: "a/b" })).code, "OPEN_OVERRIDE_FORBIDDEN");
});

// --- result shape: identities and outcomes stay distinct ----------------------------------

const request = (over: Partial<RequestRecord>): RequestRecord => ({
	id: "req_1", workerName: "w-amp", status: "running", startedAt: "2026-09-30T10:00:00.000Z",
	output: "", truncated: false, eventPath: "/state/req_1.ndjson", ...over,
});

test("a turn with no recorded delivery is unknown, never accepted", () => {
	assert.equal(turnView(request({})).delivery, "unknown");
	assert.equal(turnView(request({ delivery: "accepted" })).delivery, "accepted");
	const done = turnView(request({ id: "req_2", status: "completed", delivery: "accepted", providerOutcome: "completed", finishedAt: "2026-09-30T10:01:00.000Z", truncated: true }));
	assert.deepEqual(done, { requestId: "req_2", delivery: "accepted", status: "completed", providerOutcome: "completed", startedAt: "2026-09-30T10:00:00.000Z", finishedAt: "2026-09-30T10:01:00.000Z", truncated: true });
	assert.equal("workerName" in done || "eventPath" in done || "output" in done, false, "Coordinator internals stay out of the view");
});

test("accepted is not finished: run status follows the latest turn's status, not its delivery", () => {
	assert.equal(acpRunStatus([]), "idle");
	assert.equal(acpRunStatus([turnView(request({ delivery: "accepted" }))]), "running");
	assert.equal(acpRunStatus([turnView(request({ status: "completed", delivery: "accepted" })), turnView(request({ id: "req_2", delivery: "accepted" }))]), "running");
	const statuses = { completed: "complete", cancelled: "cancelled", timed_out: "timeout", failed: "error" } as const;
	for (const [status, run] of Object.entries(statuses)) {
		assert.equal(acpRunStatus([turnView(request({ status: status as RequestRecord["status"], delivery: "unknown" }))]), run);
	}
});

test("an ACP run view keeps run ID, request IDs, native ID, delivery and outcome apart", () => {
	const turns: AcpTurnView[] = [
		turnView(request({ id: "req_a", status: "completed", delivery: "accepted", providerOutcome: "completed" })),
		turnView(request({ id: "req_b", status: "failed", delivery: "unknown", failure: { code: "TRANSPORT", message: "lost", retryable: false } })),
	];
	const view: AcpRunView = {
		backend: "acp", id: "amp-7f3a", status: acpRunStatus(turns), task: "fix it", cwd: "/repo",
		startedAt: 1, session: {
			agent: "amp", origin: "opened", worker: "w-amp", nativeSessionId: "T-019a", executionEnvironment: "orb",
			handle: { runtimeSessionName: "pi-strings:w-amp", agentSessionId: "T-019a", acpxRecordId: "rec_1" },
		},
		turns, output: "", truncated: false, capabilities: acpCapabilities({ origin: "opened", agent: "amp" }),
	};
	const ids = [view.id, ...view.turns.map((t) => t.requestId), view.session.nativeSessionId];
	assert.equal(new Set(ids).size, ids.length);
	assert.deepEqual(view.turns.map((t) => [t.requestId, t.delivery, t.status, t.providerOutcome]), [
		["req_a", "accepted", "completed", "completed"],
		["req_b", "unknown", "failed", undefined],
	]);
	assert.equal(view.status, "error");
});

// --- compile-time pins (checked by `npm run typecheck`, inert at runtime) -----------------

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const pins: [
	Equals<AcpTurnView["delivery"], "accepted" | "unknown">,
	Equals<DelegateRunView["backend"], "pi" | "acp" | "process">,
	Equals<AcpStartInput["origin"], "created" | "opened">,
	Equals<keyof BackendCapabilities, "backend" | (typeof LIFECYCLE_ACTIONS)[number]>,
	Equals<Parameters<DelegateBackend<"pi">["start"]>[0], PiStartInput>,
	Equals<Parameters<DelegateBackend<"acp">["start"]>[0], AcpStartInput>,
	Equals<Awaited<ReturnType<DelegateBackend<"acp">["result"]>>, AcpRunView>,
] = [true, true, true, true, true, true, true];

test("compile-time pins hold", () => {
	assert.ok(pins.every(Boolean));
	// @ts-expect-error agent is ACP-only: a pi input cannot carry it.
	const piWithAgent: PiStartInput = { backend: "pi", role: "scout", task: "t", agent: "amp" };
	// @ts-expect-error opening keeps native settings: an open input has no model.
	const openWithModel: AcpStartInput = { backend: "acp", origin: "opened", agent: "amp", sessionId: "T-1", model: "gpt-5" };
	// @ts-expect-error a created ACP run needs a task.
	const createWithoutTask: AcpStartInput = { backend: "acp", origin: "created", agent: "amp" };
	assert.ok(piWithAgent && openWithModel && createWithoutTask);
});
