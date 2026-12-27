import "@fontsource-variable/geist/wght.css";
import "@fontsource-variable/geist-mono/wght.css";
import "./polyfills";
import "./style.css";
import { library, compileLibraryComponent, classifyLibrary, getCategoryTags, getSupportedCount, UNSUPPORTED_CATEGORY } from "./data";
import {
	isEnabled as updatesEnabled,
	setEnabled as setUpdatesEnabled,
	loadAcceptedOverlay,
	checkForUpdates,
	applyUpdates,
	lastSyncedAt,
	resetToBundled,
	type CheckResult,
	type RemoteChange,
} from "./data/remote";
import { compileComponent } from "./engine/compiler";
import { getDefaultLightStatesByGroup } from "./lua/loader";
import { ComponentPlayer } from "./engine/player";
import { LightbarRenderer, SCHEMATIC_PALETTES } from "./render/canvas";
import { Viewer3D, type ModelStatus } from "./render/viewer3d";
import { rtStats } from "./render/rayTrace";
import { resetAssetCaches } from "./render/sourceAssets";
import { clearAssetCache, remoteAssetsAllowed, setRemoteAssetsAllowed } from "./source/assets";
import { STANDARD_CHANNELS, type CompiledComponent } from "./engine/types";
import { renderPatternEditor } from "./ui/patternEditor";
import { renderCodeEditor } from "./ui/codeEditor";
import { renderExportPanel } from "./ui/exportPanel";
import { createBlankComponent } from "./engine/blank";
import { applyTheme, onSettingChange, onThemeChange, resolvedBackdrop, setSetting, settings, type Settings } from "./settings";

declare const __APP_VERSION__: string;

applyTheme();

const ICON = {
	search: `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/></svg>`,
	chevron: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>`,
	close: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>`,
	gear: `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.4" stroke-width="2.6" stroke-dasharray="2.12 2.12" stroke-linecap="butt"/><circle cx="8" cy="8" r="4.2"/><circle cx="8" cy="8" r="1.6"/></svg>`,
	tools: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4h7M12.5 4h1M2.5 8h1M6.5 8h7M2.5 12h5M10.5 12h3"/><circle cx="11" cy="4" r="1.5"/><circle cx="5" cy="8" r="1.5"/><circle cx="9" cy="12" r="1.5"/></svg>`,
	back: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 3.5 5 8l4.5 4.5"/></svg>`,
};

