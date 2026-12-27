// Photon 2's light bloom. As in cl_render_bloom.lua, the lit shapes and
// meshes are drawn on their own against the scene's depth, and that picture
// is blurred and added back over the frame.
//
// Two ways of blurring it, as in the game:
//   "classic"  the default path there: a tight and a wide Gaussian, added
//              back a fixed number of times. Small, hard glow; the wide
//              haze comes from the glow sprites instead.
//   "chain"    the game's experimental shader bloom (cl_render_bloom_shader):
//              a chain of half-size copies, blurred on the way down and back
//              up, so light spreads smoothly from a tight core to a wide
//              halo with no sprites involved.
//
// Who draws what is decided by three.js layers, set up in viewer3d.ts:
//   LAYER_OCCLUDER  opaque model geometry, depth only
//   LAYER_MESH_SRC  mesh lights in their draw colour ("mesh source")
//   LAYER_BLOOM     mesh lights in their bloom colour + 2D light shapes
import * as THREE from "three";
import { FullScreenQuad, Pass } from "three/examples/jsm/postprocessing/Pass.js";

export const LAYER_BLOOM = 1;
export const LAYER_MESH_SRC = 2;
export const LAYER_OCCLUDER = 3;
/** Opaque, non-cut-out model geometry: what the ray-traced view's depth
 * pre-pass draws (see DepthPrepassRenderPass in viewer3d.ts). */
export const LAYER_PREPASS = 4;

// cl_convars.lua defaults.
const INNER_BLUR = 1; // ph2_bloom_inner_blur_x / _y
const OUTER_BLUR = 5; // ph2_bloom_outer_blur_x / _y
const ADD_OUTER = 2; // ph2_bloom_add_outer_passes
const ADD_INNER = 4; // ph2_bloom_add_inner_passes
const ADD_MESH_SRC = 2; // ph2_bloom_add_src_passes
/** The game blurs at screen resolution; blur sizes are scaled from this
 * height so the glow covers the same share of the picture at any size. */
const REFERENCE_HEIGHT = 1080;

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const COPY_FRAG = /* glsl */ `
uniform sampler2D tMap;
varying vec2 vUv;
void main() {
	gl_FragColor = vec4(texture2D(tMap, vUv).rgb, 1.0);
}`;

// 9-tap Gaussian using bilinear taps.
const BLUR_FRAG = /* glsl */ `
uniform sampler2D tMap;
uniform vec2 uStep;
varying vec2 vUv;
void main() {
	vec3 c = texture2D(tMap, vUv).rgb * 0.2270270270;
	c += (texture2D(tMap, vUv + uStep * 1.3846153846).rgb + texture2D(tMap, vUv - uStep * 1.3846153846).rgb) * 0.3162162162;
	c += (texture2D(tMap, vUv + uStep * 3.2307692308).rgb + texture2D(tMap, vUv - uStep * 3.2307692308).rgb) * 0.0702702703;
	gl_FragColor = vec4(c, 1.0);
}`;

// Shader-bloom defaults from cl_convars.lua (ph2_bloom_shader_*).
const CHAIN_LEVELS = 6;
const CHAIN_SPREAD = 0.8;
const CHAIN_INTENSITY = 6;
const CHAIN_RADIUS = 1;
/** How much of a channel's overexposure spills into the other two, so the
 * hottest part of a light runs towards white the way a camera sees it. */
const CHAIN_SPILL = 0.22;

