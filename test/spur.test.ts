import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firedPrompt, installSpur, setSummary } from "../src/spur/logic.ts";
import { ActivityCoordinator } from "../src/ui/activity.ts";
import { pollFile } from "../src/spur/watch.ts";
import { ProcessBackend } from "../src/process-backend.ts";
import { Scheduler, DEFAULT_MAX_RUNS, HARD_MAX_RUNS, exhausted } from "../src/spur/scheduler.ts";

test("finished watchers leave the list, including ones saved before they were removed", () => {
	const watchJob = (id: string, extra: object) => ({ id, prompt: "watch", timing: { kind: "watch", target: "out.log", file: "/tmp/out.log", until: "exists", from: "now", idleSeconds: 60, deadline: 10_000, intervalSeconds: 10 }, nextAt: null, enabled: true, phase: { kind: "idle" }, ...extra });
	const s = new Scheduler();
	s.restore({ version: 1, paused: false, jobs: [
		watchJob("reported", { report: "done", lastRun: { startedAt: 1, endedAt: 2, aborted: false } }),
		watchJob("retired", { retired: "its process ended (cancelled, exit 0)" }),
		watchJob("queued", { report: "done", phase: { kind: "pending", since: 3 } }),
		watchJob("watching", {}),
	] });
	assert.deepEqual(s.state.jobs.map(job => job.id), ["queued", "watching"], "a report still waiting to be posted stays");
	assert.equal(s.admit(4)?.id, "queued");
	s.settle(5, false);
	assert.deepEqual(s.state.jobs.map(job => job.id), ["watching"], "posting its report removes the watcher");
	assert.equal(s.retire("watching"), true);
	assert.deepEqual(s.state.jobs, [], "a watcher whose process ended is removed");
});

test("a one-time job leaves the list once it has run or its time has passed", () => {
	const s = new Scheduler();
	s.apply({ action: "set", id: "ran", schedule: "+1s", prompt: "c" }, 0, "agent");
	s.apply({ action: "set", id: "later", schedule: "+1h", prompt: "c" }, 0, "agent");
	s.tick(2000);
	assert.equal(s.admit(2000)?.id, "ran");
	s.settle(3000, false);
	assert.deepEqual(s.state.jobs.map(job => job.id), ["later"], "a one-time job is removed after its run");

	s.apply({ action: "pause", id: "later" }, 3000);
	s.apply({ action: "resume", id: "later" }, 2 * 3_600_000);
	assert.deepEqual(s.state.jobs, [], "a one-time job whose time passed while paused is removed on resume");

	const once = (id: string, extra: object) => ({ id, prompt: "c", timing: { kind: "once", at: 1000 }, nextAt: null, enabled: true, phase: { kind: "idle" }, ...extra });
	const restored = new Scheduler();
	restored.restore({ version: 1, paused: false, jobs: [
		once("old-ran", { lastRun: { startedAt: 1000, endedAt: 2000, aborted: false } }),
		once("old-queued", { phase: { kind: "pending", since: 1000 } }),
		once("old-uncertain", { phase: { kind: "uncertain", startedAt: 1000, reason: "r" } }),
		once("future", { timing: { kind: "once", at: 9e12 }, nextAt: 9e12 }),
		{ id: "repeat", prompt: "c", timing: { kind: "interval", milliseconds: 60_000 }, nextAt: null, enabled: false, phase: { kind: "idle" } },
	] });
	assert.deepEqual(restored.state.jobs.map(job => job.id), ["old-queued", "old-uncertain", "future", "repeat"], "only finished one-time jobs are dropped");
});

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
	assert.throws(() => s.apply({ action: "resume", id: "job" }, now), /has run 100 times, the most a job runs/);
	assert.throws(() => s.apply({ action: "run", id: "job" }, now), /set a new one/);
	s.apply({ action: "set", id: "job", schedule: "1s", prompt: "y", maxRuns: 100 }, now);
	s.tick(now + 5000);
	assert.equal(s.admit(now + 5000), undefined);
});

