import { copyToClipboard, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { ActivityCoordinator } from "./ui/activity.js";
import {
	PINBOARD_CUSTOM_TYPE,
	addPin,
	closePin,
	loadPinboard,
	pinboardText,
	removePin,
	updatePin,
} from "./pinboard.ts";
import type { PinboardState } from "./pinboard.ts";

const PARAMS = Type.Object({
	op: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("close"), Type.Literal("remove"), Type.Literal("view")]),
	id: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Pin id returned by add or view." })),
	kind: Type.Optional(Type.Union([Type.Literal("question"), Type.Literal("resource")])),
	title: Type.Optional(Type.String({ minLength: 1, maxLength: 240, description: "One-line label, ideally under 60 characters: the question itself, or what to review. Activity shows it as a single row." })),
	detail: Type.Optional(Type.String({ maxLength: 2000, description: "Shown only when the user selects the pin. Keep it brief; put each option or list item on its own line." })),
	target: Type.Optional(Type.String({ maxLength: 2000, description: "One artifact URL or file path; Activity shows its file name and copies it on Enter." })),
}, { additionalProperties: false });
type PinboardParams = Static<typeof PARAMS>;

export interface PinboardToolDetails { op: PinboardParams["op"]; state: PinboardState }

function checkedText(value: string | undefined, label: string, required = false): string | undefined {
	const text = value?.trim();
	if (required && !text) throw new Error(`${label} is required.`);
	if (text && /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) throw new Error(`${label} must be plain text.`);
	return text;
}

function apply(state: PinboardState, params: PinboardParams): PinboardState {
	switch (params.op) {
		case "add": {
			if (!params.kind) throw new Error("add requires kind: question or resource.");
			const title = checkedText(params.title, "title", true)!;
			const detail = checkedText(params.detail, "detail");
			const target = checkedText(params.target, "target");
			return addPin(state, { kind: params.kind, title, ...(detail ? { detail } : {}), ...(target ? { target } : {}) });
		}
		case "update": {
			if (!params.id) throw new Error("update requires id.");
			if (params.title === undefined && params.detail === undefined && params.target === undefined) throw new Error("update requires title, detail, or target.");
			const title = params.title === undefined ? undefined : checkedText(params.title, "title", true);
			const detail = params.detail === undefined ? undefined : checkedText(params.detail, "detail") ?? "";
			const target = params.target === undefined ? undefined : checkedText(params.target, "target") ?? "";
			return updatePin(state, params.id, { ...(title === undefined ? {} : { title }), ...(detail === undefined ? {} : { detail }), ...(target === undefined ? {} : { target }) });
		}
		case "close":
			if (!params.id) throw new Error("close requires id.");
			return closePin(state, params.id);
		case "remove":
			if (!params.id) throw new Error("remove requires id.");
			return removePin(state, params.id);
		case "view": return state;
	}
}

/** Root-session tool and Activity rendering for questions/resources that must survive transcript scrolling. */
export function installPinboard(pi: ExtensionAPI, activity?: ActivityCoordinator): void {
	let current: ExtensionContext | undefined;
	const publish = (state: PinboardState) => {
		if (!current) throw new Error("Pinboard is not attached to a session yet.");
		pi.appendEntry(PINBOARD_CUSTOM_TYPE, state);
		activity?.setPins(state.pins);
	};
	const setCurrent = (ctx: ExtensionContext) => {
		current = ctx;
		activity?.setPins(loadPinboard(ctx.sessionManager).pins);
	};

	activity?.setPinActions({ copy: async target => { await copyToClipboard(target); } });

	pi.on("session_start", (_event, ctx) => setCurrent(ctx));
	pi.on("session_tree", (_event, ctx) => setCurrent(ctx));
	pi.registerTool({
		name: "pinboard",
		label: "Pins",
		description: "Keep user-facing questions and resources visible in Activity instead of transcript scrollback. Ops: add, update, close, remove, view. The user answers questions in normal chat, never in Activity. Keep a question open until the user has answered and you have addressed the answer; then close it. Close a resource when you have used or addressed it. Do not ask the user to dismiss pins. Use one pin per concrete question or resource.",
		promptSnippet: "pinboard(op, id?, kind?, title?, detail?, target?) — user answers in chat; close pins only after you have addressed them",
		parameters: PARAMS,
		executionMode: "sequential",
		async execute(_toolCallId, params: PinboardParams, _signal, _onUpdate, ctx) {
			current = ctx;
			const previous = loadPinboard(ctx.sessionManager);
			const state = apply(previous, params);
			if (params.op !== "view") publish(state);
			else activity?.setPins(state.pins);
			const text = params.op === "view" ? pinboardText(state) : `${params.op} complete.\n${pinboardText(state)}`;
			return { content: [{ type: "text", text }], details: { op: params.op, state } };
		},
	});
}