// Downsample: 13 taps (a 4x4 box plus a wider ring), which keeps small
// bright shapes from flickering as they move across texels.
const DOWN_FRAG = /* glsl */ `
uniform sampler2D tMap;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
	vec3 a = texture2D(tMap, vUv + uTexel * vec2(-2.0, -2.0)).rgb;
	vec3 b = texture2D(tMap, vUv + uTexel * vec2(0.0, -2.0)).rgb;
	vec3 c = texture2D(tMap, vUv + uTexel * vec2(2.0, -2.0)).rgb;
	vec3 d = texture2D(tMap, vUv + uTexel * vec2(-2.0, 0.0)).rgb;
	vec3 e = texture2D(tMap, vUv).rgb;
	vec3 f = texture2D(tMap, vUv + uTexel * vec2(2.0, 0.0)).rgb;
	vec3 g = texture2D(tMap, vUv + uTexel * vec2(-2.0, 2.0)).rgb;
	vec3 h = texture2D(tMap, vUv + uTexel * vec2(0.0, 2.0)).rgb;
	vec3 i = texture2D(tMap, vUv + uTexel * vec2(2.0, 2.0)).rgb;
	vec3 j = texture2D(tMap, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
	vec3 k = texture2D(tMap, vUv + uTexel * vec2(1.0, -1.0)).rgb;
	vec3 l = texture2D(tMap, vUv + uTexel * vec2(-1.0, 1.0)).rgb;
	vec3 m = texture2D(tMap, vUv + uTexel * vec2(1.0, 1.0)).rgb;
	vec3 col = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
	gl_FragColor = vec4(col, 1.0);
}`;

// Upsample: 3x3 tent of the smaller level, plus this level's own share.
const UP_FRAG = /* glsl */ `
uniform sampler2D tSmall;
uniform sampler2D tThis;
uniform vec2 uTexel;
uniform float uWeight;
varying vec2 vUv;
void main() {
	vec4 o = uTexel.xyxy * vec4(1.0, 1.0, -1.0, 0.0);
	vec3 s = texture2D(tSmall, vUv - o.xy).rgb + texture2D(tSmall, vUv - o.wy).rgb * 2.0 + texture2D(tSmall, vUv - o.zy).rgb;
	s += texture2D(tSmall, vUv + o.zw).rgb * 2.0 + texture2D(tSmall, vUv).rgb * 4.0 + texture2D(tSmall, vUv + o.xw).rgb * 2.0;
	s += texture2D(tSmall, vUv + o.zy).rgb + texture2D(tSmall, vUv + o.wy).rgb * 2.0 + texture2D(tSmall, vUv + o.xy).rgb;
	gl_FragColor = vec4(s / 16.0 + texture2D(tThis, vUv).rgb * uWeight, 1.0);
}`;

const CHAIN_COMBINE_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tBloom;
uniform sampler2D tCapture;
uniform sampler2D tMeshSrc;
uniform vec3 uGain; // bloom, sharp capture, mesh source
uniform float uSpill;
varying vec2 vUv;
void main() {
	vec3 c = texture2D(tScene, vUv).rgb;
	c += texture2D(tBloom, vUv).rgb * uGain.x;
	c += texture2D(tCapture, vUv).rgb * uGain.y;
	c += texture2D(tMeshSrc, vUv).rgb * uGain.z;
	// Overexposure: what a channel cannot show spills into the others.
	vec3 over = max(c - 1.0, 0.0);
	float spill = (over.r + over.g + over.b) * uSpill;
	c = min(c, 1.0) + (spill - over * uSpill) ;
	// Soft shoulder into white instead of a hard clip.
	const float knee = 0.7;
	vec3 hot = max(c - knee, 0.0) / (1.0 - knee);
	c = min(c, knee) + (1.0 - knee) * (1.0 - exp(-hot));
	gl_FragColor = vec4(c, 1.0);
}`;

const COMBINE_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tOuter;
uniform sampler2D tInner;
uniform sampler2D tMeshSrc;
uniform vec3 uGain;
varying vec2 vUv;
void main() {
	vec3 c = texture2D(tScene, vUv).rgb;
	c += texture2D(tOuter, vUv).rgb * uGain.x;
	c += texture2D(tInner, vUv).rgb * uGain.y;
	c += texture2D(tMeshSrc, vUv).rgb * uGain.z;
	gl_FragColor = vec4(c, 1.0);
}`;

/** An 8-bit sRGB target: blending happens on linear values and clamps to
 * 0..1, like the game's own render targets. */
export function makeLdrTarget(w: number, h: number, depth: boolean, samples = 0): THREE.WebGLRenderTarget {
	const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.UnsignedByteType, depthBuffer: depth, samples });
	rt.texture.colorSpace = THREE.SRGBColorSpace;
	return rt;
}

export type BloomMode = "classic" | "chain";

function makeHdrTarget(): THREE.WebGLRenderTarget {
	const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
	rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
	return rt;
}