const app = document.getElementById("app")!;
// html-safe: static markup; the only interpolations are the ICON constants above
app.innerHTML = `
  <header class="topbar">
    <span class="brand">Emission</span>
    <button id="library-open" class="picker" aria-haspopup="dialog" aria-controls="library-drawer" title="Choose a lightbar (Ctrl+K)">
      <span id="viewer-title" class="picker-title">Choose a lightbar</span>
      ${ICON.chevron}
    </button>
    <span class="meta" id="viewer-meta"></span>
    <span class="spacer"></span>
    <div class="segmented" role="group" aria-label="Viewer mode">
      <button id="view-3d" data-view="3d">3D</button>
      <button id="view-2d" data-view="2d">Schematic</button>
    </div>
    <button id="workbench-toggle" class="icon-text" aria-expanded="false" aria-controls="workbench" title="Segments, pattern editor, code editor and export">${ICON.tools}<span>Workbench</span></button>
    <button id="settings-open" class="icon-only" aria-label="Settings" title="Settings">${ICON.gear}</button>
  </header>

  <div class="main" id="main">
    <div class="stage-column">
      <main class="stage" id="stage">
        <canvas id="canvas"></canvas>
        <div id="view3d"></div>
        <div id="stage-empty" class="stage-empty">
          <h2>No lightbar on the bench</h2>
          <p>Pick one from the Photon 2 library, or start a blank one and build its patterns yourself.</p>
          <div class="row">
            <button id="empty-browse" class="primary">Browse lightbars</button>
            <button id="empty-new">New custom lightbar</button>
          </div>
        </div>
        <div id="viewer-message" hidden></div>
        <details id="warnings" class="stage-chip warnings" hidden>
          <summary id="warnings-summary"></summary>
          <div id="warnings-list"></div>
        </details>
        <div id="model-status" class="stage-chip" hidden></div>
        <div id="fps-label" class="stage-chip fps" hidden></div>
        <div id="model-consent" hidden>
          <strong>Show the real 3D model?</strong>
          <p>This component's model is not one of those shipped with Emission. Allowing this downloads the files it needs from the Photon 2 repository on GitHub and keeps them in this app's cache.</p>
          <div class="row">
            <button id="consent-allow" class="primary">Download models</button>
            <button id="consent-skip">Lights only</button>
          </div>
        </div>
      </main>

      <section class="controlbox" id="controlbox" aria-label="Control box">
        <div class="controlbox-bar">
          <button id="controls-collapse" class="icon-only small" aria-expanded="true" aria-controls="dashboard" title="Show or hide the controls">${ICON.chevron}</button>
          <span class="controlbox-title">Control box</span>
          <span class="derived-status" id="derived-status"></span>
          <span class="spacer"></span>
          <button id="reset-view" class="quiet">Reset view</button>
          <button id="reset-dash" class="quiet">All off</button>
          <button id="play-pause" class="quiet" title="Pause or resume (Space)">Pause</button>
        </div>
        <div class="dashboard" id="dashboard"></div>
      </section>
    </div>

    <aside class="workbench" id="workbench" aria-label="Workbench" hidden>
      <div class="tabs" role="tablist">
        <button class="tab-btn" data-tab="segments" role="tab">Segments</button>
        <button class="tab-btn" data-tab="pattern" role="tab">Pattern</button>
        <button class="tab-btn" data-tab="code" role="tab">Code</button>
        <button class="tab-btn" data-tab="export" role="tab">Export</button>
        <span class="spacer"></span>
        <button id="workbench-close" class="icon-only small" aria-label="Close workbench">${ICON.close}</button>
      </div>
      <div class="tab-content" id="tab-content"></div>
    </aside>
  </div>

  <div class="scrim" id="library-scrim" hidden></div>
  <aside class="drawer" id="library-drawer" role="dialog" aria-label="Lightbar library" hidden>
    <div class="drawer-head">
      <div class="search">
        ${ICON.search}
        <input type="text" id="search" placeholder="Search lightbars" autocomplete="off" spellcheck="false" />
        <button id="library-close" class="icon-only small" aria-label="Close library">${ICON.close}</button>
      </div>
      <div class="filters" id="category-filters"></div>
    </div>
    <div class="library-list" id="library-list"></div>
    <div class="drawer-foot">
      <button id="new-custom-btn">New custom lightbar</button>
      <div id="upd-status" class="upd-status"></div>
    </div>
  </aside>

  <section class="settings-page" id="settings-page" role="dialog" aria-label="Settings" hidden>
    <div class="settings-head">
      <button id="settings-close" class="icon-text">${ICON.back}<span>Back</span></button>
      <h2>Settings</h2>
    </div>
    <div class="settings-body">
      <nav class="settings-nav" aria-label="Settings sections">
        <a href="#set-appearance">Appearance</a>
        <a href="#set-rendering">Rendering</a>
        <a href="#set-library">Library</a>
        <a href="#set-about">About</a>
      </nav>
      <div class="settings-content">
        <section id="set-appearance">
          <h3>Appearance</h3>
          <div class="setting">
            <div><div class="setting-name">Theme</div><div class="setting-help">System follows your operating system's light or dark setting.</div></div>
            <div class="segmented" data-setting="theme">
              <button data-value="system">System</button><button data-value="dark">Dark</button><button data-value="light">Light</button>
            </div>
          </div>
          <div class="setting">
            <div><div class="setting-name">Viewer backdrop</div><div class="setting-help">What sits behind the lightbar. Lights show strongest against dark; a light backdrop looks closer to daylight.</div></div>
            <div class="segmented" data-setting="backdrop">
              <button data-value="theme">Match theme</button><button data-value="dark">Dark</button><button data-value="light">Light</button>
            </div>
          </div>
        </section>

        <section id="set-rendering">
          <h3>Rendering</h3>
          <div class="setting">
            <div><div class="setting-name">Graphics adapter</div><div class="setting-help" id="gpu-help">The 3D view always asks for the high-performance adapter and draws at the window's full resolution.</div></div>
            <div class="readout" id="gpu-label">Not started</div>
          </div>
          <div class="setting">
            <div><div class="setting-name">Glow</div><div class="setting-help">Bloom spreads the light smoothly. Photon sprites are the flat glow discs the game itself draws.</div></div>
            <div class="segmented" data-setting="glow">
              <button data-value="bloom">Bloom</button><button data-value="sprites">Photon sprites</button>
            </div>
          </div>
          <div class="setting">
            <div><div class="setting-name">Ray-traced lighting <span class="tag">experimental</span></div><div class="setting-help">Lit elements light the model and the ground, with ray-traced shadows. Heavy on the graphics card.</div></div>
            <label class="switch"><input type="checkbox" data-setting="rayTraced" /><span></span></label>
          </div>
          <div class="setting">
            <div><div class="setting-name">Ray-tracing quality</div><div class="setting-help">Low: hard shadows, fewer lights. Medium: soft shadows. High: soft shadows and one bounce of light. Lower it if ray tracing runs slowly; the picture stays at full resolution either way.</div></div>
            <div class="segmented" data-setting="rtQuality">
              <button data-value="low">Low</button><button data-value="medium">Medium</button><button data-value="high">High</button>
            </div>
          </div>
          <div class="setting">
            <div><div class="setting-name">Show frame rate</div><div class="setting-help">A small counter in the corner of the viewer.</div></div>
            <label class="switch"><input type="checkbox" data-setting="showFps" /><span></span></label>
          </div>
        </section>

        <section id="set-library">
          <h3>Library</h3>
          <div class="setting">
            <div><div class="setting-name">Check GitHub for component updates</div><div class="setting-help">Compares the bundled Photon 2 components with the current ones on GitHub. Nothing is downloaded until you review and apply. <span id="upd-settings-status"></span></div></div>
            <label class="switch"><input type="checkbox" id="upd-enabled" /><span></span></label>
          </div>
          <div class="setting">
            <div><div class="setting-name">Check now</div><div class="setting-help">Look for updates straight away.</div></div>
            <button id="upd-check" disabled>Check now</button>
          </div>
          <div class="setting">
            <div><div class="setting-name">Download missing 3D models</div><div class="setting-help">Lets the viewer fetch models that did not ship with Emission from the Photon 2 repository. Off, those components show their lights only.</div></div>
            <label class="switch"><input type="checkbox" id="assets-allowed" /><span></span></label>
          </div>
          <div class="setting">
            <div><div class="setting-name">Downloaded data</div><div class="setting-help">Removes downloaded models and applied component updates, returning to what shipped with the app. <span id="clear-result"></span></div></div>
            <button id="clear-data">Clear downloads</button>
          </div>
        </section>

        <section id="set-about">
          <h3>About</h3>
          <p class="about">Emission <span id="app-version"></span> is an unofficial fan tool. Patterns are read from the real
            <a href="https://github.com/photonle/Photon-v2" target="_blank" rel="noopener">Photon 2</a> component library (MIT). 3D models and textures &copy; Photon and their respective authors, from the
            <a href="https://github.com/photonle/Photon-v2" target="_blank" rel="noopener">Photon 2</a> and
            <a href="https://github.com/photonle/Photon" target="_blank" rel="noopener">Photon 1</a> repositories. Not affiliated with Photon Lighting Group.</p>
          <p class="about">Shortcuts: <kbd>Ctrl</kbd> <kbd>K</kbd> opens the library, <kbd>Space</kbd> pauses, <kbd>Esc</kbd> closes whatever is open.</p>
        </section>
      </div>
    </div>
  </section>

  <div id="upd-modal" hidden>
    <div class="upd-modal-box">
      <h3>Component updates from Photon 2</h3>
      <p class="upd-modal-sub">Fetched from <code>github.com/photonle/Photon-v2</code> (branch <code>main</code>). Nothing is downloaded or loaded until you apply.</p>
      <div id="upd-modal-list"></div>
      <div id="upd-modal-result"></div>
      <div class="upd-modal-actions">
        <button id="upd-apply" class="primary">Apply</button>
        <button id="upd-cancel">Not now</button>
      </div>
    </div>
  </div>
  <div id="toasts" class="toasts" aria-live="polite"></div>
`;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function toast(message: string) {
	const t = document.createElement("div");
	t.className = "toast";
	t.textContent = message;
	$("toasts").append(t);
	setTimeout(() => t.remove(), 6000);
}

// ===== State =====
let current: CompiledComponent | null = null;
let player: ComponentPlayer | null = null;
let renderer: LightbarRenderer | null = null;
let playing = true;
type Tab = "segments" | "pattern" | "code" | "export";
let activeTab: Tab = "segments";
let searchQuery = "";
let activeCategory: string | null = null;
const expandedFiles = new Set<string>();
// The render loop repaints only when something can have visibly changed: it
// advances (and redraws) every frame while playing, and otherwise only after
// an explicit invalidate() -- a new component, a dashboard/segment change, or
// a resize. A paused, settled canvas costs nothing per frame.
let needsRender = true;
function invalidate() {
	needsRender = true;
}

const canvas = $<HTMLCanvasElement>("canvas");
renderer = new LightbarRenderer(canvas);

// ===== Viewer mode (3D model / 2D schematic) =====
let viewMode: "3d" | "2d" = settings().view;
let viewer3d: Viewer3D | null = null;
// Dev-only handle for poking at the viewer from the console / test scripts.
if (import.meta.env.DEV) (window as any).__emission = () => ({ viewer3d, player, rtStats });
let webglFailed = false;
let consentDismissed = false;

