// Copies the Photon models and textures the 3D view uses into
// public/p2-assets/, so they ship with the app.
//
// The list of files is scripts/bundled-assets.txt. Two kinds of file are
// slimmed on the way in, without changing anything the viewer reads:
//   .vtf  keeps only the one mip level the viewer decodes (longest side
//         <= 1024); the low-res thumbnail and other mips are dropped.
//   .vvd  drops the tangent block that follows the vertices.
// Everything except .png is then gzipped and stored under its original name;
// the app unpacks it on load (src/source/assets.ts).
//
// Usage: node scripts/pack-assets.mjs [photon-2-checkout] [photon-1-checkout]
// Defaults: ../photon-v2-src and ../photon-v1-src (both git-ignored). The
// Photon 1 checkout is only needed for the "p1:" lines of the list.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { vtfMipRange } from "../src/source/vtf.ts";

const here = dirname(fileURLToPath(import.meta.url));
const roots = {
	p2: resolve(process.argv[2] ?? join(here, "..", "..", "photon-v2-src")),
	p1: resolve(process.argv[3] ?? join(here, "..", "..", "photon-v1-src")),
};
const outDir = join(here, "..", "public", "p2-assets");
const MAX_TEXTURE = 1024;

const list = readFileSync(join(here, "bundled-assets.txt"), "utf8")
	.split("\n")
	.map((l) => l.trim())
	.filter((l) => l && !l.startsWith("#"))
	.map((l) => (l.startsWith("p1:") ? { repo: "p1", path: l.slice(3) } : { repo: "p2", path: l }));

for (const repo of new Set(list.map((e) => e.repo))) {
	if (!existsSync(join(roots[repo], "materials"))) {
		console.error(`pack-assets: no Photon ${repo === "p1" ? 1 : 2} checkout at ${roots[repo]}`);
		process.exit(1);
	}
}
const commitOf = (dir) => {
	try {
		return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	} catch {
		return "unknown";
	}
};

/** A copy of the .vtf holding only the mip the viewer would pick. */
function slimVtf(buf) {
	const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
	const r = vtfMipRange(ab, MAX_TEXTURE);
	const headerSize = Math.min(r.headerSize, r.start);
	const out = Buffer.alloc(headerSize + (r.end - r.start));
	buf.copy(out, 0, 0, headerSize);
	buf.copy(out, headerSize, r.start, r.end);
	out.writeUInt16LE(r.w, 16);
	out.writeUInt16LE(r.h, 18);
	out.writeUInt8(1, 56); // one mip
	out.writeUInt8(0, 61); // no low-res thumbnail
	out.writeUInt8(0, 62);
	return out;
}

/** A copy of the .vvd cut off where the tangents begin. */
function slimVvd(buf) {
	const fixups = buf.readInt32LE(52), vertices = buf.readInt32LE(56), tangents = buf.readInt32LE(60);
	if (tangents <= vertices || tangents <= fixups || tangents > buf.length) return buf;
	return buf.subarray(0, tangents);
}

rmSync(outDir, { recursive: true, force: true });
let before = 0, after = 0;
const missing = [];
for (const { repo, path } of list) {
	const src = join(roots[repo], path);
	if (!existsSync(src)) {
		missing.push(`${repo}:${path}`);
		continue;
	}
	let data = readFileSync(src);
	before += data.length;
	if (path.endsWith(".vtf")) data = slimVtf(data);
	else if (path.endsWith(".vvd")) data = slimVvd(data);
	if (!path.endsWith(".png")) data = gzipSync(data, { level: 9 });
	after += data.length;
	const dest = join(outDir, path.toLowerCase());
	mkdirSync(dirname(dest), { recursive: true });
	writeFileSync(dest, data);
}
if (missing.length) {
	console.error(`pack-assets: ${missing.length} listed file(s) not found:\n  ${missing.join("\n  ")}`);
	process.exit(1);
}

const paths = list.map((e) => e.path.toLowerCase()).sort();
writeFileSync(join(outDir, "__index.json"), JSON.stringify(paths));

const folders = (repo) =>
	[...new Set(list.filter((e) => e.repo === repo).map((e) => e.path.split("/").slice(0, 2).join("/")))].sort();
writeFileSync(
	join(outDir, "NOTICE.md"),
	`# Photon models and textures

Everything in this folder comes from the Photon Lighting Engine repositories
and is **not** covered by this project's licence. It is included so the 3D
view can show Photon's components; it remains the property of Photon and of
the individual model authors (the folder names under \`models/\` and
\`materials/\` are the authors' own).

| Source | Commit | Folders used |
| --- | --- | --- |
| [Photon 2](https://github.com/photonle/Photon-v2) | \`${commitOf(roots.p2)}\` | ${folders("p2").join(", ")} |
${folders("p1").length ? `| [Photon 1](https://github.com/photonle/Photon) | \`${commitOf(roots.p1)}\` | ${folders("p1").join(", ")} |\n` : ""}
Photon 2's terms for non-Lua content are in [PHOTON2_LICENSE.txt](../../PHOTON2_LICENSE.txt).

The \`.vtf\` files here hold a single mip level (at most ${MAX_TEXTURE} px) and the
\`.vvd\` files have no tangent data, and every file except the
\`.png\`s is gzipped under its original name, so they are not usable as-is in
Garry's Mod. Regenerate with
\`npm run pack-assets\`; do not edit by hand.
`,
);
const mb = (n) => (n / 1048576).toFixed(1) + " MB";
console.log(`pack-assets: ${list.length} files, ${mb(before)} -> ${mb(after)} in ${outDir}`);