test("a run posts Chonk's message, with the run, the cancel call, and what became of the job at a limit", () => {
	const s = new Scheduler();
	s.apply({ action: "set", id: "job_beat", schedule: "20m", prompt: "Check build", maxRuns: 2 }, 0, "agent");
	s.apply({ action: "set", id: "job_mine", schedule: "0 9 * * *", prompt: "Daily" }, 0);
	s.apply({ action: "set", id: "job_wake", schedule: "+5m", prompt: "Check once" }, 0, "agent");
	const fire = (id: string) => { s.apply({ action: "run", id }, 0); const text = firedPrompt(s.admit(0)!); s.settle(0, false); return text; };
	assert.equal(fire("job_beat"), '[check-in job_beat] Check build · again in 20 min\n\n[Run 1 of 2. Do what the note asks first. Then, if its purpose is met, blocked, or no longer useful, cancel it: checkin {"action":"cancel","id":"job_beat"}.]');
	assert.equal(fire("job_mine"), "[cron job_mine] Daily\n\n[Run 1 of 25. Do what the note asks first. Do not cancel or pause it yourself: the user made it. If it seems no longer needed, ask them.]");
	assert.equal(fire("job_wake"), "[check-in job_wake] Check once");
	assert.equal(fire("job_beat"), "[check-in job_beat] Check build\n\n[Run 2 of 2, its run limit: this job is now paused. Do what the note asks. Do not resume it on your own: if it is still needed, tell the user, who can resume it for 2 more runs.]");
	const last = new Scheduler();
	last.restore({ version: 1, paused: false, jobs: [{ id: "job_end", prompt: "Poll", timing: { kind: "cron", expression: "*/10 * * * * *" }, nextAt: 0, enabled: true, phase: { kind: "pending", since: 0 }, origin: "agent", runs: 3, totalRuns: 99 }] });
	assert.equal(firedPrompt(last.admit(0)!), "[cron job_end] Poll\n\n[Run 100 of 100, the most a job runs: this job has ended. Do what the note asks. If the work truly still needs it, set a new one.]");
	const legacy = new Scheduler();
	legacy.restore({ version: 1, paused: false, jobs: [{ id: "old", prompt: "Inspect", timing: { kind: "interval", milliseconds: 1000 }, nextAt: 0, enabled: true, phase: { kind: "pending", since: 0 } }] });
	assert.ok(firedPrompt(legacy.admit(0)!).includes("if you made this job"));
	// A saved six-field cron still loads (above); a new one is refused.
	assert.throws(() => s.apply({ action: "set", id: "job_sec", schedule: "*/10 * * * * *", prompt: "x" }, 0), /5 fields/);
});