function applyBackdrop() {
	const kind = resolvedBackdrop();
	$("stage").dataset.backdrop = kind;
	renderer!.palette = SCHEMATIC_PALETTES[kind];
	viewer3d?.setBackdrop(kind);
	invalidate();
}

function ensureViewer3d(): Viewer3D | null {
	if (viewer3d || webglFailed) return viewer3d;
	try {
		viewer3d = new Viewer3D($("view3d"));
		viewer3d.onInvalidate = invalidate;
		viewer3d.onStatus = renderModelStatus;
		viewer3d.setRayTraceQuality(settings().rtQuality);
		viewer3d.setRayTracing(settings().rayTraced);
		viewer3d.setGlowStyle(settings().glow);
		viewer3d.setBackdrop(resolvedBackdrop());
		const name = viewer3d.gpuName();
		$("gpu-label").textContent = name || "Hidden by the web view";
		if (/\b(intel|uhd|iris|llvmpipe|swiftshader|basic render)/i.test(name)) {
			$("gpu-help").textContent =
				"This looks like an integrated or software adapter. Emission asks for the high-performance one, but the operating system has the final say: on Windows, add Emission under Settings › System › Display › Graphics and choose High performance.";
		}
	} catch (e) {
		// No WebGL (or it is blocked): fall back to the schematic for good.
		console.warn("3D view unavailable:", e);
		webglFailed = true;
		viewMode = "2d";
		$("gpu-label").textContent = "3D view unavailable";
	}
	return viewer3d;
}

function renderModelStatus(status: ModelStatus) {
	const chip = $("model-status");
	const consent = $("model-consent");
	const show3d = viewMode === "3d" && !!current;
	consent.hidden = !(show3d && status.kind === "needs-consent" && !consentDismissed);
	let text = "";
	if (status.kind === "loading") text = "Loading model…";
	else if (status.kind === "needs-consent") text = consentDismissed ? "Lights only — model downloads are off" : "";
	else if (status.kind === "unavailable") text = `Lights only — ${status.model.split("/").pop()} is not in the Photon repositories (Workshop content)`;
	else if (status.kind === "none" && current) text = "Lights only — this component has no model of its own (it mounts on a vehicle)";
	chip.textContent = text;
	chip.hidden = !show3d || text === "";
}

function applyViewMode() {
	if (viewMode === "3d" && !ensureViewer3d()) viewMode = "2d";
	const is3d = viewMode === "3d";
	$("view3d").hidden = !is3d;
	canvas.hidden = is3d;
	$("view-3d").classList.toggle("active", is3d);
	$("view-2d").classList.toggle("active", !is3d);
	$<HTMLButtonElement>("view-3d").disabled = webglFailed;
	$("reset-view").hidden = !is3d;
	if (is3d) {
		viewer3d!.resize();
		viewer3d!.setComponent(current);
	} else {
		renderer!.resize();
	}
	renderModelStatus(viewer3d?.getStatus() ?? { kind: "none" });
	updateViewerMessage();
	invalidate();
}

function setViewMode(mode: "3d" | "2d") {
	viewMode = mode;
	setSetting("view", mode);
	applyViewMode();
}

$("view-3d").addEventListener("click", () => setViewMode("3d"));
$("view-2d").addEventListener("click", () => setViewMode("2d"));
$("reset-view").addEventListener("click", () => viewer3d?.frame());
$("consent-allow").addEventListener("click", () => {
	setRemoteAssetsAllowed(true);
	$<HTMLInputElement>("assets-allowed").checked = true;
	resetAssetCaches();
	viewer3d?.setComponent(current);
});
$("consent-skip").addEventListener("click", () => {
	consentDismissed = true;
	renderModelStatus(viewer3d?.getStatus() ?? { kind: "none" });
});

// ===== Library drawer, workbench, settings: out of the way until asked for =====
function setLibraryOpen(open: boolean) {
	$("library-drawer").hidden = !open;
	$("library-scrim").hidden = !open;
	$("library-open").setAttribute("aria-expanded", String(open));
	if (open) {
		const search = $<HTMLInputElement>("search");
		search.focus();
		search.select();
		document.querySelector(".library-item.active")?.scrollIntoView({ block: "nearest" });
	}
}
$("library-open").addEventListener("click", () => setLibraryOpen($("library-drawer").hidden === true));
$("library-close").addEventListener("click", () => setLibraryOpen(false));
$("library-scrim").addEventListener("click", () => setLibraryOpen(false));
$("empty-browse").addEventListener("click", () => setLibraryOpen(true));

function setWorkbenchOpen(open: boolean) {
	$("workbench").hidden = !open;
	$("workbench-toggle").setAttribute("aria-expanded", String(open));
	$("workbench-toggle").classList.toggle("active", open);
	if (open) renderTab();
}
$("workbench-toggle").addEventListener("click", () => setWorkbenchOpen($("workbench").hidden === true));
$("workbench-close").addEventListener("click", () => setWorkbenchOpen(false));

function setSettingsOpen(open: boolean) {
	$("settings-page").hidden = !open;
	if (open) {
		setLibraryOpen(false);
		$("settings-close").focus();
	}
}
$("settings-open").addEventListener("click", () => setSettingsOpen(true));
$("settings-close").addEventListener("click", () => setSettingsOpen(false));
document.querySelectorAll<HTMLAnchorElement>(".settings-nav a").forEach((a) =>
	a.addEventListener("click", (e) => {
		e.preventDefault();
		document.querySelector(a.getAttribute("href")!)?.scrollIntoView({ behavior: "smooth", block: "start" });
	}),
);

window.addEventListener("keydown", (e) => {
	const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
	if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
		e.preventDefault();
		setSettingsOpen(false);
		setLibraryOpen(true);
	} else if (e.key === "Escape") {
		if (!$("upd-modal").hidden) closeUpdateModal();
		else if (!$("settings-page").hidden) setSettingsOpen(false);
		else if (!$("library-drawer").hidden) setLibraryOpen(false);
		else if (!$("workbench").hidden && !typing) setWorkbenchOpen(false);
	} else if (e.key === " " && !typing && !(e.target instanceof HTMLButtonElement) && $("settings-page").hidden) {
		e.preventDefault();
		togglePlaying();
	}
});

