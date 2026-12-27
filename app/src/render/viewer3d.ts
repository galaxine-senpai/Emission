// 3D viewer: the component's real Photon 2 model with its lights placed and
// driven the way the game does it.
//
//  - 2D elements are quads at their authored position/angle (Photon 2's
//    light_2d.lua: Rotation * LocalAngles, facing the result's forward axis)
//    plus a camera-facing glow that fades as the light turns away.
//  - Mesh elements re-draw one mesh of a model, tinted by the current state.
//  - Sub elements swap a material slot on the model.
//  - Bone elements rotate a model bone; anything BoneParent-ed follows it.
//
// Everything under `root` is in Source coordinates (x forward, y left, z up,
// inches); `root` itself carries the one rotation into three.js' y-up space.
// When no model is available the lights are still drawn, floating in place.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { CompiledComponent, CompiledElement, ResolvedState } from "../engine/types";
import { assetOrigin } from "../source/assets";
import { loadLightSurface, loadMaterial, loadModel, loadTexture, placeholderMaterial, type LightSurface, type LoadedModel } from "./sourceAssets";

export type ModelStatus =
	| { kind: "none" } // component has no model (vehicle-mounted lights)
	| { kind: "loading" }
	| { kind: "loaded"; source: "local" | "github" }
	| { kind: "needs-consent" } // downloads not allowed yet
	| { kind: "unavailable"; model: string }; // not in the Photon 2 repository

import { layerColor } from "../engine/color";
import type { BlendPair, RGB } from "../engine/types";
import { MAX_RT_LIGHTS, rtUniforms, setRayTraceGeometry, setRayTraceQuality, setRayTraced, type RayTraceQuality } from "./rayTrace";
import { LAYER_BLOOM, LAYER_MESH_SRC, LAYER_OCCLUDER, LAYER_PREPASS, PhotonBloomPass, makeLdrTarget } from "./photonBloom";

const DEG = Math.PI / 180;
// Sprite sizes from cl_render_light_2d.lua, in Source units for a Scale = 1
// light at full intensity seen head-on.
const GLOW_SIZE = 8;
const SUB_MID_SIZE = GLOW_SIZE * 0.5;
const SUB_OUTER_SIZE = GLOW_SIZE * 2;
const ADD_WIDE_SIZE = SUB_OUTER_SIZE * 2;
const ADD_FLARE_SIZE = GLOW_SIZE * 3;
const ADD_WIDE_ALPHA = 64 / 255;
/** The game whitens a light's detail (by up to 192) and a lit mesh (by up to
 * 128) the darker the surroundings are ("overexposure"). This is how dark
 * the viewer's surroundings count as: 0 = daylight, 1 = pitch black. */
const DARKNESS = 0.7;
/** Ray-traced mode: how strongly a lit element lights its surroundings.
 * Scales (linear colour) / distance^2, distances in Source units. */
const RT_POWER = 260;
const DETAIL_WHITE = 192 * DARKNESS;
const MESH_WHITE = 128 * DARKNESS;

/** Source Angle(pitch, yaw, roll) -> quaternion, in Source axes. */
function angleQuat(p: number, y: number, r: number): THREE.Quaternion {
	return new THREE.Quaternion().setFromEuler(new THREE.Euler(r * DEG, p * DEG, y * DEG, "ZYX"));
}

// light_2d.lua: Light.Rotation = Angle( 0, 90, 0 ), applied before LocalAngles.
const ROTATION_2D = angleQuat(0, 90, 0);

/** Unit quad in the YZ plane facing +X (a 2D light's forward axis), with
 * v = 0 along the top edge like the textures in sourceAssets. */
function makeLightQuad(): THREE.BufferGeometry {
	const g = new THREE.BufferGeometry();
	// left = +Y, up = +Z
	g.setAttribute("position", new THREE.Float32BufferAttribute([0, 0.5, 0.5, 0, -0.5, 0.5, 0, -0.5, -0.5, 0, 0.5, -0.5], 3));
	g.setAttribute("uv", new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
	g.setIndex([0, 1, 2, 0, 2, 3]);
	return g;
}

function radialTexture(stops: Array<[number, number]>, size = 128): THREE.Texture {
	const c = document.createElement("canvas");
	c.width = c.height = size;
	const ctx = c.getContext("2d")!;
	const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
	for (const [at, a] of stops) g.addColorStop(at, `rgba(255,255,255,${a})`);
	ctx.fillStyle = "#000";
	ctx.fillRect(0, 0, size, size);
	ctx.fillStyle = g;
	ctx.fillRect(0, 0, size, size);
	const t = new THREE.CanvasTexture(c);
	t.colorSpace = THREE.SRGBColorSpace;
	return t;
}

/** Stand-in for a light's Shape texture: a soft-edged block. */
function softRectTexture(): THREE.Texture {
	const c = document.createElement("canvas");
	c.width = 128;
	c.height = 64;
	const ctx = c.getContext("2d")!;
	ctx.fillStyle = "#000";
	ctx.fillRect(0, 0, 128, 64);
	ctx.filter = "blur(6px)";
	ctx.fillStyle = "#fff";
	ctx.fillRect(14, 14, 100, 36);
	const t = new THREE.CanvasTexture(c);
	t.colorSpace = THREE.SRGBColorSpace;
	return t;
}

/** The main scene pass, with an optional depth pre-pass.
 *
 * Ray-traced materials are expensive per pixel, and a model is many
 * overlapping parts: drawn straight, every hidden surface is ray traced and
 * then painted over. With the pre-pass on, the opaque model is first drawn
 * to the depth buffer alone, so in the colour pass the graphics card's
 * early depth test throws hidden pixels away before their shader runs and
 * each pixel is ray traced once. */
class DepthPrepassRenderPass extends RenderPass {
	prepass = false;
	// Pushed back a hair so the real surfaces, drawn with a different
	// shader, still pass the depth test against their own pre-pass depth.
	private depthOnly = new THREE.MeshBasicMaterial({ colorWrite: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 2 });

	render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget, deltaTime: number, maskActive: boolean) {
		if (!this.prepass) {
			this.clear = true;
			super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
			return;
		}
		const scene = this.scene as THREE.Scene;
		const camera = this.camera as THREE.Camera;
		const autoClear = renderer.autoClear;
		const background = scene.background;
		const mask = camera.layers.mask;
		renderer.autoClear = false;
		renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
		renderer.clear();
		scene.background = null;
		scene.overrideMaterial = this.depthOnly;
		camera.layers.set(LAYER_PREPASS);
		renderer.render(scene, camera);
		camera.layers.mask = mask;
		scene.overrideMaterial = null;
		scene.background = background;
		renderer.autoClear = autoClear;
		// The colour pass keeps the depth just laid down.
		this.clear = false;
		super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
	}
}

