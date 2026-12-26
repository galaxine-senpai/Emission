// Experimental: lets the lit elements actually illuminate the model (and a
// ground plane), with ray-traced shadows.
//
// Each lit element becomes a small light. Every lit surface pixel loops over
// those lights, and for each one that could reach it fires a shadow ray
// through a BVH of the model's opaque geometry (three-mesh-bvh, traversed in
// the fragment shader). Light that arrives goes through three.js's own
// physically based shading for that material, so albedo, roughness and
// metalness all apply.
//
// The code is patched into MeshStandardMaterial behind the RT_LIGHTS define,
// so with the mode off the shaders are the stock ones.
import * as THREE from "three";
import { BVHShaderGLSL, MeshBVH, MeshBVHUniformStruct } from "three-mesh-bvh";

export const MAX_RT_LIGHTS = 32;

const vec3s = () => Array.from({ length: MAX_RT_LIGHTS }, () => new THREE.Vector3());

/** Shared by every patched material; filled in by the viewer each frame. */
export const rtUniforms = {
	rtBvh: { value: new MeshBVHUniformStruct() },
	rtHasBvh: { value: 0 },
	rtCount: { value: 0 },
	/** World position, world forward axis, linear RGB strength. */
	rtPos: { value: vec3s() },
	rtDir: { value: vec3s() },
	rtColor: { value: vec3s() },
	/** x: beam tightness. 0 = all round (a lit mesh), 1 = a broad forward
	 * spread (a 2D light), higher = a tighter beam (a projected light).
	 * y: emitter radius, which softens the inverse-square falloff up close
	 * and stops the shadow ray short of the fixture the light sits in. */
	rtParams: { value: Array.from({ length: MAX_RT_LIGHTS }, () => new THREE.Vector2()) },
};

const FRAG_PARS = /* glsl */ `
#ifdef RT_LIGHTS
precision highp isampler2D;
precision highp usampler2D;
${BVHShaderGLSL.common_functions}
${BVHShaderGLSL.bvh_struct_definitions}
${BVHShaderGLSL.bvh_ray_functions}
uniform BVH rtBvh;
uniform int rtHasBvh;
uniform int rtCount;
uniform vec3 rtPos[${MAX_RT_LIGHTS}];
uniform vec3 rtDir[${MAX_RT_LIGHTS}];
uniform vec3 rtColor[${MAX_RT_LIGHTS}];
uniform vec2 rtParams[${MAX_RT_LIGHTS}];
varying vec3 vRtWorld;
#endif
`;

const FRAG_LIGHTS = /* glsl */ `
#ifdef RT_LIGHTS
{
	vec3 rtN = normalize( inverseTransformDirection( geometryNormal, viewMatrix ) );
	for ( int i = 0; i < ${MAX_RT_LIGHTS}; i ++ ) {
		if ( i >= rtCount ) break;
		vec3 toLight = rtPos[ i ] - vRtWorld;
		float d2 = dot( toLight, toLight );
		float d = sqrt( d2 );
		vec3 L = toLight / max( d, 1e-4 );
		float nDotL = dot( rtN, L );
		if ( nDotL <= 0.0 ) continue;
		float facing = max( dot( rtDir[ i ], - L ), 0.0 );
		float emit = rtParams[ i ].x > 0.0 ? pow( facing, rtParams[ i ].x ) : 1.0;
		float r = rtParams[ i ].y;
		vec3 radiance = rtColor[ i ] * emit / ( d2 + r * r );
		if ( max( radiance.r, max( radiance.g, radiance.b ) ) * nDotL < 0.003 ) continue;
		if ( rtHasBvh == 1 ) {
			uvec4 rtFace = uvec4( 0u );
			vec3 rtFaceNormal = vec3( 0.0 );
			vec3 rtBary = vec3( 0.0 );
			float rtSide = 1.0;
			float rtDist = 0.0;
			vec3 origin = vRtWorld + rtN * 0.06 + L * 0.02;
			if ( bvhIntersectFirstHit( rtBvh, origin, L, rtFace, rtFaceNormal, rtBary, rtSide, rtDist ) && rtDist < d - r - 0.75 ) continue;
		}
		IncidentLight rtLight;
		rtLight.color = radiance;
		rtLight.direction = normalize( ( viewMatrix * vec4( L, 0.0 ) ).xyz );
		rtLight.visible = true;
		RE_Direct( rtLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	}
}
#endif
`;

const patched = new WeakSet<THREE.Material>();

/** Add the ray-traced light loop to a lit material (once), and switch it on
 * or off. Unlit materials are left alone. */
export function setRayTraced(material: THREE.Material, on: boolean): void {
	if (!(material as THREE.MeshStandardMaterial).isMeshStandardMaterial) return;
	if (!patched.has(material)) {
		patched.add(material);
		const previous = material.onBeforeCompile;
		material.onBeforeCompile = (shader, renderer) => {
			previous?.call(material, shader, renderer);
			Object.assign(shader.uniforms, rtUniforms);
			shader.vertexShader = shader.vertexShader
				.replace("#include <common>", "#include <common>\n#ifdef RT_LIGHTS\nvarying vec3 vRtWorld;\n#endif")
				.replace("#include <project_vertex>", "#include <project_vertex>\n#ifdef RT_LIGHTS\nvRtWorld = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;\n#endif");
			shader.fragmentShader = shader.fragmentShader
				.replace("#include <common>", "#include <common>\n" + FRAG_PARS)
				.replace("#include <lights_fragment_end>", "#include <lights_fragment_end>\n" + FRAG_LIGHTS);
		};
		const key = material.customProgramCacheKey;
		material.customProgramCacheKey = () => key.call(material) + "|rt";
	}
	const has = !!material.defines && "RT_LIGHTS" in material.defines;
	if (has === on) return;
	material.defines ??= {};
	if (on) material.defines.RT_LIGHTS = "";
	else delete material.defines.RT_LIGHTS;
	material.needsUpdate = true;
}

let currentBvh: MeshBVH | null = null;

/** Rebuild the shadow geometry from these meshes as they are posed now, in
 * world space. Pass none to clear it. */
export function setRayTraceGeometry(meshes: THREE.Mesh[]): void {
	currentBvh?.geometry.dispose();
	currentBvh = null;
	rtUniforms.rtHasBvh.value = 0;
	let total = 0;
	for (const m of meshes) total += m.geometry.index ? m.geometry.index.count : m.geometry.getAttribute("position").count;
	if (total === 0) return;

	const positions = new Float32Array(total * 3);
	const v = new THREE.Vector3();
	let o = 0;
	for (const m of meshes) {
		const pos = m.geometry.getAttribute("position");
		const index = m.geometry.index;
		const n = index ? index.count : pos.count;
		for (let i = 0; i < n; i++) {
			v.fromBufferAttribute(pos, index ? index.getX(i) : i).applyMatrix4(m.matrixWorld);
			positions[o++] = v.x;
			positions[o++] = v.y;
			positions[o++] = v.z;
		}
	}
	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
	currentBvh = new MeshBVH(geometry);
	rtUniforms.rtBvh.value.updateFrom(currentBvh);
	rtUniforms.rtHasBvh.value = 1;
}