test("checkin and cron: generated ids, set with an id changes the job, the six actions, and a run's message", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pd-spur-"));
	const tools = new Map<string, { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[] }> }>();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const sent: string[] = [];
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
		registerCommand: () => {},
		appendEntry: () => {},
		sendMessage: (message: { content: string }) => sent.push(message.content),
	};
	const ctx = {
		sessionManager: { getBranch: () => [], getSessionId: () => "s1", getSessionFile: () => undefined, getCwd: () => dir, getSessionDir: () => dir },
		ui: { notify: () => {} },
		isIdle: () => true,
		hasPendingMessages: () => false,
	};
	const activity = new ActivityCoordinator();
	installSpur(pi as never, activity);
	handlers.get("session_start")!({}, ctx);
	try {
		assert.deepEqual([...tools.keys()], ["checkin", "watch", "cron"]);
		const call = async (tool: string, params: Record<string, unknown>) => (await tools.get(tool)!.execute("t", params)).content[0]!.text;
		const made = await call("checkin", { action: "set", minutes: 30, everyMinutes: 20, note: "poll the build" });
		const id = /^(job_[0-9a-f]{12}) set \(Every 20 minutes\)\. It REPEATS until cancelled, at most 25 runs before it pauses/.exec(made)?.[1];
		assert.ok(id, made);
		assert.match(made, new RegExp(`${id} checkin: Every 20 minutes · run 0 of 25 · idle · next .* · made by you · poll the build`));
		// `minutes` with `everyMinutes` is the first run; set with the id changes the job in place.
		const changed = await call("checkin", { action: "set", id, note: "poll the deploy", maxRuns: 5 });
		assert.match(changed, new RegExp(`^changed ${id}\\n\\nScheduling: on\\n${id} checkin: Every 20 minutes · run 0 of 5 .* · poll the deploy`));
		assert.equal((changed.match(/job_/g) ?? []).length, 2, "one job, named twice");
		await assert.rejects(call("cron", { action: "set", id, note: "x" }), /is a checkin: change it with the checkin tool/);
		await assert.rejects(call("checkin", { action: "set", id: "job_nope", note: "x" }), /no job job_nope/);
		await assert.rejects(call("checkin", { action: "set", note: "x" }), /set needs a note and minutes, everyMinutes or at/);
		await assert.rejects(call("checkin", { action: "set", at: "2020-01-01T00:00:00Z", note: "x" }), /in the past/);
		await assert.rejects(call("cron", { action: "set", cron: "*/10 * * * * *", note: "x" }), /5 fields/);
		const cron = await call("cron", { action: "set", cron: "0 9 * * *", timezone: "Asia/Tokyo", note: "tokyo morning" });
		assert.match(cron, /^job_[0-9a-f]{12} set \(Cron 0 9 \* \* \* · Asia\/Tokyo\)\. It REPEATS/);
		const once = await call("checkin", { action: "set", minutes: 5, note: "one look" });
		assert.match(once, /^job_[0-9a-f]{12} set \(Once at [^)]*\)\.\n/);
		// run: the message a run posts, sent when Pi is idle.
		assert.match(await call("checkin", { action: "run", id }), new RegExp(`^${id} runs once when Pi is idle`));
		const until = Date.now() + 3000;
		while (!sent.length && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(sent[0], `[check-in ${id}] poll the deploy · again in 20 min\n\n[Run 1 of 5. Do what the note asks first. Then, if its purpose is met, blocked, or no longer useful, cancel it: checkin {"action":"cancel","id":"${id}"}.]`);
		assert.match(await call("checkin", { action: "pause", id }), new RegExp(`^paused ${id}\\n`));
		assert.match(await call("cron", { action: "resume", id }), new RegExp(`^resumed ${id}\\n`));
		assert.match(await call("checkin", { action: "pause" }), /^paused all scheduling\n\nScheduling: paused/);
		assert.match(await call("checkin", { action: "cancel", id }), new RegExp(`^cancelled ${id}\\n`));
		assert.doesNotMatch(await call("cron", { action: "list" }), new RegExp(id!));
	} finally {
		handlers.get("session_shutdown")!({}, ctx);
		activity.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a set result says plainly whether the job repeats", () => {
	const s = new Scheduler();
	s.apply({ action: "set", id: "job_beat", schedule: "20m", prompt: "x" }, 0, "agent");
	s.apply({ action: "set", id: "job_wake", schedule: "+20m", prompt: "x" }, 0, "agent");
	assert.equal(setSummary(s.state.jobs[0]!), "job_beat set (Every 20 minutes). It REPEATS until cancelled, at most 25 runs before it pauses: cancel it when its purpose is met.");
	assert.match(setSummary(s.state.jobs[1]!), /^job_wake set \(Once at [^)]*\)\.$/);
});

test("a resume goes on at the next run; stopping a run pauses that job and leaves the others", () => {
	const s = new Scheduler();
	s.apply({ action: "set", id: "job_a", schedule: "10s", prompt: "a" }, 0, "agent");
	s.apply({ action: "set", id: "job_b", schedule: "10s", prompt: "b" }, 0, "agent");
	const [a, b] = s.state.jobs as [typeof s.state.jobs[0], typeof s.state.jobs[0]];
	// Paused over two due runs, then resumed: nothing is pending, and the next run is the next slot.
	s.apply({ action: "pause", id: "job_a" }, 1000);
	s.tick(25_000);
	s.apply({ action: "resume", id: "job_a" }, 25_000);
	assert.equal(a.phase.kind, "idle");
	assert.equal(a.nextAt, 30_000);
	assert.equal(b.phase.kind, "pending", "the other job came due as usual");
	// All scheduling paused: nothing comes due, and resume skips what was missed.
	s.settle(25_000, false);
	assert.equal(s.admit(25_000)?.id, "job_b");
	s.settle(26_000, false);
	s.apply({ action: "pause" }, 26_000);
	assert.equal(s.tick(55_000), false);
	s.apply({ action: "resume" }, 55_000);
	assert.deepEqual([a.phase.kind, b.phase.kind, a.nextAt, b.nextAt], ["idle", "idle", 60_000, 60_000]);
	// The user stops job_a's run: job_a is paused and says why; scheduling stays on and job_b runs.
	s.tick(60_000);
	assert.equal(s.admit(60_000)?.id, "job_a");
	assert.equal(s.settle(61_000, true)?.id, "job_a");
	assert.deepEqual([a.enabled, a.stopped, s.state.paused], [false, true, false]);
	assert.equal(s.admit(61_000)?.id, "job_b");
	s.settle(62_000, false);
	s.apply({ action: "resume", id: "job_a" }, 62_000);
	assert.deepEqual([a.enabled, a.stopped], [true, undefined]);
	// A one-time job that is stopped is spent, not paused.
	s.apply({ action: "set", id: "job_once", schedule: "+1s", prompt: "c" }, 62_000, "agent");
	s.tick(63_000);
	assert.equal(s.admit(63_000)?.id, "job_once");
	assert.equal(s.settle(64_000, true), undefined);
});

