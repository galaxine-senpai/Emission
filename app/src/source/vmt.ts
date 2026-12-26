// Minimal reader for Valve Material Type (.vmt) files: the shader name and
// its top-level parameters. Nested blocks (proxies, fallbacks) are skipped,
// except `patch`, whose insert/replace block is flattened onto the result
// with the included file recorded for the caller to resolve.

export interface Vmt {
	shader: string;
	params: Record<string, string>;
	/** For a `patch` material: the base .vmt to load underneath these params. */
	include?: string;
	/** The `Proxies` block, in file order: each proxy's (lower-cased) name
	 * and parameters. Material proxies animate parameters at run time. */
	proxies: Array<{ name: string; params: Record<string, string> }>;
}

function tokenize(text: string): string[] {
	const out: string[] = [];
	let i = 0;
	const n = text.length;
	while (i < n) {
		const c = text[i];
		if (c === "/" && text[i + 1] === "/") {
			while (i < n && text[i] !== "\n") i++;
		} else if (c === '"') {
			let j = i + 1;
			while (j < n && text[j] !== '"') j++;
			out.push(text.slice(i + 1, j));
			i = j + 1;
		} else if (c === "{" || c === "}") {
			out.push(c === "{" ? "\u0001{" : "\u0001}");
			i++;
		} else if (/\s/.test(c)) {
			i++;
		} else {
			let j = i;
			while (j < n && !/[\s{}"]/.test(text[j])) j++;
			out.push(text.slice(i, j));
			i = j;
		}
	}
	return out;
}

const OPEN = "\u0001{";
const CLOSE = "\u0001}";

export function parseVmt(text: string): Vmt {
	const t = tokenize(text);
	const vmt: Vmt = { shader: (t[0] ?? "").toLowerCase(), params: {}, proxies: [] };
	let i = 1;
	if (t[i] !== OPEN) return vmt;
	i++;
	const readBlock = (into: Record<string, string> | null) => {
		while (i < t.length && t[i] !== CLOSE) {
			const key = t[i++].toLowerCase();
			if (t[i] === OPEN) {
				i++;
				if (into === vmt.params && key === "proxies") readProxies();
				// A patch's insert/replace blocks hold ordinary parameters.
				else readBlock(into && vmt.shader === "patch" && (key === "insert" || key === "replace") ? into : null);
				i++; // CLOSE
			} else if (i < t.length && t[i] !== CLOSE) {
				const value = t[i++];
				if (into) {
					if (key === "include") vmt.include = value;
					else into[key] = value;
				}
			}
		}
	};
	function readProxies() {
		while (i < t.length && t[i] !== CLOSE) {
			const name = t[i++].toLowerCase();
			if (t[i] !== OPEN) continue;
			i++;
			const params: Record<string, string> = {};
			while (i < t.length && t[i] !== CLOSE) {
				const k = t[i++].toLowerCase();
				if (t[i] === OPEN) {
					i++;
					readBlock(null);
					i++;
				} else if (i < t.length && t[i] !== CLOSE) params[k] = t[i++];
			}
			i++; // CLOSE
			vmt.proxies.push({ name, params });
		}
	}
	readBlock(vmt.params);
	return vmt;
}

/** "[1 0.5 0]" / "{255 128 0}" / "0.5" -> linear-ish 0..1 triple. */
export function parseVmtColor(v: string | undefined): [number, number, number] | undefined {
	if (!v) return undefined;
	const is255 = v.includes("{");
	const nums = v.replace(/[[\]{}]/g, " ").trim().split(/\s+/).map(Number).filter((x) => Number.isFinite(x));
	if (nums.length === 0) return undefined;
	const s = is255 ? 1 / 255 : 1;
	if (nums.length < 3) return [nums[0] * s, nums[0] * s, nums[0] * s];
	return [nums[0] * s, nums[1] * s, nums[2] * s];
}
