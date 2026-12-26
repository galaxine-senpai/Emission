# Photon models and textures

Everything in this folder comes from the Photon Lighting Engine repositories
and is **not** covered by this project's licence. It is included so the 3D
view can show Photon's components; it remains the property of Photon and of
the individual model authors (the folder names under `models/` and
`materials/` are the authors' own).

| Source | Commit | Folders used |
| --- | --- | --- |
| [Photon 2](https://github.com/photonle/Photon-v2) | `6d9ef8620b4394aec25fbd8681dcab4301e9ca20` | materials/noble, materials/photon, materials/photon_ex, materials/schmal, materials/sentry, materials/sprites, models/noble, models/photon, models/photon_ex, models/schmal, models/sentry |
| [Photon 1](https://github.com/photonle/Photon) | `2a32f02bd8319b07199f329eaf67875d84d2a5f1` | materials/schmal, models/schmal |

Photon 2's terms for non-Lua content are in [PHOTON2_LICENSE.txt](../../PHOTON2_LICENSE.txt).

The `.vtf` files here hold a single mip level (at most 1024 px) and the
`.vvd` files have no tangent data, and every file except the
`.png`s is gzipped under its original name, so they are not usable as-is in
Garry's Mod. Regenerate with
`npm run pack-assets`; do not edit by hand.
