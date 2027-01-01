import { defineConfig, type Plugin } from "vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Dev-only: serve Photon 2's models and materials from a local checkout so
 * the 3D view works offline and without the GitHub opt-in. Looks for the
 * checkout at ../photon-v2-src (git-ignored; see the README) or $P2_SRC.
 * When a checkout is present it takes precedence over the packed bundle in
 * public/p2-assets (which is what `vite build` ships; see
 * scripts/pack-assets.mjs and src/source/assets.ts).
 */
function localPhotonAssets(): Plugin {
	const root = path.resolve(process.env.P2_SRC || path.join(__dirname, "..", "photon-v2-src"));
	const wanted = /\.(mdl|vvd|dx90\.vtx|vmt|vtf|png)$/;
	let index: string[] | null = null;
	const buildIndex = () => {
		const out: string[] = [];
		const walk = (rel: string) => {
			for (const name of fs.readdirSync(path.join(root, rel))) {
				const r = `${rel}/${name}`;
				if (fs.statSync(path.join(root, r)).isDirectory()) walk(r);
				else if (wanted.test(name)) out.push(r);
			}
		};
		for (const top of ["models", "materials"]) if (fs.existsSync(path.join(root, top))) walk(top);
		return out;
	};
	return {
		name: "local-photon-assets",
		apply: "serve",
		configureServer(server) {
			if (!fs.existsSync(path.join(root, "models"))) return;
			server.config.logger.info(`  3D assets: serving local Photon 2 checkout at ${root}`);
			server.middlewares.use("/p2-assets", (req, res, next) => {
				const rel = decodeURIComponent((req.url || "").split("?")[0]).replace(/^\/+/, "");
				if (rel === "__index.json") {
					index ??= buildIndex();
					res.setHeader("content-type", "application/json");
					res.end(JSON.stringify(index));
					return;
				}
				const file = path.resolve(root, rel);
				// Stay inside models/ and materials/ of the checkout.
				const inside = ["models", "materials"].some((top) => file.startsWith(path.join(root, top) + path.sep));
				if (!inside || !wanted.test(file) || !fs.existsSync(file)) return next();
				res.setHeader("content-type", "application/octet-stream");
				fs.createReadStream(file).pipe(res);
			});
		},
	};
}

// fengari (the in-browser Lua VM used to run real Photon2 component files)
// is a Node-oriented CJS package. Vite/esbuild's dep pre-bundler ends up
// providing SOME `process` global for it no matter what (this appears to be
// baked into esbuild's browser platform target), which flips fengari's own
// internal `typeof process !== "undefined"` feature checks into its
// Node-specific code paths (file I/O, os.platform(), etc). Rather than
// fight that, these aliases supply small but complete-enough stand-ins for
// the few things those paths touch at module-load time -- real file/OS
// access is never exercised since this app only ever loads Lua source
// strings and never calls Lua's `io.*`/`os.*` functions.
export default defineConfig({
	// Relative asset URLs so the built bundle loads from wherever it is
	// served: the Tauri shell's embedded-asset protocol, a sub-path on a web
	// host, or a file:// path.
	base: "./",
	plugins: [localPhotonAssets()],
	// The Tauri shell opens http://localhost:5173 in dev; fail instead of
	// moving to another port, and keep Vite's output from hiding Rust errors.
	clearScreen: false,
	server: { port: 5173, strictPort: true },
	resolve: {
		alias: {
			fs: path.resolve(__dirname, "shims/fs.js"),
			os: path.resolve(__dirname, "shims/os.js"),
			path: path.resolve(__dirname, "shims/path.js"),
		},
	},
	define: {
		__APP_VERSION__: JSON.stringify(JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version),
		"process.env.FENGARICONF": "undefined",
	},
});
