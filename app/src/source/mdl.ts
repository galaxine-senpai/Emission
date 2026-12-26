// Reader for Valve Source engine studio models (.mdl + .vvd + .dx90.vtx), the
// format Photon 2's component models ship in. Pure data in, typed arrays out;
// no DOM or three.js here. Covers what static and rigid-boned props need:
// geometry per mesh, the material table, the bone hierarchy and skin families.
// Flexes, animations, eyeballs, physics and LODs below 0 are ignored.
//
// Layouts follow the public Source SDK headers (studio.h, optimize.h).

export interface SourceBone {
	name: string;
	parent: number;
	/** Position relative to the parent bone, Source units. */
	pos: [number, number, number];
	/** Rotation relative to the parent bone, quaternion x, y, z, w. */
	quat: [number, number, number, number];
	/** Model space -> this bone's space at bind time: a 3x4 matrix, row-major
	 * (three rows of x y z translation). Not always the inverse of the bone's
	 * bind transform -- studiomdl bakes a 90 degree turn into it for static
	 * props -- so it has to be read rather than derived. */
	poseToBone: number[];
	/** This bone's pose in the first frame of the model's first animation
	 * (its idle), where that differs from pos / quat. Non-static models
	 * carry their orientation here: studiomdl leaves their vertices a
	 * quarter turn from the entity and turns the root bone back. */
	animPos?: [number, number, number];
	animQuat?: [number, number, number, number];
}

export interface SourceMesh {
	/** Index into SourceModel.materials (before skin-family remapping). */
	material: number;
	bodyPart: number;
	/** Which of the body part's alternative sub-models this mesh belongs to. */
	subModel: number;
	positions: Float32Array;
	normals: Float32Array;
	uvs: Float32Array;
	/** Dominant bone per vertex. */
	bones: Uint8Array;
	indices: Uint32Array;
}

export interface SourceModel {
	name: string;
	version: number;
	bones: SourceBone[];
	/** Texture names as stored in the model, lower-cased, forward slashes. */
	materials: string[];
	/** Search directories for those names (relative to `materials/`). */
	materialDirs: string[];
	/** skins[family][slot] -> material index. */
	skins: number[][];
	bodyParts: { name: string; subModels: number }[];
	meshes: SourceMesh[];
}

function cstr(dv: DataView, off: number, max = 1024): string {
	let s = "";
	for (let i = 0; i < max && off + i < dv.byteLength; i++) {
		const c = dv.getUint8(off + i);
		if (c === 0) break;
		s += String.fromCharCode(c);
	}
	return s;
}

const normPath = (s: string) => s.replace(/\\/g, "/").toLowerCase();

const MDL_ID = 0x54534449; // "IDST"
const VVD_ID = 0x56534449; // "IDSV"

/** Vertices for the highest-detail LOD, in the order the .mdl indexes them. */
function readVvd(buf: ArrayBuffer) {
	const dv = new DataView(buf);
	if (dv.getInt32(0, true) !== VVD_ID) throw new Error("not a VVD file");
	const numLod0 = dv.getInt32(16, true);
	const numFixups = dv.getInt32(48, true);
	const fixupStart = dv.getInt32(52, true);
	const vertexStart = dv.getInt32(56, true);
	const SIZE = 48;

	// With fixups the file stores vertices grouped by the lowest LOD that
	// uses them; the LOD-0 array is the concatenation of every fixup range.
	const ranges: Array<[number, number]> = [];
	if (numFixups > 0) {
		for (let i = 0; i < numFixups; i++) {
			const o = fixupStart + i * 12;
			ranges.push([dv.getInt32(o + 4, true), dv.getInt32(o + 8, true)]);
		}
	} else {
		ranges.push([0, numLod0]);
	}
	const count = ranges.reduce((n, r) => n + r[1], 0);
	const positions = new Float32Array(count * 3);
	const normals = new Float32Array(count * 3);
	const uvs = new Float32Array(count * 2);
	const bones = new Uint8Array(count);
	let v = 0;
	for (const [src, n] of ranges) {
		for (let i = 0; i < n; i++, v++) {
			const o = vertexStart + (src + i) * SIZE;
			if (o + SIZE > dv.byteLength) throw new Error("VVD truncated");
			// Bone weights: float[3], uint8 bone[3], uint8 numbones.
			let best = 0;
			const nb = Math.min(3, dv.getUint8(o + 15));
			for (let b = 1; b < nb; b++) if (dv.getFloat32(o + b * 4, true) > dv.getFloat32(o + best * 4, true)) best = b;
			bones[v] = dv.getUint8(o + 12 + best);
			for (let k = 0; k < 3; k++) {
				positions[v * 3 + k] = dv.getFloat32(o + 16 + k * 4, true);
				normals[v * 3 + k] = dv.getFloat32(o + 28 + k * 4, true);
			}
			uvs[v * 2] = dv.getFloat32(o + 40, true);
			uvs[v * 2 + 1] = dv.getFloat32(o + 44, true);
		}
	}
	return { count, positions, normals, uvs, bones };
}

