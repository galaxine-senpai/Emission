// The pattern builder: its own page of the app. Lights are laid out as they
// sit on the bar and clicked on or off per frame; the frames are then
// arranged into a sequence, either straight through or with the same
// building blocks Photon 2's sequence() helper offers (Alternate, QuintFlash,
// FlashHold and so on).
//
// Everything user- or component-supplied is written with textContent or
// element properties, never as markup.
import type { CompiledComponent, CompiledElement, RGB } from "../engine/types";
import { STANDARD_CHANNELS } from "../engine/types";
import { compileComponent } from "../engine/compiler";
import { parseStateToken } from "../engine/color";
import { deepClone } from "../engine/clone";
import { getDefaultLightStatesByGroup } from "../lua/loader";
import { resolveRawComponent } from "../data";

// ===== Sequence blocks =====
// Each mirrors one call on Photon2.SequenceBuilder (sequence_builder.lua),
// followed optionally by :Stretch(n) and :Do(n).
type BlockKind = "Add" | "Alternate" | "Flash" | "FlashHold" | "Steady" | "Gap" | "Sequential";
interface Block {
	kind: BlockKind;
	/** Frame numbers; 0 is the all-off frame. */
	a: number;
	b: number;
	/** Add: the frames, as typed. FlashHold: the frames to chain. */
	list: string;
	/** Alternate: length of each side. Flash: flashes (1-5). FlashHold: flashes. Steady/Gap: length. */
	n: number;
	/** Alternate: gap after each side. FlashHold: hold length. */
	m: number;
	stretch: number;
	times: number;
}
const FLASH_NAMES = ["", "SingleFlash", "DoubleFlash", "TripleFlash", "QuadFlash", "QuintFlash"];
const BLOCK_LABELS: Record<BlockKind, string> = {
	Add: "Frames in order",
	Alternate: "Alternate",
	Flash: "Flash (single to quint)",
	FlashHold: "Flash, then hold",
	Steady: "Steady",
	Gap: "Gap (all off)",
	Sequential: "Run through frames",
};
const BLOCK_HELP: Record<BlockKind, string> = {
	Add: "Plays the listed frames once, in the order given.",
	Alternate: "Frame A, then frame B, each held for a length, with an optional dark gap after each.",
	Flash: "Flashes frame A a number of times, then frame B the same (leave B at 0 to flash A alone). Five flashes is a quint flash.",
	FlashHold: "Flashes each listed frame, then holds it on before moving to the next.",
	Steady: "Holds one frame on.",
	Gap: "Everything off for a while.",
	Sequential: "Every frame from the first number to the second, counting down if the second is lower.",
};
const newBlock = (kind: BlockKind, frames: number): Block => ({
	kind,
	a: 1,
	b: kind === "Sequential" ? Math.max(1, frames) : frames >= 2 ? 2 : 0,
	list: kind === "FlashHold" ? (frames >= 2 ? "1, 2" : "1") : Array.from({ length: frames }, (_, i) => i + 1).join(", "),
	n: kind === "Flash" ? 5 : kind === "FlashHold" ? 3 : kind === "Alternate" ? 2 : 4,
	m: kind === "FlashHold" ? 4 : 0,
	stretch: 1,
	times: 1,
});
const parseList = (text: string): number[] =>
	text
		.split(/[\s,]+/)
		.map((t) => parseInt(t, 10))
		.filter((n) => Number.isFinite(n) && n >= 0);
const whole = (v: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(Number.isFinite(v) ? v : min)));

function blockSteps(b: Block): number[] {
	let out: number[] = [];
	const push = (frame: number, count: number) => {
		for (let i = 0; i < count; i++) out.push(frame);
	};
	switch (b.kind) {
		case "Add":
			out = parseList(b.list);
			break;
		case "Alternate":
			push(b.a, b.n);
			push(0, b.m);
			push(b.b, b.n);
			push(0, b.m);
			break;
		case "Flash":
			for (const frame of b.b > 0 ? [b.a, b.b] : [b.a]) for (let i = 0; i < b.n; i++) out.push(frame, 0);
			break;
		case "FlashHold":
			for (const frame of parseList(b.list)) {
				for (let i = 0; i < b.n; i++) out.push(frame, 0);
				push(frame, b.m);
				out.push(0);
			}
			break;
		case "Steady":
			push(b.a, b.n);
			break;
		case "Gap":
			push(0, b.n);
			break;
		case "Sequential":
			if (b.a <= b.b) for (let i = b.a; i <= b.b; i++) out.push(i);
			else for (let i = b.a; i >= b.b; i--) out.push(i);
			break;
	}
	if (b.stretch > 1) out = out.flatMap((f) => Array<number>(b.stretch).fill(f));
	const once = out;
	for (let i = 1; i < b.times; i++) out = out.concat(once);
	return out;
}