const BACKDROPS = {
	dark: ["#151925", "#0b0d14", "#050609"],
	light: ["#eef0f3", "#d9dce2", "#bfc3cb"],
} as const;

function backgroundTexture(kind: keyof typeof BACKDROPS): THREE.Texture {
	const c = document.createElement("canvas");
	c.width = c.height = 256;
	const ctx = c.getContext("2d")!;
	const g = ctx.createRadialGradient(128, 118, 10, 128, 128, 190);
	const [inner, mid, outer] = BACKDROPS[kind];
	g.addColorStop(0, inner);
	g.addColorStop(0.6, mid);
	g.addColorStop(1, outer);
	ctx.fillStyle = g;
	ctx.fillRect(0, 0, 256, 256);
	const t = new THREE.CanvasTexture(c);
	t.colorSpace = THREE.SRGBColorSpace;
	return t;
}

function materialName(v: unknown): string | undefined {
	if (typeof v === "string") return v;
	if (v && typeof v === "object") {
		const o = v as Record<string, unknown>;
		const n = o.MaterialName ?? o.Name;
		if (typeof n === "string") return n;
	}
	return undefined;
}

/** Every layer here is drawn as texture * colour straight onto (or off) the
 * frame, which is what the game's materials amount to: the light textures
 * are opaque, bright-on-black images. */
interface Light2D {
	index: number;
	holder: THREE.Group;
	scale: number;
	matrixScale: number;
	fill: THREE.MeshBasicMaterial | null;
	detail: THREE.MeshBasicMaterial | null;
	shape: THREE.MeshBasicMaterial;
	bloom: THREE.MeshBasicMaterial;
	/** Half the larger side: the emitter's size for ray-traced lighting. */
	radius: number;
	/** Subtractive / additive glow sprites; absent when DrawLightPoints is off. */
	subOuter: THREE.Sprite | null;
	subMid: THREE.Sprite | null;
	addWide: THREE.Sprite | null;
	addFlare: THREE.Sprite | null;
	matrixSub: THREE.Sprite[];
	matrixAdd: THREE.Sprite[];
}

interface LightMesh {
	index: number;
	meshes: THREE.Mesh[];
	draw: THREE.MeshBasicMaterial;
	source: THREE.MeshBasicMaterial;
	bloom: THREE.MeshBasicMaterial;
	/** Textured materials named by states (DrawMaterial / BloomMaterial),
	 * loaded on first use; null = could not be loaded. */
	surfaces: Map<string, LightSurface | null>;
	currentDraw: string | undefined;
	currentBloom: string | undefined;
}

interface SubSwap {
	index: number;
	meshes: THREE.Mesh[];
	original: THREE.Material[];
	byState: Map<string, THREE.Material>;
	current: string | null;
}

interface BoneDrive {
	index: number;
	node: THREE.Object3D;
	bind: THREE.Quaternion;
	axis: "p" | "y" | "r";
}

/** One component's scene graph plus the handles the per-frame update needs. */
interface Built {
	group: THREE.Group;
	lights2d: Light2D[];
	lightMeshes: LightMesh[];
	modelMeshes: THREE.Mesh[];
	/** Texture animations (material proxies) to advance each frame. */
	animators: Set<(time: number) => void>;
	/** Projected (beam) elements: only used as lights in ray-traced mode. */
	projected: Array<{ index: number; node: THREE.Object3D; cone: number; power: number }>;
	/** Ray-traced mode: the plane the light falls on, and which opaque meshes
	 * the shadow geometry was last built from. */
	ground: THREE.Mesh | null;
	shadowKey: string;
	subs: SubSwap[];
	bones: BoneDrive[];
	bounds: THREE.Box3;
	ownedMaterials: THREE.Material[];
}

export class Viewer3D {
	onStatus: (status: ModelStatus) => void = () => {};
	/** Called when the picture changed for a reason other than playback
	 * (camera moved, an asset finished loading). */
	onInvalidate: () => void = () => {};

	private renderer: THREE.WebGLRenderer;
	private scene = new THREE.Scene();
	private camera = new THREE.PerspectiveCamera(32, 1, 1, 5000);
	private controls: OrbitControls;
	private composer: EffectComposer;
	private scenePass!: DepthPrepassRenderPass;
	private bloom: PhotonBloomPass;
	private root = new THREE.Group();
	private built: Built | null = null;
	private buildToken = 0;
	private framedFor: string | null = null;
	private status: ModelStatus = { kind: "none" };

	private quadGeo = makeLightQuad();
	/** photon/sprites/sprite_generic and sprites/emv/flare_secondary; soft
	 * stand-ins until (or unless) the real ones load. */
	private spriteTex = radialTexture([
		[0, 1],
		[0.25, 0.5],
		[0.5, 0.16],
		[0.8, 0.03],
		[1, 0],
	]);
	private flareTex = radialTexture([
		[0, 1],
		[0.15, 0.45],
		[0.5, 0.08],
		[1, 0],
	]);
	private spriteMats = new Set<THREE.SpriteMaterial>();
	private flareMats = new Set<THREE.SpriteMaterial>();
	private tmpC: RGB = { r: 0, g: 0, b: 0 };
	private tmpCol = new THREE.Color();
	private rayTraced = false;
	private groundMat: THREE.MeshStandardMaterial | null = null;
	private lastShadowBuild = 0;
	private groundEnv: THREE.Texture | null = null;
	private fallbackShape = softRectTexture();
	private tmpV = new THREE.Vector3();
	private tmpF = new THREE.Vector3();
	private tmpQ = new THREE.Quaternion();

	private container: HTMLElement;

