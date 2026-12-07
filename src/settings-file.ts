/**
 * Every pi-delegate setting, in one file: `<agentDir>/pi-delegate.json` (mode 0600, written atomically).
 *
 *   delegate  — delegation's controls: mode, depth and concurrency limits, model picking (delegate-settings.ts)
 *   todo      — todo controls: automatic incomplete-work reminders (todo-settings.ts)
 *   recap     — away recap controls: enabled and idle threshold (recap-settings.ts)
 *   path      — Path's controls: mode, model, decision model, tracking, continuity, suggestion classes
 *   mom       — Path's former section name: still read (and merged under `path`), never written
 *   defaults  — each role's approved model, rates, and reviewed catalog, and the named model sets that overlay them
 *   ratings   — researched quality ratings, per exact `provider/id`
 *
 * One file for the package's settings, so there is one place to look and one place to edit. The
 * append-only run log stays its own file (`delegate-runs.jsonl`): it is one JSON line per run, not a
 * setting, and folding an ever-growing log into this file would rewrite the settings on every run.
 *
 * `defaults` and `ratings` lived in their own files before this (`delegate-models.json`,
 * `delegate-ratings.json`), so those two are still read until the first write folds them in. Path's
 * controls had no file of their own worth reading: they were sidecar records, and a session's records
 * are still read underneath by `loadState`.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { SHORT_LOCK } from "./util/jsonl.ts";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { isRecord } from "./util/text.ts";
import writeFileAtomic from "write-file-atomic";

/** One approved role default, as `delegate_ctl approve` records it: `spec` is `provider/id[:thinking]`. */
export interface ApprovedDefault {
	spec: string;
	reason?: string;
	approvedAt: number;
	cost?: { input: number; output: number };
	costSource?: "registry" | "openrouter";
	catalogAtApproval?: string[];
}
export interface RatingEntry { score: number; source: string; note?: string }
export interface SettingsFile {
	/** Delegation's controls, validated by delegate-settings.ts. */
	delegate?: Record<string, unknown>;
	/** Path's controls, validated by its own vocabulary (src/mom/globals.ts). */
	mom?: Record<string, unknown>;
	/** Path's controls as saved now; `mom` is the former name of this section. */
	path?: Record<string, unknown>;
	/** Todo controls, validated by todo-settings.ts. */
	todo?: Record<string, unknown>;
	/** Away recap controls, validated by recap-settings.ts. */
	recap?: Record<string, unknown>;
	/** `sets` is name → role → approval: a set overlays `approved` for the roles it names. The active set is `delegate.modelSet`. */
	defaults?: { approved?: Record<string, ApprovedDefault>; catalogAtApproval?: string[]; sets?: Record<string, Record<string, ApprovedDefault>> };
	ratings?: { updatedAt?: number; entries?: Record<string, RatingEntry> };
}

export const settingsFile = (agentDir: string = getAgentDir()): string => join(agentDir, "pi-delegate.json");
/** Where `defaults` and `ratings` lived before this file existed. Read only. */
export const legacySettings = (agentDir: string = getAgentDir()) => ({
	defaults: join(agentDir, "delegate-models.json"),
	ratings: join(agentDir, "delegate-ratings.json"),
});

/** The sections this version knows, as a typed view. Each caller validates its own section's shape. */
function known(value: Record<string, unknown>): SettingsFile {
	return {
		...(isRecord(value.delegate) ? { delegate: value.delegate } : {}),
		...(isRecord(value.mom) ? { mom: value.mom } : {}),
		...(isRecord(value.path) ? { path: value.path } : {}),
		...(isRecord(value.todo) ? { todo: value.todo } : {}),
		...(isRecord(value.recap) ? { recap: value.recap } : {}),
		...(isRecord(value.defaults) ? { defaults: value.defaults as SettingsFile["defaults"] } : {}),
		...(isRecord(value.ratings) ? { ratings: value.ratings as SettingsFile["ratings"] } : {}),
	};
}

/** Never throws: a settings file that cannot be read is read as empty. */
export function readSettings(file: string = settingsFile()): SettingsFile {
	try {
		const value: unknown = JSON.parse(readFileSync(file, "utf8"));
		return isRecord(value) ? known(value) : {};
	} catch { return {}; }
}

/**
 * The whole file as written, every key kept, for a write to merge into. A missing file is empty; a file that
 * exists but is not a JSON object throws, so a write never replaces settings it could not read.
 */
