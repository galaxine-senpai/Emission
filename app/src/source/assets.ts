// Where the 3D view gets Photon 2's models and textures from.
//
// None of those files are in this repository or its build output: unlike the
// component Lua they are not MIT-licensed (see PHOTON2_LICENSE.txt), and many
// belong to third-party authors. Instead the handful of files a component
// needs are read on demand from one of two places:
//
//  1. A local Photon 2 checkout, when the dev server finds one at
//     `photon-v2-src/` (see vite.config.ts). No network, no consent needed.
//  2. The Photon 2 repository on GitHub, pinned to the commit recorded in
//     data/assetIndex.json. This is opt-in: nothing is requested until the
//     user allows it. Responses are kept in the browser's Cache Storage.
//
// Fetched bytes are only ever handed to the parsers in this directory, which
// bounds-check everything and produce plain typed arrays.

const LS_ALLOWED = "emission.assets.remote";
const CACHE_PREFIX = "emission-p2-assets-";
const LOCAL_BASE = "./p2-assets/";
const GITHUB_RAW = "https://raw.githubusercontent.com/photonle/Photon-v2/";

export type AssetSourceKind = "local" | "github";

interface AssetSource {
	kind: AssetSourceKind;
	base: string;
	files: Set<string>;
	commit?: string;
}

export function remoteAssetsAllowed(): boolean {
	try {
		return localStorage.getItem(LS_ALLOWED) === "1";
	} catch {
		return false;
	}
}

export function setRemoteAssetsAllowed(on: boolean): void {
	try {
		localStorage.setItem(LS_ALLOWED, on ? "1" : "0");
	} catch {
		/* no storage: the choice lasts for this page only */
	}
	if (on) sessionAllowed = true;
	sourcePromise = null;
	// Answers given while no source was available ("not found") are stale now.
	inflight.clear();
}

let sessionAllowed = false;
let sourcePromise: Promise<AssetSource | null> | null = null;
let localProbe: Promise<AssetSource | null> | null = null;

function probeLocal(): Promise<AssetSource | null> {
	return (localProbe ??= (async () => {
		try {
			const res = await fetch(LOCAL_BASE + "__index.json");
			if (!res.ok || !(res.headers.get("content-type") ?? "").includes("json")) return null;
			const files = (await res.json()) as string[];
			return { kind: "local", base: LOCAL_BASE, files: new Set(files) } satisfies AssetSource;
		} catch {
			return null;
		}
	})());
}

/** The active source, or null when no local checkout is served and the user
 * has not allowed downloads from GitHub. */
function getSource(): Promise<AssetSource | null> {
	return (sourcePromise ??= (async () => {
		const local = await probeLocal();
		if (local) return local;
		if (!sessionAllowed && !remoteAssetsAllowed()) return null;
		const index = (await import("../data/assetIndex.json")).default as { commit: string; files: string[] };
		return { kind: "github", base: `${GITHUB_RAW}${index.commit}/`, files: new Set(index.files), commit: index.commit };
	})());
}

export async function assetSourceKind(): Promise<AssetSourceKind | null> {
	return (await getSource())?.kind ?? null;
}

const normalize = (path: string) => path.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();

/** Whether `path` (e.g. "models/x/y.mdl") exists upstream. Never hits the network. */
export async function hasAsset(path: string): Promise<boolean> {
	const src = await getSource();
	return !!src && src.files.has(normalize(path));
}

const inflight = new Map<string, Promise<ArrayBuffer | null>>();

/** Bytes of one upstream file, or null if it does not exist, no source is
 * available, or the request fails. Concurrent and repeat calls share one
 * request. */
export function fetchAsset(path: string): Promise<ArrayBuffer | null> {
	const key = normalize(path);
	let p = inflight.get(key);
	if (!p) {
		p = load(key);
		inflight.set(key, p);
		// Parsed results are cached by the callers; drop the raw bytes.
		p.finally(() => setTimeout(() => inflight.delete(key), 30_000));
	}
	return p;
}

async function load(key: string): Promise<ArrayBuffer | null> {
	const src = await getSource();
	if (!src || !src.files.has(key)) return null;
	// Every path segment comes from the index (or a local directory walk), so
	// it is already a real file name; encode it anyway so nothing in a
	// component file can steer the URL.
	const url = src.base + key.split("/").map(encodeURIComponent).join("/");
	try {
		if (src.kind === "github" && typeof caches !== "undefined") {
			const cache = await caches.open(CACHE_PREFIX + src.commit);
			const hit = await cache.match(url);
			if (hit) return await hit.arrayBuffer();
			const res = await fetch(url);
			if (!res.ok) return null;
			cache.put(url, res.clone()).catch(() => {});
			return await res.arrayBuffer();
		}
		const res = await fetch(url);
		return res.ok ? await res.arrayBuffer() : null;
	} catch {
		return null;
	}
}

/** Delete every cached download (all pinned commits). */
export async function clearAssetCache(): Promise<void> {
	if (typeof caches === "undefined") return;
	for (const name of await caches.keys()) if (name.startsWith(CACHE_PREFIX)) await caches.delete(name);
}