function blockLua(b: Block): string {
	let call: string;
	switch (b.kind) {
		case "Add":
			call = `:Add( ${parseList(b.list).join(", ")} )`;
			break;
		case "Alternate":
			call = `:Alternate( ${b.a}, ${b.b}, ${b.n}${b.m ? `, ${b.m}` : ""} )`;
			break;
		case "Flash":
			call = `:${FLASH_NAMES[b.n]}( ${b.a}${b.b > 0 ? `, ${b.b}` : ""} )`;
			break;
		case "FlashHold":
			call = `:FlashHold( { ${parseList(b.list).join(", ")} }, ${b.n}, ${b.m} )`;
			break;
		case "Steady":
			call = `:Steady( ${b.a}, ${b.n} )`;
			break;
		case "Gap":
			call = `:Gap( ${b.n} )`;
			break;
		case "Sequential":
			call = `:Sequential( ${b.a}, ${b.b} )`;
			break;
	}
	return call + (b.stretch > 1 ? `:Stretch( ${b.stretch} )` : "") + (b.times > 1 ? `:Do( ${b.times} )` : "");
}

// ===== Draft =====
interface NewLight {
	id: number;
	x: number;
	y: number;
	z: number;
	yaw: number;
}
interface Draft {
	name: string;
	channel: string;
	mode: string;
	customChannel: string;
	customMode: string;
	/** Flashes per second is easier to think in than seconds per frame. */
	rate: number;
	off: "OFF" | "~OFF" | "PASS";
	/** frames[i][lightKey] = state name; a light not listed is off. */
	frames: Array<Record<string, string>>;
	/** Simple sequence: how long each frame is held, and a gap after each. */
	hold: number[];
	gap: number;
	advanced: boolean;
	blocks: Block[];
	newLights: NewLight[];
	paint: string;
	frame: number;
}
const drafts = new Map<string, Draft>();
let nextLightId = 1;

function nextName(c: CompiledComponent): string {
	let n = 1;
	while (c.segments[`Custom${n}`]) n++;
	return `Custom${n}`;
}
function draftFor(c: CompiledComponent): Draft {
	let d = drafts.get(c.id);
	if (!d) {
		d = {
			name: nextName(c),
			channel: "Emergency.Warning",
			mode: "MODE1",
			customChannel: "",
			customMode: "",
			rate: 12,
			off: "OFF",
			frames: [{}, {}],
			hold: [1, 1],
			gap: 0,
			advanced: false,
			blocks: [],
			newLights: [],
			paint: "",
			frame: 0,
		};
		drafts.set(c.id, d);
	}
	return d;
}

function draftSteps(d: Draft): number[] {
	if (d.advanced) return d.blocks.flatMap(blockSteps).map((f) => (f > d.frames.length ? 0 : f));
	const out: number[] = [];
	d.frames.forEach((_, i) => {
		for (let k = 0; k < Math.max(1, d.hold[i] ?? 1); k++) out.push(i + 1);
		for (let k = 0; k < d.gap; k++) out.push(0);
	});
	return out;
}
function draftLua(d: Draft): string {
	if (!d.advanced) return `{ ${draftSteps(d).join(", ")} }`;
	return d.blocks.length ? "sequence()" + d.blocks.map(blockLua).join("") : "{ }";
}

// ===== Lights =====
interface Light {
	key: string;
	label: string;
	/** Across the bar and front-to-back, as the schematic draws them. */
	u: number;
	v: number;
	states: string[];
	color: (state: string) => string;
	element?: CompiledElement;
	fresh?: NewLight;
}
const NEW_COLORS: Record<string, RGB> = {
	R: { r: 255, g: 40, b: 30 },
	B: { r: 40, g: 90, b: 255 },
	W: { r: 255, g: 255, b: 255 },
	A: { r: 255, g: 170, b: 30 },
	G: { r: 60, g: 255, b: 80 },
};
const rgb = (c: RGB) => `rgb(${Math.round(c.r)} ${Math.round(c.g)} ${Math.round(c.b)})`;
const baseState = (state: string) => parseStateToken(state).base;

function lightsOf(c: CompiledComponent, d: Draft): Light[] {
	const lights: Light[] = [];
	for (const el of c.elements) {
		if (!el.isVisual) continue;
		const states = Object.keys(el.states).filter((s) => s !== "PASS" && baseState(s) !== "OFF");
		lights.push({
			key: `e${el.index}`,
			label: `${el.index} · ${el.templateName}`,
			u: el.position.y,
			v: el.position.x,
			states,
			color: (state) => {
				const st = el.states[state] ?? el.states[baseState(state)];
				return st ? rgb(st.color) : "#8a8f98";
			},
			element: el,
		});
	}
	for (const nl of d.newLights) {
		lights.push({
			key: `n${nl.id}`,
			label: `New light ${nl.id}`,
			u: nl.y,
			v: nl.x,
			states: Object.keys(NEW_COLORS),
			color: (state) => (NEW_COLORS[baseState(state)] ? rgb(NEW_COLORS[baseState(state)]) : "#8a8f98"),
			fresh: nl,
		});
	}
	return lights;
}

