/** Occasional housekeeping note: rides on a user prompt only when pins or blocking warnings look stale. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { LiveSource } from "./inspector.js";
import { loadPinboard } from "./pinboard.ts";
import { runTitle, type RunView } from "./render.js";
import { isPiStringsWorkerProcess } from "./util/process.ts";

export const MAINTENANCE_CUSTOM_TYPE = "pi_delegate.maintenance";
/** A note waits for both: this many user prompts and this much time since the previous note. */
export const QUIET_TURNS = 10;
export const QUIET_MS = 15 * 60_000;

type BranchEntry = { type?: string; customType?: string; timestamp?: string; message?: { role?: string } };

const entryTime = (entry: BranchEntry) => Date.parse(entry.timestamp ?? "") || 0;
const isUserPrompt = (entry: BranchEntry) => entry.type === "message" && entry.message?.role === "user";

/**
 * The note for the prompt being sent now, or undefined. Triggers: an open pin untouched for QUIET_TURNS
 * prompts; a blocking warning whose child has moved on since it was raised; pins or warnings that predate
 * the latest compaction. Only items that tripped a trigger are listed. Counts include the current prompt,
 * which is not yet on the branch.
 */
export function maintenanceNote(branch: readonly unknown[], runs: readonly RunView[], now: number): string | undefined {
	const entries = branch as readonly BranchEntry[];
	let lastNote = -1, lastCompaction = -1;
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		if (entry.type === "custom_message" && entry.customType === MAINTENANCE_CUSTOM_TYPE) lastNote = i;
		else if (entry.type === "compaction") lastCompaction = i;
	}
	const userTimes: number[] = [];
	let promptsSinceNote = 1;
	for (let i = 0; i < entries.length; i++) {
		if (!isUserPrompt(entries[i]!)) continue;
		userTimes.push(entryTime(entries[i]!));
		if (i > lastNote) promptsSinceNote++;
	}
	if (lastNote >= 0 && (promptsSinceNote < QUIET_TURNS || now - entryTime(entries[lastNote]!) < QUIET_MS)) return;
	const promptsSince = (time: number) => 1 + userTimes.filter(at => at > time).length;
	const compactedAt = lastCompaction > lastNote ? entryTime(entries[lastCompaction]!) : undefined;

	const lines: string[] = [];
	for (const pin of loadPinboard({ getBranch: () => branch }).pins) {
		if (pin.status !== "open") continue;
		const idle = promptsSince(pin.updatedAt);
		if (idle >= QUIET_TURNS) lines.push(`- Pin ${pin.id} (${pin.kind}) "${pin.title}": open and untouched for ${idle} user prompts.`);
		else if (compactedAt !== undefined && pin.updatedAt < compactedAt) lines.push(`- Pin ${pin.id} (${pin.kind}) "${pin.title}": still open after context compaction.`);
	}
	for (const run of runs) {
		const warning = run.blockedWarning;
		if (!warning) continue;
		// Moved on: a segment ended after the warning, or a new segment (a steer or resume) started after it.
		const movedOn = (run.endedAt ?? 0) > warning.at || (!run.settled && now - run.durationMs > warning.at);
		const label = `- Blocking warning on ${run.id} "${runTitle(run)}": "${warning.reason}"`;
		if (movedOn) lines.push(`${label}; the child has moved on since it was raised.`);
		else if (compactedAt !== undefined && warning.at < compactedAt) lines.push(`${label}; still shown after context compaction.`);
	}
	if (!lines.length) return;
	return [
		"[pi-delegate housekeeping, not from the user] These items may be stale:",
		...lines,
		"Handle the user's message first. Check these with pinboard view and delegate_ctl status. Close a pin only after acting on the user's answer or using the resource, and remove pins that no longer apply. Dismiss a warning (delegate_ctl dismiss) only when its blocker is resolved or no longer applies. Leave anything that still needs attention. Do not mention this note unless it matters to the user.",
	].join("\n");
}

/** Root session only: attach the note to the user's prompt as a hidden message, never a separate turn. */
export function installMaintenance(pi: ExtensionAPI, work?: Pick<LiveSource, "all">, now = Date.now): void {
	if (isPiStringsWorkerProcess()) return;
	pi.on("before_agent_start", (_event, ctx) => {
		const content = maintenanceNote(ctx.sessionManager.getBranch(), work?.all() ?? [], now());
		return content ? { message: { customType: MAINTENANCE_CUSTOM_TYPE, content, display: false } } : undefined;
	});
}
