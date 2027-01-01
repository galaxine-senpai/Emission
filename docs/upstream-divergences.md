# Upstream divergences, trust model, and known upstream issues

This tool tries to reproduce Photon 2's behaviour exactly. Where it deliberately
does something different, where fetching components from GitHub changes the
security picture, and where it has found a probable defect in Photon 2 itself,
it is recorded here.

## Deliberate divergences from Photon 2

`Photon2.SequenceBuilder:SetDrift()` (photon-v2.2) is supported at the data
level — `DriftInterval` is parsed and round-trips through load and export — but
the simulator does not reproduce its *playback*. Upstream drift makes each
element randomly fall one step behind, re-rolling a few times per
`DriftInterval` seconds (`photon-v2-src/lua/photon-v2/meta/sequence.lua`,
`ApplyDriftingFrame`); the player plays a drifting sequence in step instead. No
bundled component uses `SetDrift`, so nothing is affected today. `shortcut:
stochastic per-element timing is unimplemented; add it to player.ts if a
component adopts SetDrift`. The sibling `:SetRestartFrame()` (also photon-v2.2)
*is* reproduced — `repeatingStepCursor` in `player.ts` mirrors upstream's
`getStepIndex`.

`app/src/engine/player.ts` resolves
`COMPONENT.VirtualOutputs` exactly like Photon 2's `Component:ApplyModeUpdate`
(`photon-v2-src/lua/photon-v2/meta/lighting_component.lua:620-638`): mode entries
are walked in array order and the first whose conditions are all satisfied wins,
with no preference for entries that list more conditions. (An earlier build used
a "most specific wins" heuristic; that was dropped to match the game.)

## Trust model: fetching components from GitHub

The **Check GitHub for updates** feature (opt-in, off by default) has the app
fetch and run Lua authored outside this repository, and lets component metadata
shown in the UI be controlled by that remote source rather than by files we
ship. What that does and does not expose:

- **Lua execution.** Fetched `.lua` runs in the fengari sandbox with only
  `base`/`table`/`string`/`math` opened — no `io`, `os`, `package`, `require`,
  no network, no filesystem, no DOM. The realistic worst case from a hostile
  component is denial of service (an infinite loop at load hangs the tab, a huge
  allocation OOMs it), not code execution or data exfiltration.
- **DOM.** Component strings (titles, categories, segment and channel names)
  reach the DOM only via `textContent` or `escapeHtml()`. `scripts/check-html-sinks.mjs`
  runs in `prebuild` and fails the build if any `innerHTML`/`outerHTML` sink
  interpolates an unescaped value without an explicit `// html-safe:` note, so a
  future change cannot silently turn this into an XSS sink.
- **Supply chain.** The source is `github.com/photonle/Photon-v2`, branch
  `photon-v2.2` (there are no upstream tags or releases to pin to; this is the
  in-progress pre-release branch, so it moves more often and is less stable than
  `main` — expect the update check to surface changes more frequently). A
  compromise of that branch would let an attacker's Lua run on the next check
  for any user who has the feature enabled — blast radius as above (tab DoS +
  attacker-controlled text), not RCE.

Mitigations in place: the feature is **opt-in and off by default**; a check does
**zero downloads** (it diffs git blob hashes from the Contents API against a
shipped manifest) and shows every added / modified / removed file for review;
**nothing is fetched or applied without explicit consent**; a fetched file that
fails to parse or compile is rejected and the previous version kept; and the
bundled snapshot remains the cold-start source of truth and the fallback for
every failure (offline, rate-limited, blocked, corrupt response).

## Trust model: loading models from GitHub

The models the bundled components use ship with the app (see the README's
"3D view" section) and are read from its own origin. For anything else, the 3D
view can download from the Photon 2 repository. That is a second, separate
opt-in:

- **What is fetched.** Binary `.mdl` / `.vvd` / `.vtx` / `.vtf` files and text
  `.vmt` / `.png` files, only from `raw.githubusercontent.com/photonle/Photon-v2`
  at the single commit recorded in `app/src/data/assetIndex.json`, and only
  paths that appear in that index. A component file cannot make the app request
  anything else: a `Model` or material name that is not in the index is never
  requested. Pinning to a commit (rather than `main`) means a later compromise
  of the upstream branch does not change what an existing build downloads.
- **What is done with it.** The bytes go to the readers in `app/src/source/`,
  which bounds-check every offset and produce typed arrays, and from there to
  WebGL. Nothing fetched is executed. A file that does not parse is dropped and
  the component shows lights only.
- **Bundled files get the same treatment.** They pass through the same
  readers; the only extra step is gunzip, done by the browser's own
  `DecompressionStream`.

## Probable Photon 2 defects observed

### `Vehicle.AutomaticLighting` `PARKING` mode was unreachable (fixed upstream)

`Photon2.ComponentBuilder.SetupAutomaticVehicleLighting`
(`lua/photon-v2/sh_component_builder.lua`) used to list the `HEADLIGHTS` mode
before `PARKING`, with `HEADLIGHTS`'s conditions a strict subset of
`PARKING`'s. Because `ApplyModeUpdate` takes the first satisfied entry,
`PARKING` could never be selected.

Upstream reordered the two entries (`PARKING` first) in December 2026. This
tool's `applyFeatures` in `app/src/engine/compiler.ts` follows the new order as
of Photon 2 commit `64e2a198` (branch `photon-v2.2`), and the dashboard now
exposes `Vehicle.Engine` so the mode can be reached.
