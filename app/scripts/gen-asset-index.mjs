// Writes src/data/assetIndex.json: the upstream Photon 2 commit the app pins
// its 3D assets to, and the list of model / material files that exist there.
//
// Only file NAMES are recorded. The assets themselves are not MIT-licensed
// (see PHOTON2_LICENSE.txt) and are never copied into this repository; the 3D
// view downloads the few files a component needs straight from the Photon 2
// repository at this commit, on demand.
//
// Usage: node scripts/gen-asset-index.mjs [path-to-Photon-v2-checkout]
// Default checkout: ../photon-v2-src (git-ignored). Re-run after pulling
// upstream, then commit the result.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const checkout = resolve(process.argv[2] ?? join(here, "..", "..", "photon-v2-src"));
const outFile = join(here, "..", "src", "data", "assetIndex.json");

if (!existsSync(join(checkout, "models"))) {
	console.error(`asset-index: no Photon 2 checkout at ${checkout} (expected a models/ directory)`);
	process.exit(1);
}

const commit = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const wanted = /\.(mdl|vvd|dx90\.vtx|vmt|vtf|png)$/;
const files = [];
function walk(rel) {
	for (const name of readdirSync(join(checkout, rel)).sort()) {
		const r = `${rel}/${name}`;
		if (statSync(join(checkout, r)).isDirectory()) walk(r);
		else if (wanted.test(name)) files.push(r);
	}
}
walk("models");
walk("materials");

writeFileSync(outFile, JSON.stringify({ commit, files }) + "\n");
console.log(`asset-index: ${files.length} files at ${commit.slice(0, 7)} -> ${outFile}`);
