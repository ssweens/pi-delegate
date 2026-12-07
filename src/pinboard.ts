import { randomUUID } from "node:crypto";
import { isRecord } from "./util/text.ts";

export type PinKind = "question" | "resource";
export type PinStatus = "open" | "closed";

export interface Pin {
	id: string;
	kind: PinKind;
	title: string;
	detail?: string;
	target?: string;
	status: PinStatus;
	createdAt: number;
	updatedAt: number;
}

export interface PinboardState { pins: Pin[] }
export interface NewPin { kind: PinKind; title: string; detail?: string; target?: string }

const KINDS: readonly PinKind[] = ["question", "resource"];
const STATUSES: readonly PinStatus[] = ["open", "closed"];

export function emptyPinboard(): PinboardState { return { pins: [] }; }

/** Validate persisted branch data; malformed snapshots are skipped instead of breaking session restore. */
export function parsePinboard(value: unknown): PinboardState | undefined {
	if (!isRecord(value) || !Array.isArray(value.pins)) return undefined;
	const pins: Pin[] = [];
	for (const raw of value.pins) {
		if (!isRecord(raw)) return undefined;
		const { id, kind, title, detail, target, status, createdAt, updatedAt } = raw;
		if (typeof id !== "string" || !id || typeof kind !== "string" || !KINDS.includes(kind as PinKind) ||
			typeof title !== "string" || !title.trim() || typeof status !== "string" || !STATUSES.includes(status as PinStatus) ||
			!Number.isFinite(createdAt) || !Number.isFinite(updatedAt) ||
			(detail !== undefined && typeof detail !== "string") || (target !== undefined && typeof target !== "string")) return undefined;
		const pin: Pin = { id, kind: kind as PinKind, title, status: status as PinStatus, createdAt: createdAt as number, updatedAt: updatedAt as number };
		if (typeof detail === "string") pin.detail = detail;
		if (typeof target === "string") pin.target = target;
		pins.push(pin);
	}
	return { pins };
}

export function loadPinboard(source: { getBranch(): readonly unknown[] }): PinboardState {
	const branch = source.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as { type?: unknown; customType?: unknown; data?: unknown } | undefined;
		if (entry?.type !== "custom" || entry.customType !== PINBOARD_CUSTOM_TYPE) continue;
		const state = parsePinboard(entry.data);
		if (state) return state;
	}
	return emptyPinboard();
}

export const PINBOARD_CUSTOM_TYPE = "pi_delegate.pinboard";

function cleanOptional(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed || undefined;
}

export function addPin(state: PinboardState, input: NewPin, now = Date.now(), id = `pin-${randomUUID()}`): PinboardState {
	const title = input.title.trim();
	if (!title) throw new Error("A pin needs a title.");
	const pin: Pin = { id, kind: input.kind, title, status: "open", createdAt: now, updatedAt: now };
	const detail = cleanOptional(input.detail), target = cleanOptional(input.target);
	if (detail) pin.detail = detail;
	if (target) pin.target = target;
	return { pins: [...state.pins, pin] };
}

export function updatePin(state: PinboardState, id: string, input: Partial<Pick<Pin, "title" | "detail" | "target">>, now = Date.now()): PinboardState {
	const existing = state.pins.find(pin => pin.id === id);
	if (!existing) throw new Error(`No pin named ${id}.`);
	if (existing.status === "closed") throw new Error(`Pin ${id} is closed; add a new pin instead.`);
	const title = input.title === undefined ? existing.title : input.title.trim();
	if (!title) throw new Error("A pin needs a title.");
	return { pins: state.pins.map(pin => {
		if (pin.id !== id) return pin;
		const next = { ...pin, title, updatedAt: now };
		if (input.detail !== undefined) {
			const detail = cleanOptional(input.detail);
			if (detail) next.detail = detail;
			else delete next.detail;
		}
		if (input.target !== undefined) {
			const target = cleanOptional(input.target);
			if (target) next.target = target;
			else delete next.target;
		}
		return next;
	}) };
}

export function closePin(state: PinboardState, id: string, now = Date.now()): PinboardState {
	if (!state.pins.some(pin => pin.id === id)) throw new Error(`No pin named ${id}.`);
	return { pins: state.pins.map(pin => pin.id === id ? { ...pin, status: "closed", updatedAt: now } : pin) };
}

export function removePin(state: PinboardState, id: string): PinboardState {
	if (!state.pins.some(pin => pin.id === id)) throw new Error(`No pin named ${id}.`);
	return { pins: state.pins.filter(pin => pin.id !== id) };
}

export function pinboardText(state: PinboardState): string {
	if (!state.pins.length) return "Pinboard is empty.";
	return ["Pins:", ...state.pins.map(pin => {
		const lines = [`- ${pin.id} · ${pin.status} ${pin.kind}: ${pin.title}`];
		if (pin.detail) lines.push(`  ${pin.detail}`);
		if (pin.target) lines.push(`  Target: ${pin.target}`);
		return lines.join("\n");
	})].join("\n");
}