// ===== Settings page wiring =====
function syncSettingsControls() {
	const s = settings();
	document.querySelectorAll<HTMLElement>(".segmented[data-setting]").forEach((group) => {
		const value = s[group.dataset.setting as keyof Settings];
		group.querySelectorAll<HTMLButtonElement>("button").forEach((b) => b.classList.toggle("active", b.dataset.value === value));
	});
	document.querySelectorAll<HTMLInputElement>("input[data-setting]").forEach((box) => {
		box.checked = s[box.dataset.setting as keyof Settings] === true;
	});
	$("fps-label").hidden = !s.showFps;
	$("controlbox").classList.toggle("collapsed", s.controlsCollapsed);
	$("controls-collapse").setAttribute("aria-expanded", String(!s.controlsCollapsed));
}
document.querySelectorAll<HTMLElement>(".segmented[data-setting]").forEach((group) => {
	group.querySelectorAll<HTMLButtonElement>("button").forEach((b) =>
		b.addEventListener("click", () => setSetting(group.dataset.setting as keyof Settings, b.dataset.value as never)),
	);
});
document.querySelectorAll<HTMLInputElement>("input[data-setting]").forEach((box) => {
	box.addEventListener("change", () => setSetting(box.dataset.setting as keyof Settings, box.checked as never));
});
$("controls-collapse").addEventListener("click", () => setSetting("controlsCollapsed", !settings().controlsCollapsed));
onSettingChange((s, key) => {
	syncSettingsControls();
	if (key === "glow") viewer3d?.setGlowStyle(s.glow);
	else if (key === "rayTraced") viewer3d?.setRayTracing(s.rayTraced);
	else if (key === "rtQuality") viewer3d?.setRayTraceQuality(s.rtQuality);
});
onThemeChange(applyBackdrop);

$("app-version").textContent = __APP_VERSION__;
$<HTMLInputElement>("assets-allowed").checked = remoteAssetsAllowed();
$("assets-allowed").addEventListener("change", (e) => {
	setRemoteAssetsAllowed((e.target as HTMLInputElement).checked);
	consentDismissed = false;
	resetAssetCaches();
	viewer3d?.setComponent(current);
});
$("clear-data").addEventListener("click", async () => {
	const btn = $<HTMLButtonElement>("clear-data");
	btn.disabled = true;
	try {
		await clearAssetCache();
		await resetToBundled();
		pendingChanges = [];
		resetAssetCaches();
		classifyLibrary();
		renderCategoryFilters();
		renderLibraryList();
		renderUpdateStatus();
		if (current) {
			try {
				setComponent(compileLibraryComponent(current.id));
			} catch {
				/* a custom lightbar, or one that only existed in an update */
			}
		}
		$("clear-result").textContent = "Cleared.";
	} catch (e) {
		$("clear-result").textContent = `Could not clear: ${(e as Error).message}`;
	} finally {
		btn.disabled = false;
	}
});

// ===== Library list =====
function renderCategoryFilters() {
	const el = document.getElementById("category-filters")!;
	el.innerHTML = "";
	const mkBtn = (label: string, count: number, cat: string | null) => {
		const b = document.createElement("button");
		b.className = "filter";
		b.append(label);
		const n = document.createElement("span");
		n.className = "tag-count";
		n.textContent = String(count);
		b.append(n);
		if (activeCategory === cat) b.classList.add("active");
		b.onclick = () => {
			activeCategory = activeCategory === cat ? null : cat;
			renderCategoryFilters();
			renderLibraryList();
		};
		el.appendChild(b);
	};
	mkBtn("All", getSupportedCount(), null);
	for (const t of getCategoryTags()) mkBtn(t.name, t.count, t.name);
}

function renderLibraryList() {
	const el = document.getElementById("library-list")!;
	el.innerHTML = "";
	const q = searchQuery.trim().toLowerCase();
	const hit = (s: string) => s.toLowerCase().includes(q);
	const searching = q.length > 0;
	const items = library.filter((e) => {
		if (activeCategory === UNSUPPORTED_CATEGORY) {
			if (!e.unsupported) return false;
		} else {
			// "All" or a real category: components with no 2D view stay hidden
			// unless the user is actively searching for one.
			if (e.unsupported && !searching) return false;
			if (activeCategory && e.category !== activeCategory) return false;
		}
		if (!searching) return true;
		return hit(e.title) || hit(e.id) || e.variants.some((v) => hit(v.title) || hit(v.id));
	});
	// entry/variant title/category/base are parsed straight out of component
	// Lua source -- build every row with textContent so a crafted string
	// can't inject markup into the library list.
	for (const entry of items) {
		const hasVariants = entry.variants.length > 0;
		const searchExpands = q.length > 0 && hasVariants && !hit(entry.title) && !hit(entry.id);
		const expanded = hasVariants && (expandedFiles.has(entry.id) || searchExpands);

		const div = document.createElement("div");
		div.className = "library-item" + (current?.id === entry.id ? " active" : "");
		const titleRow = document.createElement("div");
		titleRow.className = "lib-title-row";
		if (hasVariants) {
			const disclosure = document.createElement("span");
			disclosure.className = "lib-disclosure" + (expanded ? " expanded" : "");
			// The arrow is a CSS border triangle (::before) -- no glyph, so it
			// centres cleanly and rotates without font side-bearing drift.
			disclosure.title = `${entry.variants.length + 1} components — click to ${expanded ? "collapse" : "expand"}`;
			disclosure.onclick = (ev) => {
				ev.stopPropagation();
				if (expandedFiles.has(entry.id)) expandedFiles.delete(entry.id);
				else expandedFiles.add(entry.id);
				renderLibraryList();
			};
			titleRow.appendChild(disclosure);
		}
		const titleDiv = document.createElement("div");
		titleDiv.className = "lib-title-text";
		titleDiv.textContent = entry.title;
		titleRow.appendChild(titleDiv);
		if (hasVariants) {
			const count = document.createElement("span");
			count.className = "lib-count";
			count.textContent = String(entry.variants.length + 1);
			count.title = `${entry.variants.length + 1} variants in this file`;
			titleRow.appendChild(count);
		}
		const catDiv = document.createElement("div");
		catDiv.className = "cat";
		catDiv.textContent = entry.base ? `${entry.category} · inherits ${entry.base}` : entry.category;
		div.append(titleRow, catDiv);
		div.onclick = () => selectLibraryComponent(entry.id);
		el.appendChild(div);

		if (!expanded) continue;
		const variants = searchExpands ? entry.variants.filter((v) => hit(v.title) || hit(v.id)) : entry.variants;
		for (const v of variants) {
			const vdiv = document.createElement("div");
			vdiv.className = "library-item variant" + (current?.id === v.id ? " active" : "");
			const vt = document.createElement("div");
			vt.textContent = v.title;
			vdiv.appendChild(vt);
			if (v.base) {
				const vc = document.createElement("div");
				vc.className = "cat";
				vc.textContent = `inherits ${v.base}`;
				vdiv.appendChild(vc);
			}
			vdiv.onclick = () => selectLibraryComponent(v.id);
			el.appendChild(vdiv);
		}
	}
	if (items.length === 0) {
		el.innerHTML = `<div class="empty-state">No matches</div>`;
	}
}

function selectLibraryComponent(id: string) {
	try {
		const compiled = compileLibraryComponent(id);
		setComponent(compiled);
	} catch (e) {
		toast(`Could not load "${id}": ${(e as Error).message}`);
		console.error(e);
	}
}