	constructor(container: HTMLElement) {
		this.container = container;
		this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
		this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
		// Linear, not filmic: a filmic curve drags saturated emergency colours
		// towards white long before they clip.
		this.renderer.toneMapping = THREE.LinearToneMapping;
		this.renderer.toneMappingExposure = 1;
		this.renderer.domElement.className = "viewer3d-canvas";
		container.appendChild(this.renderer.domElement);

		this.scene.background = backgroundTexture("dark");
		const pmrem = new THREE.PMREMGenerator(this.renderer);
		this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
		this.scene.environmentIntensity = 0.38;
		pmrem.dispose();
		const key = new THREE.DirectionalLight(0xdfe6ff, 0.9);
		key.position.set(40, 90, 70);
		this.scene.add(key, new THREE.HemisphereLight(0x8fa0c0, 0x0a0b10, 0.35));

		// Source (x fwd, y left, z up) -> three (y up): x stays, z -> y, y -> -z.
		this.root.rotation.x = -Math.PI / 2;
		this.scene.add(this.root);

		this.controls = new OrbitControls(this.camera, this.renderer.domElement);
		this.controls.enableDamping = true;
		this.controls.dampingFactor = 0.12;
		this.controls.addEventListener("change", () => this.onInvalidate());

		// 8-bit frame, like the game's: the subtractive glow layers rely on
		// the picture clamping at black.
		this.composer = new EffectComposer(this.renderer, makeLdrTarget(1, 1, true, 4));
		this.scenePass = new DepthPrepassRenderPass(this.scene, this.camera);
		this.composer.addPass(this.scenePass);
		this.bloom = new PhotonBloomPass(this.scene, this.camera);
		this.composer.addPass(this.bloom);

		const swapSprite = (name: string, mats: Set<THREE.SpriteMaterial>, set: (t: THREE.Texture) => void) =>
			loadTexture(name).then((t) => {
				if (!t) return;
				set(t.texture);
				for (const m of mats) m.map = t.texture;
				this.onInvalidate();
			});
		swapSprite("photon/sprites/sprite_generic", this.spriteMats, (t) => (this.spriteTex = t));
		swapSprite("sprites/emv/flare_secondary", this.flareMats, (t) => (this.flareTex = t));
		this.composer.addPass(new OutputPass());
		this.resize();
	}

	resize() {
		const { width, height } = this.container.getBoundingClientRect();
		const w = Math.max(1, Math.floor(width));
		const h = Math.max(1, Math.floor(height));
		this.renderer.setSize(w, h, false);
		this.composer.setSize(w, h);
		this.camera.aspect = w / h;
		this.camera.updateProjectionMatrix();
	}

	private backdrop: keyof typeof BACKDROPS = "dark";

	/** The colour behind the model. */
	setBackdrop(kind: keyof typeof BACKDROPS) {
		if (kind === this.backdrop) return;
		this.backdrop = kind;
		(this.scene.background as THREE.Texture | null)?.dispose();
		this.scene.background = backgroundTexture(kind);
		this.onInvalidate();
	}

	private rtLightLimit = MAX_RT_LIGHTS;

	/** How much work ray-traced mode does per pixel (see rayTrace.ts). */
	setRayTraceQuality(q: RayTraceQuality) {
		this.rtLightLimit = setRayTraceQuality(q);
		this.onInvalidate();
	}

	private glowSprites = false;

	/** How a light's glow is made: "bloom" spreads the lit shapes with a real
	 * multi-scale bloom; "sprites" draws Photon's own glow sprites (flat
	 * discs) with its classic small bloom. */
	setGlowStyle(style: "bloom" | "sprites") {
		this.glowSprites = style === "sprites";
		this.bloom.mode = this.glowSprites ? "classic" : "chain";
		this.onInvalidate();
	}

	/** Experimental: lit elements light the model and a ground plane, with
	 * ray-traced shadows (see rayTrace.ts). */
	setRayTracing(on: boolean) {
		this.rayTraced = on;
		if (!on) {
			rtUniforms.rtCount.value = 0;
			setRayTraceGeometry([]);
			if (this.built) this.built.shadowKey = "";
		}
		this.onInvalidate();
	}

	/** Per-frame upkeep for ray-traced mode: materials, ground, shadow
	 * geometry. Cheap when nothing changed. */
	private updateRayTracing(built: Built) {
		const on = this.rayTraced;
		for (const m of built.modelMeshes) setRayTraced(m.material as THREE.Material, on);

		if (on && !built.ground && !built.bounds.isEmpty()) {
			const size = built.bounds.getSize(this.tmpV);
			const reach = Math.max(size.x, size.y) * 2.4;
			if (!this.groundMat) {
				// The ground should show only what the lightbar throws on it,
				// so it gets a black environment of its own to reflect.
				const dark = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
				dark.mapping = THREE.EquirectangularReflectionMapping;
				dark.needsUpdate = true;
				this.groundEnv = dark;
			}
			this.groundMat ??= new THREE.MeshStandardMaterial({ color: 0x45474b, roughness: 0.5, metalness: 0, alphaMap: radialTexture([[0, 1], [0.3, 1], [1, 0]], 256), transparent: true, envMap: this.groundEnv });
			const ground = new THREE.Mesh(new THREE.CircleGeometry(reach, 64), this.groundMat);
			// Just under the component, where a vehicle's roof would be.
			const c = built.bounds.getCenter(this.tmpV);
			ground.position.set(c.x, c.y, built.bounds.min.z - 0.6);
			ground.renderOrder = -1;
			ground.layers.enable(LAYER_OCCLUDER);
			built.group.add(ground);
			built.ground = ground;
		}
		if (built.ground) {
			built.ground.visible = on;
			setRayTraced(this.groundMat!, on);
		}
		if (!on) return;
		if (built.ground) {
			built.ground.updateWorldMatrix(true, false);
			const n = this.tmpF.set(0, 0, 1).transformDirection(built.ground.matrixWorld);
			const c = built.ground.getWorldPosition(this.tmpV);
			rtUniforms.rtGround.value.set(n.x, n.y, n.z, -n.dot(c));
			rtUniforms.rtGroundCentre.value.set(c.x, c.y, c.z, (built.ground.geometry as THREE.CircleGeometry).parameters.radius);
			const col = this.groundMat!.color;
			rtUniforms.rtGroundAlbedo.value.set(col.r, col.g, col.b);
		}

		// Shadow casters: the opaque parts of the model, once their real
		// materials are in. Rebuilt when that set changes.
		const casters = built.modelMeshes.filter((m) => !(m.material as THREE.Material).transparent);
		const key = casters.map((m) => m.id).join(",");
		const now = performance.now();
		if (key !== built.shadowKey && now - this.lastShadowBuild > 400) {
			built.shadowKey = key;
			this.lastShadowBuild = now;
			setRayTraceGeometry(casters);
		}
	}

	private rtCandidates: Array<{ power: number; pos: THREE.Vector3; dir: THREE.Vector3; color: THREE.Vector3; directional: number; radius: number; cone: number; near: number }> = [];
	private rtUsed = 0;