/** Where each light's pad goes on the board, in 0..1. Lights are grouped
 * into front-to-back rows and spread across each row in their real order,
 * with a minimum spacing so stacked lights stay separately clickable. */
function boardLayout(lights: Light[]): { at: Map<string, { x: number; y: number }>; rows: number; perRow: number } {
	const at = new Map<string, { x: number; y: number }>();
	if (lights.length === 0) return { at, rows: 1, perRow: 1 };
	const vs = lights.map((l) => l.v);
	const depth = Math.max(...vs) - Math.min(...vs);
	const sorted = [...lights].sort((a, b) => a.v - b.v);
	const rows: Light[][] = [];
	let rowAt = -Infinity;
	for (const l of sorted) {
		if (l.v - rowAt > Math.max(1, depth * 0.12)) {
			rows.push([]);
			rowAt = l.v;
		}
		rows[rows.length - 1].push(l);
	}
	const us = lights.map((l) => l.u);
	const lo = Math.min(...us);
	const width = Math.max(...us) - lo || 1;
	const perRow = Math.max(...rows.map((r) => r.length));
	const minGap = 1 / Math.max(perRow * 1.6, 8);
	rows.forEach((row, r) => {
		row.sort((a, b) => a.u - b.u);
		let xs = row.map((l) => (l.u - lo) / width);
		for (let i = 1; i < xs.length; i++) xs[i] = Math.max(xs[i], xs[i - 1] + minGap);
		const over = xs[xs.length - 1];
		if (over > 1) xs = xs.map((x) => x / over);
		// A single light, or a row of stacked lights, sits in the middle.
		if (row.length === 1) xs = [(row[0].u - lo) / width];
		row.forEach((l, i) => at.set(l.key, { x: xs[i], y: rows.length === 1 ? 0.5 : r / (rows.length - 1) }));
	});
	return { at, rows: rows.length, perRow };
}

// ===== Page =====
export interface PatternBuilderHooks {
	/** The pattern was added: the recompiled lightbar, and what switches it on. */
	onCommit: (updated: CompiledComponent, channel: string, mode: string) => void;
	notify: (message: string) => void;
}

let stopPreview: (() => void) | null = null;
/** Stop the preview timer; call when the page is closed. */
export function closePatternBuilder() {
	stopPreview?.();
	stopPreview = null;
}

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] => {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text) node.textContent = text;
	return node;
};
function field(label: string, control: HTMLElement, help = ""): HTMLElement {
	const wrap = h("label", "pb-field");
	wrap.append(h("span", "pb-field-label", label), control);
	if (help) wrap.title = help;
	return wrap;
}
function numberInput(value: number, min: number, max: number, onChange: (v: number) => void, step = 1): HTMLInputElement {
	const input = h("input");
	input.type = "number";
	input.min = String(min);
	input.max = String(max);
	input.step = String(step);
	input.value = String(value);
	input.onchange = () => {
		const v = step === 1 ? whole(parseFloat(input.value), min, max) : Math.min(max, Math.max(min, parseFloat(input.value) || min));
		input.value = String(v);
		onChange(v);
	};
	return input;
}
function select<T extends string>(options: Array<[T, string]>, value: T, onChange: (v: T) => void): HTMLSelectElement {
	const sel = h("select");
	for (const [v, label] of options) {
		const opt = h("option", "", label);
		opt.value = v;
		sel.append(opt);
	}
	sel.value = value;
	sel.onchange = () => onChange(sel.value as T);
	return sel;
}