export function setComponent(compiled: CompiledComponent) {
	current = compiled;
	player = new ComponentPlayer(compiled);
	renderer!.setComponent(compiled);
	if (viewMode === "3d") viewer3d?.setComponent(compiled);

	document.getElementById("viewer-title")!.textContent = compiled.title;
	const metaParts = [compiled.category];
	if (compiled.author) metaParts.push(`by ${compiled.author}`);
	metaParts.push(`${compiled.elements.length} elements`, `${Object.keys(compiled.segments).length} segments`);
	document.getElementById("viewer-meta")!.textContent = metaParts.join(" · ");

	const warnEl = $<HTMLDetailsElement>("warnings");
	warnEl.hidden = compiled.warnings.length === 0;
	warnEl.open = false;
	$("warnings-summary").textContent = `${compiled.warnings.length} compile warning${compiled.warnings.length === 1 ? "" : "s"}`;
	const warnList = $("warnings-list");
	warnList.textContent = "";
	for (const w of compiled.warnings) {
		const line = document.createElement("div");
		line.textContent = w;
		warnList.append(line);
	}

	$("stage-empty").hidden = true;
	if (library.some((e) => e.id === compiled.id || e.variants.some((v) => v.id === compiled.id))) setSetting("lastComponent", compiled.id);

	updateViewerMessage();

	renderLibraryList();
	renderDashboard();
	renderTab();
}

/** The schematic can't place some components at all (every light is on a
 * bone, or the element types aren't drawable); explain rather than show a
 * blank canvas. The 3D view handles those, so the note is 2D-only. */
function updateViewerMessage() {
	const msgEl = document.getElementById("viewer-message")!;
	const els = current?.elements ?? [];
	if (viewMode === "2d" && els.length > 0 && !els.some((e) => e.isVisual)) {
		const drawGroups = new Set(["2D", "Mesh", "Projected"]);
		const hasDrawableType = els.some((e) => drawGroups.has(e.templateGroup));
		const otherTypes = [...new Set(els.map((e) => e.templateGroup).filter((g) => g && g !== "Bone" && !drawGroups.has(g)))];
		msgEl.textContent =
			hasDrawableType && otherTypes.length === 0
				? `No schematic for this one: every light is parented to a bone (an aimed, articulated, or rotating mount), which only the 3D view tracks.`
				: `No schematic for this one: its elements (${[...new Set(els.map((e) => e.templateGroup).filter(Boolean))].join(", ")}) are types the 2D view doesn't draw. The Dashboard, Segments, Code, and Export tabs still work.`;
		msgEl.hidden = false;
	} else {
		msgEl.hidden = true;
	}
}

document.getElementById("search")!.addEventListener("input", (e) => {
	searchQuery = (e.target as HTMLInputElement).value;
	renderLibraryList();
});

function newCustomLightbar() {
	const blank = createBlankComponent();
	const compiled = compileComponent(blank, { id: "custom", defaultLightStatesByGroup: getDefaultLightStatesByGroup() });
	setComponent(compiled);
	setLibraryOpen(false);
	setWorkbenchOpen(true);
	setTab("pattern");
}
$("new-custom-btn").addEventListener("click", newCustomLightbar);
$("empty-new").addEventListener("click", newCustomLightbar);

// ===== Component updates (opt-in, off by default) =====
let pendingChanges: RemoteChange[] = [];

