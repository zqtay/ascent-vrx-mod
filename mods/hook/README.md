# hook: the boot hook in Caddx's `fpv_gnd_run.sh`

The mod starts from Caddx's own boot script `/usrdata/fpv/fpv_gnd_run.sh`. These files are the mod's part of it. They are not installed as files on the VRX: at Patch time the web app takes the stock `fpv_gnd_run.sh` from the user's own firmware image and inserts their text inline. So the repo holds no Caddx code.

| File | Goes | What it does |
|---|---|---|
| [`hook_pre.sh`](hook_pre.sh) | Before the stock `ar_ldy_gnd` start line | Creates `mods/`, moves older installs in, starts the logs, installs uploaded files (and deletes the program files of parts the manifest leaves out) and settings, hands crash dumps to `crashd`, starts the daemons (`statusd`, `rtspd`, `remoted`), the DHCP server and the fan controller, decides from the installed parts and the two crash safeguards whether video and the webcam run (the frame tap only with `crashd`, which writes its safeguard, and only if something installed shows its video), and sets the frame tap's `LD_PRELOAD` |
| [`hook_post.sh`](hook_post.sh) | After that line | Clears `LD_PRELOAD` again and starts the webcam |
| [`restore.sh`](restore.sh) | After the first line (`#!/bin/sh`) of the stock script, for Restore | Runs once at the next boot: deletes everything the mod left and moves the stock copy over `fpv_gnd_run.sh` |

What each part does on the VRX, file by file: [docs/mods/device-modifications.md](../../docs/mods/device-modifications.md).

## Format

- A line `#@ section <name>` starts a part. The header above the first one and the `#@ section` lines themselves are not shipped. Everything else is copied into `fpv_gnd_run.sh` as it is.
- The parts of `hook_pre.sh` come in a fixed order: `head`, `dir`, `log`, `install`, `crash`, `programs`, `video`, `preload`. The web app checks the order. Its tests also run parts on their own (`webapp/test/core.test.ts`), for example the install part against made-up upload folders.
- Written for the VRX's busybox `sh`. The tests also run the hook with `dash`, a minimal POSIX shell.
- LF line endings only. The web app refuses a file with CR characters.

## Why inline, not a script of its own

The hook isn't installed as its own file for `fpv_gnd_run.sh` to source, for two reasons:
- **It installs the uploaded files.** A hook that was itself an uploaded file couldn't install itself, and on a first install there would be nothing to source yet.
- **A syntax error would stop the boot script.** In `sh`, an error in a sourced file stops the whole script, so the `ar_ldy_gnd` line would never run and the goggles would have no video. Inline, the complete `fpv_gnd_run.sh` is built, checked with `sh -n` by the tests, and uploaded in one piece.

## How the web app uses them

- [`webapp/scripts/gen-payload.mjs`](../../webapp/scripts/gen-payload.mjs) bundles the three files as text, next to the programs.
- `webapp/src/core/recipes.ts` splits them into their parts:
  - `patchedGndRun()` puts `hook_pre.sh`, the stock `ar_ldy_gnd` line and `hook_post.sh` together;
  - `restoreGndRun()` puts `restore.sh` after the stock script's first line.
- After editing a file here, run `npm test` and `npm run build` in `webapp/`.
