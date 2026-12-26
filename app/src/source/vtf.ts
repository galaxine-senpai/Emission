// Decoder for Valve Texture Format (.vtf) images to straight RGBA8. Handles
// the formats Photon 2's materials actually use (DXT1/3/5 and the 8-bit
// uncompressed layouts). Reads one mip of the first frame / first face.

export interface DecodedTexture {
	width: number;
	height: number;
	data: Uint8Array; // RGBA, row 0 at the top
	hasAlpha: boolean;
}

const F = {
	RGBA8888: 0, ABGR8888: 1, RGB888: 2, BGR888: 3, RGB565: 4, I8: 5, IA88: 6, A8: 8,
	RGB888_BLUESCREEN: 9, BGR888_BLUESCREEN: 10, ARGB8888: 11, BGRA8888: 12,
	DXT1: 13, DXT3: 14, DXT5: 15, BGRX8888: 16, BGR565: 17, BGRX5551: 18, BGRA4444: 19,
	DXT1_ONEBITALPHA: 20, BGRA5551: 21, UV88: 22, UVWQ8888: 23, UVLX8888: 26,
} as const;

const BYTES_PER_PIXEL: Record<number, number> = {
	0: 4, 1: 4, 2: 3, 3: 3, 4: 2, 5: 1, 6: 2, 8: 1, 9: 3, 10: 3, 11: 4, 12: 4, 16: 4, 17: 2, 18: 2, 19: 2, 21: 2, 22: 2, 23: 4, 26: 4,
};

function mipBytes(format: number, w: number, h: number): number {
	if (format === F.DXT1 || format === F.DXT1_ONEBITALPHA) return Math.max(1, (w + 3) >> 2) * Math.max(1, (h + 3) >> 2) * 8;
	if (format === F.DXT3 || format === F.DXT5) return Math.max(1, (w + 3) >> 2) * Math.max(1, (h + 3) >> 2) * 16;
	const bpp = BYTES_PER_PIXEL[format];
	if (!bpp) throw new Error(`unsupported VTF image format ${format}`);
	return w * h * bpp;
}

function rgb565(c: number, out: Uint8Array, o: number) {
	out[o] = (((c >> 11) & 31) * 527 + 23) >> 6;
	out[o + 1] = (((c >> 5) & 63) * 259 + 33) >> 6;
	out[o + 2] = ((c & 31) * 527 + 23) >> 6;
}

function decodeDxt(src: Uint8Array, w: number, h: number, kind: 1 | 3 | 5, out: Uint8Array) {
	const pal = new Uint8Array(16);
	const alpha = new Uint8Array(8);
	let p = 0;
	for (let by = 0; by < h; by += 4) {
		for (let bx = 0; bx < w; bx += 4) {
			let aBits0 = 0, aBits1 = 0;
			const aOff = p;
			if (kind !== 1) p += 8;
			const c0 = src[p] | (src[p + 1] << 8);
			const c1 = src[p + 2] | (src[p + 3] << 8);
			rgb565(c0, pal, 0);
			rgb565(c1, pal, 4);
			pal[3] = pal[7] = pal[11] = pal[15] = 255;
			if (kind !== 1 || c0 > c1) {
				for (let k = 0; k < 3; k++) {
					pal[8 + k] = (2 * pal[k] + pal[4 + k] + 1) / 3;
					pal[12 + k] = (pal[k] + 2 * pal[4 + k] + 1) / 3;
				}
			} else {
				for (let k = 0; k < 3; k++) {
					pal[8 + k] = (pal[k] + pal[4 + k]) >> 1;
					pal[12 + k] = 0;
				}
				pal[15] = 0;
			}
			if (kind === 5) {
				const a0 = (alpha[0] = src[aOff]);
				const a1 = (alpha[1] = src[aOff + 1]);
				if (a0 > a1) for (let i = 1; i < 7; i++) alpha[i + 1] = ((7 - i) * a0 + i * a1) / 7;
				else {
					for (let i = 1; i < 5; i++) alpha[i + 1] = ((5 - i) * a0 + i * a1) / 5;
					alpha[6] = 0;
					alpha[7] = 255;
				}
				aBits0 = src[aOff + 2] | (src[aOff + 3] << 8) | (src[aOff + 4] << 16);
				aBits1 = src[aOff + 5] | (src[aOff + 6] << 8) | (src[aOff + 7] << 16);
			}
			const bits = src[p + 4] | (src[p + 5] << 8) | (src[p + 6] << 16) | (src[p + 7] << 24);
			p += 8;
			for (let i = 0; i < 16; i++) {
				const x = bx + (i & 3), y = by + (i >> 2);
				if (x >= w || y >= h) continue;
				const o = (y * w + x) * 4;
				const ci = ((bits >>> (i * 2)) & 3) * 4;
				out[o] = pal[ci];
				out[o + 1] = pal[ci + 1];
				out[o + 2] = pal[ci + 2];
				if (kind === 1) out[o + 3] = pal[ci + 3];
				else if (kind === 3) {
					const nib = (src[aOff + (i >> 1)] >> ((i & 1) * 4)) & 15;
					out[o + 3] = nib * 17;
				} else {
					const ai = i < 8 ? (aBits0 >> (i * 3)) & 7 : (aBits1 >> ((i - 8) * 3)) & 7;
					out[o + 3] = alpha[ai];
				}
			}
		}
	}
}

