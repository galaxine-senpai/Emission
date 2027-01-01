import { describe, it, expect } from "vitest";
import { repeatingStepCursor } from "../src/engine/player";
import { runComponentPatchLua, loadComponentsLua } from "../src/lua/loader";
import { serializeComponentToLua } from "../src/export/luaExport";
import type { RawComponent } from "../src/engine/types";

// Photon2's own doc example: :Add(1,2):SetRestartFrame():Add(3,4) plays
// 1, 2, 3, 4, 3, 4, 3, 4...  -- the steps before the restart frame play once,
// then it loops over the tail. (restartFrame is 1-based; the cursor is a
// 0-based index into steps.)
describe("repeatingStepCursor (SetRestartFrame playback)", () => {
	it("loops back to the restart step, not step 1", () => {
		const steps = [1, 2, 3, 4];
		const played = Array.from({ length: 8 }, (_, pos) => steps[repeatingStepCursor(pos, steps.length, 3)]);
		expect(played).toEqual([1, 2, 3, 4, 3, 4, 3, 4]);
	});

	it("treats restartFrame <= 1 as a plain full-sequence wrap", () => {
		const steps = [1, 2, 3];
		const played = Array.from({ length: 5 }, (_, pos) => steps[repeatingStepCursor(pos, steps.length, 1)]);
		expect(played).toEqual([1, 2, 3, 1, 2]);
	});
});

describe("luaExport: multi-line StateMap escaping", () => {
	it("emits a multi-line StateMap as a single escaped literal, not raw newlines", () => {
		const out = serializeComponentToLua({ StateMap: "[1] 1 3 5 7\n[2] 2 4 6 8" } as unknown as RawComponent);
		const line = out.split("\n").find((l) => l.startsWith("COMPONENT.StateMap ="));
		expect(line).toBeDefined();
		// The newline must be escaped inside the value, keeping it on one line.
		expect(line).toContain("\\n");
		expect(line).toContain("[2] 2 4 6 8");
	});
});

describe("luaExport: sequence named properties round-trip", () => {
	it("preserves IsRepeating/FrameDuration/RestartFrame/DriftInterval, drops _previous", () => {
		const seq = Object.assign([1, 2, 3, 4], {
			IsRepeating: false,
			FrameDuration: 2,
			RestartFrame: 3,
			DriftInterval: 2,
			_previous: [3, 4],
		});
		const out = serializeComponentToLua({
			Segments: { Main: { Frames: {}, Sequences: { S: seq } } },
		} as unknown as RawComponent);
		expect(out).toContain("IsRepeating = false");
		expect(out).toContain("FrameDuration = 2");
		expect(out).toContain("RestartFrame = 3");
		expect(out).toContain("DriftInterval = 2");
		expect(out).not.toContain("_previous");
	});
});

// End-to-end through the real Lua shim: a component authored with the three
// photon-v2.2 SequenceBuilder methods loads, produces the expected frames/
// properties, and survives an export -> reload round-trip.
describe("SequenceBuilder photon-v2.2 methods (end to end)", () => {
	const SRC = `
COMPONENT.Segments = {
	TEST = {
		Frames = {},
		Sequences = {
			INTER = sequence():InterFlash( 1, 2, 2, 3 ),
			RESTART = sequence():Add( 1, 2 ):SetRestartFrame():Add( 3, 4 ),
			DRIFT = sequence():Add( 1 ):SetDrift( 2 ),
		},
	},
}
`;

	function seqsOf(raw: RawComponent): Record<string, number[] & Record<string, unknown>> {
		return (raw as any).Segments.TEST.Sequences;
	}

	it("InterFlash appends the upstream frame pattern; the setters set their props", () => {
		const { component, error } = runComponentPatchLua(SRC);
		expect(error).toBeUndefined();
		const s = seqsOf(component);
		// InterFlash(1,2, flashCount=2, hold=3): two phases of [flashCount flashes
		// then (hold-1) holds], alternating the active frame each flash.
		expect([...s.INTER]).toEqual([1, 2, 2, 2, 2, 1, 1, 1]);
		expect([...s.RESTART]).toEqual([1, 2, 3, 4]);
		expect(s.RESTART.RestartFrame).toBe(3); // 1-based: the step after Add(1,2)
		expect(s.DRIFT.DriftInterval).toBe(2);
	});

	it("round-trips those sequences through export and reload", () => {
		const { component } = runComponentPatchLua(SRC);
		const reloaded = loadComponentsLua(serializeComponentToLua(component));
		expect(reloaded.error).toBeUndefined();
		const s = seqsOf(reloaded.components[0]);
		expect([...s.INTER]).toEqual([1, 2, 2, 2, 2, 1, 1, 1]);
		expect(s.RESTART.RestartFrame).toBe(3);
		expect(s.DRIFT.DriftInterval).toBe(2);
	});
});
