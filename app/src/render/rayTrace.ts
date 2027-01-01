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
import { BVHShaderGLSL, MeshBVH, MeshBVHUniformStruct, SAH } from "three-mesh-bvh";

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
	 * and spreads the shadow rays (soft shadows).
	 * z: for a spot, the cosine of the cone's half angle (0 = not a spot).
	 * w: how far in front of the light shadows start, for a light that sits
	 * inside its own housing. */
	rtParams: { value: Array.from({ length: MAX_RT_LIGHTS }, () => new THREE.Vector4()) },
	/** Strength of bounced light (0 = off). */
	rtBounce: { value: 1 },
	/** Quality: shadow rays per soft light (1..SHADOW_SAMPLES) and how many
	 * of the strongest lights get that many. */
	rtShadowSamples: { value: 3 },
	rtSoftLights: { value: 6 },
	/** The ground: its plane (normal, offset), its disc (centre, radius) and
	 * its albedo, so bounce rays can land on it without it being in the BVH. */
	rtFloorShadows: { value: 1 },
	rtGround: { value: new THREE.Vector4(0, 0, 1, 1e6) },
	rtGroundCentre: { value: new THREE.Vector4() },
	rtGroundAlbedo: { value: new THREE.Vector3() },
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
uniform vec4 rtParams[${MAX_RT_LIGHTS}];
uniform float rtBounce;
uniform float rtFloorShadows;
uniform int rtShadowSamples;
uniform int rtSoftLights;
uniform vec4 rtGround;
uniform vec4 rtGroundCentre;
uniform vec3 rtGroundAlbedo;
varying vec3 vRtWorld;
// How much of light i leaves it in direction "out".
float rtEmit( int i, vec3 dirOut ) {
	float facing = dot( rtDir[ i ], dirOut );
	vec4 q = rtParams[ i ];
	if ( q.z > 0.0 ) return smoothstep( q.z, mix( q.z, 1.0, 0.45 ), facing );
	if ( q.x > 0.0 ) return pow( max( facing, 0.0 ), q.x );
	return 1.0;
}
// Is anything between origin and origin + dir * maxDist? A shadow ray only
// needs a yes or no, so unlike the library's closest-hit search this stops
// at the first triangle it finds, and never looks at parts of the model
// that are further away than the light.
bool rtOccluded( vec3 origin, vec3 dir, float maxDist ) {
	vec3 invDir = 1.0 / dir;
	int pointer = 0;
	uint stack[ BVH_STACK_DEPTH ];
	stack[ 0 ] = 0u;
	while ( pointer > - 1 && pointer < BVH_STACK_DEPTH ) {
		uint node = stack[ pointer ];
		pointer --;
		uint n2 = node * 2u;
		vec3 tA = invDir * ( texelFetch1D( rtBvh.bvhBounds, n2 ).xyz - origin );
		vec3 tB = invDir * ( texelFetch1D( rtBvh.bvhBounds, n2 + 1u ).xyz - origin );
		vec3 tLo = min( tA, tB );
		vec3 tHi = max( tA, tB );
		float t0 = max( max( tLo.x, max( tLo.y, tLo.z ) ), 0.0 );
		float t1 = min( tHi.x, min( tHi.y, tHi.z ) );
		if ( t1 < t0 || t0 > maxDist ) continue;
		uvec2 info = uTexelFetch1D( rtBvh.bvhContents, node ).xy;
		if ( bool( info.x & 0xffff0000u ) ) {
			uint count = info.x & 0x0000ffffu;
			for ( uint i = info.y, l = info.y + count; i < l; i ++ ) {
				uvec3 idx = uTexelFetch1D( rtBvh.index, i ).xyz;
				vec3 a = texelFetch1D( rtBvh.position, idx.x ).rgb;
				vec3 e1 = texelFetch1D( rtBvh.position, idx.y ).rgb - a;
				vec3 e2 = texelFetch1D( rtBvh.position, idx.z ).rgb - a;
				vec3 n = cross( e1, e2 );
				float det = - dot( dir, n );
				if ( abs( det ) < 1e-12 ) continue;
				float inv = 1.0 / det;
				vec3 ao = origin - a;
				vec3 dao = cross( ao, dir );
				float u = dot( e2, dao ) * inv;
				float v = - dot( e1, dao ) * inv;
				float t = dot( ao, n ) * inv;
				if ( u >= -1e-5 && v >= -1e-5 && u + v <= 1.00001 && t >= 0.0 && t < maxDist ) return true;
			}
		} else {
			// Nearer child first: it is the likelier to hold a blocker.
			uint left = node + 1u;
			uint right = node + info.y;
			bool leftFirst = dir[ info.x & 0x0000ffffu ] >= 0.0;
			pointer ++;
			stack[ pointer ] = leftFirst ? right : left;
			pointer ++;
			stack[ pointer ] = leftFirst ? left : right;
		}
	}
	return false;
}
#endif
`;

/** Most shadow rays a light can get, spread over the emitter's area (soft
 * shadows). The quality setting picks how many are used and for how many
 * lights (rtShadowSamples, rtSoftLights). */
const SHADOW_SAMPLES = 3;
/** Rays per pixel that gather light bounced off nearby surfaces. */
const BOUNCE_SAMPLES = 2;

const FRAG_LIGHTS = /* glsl */ `
#ifdef RT_LIGHTS
{
	vec3 rtN = normalize( inverseTransformDirection( geometryNormal, viewMatrix ) );
	// A per-pixel rotation for the sample patterns (interleaved gradient noise).
	float rtNoise = fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) );
	vec3 rtOrigin = vRtWorld + rtN * 0.06;
	for ( int i = 0; i < ${MAX_RT_LIGHTS}; i ++ ) {
		if ( i >= rtCount ) break;
		vec3 toLight = rtPos[ i ] - vRtWorld;
		float d2 = dot( toLight, toLight );
		float d = sqrt( d2 );
		vec3 L = toLight / max( d, 1e-4 );
		float nDotL = dot( rtN, L );
		if ( nDotL <= 0.0 ) continue;
		float emit = rtEmit( i, - L );
		float r = rtParams[ i ].y;
		vec3 radiance = rtColor[ i ] * emit / ( d2 + r * r );
		if ( max( radiance.r, max( radiance.g, radiance.b ) ) * nDotL < 0.003 ) continue;
		float visible = 1.0;
		#ifdef RT_NO_BOUNCE
		// The floor fills most of the picture, so it only pays for a shadow
		// ray where a light is really adding something to that spot.
		bool rtTrace = rtFloorShadows > 0.5 && max( radiance.r, max( radiance.g, radiance.b ) ) * nDotL > 0.04;
		#else
		const bool rtTrace = true;
		#endif
		#ifndef RT_UNSHADOWED
		if ( rtHasBvh == 1 && rtTrace ) {
			// Soft shadows: aim at points spread over the emitter's disc.
			vec3 t1 = normalize( cross( L, abs( L.z ) < 0.9 ? vec3( 0.0, 0.0, 1.0 ) : vec3( 1.0, 0.0, 0.0 ) ) );
			vec3 t2 = cross( L, t1 );
			float skip = 0.75 + r * 0.3 + rtParams[ i ].w;
			visible = 0.0;
			// The lights arrive strongest first; only those get the full spread.
			#ifdef RT_NO_BOUNCE
			int samples = 1;
			#else
			int samples = i < rtSoftLights ? rtShadowSamples : 1;
			#endif
			for ( int s = 0; s < ${SHADOW_SAMPLES}; s ++ ) {
				if ( s >= samples ) break;
				float a = ( float( s ) * 2.39996323 ) + rtNoise * 6.2831853;
				float rad = r * 0.7 * sqrt( ( float( s ) + 0.5 ) / float( samples ) );
				vec3 target = rtPos[ i ] + ( t1 * cos( a ) + t2 * sin( a ) ) * rad;
				vec3 dir = target - rtOrigin;
				float len = length( dir );
				dir /= len;
				if ( ! rtOccluded( rtOrigin, dir, len - skip ) ) visible += 1.0;
			}
			visible /= float( samples );
			if ( visible <= 0.0 ) continue;
		}
		#endif
		IncidentLight rtLight;
		rtLight.color = radiance * visible;
		rtLight.direction = normalize( ( viewMatrix * vec4( L, 0.0 ) ).xyz );
		rtLight.visible = true;
		RE_Direct( rtLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	}

	// One bounce: look around the hemisphere, and where a ray lands on the
	// model or the ground, take the light that surface is receiving.
	#if ! defined( RT_UNSHADOWED ) && ! defined( RT_NO_BOUNCE )
	if ( rtBounce > 0.0 ) {
		vec3 b1 = normalize( cross( rtN, abs( rtN.z ) < 0.9 ? vec3( 0.0, 0.0, 1.0 ) : vec3( 1.0, 0.0, 0.0 ) ) );
		vec3 b2 = cross( rtN, b1 );
		vec3 gathered = vec3( 0.0 );
		for ( int s = 0; s < ${BOUNCE_SAMPLES}; s ++ ) {
			// Cosine-weighted directions.
			float u = ( float( s ) + fract( rtNoise * 7.31 + 0.5 ) ) / float( ${BOUNCE_SAMPLES} );
			float a = ( float( s ) * 2.39996323 ) + rtNoise * 6.2831853;
			float sr = sqrt( u );
			vec3 dir = normalize( b1 * cos( a ) * sr + b2 * sin( a ) * sr + rtN * sqrt( 1.0 - u ) );
			float hitDist = 1e9;
			vec3 hitN = vec3( 0.0 );
			vec3 albedo = vec3( 0.0 );
			float towardGround = dot( dir, rtGround.xyz );
			if ( towardGround < -1e-3 ) {
				float t = - ( dot( rtOrigin, rtGround.xyz ) + rtGround.w ) / towardGround;
				if ( t > 0.0 ) {
					vec3 gp = rtOrigin + dir * t - rtGroundCentre.xyz;
					if ( dot( gp, gp ) < rtGroundCentre.w * rtGroundCentre.w ) { hitDist = t; hitN = rtGround.xyz; albedo = rtGroundAlbedo; }
				}
			}
			if ( rtHasBvh == 1 ) {
				uvec4 rtFace = uvec4( 0u );
				vec3 rtFaceNormal = vec3( 0.0 );
				vec3 rtBary = vec3( 0.0 );
				float rtSide = 1.0;
				float rtDist = 0.0;
				if ( bvhIntersectFirstHit( rtBvh, rtOrigin, dir, rtFace, rtFaceNormal, rtBary, rtSide, rtDist ) && rtDist < hitDist ) {
					hitDist = rtDist;
					hitN = rtFaceNormal * rtSide;
					albedo = vec3( 0.45 );
				}
			}
			if ( hitDist > 1e8 ) continue;
			vec3 hp = rtOrigin + dir * hitDist;
			vec3 e = vec3( 0.0 );
			for ( int i = 0; i < ${MAX_RT_LIGHTS}; i ++ ) {
				if ( i >= rtCount ) break;
				vec3 toLight = rtPos[ i ] - hp;
				float d2 = dot( toLight, toLight );
				vec3 L = toLight * inversesqrt( max( d2, 1e-6 ) );
				float r = rtParams[ i ].y;
				e += rtColor[ i ] * ( rtEmit( i, - L ) * max( dot( hitN, L ), 0.0 ) / ( d2 + r * r ) );
			}
			// Capped, so a ray that lands right beside a light cannot sparkle.
			gathered += albedo * min( e, vec3( 3.0 ) );
		}
		vec3 rtIrradiance = gathered * ( rtBounce / float( ${BOUNCE_SAMPLES} ) );
		RE_IndirectDiffuse( rtIrradiance, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	}
	#endif
}
#endif
`;

const patched = new WeakSet<THREE.Material>();

/** Add the ray-traced light loop to a lit material (once), and switch it on
 * or off. Unlit materials are left alone.
 *
 * See-through materials (lenses, domes) are lit by the same lights but fire
 * no rays: nothing hides the surfaces behind them from the depth buffer, so
 * every layer of glass would otherwise pay for the full set of shadow and
 * bounce rays again over everything it covers. */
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
	// A material can ask to keep its shadow rays (the ground: one layer, and
	// the shadows on it are the point). It still skips the bounce, which is
	// most of the cost and adds little to a floor.
	const keepsShadows = !!material.userData.rtShadows;
	const unshadowed = on && material.transparent && !keepsShadows;
	if (on && keepsShadows) (material.defines ??= {}).RT_NO_BOUNCE = "";
	const hasUnshadowed = !!material.defines && "RT_UNSHADOWED" in material.defines;
	if (has === on && hasUnshadowed === unshadowed) return;
	material.defines ??= {};
	if (on) material.defines.RT_LIGHTS = "";
	else delete material.defines.RT_LIGHTS;
	if (unshadowed) material.defines.RT_UNSHADOWED = "";
	else delete material.defines.RT_UNSHADOWED;
	material.needsUpdate = true;
}

let currentBvh: MeshBVH | null = null;

/** Counters for profiling. */
export const rtStats = { bvhBuilds: 0, bvhTriangles: 0, bvhBuildMs: 0 };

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
	const t0 = performance.now();
	// Built once per model, searched millions of times a frame: spend the
	// build time on a tree that is quick to search.
	currentBvh = new MeshBVH(geometry, { strategy: SAH, targetLeafSize: 4 });
	rtStats.bvhBuilds++;
	rtStats.bvhTriangles = total / 3;
	rtStats.bvhBuildMs += performance.now() - t0;
	rtUniforms.rtBvh.value.updateFrom(currentBvh);
	rtUniforms.rtHasBvh.value = 1;
}

export type RayTraceQuality = "low" | "medium" | "high";

/** How much work each lit pixel does. The picture is always drawn at full
 * resolution; this is the only thing that trades quality for speed.
 * Returns how many lights the viewer should hand the shader. */
export function setRayTraceQuality(q: RayTraceQuality): number {
	// low: one hard shadow ray per light, no bounce, half the lights.
	// medium: soft shadows on the three strongest lights, no bounce.
	// high: soft shadows on six, plus one bounce of light.
	rtUniforms.rtShadowSamples.value = q === "low" ? 1 : SHADOW_SAMPLES;
	rtUniforms.rtSoftLights.value = q === "low" ? 0 : q === "medium" ? 3 : 6;
	rtUniforms.rtBounce.value = q === "high" ? 1 : 0;
	// The floor's shadows cost about as much as everything else together.
	rtUniforms.rtFloorShadows.value = q === "high" ? 1 : 0;
	return q === "low" ? MAX_RT_LIGHTS / 2 : MAX_RT_LIGHTS;
}
