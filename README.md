# Emission

> [!WARNING]
> This was <ins>***100% vibecoded***</ins> with ***moderate human overview***, this was and is a test of claude code to see the quality of work it can output. If any of this breaks just sumbit an issue and I will look into it.

A tool for inspecting, simulating, and editing Photon 2 lightbar components —
on their real 3D models — and exporting them back to Photon 2 `.lua` files.
(Formerly "P2 Lightbar Sim".)

Photon 2 (<https://github.com/photonle/Photon-v2>) is a Garry's Mod
emergency-lighting addon whose lightbars ("components") are declarative `.lua`
files. This tool runs that lighting logic outside the game and writes the same
format back out. It is not a Garry's Mod addon and is not affiliated with the
Photon Lighting Group. It ships the upstream Lua component sources and the
models and textures those components use from the Photon repositories (see
"3D view" and "Licensing" below); no sounds.

## Requirements

Node.js 20 or newer and npm, plus a stable Rust toolchain (<https://rustup.rs>)
for the desktop window. A lockfile (`app/package-lock.json`) is committed; use
`npm ci` for a reproducible install. The window is a
[Tauri](https://tauri.app) shell, which uses the operating system's own web
view instead of shipping a browser: WebView2 on Windows (part of Windows 10
and 11), WebKitGTK on Linux. Building on Linux needs its development
packages; on Debian/Ubuntu:

```
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev
```

Only `npm run dev:web` and `npm run build` work without Rust.

## Run

```
cd app
npm install
npm run dev
```

`npm run dev` starts the Vite dev server and opens the app in a desktop
window, with hot reload (the first run compiles the Rust shell, which takes a
few minutes). `npm run dev:web` runs the dev server on its own for use in a
browser at `http://localhost:5173`. `npm start` builds the bundle and opens it
in the desktop window without a dev server.

## Build

```
cd app
npm run build
```

Runs `tsc` as a type check (`strict`, must pass) followed by `vite build`. The
`prebuild` hook regenerates `src/data/bundledBlobManifest.json` (git blob
hashes of the bundled component sources) and runs `scripts/check-html-sinks.mjs`,
which fails the build on any `innerHTML` sink that interpolates an unescaped
value. The result is a static bundle in `app/dist/` (git-ignored) with no
server component; `npm run preview` serves it locally.

### Desktop packages

```
cd app
npm run dist
```

builds the bundle, compiles the shell with the bundle embedded in it, and
packages it into `app/src-tauri/target/release/bundle/` (git-ignored): on
Windows an installer (`nsis/Emission_<version>_x64-setup.exe`); on Linux a
`.deb` that depends on the system's WebKitGTK. The executable itself
(`app/src-tauri/target/release/emission[.exe]`) is self-contained and serves
as the portable build. `.github/workflows/release.yml` does the Windows build
on GitHub when a `v*` tag is pushed (or when run by hand) and attaches the
installer and the portable executable to a draft release.

The Linux `.deb` built from this config is about 32 MB, nearly all of it the
bundled models and textures. An AppImage (`npm run tauri -- build --bundles
appimage`) also works but carries its own copy of WebKitGTK and comes to about
108 MB. The Windows targets and the workflow have not been run.

## Interface

The lightbar fills the window. Floating over it is the **controller**, a
square switch panel modelled on an in-vehicle one: a slide switch for the
warning level, backlit keys for every other channel mode, and a fixed row of
eight amber LEDs. The LEDs follow the lightbar itself: the traffic advisor
while an arrow is on, and the whole bar's flash pattern otherwise. Keys the
current lightbar does not respond to stay dark. Drag the controller by its
top edge (press twice to put it back), or hide it from the top bar.
Everything else stays out of the way until asked for:

- **Library**: click the lightbar's name (or press Ctrl+K) for a drawer with
  search and category filters. The app reopens the last lightbar at launch.
- **Pattern builder**: its own page. The lightbar's lights are laid out as
  they sit on the bar; pick a colour and click (or drag across) lights to turn
  them on in the current frame. Frames play in order with a hold time each,
  or, under Advanced, are arranged with the same blocks as Photon 2's
  `sequence()` helper: Alternate, Single to Quint flash, FlashHold, Steady,
  Gap and Sequential, each with Stretch and Repeat. The matching Lua is shown
  as you go, an existing pattern can be copied in as a starting point, and a
  preview plays on the board before anything is added to the lightbar.
- **Workbench**: Segments, Code editor and Export, in a panel that opens
  beside the viewer.
- **Settings**: theme (system, dark, light), the viewer's backdrop, glow style,
  ray tracing and its quality, the frame-rate counter, component updates,
  model downloads, and clearing downloaded data.

**Graphics adapter.** The 3D view asks WebGL for the high-performance adapter,
and on Windows the shell also starts the web view with
`--force_high_performance_gpu`, because Windows otherwise gives a windowed app
the integrated adapter on a two-GPU laptop. Settings shows the adapter in use.
If it is still the integrated one, set Emission to "High performance" under
Windows Settings › System › Display › Graphics. This switch has not been
verified on a two-GPU machine.

## 3D view

The viewer opens in 3D: the component's actual Photon 2 model, with each
element placed and driven the way the game does it — `2D` lights as quads at
their authored position and angle using their real `Shape`/`Detail` textures,
`Mesh` lights as tinted model meshes, `Sub` elements as material swaps, and
`Bone` elements rotating the model's bones (so a rotating beacon rotates).
Drag to orbit, scroll to zoom, right-drag to pan; **Reset view** re-frames.
**Schematic** switches to the flat 2D view.

**Lighting** follows Photon 2's own renderer (`cl_render_light_2d.lua`,
`cl_render_bloom.lua`) rather than a generic glow. Each state's separate
colours are used as the game uses them: two colour-subtracting halo sprites,
two additive glow sprites sized by how squarely the light faces the camera, a
subtractive fill under the detail quad, the detail and shape quads, mesh
lights in their draw and bloom colours, and Photon's two-radius bloom added
back at its default pass counts. Fades use the game's linear intensity ramp.
What is not reproduced: the game's HDR auto-exposure, occlusion of glow
sprites by the model, and the map's own lighting (the "overexposure" whitening
assumes a fixed dark surrounding).

**Ray-traced lighting (experimental)**, a switch in Settings, makes lit
elements actually light the model and a ground plane: every lit pixel fires a
shadow ray per nearby light through a BVH of the model's opaque geometry
(`app/src/render/rayTrace.ts`). Rotating beacons use their `Projected` beam
elements, so the beam sweeps. It needs a real GPU; Settings shows
which one the web view is using. Limits: up to 32 lights at
once, hard shadows, no bounced light, and shadow geometry is taken in the
model's rest pose (rotating parts cast shadows as if stationary).

The models and textures come with the app, in `app/public/p2-assets/`. That
folder holds the files the bundled components actually load (658 files, about
33 MB): everything they reference in the
[Photon 2](https://github.com/photonle/Photon-v2) repository, plus the Jet
Solaris model, which is only in the
[Photon 1](https://github.com/photonle/Photon) repository. They are Photon's
and the model authors' work, not this project's; see "Licensing".

- **Regenerating the folder.** `npm run pack-assets [photon-2-checkout]
  [photon-1-checkout]` copies the files listed in
  `app/scripts/bundled-assets.txt` out of local clones (defaults:
  `photon-v2-src/` and `photon-v1-src/`, both git-ignored). Textures keep only
  the mip level the viewer uses, vertex files lose their tangent data, and
  everything but the PNGs is gzipped; the app unpacks on load.
- **Anything not in the folder** (for example a model used by a component that
  arrived through an update) can be downloaded from
  `github.com/photonle/Photon-v2`, pinned to the commit in
  `app/src/data/assetIndex.json`. The viewer asks first; decline and you get
  the lights alone, floating in place.
- **In development**, if `photon-v2-src/` holds a clone of Photon 2,
  `npm run dev` serves models from it directly instead of from the folder.
  `P2_SRC=/path/to/Photon-v2` points it elsewhere.

About a quarter of the bundled components show lights only, by design: vehicle
lighting components have no model of their own, and some lightbars use models
that ship in Steam Workshop addons rather than in either Photon repository. The
viewer says which case applies.

**Glow.** By default a light's glow comes from a real bloom: the lit shapes
are captured on their own, blurred down and back up a chain of half-size copies
and added over the frame (the same idea as Photon 2's experimental shader
bloom), with over-bright colours running towards white. The Glow setting
switches to "Photon sprites", which draws the flat glow sprites and small
two-pass bloom of the game's default renderer instead.

**Animated light textures.** A light whose Shape, Detail or per-state
`DrawMaterial` / `BloomMaterial` is a `.vmt` with material proxies
(`LinearRamp`, `Sine`, the arithmetic proxies, `TextureScroll`,
`TextureTransform`) has those evaluated each frame, which is what scrolls the
Federal Signal MB1's message board.

**Ray-traced lighting (experimental).** Besides shadowed direct light, the
mode now spreads its shadow rays over each emitter's area (soft shadows, full
spread for the six strongest lights), gathers one bounce of light off the model
and the ground, and treats Projected elements as spot beams with the cone their
field of view gives, so a rotating beacon sweeps a beam. It is heavy: every lit
pixel fires many rays through the model. Three things keep that affordable: a
depth pre-pass, so only the surface you can see at each pixel is ray traced
and not the parts hidden behind it; shadow rays that stop at the first thing
they hit and never search past the light; and see-through parts (domes,
lenses) that are lit by the same lights without firing rays of their own. The ground is
added to the backdrop, so unlit ground is invisible on a dark or a light one;
at High quality it also shows the lightbar's shadow. The view always draws at the window's
full resolution; the "Ray-tracing quality" setting is what trades quality for
speed (Low: one hard shadow ray per light, half the lights, no bounce; Medium:
soft shadows; High: soft shadows and the bounce).

`npm run gen-asset-index` (with a Photon 2 checkout present) re-pins the commit
and refreshes the file list after pulling upstream.

## Component updates

The bundled component sources are a snapshot of the upstream Photon 2
`lua/photon-v2/library/components` directory, tracking the in-progress
`photon-v2.2` pre-release branch. **Check GitHub for updates** in
Settings (off by default) compares that directory's current git blob
hashes against the shipped manifest, with no downloads, and lists any
added / modified / removed files by title. Nothing is fetched or loaded until
you review and apply; accepted files are cached locally and re-applied on the
next launch. Every failure mode — offline, rate-limited, blocked — falls back
to the bundled snapshot, and a fetched file that does not parse is rejected
with the previous version kept. See
[`docs/upstream-divergences.md`](docs/upstream-divergences.md) for the trust
model this introduces.

## Tests

`.github/workflows/ci.yml` builds the web bundle and the Windows and Linux
desktop packages on every pull request and push to `main`, and keeps the
packages as downloadable workflow artifacts for a week.

A small [vitest](https://vitest.dev) suite in `app/test/` runs in CI (after the
web build) and locally with `npm test` (from `app/`). It guards the
engine/export regressions manual checks kept missing: the `StateMap`
element-name parser, sequence round-trip through the exporter, and the
photon-v2.2 SequenceBuilder methods. It does not replace the manual pass:

1. `npm run build` exits clean.
2. With the dev server running and the browser console open, select each bundled
   component in turn. Each should load without a console error, render its
   elements, and respond to the controller keys it advertises. Compile
   warnings appear in a chip at the top right of the viewer.
3. On any component, open the workbench's Export tab, copy the output, and paste it back
   through the Code tab (or reload it) to confirm it round-trips.

`app/src/engine/` and `app/src/lua/` are pure functions over data with no DOM
access, which is why the suite targets them first.

## Layout

| Path | Contents |
| --- | --- |
| `app/src/engine/` | Compile model and playback: inheritance, `StateMap`/`Frames` parsing, `Features`, `Patterns`/`Inputs` resolution, the runtime player. |
| `app/src/lua/` | In-browser Lua VM (fengari) and the GMod/Photon 2 shim. `sequence_builder.lua` and `default_light_states.lua` are copied verbatim from upstream. |
| `app/src/render/` | The 3D viewer (three.js) and the 2D schematic canvas. |
| `app/src/source/` | Readers for Source engine assets — `.mdl`/`.vvd`/`.vtx` models, `.vtf` textures, `.vmt` materials — and the on-demand asset fetcher. Pure functions, no DOM. |
| `app/src/ui/` | Pattern builder, code editor, and export panels. |
| `app/src-tauri/` | The desktop shell (Rust, Tauri): one window around the web app, with outside links sent to the system browser. |
| `app/src/data/components/` | Bundled Photon 2 component sources (MIT; see `app/PHOTON2_LICENSE.txt`). |
| `docs/` | Notes on where this tool diverges from Photon 2, and upstream bugs found along the way. |
| `photon-v2-src/`, `photon-v2-wiki/` | Local checkouts of the upstream repo and wiki, for reference. Git-ignored; independent clones, not part of this project. |

## How it works

Each component's unmodified `.lua` runs in [fengari](https://github.com/fengari-lua/fengari)
(a Lua VM compiled to JavaScript) behind a shim that provides the Photon 2
authoring API. `app/src/engine/` then reproduces Photon 2's compile step
(inheritance, the `StateMap` and `Frames` string DSLs, `Features`,
`Inputs`/`InputPriorities`), and `player.ts` mirrors the runtime controller:
channel-priority resolution, frame stepping (including sinusoidal variable
timing), `Order`-based compositing when segments share an element, intensity
ramps, and `Bone` rotation. `luaExport.ts` serializes the result back to valid
Photon 2 Lua.

## Limitations

- The 3D view is an approximation of Photon 2's renderer, not a port of it.
  Geometry, textures, light placement and timing are real; shading is three.js'
  (no Source phong/rim/envmap model), each light uses one representative colour
  per state rather than the game's separate fill/glow/detail colours, and glow
  size and bloom are tuned by eye.
- Models render with their default body groups and skin. `RequiredBodyGroups`,
  `SubMaterials` and per-vehicle equipment options are not applied.
- `Projected` and `DynamicLight` elements cast no light onto anything.
- The 2D schematic cannot place bone-parented elements; use the 3D view.
- `Sound`, `Pose`, `Sequence`, and `Virtual` element types load and export but
  are not simulated.
- Vehicle-level assembly (multi-component profiles, siren tone sets, equipment
  variants) is out of scope; the tool works on one component at a time.
- Degree phasing on sequence references (`"SEQ:deg"`) is simulated but has no
  editor UI. The `Options`/`DefineOptions` feature is preserved on export only.

## Licensing

The bundled Lua under `app/src/data/components/` is copied from the upstream
Photon 2 repository and is MIT-licensed (`app/PHOTON2_LICENSE.txt`). That license
covers Lua code only.

The models and textures in `app/public/p2-assets/` are **not** MIT-licensed and
are not covered by this project's licence. They are redistributed from the
Photon 2 and Photon 1 repositories for use in this viewer, with credit shown in
the app's header and in `app/public/p2-assets/NOTICE.md`. Photon 2's licence
permits reuse of original Photon content with attribution; the folders
`sentry`, `noble` and others hold third-party authors' work that Photon uses
under those authors' own terms, which that licence does not pass on. The Photon
1 repository states a non-commercial Creative Commons licence for its code and
no separate terms for its models. Anyone redistributing this app, especially
commercially, should check those terms; if an author asks for their files to be
removed, delete them from `app/scripts/bundled-assets.txt` and re-run
`npm run pack-assets`.
