import { defineConfig } from "vitest/config";

// Standalone test config -- deliberately does NOT inherit vite.config.ts.
//
// vite.config.ts carries a `define` for `process.env.FENGARICONF` and fs/os/path
// aliases that exist purely to make fengari's CJS internals survive the *browser*
// bundle. Under vitest those are counter-productive: vitest applies a
// `process.env.*` define straight onto the test process's `process.env`, so
// inheriting it sets `process.env.FENGARICONF = "undefined"` (the literal
// string), and fengari's `process.env.FENGARICONF ? JSON.parse(...) : {}` guard
// then throws `JSON.parse("undefined")`. Left unset, fengari loads cleanly under
// Node exactly as it does in the SSR harness.
//
// `?raw` imports and `import.meta.glob` are Vite core features and need no config.
export default defineConfig({
	test: {
		include: ["test/**/*.test.ts", "src/**/*.test.ts"],
		environment: "node",
		testTimeout: 30_000,
	},
});
