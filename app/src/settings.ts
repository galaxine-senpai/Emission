// User settings: one typed object in localStorage, with change listeners.
// Nothing here touches the DOM except applying the theme to <html>.

export type ThemeChoice = "system" | "dark" | "light";
export type BackdropChoice = "theme" | "dark" | "light";
export type GlowStyle = "bloom" | "sprites";
export type RtQuality = "low" | "medium" | "high";

export interface Settings {
	theme: ThemeChoice;
	/** The viewer's background. Lights read best on dark. */
	backdrop: BackdropChoice;
	view: "3d" | "2d";
	glow: GlowStyle;
	rayTraced: boolean;
	rtQuality: RtQuality;
	showFps: boolean;
	controllerShown: boolean;
	/** Where the floating controller sits in the viewer, as fractions of
	 * the free space (0 = left/top, 1 = right/bottom). */
	controllerX: number;
	controllerY: number;
	/** Reopened at the next launch. */
	lastComponent: string;
}

const DEFAULTS: Settings = {
	theme: "system",
	backdrop: "theme",
	view: "3d",
	glow: "bloom",
	rayTraced: false,
	rtQuality: "high",
	showFps: false,
	controllerShown: true,
	controllerX: 0.5,
	controllerY: 1,
	lastComponent: "",
};

const KEY = "emission.settings";

function read(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function load(): Settings {
	const s: Settings = { ...DEFAULTS };
	const raw = read(KEY);
	if (raw) {
		try {
			const saved = JSON.parse(raw) as Record<string, unknown>;
			const out = s as unknown as Record<string, unknown>;
			for (const k of Object.keys(DEFAULTS)) {
				if (typeof saved[k] === typeof out[k]) out[k] = saved[k];
			}
		} catch {
			/* corrupt: fall back to defaults */
		}
	} else {
		// Settings from before there was a settings page.
		if (read("emission.view") === "2d") s.view = "2d";
		if (read("emission.glow") === "sprites") s.glow = "sprites";
		if (read("emission.raytraced") === "1") s.rayTraced = true;
	}
	return s;
}

const state = load();
type Listener = (s: Settings, changed: keyof Settings) => void;
const listeners = new Set<Listener>();

export function settings(): Readonly<Settings> {
	return state;
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
	if (state[key] === value) return;
	state[key] = value;
	try {
		localStorage.setItem(KEY, JSON.stringify(state));
	} catch {
		/* no storage: the setting lasts for this session */
	}
	for (const l of listeners) l(state, key);
}

export function onSettingChange(listener: Listener): void {
	listeners.add(listener);
}

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

/** The theme in effect, with "system" resolved. */
export function resolvedTheme(): "dark" | "light" {
	if (state.theme === "system") return systemDark.matches ? "dark" : "light";
	return state.theme;
}

/** The viewer backdrop in effect. */
export function resolvedBackdrop(): "dark" | "light" {
	return state.backdrop === "theme" ? resolvedTheme() : state.backdrop;
}

export function applyTheme(): void {
	document.documentElement.dataset.theme = resolvedTheme();
}

/** Calls back when the theme in effect changes, including the OS switching
 * while "system" is selected. */
export function onThemeChange(cb: () => void): void {
	systemDark.addEventListener("change", () => {
		if (state.theme === "system") {
			applyTheme();
			cb();
		}
	});
	onSettingChange((_s, key) => {
		if (key === "theme") {
			applyTheme();
			cb();
		} else if (key === "backdrop") cb();
	});
}
