# Notices

Coo is distributed under the GNU General Public License, version 3 only (`GPL-3.0-only`, see [LICENSE](LICENSE)). It contains and builds on the work of others:

## Hyperfy (GPL-3.0-only)

- The engine, [Hyperfy](https://github.com/hyperfy-xyz/hyperfy), is the submodule `src/plugin-hyperfy/hyperfy` (from the fork [tcm390/hyperfy](https://github.com/tcm390/hyperfy)). The build bundles parts of it into `dist/`.
- These files contain code from Hyperfy, changed since 2025 to run in the agent (all under `src/plugin-hyperfy/`): `public/scripts/createVRMFactory.js`, `systems/avatar.ts`, `systems/environment.ts`, `managers/build-manager.ts`. Other files may hold shorter passages.
- These assets are Hyperfy's, unchanged (under `src/plugin-hyperfy/public/`): `assets/base-environment.glb`, `assets/day2-2k.jpg`, `assets/day2.hdr`, and in `emotes/`: `emote-fall.glb`, `emote-flip.glb`, `emote-float.glb`, `emote-idle.glb`, `emote-run.glb`, `emote-walk.glb`.

## coo-world (GPL-3.0-only)

- [coo-world](https://github.com/dwebxr/coo-world) is a Hyperfy world. `src/plugin-hyperfy/lib/world-add-policy.ts` follows its rules for what a builder adds, function by function, and `src/plugin-hyperfy/lib/world-protocol.ts` holds its packet table and adapts its packet scanner; both changed in 2026. Other files that follow its protocol may hold shorter passages.

## Eliza (MIT)

- Coo started from [eliza-3d-hyperfy-starter](https://github.com/tcm390/eliza-3d-hyperfy-starter), a part of the Eliza project. Its copyright and permission notice is kept in [licenses/eliza-MIT.txt](licenses/eliza-MIT.txt).

## Avatar

- `src/plugin-hyperfy/public/avatars/avatar.vrm` was made for Coo: "Coo" by dWebXR Lab (3D and VRM: Coo), adapted from the earlier "Coo" avatar by dwebxr. Its head is based on one generated with [TripoSR](https://huggingface.co/stabilityai/TripoSR) and has been reworked many times since. The avatar is licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), not under the GPL license above. The file's own VRM metadata says the same.

Packages installed from npm keep their own licenses.