	private addRtLight(pos: THREE.Vector3, dir: THREE.Vector3, color: THREE.Color, gain: number, directional: number, radius: number, cone = 0, near = 0) {
		const power = Math.max(color.r, color.g, color.b) * gain;
		if (power < 0.01) return;
		const c = (this.rtCandidates[this.rtUsed] ??= { power: 0, pos: new THREE.Vector3(), dir: new THREE.Vector3(), color: new THREE.Vector3(), directional: 1, radius: 1, cone: 0, near: 0 });
		this.rtUsed++;
		c.power = power;
		c.pos.copy(pos);
		c.dir.copy(dir);
		c.color.set(color.r, color.g, color.b).multiplyScalar(gain);
		c.directional = directional;
		c.radius = radius;
		c.cone = cone;
		c.near = near;
	}

	/** Hand the strongest lights to the shader. */
	private commitRtLights() {
		const list = this.rtCandidates.slice(0, this.rtUsed).sort((a, b) => b.power - a.power);
		const n = Math.min(this.rtLightLimit, list.length);
		for (let i = 0; i < n; i++) {
			rtUniforms.rtPos.value[i].copy(list[i].pos);
			rtUniforms.rtDir.value[i].copy(list[i].dir);
			rtUniforms.rtColor.value[i].copy(list[i].color);
			rtUniforms.rtParams.value[i].set(list[i].directional, list[i].radius, list[i].cone, list[i].near);
		}
		rtUniforms.rtCount.value = n;
		this.rtUsed = 0;
	}

	/** The graphics adapter the browser gave us (e.g. "NVIDIA GeForce RTX
	 * ..."), or "" if the browser hides it. */
	gpuName(): string {
		const gl = this.renderer.getContext();
		const ext = gl.getExtension("WEBGL_debug_renderer_info");
		const raw = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || "");
		// "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)" -> the middle part.
		const m = /^ANGLE \([^,]*,\s*([^,]+?)(?:\s+Direct3D.*|\s+\(0x.*)?(?:,.*)?\)$/.exec(raw);
		return (m ? m[1] : raw).trim();
	}

	getStatus(): ModelStatus {
		return this.status;
	}

	private setStatus(s: ModelStatus) {
		this.status = s;
		this.onStatus(s);
	}

	/** Show `component`. Loads its model in the background; the lights appear
	 * immediately and the model drops in when it is ready. */
	setComponent(component: CompiledComponent | null) {
		const token = ++this.buildToken;
		if (!component) {
			this.swap(null);
			return;
		}
		// Lights first, without a model, so there is never a blank frame.
		const refit = this.framedFor !== component.id;
		this.swap(this.build(component, null));
		if (refit) {
			this.frame();
			this.framedFor = component.id;
		}

		const modelPath = component.model;
		if (!modelPath) {
			this.setStatus({ kind: "none" });
			return;
		}
		this.setStatus({ kind: "loading" });
		(async () => {
			const source = await assetOrigin(modelPath);
			if (token !== this.buildToken) return;
			if (source === "needs-consent") {
				this.setStatus({ kind: "needs-consent" });
				return;
			}
			if (!source) {
				this.setStatus({ kind: "unavailable", model: modelPath });
				return;
			}
			const loaded = await loadModel(modelPath);
			if (token !== this.buildToken) return;
			if (!loaded) {
				this.setStatus({ kind: "unavailable", model: modelPath });
				return;
			}
			// Mesh elements may point at other (emissive) models; fetch them too.
			const extra = new Map<string, LoadedModel | null>();
			const wanted = new Set<string>();
			for (const el of component.elements) {
				const m = el.templateGroup === "Mesh" && typeof el.props.Model === "string" ? (el.props.Model as string).toLowerCase() : null;
				if (m && m !== modelPath.toLowerCase()) wanted.add(m);
			}
			await Promise.all([...wanted].map(async (m) => extra.set(m, await loadModel(m))));
			if (token !== this.buildToken) return;
			this.swap(this.build(component, loaded, extra));
			if (refit) this.frame();
			this.setStatus({ kind: "loaded", source });
			this.onInvalidate();
		})().catch((e) => {
			console.warn("3D model load failed:", e);
			if (token === this.buildToken) this.setStatus({ kind: "unavailable", model: modelPath });
		});
	}

	private swap(next: Built | null) {
		if (this.built) {
			this.root.remove(this.built.group);
			for (const m of this.built.ownedMaterials) {
				this.spriteMats.delete(m as THREE.SpriteMaterial);
				this.flareMats.delete(m as THREE.SpriteMaterial);
				m.dispose();
			}
		}
		this.built = next;
		if (next) this.root.add(next.group);
		this.onInvalidate();
	}

	// ---- scene construction -------------------------------------------------

	private build(component: CompiledComponent, loaded: LoadedModel | null, extra = new Map<string, LoadedModel | null>()): Built {
		const group = new THREE.Group();
		const built: Built = { group, lights2d: [], lightMeshes: [], modelMeshes: [], animators: new Set(), projected: [], ground: null, shadowKey: "", subs: [], bones: [], bounds: new THREE.Box3(), ownedMaterials: [] };

		// Bone nodes, in bind pose. Meshes hang under the bone that owns their
		// vertices (rigidly), carrying that bone's pose-to-bone matrix, which
		// is how the engine itself places a vertex: boneToWorld * poseToBone.
		const boneNodes: THREE.Object3D[] = [];
		const slotMeshes = new Map<number, THREE.Mesh[]>();
		// Bones are posed as the model's idle animation has them, which is
		// where a non-static model's orientation relative to its entity lives
		// (see SourceBone.animQuat). Element positions are entity-relative.
		const modelGroup = new THREE.Group();
		group.add(modelGroup);
		if (loaded) {
			const { model } = loaded;
			for (const b of model.bones) {
				const n = new THREE.Object3D();
				n.name = b.name;
				const pos = b.animPos ?? b.pos;
				const quat = b.animQuat ?? b.quat;
				n.position.set(pos[0], pos[1], pos[2]);
				n.quaternion.set(quat[0], quat[1], quat[2], quat[3]).normalize();
				boneNodes.push(n);
			}
			model.bones.forEach((b, i) => (b.parent >= 0 && boneNodes[b.parent] ? boneNodes[b.parent] : modelGroup).add(boneNodes[i]));
			group.updateMatrixWorld(true);
			const poseToBone = model.bones.map((b) => {
				const m = b.poseToBone;
				return new THREE.Matrix4().set(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11], 0, 0, 0, 1);
			});

			const skin = model.skins[0];
			model.meshes.forEach((mesh, mi) => {
				if (mesh.subModel !== 0) return; // default body group choice
				const slot = skin?.[mesh.material] ?? mesh.material;
				const path = loaded.materialPaths[slot] ?? "";
				// photon/generic/* are the slots Mesh elements light up; the game
				// draws them only through those elements.
				if (path.startsWith("photon/generic/")) return;
				for (const [bone, geometry] of this.splitByBone(loaded, mi, boneNodes.length)) {
					const obj = new THREE.Mesh(geometry, placeholderMaterial());
					obj.userData.slot = slot;
					const parent = boneNodes[bone];
					if (parent) {
						obj.matrixAutoUpdate = false;
						obj.matrix.copy(poseToBone[bone]);
						parent.add(obj);
					} else modelGroup.add(obj);
					(slotMeshes.get(slot) ?? slotMeshes.set(slot, []).get(slot)!).push(obj);
					built.modelMeshes.push(obj);
					obj.updateWorldMatrix(true, false);
					geometry.computeBoundingBox();
					if (geometry.boundingBox) built.bounds.union(geometry.boundingBox.clone().applyMatrix4(obj.matrixWorld));
					loadMaterial(path).then((mat) => {
						if (this.built !== built) return;
						// A Sub element owns this slot's material choice: hand it the
						// real base material and let the next frame re-apply.
						const sub = built.subs.find((s) => s.meshes.includes(obj));
						if (sub) {
							sub.original[sub.meshes.indexOf(obj)] = mat;
							sub.current = null;
						} else obj.material = mat;
						obj.renderOrder = mat.transparent ? 1 : 0;
						this.onInvalidate();
					});
				}
			});
		}

