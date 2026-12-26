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
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { CompiledComponent, CompiledElement, ResolvedState } from "../engine/types";
import { assetOrigin } from "../source/assets";
import { loadMaterial, loadModel, loadTexture, placeholderMaterial, type LoadedModel } from "./sourceAssets";

export type ModelStatus =
	| { kind: "none" } // component has no model (vehicle-mounted lights)
	| { kind: "loading" }
	| { kind: "loaded"; source: "local" | "github" }
	| { kind: "needs-consent" } // downloads not allowed yet
	| { kind: "unavailable"; model: string }; // not in the Photon 2 repository

const DEG = Math.PI / 180;
/** Brightness multiplier that pushes lit surfaces past the bloom threshold. */
const LIGHT_GAIN = 0.95;

/** Glow sprite diameter in Source units for a Scale = 1 light seen head-on,
 * and its brightness. The game's sprites are larger but far fainter; these
 * are tuned so a module reads as lit without swallowing its neighbours. */
const GLOW_SIZE = 5.5;
const GLOW_GAIN = 0.16;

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
	ctx.filter = "blur(6px)";
	ctx.fillStyle = "#fff";
	ctx.fillRect(14, 14, 100, 36);
	const t = new THREE.CanvasTexture(c);
	t.colorSpace = THREE.SRGBColorSpace;
	return t;
}