/** Triangle lists per [bodyPart][subModel][mesh], as indices into that
 * mesh's own vertex range, from LOD 0 of the .vtx. */
function readVtx(buf: ArrayBuffer): number[][][][] {
	const dv = new DataView(buf);
	const version = dv.getInt32(0, true);
	if (version !== 7) throw new Error(`unsupported VTX version ${version}`);
	const numBodyParts = dv.getInt32(28, true);
	const bodyPartOff = dv.getInt32(32, true);
	const out: number[][][][] = [];
	for (let bp = 0; bp < numBodyParts; bp++) {
		const bpo = bodyPartOff + bp * 8;
		const numModels = dv.getInt32(bpo, true);
		const modelOff = bpo + dv.getInt32(bpo + 4, true);
		const models: number[][][] = [];
		for (let m = 0; m < numModels; m++) {
			const mo = modelOff + m * 8;
			const numLods = dv.getInt32(mo, true);
			const lodOff = mo + dv.getInt32(mo + 4, true);
			const meshes: number[][] = [];
			if (numLods > 0) {
				const numMeshes = dv.getInt32(lodOff, true);
				const meshOff = lodOff + dv.getInt32(lodOff + 4, true);
				for (let me = 0; me < numMeshes; me++) {
					const meo = meshOff + me * 9;
					const numGroups = dv.getInt32(meo, true);
					const groupOff = meo + dv.getInt32(meo + 4, true);
					const tris: number[] = [];
					for (let g = 0; g < numGroups; g++) {
						const go = groupOff + g * 25;
						const numVerts = dv.getInt32(go, true);
						const vertOff = go + dv.getInt32(go + 4, true);
						const numIndices = dv.getInt32(go + 8, true);
						const indexOff = go + dv.getInt32(go + 12, true);
						const numStrips = dv.getInt32(go + 16, true);
						const stripOff = go + dv.getInt32(go + 20, true);
						// Strip-group vertex -> original mesh vertex id (uint16 at +4 of a 9-byte record).
						const orig = (i: number) => {
							const gi = dv.getUint16(indexOff + i * 2, true);
							if (gi >= numVerts) throw new Error("VTX index out of range");
							return dv.getUint16(vertOff + gi * 9 + 4, true);
						};
						for (let s = 0; s < numStrips; s++) {
							const so = stripOff + s * 27;
							const n = dv.getInt32(so, true);
							const first = dv.getInt32(so + 4, true);
							const flags = dv.getUint8(so + 18);
							if (first + n > numIndices) throw new Error("VTX strip out of range");
							if (flags & 2) {
								// Triangle strip: alternate winding every other triangle.
								for (let i = 0; i + 2 < n; i++) {
									const a = orig(first + i), b = orig(first + i + 1), c = orig(first + i + 2);
									if (i & 1) tris.push(b, a, c);
									else tris.push(a, b, c);
								}
							} else {
								for (let i = 0; i + 2 < n; i += 3) tris.push(orig(first + i), orig(first + i + 1), orig(first + i + 2));
							}
						}
					}
					meshes.push(tris);
				}
			}
			models.push(meshes);
		}
		out.push(models);
	}
	return out;
}