		const resolveBone = (ref: unknown): THREE.Object3D | null => {
			if (!loaded) return null;
			if (typeof ref === "number") return boneNodes[ref] ?? null;
			if (typeof ref === "string") {
				const i = loaded.model.bones.findIndex((b) => b.name.toLowerCase() === ref.toLowerCase());
				return i >= 0 ? boneNodes[i] : null;
			}
			return null;
		};

		for (const el of component.elements) {
			const bp = el.props.BoneParent;
			const hasBoneParent = bp !== undefined && bp !== -1;
			const parentBone = hasBoneParent ? resolveBone(bp) : null;
			// A bone-parented element's position is relative to a bone we can
			// only place once the model is loaded.
			if (hasBoneParent && !parentBone) continue;
			const parent = parentBone ?? group;

			if (el.templateGroup === "2D") this.build2D(built, el, parent);
			else if (el.templateGroup === "Mesh") this.buildMeshLight(built, el, parent, component, loaded, extra);
			else if (el.templateGroup === "Projected") {
				const node = new THREE.Object3D();
				node.position.set(el.position.x, el.position.y, el.position.z);
				node.quaternion.copy(angleQuat(el.angle.p, el.angle.y, el.angle.r));
				parent.add(node);
				{
					// The beam's cone, from the projected texture's field of view.
					const fov = Math.max(Number(el.props.HorizontalFOV) || 90, Number(el.props.VerticalFOV) || 90);
					const brightness = Number(el.props.Brightness) || 1;
					built.projected.push({ index: el.index, node, cone: Math.cos((Math.min(170, fov) * Math.PI) / 360), power: Math.max(0.5, Math.min(4, brightness * 6)) });
				}
			} else if (el.templateGroup === "Sub" && loaded) this.buildSub(built, el, slotMeshes);
			else if (el.templateGroup === "Bone") {
				// light_bone.lua: `Bone` is a bone name, `BoneId` its index.
				const node = resolveBone(el.props.BoneId ?? el.props.Bone);
				const axis = el.props.Axis === "p" || el.props.Axis === "r" ? el.props.Axis : "y";
				if (node) built.bones.push({ index: el.index, node, bind: node.quaternion.clone(), axis });
			}
		}