function fmtAgo(ts: number | undefined): string {
	if (!ts) return "never";
	const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.round(s / 60)} min ago`;
	if (s < 86400) return `${Math.round(s / 3600)} h ago`;
	return `${Math.round(s / 86400)} d ago`;
}

/** Update state shows in two places: a line in Settings, and, only when
 * there is something to review, a link at the foot of the library. */
function renderUpdateStatus(extra?: string) {
	const el = $("upd-status");
	const line = $("upd-settings-status");
	el.textContent = "";
	if (extra !== undefined) {
		line.textContent = extra;
		return;
	}
	if (!updatesEnabled()) {
		line.textContent = "Using the bundled snapshot.";
		return;
	}
	if (pendingChanges.length) {
		line.textContent = `${pendingChanges.length} update${pendingChanges.length === 1 ? "" : "s"} waiting for review.`;
		const link = document.createElement("button");
		link.className = "upd-review-link";
		link.textContent = `${pendingChanges.length} update${pendingChanges.length === 1 ? "" : "s"} available — review`;
		link.onclick = openUpdateModal;
		el.append(link);
		return;
	}
	line.textContent = `In sync with Photon 2, checked ${fmtAgo(lastSyncedAt())}.`;
}

function handleCheckResult(res: CheckResult) {
	if (res.status === "changes") {
		pendingChanges = res.changes;
		renderUpdateStatus();
	} else if (res.status === "offline") {
		renderUpdateStatus("Offline — using the bundled snapshot.");
	} else if (res.status === "error") {
		renderUpdateStatus(res.message ?? "Update check failed — using the bundled snapshot.");
	} else if (res.status === "up-to-date") {
		pendingChanges = [];
		renderUpdateStatus();
	}
}

function openUpdateModal() {
	const listEl = document.getElementById("upd-modal-list")!;
	const resultEl = document.getElementById("upd-modal-result")!;
	listEl.textContent = "";
	resultEl.textContent = "";
	(document.getElementById("upd-apply") as HTMLButtonElement).disabled = pendingChanges.length === 0;
	for (const c of pendingChanges) {
		const row = document.createElement("div");
		row.className = "upd-change " + c.kind;
		const tag = document.createElement("span");
		tag.className = "upd-kind";
		tag.textContent = c.kind;
		const label = document.createElement("span");
		// c.title is our local title (safe); c.name is a filename from the
		// GitHub listing -- both set as text, never interpolated into HTML.
		label.textContent = c.title ? `${c.title}` : c.name.replace(/\.lua$/, "");
		const sub = document.createElement("span");
		sub.className = "upd-file";
		sub.textContent = c.name + (c.kind === "added" ? " (new)" : "");
		row.append(tag, label, sub);
		listEl.append(row);
	}
	(document.getElementById("upd-modal") as HTMLElement).hidden = false;
}

function closeUpdateModal() {
	(document.getElementById("upd-modal") as HTMLElement).hidden = true;
}

async function applyPending() {
	const applyBtn = document.getElementById("upd-apply") as HTMLButtonElement;
	applyBtn.disabled = true;
	applyBtn.textContent = "Applying…";
	const res = await applyUpdates(pendingChanges);
	applyBtn.textContent = "Apply";

	// Rebuild everything the overlay touched.
	classifyLibrary();
	renderCategoryFilters();
	renderLibraryList();
	if (current) {
		try {
			setComponent(compileLibraryComponent(current.id));
		} catch {
			/* current component may have been removed upstream */
		}
	}

	const resultEl = document.getElementById("upd-modal-result")!;
	resultEl.textContent = "";
	const ok = document.createElement("div");
	ok.textContent =
		res.applied > 0 ? `Applied ${res.applied} update${res.applied === 1 ? "" : "s"}.` : "Nothing applied.";
	resultEl.append(ok);
	for (const r of res.rejected) {
		const bad = document.createElement("div");
		bad.className = "upd-rejected";
		bad.textContent = `Kept the current ${r.name} — ${r.reason}`;
		resultEl.append(bad);
	}
	pendingChanges = pendingChanges.filter((c) => res.rejected.some((r) => r.name === c.name));
	renderUpdateStatus();
	if (pendingChanges.length === 0) setTimeout(closeUpdateModal, res.rejected.length ? 2500 : 900);
}

document.getElementById("upd-enabled")!.addEventListener("change", (e) => {
	const on = (e.target as HTMLInputElement).checked;
	setUpdatesEnabled(on);
	(document.getElementById("upd-check") as HTMLButtonElement).disabled = !on;
	renderUpdateStatus();
	if (on) runCheck();
});
document.getElementById("upd-check")!.addEventListener("click", () => runCheck());
document.getElementById("upd-apply")!.addEventListener("click", applyPending);
document.getElementById("upd-cancel")!.addEventListener("click", closeUpdateModal);

async function runCheck() {
	const btn = document.getElementById("upd-check") as HTMLButtonElement;
	btn.disabled = true;
	renderUpdateStatus("Checking…");
	try {
		handleCheckResult(await checkForUpdates());
	} finally {
		btn.disabled = !updatesEnabled();
	}
}

// ===== Boot =====
async function boot() {
	(document.getElementById("upd-enabled") as HTMLInputElement).checked = updatesEnabled();
	(document.getElementById("upd-check") as HTMLButtonElement).disabled = !updatesEnabled();

	// Re-apply updates the user accepted in a previous session (from local
	// storage, no network) before the first classify pass.
	try {
		await loadAcceptedOverlay();
	} catch (e) {
		console.warn("could not load accepted component updates:", e);
	}

	// Compile every component once up front so tag counts and the Unsupported
	// filter are accurate from the first paint (also warms the compile cache).
	const t0 = performance.now();
	classifyLibrary();
	console.info(`classified ${library.length} components in ${(performance.now() - t0).toFixed(0)}ms`);

	renderCategoryFilters();
	renderLibraryList();
	renderUpdateStatus();
	syncSettingsControls();
	applyBackdrop();
	applyViewMode();
	renderDashboard();

	// Straight back to the lightbar from last time; with none, the library
	// opens so there is something to pick.
	const last = settings().lastComponent;
	if (last) {
		try {
			setComponent(compileLibraryComponent(last));
		} catch {
			setSetting("lastComponent", "");
		}
	}
	if (!current) setLibraryOpen(true);

	if (updatesEnabled()) runCheck();
}
boot();

// ===== Tabs =====
document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
	btn.addEventListener("click", () => setTab(btn.dataset.tab as Tab));
});

function setTab(tab: Tab) {
	activeTab = tab;
	renderTab();
}

/** The workbench: the editing tools, drawn only while it is open. */
function renderTab() {
	// Anything that re-renders the workbench (segment forcing, component
	// swaps) can change what the viewer should show.
	invalidate();
	document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((b) => {
		b.classList.toggle("active", b.dataset.tab === activeTab);
		b.setAttribute("aria-selected", String(b.dataset.tab === activeTab));
	});
	if ($("workbench").hidden) return;
	const el = $("tab-content");
	el.innerHTML = "";
	if (!current || !player) {
		el.innerHTML = `<div class="empty-state">Choose or create a lightbar to edit it here.</div>`;
		return;
	}
	if (activeTab === "segments") renderSegments(el);
	else if (activeTab === "pattern")
		renderPatternEditor(el, current, (updated) => {
			setComponent(updated);
			setTab("pattern");
		});
	else if (activeTab === "code")
		renderCodeEditor(el, current, (updated) => {
			setComponent(updated);
			setTab("code");
		});
	else if (activeTab === "export") renderExportPanel(el, current);
}

function channelDrivesVirtualOutput(channel: string): boolean {
	return Object.values(current!.virtualOutputs).some((modes) => modes.some((m) => channel in m.conditions));
}

/** Where each standard channel mode sits on the controller, and what its
 * key says. The warning levels are the slide switch and are not listed. */
interface KeySpec {
	channel: string;
	mode: string;
	caption: string;
	label: string;
}
const key = (channel: string, mode: string, caption: string, label: string): KeySpec => ({ channel, mode, caption, label });
const TOP_KEYS: KeySpec[] = [
	key("Emergency.SceneForward", "ON", "Scene", "FWD"),
	key("Emergency.SceneForward", "FLOOD", "Scene", "FLOOD"),
	key("Emergency.SceneLeft", "ON", "Alley", "LEFT"),
	key("Emergency.SceneRight", "ON", "Alley", "RIGHT"),
	key("Emergency.Marker", "ON", "Marker", "ON"),
	key("Emergency.Cut", "FRONT", "Cut", "FRONT"),
	key("Emergency.Cut", "REAR", "Cut", "REAR"),
	key("Vehicle.Engine", "ON", "Engine", "ON"),
];
const CLUSTER_KEYS: KeySpec[] = [
	key("Vehicle.Lights", "HEADLIGHTS", "Lights", "HEAD"),
	key("Vehicle.Lights", "PARKING", "Lights", "PARK"),
	key("Vehicle.Lights", "AUTO", "Lights", "AUTO"),
	key("Vehicle.Ambient", "OFF", "Ambient", "OFF"),
	key("Vehicle.Ambient", "DARK", "Ambient", "DARK"),
	key("Vehicle.Brake", "BRAKE", "Brake", "ON"),
	key("Vehicle.Signal", "LEFT", "Signal", "LEFT"),
	key("Vehicle.Signal", "HAZARD", "Signal", "HAZ"),
	key("Vehicle.Signal", "RIGHT", "Signal", "RIGHT"),
	key("Vehicle.Transmission", "PARK", "Gear", "P"),
	key("Vehicle.Transmission", "REVERSE", "Gear", "R"),
	key("Vehicle.Transmission", "DRIVE", "Gear", "D"),
];
const WIDE_KEYS: KeySpec[] = [
	key("Emergency.Directional", "LEFT", "Arrow", "LEFT"),
	key("Emergency.Directional", "CENOUT", "Arrow", "CENTRE OUT"),
	key("Emergency.Directional", "RIGHT", "Arrow", "RIGHT"),
];
const WARNING = "Emergency.Warning";
// A standard mode added upstream later still gets a key, in the cluster.
{
	const placed = new Set([...TOP_KEYS, ...CLUSTER_KEYS, ...WIDE_KEYS].map((k) => `${k.channel}/${k.mode}`));
	for (const [channel, modes] of Object.entries(STANDARD_CHANNELS)) {
		if (channel === WARNING) continue;
		for (const mode of modes) {
			if (!placed.has(`${channel}/${mode}`)) CLUSTER_KEYS.push(key(channel, mode, channel.split(".").pop()!, mode));
		}
	}
}

const DIRECTIONAL = "Emergency.Directional";
const ADVISOR_MAX_LEDS = 10;
/** Element indices behind each LED of the controller's arrow strip, left to
 * right as the driver sees them. */
let advisor: number[][] = [];
let advisorLeds: HTMLElement[] = [];
let advisorShown: string[] = [];

/** Work out which of the lightbar's lights are its traffic advisor, and
 * lay them out left to right: the elements of every segment a Directional
 * mode drives, grouped by where they sit across the bar (front and rear
 * lights at the same spot share an LED). */
function advisorLayout(c: CompiledComponent): number[][] {
	const modes = c.inputs[DIRECTIONAL];
	if (!modes) return [];
	const lit = (name: string | undefined) => !!name && name !== "OFF" && name !== "PASS";
	const used = new Set<number>();
	for (const assignments of Object.values(modes)) {
		for (const segName of Object.keys(assignments)) {
			const seg = c.segments[segName];
			if (!seg) continue;
			for (const frame of Object.values(seg.frames)) {
				for (const [index, state] of Object.entries(frame.assignments)) if (lit(state)) used.add(Number(index));
			}
		}
	}
	const byIndex = new Map(c.elements.map((e) => [e.index, e]));
	const els = [...used].map((i) => byIndex.get(i)).filter((e): e is NonNullable<typeof e> => !!e && e.templateGroup !== "Bone" && e.templateGroup !== "Sound");
	if (els.length === 0) return [];

	// Across the bar is whichever horizontal axis the lights spread along.
	const span = (axis: "x" | "y") => Math.max(...els.map((e) => e.position[axis])) - Math.min(...els.map((e) => e.position[axis]));
	const axis: "x" | "y" = span("x") >= span("y") ? "x" : "y";
	const along = (index: number) => byIndex.get(index)!.position[axis];

	// Which end is the driver's left: an arrow pointing LEFT ends up there,
	// so over its sequence the lit lights drift from where they start
	// towards that end. Falls back to the mirror of RIGHT.
	const drift = (mode: string): number => {
		let total = 0;
		for (const [segName, assignment] of Object.entries(modes[mode] ?? {})) {
			const seg = c.segments[segName];
			const steps = seg?.sequences[assignment.sequence]?.steps ?? [];
			const centres = steps
				.map((step) => Object.entries(seg.frames[step]?.assignments ?? {}).filter(([, st]) => lit(st)).map(([i]) => Number(i)).filter((i) => used.has(i) && byIndex.has(i)))
				.filter((list) => list.length > 0)
				.map((list) => list.reduce((sum, i) => sum + along(i), 0) / list.length);
			if (centres.length > 1) total += centres.reduce((a, b) => a + b, 0) / centres.length - centres[0];
		}
		return total;
	};
	const leftSign = Math.sign(drift("LEFT")) || -Math.sign(drift("RIGHT")) || -1;

	const sorted = els.map((e) => ({ index: e.index, at: e.position[axis] * -leftSign })).sort((a, b) => a.at - b.at);
	const width = sorted[sorted.length - 1].at - sorted[0].at;
	const groups: number[][] = [];
	let groupAt = -Infinity;
	for (const e of sorted) {
		if (e.at - groupAt > Math.max(0.5, width * 0.01)) {
			groups.push([]);
			groupAt = e.at;
		}
		groups[groups.length - 1].push(e.index);
	}
	if (groups.length <= ADVISOR_MAX_LEDS) return groups;
	// More lights than the strip has room for: share them out evenly.
	const bins: number[][] = Array.from({ length: ADVISOR_MAX_LEDS }, () => []);
	groups.forEach((g, i) => bins[Math.floor((i * ADVISOR_MAX_LEDS) / groups.length)].push(...g));
	return bins;
}

/** Light the arrow strip from the lightbar's own lights. */
function updateArrowStrip(states: Record<number, { color: { r: number; g: number; b: number }; intensity: number }>) {
	for (let i = 0; i < advisorLeds.length; i++) {
		let best: (typeof states)[number] | null = null;
		for (const index of advisor[i]) {
			const st = states[index];
			if (st && st.intensity > (best?.intensity ?? 0.02)) best = st;
		}
		const css = best ? `rgb(${Math.round(best.color.r)} ${Math.round(best.color.g)} ${Math.round(best.color.b)} / ${Math.min(1, best.intensity).toFixed(2)})` : "";
		if (advisorShown[i] === css) continue;
		advisorShown[i] = css;
		const led = advisorLeds[i];
		if (css) led.style.setProperty("--led", css);
		else led.style.removeProperty("--led");
		led.classList.toggle("on", css !== "");
	}
}

function setChannelMode(channel: string, mode: string | null) {
	player!.setMode(channel, mode);
	renderDashboard();
	// The segments list shows what each mode is driving; the editors hold
	// unsaved text and must not be redrawn under the user.
	if (activeTab === "segments") renderTab();
}

/** The control box: a switch panel like the one in the vehicle. A slide
 * switch sets the warning level, backlit keys toggle everything else, and
 * keys the lightbar does not respond to stay dark. */
function renderDashboard() {
	invalidate();
	const el = $("dashboard");
	el.textContent = "";
	const derived = $("derived-status");
	derived.textContent = "";
	if (!current || !player) {
		el.innerHTML = `<div class="empty-state">The controller appears here once a lightbar is chosen.</div>`;
		return;
	}
	const responds = (channel: string, mode: string) => !!current!.inputs[channel]?.[mode] || channelDrivesVirtualOutput(channel);

	const makeKey = (spec: KeySpec) => {
		const btn = document.createElement("button");
		btn.className = "key";
		const active = player!.getMode(spec.channel) === spec.mode;
		btn.classList.toggle("active", active);
		btn.classList.toggle("inert", !responds(spec.channel, spec.mode));
		btn.setAttribute("aria-pressed", String(active));
		btn.title = `${spec.channel} · ${spec.mode}` + (responds(spec.channel, spec.mode) ? "" : " (this lightbar does not respond to it)");
		const caption = document.createElement("span");
		caption.className = "key-caption";
		caption.textContent = spec.caption;
		const label = document.createElement("span");
		label.className = "key-label";
		label.textContent = spec.label;
		btn.append(caption, label);
		btn.onclick = () => setChannelMode(spec.channel, active ? null : spec.mode);
		return btn;
	};
	const keyRow = (className: string, specs: KeySpec[]) => {
		const row = document.createElement("div");
		row.className = className;
		for (const spec of specs) row.append(makeKey(spec));
		return row;
	};

	const housing = document.createElement("div");
	housing.className = "controller";
	housing.append(keyRow("keys keys-top", TOP_KEYS));

	// Slide switch: OFF plus one stop per warning level.
	const side = document.createElement("div");
	side.className = "controller-side";
	const plate = document.createElement("div");
	plate.className = "controller-plate";
	plate.textContent = "Emission";
	const levels = STANDARD_CHANNELS[WARNING];
	const level = levels.indexOf(player.getMode(WARNING) ?? "") + 1; // 0 = off
	const leds = document.createElement("div");
	leds.className = "level-leds";
	leds.setAttribute("aria-hidden", "true");
	for (let i = 1; i <= levels.length; i++) {
		const led = document.createElement("span");
		if (i <= level) led.className = "on";
		leds.append(led);
	}
	const slide = document.createElement("div");
	slide.className = "slide";
	slide.setAttribute("role", "radiogroup");
	slide.setAttribute("aria-label", "Warning level");
	slide.style.setProperty("--stops", String(levels.length + 1));
	slide.style.setProperty("--pos", String(level));
	const knob = document.createElement("span");
	knob.className = "slide-knob";
	slide.append(knob);
	["OFF", ...levels].forEach((mode, i) => {
		const stop = document.createElement("button");
		stop.className = "slide-stop";
		stop.setAttribute("role", "radio");
		stop.setAttribute("aria-checked", String(i === level));
		stop.classList.toggle("inert", i > 0 && !responds(WARNING, mode));
		stop.textContent = i === 0 ? "OFF" : String(i);
		stop.title = i === 0 ? "Warning off" : `${WARNING} · ${mode}`;
		stop.onclick = () => setChannelMode(WARNING, i === 0 ? null : mode);
		slide.append(stop);
	});
	side.append(plate, leds, slide);
	housing.append(side);

	housing.append(keyRow("keys keys-cluster", CLUSTER_KEYS));

	// Arrow strip: one LED per traffic-advisor light on the lightbar, lit
	// from the lights' real state every frame (see updateArrowStrip).
	const arrows = document.createElement("div");
	arrows.className = "arrow-strip " + (player.getMode(DIRECTIONAL) ?? "off").toLowerCase();
	arrows.setAttribute("aria-hidden", "true");
	arrows.append(Object.assign(document.createElement("i"), { className: "head left" }));
	advisor = advisorLayout(current);
	advisorLeds = [];
	advisorShown = [];
	for (let i = 0; i < (advisor.length || 6); i++) {
		const led = document.createElement("span");
		if (advisor.length) advisorLeds.push(led);
		arrows.append(led);
	}
	arrows.append(Object.assign(document.createElement("i"), { className: "head right" }));
	arrows.title = advisor.length ? "The lightbar's traffic-advisor lights, as they are right now" : "This lightbar has no traffic advisor";
	housing.append(arrows);

	housing.append(keyRow("keys keys-wide", WIDE_KEYS));
	el.append(housing);

	// channel and mode originate from COMPONENT.VirtualOutputs -- set as
	// text, not interpolated HTML.
	for (const channel of Object.keys(current.virtualOutputs)) {
		const mode = player.getMode(channel);
		const chip = document.createElement("span");
		chip.className = "derived" + (mode ? " on" : "");
		chip.textContent = mode ? `${channel} → ${mode}` : channel;
		chip.title = "A channel this lightbar derives from the others";
		derived.append(chip);
	}
}

function renderSegments(el: HTMLElement) {
	const info = player!.getActiveSegmentInfo();
	for (const seg of Object.values(current!.segments)) {
		const row = document.createElement("div");
		row.className = "segment-row";
		const active = info[seg.name];
		// seg.name, and the channel/mode/sequence names in `active`, all come
		// from user-editable component data (Code Editor, Pattern Editor) --
		// build these nodes with textContent so none of it is parsed as HTML.
		const nameDiv = document.createElement("div");
		nameDiv.className = "name";
		nameDiv.textContent = seg.name;
		const detailDiv = document.createElement("div");
		detailDiv.className = active ? "active-seq" : "idle";
		detailDiv.textContent = active
			? `▶ ${active.channel}${active.mode ? ":" + active.mode : ""} → ${active.sequence}`
			: "idle" + (seg.off === "PASS" ? " (pass-through)" : "");
		row.append(nameDiv, detailDiv);
		const chipRow = document.createElement("div");
		chipRow.className = "seq-chip-row";
		for (const seqName of Object.keys(seg.sequences)) {
			const chip = document.createElement("span");
			chip.className = "seq-chip" + (player!.isForced(seg.name) && active?.sequence === seqName ? " playing" : "");
			chip.textContent = seqName;
			chip.title = "Click to preview this sequence in isolation";
			chip.onclick = () => {
				const isForced = player!.isForced(seg.name) && active?.sequence === seqName;
				player!.forceSequence(seg.name, isForced ? null : seqName);
				renderTab();
			};
			chipRow.appendChild(chip);
		}
		row.appendChild(chipRow);
		el.appendChild(row);
	}
}

// ===== Controls =====
function togglePlaying() {
	playing = !playing;
	$("play-pause").textContent = playing ? "Pause" : "Play";
	invalidate(); // repaint the final settled frame on pause / pick straight back up on resume
}
$("play-pause").addEventListener("click", togglePlaying);
$("reset-dash").addEventListener("click", () => {
	player?.reset();
	renderDashboard();
	if (activeTab === "segments") renderTab();
});

// The controller is drawn at a fixed size and shrunk to fit a narrow window.
const CONTROLLER_WIDTH = 860;
new ResizeObserver(([entry]) => {
	const scale = Math.min(1, (entry.contentRect.width - 24) / CONTROLLER_WIDTH);
	$("dashboard").style.setProperty("--controller-scale", scale.toFixed(3));
}).observe($("controlbox"));

// The stage changes size when the window does, and also when the workbench
// or the control box opens and closes.
new ResizeObserver(() => {
	renderer?.resize();
	if (viewMode === "3d") viewer3d?.resize();
	invalidate();
}).observe($("stage"));

// ===== Animation loop =====
let lastT = performance.now();
let frameCount = 0;
let fpsAccum = 0;
function loop(t: number) {
	const dt = Math.min(100, t - lastT);
	lastT = t;
	fpsAccum += dt;
	frameCount++;
	if (fpsAccum > 500) {
		if (settings().showFps) $("fps-label").textContent = `${(1000 / (fpsAccum / frameCount)).toFixed(0)} fps`;
		fpsAccum = 0;
		frameCount = 0;
	}
	if (player && renderer && (playing || needsRender)) {
		if (playing) player.advance(dt);
		const states = player.getElementStates();
		updateArrowStrip(states);
		if (viewMode === "3d" && viewer3d) viewer3d.draw(states, player.getBoneAngles(), player.simTimeMs / 1000);
		else renderer.draw(states);
		needsRender = false;
	}
	requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