function float16(h: number): number {
	const sign = h & 0x8000 ? -1 : 1;
	const exp = (h >> 10) & 31;
	const frac = h & 1023;
	if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
	if (exp === 31) return frac ? NaN : sign * Infinity;
	return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

/** Frame 0 of the first animation, for bones stored uncompressed (which is
 * how studiomdl writes a single-frame idle). Bones it does not mention, and
 * ones stored as animated value streams, keep their bind pose. */
function readIdlePose(dv: DataView, bones: SourceBone[]): void {
	const numAnims = dv.getInt32(180, true);
	const desc = dv.getInt32(184, true);
	if (numAnims < 1 || desc <= 0 || desc + 100 > dv.byteLength) return;
	const animBlock = dv.getInt32(desc + 52, true);
	const animIndex = dv.getInt32(desc + 56, true);
	if (animBlock !== 0 || animIndex === 0) return; // none, or in an external block
	const RAWPOS = 0x01, RAWROT = 0x02, ANIMPOS = 0x04, ANIMROT = 0x08, DELTA = 0x10, RAWROT2 = 0x20;
	let o = desc + animIndex;
	for (let guard = 0; guard < 256; guard++) {
		if (o + 4 > dv.byteLength) return;
		const bone = dv.getUint8(o);
		const flags = dv.getUint8(o + 1);
		const next = dv.getInt16(o + 2, true);
		if (bone === 255) return;
		const b = bones[bone];
		let p = o + 4;
		if (b && !(flags & DELTA)) {
			if (flags & ANIMROT) p += 6;
			if (flags & RAWROT && p + 6 <= dv.byteLength) {
				// Quaternion48: x 16, y 16, z 15 bits, then w's sign.
				const x = (dv.getUint16(p, true) - 32768) / 32768;
				const y = (dv.getUint16(p + 2, true) - 32768) / 32768;
				const zw = dv.getUint16(p + 4, true);
				const z = ((zw & 0x7fff) - 16384) / 16384;
				const w = Math.sqrt(Math.max(0, 1 - x * x - y * y - z * z)) * (zw & 0x8000 ? -1 : 1);
				b.animQuat = [x, y, z, w];
				p += 6;
			}
			if (flags & RAWROT2 && p + 8 <= dv.byteLength) {
				// Quaternion64: x, y, z 21 bits each, then w's sign.
				const v = dv.getBigUint64(p, true);
				const part = (shift: bigint) => (Number((v >> shift) & 0x1fffffn) - 1048576) / 1048576.5;
				const x = part(0n), y = part(21n), z = part(42n);
				const w = Math.sqrt(Math.max(0, 1 - x * x - y * y - z * z)) * (v >> 63n ? -1 : 1);
				b.animQuat = [x, y, z, w];
				p += 8;
			}
			if (flags & ANIMPOS) p += 6;
			if (flags & RAWPOS && p + 6 <= dv.byteLength) {
				b.animPos = [float16(dv.getUint16(p, true)), float16(dv.getUint16(p + 2, true)), float16(dv.getUint16(p + 4, true))];
			}
		}
		if (next === 0) return;
		o += next;
	}
}

export function parseSourceModel(mdlBuf: ArrayBuffer, vvdBuf: ArrayBuffer, vtxBuf: ArrayBuffer): SourceModel {
	const dv = new DataView(mdlBuf);
	if (dv.byteLength < 408 || dv.getInt32(0, true) !== MDL_ID) throw new Error("not an MDL file");
	const version = dv.getInt32(4, true);
	if (version < 44 || version > 49) throw new Error(`unsupported MDL version ${version}`);
	const i32 = (o: number) => dv.getInt32(o, true);
	const f32 = (o: number) => dv.getFloat32(o, true);

	const bones: SourceBone[] = [];
	const numBones = i32(156);
	const boneIndex = i32(160);
	const BONE_SIZE = 216;
	for (let i = 0; i < numBones; i++) {
		const o = boneIndex + i * BONE_SIZE;
		bones.push({
			name: cstr(dv, o + i32(o)),
			parent: i32(o + 4),
			pos: [f32(o + 32), f32(o + 36), f32(o + 40)],
			quat: [f32(o + 44), f32(o + 48), f32(o + 52), f32(o + 56)],
			poseToBone: Array.from({ length: 12 }, (_, k) => f32(o + 96 + k * 4)),
		});
	}

	readIdlePose(dv, bones);

	const materials: string[] = [];
	const numTextures = i32(204);
	const textureIndex = i32(208);
	for (let i = 0; i < numTextures; i++) {
		const o = textureIndex + i * 64;
		materials.push(normPath(cstr(dv, o + i32(o))));
	}
	const materialDirs: string[] = [];
	const numCd = i32(212);
	const cdIndex = i32(216);
	for (let i = 0; i < numCd; i++) {
		let d = normPath(cstr(dv, i32(cdIndex + i * 4)));
		d = d.replace(/^\/+/, "");
		if (d && !d.endsWith("/")) d += "/";
		materialDirs.push(d);
	}
	if (materialDirs.length === 0) materialDirs.push("");

	const numSkinRef = i32(220);
	const numSkinFamilies = i32(224);
	const skinIndex = i32(228);
	const skins: number[][] = [];
	for (let f = 0; f < numSkinFamilies; f++) {
		const row: number[] = [];
		for (let s = 0; s < numSkinRef; s++) row.push(dv.getInt16(skinIndex + (f * numSkinRef + s) * 2, true));
		skins.push(row);
	}

	const vvd = readVvd(vvdBuf);
	const vtx = readVtx(vtxBuf);

	const meshes: SourceMesh[] = [];
	const bodyParts: SourceModel["bodyParts"] = [];
	const numBodyParts = i32(232);
	const bodyPartIndex = i32(236);
	for (let bp = 0; bp < numBodyParts; bp++) {
		const bpo = bodyPartIndex + bp * 16;
		const numModels = i32(bpo + 4);
		const modelIndex = bpo + i32(bpo + 12);
		bodyParts.push({ name: cstr(dv, bpo + i32(bpo)), subModels: numModels });
		for (let m = 0; m < numModels; m++) {
			const mo = modelIndex + m * 148;
			const numMeshes = i32(mo + 72);
			const meshIndex = mo + i32(mo + 76);
			const modelVertexStart = i32(mo + 84) / 48;
			for (let me = 0; me < numMeshes; me++) {
				const meo = meshIndex + me * 116;
				const material = i32(meo);
				const numVerts = i32(meo + 8);
				const vertexOffset = i32(meo + 12);
				const tris = vtx[bp]?.[m]?.[me];
				if (!tris || tris.length === 0 || numVerts === 0) continue;
				const base = modelVertexStart + vertexOffset;
				if (base + numVerts > vvd.count) throw new Error("mesh vertex range exceeds VVD");
				const indices = new Uint32Array(tris.length);
				// Source winds front faces clockwise; swap two corners of each
				// triangle so they come out counter-clockwise (WebGL's default).
				for (let i = 0; i < tris.length; i += 3) {
					if (tris[i] >= numVerts || tris[i + 1] >= numVerts || tris[i + 2] >= numVerts) throw new Error("mesh index out of range");
					indices[i] = tris[i];
					indices[i + 1] = tris[i + 2];
					indices[i + 2] = tris[i + 1];
				}
				meshes.push({
					material,
					bodyPart: bp,
					subModel: m,
					positions: vvd.positions.slice(base * 3, (base + numVerts) * 3),
					normals: vvd.normals.slice(base * 3, (base + numVerts) * 3),
					uvs: vvd.uvs.slice(base * 2, (base + numVerts) * 2),
					bones: vvd.bones.slice(base, base + numVerts),
					indices,
				});
			}
		}
	}

	return { name: normPath(cstr(dv, 12, 64)), version, bones, materials, materialDirs, skins, bodyParts, meshes };
}