function readRaw(file: string): Record<string, unknown> {
	let text: string;
	try { text = readFileSync(file, "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
	let value: unknown;
	try { value = JSON.parse(text); }
	catch (error) { throw new Error(`${file} is not valid JSON (${(error as Error).message}); fix or remove it, it was not overwritten`); }
	if (!isRecord(value)) throw new Error(`${file} does not hold a JSON object; fix or remove it, it was not overwritten`);
	return value;
}

const record = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};

/** The older file for one of the two sections that used to have one, read only when this file has no
 *  such section — so a default approved or a rating saved before this file existed still applies. */
export function readLegacySection<K extends "defaults" | "ratings">(section: K, agentDir?: string): SettingsFile[K] | undefined {
	try { return JSON.parse(readFileSync(legacySettings(agentDir)[section], "utf8")) as SettingsFile[K]; }
	catch { return undefined; }
}

/**
 * Merge one write into the file, touching only what the patch names: a section merges key-wise, and the maps
 * inside `defaults` and `ratings` merge entry-wise (an entry itself is replaced whole). Everything else is kept
 * as it was, including sections and fields this version does not know, so a writer from an older or newer
 * version, or one that never saw another's change (a Path setting, an approved role, a model set), cannot drop it.
 */
export function mergeSettings(current: Record<string, unknown>, patch: SettingsFile): Record<string, unknown> {
	const next: Record<string, unknown> = { ...current };
	for (const name of ["delegate", "mom", "path", "todo", "recap"] as const) {
		if (patch[name]) next[name] = { ...record(current[name]), ...patch[name] };
	}
	if (patch.defaults) {
		const { catalogAtApproval: legacyCatalog, ...was } = record(current.defaults) as NonNullable<SettingsFile["defaults"]> & Record<string, unknown>;
		const approved = { ...was.approved, ...patch.defaults.approved };
		// The file-wide catalog of older versions moves onto each approval that lacks its own, then goes.
		if (legacyCatalog?.length) for (const [role, entry] of Object.entries(approved)) {
			if (!entry.catalogAtApproval) approved[role] = { ...entry, catalogAtApproval: legacyCatalog };
		}
		const defaults: Record<string, unknown> = { ...was, approved };
		if (patch.defaults.sets) {
			const sets = { ...was.sets };
			for (const [name, roles] of Object.entries(patch.defaults.sets)) sets[name] = { ...sets[name], ...roles };
			defaults.sets = sets;
		}
		next.defaults = defaults;
	}
	if (patch.ratings) {
		const was = record(current.ratings) as NonNullable<SettingsFile["ratings"]>;
		next.ratings = { ...was, ...patch.ratings, entries: { ...was.entries, ...patch.ratings.entries } };
	}
	return next;
}

export async function writeSettings(patch: SettingsFile, file: string = settingsFile()): Promise<SettingsFile> {
	mkdirSync(dirname(file), { recursive: true });
	// Atomic replacement protects readers from partial JSON; the lock protects this read/merge/write
	// transaction from concurrent Path, default, and rating saves.
	const release = await lockfile.lock(file, SHORT_LOCK);
	try {
		// Fold in whatever a legacy file still holds for a section this file does not have yet, before the
		// patch is merged: otherwise the first write would create that section with only its own change, and
		// a read that prefers this file would quietly drop everything the legacy file had.
		const seeded = { ...readRaw(file) };
		for (const section of ["defaults", "ratings"] as const) {
			if (seeded[section] !== undefined) continue;
			const legacy = readLegacySection(section, dirname(file));
			if (legacy) seeded[section] = legacy;
		}
		const next = mergeSettings(seeded, patch);
		await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		return known(next);
	} finally { await release(); }
}

/**
 * A validated section (`delegate`, `todo`, `recap`): `read` normalizes what the file holds; `save` validates a change
 * against `normalize` before writing, so the file never holds a value the module would ignore.
 */
export function defineSection<T extends object>(name: "delegate" | "todo" | "recap", normalize: (value: unknown) => T) {
	const read = (file: string = settingsFile()): T => normalize(readSettings(file)[name]);
	const save = async (change: Partial<T>, file: string = settingsFile()): Promise<T> => {
		const next = normalize({ ...read(file), ...change });
		for (const [key, value] of Object.entries(change)) {
			if (next[key as keyof T] !== value) throw new Error(`invalid ${key}: ${JSON.stringify(value)}`);
		}
		const written = await writeSettings({ [name]: { ...change } }, file);
		return normalize(written[name]);
	};
	return { read, save };
}
