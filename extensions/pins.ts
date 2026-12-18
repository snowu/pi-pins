/**
 * Pins — a per-session pin board for quick-access info (IDs, URLs, commands...).
 *
 * - Agent pins things on its own via the `pin` tool (stored in tool result details).
 * - You pin via `/pin <text>` (or `/pin label: value`), or `/pin` / alt+shift+p to pick
 *   values (code, IDs, UUIDs, URLs) from the last assistant message.
 * - `/pins` or alt+p opens the board: enter = insert into editor, c = copy, d = delete,
 *   h = hide/show panel.
 * - Fullscreen mode: a docked side panel on the right (chat narrows to make room), scrollable with the
 *   mouse wheel. Drag its left border to resize (width saved in ~/.pi/agent/pins-panel.json).
 *   F3 or `/pins-panel` toggles it. Hidden automatically on very narrow terminals.
 *   This wraps pi's fullscreen layout root (internal API) — guarded, and restored on shutdown/reload.
 * - Regular (non-fullscreen) mode: falls back to a compact widget above the editor.
 *
 * Everything is rebuilt from the current session branch, so it survives /resume and follows /tree.
 * User pins use appendEntry, so they never reach the LLM context.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	copyToClipboard,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	HStack,
	isViewportTUI,
	type KeybindingsManager,
	ScrollView,
	Text,
	type TUI,
	truncateToWidth,
	type TuiMouseEvent,
	type ViewportTUI,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

type PinSource = "user" | "agent";

interface Pin {
	id: number;
	label?: string;
	value: string;
	source: PinSource;
}

type PinEvent =
	| { op: "add"; pins: Pin[] }
	| { op: "remove"; ids: number[] }
	| { op: "clear" };

interface PinToolDetails {
	event?: PinEvent;
	error?: string;
}

interface Candidate {
	value: string;
	context?: string;
}

const ENTRY_TYPE = "pin-board";
const WIDGET_KEY = "pins";
const WIDGET_MAX_PINS = 6;
const DEFAULT_PANEL_WIDTH = 42; // columns incl. the left border
const MIN_PANEL_WIDTH = 20;
const MIN_CHAT_WIDTH = 60; // the chat never gets narrower than this
const PANEL_PREFS_FILE = join(getAgentDir(), "pins-panel.json");

function loadPanelWidth(): number {
	try {
		const prefs = JSON.parse(readFileSync(PANEL_PREFS_FILE, "utf8")) as { width?: unknown };
		return typeof prefs.width === "number" ? Math.max(MIN_PANEL_WIDTH, Math.floor(prefs.width)) : DEFAULT_PANEL_WIDTH;
	} catch {
		return DEFAULT_PANEL_WIDTH;
	}
}

function savePanelWidth(width: number): void {
	try {
		writeFileSync(PANEL_PREFS_FILE, `${JSON.stringify({ width })}\n`);
	} catch {
		// preference only
	}
}
// Tag on our wrapper root pointing at pi's original root, so a stale wrapper (e.g. after /reload) can be unwrapped.
const INNER_ROOT = Symbol.for("pi-pins.inner-root");
type TaggedRoot = Component & { [INNER_ROOT]?: Component };
// `layoutRoot` is a private field of pi-tui's fullscreen TUI; we only read it.
type LayoutHost = ViewportTUI & { layoutRoot?: Component };

const oneLine = (s: string): string => s.replace(/\s*\n\s*/g, " ⏎ ").trim();

// ---------------------------------------------------------------------------
// Candidate extraction from assistant text
// ---------------------------------------------------------------------------