export class PhotonBloomPass extends Pass {
	mode: BloomMode = "chain";
	private down = Array.from({ length: CHAIN_LEVELS }, makeHdrTarget);
	private up = Array.from({ length: CHAIN_LEVELS }, makeHdrTarget);
	private downMat = new THREE.ShaderMaterial({ uniforms: { tMap: { value: null }, uTexel: { value: new THREE.Vector2() } }, vertexShader: VERT, fragmentShader: DOWN_FRAG, depthTest: false, depthWrite: false });
	private upMat = new THREE.ShaderMaterial({ uniforms: { tSmall: { value: null }, tThis: { value: null }, uTexel: { value: new THREE.Vector2() }, uWeight: { value: 1 } }, vertexShader: VERT, fragmentShader: UP_FRAG, depthTest: false, depthWrite: false });
	private chainCombine = new THREE.ShaderMaterial({
		uniforms: { tScene: { value: null }, tBloom: { value: null }, tCapture: { value: null }, tMeshSrc: { value: null }, uGain: { value: new THREE.Vector3() }, uSpill: { value: CHAIN_SPILL } },
		vertexShader: VERT,
		fragmentShader: CHAIN_COMBINE_FRAG,
		depthTest: false,
		depthWrite: false,
	});
	private levels = CHAIN_LEVELS;

	private scene: THREE.Scene;
	private camera: THREE.Camera;
	private capture = makeLdrTarget(1, 1, true);
	private meshSrc = makeLdrTarget(1, 1, false);
	private inner = makeLdrTarget(1, 1, false);
	private outer = makeLdrTarget(1, 1, false);
	private scratch = makeLdrTarget(1, 1, false);
	private depthOnly = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
	private copy = new THREE.ShaderMaterial({ uniforms: { tMap: { value: null } }, vertexShader: VERT, fragmentShader: COPY_FRAG, depthTest: false, depthWrite: false });
	private blur = new THREE.ShaderMaterial({ uniforms: { tMap: { value: null }, uStep: { value: new THREE.Vector2() } }, vertexShader: VERT, fragmentShader: BLUR_FRAG, depthTest: false, depthWrite: false });
	private combine = new THREE.ShaderMaterial({
		uniforms: { tScene: { value: null }, tOuter: { value: null }, tInner: { value: null }, tMeshSrc: { value: null }, uGain: { value: new THREE.Vector3(ADD_OUTER, ADD_INNER, ADD_MESH_SRC) } },
		vertexShader: VERT,
		fragmentShader: COMBINE_FRAG,
		depthTest: false,
		depthWrite: false,
	});
	private quad = new FullScreenQuad(this.copy);
	private black = new THREE.Color(0, 0, 0);
	private savedClear = new THREE.Color();
	private height = 1;

	constructor(scene: THREE.Scene, camera: THREE.Camera) {
		super();
		this.scene = scene;
		this.camera = camera;
	}

	setSize(width: number, height: number) {
		for (const rt of [this.capture, this.meshSrc, this.inner, this.outer, this.scratch]) rt.setSize(width, height);
		this.height = height;
		// Clamped so the smallest level is at least 8 pixels, as the game does.
		this.levels = 1;
		for (let i = 0; i < CHAIN_LEVELS; i++) {
			const w = Math.max(1, width >> (i + 1));
			const h = Math.max(1, height >> (i + 1));
			this.down[i].setSize(w, h);
			this.up[i].setSize(w, h);
			if (Math.min(w, h) >= 8) this.levels = i + 1;
		}
	}

