import assert from "node:assert/strict";
import { test } from "node:test";
import { firedPrompt } from "../src/spur/logic.ts";
import { Scheduler, DEFAULT_MAX_RUNS, HARD_MAX_RUNS, exhausted } from "../src/spur/scheduler.ts";

test("every job pauses at its run limit; resume grants a fresh allowance", () => {
	const s = new Scheduler();
	s.apply({ action: "set", id: "job", schedule: "1s", prompt: "Do work" }, 0);
	assert.equal(s.state.jobs[0]!.origin, "user");
	let now = 0;
	const fire = () => { now += 1000; s.tick(now); const job = s.admit(now); s.settle(now, false); return job; };
	for (let i = 1; i < DEFAULT_MAX_RUNS; i++) assert.equal(fire()?.enabled, true);
	assert.equal(fire()?.enabled, false);
	assert.equal(fire(), undefined);
	s.apply({ action: "set", id: "job", prompt: "Updated" }, now);
	assert.equal(s.state.jobs[0]!.runs, DEFAULT_MAX_RUNS, "an update does not reset the count");
	assert.equal(fire(), undefined);
	s.apply({ action: "resume", id: "job" }, now);
	assert.equal(fire()?.runs, 1);
});

test("a job is finished for good at the hard limit", () => {
	const s = new Scheduler();
	assert.throws(() => s.apply({ action: "set", id: "job", schedule: "1s", prompt: "x", maxRuns: HARD_MAX_RUNS + 1 }, 0));
	s.apply({ action: "set", id: "job", schedule: "1s", prompt: "x", maxRuns: 40 }, 0, "agent");
	let now = 0, fired = 0;
	for (;;) {
		now += 1000; s.tick(now);
		const job = s.admit(now);
		if (!job) { if (exhausted(s.state.jobs[0]!)) break; s.apply({ action: "resume", id: "job" }, now); continue; }
		fired++; s.settle(now, false);
	}
	assert.equal(fired, HARD_MAX_RUNS);
	assert.throws(() => s.apply({ action: "resume", id: "job" }, now), /hard limit of 100 fires/);
	assert.throws(() => s.apply({ action: "run", id: "job" }, now), /create a new job under a new ID/);
	s.apply({ action: "set", id: "job", schedule: "1s", prompt: "y", maxRuns: 100 }, now);
	s.tick(now + 5000);
	assert.equal(s.admit(now + 5000), undefined);
});

test("fire notes name the creator, count fires, and announce the limits", () => {
	const s = new Scheduler();
	s.apply({ action: "set", id: "beat", schedule: "20m", prompt: "Check build", maxRuns: 2 }, 0, "agent");
	s.apply({ action: "set", id: "mine", schedule: "0 9 * * *", prompt: "Daily" }, 0);
	s.apply({ action: "set", id: "wake", schedule: "+5m", prompt: "Check once" }, 0, "agent");
	const fire = (id: string) => { s.apply({ action: "run", id }, 0); const text = firedPrompt(s.admit(0)!); s.settle(0, false); return text; };
	const beat = fire("beat");
	assert.ok(beat.startsWith("[spur job beat]\nCheck build\n\n[spur: repeating job you created, Every 20 minutes, fire 1 of 2."));
	assert.ok(beat.includes('{"action":"remove","id":"beat"}') && !beat.includes("Run limit reached"));
	const mine = fire("mine");
	assert.ok(mine.includes("repeating job the user created") && mine.includes("fire 1 of 25") && mine.includes("ask the user") && !mine.includes('"remove"'));
	assert.equal(fire("wake"), "[spur job wake]\nCheck once");
	assert.ok(fire("beat").includes("Run limit reached (2 fires): this job is now paused."));
	const last = new Scheduler();
	last.restore({ version: 1, paused: false, jobs: [{ id: "end", prompt: "Poll", timing: { kind: "interval", milliseconds: 1000 }, nextAt: 0, enabled: true, phase: { kind: "pending", since: 0 }, origin: "agent", runs: 3, totalRuns: 99 }] });
	assert.ok(firedPrompt(last.admit(0)!).endsWith("fire 4 of 25 (100 of 100 in total). Do the work above first. Spur's hard limit reached (100 fires in total): this job is finished and cannot be resumed. If the work truly needs more fires, create a new spur job under a new ID; otherwise remove this one.]"));
	const legacy = new Scheduler();
	legacy.restore({ version: 1, paused: false, jobs: [{ id: "old", prompt: "Inspect", timing: { kind: "interval", milliseconds: 1000 }, nextAt: 0, enabled: true, phase: { kind: "pending", since: 0 } }] });
	assert.ok(firedPrompt(legacy.admit(0)!).includes("if you created this job"));
});