const cleanContext = (line: string): string =>
	line
		.replace(/`/g, "")
		.replace(/^[\s>#*\-|+]+/, "")
		.replace(/[\s|]+$/, "")
		.replace(/\*\*/g, "")
		.trim();

function extractCandidates(text: string): Candidate[] {
	const found = new Map<string, Candidate>();
	const add = (raw: string, context?: string): void => {
		const value = raw.trim();
		if (value.length < 2 || found.has(value)) return;
		found.set(value, { value, context: context && context !== value ? context : undefined });
	};

	const fence = /```[^\n]*\n([\s\S]*?)```/g;
	for (const m of text.matchAll(fence)) add(m[1] ?? "", "code block");

	const patterns = [
		/`([^`\n]+)`/g, // inline code
		/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi, // UUID
		/(https?:\/\/[^\s)>\]`]+)/g, // URL
		/\b([A-Z]{2,}[-_]?\d{3,})\b/g, // TR-12345 style
		/(?<![\w-])(\d{5,})(?![\w-])/g, // long numeric ids (not part of TR-123 / uuid)
	];
	for (const line of text.replace(fence, "").split("\n")) {
		const context = cleanContext(line);
		for (const re of patterns) {
			for (const m of line.matchAll(re)) add(m[1] ?? "", context);
		}
	}
	return [...found.values()];
}

// ---------------------------------------------------------------------------
// UI components
// ---------------------------------------------------------------------------

function renderPinLine(pin: Pin, theme: Theme): string {
	const id = theme.fg("accent", `#${pin.id}`);
	const by = pin.source === "agent" ? theme.fg("dim", "◆") : theme.fg("dim", "●");
	const label = pin.label ? `${theme.fg("muted", pin.label)} ` : "";
	return `${by} ${id} ${label}${theme.fg("text", oneLine(pin.value))}`;
}

function windowAround(cursor: number, total: number, size: number): [number, number] {
	const start = Math.max(0, Math.min(cursor - Math.floor(size / 2), total - size));
	return [start, Math.min(total, start + size)];
}

type BoardResult =
	| { kind: "insert" | "copy" | "delete"; pin: Pin; index: number }
	| { kind: "toggleWidget" | "pick" | "close" };

class PinBoard {
	private cursor: number;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		private pins: Pin[],
		private theme: Theme,
		private kb: KeybindingsManager,
		private done: (r: BoardResult) => void,
		startIndex: number,
	) {
		this.cursor = Math.max(0, Math.min(startIndex, pins.length - 1));
	}

	handleInput(data: string): void {
		const pin = this.pins[this.cursor];
		if (this.kb.matches(data, "tui.select.cancel")) return this.done({ kind: "close" });
		if (this.kb.matches(data, "tui.select.up") || data === "k") this.move(-1);
		else if (this.kb.matches(data, "tui.select.down") || data === "j") this.move(1);
		else if (data === "h") this.done({ kind: "toggleWidget" });
		else if (data === "a") this.done({ kind: "pick" });
		else if (!pin) return;
		else if (this.kb.matches(data, "tui.select.confirm")) this.done({ kind: "insert", pin, index: this.cursor });
		else if (data === "c" || data === "y") this.done({ kind: "copy", pin, index: this.cursor });
		else if (data === "d" || data === "x") this.done({ kind: "delete", pin, index: this.cursor });
	}

	private move(delta: number): void {
		if (this.pins.length === 0) return;
		this.cursor = (this.cursor + delta + this.pins.length) % this.pins.length;
		this.invalidate();
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const th = this.theme;
		const lines: string[] = [th.fg("accent", th.bold(" 📌 Pins")), ""];
		if (this.pins.length === 0) {
			lines.push(th.fg("dim", "  No pins yet. /pin <text>, or press a to pick from the last reply."));
		} else {
			const [start, end] = windowAround(this.cursor, this.pins.length, 15);
			if (start > 0) lines.push(th.fg("dim", `  ↑ ${start} more`));
			for (let i = start; i < end; i++) {
				const pin = this.pins[i]!;
				const line = renderPinLine(pin, th);
				lines.push(i === this.cursor ? `${th.fg("accent", "›")} ${line}` : `  ${line}`);
				if (i === this.cursor && pin.value.includes("\n")) {
					for (const l of pin.value.split("\n").slice(0, 8)) lines.push(`      ${th.fg("dim", l)}`);
				}
			}
			if (end < this.pins.length) lines.push(th.fg("dim", `  ↓ ${this.pins.length - end} more`));
		}
		lines.push("");
		lines.push(th.fg("dim", "  enter insert · c copy · d delete · a pick from reply · h panel · esc close"));
		this.cachedWidth = width;
		this.cachedLines = lines.map((l) => truncateToWidth(l, width));
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

class CandidatePicker {
	private cursor = 0;
	private selected = new Set<number>();
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		private items: Candidate[],
		private theme: Theme,
		private kb: KeybindingsManager,
		private done: (r: Candidate[] | undefined) => void,
	) {}

	handleInput(data: string): void {
		if (this.kb.matches(data, "tui.select.cancel")) return this.done(undefined);
		if (this.kb.matches(data, "tui.select.up") || data === "k") {
			this.cursor = (this.cursor - 1 + this.items.length) % this.items.length;
		} else if (this.kb.matches(data, "tui.select.down") || data === "j") {
			this.cursor = (this.cursor + 1) % this.items.length;
		} else if (data === " ") {
			if (this.selected.has(this.cursor)) this.selected.delete(this.cursor);
			else this.selected.add(this.cursor);
		} else if (data === "a") {
			if (this.selected.size === this.items.length) this.selected.clear();
			else this.items.forEach((_, i) => this.selected.add(i));
		} else if (this.kb.matches(data, "tui.select.confirm")) {
			const chosen = this.selected.size > 0 ? [...this.selected].sort((a, b) => a - b) : [this.cursor];
			return this.done(chosen.map((i) => this.items[i]!));
		} else return;
		this.invalidate();
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const th = this.theme;
		const lines: string[] = [th.fg("accent", th.bold(" 📌 Pin from last reply")), ""];
		const [start, end] = windowAround(this.cursor, this.items.length, 15);
		if (start > 0) lines.push(th.fg("dim", `  ↑ ${start} more`));
		for (let i = start; i < end; i++) {
			const c = this.items[i]!;
			const box = this.selected.has(i) ? th.fg("success", "[x]") : th.fg("dim", "[ ]");
			const pointer = i === this.cursor ? th.fg("accent", "›") : " ";
			const ctx = c.context ? `  ${th.fg("dim", oneLine(c.context))}` : "";
			lines.push(`${pointer} ${box} ${th.fg("text", oneLine(c.value))}${ctx}`);
		}
		if (end < this.items.length) lines.push(th.fg("dim", `  ↓ ${this.items.length - end} more`));
		lines.push("");
		lines.push(th.fg("dim", "  space toggle · a all · enter pin (selected or current) · esc cancel"));
		this.cachedWidth = width;
		this.cachedLines = lines.map((l) => truncateToWidth(l, width));
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

const PinItem = Type.Object({
	label: Type.String({ description: "Short description, e.g. 'test accounts (blocked spot)'" }),
	value: Type.String({ description: "The exact value(s) to keep handy: ids, url, command..." }),
});

const PinParams = Type.Object({
	action: StringEnum(["add", "list", "remove"] as const),
	items: Type.Optional(Type.Array(PinItem, { description: "Pins to add (for add)" })),
	ids: Type.Optional(Type.Array(Type.Number(), { description: "Pin ids to remove (for remove)" })),
});

export default function (pi: ExtensionAPI) {
	let pins: Pin[] = [];
	let nextId = 1;
	let visible = true; // side panel (fullscreen) or widget (regular mode)
	let panelWidth = loadPanelWidth();
	let tuiRef: TUI | undefined;
	let themeRef: Theme | undefined;
	let wrapper: TaggedRoot | undefined;
	let host: LayoutHost | undefined;
	let panelContent: { invalidate(): void } | undefined;

	const apply = (event: PinEvent): void => {
		if (event.op === "add") {
			for (const p of event.pins) {
				pins.push(p);
				nextId = Math.max(nextId, p.id + 1);
			}
		} else if (event.op === "remove") {
			pins = pins.filter((p) => !event.ids.includes(p.id));
		} else {
			pins = [];
		}
	};

	const makePins = (items: { label?: string; value: string }[], source: PinSource): Pin[] =>
		items.map((it) => ({ id: nextId++, label: it.label?.trim() || undefined, value: it.value.trim(), source }));

	// --- Side panel (fullscreen mode) ------------------------------------------------

	const renderPanel = (width: number): string[] => {
		const th = themeRef;
		if (!th) return [];
		const w = Math.max(10, width - 1);
		const out: string[] = [
			` ${th.fg("accent", th.bold("📌 Pins"))} ${th.fg("dim", `${pins.length}`)}`,
			` ${th.fg("dim", "alt+p board · /pin")}`,
			"",
		];
		if (pins.length === 0) {
			out.push(` ${th.fg("dim", "No pins yet.")}`);
			return out;
		}
		for (const p of pins) {
			const mark = th.fg("dim", p.source === "agent" ? "◆" : "●");
			const label = p.label ? ` ${th.fg("muted", th.bold(p.label))}` : "";
			const head = `${th.fg("accent", `#${p.id}`)}${label} ${mark}`;
			for (const l of wrapTextWithAnsi(head, w)) out.push(` ${l}`);
			for (const raw of p.value.split("\n")) {
				for (const l of wrapTextWithAnsi(th.fg("text", raw), w - 1)) out.push(`  ${l}`);
			}
			out.push("");
		}
		return out.map((l) => truncateToWidth(l, width));
	};

	const mountPanel = (tui: TUI): void => {
		if (!isViewportTUI(tui)) return; // regular mode: widget fallback
		const h = tui as LayoutHost;
		const current = h.layoutRoot as TaggedRoot | undefined;
		if (!current || current === wrapper) return;
		const inner = current[INNER_ROOT] ?? current;

		let cache: { width: number; lines: string[] } | undefined;
		const content = {
			render(width: number): string[] {
				if (cache?.width !== width) cache = { width, lines: renderPanel(width) };
				return cache.lines;
			},
			invalidate() {
				cache = undefined;
			},
		};
		let dragging = false;
		const border = {
			render: (): string[] => {
				const glyph = dragging ? "┃" : "│";
				const bar = themeRef ? themeRef.fg(dragging ? "accent" : "borderMuted", glyph) : glyph;
				return Array.from({ length: h.terminal.rows }, () => bar); // clipped to allocated height
			},
			invalidate() {},
			// Drag the border to resize: press captures the mouse, drags follow the pointer, release saves.
			handleMouse: (event: TuiMouseEvent): { handled: true; capture?: true; render?: true } | undefined => {
				if (event.type === "press" && event.button === "left") {
					dragging = true;
					return { handled: true, capture: true };
				}
				if (!dragging) return undefined;
				if (event.type === "drag") {
					const cols = h.terminal.columns;
					const next = Math.max(MIN_PANEL_WIDTH, Math.min(cols - MIN_CHAT_WIDTH, cols - event.screenX));
					if (next !== panelWidth) setPanelWidth(next);
				} else if (event.type === "release") {
					dragging = false;
					savePanelWidth(panelWidth);
					return { handled: true, render: true }; // release doesn't redraw by default; un-highlight border
				}
				return { handled: true };
			},
		};
		const pinsScroll = new ScrollView(content, { follow: "end", overscroll: "contain", scrollbar: "auto" });
		const sidebar = new HStack([
			{ component: border, basis: 1, grow: 0, shrink: 0 },
			{ component: pinsScroll, basis: 0, grow: 1, shrink: 1 },
		]);
		// pi-tui's wheel fallback hands leftover scroll (at top/bottom, or when the pins fit) to the main
		// transcript even with overscroll "contain". Handling the wheel here stops it reaching the chat.
		sidebar.handleMouse = (event: TuiMouseEvent): ReturnType<HStack["handleMouse"]> => {
			if (event.type !== "wheel" || !event.wheelDelta) return undefined;
			pinsScroll.scrollBy(event.wheelDelta);
			const target = {
				component: sidebar,
				originX: event.screenX - event.x,
				originY: event.screenY - event.y,
				width: event.width,
				height: event.height,
			};
			return { handled: true, target };
		};
		const sidebarEntry = () => ({
			basis: panelWidth,
			grow: 0,
			shrink: 1, // squeezed toward MIN_PANEL_WIDTH when the terminal is narrow; the chat keeps MIN_CHAT_WIDTH
			minSize: MIN_PANEL_WIDTH,
			visible: (vp: { width: number }) => visible && vp.width >= MIN_PANEL_WIDTH + MIN_CHAT_WIDTH,
		});
		const root: HStack & TaggedRoot = new HStack([
			{ component: inner, basis: 0, grow: 1, shrink: 1, minSize: MIN_CHAT_WIDTH },
			{ component: sidebar, ...sidebarEntry() },
		]);
		// Stack entries are fixed at add time; re-adding the sidebar (it stays last) applies the new width.
		const setPanelWidth = (width: number): void => {
			panelWidth = width;
			root.removeChild(sidebar);
			root.addChild(sidebar, sidebarEntry());
			h.requestRender();
		};
		root[INNER_ROOT] = inner;
		h.setLayoutRoot(root);
		wrapper = root;
		host = h;
		panelContent = content;
	};

	const unmountPanel = (): void => {
		const inner = wrapper?.[INNER_ROOT];
		if (host && inner && host.layoutRoot === wrapper) host.setLayoutRoot(inner);
		wrapper = undefined;
		host = undefined;
		panelContent = undefined;
	};

	// The widget is how we get hold of the TUI. In fullscreen it renders nothing (the panel shows pins);
	// in regular mode it's the fallback compact list.
	const installWidget = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
			tuiRef = tui;
			themeRef = theme;
			mountPanel(tui);
			return {
				render(width: number): string[] {
					if (wrapper || !visible || pins.length === 0) return [];
					const shown = pins.slice(-WIDGET_MAX_PINS);
					const older = pins.length - shown.length;
					const header =
						theme.fg("accent", "📌 Pins") +
						theme.fg("dim", ` (${pins.length}${older ? `, ${older} older` : ""}) · alt+p board`);
					return [header, ...shown.map((p) => `  ${renderPinLine(p, theme)}`)].map((l) =>
						truncateToWidth(l, width),
					);
				},
				invalidate() {
					panelContent?.invalidate();
				},
			};
		});
	};

	const refreshWidget = (_ctx?: ExtensionContext): void => {
		panelContent?.invalidate();
		tuiRef?.requestRender();
	};

	const togglePanel = (ctx: ExtensionContext): void => {
		visible = !visible;
		refreshWidget(ctx);
		if (visible && wrapper && (host?.terminal.columns ?? 0) < MIN_PANEL_WIDTH + MIN_CHAT_WIDTH) {
			ctx.ui.notify(`Terminal narrower than ${MIN_PANEL_WIDTH + MIN_CHAT_WIDTH} cols — panel stays hidden`, "info");
		}
	};

	const reconstruct = (ctx: ExtensionContext): void => {
		pins = [];
		nextId = 1;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
				apply(entry.data as PinEvent);
			} else if (
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolName === "pin" &&
				!entry.message.isError
			) {
				const details = entry.message.details as PinToolDetails | undefined;
				if (details?.event) apply(details.event);
			}
		}
		refreshWidget(ctx);
	};

	const userEvent = (event: PinEvent, ctx: ExtensionContext): void => {
		pi.appendEntry(ENTRY_TYPE, event);
		apply(event);
		refreshWidget(ctx);
	};

	const lastAssistantText = (ctx: ExtensionContext): string | undefined => {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i]!;
			if (e.type !== "message" || e.message.role !== "assistant") continue;
			const text = e.message.content
				.flatMap((c) => (c.type === "text" ? [c.text] : []))
				.join("\n")
				.trim();
			if (text) return text;
		}
		return undefined;
	};

	const pickFromLastReply = async (ctx: ExtensionContext): Promise<void> => {
		const text = lastAssistantText(ctx);
		const candidates = text ? extractCandidates(text) : [];
		if (candidates.length === 0) {
			ctx.ui.notify("Nothing pinnable found in the last reply — use /pin <text>", "warning");
			return;
		}
		const chosen = await ctx.ui.custom<Candidate[] | undefined>(
			(_tui, theme, kb, done) => new CandidatePicker(candidates, theme, kb, done),
			{ overlay: true, overlayOptions: { anchor: "center", width: "80%", maxHeight: 24 } },
		);
		if (!chosen?.length) return;
		const added = makePins(
			chosen.map((c) => ({ label: c.context?.slice(0, 60), value: c.value })),
			"user",
		);
		userEvent({ op: "add", pins: added }, ctx);
		ctx.ui.notify(`Pinned ${added.length}`, "info");
	};

	const openBoard = async (ctx: ExtensionContext): Promise<void> => {
		let index = 0;
		for (;;) {
			const result = await ctx.ui.custom<BoardResult>(
				(_tui, theme, kb, done) => new PinBoard([...pins], theme, kb, done, index),
				{ overlay: true, overlayOptions: { anchor: "center", width: "80%", maxHeight: 28 } },
			);
			switch (result.kind) {
				case "insert":
					ctx.ui.pasteToEditor(result.pin.value);
					return;
				case "copy":
					await copyToClipboard(result.pin.value);
					ctx.ui.notify(`Copied pin #${result.pin.id}`, "info");
					return;
				case "delete":
					userEvent({ op: "remove", ids: [result.pin.id] }, ctx);
					index = result.index;
					continue;
				case "toggleWidget":
					togglePanel(ctx);
					continue;
				case "pick":
					await pickFromLastReply(ctx);
					continue;
				case "close":
					return;
			}
		}
	};

	pi.on("session_start", async (_e, ctx) => {
		reconstruct(ctx);
		installWidget(ctx);
	});
	// Give pi its original layout back before this instance goes away (reload, /new, /resume, quit).
	pi.on("session_shutdown", async () => unmountPanel());
	pi.on("session_tree", async (_e, ctx) => reconstruct(ctx));

	// --- Agent tool -----------------------------------------------------------

	pi.registerTool({
		name: "pin",
		label: "Pin",
		description:
			"Session pin board shown to the user for quick access. add: pin values the user will want again; " +
			"list: show current pins; remove: unpin by id.",
		promptSnippet: "Pin values the user will likely reuse later (DB ids, accounts, URLs, test commands)",
		promptGuidelines: [
			"Proactively call pin(add) right after presenting concrete values the user will likely reuse later in " +
				"this session: DB record ids, account numbers, trade ids, test fixtures, URLs, curl/test commands.",
			"Group related values into one pin (label 'blocked spot test accounts', value '123, 456, 789'). " +
				"Never pin secrets/tokens, trivial or one-off values, or values already pinned.",
			"Don't announce pinning in your reply. Use pin(list) when the user refers to pinned items or pin numbers.",
		],
		parameters: PinParams,
		executionMode: "sequential",

		async execute(_id, params) {
			if (params.action === "list") {
				const text = pins.length
					? pins.map((p) => `#${p.id} ${p.label ? `${p.label}: ` : ""}${p.value}`).join("\n")
					: "No pins";
				return { content: [{ type: "text", text }], details: {} as PinToolDetails };
			}
			if (params.action === "remove") {
				const ids = params.ids ?? [];
				const event: PinEvent = { op: "remove", ids };
				apply(event);
				return {
					content: [{ type: "text", text: `Removed pins ${ids.map((i) => `#${i}`).join(", ")}` }],
					details: { event } as PinToolDetails,
				};
			}
			const items = (params.items ?? []).filter((it) => it.value.trim());
			if (items.length === 0) {
				return {
					content: [{ type: "text", text: "Error: items required for add" }],
					details: { error: "items required" } as PinToolDetails,
					isError: true,
				};
			}
			const event: PinEvent = { op: "add", pins: makePins(items, "agent") };
			apply(event);
			return {
				content: [{ type: "text", text: `Pinned ${event.pins.map((p) => `#${p.id}`).join(", ")}` }],
				details: { event } as PinToolDetails,
			};
		},

		renderCall(args, theme) {
			const n = args.items?.length ?? 0;
			const what = args.action === "add" ? `${n} item${n === 1 ? "" : "s"}` : String(args.action ?? "");
			return new Text(theme.fg("toolTitle", theme.bold("📌 pin ")) + theme.fg("muted", what), 0, 0);
		},

		renderResult(result, _opts, theme) {
			const details = result.details as PinToolDetails | undefined;
			if (details?.error) return new Text(theme.fg("error", details.error), 0, 0);
			if (details?.event?.op === "add") {
				return new Text(details.event.pins.map((p) => renderPinLine(p, theme)).join("\n"), 0, 0);
			}
			const first = result.content[0];
			return new Text(theme.fg("dim", first?.type === "text" ? first.text : ""), 0, 0);
		},
	});

	// Tool results are already persisted by pi; just refresh the widget once they land.
	pi.on("tool_execution_end", async (event, ctx) => {
		if (event.toolName === "pin") refreshWidget(ctx);
	});

	// --- User commands & shortcuts ----------------------------------------------

	pi.registerCommand("pin", {
		description: "Pin text (/pin [label: ]value), or pick values from the last reply (/pin)",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (!text) {
				if (ctx.mode !== "tui") return ctx.ui.notify("/pin picker requires interactive mode", "error");
				return pickFromLastReply(ctx);
			}
			const sep = text.indexOf(": ");
			const hasLabel = sep > 0 && sep <= 40 && !text.slice(0, sep).includes("`");
			const item = hasLabel ? { label: text.slice(0, sep), value: text.slice(sep + 2) } : { value: text };
			const added = makePins([item], "user");
			userEvent({ op: "add", pins: added }, ctx);
			ctx.ui.notify(`Pinned #${added[0]!.id}`, "info");
		},
	});

	pi.registerCommand("pins", {
		description: "Open the pin board (/pins clear to remove all)",
		handler: async (args, ctx) => {
			if (args.trim() === "clear") {
				if (await ctx.ui.confirm("Clear pins?", `Remove all ${pins.length} pins from this session`)) {
					userEvent({ op: "clear" }, ctx);
				}
				return;
			}
			if (ctx.mode !== "tui") return ctx.ui.notify("/pins requires interactive mode", "error");
			return openBoard(ctx);
		},
	});

	pi.registerCommand("pins-panel", {
		description: "Show/hide the pins side panel",
		handler: async (_args, ctx) => togglePanel(ctx),
	});

	pi.registerShortcut("f3", { description: "Show/hide the pins panel", handler: async (ctx) => togglePanel(ctx) });
	pi.registerShortcut("alt+p", { description: "Open pin board", handler: async (ctx) => openBoard(ctx) });
	pi.registerShortcut("alt+shift+p", {
		description: "Pin values from the last reply",
		handler: async (ctx) => pickFromLastReply(ctx),
	});
}