/** Where the largest mip whose longer side is <= maxSize (or the smallest
 * available if none is) sits in the file. `start..end` covers every frame and
 * face of that mip; the first image is the first `size` bytes. */
export function vtfMipRange(buf: ArrayBuffer, maxSize = 1024) {
	const dv = new DataView(buf);
	if (dv.byteLength < 64 || dv.getUint32(0, true) !== 0x00465456) throw new Error("not a VTF file");
	const headerSize = dv.getUint32(12, true);
	const width = dv.getUint16(16, true);
	const height = dv.getUint16(18, true);
	const flags = dv.getUint32(20, true);
	const frames = Math.max(1, dv.getUint16(24, true));
	const format = dv.getInt32(52, true);
	const mipCount = Math.max(1, dv.getUint8(56));
	const faces = flags & 0x4000 ? 6 : 1;

	let mip = 0;
	while (mip < mipCount - 1 && Math.max(width >> mip, height >> mip) > maxSize) mip++;
	const w = Math.max(1, width >> mip);
	const h = Math.max(1, height >> mip);

	// Mips are stored smallest first and the image data runs to the end of
	// the file, so the wanted mip is found by walking back from the end.
	let end = dv.byteLength;
	for (let m = 0; m < mip; m++) end -= mipBytes(format, Math.max(1, width >> m), Math.max(1, height >> m)) * frames * faces;
	const size = mipBytes(format, w, h);
	const start = end - size * frames * faces;
	if (start < 0) throw new Error("VTF truncated");
	return { headerSize, format, mip, w, h, size, start, end };
}

export function decodeVtf(buf: ArrayBuffer, maxSize = 1024): DecodedTexture {
	const { format, w, h, size, start } = vtfMipRange(buf, maxSize);
	const src = new Uint8Array(buf, start, size);
	const out = new Uint8Array(w * h * 4);
	let hasAlpha = false;

	switch (format) {
		case F.DXT1:
		case F.DXT1_ONEBITALPHA:
			decodeDxt(src, w, h, 1, out);
			hasAlpha = format === F.DXT1_ONEBITALPHA;
			break;
		case F.DXT3:
			decodeDxt(src, w, h, 3, out);
			hasAlpha = true;
			break;
		case F.DXT5:
			decodeDxt(src, w, h, 5, out);
			hasAlpha = true;
			break;
		default: {
			const bpp = BYTES_PER_PIXEL[format];
			for (let i = 0, o = 0, n = w * h; i < n; i++, o += 4) {
				const s = i * bpp;
				let r = 0, g = 0, b = 0, a = 255;
				switch (format) {
					case F.RGBA8888: r = src[s]; g = src[s + 1]; b = src[s + 2]; a = src[s + 3]; break;
					case F.ABGR8888: a = src[s]; b = src[s + 1]; g = src[s + 2]; r = src[s + 3]; break;
					case F.RGB888: case F.RGB888_BLUESCREEN: r = src[s]; g = src[s + 1]; b = src[s + 2]; break;
					case F.BGR888: case F.BGR888_BLUESCREEN: b = src[s]; g = src[s + 1]; r = src[s + 2]; break;
					case F.ARGB8888: a = src[s]; r = src[s + 1]; g = src[s + 2]; b = src[s + 3]; break;
					case F.BGRA8888: b = src[s]; g = src[s + 1]; r = src[s + 2]; a = src[s + 3]; break;
					case F.BGRX8888: b = src[s]; g = src[s + 1]; r = src[s + 2]; break;
					case F.I8: r = g = b = src[s]; break;
					case F.IA88: r = g = b = src[s]; a = src[s + 1]; break;
					case F.A8: r = g = b = 255; a = src[s]; break;
					case F.UV88: r = src[s]; g = src[s + 1]; b = 255; break;
					case F.UVWQ8888: case F.UVLX8888: r = src[s]; g = src[s + 1]; b = src[s + 2]; break;
					case F.RGB565: case F.BGR565: {
						const c = src[s] | (src[s + 1] << 8);
						rgb565(c, out, o);
						if (format === F.RGB565) { const t = out[o]; out[o] = out[o + 2]; out[o + 2] = t; }
						out[o + 3] = 255;
						continue;
					}
					case F.BGRA4444: {
						const c = src[s] | (src[s + 1] << 8);
						b = (c & 15) * 17; g = ((c >> 4) & 15) * 17; r = ((c >> 8) & 15) * 17; a = ((c >> 12) & 15) * 17;
						break;
					}
					case F.BGRA5551: case F.BGRX5551: {
						const c = src[s] | (src[s + 1] << 8);
						b = ((c & 31) * 527 + 23) >> 6; g = (((c >> 5) & 31) * 527 + 23) >> 6; r = (((c >> 10) & 31) * 527 + 23) >> 6;
						a = format === F.BGRA5551 ? (c >> 15 ? 255 : 0) : 255;
						break;
					}
				}
				out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
			}
			hasAlpha = ([F.RGBA8888, F.ABGR8888, F.ARGB8888, F.BGRA8888, F.IA88, F.A8, F.BGRA4444, F.BGRA5551] as number[]).includes(format);
		}
	}
	return { width: w, height: h, data: out, hasAlpha };
}