function backgroundTexture(): THREE.Texture {
	const c = document.createElement("canvas");
	c.width = c.height = 256;
	const ctx = c.getContext("2d")!;
	const g = ctx.createRadialGradient(128, 118, 10, 128, 128, 190);
	g.addColorStop(0, "#151925");
	g.addColorStop(0.6, "#0b0d14");
	g.addColorStop(1, "#050609");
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

interface Light2D {
	index: number;
	holder: THREE.Group;
	shape: THREE.MeshBasicMaterial;
	detail: THREE.MeshBasicMaterial | null;
	glow: THREE.Sprite;
	glowMat: THREE.SpriteMaterial;
	scale: number;
}

interface LightMesh {
	index: number;
	mesh: THREE.Mesh;
	mat: THREE.MeshBasicMaterial;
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
	private bloom: UnrealBloomPass;
	private root = new THREE.Group();
	private built: Built | null = null;
	private buildToken = 0;
	private framedFor: string | null = null;
	private status: ModelStatus = { kind: "none" };

	private quadGeo = makeLightQuad();
	private glowTex = radialTexture([
		[0, 1],
		[0.12, 0.55],
		[0.35, 0.16],
		[0.7, 0.03],
		[1, 0],
	]);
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

		this.scene.background = backgroundTexture();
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

		this.composer = new EffectComposer(this.renderer);
		this.composer.addPass(new RenderPass(this.scene, this.camera));
		this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.22, 0.3, 0.85);
		this.composer.addPass(this.bloom);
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
			for (const m of this.built.ownedMaterials) m.dispose();
		}
		this.built = next;
		if (next) this.root.add(next.group);
		this.onInvalidate();
	}

	// ---- scene construction -------------------------------------------------

	private build(component: CompiledComponent, loaded: LoadedModel | null, extra = new Map<string, LoadedModel | null>()): Built {
		const group = new THREE.Group();
		const built: Built = { group, lights2d: [], lightMeshes: [], subs: [], bones: [], bounds: new THREE.Box3(), ownedMaterials: [] };

		// Bone nodes, in bind pose. Meshes hang under the bone that owns their
		// vertices (rigidly), carrying that bone's pose-to-bone matrix, which
		// is how the engine itself places a vertex: boneToWorld * poseToBone.
		const boneNodes: THREE.Object3D[] = [];
		const slotMeshes = new Map<number, THREE.Mesh[]>();
		// A compiled model's vertices sit a quarter turn away from the entity
		// that displays it: the root bone's idle animation carries the 90
		// degree yaw studiomdl applies to every sequence. Element positions
		// are entity-relative (hence light_2d.lua's matching Rotation), so the
		// model, and its bones, go under that same turn.
		const modelGroup = new THREE.Group();
		modelGroup.rotation.z = Math.PI / 2;
		group.add(modelGroup);
		if (loaded) {
			const { model } = loaded;
			for (const b of model.bones) {
				const n = new THREE.Object3D();
				n.name = b.name;
				n.position.set(b.pos[0], b.pos[1], b.pos[2]);
				n.quaternion.set(b.quat[0], b.quat[1], b.quat[2], b.quat[3]).normalize();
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
			else if (el.templateGroup === "Sub" && loaded) this.buildSub(built, el, slotMeshes);
			else if (el.templateGroup === "Bone") {
				const node = resolveBone(el.props.Bone);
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
		const scale = Math.abs(Number(el.props.Scale) || 1);
		const bloomOffset = Number(el.props.ForwardBloomOffset) || 0;

		const holder = new THREE.Group();
		holder.position.set(el.position.x, el.position.y, el.position.z);
		holder.quaternion.copy(ROTATION_2D).multiply(angleQuat(el.angle.p, el.angle.y, el.angle.r));
		holder.visible = false;

		const mkMat = (map: THREE.Texture) =>
			new THREE.MeshBasicMaterial({
				map,
				transparent: true,
				blending: THREE.AdditiveBlending,
				depthWrite: false,
				polygonOffset: true,
				polygonOffsetFactor: -2,
				polygonOffsetUnits: -4,
				toneMapped: false,
			});

		const shape = mkMat(this.fallbackShape);
		const shapeMesh = new THREE.Mesh(this.quadGeo, shape);
		shapeMesh.scale.set(1, width, height);
		shapeMesh.renderOrder = 2;
		holder.add(shapeMesh);
		built.ownedMaterials.push(shape);

		const shapeName = materialName(el.props.Shape);
		if (shapeName) this.loadLightTexture(shapeName).then((t) => t && this.built === built && ((shape.map = t), (shape.needsUpdate = true), this.onInvalidate()));

		let detail: THREE.MeshBasicMaterial | null = null;
		const detailName = materialName(el.props.Detail);
		if (detailName) {
			const d = mkMat(this.fallbackShape);
			d.visible = false;
			const detailMesh = new THREE.Mesh(this.quadGeo, d);
			detailMesh.scale.set(1, width, height);
			detailMesh.position.x = 0.02;
			detailMesh.renderOrder = 2;
			holder.add(detailMesh);
			built.ownedMaterials.push(d);
			detail = d;
			this.loadLightTexture(detailName).then((t) => t && this.built === built && ((d.map = t), (d.visible = true), (d.needsUpdate = true), this.onInvalidate()));
		}

		const glowMat = new THREE.SpriteMaterial({ map: this.glowTex, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, transparent: true, toneMapped: false });
		const glow = new THREE.Sprite(glowMat);
		glow.position.x = bloomOffset;
		glow.renderOrder = 3;
		if (el.props.DrawLightPoints === false) glow.visible = false;
		holder.add(glow);
		built.ownedMaterials.push(glowMat);

		parent.add(holder);
		built.lights2d.push({ index: el.index, holder, shape, detail, glow, glowMat, scale });
	}

	/** A 2D light's Shape/Detail: a .png, or a .vmt naming a texture. */
	private async loadLightTexture(name: string): Promise<THREE.Texture | null> {
		const direct = await loadTexture(name);
		if (direct) return direct.texture;
		const mat = await loadMaterial(name);
		return (mat as THREE.MeshBasicMaterial).map ?? null;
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

		const mat = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
		const mesh = new THREE.Mesh(src.geometries[mi], mat);
		mesh.position.set(el.position.x, el.position.y, el.position.z);
		mesh.quaternion.copy(angleQuat(el.angle.p, el.angle.y, el.angle.r));
		const s = el.props.Scale as unknown;
		if (typeof s === "number") mesh.scale.setScalar(s);
		else if (s && typeof s === "object" && "x" in s) mesh.scale.set(Number((s as any).x) || 1, Number((s as any).y) || 1, Number((s as any).z) || 1);
		mesh.renderOrder = 2;
		mesh.visible = false;
		parent.add(mesh);
		built.ownedMaterials.push(mat);
		built.lightMeshes.push({ index: el.index, mesh, mat });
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

	draw(states: Record<number, ResolvedState>, boneAngles: Record<number, number>) {
		this.controls.update();
		const built = this.built;
		if (built) {
			for (const b of built.bones) {
				// light_bone.lua: angle[Axis] = -Value, via ManipulateBoneAngles.
				const v = -(boneAngles[b.index] ?? 0);
				this.tmpQ.copy(angleQuat(b.axis === "p" ? v : 0, b.axis === "y" ? v : 0, b.axis === "r" ? v : 0));
				b.node.quaternion.copy(b.bind).multiply(this.tmpQ);
			}
			this.root.updateMatrixWorld(true);

			for (const l of built.lights2d) {
				const s = states[l.index];
				const on = !!s && s.intensity > 0.004;
				l.holder.visible = on;
				if (!on) continue;
				const k = s.intensity * LIGHT_GAIN;
				l.shape.color.setRGB(s.color.r / 255, s.color.g / 255, s.color.b / 255, THREE.SRGBColorSpace).multiplyScalar(k);
				// The detail layer is the emitter itself: hotter, pulled towards white.
				if (l.detail) l.detail.color.setRGB((s.color.r * 5 + 255) / 1530, (s.color.g * 5 + 255) / 1530, (s.color.b * 5 + 255) / 1530, THREE.SRGBColorSpace).multiplyScalar(k * 0.7);

				// cl_render_light_2d.lua: glow sprites scale with how squarely the
				// light faces the eye (ViewDot ^ 1.5) and with Scale * Intensity.
				l.holder.getWorldPosition(this.tmpV);
				this.tmpF.set(1, 0, 0).transformDirection(l.holder.matrixWorld);
				const viewDot = Math.max(0, this.tmpF.dot(this.tmpV.subVectors(this.camera.position, this.tmpV).normalize()));
				const size = GLOW_SIZE * l.scale * s.intensity * Math.pow(viewDot, 1.5) * 1.3;
				l.glow.scale.setScalar(Math.max(0.0001, size));
				l.glowMat.color.setRGB(s.color.r / 255, s.color.g / 255, s.color.b / 255, THREE.SRGBColorSpace).multiplyScalar(GLOW_GAIN);
				l.glowMat.opacity = Math.min(1, viewDot * 1.5);
			}

			for (const l of built.lightMeshes) {
				const s = states[l.index];
				const on = !!s && s.intensity > 0.004;
				l.mesh.visible = on;
				if (on) l.mat.color.setRGB(s.color.r / 255, s.color.g / 255, s.color.b / 255, THREE.SRGBColorSpace).multiplyScalar(s.intensity * LIGHT_GAIN);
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
