import { describe, it, expect } from "vitest";
import { parseStateMap } from "../src/engine/stateMap";

// Regression guard for the photon-v2.2 ParseElementName port in stateMap.ts.
// For a plain (unbracketed) token, a known ElementGroups name now wins over a
// numeric reading, and only whole-number tokens are element indices. Both
// cases below behaved differently before that change (they are the cases where
// the old and new logic disagree).
describe("parseStateMap ParseElementName (photon-v2.2)", () => {
	it("prefers an ElementGroups name over its numeric reading", () => {
		// A group literally named "2" must expand to its members, not set index 2.
		const r = parseStateMap("[1] 2", { "2": [4, 5] }, ["R"]);
		expect(r[4]).toEqual(["R"]);
		expect(r[5]).toEqual(["R"]);
		expect(r[2]).toBeUndefined();
	});

	it("rejects a non-integer numeric token (no fractional element index)", () => {
		expect(() => parseStateMap("[1] 2.5", {}, ["R"])).toThrow(/Invalid light group/);
	});

	// Guards against over-correcting: the ordinary cases must still work.
	it("still resolves a plain integer token as an element index", () => {
		const r = parseStateMap("[1] 3", {}, ["R"]);
		expect(r[3]).toEqual(["R"]);
	});

	it("still expands an ordinary ElementGroups name", () => {
		const r = parseStateMap("[1] Odd", { Odd: [1, 3, 5] }, ["R"]);
		expect(r[1]).toEqual(["R"]);
		expect(r[3]).toEqual(["R"]);
		expect(r[5]).toEqual(["R"]);
	});
});