	/** Blur the capture down and back up the chain; returns the result. */
	private runChain(renderer: THREE.WebGLRenderer): THREE.Texture {
		const n = this.levels;
		let src: THREE.WebGLRenderTarget = this.capture;
		for (let i = 0; i < n; i++) {
			this.downMat.uniforms.tMap.value = src.texture;
			this.downMat.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
			this.fullscreen(renderer, this.downMat, this.down[i]);
			src = this.down[i];
		}
		// Each wider level counts for CHAIN_SPREAD of the one before; the
		// total is normalised so the gain means the same at any depth.
		let total = 0;
		for (let i = 0; i < n; i++) total += CHAIN_SPREAD ** i;
		let small = this.down[n - 1];
		// The widest level only has itself.
		this.upMat.uniforms.tSmall.value = small.texture;
		for (let i = n - 2; i >= 0; i--) {
			const u = this.upMat.uniforms;
			u.tSmall.value = small.texture;
			u.tThis.value = this.down[i].texture;
			u.uTexel.value.set(CHAIN_RADIUS / small.width, CHAIN_RADIUS / small.height);
			u.uWeight.value = CHAIN_SPREAD ** (i - (n - 1));
			this.fullscreen(renderer, this.upMat, this.up[i]);
			small = this.up[i];
		}
		this.chainNorm = CHAIN_SPREAD ** (n - 1) / total;
		return small.texture;
	}
	private chainNorm = 1;

	dispose() {
		for (const rt of [this.capture, this.meshSrc, this.inner, this.outer, this.scratch]) rt.dispose();
		for (const rt of [...this.down, ...this.up]) rt.dispose();
		for (const m of [this.depthOnly, this.copy, this.blur, this.combine, this.downMat, this.upMat, this.chainCombine]) m.dispose();
		this.quad.dispose();
	}

	private fullscreen(renderer: THREE.WebGLRenderer, material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null) {
		this.quad.material = material;
		renderer.setRenderTarget(target);
		this.quad.render(renderer);
	}

	private blurInto(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget, size: number) {
		const px = (size * this.height) / REFERENCE_HEIGHT;
		const u = this.blur.uniforms;
		u.tMap.value = this.capture.texture;
		u.uStep.value.set(px / this.capture.width, 0);
		this.fullscreen(renderer, this.blur, this.scratch);
		u.tMap.value = this.scratch.texture;
		u.uStep.value.set(0, px / this.capture.height);
		this.fullscreen(renderer, this.blur, target);
	}

	render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget) {
		const { scene, camera } = this;
		const background = scene.background;
		const autoClear = renderer.autoClear;
		const mask = camera.layers.mask;
		renderer.getClearColor(this.savedClear);
		const clearAlpha = renderer.getClearAlpha();
		scene.background = null;
		renderer.autoClear = false;
		renderer.setClearColor(this.black, 1);

		// Scene depth, so lit surfaces are hidden by whatever is in front.
		renderer.setRenderTarget(this.capture);
		renderer.clear(true, true, true);
		scene.overrideMaterial = this.depthOnly;
		camera.layers.set(LAYER_OCCLUDER);
		renderer.render(scene, camera);
		scene.overrideMaterial = null;

		// Mesh lights as drawn; kept aside to be added back un-blurred.
		camera.layers.set(LAYER_MESH_SRC);
		renderer.render(scene, camera);
		this.copy.uniforms.tMap.value = this.capture.texture;
		this.fullscreen(renderer, this.copy, this.meshSrc);

		// Mesh bloom colours, then the 2D shapes, over the top.
		renderer.setRenderTarget(this.capture);
		camera.layers.set(LAYER_BLOOM);
		renderer.render(scene, camera);

		if (this.mode === "chain") {
			const bloom = this.runChain(renderer);
			const u = this.chainCombine.uniforms;
			u.tScene.value = readBuffer.texture;
			u.tBloom.value = bloom;
			u.tCapture.value = this.capture.texture;
			u.tMeshSrc.value = this.meshSrc.texture;
			u.uGain.value.set(CHAIN_INTENSITY * this.chainNorm, 1.5, ADD_MESH_SRC);
			this.fullscreen(renderer, this.chainCombine, this.renderToScreen ? null : writeBuffer);
		} else {
			this.blurInto(renderer, this.inner, INNER_BLUR);
			this.blurInto(renderer, this.outer, OUTER_BLUR);

			const u = this.combine.uniforms;
			u.tScene.value = readBuffer.texture;
			u.tOuter.value = this.outer.texture;
			u.tInner.value = this.inner.texture;
			u.tMeshSrc.value = this.meshSrc.texture;
			this.fullscreen(renderer, this.combine, this.renderToScreen ? null : writeBuffer);
		}

		camera.layers.mask = mask;
		scene.background = background;
		renderer.autoClear = autoClear;
		renderer.setClearColor(this.savedClear, clearAlpha);
	}
}
