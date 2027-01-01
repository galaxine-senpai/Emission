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
import { closePatternBuilder, renderPatternBuilder } from "./ui/patternBuilder";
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
	keypad: `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.5 6h1M9.5 6h1M5.5 10h1M9.5 10h1"/></svg>`,
	frames: `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="4" width="5" height="8" rx="1"/><rect x="9" y="4" width="5" height="8" rx="1"/><path d="M4.5 7.5v1M11.5 7.5v1"/></svg>`,
	back: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 3.5 5 8l4.5 4.5"/></svg>`,
};

const app = document.getElementById("app")!;
// html-safe: static markup; the only interpolations are the ICON constants above
app.innerHTML = `
  <header class="topbar">
    <span class="brand"><img src="favicon.svg" alt="" />Emission</span>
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
    <button id="builder-open" class="icon-text" title="Build a flash pattern, frame by frame">${ICON.frames}<span>Pattern builder</span></button>
    <button id="controller-toggle" class="icon-text" aria-pressed="true" aria-controls="controller" title="Show or hide the controller">${ICON.keypad}<span>Controller</span></button>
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
        <div class="stage-tools">
          <button id="reset-view" class="stage-chip">Reset view</button>
          <button id="play-pause" class="stage-chip" title="Pause or resume (Space)">Pause</button>
        </div>
        <section class="controller-float" id="controller" aria-label="Controller" hidden>
          <div class="dashboard" id="dashboard"></div>
        </section>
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

    </div>

    <aside class="workbench" id="workbench" aria-label="Workbench" hidden>
      <div class="tabs" role="tablist">
        <button class="tab-btn" data-tab="segments" role="tab">Segments</button>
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

  <section class="settings-page builder-page" id="builder-page" role="dialog" aria-label="Pattern builder" hidden>
    <div class="settings-head">
      <button id="builder-close" class="icon-text">${ICON.back}<span>Back</span></button>
      <h2>Pattern builder</h2>
      <span class="builder-for" id="builder-for"></span>
    </div>
    <div class="builder-body" id="builder-body"></div>
  </section>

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
            <div><div class="setting-name">Ray-tracing quality</div><div class="setting-help">Low: hard shadows, fewer lights. Medium: soft shadows. High: soft shadows, one bounce of light, and the lightbar's shadow on the ground. Lower it if ray tracing runs slowly; the picture stays at full resolution either way.</div></div>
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
type Tab = "segments" | "code" | "export";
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
/** The pattern builder is a page of its own, over the viewer. */
function setBuilderOpen(open: boolean) {
	if (open && !current) {
		toast("Choose or create a lightbar first.");
		return;
	}
	$("builder-page").hidden = !open;
	if (!open) {
		closePatternBuilder();
		return;
	}
	setLibraryOpen(false);
	$("builder-for").textContent = current!.title;
	renderPatternBuilder($("builder-body"), current!, {
		notify: toast,
		onCommit: (updated, channel, mode) => {
			setComponent(updated);
			setBuilderOpen(false);
			// Switch the new pattern on so it is the first thing seen.
			player?.setMode(channel, mode);
			renderDashboard();
			if (activeTab === "segments") renderTab();
			toast(`Pattern added. It runs on ${channel} · ${mode}.`);
		},
	});
}
$("builder-open").addEventListener("click", () => setBuilderOpen(true));
$("builder-close").addEventListener("click", () => setBuilderOpen(false));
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
		else if (!$("builder-page").hidden && !typing) setBuilderOpen(false);
		else if (!$("library-drawer").hidden) setLibraryOpen(false);
		else if (!$("workbench").hidden && !typing) setWorkbenchOpen(false);
	} else if (e.key === " " && !typing && !(e.target instanceof HTMLButtonElement) && $("settings-page").hidden && $("builder-page").hidden) {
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
	$("controller-toggle").setAttribute("aria-pressed", String(s.controllerShown));
	$("controller-toggle").classList.toggle("active", s.controllerShown);
	placeController();
}
document.querySelectorAll<HTMLElement>(".segmented[data-setting]").forEach((group) => {
	group.querySelectorAll<HTMLButtonElement>("button").forEach((b) =>
		b.addEventListener("click", () => setSetting(group.dataset.setting as keyof Settings, b.dataset.value as never)),
	);
});
document.querySelectorAll<HTMLInputElement>("input[data-setting]").forEach((box) => {
	box.addEventListener("change", () => setSetting(box.dataset.setting as keyof Settings, box.checked as never));
});
$("controller-toggle").addEventListener("click", () => setSetting("controllerShown", !settings().controllerShown));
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
	setBuilderOpen(true);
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
/** The keypad, six keys to a row. */
const KEYS: KeySpec[] = [
	key("Emergency.Directional", "LEFT", "Arrow", "LEFT"),
	key("Emergency.Directional", "CENOUT", "Arrow", "OUT"),
	key("Emergency.Directional", "RIGHT", "Arrow", "RIGHT"),
	key("Emergency.SceneLeft", "ON", "Alley", "LEFT"),
	key("Emergency.SceneForward", "ON", "Scene", "FWD"),
	key("Emergency.SceneRight", "ON", "Alley", "RIGHT"),

	key("Emergency.SceneForward", "FLOOD", "Scene", "FLOOD"),
	key("Emergency.Marker", "ON", "Marker", "ON"),
	key("Emergency.Cut", "FRONT", "Cut", "FRONT"),
	key("Emergency.Cut", "REAR", "Cut", "REAR"),
	key("Vehicle.Engine", "ON", "Engine", "ON"),
	key("Vehicle.Brake", "BRAKE", "Brake", "ON"),

	key("Vehicle.Signal", "LEFT", "Signal", "LEFT"),
	key("Vehicle.Signal", "HAZARD", "Signal", "HAZ"),
	key("Vehicle.Signal", "RIGHT", "Signal", "RIGHT"),
	key("Vehicle.Lights", "PARKING", "Lights", "PARK"),
	key("Vehicle.Lights", "HEADLIGHTS", "Lights", "HEAD"),
	key("Vehicle.Lights", "AUTO", "Lights", "AUTO"),

	key("Vehicle.Transmission", "PARK", "Gear", "P"),
	key("Vehicle.Transmission", "REVERSE", "Gear", "R"),
	key("Vehicle.Transmission", "DRIVE", "Gear", "D"),
	key("Vehicle.Ambient", "OFF", "Ambient", "OFF"),
	key("Vehicle.Ambient", "DARK", "Ambient", "DARK"),
];
const WARNING = "Emergency.Warning";
// A standard mode added upstream later still gets a key, at the end.
{
	const placed = new Set(KEYS.map((k) => `${k.channel}/${k.mode}`));
	for (const [channel, modes] of Object.entries(STANDARD_CHANNELS)) {
		if (channel === WARNING) continue;
		for (const mode of modes) {
			if (!placed.has(`${channel}/${mode}`)) KEYS.push(key(channel, mode, channel.split(".").pop()!, mode));
		}
	}
}

const DIRECTIONAL = "Emergency.Directional";
/** The controller's indicator strip: a fixed row of amber LEDs, like the one
 * on a real switch panel. Each holds the element indices it stands for. */
const STRIP_DOTS = 8;
/** Element kinds that are not lamps: moving parts, sounds, and material
 * swaps (which report full intensity whatever state they are in). */
const NOT_LIGHTS = new Set(["Bone", "Sound", "Sub"]);
interface StripLayout {
	/** The traffic advisor's lights, shown while an arrow mode is on. */
	advisor: number[][];
	/** Every light on the bar by where it sits, shown otherwise. */
	all: number[][];
}
let strip: StripLayout = { advisor: [], all: [] };
let stripFor: CompiledComponent | null = null;
let stripLeds: HTMLElement[] = [];
let stripShown: number[] = [];

/** Work out which lights each LED of the strip stands for, left to right as
 * the driver sees them. The advisor is the elements of every segment a
 * Directional mode drives, grouped by where they sit across the bar (front
 * and rear lights at the same spot share an LED). */
function stripLayout(c: CompiledComponent): StripLayout {
	const byIndex = new Map(c.elements.map((e) => [e.index, e]));
	const isLight = (e: (typeof c.elements)[number] | undefined): e is (typeof c.elements)[number] => !!e && !NOT_LIGHTS.has(e.templateGroup);
	const lights = c.elements.filter(isLight);
	if (lights.length === 0) return { advisor: [], all: [] };
	const lit = (name: string | undefined) => !!name && name !== "OFF" && name !== "PASS";

	const modes = c.inputs[DIRECTIONAL] ?? {};
	const used = new Set<number>();
	for (const assignments of Object.values(modes)) {
		for (const segName of Object.keys(assignments)) {
			const seg = c.segments[segName];
			if (!seg) continue;
			for (const frame of Object.values(seg.frames)) {
				for (const [index, state] of Object.entries(frame.assignments)) if (lit(state) && isLight(byIndex.get(Number(index)))) used.add(Number(index));
			}
		}
	}

	// Across the bar is whichever horizontal axis the lights spread along.
	const basis = used.size ? [...used].map((i) => byIndex.get(i)!) : lights;
	const span = (axis: "x" | "y") => Math.max(...basis.map((e) => e.position[axis])) - Math.min(...basis.map((e) => e.position[axis]));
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
				.map((step) => Object.entries(seg.frames[step]?.assignments ?? {}).filter(([, st]) => lit(st)).map(([i]) => Number(i)).filter((i) => used.has(i)))
				.filter((list) => list.length > 0)
				.map((list) => list.reduce((sum, i) => sum + along(i), 0) / list.length);
			if (centres.length > 1) total += centres.reduce((a, b) => a + b, 0) / centres.length - centres[0];
		}
		return total;
	};
	const leftSign = Math.sign(drift("LEFT")) || -Math.sign(drift("RIGHT")) || -1;
	const at = (index: number) => along(index) * -leftSign;

	// Advisor: one group per position, then spread over the fixed LEDs in
	// order, so an eight-head advisor maps one to one and any other count
	// still sweeps the same way.
	const advisor: number[][] = [];
	if (used.size) {
		const sorted = [...used].sort((a, b) => at(a) - at(b));
		const width = at(sorted[sorted.length - 1]) - at(sorted[0]);
		const groups: number[][] = [];
		let groupAt = -Infinity;
		for (const index of sorted) {
			if (at(index) - groupAt > Math.max(0.5, width * 0.01)) {
				groups.push([]);
				groupAt = at(index);
			}
			groups[groups.length - 1].push(index);
		}
		for (let d = 0; d < STRIP_DOTS; d++) advisor.push([]);
		if (groups.length >= STRIP_DOTS) groups.forEach((g, i) => advisor[Math.floor((i * STRIP_DOTS) / groups.length)].push(...g));
		else for (let d = 0; d < STRIP_DOTS; d++) advisor[d].push(...groups[Math.floor((d * groups.length) / STRIP_DOTS)]);
	}

	// Everything else: by position, so the strip is a small picture of the bar.
	const all: number[][] = Array.from({ length: STRIP_DOTS }, () => []);
	const lo = Math.min(...lights.map((e) => at(e.index)));
	const hi = Math.max(...lights.map((e) => at(e.index)));
	for (const e of lights) {
		const t = hi > lo ? (at(e.index) - lo) / (hi - lo) : 0.5;
		all[Math.min(STRIP_DOTS - 1, Math.floor(t * STRIP_DOTS))].push(e.index);
	}
	return { advisor, all };
}

/** Light the strip from the lightbar's own lights: the traffic advisor while
 * an arrow is on, the whole bar's pattern otherwise. Always amber. */
function updateStrip(states: Record<number, { name?: string; intensity: number }>) {
	if (stripLeds.length === 0) return;
	const source = player?.getMode(DIRECTIONAL) && strip.advisor.length ? strip.advisor : strip.all;
	for (let i = 0; i < stripLeds.length; i++) {
		let level = 0;
		for (const index of source[i] ?? []) {
			const st = states[index];
			if (st && st.name !== "OFF") level = Math.max(level, st.intensity);
		}
		level = level < 0.05 ? 0 : Math.round(Math.min(1, level) * 10) / 10;
		if (stripShown[i] === level) continue;
		stripShown[i] = level;
		stripLeds[i].style.setProperty("--level", String(level));
		stripLeds[i].classList.toggle("on", level > 0);
	}
}

function setChannelMode(channel: string, mode: string | null) {
	player!.setMode(channel, mode);
	renderDashboard();
	// The segments list shows what each mode is driving; the editors hold
	// unsaved text and must not be redrawn under the user.
	if (activeTab === "segments") renderTab();
}

/** The controller: a switch panel like the one in the vehicle, floating
 * over the viewer. A slide switch sets the warning level, backlit keys
 * toggle everything else, and keys the lightbar does not respond to stay
 * dark. */
function renderDashboard() {
	invalidate();
	const el = $("dashboard");
	el.textContent = "";
	stripLeds = [];
	stripShown = [];
	if (!current || !player) {
		placeController();
		return;
	}
	const responds = (channel: string, mode: string) => !!current!.inputs[channel]?.[mode] || channelDrivesVirtualOutput(channel);

	const housing = document.createElement("div");
	housing.className = "controller";

	// Top edge: the nameplate doubles as the handle the controller is moved by.
	const head = document.createElement("div");
	head.className = "controller-head";
	head.dataset.drag = "";
	head.title = "Drag to move. Double-click to put it back.";
	const plate = document.createElement("span");
	plate.className = "controller-plate";
	plate.textContent = "Emission";
	const allOff = document.createElement("button");
	allOff.className = "controller-util";
	allOff.textContent = "All off";
	allOff.onclick = () => {
		player?.reset();
		renderDashboard();
		if (activeTab === "segments") renderTab();
	};
	const hide = document.createElement("button");
	hide.className = "controller-util";
	hide.textContent = "Hide";
	hide.title = "Hide the controller (bring it back from the top bar)";
	hide.onclick = () => setSetting("controllerShown", false);
	head.append(plate, allOff, hide);
	housing.append(head);

	// Indicator strip, lit every frame from the lightbar (see updateStrip).
	if (stripFor !== current) {
		strip = stripLayout(current);
		stripFor = current;
	}
	const leds = document.createElement("div");
	leds.className = "led-strip";
	leds.setAttribute("aria-hidden", "true");
	leds.title = "Mirrors the traffic advisor while an arrow is on, and the lightbar's pattern otherwise";
	for (let i = 0; i < STRIP_DOTS; i++) {
		const led = document.createElement("span");
		stripLeds.push(led);
		leds.append(led);
	}
	housing.append(leds);

	// Slide switch: OFF plus one stop per warning level.
	const levels = STANDARD_CHANNELS[WARNING];
	const level = levels.indexOf(player.getMode(WARNING) ?? "") + 1; // 0 = off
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
		stop.classList.toggle("reached", i > 0 && i <= level);
		stop.textContent = i === 0 ? "OFF" : String(i);
		stop.title = i === 0 ? "Warning off" : `${WARNING} · ${mode}`;
		stop.onclick = () => setChannelMode(WARNING, i === 0 ? null : mode);
		slide.append(stop);
	});
	housing.append(slide);

	const keys = document.createElement("div");
	keys.className = "keys";
	for (const spec of KEYS) {
		const btn = document.createElement("button");
		btn.className = "key";
		const active = player.getMode(spec.channel) === spec.mode;
		const live = responds(spec.channel, spec.mode);
		btn.classList.toggle("active", active);
		btn.classList.toggle("inert", !live);
		btn.setAttribute("aria-pressed", String(active));
		btn.title = `${spec.channel} · ${spec.mode}` + (live ? "" : " (this lightbar does not respond to it)");
		const caption = document.createElement("span");
		caption.className = "key-caption";
		caption.textContent = spec.caption;
		const label = document.createElement("span");
		label.className = "key-label";
		label.textContent = spec.label;
		btn.append(caption, label);
		btn.onclick = () => setChannelMode(spec.channel, active ? null : spec.mode);
		keys.append(btn);
	}
	housing.append(keys);

	// channel and mode originate from COMPONENT.VirtualOutputs -- set as
	// text, not interpolated HTML.
	const outputs = Object.keys(current.virtualOutputs);
	if (outputs.length) {
		const derived = document.createElement("div");
		derived.className = "derived-status";
		for (const channel of outputs) {
			const mode = player.getMode(channel);
			const chip = document.createElement("span");
			chip.className = "derived" + (mode ? " on" : "");
			chip.textContent = mode ? `${channel} → ${mode}` : channel;
			chip.title = "A channel this lightbar derives from the others";
			derived.append(chip);
		}
		housing.append(derived);
	}
	el.append(housing);
	placeController();
}

// The controller floats over the viewer. It is shrunk to fit a small
// viewer, and remembers where it was dragged to as a share of the free
// space, so it keeps its corner when the window changes size.
const CONTROLLER_MARGIN = 12;
function controllerRoom() {
	const box = $("controller");
	const stage = $("stage");
	const scale = Math.max(0.5, Math.min(1, (stage.clientWidth - CONTROLLER_MARGIN * 2) / box.offsetWidth, (stage.clientHeight - CONTROLLER_MARGIN * 2) / box.offsetHeight));
	return {
		scale,
		w: Math.max(0, stage.clientWidth - CONTROLLER_MARGIN * 2 - box.offsetWidth * scale),
		h: Math.max(0, stage.clientHeight - CONTROLLER_MARGIN * 2 - box.offsetHeight * scale),
	};
}
function placeController(x = settings().controllerX, y = settings().controllerY) {
	const box = $("controller");
	box.hidden = !settings().controllerShown || !current;
	if (box.hidden) return;
	const room = controllerRoom();
	box.style.transform = `scale(${room.scale.toFixed(3)})`;
	box.style.left = `${CONTROLLER_MARGIN + Math.min(1, Math.max(0, x)) * room.w}px`;
	box.style.top = `${CONTROLLER_MARGIN + Math.min(1, Math.max(0, y)) * room.h}px`;
}
{
	const box = $("controller");
	let drag: { dx: number; dy: number; x: number; y: number } | null = null;
	let lastDown = 0;
	box.addEventListener("pointerdown", (e) => {
		const target = e.target as HTMLElement;
		if (e.button !== 0 || !target.closest("[data-drag]") || target.closest("button")) return;
		// A second press straight after the first puts it back. (Not a
		// dblclick listener: the captured pointer retargets those events.)
		if (e.timeStamp - lastDown < 350) {
			lastDown = 0;
			setSetting("controllerX", 0.5);
			setSetting("controllerY", 1);
			return;
		}
		lastDown = e.timeStamp;
		const rect = box.getBoundingClientRect();
		drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top, x: settings().controllerX, y: settings().controllerY };
		box.setPointerCapture(e.pointerId);
		box.classList.add("dragging");
		e.preventDefault();
	});
	box.addEventListener("pointermove", (e) => {
		if (!drag) return;
		const stage = $("stage").getBoundingClientRect();
		const room = controllerRoom();
		drag.x = room.w ? (e.clientX - drag.dx - stage.left - CONTROLLER_MARGIN) / room.w : 0.5;
		drag.y = room.h ? (e.clientY - drag.dy - stage.top - CONTROLLER_MARGIN) / room.h : 1;
		drag.x = Math.min(1, Math.max(0, drag.x));
		drag.y = Math.min(1, Math.max(0, drag.y));
		placeController(drag.x, drag.y);
	});
	const drop = () => {
		if (!drag) return;
		setSetting("controllerX", drag.x);
		setSetting("controllerY", drag.y);
		drag = null;
		box.classList.remove("dragging");
	};
	box.addEventListener("pointerup", drop);
	box.addEventListener("pointercancel", drop);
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
// The stage changes size when the window does, and also when the workbench
// opens and closes.
new ResizeObserver(() => {
	renderer?.resize();
	if (viewMode === "3d") viewer3d?.resize();
	placeController();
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
		updateStrip(states);
		if (viewMode === "3d" && viewer3d) viewer3d.draw(states, player.getBoneAngles(), player.simTimeMs / 1000);
		else renderer.draw(states);
		needsRender = false;
	}
	requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