export function renderPatternBuilder(root: HTMLElement, component: CompiledComponent, hooks: PatternBuilderHooks) {
	closePatternBuilder();
	const d = draftFor(component);
	const lights = lightsOf(component, d);
	const rerender = () => renderPatternBuilder(root, component, hooks);
	d.frame = Math.min(d.frame, d.frames.length - 1);

	// What can be painted: every state some light has, the common colours first.
	const order = ["R", "B", "W", "A", "G"];
	const palette = [...new Set(lights.flatMap((l) => l.states))].sort((a, b) => {
		const ia = order.indexOf(a);
		const ib = order.indexOf(b);
		return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
	});
	if (!palette.includes(d.paint)) d.paint = palette[0] ?? "";
	const swatch = (state: string) => lights.find((l) => l.states.includes(state))?.color(state) ?? "#8a8f98";

	root.textContent = "";
	const main = h("div", "pb-main");
	const side = h("div", "pb-side");
	root.append(main, side);

	// ----- Paint bar -----
	const paintBar = h("div", "pb-paint");
	paintBar.append(h("span", "pb-label", "Colour"));
	const shown = palette.slice(0, 8);
	if (d.paint && !shown.includes(d.paint)) shown.push(d.paint);
	for (const state of shown) {
		const btn = h("button", "pb-swatch" + (state === d.paint ? " active" : ""), state);
		btn.style.setProperty("--c", swatch(state));
		btn.title = `Paint with ${state}`;
		btn.onclick = () => {
			d.paint = state;
			rerender();
		};
		paintBar.append(btn);
	}
	if (palette.length > shown.length) {
		paintBar.append(
			select<string>([["", "More…"], ...palette.filter((s) => !shown.includes(s)).map((s): [string, string] => [s, s])], "", (v) => {
				if (v) d.paint = v;
				rerender();
			}),
		);
	}
	const tools = h("div", "pb-tools");
	const tool = (label: string, title: string, run: () => void) => {
		const btn = h("button", "quiet", label);
		btn.title = title;
		btn.onclick = () => {
			run();
			rerender();
		};
		tools.append(btn);
	};
	const frame = () => d.frames[d.frame];
	tool("All on", "Light every light in this frame with the chosen colour", () => {
		for (const l of lights) if (l.states.includes(d.paint)) frame()[l.key] = d.paint;
	});
	tool("Clear", "Turn every light off in this frame", () => (d.frames[d.frame] = {}));
	tool("Invert", "Swap lit and unlit lights in this frame", () => {
		const next: Record<string, string> = {};
		for (const l of lights) if (!frame()[l.key] && l.states.includes(d.paint)) next[l.key] = d.paint;
		d.frames[d.frame] = next;
	});
	tool("Mirror", "Copy the left half of this frame onto the right", () => {
		const layout = boardLayout(lights).at;
		for (const l of lights) {
			const p = layout.get(l.key)!;
			if (p.x <= 0.5) continue;
			const twin = lights
				.filter((o) => layout.get(o.key)!.x < 0.5)
				.sort((a, b) => Math.hypot(layout.get(a.key)!.x - (1 - p.x), layout.get(a.key)!.y - p.y) - Math.hypot(layout.get(b.key)!.x - (1 - p.x), layout.get(b.key)!.y - p.y))[0];
			const state = twin && frame()[twin.key];
			if (state && l.states.includes(state)) frame()[l.key] = state;
			else delete frame()[l.key];
		}
	});
	paintBar.append(tools);
	main.append(paintBar);

	// ----- Board -----
	const board = h("div", "pb-board");
	const layout = boardLayout(lights);
	const pads = new Map<string, HTMLButtonElement>();
	const showFrame = (index: number) => {
		const f = index < 0 ? {} : d.frames[index] ?? {};
		for (const l of lights) {
			const pad = pads.get(l.key)!;
			const state = f[l.key];
			pad.classList.toggle("on", !!state);
			if (state) pad.style.setProperty("--c", l.color(state));
			pad.dataset.state = state ?? "";
		}
	};
	if (lights.length === 0) {
		board.append(h("div", "empty-state", "This lightbar has no lights yet. Add some under Lights, on the right."));
	} else {
		const inner = h("div", "pb-board-inner");
		inner.style.setProperty("--rows", String(layout.rows));
		const size = Math.max(18, Math.min(44, Math.floor(760 / (layout.perRow * 1.5)), Math.floor(400 / (layout.rows * 1.9))));
		inner.style.setProperty("--pad", `${size}px`);
		// Dragging across pads paints them all the way the first one went.
		let painting: "on" | "off" | null = null;
		const apply = (l: Light) => {
			if (painting === "on" && l.states.includes(d.paint)) frame()[l.key] = d.paint;
			else if (painting === "off") delete frame()[l.key];
			showFrame(d.frame);
			refreshThumb(d.frame);
			refreshSequence();
		};
		for (const l of lights) {
			const p = layout.at.get(l.key)!;
			const pad = h("button", "pb-pad");
			pad.style.left = `${(p.x * 100).toFixed(2)}%`;
			pad.style.top = `${(p.y * 100).toFixed(2)}%`;
			pad.title = l.label + (l.states.includes(d.paint) ? "" : ` (has no ${d.paint || "colour"} state)`);
			pad.setAttribute("aria-label", l.label);
			if (!l.states.includes(d.paint)) pad.classList.add("unavailable");
			pad.onpointerdown = (e) => {
				if (e.button !== 0) return;
				painting = frame()[l.key] === d.paint || (frame()[l.key] && !l.states.includes(d.paint)) ? "off" : "on";
				pad.releasePointerCapture?.(e.pointerId);
				apply(l);
			};
			pad.onpointerenter = () => {
				if (painting) apply(l);
			};
			// Keyboard: Enter and Space arrive as a click with no pointer.
			pad.onclick = (e) => {
				if (e.detail !== 0) return;
				painting = frame()[l.key] ? "off" : "on";
				apply(l);
				painting = null;
			};
			pads.set(l.key, pad);
			inner.append(pad);
		}
		const end = () => (painting = null);
		window.addEventListener("pointerup", end);
		window.addEventListener("pointercancel", end);
		const previous = stopPreview;
		stopPreview = () => {
			previous?.();
			window.removeEventListener("pointerup", end);
			window.removeEventListener("pointercancel", end);
		};
		board.append(inner);
		board.append(h("div", "pb-board-caption", "Front of the bar at the bottom. Click a light to turn it on in this frame, drag to paint several."));
	}
	main.append(board);

	// ----- Frames -----
	const framesBar = h("div", "pb-frames");
	const thumbs: HTMLElement[] = [];
	const drawThumb = (el: HTMLElement, index: number) => {
		el.textContent = "";
		for (const l of lights) {
			const p = layout.at.get(l.key)!;
			const state = d.frames[index]?.[l.key];
			const dot = h("i");
			dot.style.left = `${(p.x * 100).toFixed(1)}%`;
			dot.style.top = `${(p.y * 100).toFixed(1)}%`;
			if (state) dot.style.background = l.color(state);
			el.append(dot);
		}
	};
	function refreshThumb(index: number) {
		if (thumbs[index]) drawThumb(thumbs[index], index);
	}
	d.frames.forEach((_, i) => {
		const card = h("div", "pb-frame" + (i === d.frame ? " active" : ""));
		const pick = h("button", "pb-frame-pick");
		pick.title = `Edit frame ${i + 1}`;
		const thumb = h("span", "pb-thumb");
		drawThumb(thumb, i);
		thumbs.push(thumb);
		pick.append(thumb, h("span", "pb-frame-no", String(i + 1)));
		pick.onclick = () => {
			d.frame = i;
			rerender();
		};
		card.append(pick);
		if (!d.advanced) {
			const hold = numberInput(d.hold[i] ?? 1, 1, 64, (v) => {
				d.hold[i] = v;
				refreshSequence();
			});
			hold.title = "How many steps this frame is held for";
			card.append(hold);
		}
		framesBar.append(card);
	});
	const frameTools = h("div", "pb-frame-tools");
	const frameTool = (label: string, title: string, run: () => void, disabled = false) => {
		const btn = h("button", "", label);
		btn.title = title;
		btn.disabled = disabled;
		btn.onclick = () => {
			run();
			rerender();
		};
		frameTools.append(btn);
	};
	frameTool("+ Frame", "Add an empty frame", () => {
		d.frames.push({});
		d.hold.push(1);
		d.frame = d.frames.length - 1;
	}, d.frames.length >= 32);
	frameTool("Duplicate", "Copy this frame", () => {
		d.frames.splice(d.frame + 1, 0, { ...frame() });
		d.hold.splice(d.frame + 1, 0, d.hold[d.frame] ?? 1);
		d.frame++;
	}, d.frames.length >= 32);
	frameTool("Opposite", "Add a frame with exactly the lights this one leaves off", () => {
		const next: Record<string, string> = {};
		for (const l of lights) if (!frame()[l.key] && l.states.includes(d.paint)) next[l.key] = d.paint;
		d.frames.splice(d.frame + 1, 0, next);
		d.hold.splice(d.frame + 1, 0, d.hold[d.frame] ?? 1);
		d.frame++;
	}, d.frames.length >= 32);
	frameTool("Delete", "Remove this frame", () => {
		d.frames.splice(d.frame, 1);
		d.hold.splice(d.frame, 1);
		d.frame = Math.max(0, d.frame - 1);
	}, d.frames.length <= 1);
	framesBar.append(frameTools);
	main.append(framesBar);

	// ----- Sequence strip and preview -----
	const seqBox = h("div", "pb-sequence");
	const play = h("button", "primary", "Preview");
	const seqStrip = h("div", "pb-steps");
	const seqInfo = h("span", "pb-seq-info");
	seqBox.append(play, seqStrip, seqInfo);
	main.append(seqBox);
	const lua = h("code", "pb-lua");
	let stepCells: HTMLElement[] = [];
	function refreshSequence() {
		const steps = draftSteps(d);
		seqStrip.textContent = "";
		stepCells = steps.slice(0, 240).map((f) => {
			const cell = h("i", f === 0 ? "off" : "", f === 0 ? "" : String(f));
			seqStrip.append(cell);
			return cell;
		});
		const seconds = steps.length / d.rate;
		seqInfo.textContent = steps.length ? `${steps.length} steps · ${seconds.toFixed(seconds < 10 ? 2 : 1)} s a cycle` : "No steps yet";
		lua.textContent = draftLua(d);
	}
	let timer = 0;
	const stop = () => {
		if (!timer) return;
		clearInterval(timer);
		timer = 0;
		play.textContent = "Preview";
		stepCells.forEach((c) => c.classList.remove("now"));
		showFrame(d.frame);
	};
	play.onclick = () => {
		if (timer) return stop();
		const steps = draftSteps(d);
		if (steps.length === 0) return hooks.notify("The sequence has no steps to play.");
		let i = 0;
		play.textContent = "Stop";
		const tick = () => {
			stepCells.forEach((c, k) => c.classList.toggle("now", k === i));
			showFrame(steps[i] - 1);
			i = (i + 1) % steps.length;
		};
		tick();
		timer = window.setInterval(tick, 1000 / d.rate);
	};
	{
		const previous = stopPreview;
		stopPreview = () => {
			previous?.();
			stop();
		};
	}

	// ----- Side: pattern -----
	const section = (title: string, hint = "") => {
		const box = h("section", "pb-section");
		box.append(h("h3", "", title));
		if (hint) box.append(h("p", "pb-hint", hint));
		side.append(box);
		return box;
	};
	const pattern = section("Pattern");
	const name = h("input");
	name.type = "text";
	name.value = d.name;
	name.spellcheck = false;
	name.onchange = () => (d.name = name.value.trim() || d.name);
	pattern.append(field("Name", name, "The segment's name in the component file"));
	const channels = [...Object.keys(STANDARD_CHANNELS), "custom"];
	pattern.append(
		field(
			"Switched on by",
			select(channels.map((c): [string, string] => [c, c === "custom" ? "Another channel…" : c]), d.channel, (v) => {
				d.channel = v;
				d.mode = STANDARD_CHANNELS[v]?.[0] ?? "ON";
				rerender();
			}),
		),
	);
	if (d.channel === "custom") {
		const ch = h("input");
		ch.type = "text";
		ch.placeholder = "Emergency.Custom";
		ch.value = d.customChannel;
		ch.onchange = () => (d.customChannel = ch.value.trim());
		const mo = h("input");
		mo.type = "text";
		mo.placeholder = "ON";
		mo.value = d.customMode;
		mo.onchange = () => (d.customMode = mo.value.trim());
		pattern.append(field("Channel", ch), field("Mode", mo));
	} else {
		const modes = STANDARD_CHANNELS[d.channel] ?? [];
		if (!modes.includes(d.mode)) d.mode = modes[0] ?? "ON";
		pattern.append(field("Mode", select(modes.map((m): [string, string] => [m, m]), d.mode, (v) => (d.mode = v))));
	}
	pattern.append(
		field(
			"Speed (steps a second)",
			numberInput(d.rate, 1, 60, (v) => {
				d.rate = v;
				stop();
				refreshSequence();
			}),
			"Photon 2's default is 24 steps a second",
		),
	);
	pattern.append(
		field(
			"When idle",
			select<Draft["off"]>(
				[
					["OFF", "Lights off"],
					["~OFF", "Lights fade off"],
					["PASS", "Leave lights to other patterns"],
				],
				d.off,
				(v) => (d.off = v),
			),
		),
	);

	// ----- Side: sequence -----
	const seq = section("Sequence");
	const modeSwitch = h("div", "segmented");
	for (const [value, label] of [
		[false, "In order"],
		[true, "Advanced"],
	] as const) {
		const btn = h("button", d.advanced === value ? "active" : "", label);
		btn.onclick = () => {
			d.advanced = value;
			if (value && d.blocks.length === 0) d.blocks.push(newBlock("Add", d.frames.length));
			rerender();
		};
		modeSwitch.append(btn);
	}
	seq.append(modeSwitch);
	if (!d.advanced) {
		seq.append(h("p", "pb-hint", "Frames play in order. The number under each frame is how long it is held."));
		seq.append(
			field(
				"Dark gap after each frame",
				numberInput(d.gap, 0, 32, (v) => {
					d.gap = v;
					refreshSequence();
				}),
			),
		);
	} else {
		seq.append(h("p", "pb-hint", "Build the sequence from the same blocks as Photon 2's sequence(). Frame 0 is everything off."));
		const frameNo = (value: number, onChange: (v: number) => void, min = 0) => numberInput(value, min, d.frames.length, onChange);
		d.blocks.forEach((b, i) => {
			const card = h("div", "pb-block");
			const head = h("div", "pb-block-head");
			head.append(
				select<BlockKind>(Object.entries(BLOCK_LABELS) as Array<[BlockKind, string]>, b.kind, (v) => {
					d.blocks[i] = { ...newBlock(v, d.frames.length), stretch: b.stretch, times: b.times };
					rerender();
				}),
			);
			const move = (label: string, title: string, to: number) => {
				const btn = h("button", "quiet", label);
				btn.title = title;
				btn.disabled = to < 0 || to >= d.blocks.length;
				btn.onclick = () => {
					d.blocks.splice(to, 0, d.blocks.splice(i, 1)[0]);
					rerender();
				};
				head.append(btn);
			};
			move("↑", "Move earlier", i - 1);
			move("↓", "Move later", i + 1);
			const remove = h("button", "quiet", "×");
			remove.title = "Remove this block";
			remove.onclick = () => {
				d.blocks.splice(i, 1);
				rerender();
			};
			head.append(remove);
			card.append(head, h("p", "pb-hint", BLOCK_HELP[b.kind]));

			const row = h("div", "pb-block-fields");
			const changed = () => {
				refreshSequence();
				code.textContent = blockLua(b);
			};
			const listInput = (label: string) => {
				const input = h("input");
				input.type = "text";
				input.value = b.list;
				input.spellcheck = false;
				input.onchange = () => {
					b.list = input.value;
					changed();
				};
				row.append(field(label, input, "Frame numbers separated by commas; 0 is everything off"));
			};
			const num = (label: string, key: "a" | "b" | "n" | "m", min: number, max: number) =>
				row.append(field(label, numberInput(b[key], min, max, (v) => ((b[key] = v), changed()))));
			const frameField = (label: string, key: "a" | "b", min = 0) => row.append(field(label, frameNo(b[key], (v) => ((b[key] = v), changed()), min)));
			if (b.kind === "Add") listInput("Frames");
			if (b.kind === "Alternate") {
				frameField("Frame A", "a");
				frameField("Frame B", "b");
				num("Length", "n", 1, 64);
				num("Gap", "m", 0, 64);
			}
			if (b.kind === "Flash") {
				frameField("Frame A", "a", 1);
				frameField("Frame B", "b");
				row.append(
					field(
						"Flashes",
						select(
							FLASH_NAMES.slice(1).map((n, k): [string, string] => [String(k + 1), `${k + 1} · ${n}`]),
							String(b.n),
							(v) => ((b.n = Number(v)), changed()),
						),
					),
				);
			}
			if (b.kind === "FlashHold") {
				listInput("Frames");
				num("Flashes", "n", 1, 16);
				num("Hold", "m", 0, 64);
			}
			if (b.kind === "Steady") {
				frameField("Frame", "a");
				num("Length", "n", 1, 256);
			}
			if (b.kind === "Gap") num("Length", "n", 1, 256);
			if (b.kind === "Sequential") {
				frameField("From", "a", 1);
				frameField("To", "b", 1);
			}
			row.append(
				field("Stretch", numberInput(b.stretch, 1, 32, (v) => ((b.stretch = v), changed())), "Hold every step of this block this many times longer"),
				field("Repeat", numberInput(b.times, 1, 64, (v) => ((b.times = v), changed())), "Play this block this many times (:Do)"),
			);
			const code = h("code", "pb-block-lua", blockLua(b));
			card.append(row, code);
			seq.append(card);
		});
		const add = select<string>([["", "+ Add a block…"], ...(Object.entries(BLOCK_LABELS) as Array<[string, string]>)], "", (v) => {
			if (!v) return;
			d.blocks.push(newBlock(v as BlockKind, d.frames.length));
			rerender();
		});
		add.className = "pb-add-block";
		seq.append(add);
	}
	const luaBox = h("div", "pb-lua-box");
	luaBox.append(h("span", "pb-field-label", "As written in a component file"), lua);
	seq.append(luaBox);

	// ----- Side: lights -----
	const lightBox = section("Lights", "Add lights when building a lightbar from nothing. Positions are in game units; Y runs across the bar.");
	for (const nl of d.newLights) {
		const row = h("div", "pb-light-row");
		row.append(h("span", "pb-light-name", `New ${nl.id}`));
		for (const key of ["x", "y", "z", "yaw"] as const) {
			const input = numberInput(nl[key], -1000, 1000, (v) => {
				nl[key] = v;
				rerender();
			}, 0.5);
			input.title = key;
			input.setAttribute("aria-label", key);
			row.append(input);
		}
		const remove = h("button", "quiet", "×");
		remove.title = "Remove this light";
		remove.onclick = () => {
			d.newLights = d.newLights.filter((o) => o !== nl);
			for (const f of d.frames) delete f[`n${nl.id}`];
			rerender();
		};
		row.append(remove);
		lightBox.append(row);
	}
	const addLight = h("button", "", "+ Add a light");
	addLight.onclick = () => {
		const last = d.newLights[d.newLights.length - 1];
		d.newLights.push({ id: nextLightId++, x: last?.x ?? 0, y: last ? last.y + 8 : 0, z: last?.z ?? 5, yaw: last?.yaw ?? 0 });
		rerender();
	};
	lightBox.append(addLight);

	// ----- Side: start from an existing pattern -----
	const sources = Object.values(component.segments).flatMap((seg) => Object.keys(seg.sequences).map((s): [string, string] => [`${seg.name}\n${s}`, `${seg.name} · ${s}`]));
	if (sources.length) {
		const from = section("Start from", "Copy an existing pattern's frames and timing in here to change it. The original is left alone.");
		from.append(
			select<string>([["", "Choose a pattern…"], ...sources], "", (v) => {
				if (!v) return;
				const [segName, seqName] = v.split("\n");
				const seg = component.segments[segName];
				const steps = seg.sequences[seqName].steps;
				// Only the frames the sequence uses, renumbered from 1.
				const used = [...new Set(steps.filter((f) => f > 0))].sort((a, b) => a - b).slice(0, 32);
				const known = new Set(lights.map((l) => l.key));
				d.frames = used.map((f) => {
					const out: Record<string, string> = {};
					for (const [index, state] of Object.entries(seg.frames[f]?.assignments ?? {})) {
						if (state !== "OFF" && state !== "PASS" && baseState(state) !== "OFF" && known.has(`e${index}`)) out[`e${index}`] = state;
					}
					return out;
				});
				if (d.frames.length === 0) d.frames = [{}];
				d.hold = d.frames.map(() => 1);
				d.advanced = true;
				d.blocks = [{ ...newBlock("Add", 0), list: steps.map((f) => (f > 0 ? used.indexOf(f) + 1 : 0)).join(", ") }];
				const duration = seg.sequences[seqName].frameDuration ?? seg.frameDuration;
				if (duration) d.rate = whole(1 / duration, 1, 60);
				d.frame = 0;
				rerender();
			}),
		);
	}

	// ----- Commit -----
	const commit = h("div", "pb-commit");
	const save = h("button", "primary", "Add to lightbar");
	save.onclick = () => {
		try {
			const result = commitDraft(component, d, lights);
			drafts.delete(component.id);
			closePatternBuilder();
			hooks.onCommit(result.component, result.channel, result.mode);
		} catch (e) {
			hooks.notify((e as Error).message);
		}
	};
	const reset = h("button", "quiet", "Start over");
	reset.onclick = () => {
		drafts.delete(component.id);
		rerender();
	};
	commit.append(save, reset);
	side.append(commit);

	showFrame(d.frame);
	refreshSequence();
}

