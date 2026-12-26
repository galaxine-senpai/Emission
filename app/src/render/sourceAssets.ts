// Turns Photon 2's Source-engine assets into three.js objects: parsed models,
// materials built from .vmt files, and textures decoded from .vtf / .png.
// Everything is cached for the life of the page and fails soft -- a missing or
// unreadable file yields null / a neutral stand-in, never an exception.

import * as THREE from "three";
import { fetchAsset, hasAsset } from "../source/assets";
import { parseSourceModel, type SourceModel } from "../source/mdl";
import { decodeVtf } from "../source/vtf";
import { parseVmt, parseVmtColor, type Vmt } from "../source/vmt";

export interface LoadedModel {
	model: SourceModel;
	/** Per material slot: the material path ("dir/name", no extension) that
	 * exists upstream, or the first candidate when none does. */
	materialPaths: string[];
	/** Per material slot: every "dir/name" candidate, for name matching. */
	materialCandidates: string[][];
	geometries: THREE.BufferGeometry[];
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();

const modelCache = new Map<string, Promise<LoadedModel | null>>();

/** Load and parse "models/x/y.mdl" with its .vvd and .dx90.vtx. */
export function loadModel(path: string): Promise<LoadedModel | null> {
	const key = norm(path);
	let p = modelCache.get(key);
	if (!p) {
		p = (async () => {
			if (!key.endsWith(".mdl") || !(await hasAsset(key))) return null;
			const base = key.slice(0, -4);
			const [mdl, vvd, vtx] = await Promise.all([fetchAsset(key), fetchAsset(base + ".vvd"), fetchAsset(base + ".dx90.vtx")]);
			if (!mdl || !vvd || !vtx) return null;
			let model: SourceModel;
			try {
				model = parseSourceModel(mdl, vvd, vtx);
			} catch (e) {
				console.warn(`could not parse ${key}:`, e);
				return null;
			}
			const materialCandidates = model.materials.map((name) => model.materialDirs.map((d) => norm(d + name)));
			const materialPaths: string[] = [];
			for (const candidates of materialCandidates) {
				let found = candidates[0] ?? "";
				for (const c of candidates) {
					if (await hasAsset(`materials/${c}.vmt`)) {
						found = c;
						break;
					}
				}
				materialPaths.push(found);
			}
			const geometries = model.meshes.map((m) => {
				const g = new THREE.BufferGeometry();
				g.setAttribute("position", new THREE.BufferAttribute(m.positions, 3));
				g.setAttribute("normal", new THREE.BufferAttribute(m.normals, 3));
				g.setAttribute("uv", new THREE.BufferAttribute(m.uvs, 2));
				g.setIndex(new THREE.BufferAttribute(m.indices, 1));
				return g;
			});
			return { model, materialPaths, materialCandidates, geometries };
		})();
		modelCache.set(key, p);
	}
	return p;
}

/** After the asset source changes (the user allows downloads), cached
 * "not available" answers are stale. */
export function resetAssetCaches(): void {
	modelCache.clear();
	materialCache.clear();
	textureCache.clear();
	surfaceCache.clear();
}

// ---- textures ---------------------------------------------------------------

export interface LoadedTexture {
	texture: THREE.Texture;
	hasAlpha: boolean;
}

const textureCache = new Map<string, Promise<LoadedTexture | null>>();

/** Load "dir/name" (relative to materials/, extension optional) as a colour
 * texture, from a .vtf or a .png. Row 0 of the image is v = 0, matching
 * Source's UV convention, so model UVs are used unmodified. */
export function loadTexture(path: string): Promise<LoadedTexture | null> {
	const key = norm(path).replace(/\.(vtf|png)$/, "");
	let p = textureCache.get(key);
	if (!p) {
		p = (async (): Promise<LoadedTexture | null> => {
			try {
				const vtf = await fetchAsset(`materials/${key}.vtf`);
				if (vtf) {
					const img = decodeVtf(vtf, 1024);
					const tex = new THREE.DataTexture(img.data, img.width, img.height, THREE.RGBAFormat, THREE.UnsignedByteType);
					finishTexture(tex);
					return { texture: tex, hasAlpha: img.hasAlpha };
				}
				const png = await fetchAsset(`materials/${key}.png`);
				if (png) {
					const bitmap = await createImageBitmap(new Blob([png], { type: "image/png" }), { premultiplyAlpha: "none" });
					const tex = new THREE.Texture(bitmap as unknown as HTMLImageElement);
					finishTexture(tex);
					return { texture: tex, hasAlpha: true };
				}
			} catch (e) {
				console.warn(`could not load texture ${key}:`, e);
			}
			return null;
		})();
		textureCache.set(key, p);
	}
	return p;
}

function finishTexture(tex: THREE.Texture) {
	tex.flipY = false;
	tex.colorSpace = THREE.SRGBColorSpace;
	tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
	tex.magFilter = THREE.LinearFilter;
	tex.minFilter = THREE.LinearMipmapLinearFilter;
	tex.generateMipmaps = true;
	tex.anisotropy = 4;
	tex.needsUpdate = true;
}

// ---- materials --------------------------------------------------------------

const materialCache = new Map<string, Promise<THREE.Material>>();
const latin1 = new TextDecoder("latin1");

async function readVmt(path: string, depth = 0): Promise<Vmt | null> {
	const buf = await fetchAsset(`materials/${path}.vmt`);
	if (!buf) return null;
	const vmt = parseVmt(latin1.decode(buf));
	if (vmt.shader === "patch" && vmt.include && depth < 4) {
		const basePath = norm(vmt.include).replace(/^materials\//, "").replace(/\.vmt$/, "");
		const base = await readVmt(basePath, depth + 1);
		if (base) return { shader: base.shader, params: { ...base.params, ...vmt.params }, proxies: [...base.proxies, ...vmt.proxies] };
	}
	return vmt;
}

// ---- light surfaces (animated textures) -------------------------------------

/** What a light's Shape / Detail / DrawMaterial name resolves to: a texture,
 * and for a material with a texture transform, a function that moves it. */
export interface LightSurface {
	texture: THREE.Texture;
	alphaTest: boolean;
	/** Advance the material's proxies to `time` seconds. */
	update?: (time: number) => void;
}

const numbers = (v: string | undefined): number[] =>
	(v ?? "")
		.replace(/[[\]{}]/g, " ")
		.trim()
		.split(/\s+/)
		.map(Number)
		.filter((x) => Number.isFinite(x));

/** The subset of Source's material proxies that drive a texture transform
 * (LinearRamp, Sine, the arithmetic ones, TextureScroll, TextureTransform),
 * evaluated the way the engine does, in file order. */
function textureAnimator(vmt: Vmt, texture: THREE.Texture): ((time: number) => void) | undefined {
	const p = vmt.params;
	const uses = vmt.proxies.some((x) => x.name === "texturetransform" || x.name === "texturescroll");
	const staticTransform = p["$basetexturetransform"];
	if (!uses && !staticTransform) return undefined;

	const vars = new Map<string, number[]>();
	const read = (ref: string | undefined, fallback = 0): number[] => {
		if (ref === undefined) return [fallback];
		const m = /^(\$[\w]+)(?:\[(\d)\])?$/.exec(ref.toLowerCase());
		if (!m) {
			const n = numbers(ref);
			return n.length ? n : [fallback];
		}
		let v = vars.get(m[1]);
		if (!v) vars.set(m[1], (v = numbers(p[m[1]])));
		if (m[2] !== undefined) return [v[Number(m[2])] ?? fallback];
		return v.length ? v : [fallback];
	};
	const write = (ref: string | undefined, value: number[]) => {
		if (!ref) return;
		const m = /^(\$[\w]+)(?:\[(\d)\])?$/.exec(ref.toLowerCase());
		if (!m) return;
		if (m[2] === undefined) vars.set(m[1], value);
		else {
			const v = read(m[1]).slice();
			while (v.length <= Number(m[2])) v.push(0);
			v[Number(m[2])] = value[0];
			vars.set(m[1], v);
		}
	};
	const pair = (v: number[], d: number): [number, number] => [v[0] ?? d, v[1] ?? v[0] ?? d];

	texture.matrixAutoUpdate = false;
	const apply = (t: [number, number], s: [number, number], angleDeg: number, c: [number, number]) =>
		// Source: uv' = T(center + translate) * R * S * T(-center) * uv.
		texture.matrix.setUvTransform(t[0], t[1], s[0], s[1], (angleDeg * Math.PI) / 180, c[0], c[1]);

	if (staticTransform && !uses) {
		const grab = (word: string, d: number) => {
			const m = new RegExp(word + "\\s+(-?[\\d.]+)(?:\\s+(-?[\\d.]+))?").exec(staticTransform.toLowerCase());
			return m ? pair([parseFloat(m[1]), m[2] !== undefined ? parseFloat(m[2]) : NaN].filter(Number.isFinite), d) : ([d, d] as [number, number]);
		};
		apply(grab("translate", 0), grab("scale", 1), grab("rotate", 0)[0], grab("center", 0.5));
		return undefined;
	}

	return (time: number) => {
		vars.clear();
		for (const { name, params: q } of vmt.proxies) {
			const a = () => read(q.srcvar1)[0];
			const b = () => read(q.srcvar2)[0];
			switch (name) {
				case "linearramp":
					write(q.resultvar, [(parseFloat(q.rate) || 0) * time + (parseFloat(q.initialvalue) || 0)]);
					break;
				case "sine": {
					const period = read(q.sineperiod, 1)[0] || 1;
					const min = read(q.sinemin, 0)[0];
					const max = read(q.sinemax, 1)[0];
					const off = read(q.timeoffset, 0)[0];
					write(q.resultvar, [min + (max - min) * (Math.sin((2 * Math.PI * (time - off)) / period) * 0.5 + 0.5)]);
					break;
				}
				case "add":
					write(q.resultvar, [a() + b()]);
					break;
				case "subtract":
					write(q.resultvar, [a() - b()]);
					break;
				case "multiply":
					write(q.resultvar, [a() * b()]);
					break;
				case "divide":
					write(q.resultvar, [b() !== 0 ? a() / b() : 0]);
					break;
				case "int":
					write(q.resultvar, [Math.trunc(a())]);
					break;
				case "frac":
					write(q.resultvar, [a() - Math.trunc(a())]);
					break;
				case "equals":
					write(q.resultvar, read(q.srcvar1));
					break;
				case "texturescroll": {
					const rate = read(q.texturescrollrate, 1)[0];
					const ang = (read(q.texturescrollangle, 0)[0] * Math.PI) / 180;
					apply([rate * time * Math.cos(ang), rate * time * Math.sin(ang)], [1, 1], 0, [0.5, 0.5]);
					break;
				}
				case "texturetransform":
					apply(
						q.translatevar ? pair(read(q.translatevar), 0) : [0, 0],
						q.scalevar ? pair(read(q.scalevar), 1) : [1, 1],
						q.rotatevar ? read(q.rotatevar)[0] : 0,
						q.centervar ? pair(read(q.centervar), 0.5) : [0.5, 0.5],
					);
					break;
			}
		}
	};
}

const surfaceCache = new Map<string, Promise<LightSurface | null>>();

/** Resolve a light's material name. A .vmt wins over a bare texture of the
 * same name, since it may transform or animate that texture. */
export function loadLightSurface(name: string): Promise<LightSurface | null> {
	const key = norm(name).replace(/\.(vmt|vtf|png)$/, "");
	let p = surfaceCache.get(key);
	if (!p) {
		p = (async (): Promise<LightSurface | null> => {
			const vmt = (await hasAsset(`materials/${key}.vmt`)) ? await readVmt(key) : null;
			if (!vmt) {
				const direct = await loadTexture(key);
				return direct ? { texture: direct.texture, alphaTest: false } : null;
			}
			const base = vmt.params["$basetexture"];
			const loaded = base ? await loadTexture(base) : null;
			if (!loaded) return null;
			const alphaTest = truthy(vmt.params["$alphatest"]);
			// The transform lives on the texture, so an animated one is a
			// private copy (sharing the image).
			const probe = loaded.texture.clone();
			const update = textureAnimator(vmt, probe);
			if (!update && probe.matrixAutoUpdate) {
				probe.dispose();
				return { texture: loaded.texture, alphaTest };
			}
			probe.needsUpdate = true;
			update?.(0);
			return { texture: probe, alphaTest, update };
		})().catch((e) => {
			console.warn(`could not load light surface ${key}:`, e);
			return null;
		});
		surfaceCache.set(key, p);
	}
	return p;
}

const truthy = (v: string | undefined) => v !== undefined && v !== "0" && v !== "";

/** A neutral stand-in for a material whose .vmt is not in the repository. */
export function placeholderMaterial(): THREE.Material {
	return new THREE.MeshStandardMaterial({ color: 0x2b2d31, roughness: 0.55, metalness: 0.2 });
}

/** Build a three.js material for the Source material "dir/name". Always
 * resolves; an unknown material gets the placeholder. */
export function loadMaterial(path: string): Promise<THREE.Material> {
	const key = norm(path).replace(/\.vmt$/, "");
	let p = materialCache.get(key);
	if (!p) {
		p = (async () => {
			try {
				const vmt = await readVmt(key);
				if (!vmt) return placeholderMaterial();
				return await buildMaterial(vmt);
			} catch (e) {
				console.warn(`could not build material ${key}:`, e);
				return placeholderMaterial();
			}
		})();
		materialCache.set(key, p);
	}
	return p;
}

async function buildMaterial(vmt: Vmt): Promise<THREE.Material> {
	const p = vmt.params;
	const baseName = p["$basetexture"];
	const tex = baseName ? await loadTexture(baseName) : null;
	const map = tex?.texture ?? null;

	const translucent = truthy(p["$translucent"]) || truthy(p["$vertexalpha"]);
	const additive = truthy(p["$additive"]);
	const alpha = p["$alpha"] !== undefined ? Math.min(1, Math.max(0, parseFloat(p["$alpha"]) || 0)) : 1;
	const side = truthy(p["$nocull"]) ? THREE.DoubleSide : THREE.FrontSide;
	const tint = parseVmtColor(p["$color2"] ?? p["$color"]);
	const color = new THREE.Color(1, 1, 1);
	if (tint) color.setRGB(Math.min(1, tint[0]), Math.min(1, tint[1]), Math.min(1, tint[2]), THREE.SRGBColorSpace);

	let mat: THREE.Material;
	if (vmt.shader === "refract") {
		// Refractive glass: approximate as a faint glossy shell.
		mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.05, metalness: 0, transparent: true, opacity: 0.1, depthWrite: false, side });
	} else if (vmt.shader === "decalmodulate" || vmt.shader === "modulate") {
		// Tinted lens: multiplies what is behind it (2 * src * dst), so a
		// mid-grey texel leaves the background untouched.
		const m = new THREE.MeshBasicMaterial({ map, side, transparent: true, depthWrite: false });
		m.blending = THREE.CustomBlending;
		m.blendSrc = THREE.DstColorFactor;
		m.blendDst = THREE.SrcColorFactor;
		m.toneMapped = false;
		return m;
	} else if (vmt.shader === "unlitgeneric") {
		mat = new THREE.MeshBasicMaterial({ map, color, side });
	} else {
		const hasEnv = p["$envmap"] !== undefined;
		const std = new THREE.MeshStandardMaterial({
			map,
			color,
			side,
			roughness: truthy(p["$phong"]) ? 0.32 : 0.7,
			metalness: hasEnv ? 0.25 : 0.05,
			envMapIntensity: hasEnv ? 1.1 : 0.5,
		});
		if (truthy(p["$selfillum"])) {
			std.emissive = new THREE.Color(0xffffff);
			std.emissiveMap = map;
			std.emissiveIntensity = 0.9;
		}
		mat = std;
	}

	if (truthy(p["$alphatest"])) mat.alphaTest = 0.5;
	if (translucent || additive || alpha < 1) {
		mat.transparent = true;
		mat.depthWrite = false;
		mat.opacity = alpha;
	}
	if (additive) mat.blending = THREE.AdditiveBlending;
	if (baseName && norm(baseName) === "photon/common/blank") mat.visible = false;
	return mat;
}