test("a look at a watched file: whole lines since the last look, the matched line, quiet, a file not there yet, the deadline", () => {
	const dir = mkdtempSync(join(tmpdir(), "pd-watch-"));
	type Next = { next: NonNullable<Parameters<typeof pollFile>[2]> };
	try {
		const file = join(dir, "build.log");
		writeFileSync(file, "starting\nERROR old one\n");
		const spec = { target: "build.log", file, until: "match" as const, pattern: "^ERROR", from: "start" as const, idleSeconds: 60, intervalSeconds: 10, deadline: 100_000 };
		// from start: a line already there matches, and the report names it.
		assert.equal((pollFile(spec, "why", undefined, 0) as { report: string }).report, "[watch build.log] output matched /^ERROR/ · why\n\nmatched: ERROR old one\n\nstarting\nERROR old one");
		// from now: only what is written after counts.
		const fresh = { ...spec, from: "now" as const };
		const first = pollFile(fresh, "", undefined, 0) as Next;
		assert.ok(first.next, "the old line does not match");
		// A look that lands mid-line waits for the rest of the line.
		appendFileSync(file, Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n") + "\nERR");
		const second = pollFile(fresh, "", first.next, 1000) as Next;
		assert.ok(second.next, "half a line is not tried");
		appendFileSync(file, "OR split in two\n" + Array.from({ length: 50 }, (_, i) => `after ${i}`).join("\n") + "\n");
		const report = (pollFile(fresh, "", second.next, 2000) as { report: string }).report;
		assert.match(report, /^\[watch build\.log\] output matched \/\^ERROR\/\n\nmatched: ERROR split in two\n\n/, "the matched line is shown though it is more than forty lines back");
		// A last line without its newline is tried at the final look.
		const open = pollFile({ ...fresh, pattern: "^NEVER" }, "", undefined, 0) as Next;
		appendFileSync(file, "\nFINAL words");
		assert.ok((pollFile({ ...fresh, pattern: "^FINAL" }, "", open.next, 3000) as Next).next, "not while it may still be written");
		assert.match((pollFile({ ...fresh, pattern: "^FINAL" }, "", open.next, 3000, true) as { report: string }).report, /matched: FINAL words/);
		// Quiet: no change for idleSeconds.
		const idle = { ...spec, until: "idle" as const, idleSeconds: 5 };
		const a = pollFile(idle, "", undefined, 0) as Next;
		const b = pollFile(idle, "", a.next, 4000) as Next;
		assert.ok(b.next);
		assert.match((pollFile(idle, "", b.next, 5000) as { report: string }).report, /^\[watch build\.log\] no new output for 5s/);
		// A file that is not there yet is waited for, is not quiet, and is read from its start when it comes.
		const late = join(dir, "late.log");
		const waiting = pollFile({ ...idle, target: "late.log", file: late }, "", undefined, 0) as Next;
		assert.equal(waiting.next.seen, false);
		assert.ok((pollFile({ ...idle, target: "late.log", file: late }, "", waiting.next, 50_000) as Next).next, "absent is not idle");
		assert.equal((pollFile({ ...idle, target: "late.log", file: late }, "n", waiting.next, 100_000) as { report: string }).report, "[watch late.log] the watch timed out; the file was never there · n");
		const absent = pollFile({ ...fresh, target: "late.log", file: late, pattern: "^ready" }, "", undefined, 0) as Next;
		writeFileSync(late, "ready to go\n");
		assert.match((pollFile({ ...fresh, target: "late.log", file: late, pattern: "^ready" }, "", absent.next, 1000) as { report: string }).report, /matched: ready to go/);
		assert.equal((pollFile({ ...spec, target: "late.log", file: late, until: "exists" }, "", undefined, 0) as { report: string }).report, "[watch late.log] the file exists\n\nready to go");
		// The deadline, and something that is not a file.
		assert.match((pollFile({ ...fresh, pattern: "^NEVER" }, "", open.next, 100_000) as { report: string }).report, /^\[watch build\.log\] the watch timed out\n\n/);
		assert.equal((pollFile({ ...spec, target: "dir", file: dir }, "", undefined, 0) as { report: string }).report, "[watch dir] the target is not a regular file");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("watch: one report when a line matches, a file that comes later, and a watcher only cancelled", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pd-watch-"));
	const tools = new Map<string, { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[] }> }>();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const sent: string[] = [];
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
		registerCommand: () => {},
		appendEntry: () => {},
		sendMessage: (message: { content: string }) => { sent.push(message.content); handlers.get("agent_start")!({}, ctx); handlers.get("agent_settled")!({ aborted: false }, ctx); },
	};
	const ctx = {
		cwd: dir,
		sessionManager: { getBranch: () => [], getSessionId: () => "s2", getSessionFile: () => undefined, getCwd: () => dir, getSessionDir: () => dir },
		ui: { notify: () => {} },
		isIdle: () => true,
		hasPendingMessages: () => false,
	};
	const activity = new ActivityCoordinator();
	installSpur(pi as never, activity);
	handlers.get("session_start")!({}, ctx);
	const arrive = async (count: number) => { const until = Date.now() + 4000; while (sent.length < count && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50)); };
	try {
		const call = async (tool: string, params: Record<string, unknown>) => (await tools.get(tool)!.execute("t", params)).content[0]!.text;
		writeFileSync(join(dir, "out.log"), "listening on 1111\n");
		await assert.rejects(call("watch", { target: "out.log", until: "exit" }), /until is match, idle or exists/);
		await assert.rejects(call("watch", { target: "out.log", until: "match" }), /needs a pattern/);
		await assert.rejects(call("watch", { target: "out.log", until: "match", pattern: "(" }), /bad pattern/);
		await assert.rejects(call("watch", { target: ".", until: "idle" }), /is not a regular file/);
		await assert.rejects(call("watch", { target: "process-0f3c2a1b-1111-2222-3333-444455556666", until: "idle" }), /is not a process run of this session/);
		await assert.rejects(call("watch", { target: "reviewer-2b39dea5-82a3-4a4f-be81-e0d5ad6f7a7f", until: "match", pattern: "x" }), /is not a process run of this session/);
		const made = await call("watch", { target: "out.log", until: "match", pattern: "listening on \\d+", intervalSeconds: 1, note: "server up" });
		const id = /^Watching out\.log until match, as (job_[0-9a-f]{12})\. You get a message/.exec(made)?.[1];
		assert.ok(id, made);
		assert.match(made, new RegExp(`${id} watch: watch out\\.log until match /listening on \\\\d\\+/ · watching, gives up .* · server up`));
		await assert.rejects(call("checkin", { action: "pause", id }), /is a watcher: it can only be cancelled/);
		await new Promise((resolve) => setTimeout(resolve, 600));
		assert.equal(sent.length, 0, "a file path counts only what is written from now on");
		appendFileSync(join(dir, "out.log"), "listening on 8080\n");
		await arrive(1);
		assert.equal(sent[0], "[watch out.log] output matched /listening on \\d+/ · server up\n\nmatched: listening on 8080\n\nlistening on 1111\nlistening on 8080");
		appendFileSync(join(dir, "out.log"), "listening on 9090\n");
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(sent.length, 1, "a watcher reports once");
		assert.doesNotMatch(await call("watch", { action: "list" }), new RegExp(id), "a watcher leaves the list once its report is posted");
		await assert.rejects(call("watch", { action: "cancel", id }), new RegExp(`no job ${id}`));
		// A file another tool is yet to write.
		assert.match(await call("watch", { target: "report.json", until: "exists", intervalSeconds: 1 }), /report\.json is not there yet: the watch waits for it\./);
		await new Promise((resolve) => setTimeout(resolve, 400));
		assert.equal(sent.length, 1);
		writeFileSync(join(dir, "report.json"), "{}\n");
		await arrive(2);
		assert.equal(sent[1], "[watch report.json] the file exists · watch report.json until exists\n\n{}");
	} finally {
		handlers.get("session_shutdown")!({}, ctx);
		activity.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("watch on a process run: a line it prints reports once; one that ends without the line ends the watch with no message; a last line is not lost", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pd-watch-run-"));
	const backend = new ProcessBackend({ ownerKey: () => dir, runDir: () => dir, changed() {}, settled() {} });
	const tools = new Map<string, { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[] }> }>();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const sent: string[] = [];
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
		registerCommand: () => {},
		appendEntry: () => {},
		sendMessage: (message: { content: string }) => { sent.push(message.content); handlers.get("agent_start")!({}, ctx); handlers.get("agent_settled")!({ aborted: false }, ctx); },
	};
	const ctx = {
		cwd: dir,
		sessionManager: { getBranch: () => [], getSessionId: () => "s3", getSessionFile: () => undefined, getCwd: () => dir, getSessionDir: () => dir },
		ui: { notify: () => {} },
		isIdle: () => true,
		hasPendingMessages: () => false,
	};
	const activity = new ActivityCoordinator();
	installSpur(pi as never, activity);
	handlers.get("session_start")!({}, ctx);
	const call = async (tool: string, params: Record<string, unknown>) => (await tools.get(tool)!.execute("t", params)).content[0]!.text;
	const settle = async (check: () => boolean | Promise<boolean>, what: string) => { const until = Date.now() + 8000; while (!(await check())) { if (Date.now() > until) assert.fail(`timed out waiting for ${what}`); await new Promise((resolve) => setTimeout(resolve, 50)); } };
	try {
		// The line is printed before the watch is set: for a run, everything since it started counts.
		const server = await backend.start({ backend: "process", command: "echo booting; echo listening on 8080; sleep 30", cwd: dir });
		await new Promise((resolve) => setTimeout(resolve, 400));
		const made = await call("watch", { target: server.id, until: "match", pattern: "listening on \\d+", intervalSeconds: 1 });
		assert.match(made, new RegExp(`^Watching ${server.id} until match, as job_[0-9a-f]{12}\\. It ends with the process, whose own completion notice you still get\\.`));
		await settle(() => sent.length === 1, "the match");
		assert.equal(sent[0], `[watch ${server.id}] output matched /listening on \\d+/ · watch ${server.id} until match\n\nmatched: listening on 8080\n\nbooting\nlistening on 8080`);
		await backend.cancel(server.id);

		// It dies without printing the line: the watcher stops, and posts nothing.
		const build = await backend.start({ backend: "process", command: "echo compiling; sleep 1; exit 3", cwd: dir });
		const watching = await call("watch", { target: build.id, until: "match", pattern: "^DONE", intervalSeconds: 1 });
		const id = /as (job_[0-9a-f]{12})\./.exec(watching)![1]!;
		assert.match(await call("watch", { action: "list" }), new RegExp(`${id} watch: .* · watching`));
		await settle(async () => !(await call("watch", { action: "list" })).includes(id), "the watcher to leave the list with its process");
		await new Promise((resolve) => setTimeout(resolve, 1200));
		assert.equal(sent.length, 1, "no message of its own: the completion notice says how it ended");

		// It prints the line and ends at once: the last look reads the output to its end.
		const quick = await backend.start({ backend: "process", command: "sleep 1; printf 'DONE in 3s'", cwd: dir });
		await call("watch", { target: quick.id, until: "match", pattern: "^DONE", intervalSeconds: 2 });
		await settle(() => sent.length === 2, "the last line");
		assert.match(sent[1]!, /matched: DONE in 3s/);
		await assert.rejects(call("watch", { target: quick.id, until: "idle" }), /has already ended \(done\)/);
	} finally {
		handlers.get("session_shutdown")!({}, ctx);
		activity.dispose();
		await backend.closeOwner(dir);
		rmSync(dir, { recursive: true, force: true });
	}
});