function commitDraft(component: CompiledComponent, d: Draft, lights: Light[]): { component: CompiledComponent; channel: string; mode: string } {
	const steps = draftSteps(d);
	if (steps.length === 0) throw new Error("The sequence has no steps. Add a block, or switch back to In order.");
	if (!d.frames.some((f) => Object.keys(f).length)) throw new Error("Every frame is dark. Click some lights on first.");

	// Authored component data is loosely shaped; it is rebuilt and checked by
	// compileComponent below.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const raw = deepClone(component.raw) as any;
	const index = new Map<string, number>();
	for (const l of lights) if (l.element) index.set(l.key, l.element.index);
	if (d.newLights.length) {
		raw.Templates ??= {};
		raw.Templates["2D"] ??= {};
		raw.Templates["2D"].Generic ??= { Width: 4, Height: 4, Scale: 1, Detail: "photon/common/blank", Shape: "photon/common/blank" };
		raw.Elements ??= [];
		for (const nl of d.newLights) {
			// Positional slots: [template, Vector, Angle].
			raw.Elements.push(["Generic", { __kind: "Vector", x: nl.x, y: nl.y, z: nl.z }, { __kind: "Angle", p: 0, y: nl.yaw, r: 0 }]);
			index.set(`n${nl.id}`, raw.Elements.length);
		}
	}

	const frames: Record<string, string> = {};
	d.frames.forEach((f, i) => {
		const byState: Record<string, number[]> = {};
		for (const l of lights) (byState[f[l.key] ?? "OFF"] ??= []).push(index.get(l.key)!);
		frames[String(i + 1)] = Object.entries(byState)
			.map(([state, list]) => `[${state}] ${list.join(" ")}`)
			.join(" ");
	});

	const segName = d.name.trim() || nextName(component);
	raw.Segments ??= {};
	raw.Segments[segName] = {
		Off: d.off === "OFF" ? undefined : d.off,
		FrameDuration: 1 / d.rate,
		Frames: frames,
		Sequences: { PATTERN: steps },
	};
	const custom = d.channel === "custom";
	const channel = custom ? d.customChannel || "Emergency.Custom" : d.channel;
	const mode = custom ? d.customMode || "ON" : d.mode;
	raw.Inputs ??= {};
	raw.Inputs[channel] ??= {};
	raw.Inputs[channel][mode] ??= {};
	raw.Inputs[channel][mode][segName] = "PATTERN";
	if (custom) {
		raw.InputPriorities ??= {};
		raw.InputPriorities[channel] ??= 45;
	}
	return {
		component: compileComponent(raw, {
			id: component.id,
			defaultLightStatesByGroup: getDefaultLightStatesByGroup(),
			resolveBase: (name) => resolveRawComponent(name),
		}),
		channel,
		mode,
	};
}
