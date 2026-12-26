// Where the 3D view gets Photon's models and textures from.
//
//  1. Files next to the app, under `p2-assets/`. In a build that is the
//     bundle written by scripts/pack-assets.mjs (the files the bundled
//     components use, from the Photon 2 and Photon 1 repositories). Under the
//     dev server it is a whole local Photon 2 checkout if one is present (see
//     vite.config.ts). No consent needed: nothing leaves the app's own origin.
//  2. The Photon 2 repository on GitHub, pinned to the commit recorded in
//     data/assetIndex.json, for anything not found in (1) -- e.g. a component
//     added by an update. This is opt-in: nothing is requested until the user
//     allows it. Responses are kept in the browser's Cache Storage.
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
	sessionAllowed = on;
	// Answers given while no source was available ("not found") are stale now.
	inflight.clear();
}

let sessionAllowed = false;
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

let githubIndex: Promise<AssetSource> | null = null;

/** The pinned GitHub listing. Building it reads bundled data only. */
function githubSource(): Promise<AssetSource> {
	return (githubIndex ??= (async () => {
		const index = (await import("../data/assetIndex.json")).default as { commit: string; files: string[] };
		return { kind: "github", base: `${GITHUB_RAW}${index.commit}/`, files: new Set(index.files), commit: index.commit } satisfies AssetSource;
	})());
}

const normalize = (path: string) => path.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();

export type AssetOrigin = AssetSourceKind | "needs-consent";

/** Where `path` (e.g. "models/x/y.mdl") would be read from: next to the app,
 * from GitHub, from GitHub once the user allows it, or nowhere (null). Never
 * hits the network beyond the app's own origin. */
export async function assetOrigin(path: string): Promise<AssetOrigin | null> {
	const key = normalize(path);
	if ((await probeLocal())?.files.has(key)) return "local";
	if (!(await githubSource()).files.has(key)) return null;
	return sessionAllowed || remoteAssetsAllowed() ? "github" : "needs-consent";
}

/** Whether `path` can be read right now. */
export async function hasAsset(path: string): Promise<boolean> {
	const origin = await assetOrigin(path);
	return origin === "local" || origin === "github";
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
	const origin = await assetOrigin(key);
	if (origin !== "local" && origin !== "github") return null;
	const src = origin === "local" ? (await probeLocal())! : await githubSource();
	// Every path segment comes from an index of real file names; encode it
	// anyway so nothing in a component file can steer the URL.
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
		return res.ok ? await gunzipIfNeeded(await res.arrayBuffer()) : null;
	} catch {
		return null;
	}
}

/** Bundled files are stored gzipped under their original names (see
 * scripts/pack-assets.mjs); none of the real formats start with gzip's magic
 * bytes, so sniffing is unambiguous. */
async function gunzipIfNeeded(buf: ArrayBuffer): Promise<ArrayBuffer> {
	const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
	if (head[0] !== 0x1f || head[1] !== 0x8b) return buf;
	const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
	return await new Response(stream).arrayBuffer();
}

/** Delete every cached download (all pinned commits). */
export async function clearAssetCache(): Promise<void> {
	if (typeof caches === "undefined") return;
	for (const name of await caches.keys()) if (name.startsWith(CACHE_PREFIX)) await caches.delete(name);
}