		if (built.bounds.isEmpty()) {
			for (const l of built.lights2d) built.bounds.expandByPoint(l.holder.getWorldPosition(this.tmpV));
			if (!built.bounds.isEmpty()) built.bounds.expandByScalar(3);
		}
		return built;
	}

	/** Geometry for one model mesh, split by the bone that owns each triangle. */
	private splitByBone(loaded: LoadedModel, meshIndex: number, boneCount: number): Array<[number, THREE.BufferGeometry]> {
		const mesh = loaded.model.meshes[meshIndex];
		const full = loaded.geometries[meshIndex];
		if (boneCount <= 1) return [[0, full]];
		const byBone = new Map<number, number[]>();
		for (let i = 0; i < mesh.indices.length; i += 3) {
			const bone = mesh.bones[mesh.indices[i]];
			let list = byBone.get(bone);
			if (!list) byBone.set(bone, (list = []));
			list.push(mesh.indices[i], mesh.indices[i + 1], mesh.indices[i + 2]);
		}
		if (byBone.size === 1) return [[byBone.keys().next().value as number, full]];
		return [...byBone].map(([bone, idx]) => {
			const g = new THREE.BufferGeometry();
			g.setAttribute("position", full.getAttribute("position"));
			g.setAttribute("normal", full.getAttribute("normal"));
			g.setAttribute("uv", full.getAttribute("uv"));
			g.setIndex(idx);
			return [bone, g] as [number, THREE.BufferGeometry];
		});
	}

	private build2D(built: Built, el: CompiledElement, parent: THREE.Object3D) {
		const width = Math.abs(Number(el.props.Width) || 1);
		const height = Math.abs(Number(el.props.Height) || 1);
		const scale = typeof el.props.Scale === "number" ? Math.abs(el.props.Scale) : 1;
		const bloomOffset = Number(el.props.ForwardBloomOffset) || 0;
		const n = built.lights2d.length;
		const signedWidth = (Number(el.props.Width) || 1) * (el.props.FlipHorizontal ? -1 : 1);
		const signedHeight = (Number(el.props.Height) || 1) * (el.props.FlipVertical ? -1 : 1);

		const holder = new THREE.Group();
		holder.position.set(el.position.x, el.position.y, el.position.z);
		holder.quaternion.copy(ROTATION_2D).multiply(angleQuat(el.angle.p, el.angle.y, el.angle.r));
		holder.visible = false;

		// The game draws every light's glow sprites first, light by light
		// (so one light's subtractive halo bites into the glow of the lights
		// drawn before it), then every light's quads.
		const spriteOrder = 100 + n * 8;
		const quadOrder = 1_000_000 + n * 4;

		const quad = (map: THREE.Texture, subtract: boolean, order: number, layer = 0) => {
			const mat = new THREE.MeshBasicMaterial({
				map,
				color: 0x000000,
				transparent: true,
				blending: THREE.CustomBlending,
				blendEquation: subtract ? THREE.ReverseSubtractEquation : THREE.AddEquation,
				blendSrc: THREE.OneFactor,
				blendDst: THREE.OneFactor,
				blendEquationAlpha: THREE.AddEquation,
				blendSrcAlpha: THREE.ZeroFactor,
				blendDstAlpha: THREE.OneFactor,
				depthWrite: false,
				side: THREE.DoubleSide,
				polygonOffset: true,
				polygonOffsetFactor: -2,
				polygonOffsetUnits: -4,
				toneMapped: false,
			});
			const mesh = new THREE.Mesh(this.quadGeo, mat);
			// The quad's own u axis runs right-to-left as seen from in front, so
			// the width is negated to put a texture the right way round (it
			// only shows on lights with lettering, like a message board).
			// A negative Width / Height then mirrors it, as DrawQuadEasy does.
			mesh.scale.set(1, -signedWidth, signedHeight);
			mesh.renderOrder = order;
			mesh.layers.set(layer);
			holder.add(mesh);
			built.ownedMaterials.push(mat);
			return mat;
		};
		const whenLoaded = (name: string, apply: (t: THREE.Texture) => void) =>
			loadLightSurface(name).then((surface) => {
				if (!surface || this.built !== built) return;
				apply(surface.texture);
				if (surface.update) built.animators.add(surface.update);
				this.onInvalidate();
			});

		let fill: THREE.MeshBasicMaterial | null = null;
		let detail: THREE.MeshBasicMaterial | null = null;
		const detailName = materialName(el.props.Detail);
		if (detailName) {
			const f = (fill = quad(this.fallbackShape, true, quadOrder));
			const d = (detail = quad(this.fallbackShape, false, quadOrder + 1));
			f.visible = d.visible = false;
			whenLoaded(detailName, (t) => {
				f.map = d.map = t;
				f.visible = d.visible = true;
				f.needsUpdate = d.needsUpdate = true;
			});
		}

		const shape = quad(this.fallbackShape, false, quadOrder + 2);
		const bloom = quad(this.fallbackShape, false, 2, LAYER_BLOOM);
		const shapeName = materialName(el.props.Shape);
		if (shapeName)
			whenLoaded(shapeName, (t) => {
				shape.map = bloom.map = t;
				shape.needsUpdate = bloom.needsUpdate = true;
			});

		const sprite = (kind: "sprite" | "flare", subtract: boolean, order: number, at?: THREE.Vector3) => {
			const mat = new THREE.SpriteMaterial({
				map: kind === "flare" ? this.flareTex : this.spriteTex,
				color: 0x000000,
				transparent: true,
				blending: THREE.CustomBlending,
				blendEquation: subtract ? THREE.ReverseSubtractEquation : THREE.AddEquation,
				blendSrc: THREE.OneFactor,
				blendDst: THREE.OneFactor,
				blendEquationAlpha: THREE.AddEquation,
				blendSrcAlpha: THREE.ZeroFactor,
				blendDstAlpha: THREE.OneFactor,
				depthWrite: false,
				depthTest: false, // $ignorez
				toneMapped: false,
			});
			(kind === "flare" ? this.flareMats : this.spriteMats).add(mat);
			const sp = new THREE.Sprite(mat);
			if (at) sp.position.copy(at);
			else sp.position.x = bloomOffset;
			sp.renderOrder = order;
			holder.add(sp);
			built.ownedMaterials.push(mat);
			return sp;
		};

		const points = el.props.DrawLightPoints !== false;
		// LightMatrix: extra glow points, given as (right, forward, up) offsets.
		const rawMatrix = el.props.LightMatrix as unknown;
		const matrixPoints = (Array.isArray(rawMatrix) ? rawMatrix : rawMatrix && typeof rawMatrix === "object" ? Object.values(rawMatrix) : [])
			.filter((v): v is { x: number; y: number; z: number } => !!v && typeof v === "object" && typeof (v as any).x === "number")
			.map((v) => new THREE.Vector3(bloomOffset + (Number(v.y) || 0), -(Number(v.x) || 0), Number(v.z) || 0));

		parent.add(holder);
		built.lights2d.push({
			index: el.index,
			holder,
			scale,
			matrixScale: Number(el.props.LightMatrixScaleMultiplier) || 1,
			fill,
			detail,
			shape,
			bloom,
			radius: Math.max(width, height) * 0.5,
			subOuter: points ? sprite("sprite", true, spriteOrder) : null,
			subMid: points ? sprite("sprite", true, spriteOrder + 1) : null,
			matrixSub: points ? matrixPoints.map((at) => sprite("sprite", true, spriteOrder + 2, at)) : [],
			addWide: points ? sprite("sprite", false, spriteOrder + 3) : null,
			addFlare: points ? sprite("flare", false, spriteOrder + 4) : null,
			matrixAdd: points ? matrixPoints.map((at) => sprite("flare", false, spriteOrder + 5, at)) : [],
		});
	}

	private buildMeshLight(built: Built, el: CompiledElement, parent: THREE.Object3D, component: CompiledComponent, loaded: LoadedModel | null, extra: Map<string, LoadedModel | null>) {
		const own = typeof el.props.Model === "string" ? (el.props.Model as string).toLowerCase() : null;
		const src = own && own !== component.model?.toLowerCase() ? extra.get(own) : loaded;
		if (!src || !el.meshName) return;
		const want = el.meshName.replace(/\\/g, "/").toLowerCase();
		const base = want.split("/").pop();
		const matches: number[] = [];
		src.model.meshes.forEach((m, i) => {
			const candidates = src.materialCandidates[m.material] ?? [];
			if (candidates.includes(want) || src.model.materials[m.material] === base) matches.push(i);
		});
		const mi = matches[(el.meshSubIndex ?? 1) - 1];
		if (mi === undefined) return;

		// light_mesh.lua: the mesh is drawn in its DrawColor, alpha-blended by
		// intensity ("photon/common/glow"), before the model's translucent
		// parts; the bloom pass draws it again in DrawColor and BloomColor.
		const mk = (layer: number, order: number, opaque: boolean) => {
			const mat = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: !opaque, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
			const mesh = new THREE.Mesh(src.geometries[mi], mat);
			mesh.position.set(el.position.x, el.position.y, el.position.z);
			mesh.quaternion.copy(angleQuat(el.angle.p, el.angle.y, el.angle.r));
			const s = el.props.Scale as unknown;
			if (typeof s === "number") mesh.scale.setScalar(s);
			else if (s && typeof s === "object" && "x" in s) mesh.scale.set(Number((s as any).x) || 1, Number((s as any).y) || 1, Number((s as any).z) || 1);
			mesh.renderOrder = order;
			mesh.layers.set(layer);
			mesh.visible = false;
			parent.add(mesh);
			built.ownedMaterials.push(mat);
			return { mesh, mat };
		};
		const draw = mk(0, 0.5, false);
		const source = mk(LAYER_MESH_SRC, 0, false);
		const bloom = mk(LAYER_BLOOM, 1, true);
		built.lightMeshes.push({ index: el.index, meshes: [draw.mesh, source.mesh, bloom.mesh], draw: draw.mat, source: source.mat, bloom: bloom.mat, surfaces: new Map(), currentDraw: undefined, currentBloom: undefined });
	}

	private buildSub(built: Built, el: CompiledElement, slotMeshes: Map<number, THREE.Mesh[]>) {
		const raw = el.props.Indexes as unknown;
		const slots = (Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : []).filter((n): n is number => typeof n === "number");
		const meshes = slots.flatMap((s) => slotMeshes.get(s) ?? []);
		if (meshes.length === 0 || !el.subMaterials) return;
		const sub: SubSwap = { index: el.index, meshes, original: meshes.map((m) => m.material as THREE.Material), byState: new Map(), current: null };
		for (const [state, path] of Object.entries(el.subMaterials)) {
			loadMaterial(path).then((mat) => {
				if (this.built !== built) return;
				sub.byState.set(state, mat);
				sub.current = null; // re-apply on the next frame
				this.onInvalidate();
			});
		}
		built.subs.push(sub);
	}

	// ---- camera -------------------------------------------------------------

	/** Front three-quarter view that fits the whole component. */
	frame() {
		const b = this.built?.bounds;
		const box = b && !b.isEmpty() ? b.clone() : new THREE.Box3(new THREE.Vector3(-10, -25, -3), new THREE.Vector3(10, 25, 5));
		this.root.updateMatrixWorld(true);
		box.applyMatrix4(this.root.matrixWorld);
		const sphere = box.getBoundingSphere(new THREE.Sphere());
		const radius = Math.max(4, sphere.radius);
		const fovV = this.camera.fov * DEG;
		const fovH = 2 * Math.atan(Math.tan(fovV / 2) * this.camera.aspect);
		const dist = (radius / Math.sin(Math.min(fovV, fovH) / 2)) * 0.98;
		// Look at the component's long side, from whichever of the two the
		// lights mostly face (ties go to the front, +x), a little above and
		// a touch off-centre.
		const size = b && !b.isEmpty() ? b.getSize(new THREE.Vector3()) : new THREE.Vector3(1, 2, 1);
		const alongX = size.x > size.y * 1.15;
		let facing = 0;
		for (const l of this.built?.lights2d ?? []) {
			this.tmpF.set(1, 0, 0).applyQuaternion(l.holder.getWorldQuaternion(this.tmpQ));
			// World here still includes root's turn; undo it to compare in Source axes.
			facing += alongX ? -this.tmpF.z : this.tmpF.x;
		}
		const sign = facing < -0.5 ? -1 : 1;
		// Source (x, y, z) is three (x, z, -y).
		const dir = alongX ? new THREE.Vector3(0.1, 0.24, -sign) : new THREE.Vector3(sign, 0.24, 0.1);
		dir.normalize();
		this.camera.position.copy(sphere.center).addScaledVector(dir, dist);
		this.camera.near = Math.max(0.1, dist / 200);
		this.camera.far = dist * 40;
		this.camera.updateProjectionMatrix();
		this.controls.target.copy(sphere.center);
		this.controls.minDistance = radius * 0.25;
		this.controls.maxDistance = dist * 8;
		this.controls.update();
		this.onInvalidate();
	}

	// ---- per-frame ----------------------------------------------------------

	/** Point a mesh light's materials at the textures its current state names
	 * (or back at the plain glow). Loads them the first time they are asked for. */
	private applyMeshSurface(built: Built, l: LightMesh, drawName: string | undefined, bloomName: string | undefined) {
		const resolve = (name: string | undefined): LightSurface | null | undefined => {
			if (!name) return null;
			if (!l.surfaces.has(name)) {
				l.surfaces.set(name, null);
				loadLightSurface(name).then((surface) => {
					if (this.built !== built) return;
					l.surfaces.set(name, surface);
					if (surface?.update) built.animators.add(surface.update);
					l.currentDraw = l.currentBloom = "\u0000"; // re-apply
					this.onInvalidate();
				});
			}
			return l.surfaces.get(name);
		};
		const set = (mats: THREE.MeshBasicMaterial[], surface: LightSurface | null | undefined) => {
			for (const m of mats) {
				m.map = surface?.texture ?? null;
				m.alphaTest = surface?.alphaTest ? 0.5 : 0;
				m.needsUpdate = true;
			}
		};
		if (drawName !== l.currentDraw) {
			l.currentDraw = drawName;
			set([l.draw, l.source], resolve(drawName));
		}
		if (bloomName !== l.currentBloom) {
			l.currentBloom = bloomName;
			set([l.bloom], resolve(bloomName));
		}
	}

	/** Set `target` to a state layer's colour at `intensity`, plus `white` on
	 * every channel, clamped the way an 8-bit vertex colour is. */
	private setLayer(target: THREE.Color, pair: BlendPair | undefined, intensity: number, white = 0, gain = 1) {
		if (!pair) {
			target.setRGB(0, 0, 0);
			return;
		}
		const c = layerColor(pair, intensity, this.tmpC);
		const ch = (v: number) => Math.min(255, Math.max(0, v + white)) / 255;
		target.setRGB(ch(c.r), ch(c.g), ch(c.b), THREE.SRGBColorSpace).multiplyScalar(gain);
	}

	private setSprite(sprite: THREE.Sprite, pair: BlendPair | undefined, intensity: number, size: number, alpha = 1) {
		sprite.visible = !!pair && size > 0.001;
		if (!sprite.visible) return;
		sprite.scale.setScalar(size);
		this.setLayer(sprite.material.color, pair, intensity, 0, alpha);
	}

	/** `time` is the playback clock in seconds; it drives animated textures. */
	draw(states: Record<number, ResolvedState>, boneAngles: Record<number, number>, time = 0) {
		this.controls.update();
		const built = this.built;
		if (built) {
			for (const animate of built.animators) animate(time);
			for (const b of built.bones) {
				// light_bone.lua: angle[Axis] = -Value, via ManipulateBoneAngles.
				const v = -(boneAngles[b.index] ?? 0);
				this.tmpQ.copy(angleQuat(b.axis === "p" ? v : 0, b.axis === "y" ? v : 0, b.axis === "r" ? v : 0));
				b.node.quaternion.copy(b.bind).multiply(this.tmpQ);
			}
			this.root.updateMatrixWorld(true);

			this.updateRayTracing(built);
			const rt = this.rayTraced;

			// Opaque model parts hide lit surfaces in the bloom pass too, and
			// (unless they have cut-out holes) fill the depth pre-pass.
			for (const m of built.modelMeshes) {
				const mat = m.material as THREE.Material;
				if (mat.transparent) m.layers.disable(LAYER_OCCLUDER);
				else m.layers.enable(LAYER_OCCLUDER);
				if (mat.transparent || mat.alphaTest > 0 || !mat.depthWrite) m.layers.disable(LAYER_PREPASS);
				else m.layers.enable(LAYER_PREPASS);
			}
			this.scenePass.prepass = rt;

			for (const l of built.lights2d) {
				const s = states[l.index];
				const i = s ? Math.min(1, Math.max(0, s.intensity)) : 0;
				const layers = s?.layers;
				let viewDot = 0;
				if (i > 0.004 && layers) {
					// light_2d.lua DoPreRender: ViewDot, how squarely the light
					// faces the eye. A light facing away is not drawn at all.
					l.holder.getWorldPosition(this.tmpV);
					this.tmpF.set(1, 0, 0).transformDirection(l.holder.matrixWorld);
					viewDot = this.tmpF.dot(this.tmpV.subVectors(this.camera.position, this.tmpV).normalize());
				}
				if (rt && i > 0.004 && layers) {
					// The light itself shines whichever way the camera looks.
					this.setLayer(this.tmpCol, layers.inner ?? layers.shape, i);
					l.holder.getWorldPosition(this.tmpV).addScaledVector(this.tmpF, 0.3);
					this.addRtLight(this.tmpV, this.tmpF, this.tmpCol, RT_POWER * l.scale * l.scale, 1, l.radius);
				}
				const on = viewDot > 0;
				l.holder.visible = on;
				if (!on || !layers) continue;

				if (l.fill) this.setLayer(l.fill.color, layers.fill, i);
				// SourceDetailColor runs half again as intense, plus overexposure.
				if (l.detail) this.setLayer(l.detail.color, layers.detail, Math.min(1, i * 1.5), DETAIL_WHITE * i);
				this.setLayer(l.shape.color, layers.shape, i);
				l.bloom.color.copy(l.shape.color);

				if (!l.subOuter) continue;
				if (!this.glowSprites) {
					l.subOuter.visible = l.subMid!.visible = l.addWide!.visible = l.addFlare!.visible = false;
					for (const sp of l.matrixSub) sp.visible = false;
					for (const sp of l.matrixAdd) sp.visible = false;
					continue;
				}
				const subDot = Math.pow(viewDot, 1.2) * 0.9;
				const addDot = Math.pow(viewDot, 1.5) * 1.3;
				const k = l.scale * i;
				this.setSprite(l.subOuter, layers.glow, i, SUB_OUTER_SIZE * k * subDot);
				this.setSprite(l.subMid!, layers.mid, i, SUB_MID_SIZE * k * subDot);
				this.setSprite(l.addWide!, layers.inner, i, ADD_WIDE_SIZE * k * addDot, ADD_WIDE_ALPHA);
				this.setSprite(l.addFlare!, layers.inner, i, ADD_FLARE_SIZE * k * addDot);
				for (const sp of l.matrixSub) this.setSprite(sp, layers.glow, i, SUB_OUTER_SIZE * k * l.matrixScale * subDot);
				for (const sp of l.matrixAdd) this.setSprite(sp, layers.inner, i, ADD_FLARE_SIZE * k * l.matrixScale * addDot);
			}

			for (const l of built.lightMeshes) {
				const s = states[l.index];
				const i = s ? Math.min(1, Math.max(0, s.intensity)) : 0;
				const on = i > 0.004 && !!s?.layers;
				for (const m of l.meshes) m.visible = on;
				if (!on) continue;
				this.applyMeshSurface(built, l, s.drawMaterial, s.bloomMaterial);
				this.setLayer(l.draw.color, s.layers!.draw, i, MESH_WHITE * i);
				l.source.color.copy(l.draw.color);
				l.draw.opacity = l.source.opacity = i;
				this.setLayer(l.bloom.color, s.layers!.bloom, i);
				if (rt) {
					const g = l.meshes[0].geometry;
					if (!g.boundingSphere) g.computeBoundingSphere();
					this.tmpV.copy(g.boundingSphere!.center).applyMatrix4(l.meshes[0].matrixWorld);
					const radius = g.boundingSphere!.radius * l.meshes[0].scale.x;
					this.addRtLight(this.tmpV, this.tmpF.set(0, 1, 0), l.bloom.color, RT_POWER * Math.max(1, radius * radius * 0.5), 0, radius);
				}
			}
			if (rt) {
				// A beam: what a rotating beacon actually throws around.
				for (const p of built.projected) {
					const s = states[p.index];
					if (!s || s.intensity <= 0.004) continue;
					this.tmpCol.setRGB(s.color.r / 255, s.color.g / 255, s.color.b / 255, THREE.SRGBColorSpace).multiplyScalar(Math.min(1, s.intensity));
					p.node.getWorldPosition(this.tmpV);
					this.tmpF.set(1, 0, 0).transformDirection(p.node.matrixWorld);
					this.addRtLight(this.tmpV, this.tmpF, this.tmpCol, RT_POWER * 14 * p.power, 0, 1.2, p.cone, 3.5);
				}
				this.commitRtLights();
			}

			for (const sub of built.subs) {
				const name = states[sub.index]?.name ?? "OFF";
				if (name === sub.current) continue;
				sub.current = name;
				const mat = sub.byState.get(name);
				sub.meshes.forEach((m, i) => (m.material = mat ?? sub.original[i]));
			}
		}
		this.composer.render();
	}
}
