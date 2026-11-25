// What the app writes to the VRX. Everything is plain file uploads over the updater protocol.
//
// The mod lives in its own folder, /usrdata/fpv/mods (MOD_DIR). But the updater can only
// create/overwrite files (no mkdir, delete, rename or chmod), and a new file is not executable. So:
//  * every upload goes flat into /usrdata/fpv, which always exists, under a staging name:
//      mods_new_<name>  payload files, followed by a manifest (mods_staged.lst: "<name> <size>"
//                       per file, then "end");
//      mods_set_<name>  settings (USB mode, webcam re-enable);
//  * the boot hook in fpv_gnd_run.sh creates the folder and moves them in at the next boot, before
//    anything uses them, and sets the exec bits. A re-patch therefore never overwrites a library or
//    program that is currently running;
//  * payload files are installed only if the manifest is complete and every file has its listed
//    size. Otherwise (upload interrupted) the hook deletes them and keeps the installed version;
//  * older installs are moved into the folder once: the folder vrxmod/ (until 2026-11-25), and
//    before it vrxmod_* files directly in /usrdata/fpv; settings still uploaded under the old
//    name (vrxmod_set_*) are taken too. Caddx's RTSP launcher (vrxmod_rtsp.so) is deleted: the
//    agent serves RTSP now;
//  * restore writes a one-time cleanup version of fpv_gnd_run.sh that deletes the folder and any
//    leftovers at the next boot and then replaces itself with the stock script.
//
// The stock scripts come from the user's own firmware image and are verified by SHA-256, so the
// app ships no Caddx code.

import { fromBase64, scriptToText, sha256Hex, textToBytes } from "./bytes";
import { PAYLOAD_FILES } from "./payload.gen";

export const FPV = "/usrdata/fpv";
/** The mod's folder in internal flash (created by the boot hook). */
export const MOD_DIR = `${FPV}/mods`;
/** USB mode setting (read at power-on). */
export const USB_MODE_FILE = `${MOD_DIR}/usb_mode.txt`;
/** Webcam crash safeguard: first line "disabled" = the boot hook skips the webcam. Written by the webcam start script. */
export const UVC_FAULT_FILE = `${MOD_DIR}/uvc_fault.txt`;
/** Frame-tap crash safeguard: first line "disabled" = the boot hook starts ar_ldy_gnd without vo_tap.so (as USB mode off).
 * Written by the crash collector crashd when ar_ldy_gnd crashes while vo_tap.so is loaded. */
export const TAP_FAULT_FILE = `${MOD_DIR}/vo_tap_fault.txt`;
/** Persistent event log of the mod (one line per boot, installs, webcam crashes), kept under 16 KB. */
export const EVENTS_LOG = `${MOD_DIR}/events.log`;
/** Upload names in /usrdata/fpv: payload (installed with a complete manifest) and settings (moved in at every boot). */
const STAGE_PREFIX = `${FPV}/mods_new_`;
const SETTING_PREFIX = `${FPV}/mods_set_`;
export const MANIFEST = `${FPV}/mods_staged.lst`;
/** RAM folder of the mod's logs (gone at power-off). */
export const RAM_LOGS = "/tmp/mods";
/** Request file for the status agent (RAM; the agent deletes it). */
export const AGENT_REQUEST = "/tmp/mods_req";
/** The VRX on its USB network link (fixed by the stock firmware). */
export const VRX_IP = "192.168.3.102";
export const SUPPORTED_VERSION = "18.21.10";

/**
 * The one Caddx file the mod changes, as found in firmware 18.21.10: the boot script that starts
 * the video app. Its SHA-256 also confirms that the user's image is this firmware version.
 */
export const STOCK = {
  gndRun: {
    imagePath: "fpv/fpv_gnd_run.sh",
    vrxPath: `${FPV}/fpv_gnd_run.sh`,
    sha256: "84775bf56f2a4430e6bc813e41c48709418cf4530c7813e2163a1da772fedfe6",
  },
} as const;

export interface StockScripts { gndRun: Uint8Array }

/**
 * What a patched VRX outputs. The frame tap (vo_tap.so in ar_ldy_gnd, with its encoder) runs in "both" and
 * "rtsp"; the agent then serves RTSP and the Live video, and in "both" the webcam is also in the
 * USB device. Older versions also had "uvc" (webcam only); the hook reads it as "both".
 */
export type UsbMode = "both" | "rtsp" | "off";
export const USB_MODES: { mode: UsbMode; title: string; detail: string }[] = [
  { mode: "both", title: "Webcam + network video", detail: "Default. Phone camera app over USB; VLC (RTSP) and Live over the USB network." },
  { mode: "rtsp", title: "Network video only", detail: "VLC (RTSP) and Live over the USB network. No webcam in USB." },
  { mode: "off", title: "Off", detail: "No video. USB works exactly as stock." },
];

/** Title of a USB mode as reported by the VRX (older settings included). */
export const usbModeTitle = (m: string | undefined) => (m === "uvc" ? USB_MODES[0].title : USB_MODES.find((x) => x.mode === m)?.title ?? m ?? "?");

/**
 * A file an action writes, for disclosure in the UI. `kind`:
 *  modified = replaces an existing stock file; added = new file (moved to `installAs` at the next
 *  boot when staged); temp = removed at the next boot; runtime = created by the mod while it runs.
 */
export interface FileChange {
  label: string;
  path: string;
  kind: "modified" | "added" | "temp" | "runtime";
  installAs?: string;
  /** bytes, when known without the firmware image */
  size?: number;
}

/** One file upload. */
export interface WriteStep extends FileChange {
  data: Uint8Array;
}

/** What the boot hook does after an upload, for disclosure in the UI. */
export interface BootActions { nextBoot: string[]; everyBoot: string[] }

const OLD_INSTALL = "uvc/, libvrx_jpeg.so, librtsp_start.so, vrx_dhcpd, fpv_gnd_run.sh.orig";

export function patchBootActions(): BootActions {
  return {
    nextBoot: [
      `Creates the folder ${MOD_DIR} if needed, and moves an older install into it (the folder vrxmod, or vrxmod_* files).`,
      `Checks the manifest. If every file arrived complete, moves the ${PAYLOAD_FILES.length} uploaded files into the folder; otherwise discards them and keeps the current version.`,
      "Makes agent, dhcpd, uvc_stream and crashd executable.",
      "After an install: clears both crash safeguards (webcam and frame tap), so they get another chance.",
      "Deletes the manifest and any leftover uploads.",
      `Deletes leftovers of the manual development install, if present (${OLD_INSTALL}).`,
    ],
    everyBoot: [
      `Writes logs to ${RAM_LOGS} (RAM), plus one line per boot to mods/events.log (internal flash, kept under 16 KB).`,
      "Hands crash dumps to the mod's crash collector (crashd): a crash of one of the mod's programs, or of the video app with the frame tap loaded, gives a short crash report in mods/crash/ instead of a core dump in flash; every other program's crash still gives its stock core file.",
      "Starts the agent (status over the serial port; network server with RTSP and the Live tab) and the DHCP server on the USB network.",
      "Reads the USB mode setting (default: Webcam + network video).",
      "Skips the webcam if its crash safeguard disabled it (Webcam + network video then runs as Network video only).",
      "Runs as Off (no frame tap, the video app as stock) if the frame-tap safeguard disabled it after a crash of the video app.",
      "Loads the frame tap (vo_tap.so: passes each displayed frame on and encodes a copy) into the Caddx video app (ar_ldy_gnd), unless the USB mode is Off. If the video app crashes while it is loaded, the crash collector writes mods/vo_tap_fault.txt so the next boot runs without it.",
      "Starts the webcam streamer (Webcam + network video only). If the streamer ever exits, it writes mods/uvc_fault.txt so the next boot skips the webcam.",
    ],
  };
}

export const RESTORE_BOOT_ACTIONS: BootActions = {
  nextBoot: [
    "Moves the stock copy over fpv_gnd_run.sh, so the cleanup runs only once.",
    `Deletes the folder ${MOD_DIR} (including the USB mode setting, the event log and the safeguard flags), any mods_* or vrxmod_* files left in ${FPV} (older installs and uploads), and leftovers of the manual development install.`,
  ],
  everyBoot: ["Nothing: fpv_gnd_run.sh is stock again."],
};

export const USB_MODE_BOOT_ACTIONS: BootActions = {
  nextBoot: [`The boot hook moves the setting into ${MOD_DIR}.`],
  everyBoot: [
    "The boot hook reads the setting and starts the webcam and the video encoder accordingly (no setting: Webcam + network video).",
    "Stock firmware ignores the file, and Restore deletes it.",
  ],
};

/** Everything we may leave on the VRX: the folder (today's and the older vrxmod/), staging and setting uploads (both
 * prefixes), an older flat install, the old manual install. */
const CLEANUP_CMDS = [
  "rm -rf $VM/mods $VM/vrxmod $VM/uvc",
  "rm -f $VM/mods_* $VM/vrxmod_* $VM/librtsp_start.so $VM/libvrx_jpeg.so $VM/vrx_dhcpd $VM/fpv_gnd_run.sh.orig",
];

/** Manifest written after the staged files: one "<name> <size>" line per file, then "end". */
export function manifestFile(files: { name: string; size: number }[]): Uint8Array {
  return textToBytes([...files.map((f) => `${f.name} ${f.size}`), "end", ""].join("\n"));
}

/** Names of an install from before the folder: /usrdata/fpv/vrxmod_<name> -> mods/<name>. */
const FLAT_NAMES = "agent dhcpd h264.so uvc_stream uvc_gadget.sh uvc_start.sh usb_mode.txt uvc_fault.txt events.log";

/** First part of the boot hook: the mod's folder, and moving an older install into it. Sets VD. */
export const HOOK_DIR = [
  "VD=$VM/mods  # the mod's files",
  "mkdir -p $VD",
  "VM_MOVED=",
  "# the folder of older versions was vrxmod: move its files over (they replace older copies), once",
  "if [ -d $VM/vrxmod ]; then",
  '    for f in $VM/vrxmod/*; do [ -f "$f" ] && mv -f "$f" $VD/; done',
  '    rmdir $VM/vrxmod 2>/dev/null && VM_MOVED=" vrxmod/"',
  "fi",
  "# before the folder, an install kept its files directly in $VM: move them in, once",
  `for n in ${FLAT_NAMES}; do`,
  '    [ -f $VM/vrxmod_$n ] && mv -f $VM/vrxmod_$n $VD/$n && VM_MOVED="$VM_MOVED $n"',
  "done",
  "rm -f $VM/vrxmod_rtsp.so  # Caddx's RTSP launcher of older installs: the agent serves RTSP now",
];

/** Logging part of the boot hook: RAM log folder, persistent event log (trimmed), boot number. */
export const HOOK_LOG = [
  `VL=${RAM_LOGS}`,
  "mkdir -p $VL",
  "VE=$VD/events.log  # internal flash: one line per boot + install / webcam crash events",
  "if [ -f $VE ] && [ $(wc -c <$VE) -gt 16384 ]; then tail -n 100 $VE >$VE.tmp && mv -f $VE.tmp $VE; fi",
  String.raw`VM_BOOT=$(sed -n 's/^boot \([0-9][0-9]*\) .*/\1/p' $VE 2>/dev/null | tail -n 1)`,
  "VM_BOOT=$((${VM_BOOT:-0} + 1))",
  `mods_log() { echo "[$(cut -d' ' -f1 /proc/uptime 2>/dev/null)] $*" >>$VL/boot.log; }`,
  'mods_log "boot $VM_BOOT: mods boot hook"',
  '[ -n "$VM_MOVED" ] && mods_log "moved an older install into $VD:$VM_MOVED" && echo "boot $VM_BOOT: moved an older install into $VD" >>$VE',
];

/** File-management part of the boot hook (tested on its own, after HOOK_DIR and HOOK_LOG). */
export const HOOK_INSTALL = [
  "rm -f $VM/librtsp_start.so $VM/libvrx_jpeg.so $VM/vrx_dhcpd $VM/fpv_gnd_run.sh.orig; rm -rf $VM/uvc  # old manual install",
  "# install files uploaded by the app, but only if the upload finished: the manifest is written last",
  "mods_staged_ok() {",
  "    grep -qx end $VM/mods_staged.lst 2>/dev/null || return 1",
  "    while read VM_N VM_S; do",
  '        [ "$VM_N" = end ] && return 0',
  '        [ -f "$VM/mods_new_$VM_N" ] || return 1',
  '        VM_Z=$(wc -c < "$VM/mods_new_$VM_N")',
  '        [ $VM_Z -eq "$VM_S" ] 2>/dev/null || return 1',
  "    done < $VM/mods_staged.lst",
  "    return 1",
  "}",
  'VM_X=; [ -f $VM/mods_staged.lst ] && VM_X=1; for f in $VM/mods_new_*; do [ -f "$f" ] && VM_X=1; done',
  "if mods_staged_ok; then",
  '    for f in $VM/mods_new_*; do [ -f "$f" ] && mv -f "$f" "$VD/${f#$VM/mods_new_}"; done',
  "    rm -f $VD/uvc_fault.txt $VD/vo_tap_fault.txt  # new files: the webcam and the frame tap get another chance",
  "    sync",
  '    mods_log "installed the uploaded files; safeguards reset"',
  '    echo "boot $VM_BOOT: installed the uploaded files; safeguards reset" >>$VE',
  'elif [ -n "$VM_X" ]; then',
  '    mods_log "discarded an incomplete upload; the installed files are kept"',
  '    echo "boot $VM_BOOT: discarded an incomplete upload" >>$VE',
  "fi",
  "rm -f $VM/mods_new_* $VM/mods_staged.lst  # installed, or an incomplete upload",
  "# the frame tap was called h264.so until 2026-11-25: keep the newer vo_tap.so, else rename the old one",
  "if [ -f $VD/h264.so ]; then if [ -f $VD/vo_tap.so ]; then rm -f $VD/h264.so; else mv -f $VD/h264.so $VD/vo_tap.so; fi; fi",
  "rm -f $VM/vrxmod_new_* $VM/vrxmod_staged.lst  # uploads under the names of older versions",
  "rm -f $VD/vo_tap_fault.tmp  # half of a frame-tap flag (power lost while writing it)",
  "# settings from the app (USB mode, webcam re-enable): uploaded next to the folder, moved in now",
  "# (vrxmod_set_*: the name used by older versions of the app; mods_set_* comes second, so it wins)",
  'for f in $VM/vrxmod_set_* $VM/mods_set_*; do [ -f "$f" ] || continue; VM_N=${f#$VM/vrxmod_set_}; VM_N=${VM_N#$VM/mods_set_}; mv -f "$f" "$VD/$VM_N" && mods_log "new setting: $VM_N"; done',
  "for f in $VD/agent $VD/dhcpd $VD/uvc_stream $VD/crashd; do if [ -f $f ] && [ ! -x $f ]; then chmod 755 $f; fi; done",
];

/** USB mode and the two crash safeguards: sets USB_MODE (the setting), USB_RUN (what runs this boot), VM_FAULT and VM_TAP. */
export const HOOK_MODE = [
  "USB_MODE=both",
  "if [ -f $VD/usb_mode.txt ]; then",
  "    m=$(grep -v '^#' $VD/usb_mode.txt | tr -cd 'a-zA-Z\\n' | tr 'A-Z' 'a-z' | grep -E '^(both|uvc|rtsp|off)$' | head -1)",
  '    [ -n "$m" ] && USB_MODE=$m',
  "fi",
  '[ "$USB_MODE" = uvc ] && USB_MODE=both  # "webcam only" of older versions: the network video costs nothing until watched',
  '# webcam crash safeguard: uvc_start.sh writes "disabled" when the streamer exits (USB is then down until',
  '# a power-cycle). Skip the webcam until the app re-enables it (writes "cleared") or a patch is installed.',
  "VM_FAULT=none",
  "if [ -f $VD/uvc_fault.txt ]; then",
  '    if [ "$(head -n 1 $VD/uvc_fault.txt)" = disabled ]; then VM_FAULT=disabled',
  '    else rm -f $VD/uvc_fault.txt; mods_log "webcam re-enabled by the app"; echo "boot $VM_BOOT: webcam re-enabled by the app" >>$VE; fi',
  "fi",
  "USB_RUN=$USB_MODE",
  "if [ $VM_FAULT = disabled ]; then",
  '    [ "$USB_MODE" = both ] && USB_RUN=rtsp',
  '    mods_log "webcam skipped: disabled by the crash safeguard (uvc_fault.txt)"',
  "fi",
  '# frame-tap crash safeguard: vo_tap.so writes "disabled" when ar_ldy_gnd crashes while it is loaded (the goggle',
  '# video is then gone until a power-cycle). Run as off (no preload: ar_ldy_gnd as stock) until the app re-enables it.',
  "VM_TAP=none",
  "if [ -f $VD/vo_tap_fault.txt ]; then",
  '    if [ "$(head -n 1 $VD/vo_tap_fault.txt)" = disabled ]; then VM_TAP=disabled',
  '    else rm -f $VD/vo_tap_fault.txt; mods_log "frame tap re-enabled by the app"; echo "boot $VM_BOOT: frame tap re-enabled by the app" >>$VE; fi',
  "fi",
  "if [ $VM_TAP = disabled ]; then",
  "    USB_RUN=off",
  '    mods_log "video skipped: frame tap disabled by the crash safeguard (vo_tap_fault.txt)"',
  "fi",
];

/** Crash collector: the kernel hands every crash dump to crashd (kernel settings in RAM, stock again without the mod). */
export const HOOK_CRASH = [
  "# crashes: the kernel streams every crash dump to the mod's crash collector crashd, which writes a report for the",
  "# mod's programs (and the frame-tap flag for ar_ldy_gnd with vo_tap.so) and the stock core file for all others.",
  "# Both settings live in RAM: \"core\" and 0 again at every power-on, so without the mod nothing changes.",
  "VK=/proc/sys/kernel",
  'if [ -x $VD/crashd ]; then echo 4 >$VK/core_pipe_limit && echo "|$VD/crashd %p %s %c" >$VK/core_pattern && mods_log "crash dumps go to crashd"; fi',
];

export const PATCH_PRE = [
  "# >>> mods: USB output mod (webcam / network video / DHCP). Remove with the Ascent VRX USB Mod app's Restore.",
  "VM=/usrdata/fpv",
  ...HOOK_DIR,
  ...HOOK_LOG,
  ...HOOK_INSTALL,
  ...HOOK_CRASH,
  "[ -x $VD/agent ] && setsid $VD/agent </dev/null >>$VL/agent.log 2>&1 &",
  "[ -x $VD/dhcpd ] && $VD/dhcpd usb0 </dev/null >>$VL/dhcpd.log 2>&1 &",
  ...HOOK_MODE,
  "# the frame tap with its video encoder (webcam, RTSP and Live video read it): idle until someone watches",
  'PRE=""',
  'case "$USB_RUN" in both|rtsp) [ -f $VD/vo_tap.so ] && PRE="$VD/vo_tap.so" ;; esac',
  String.raw`printf 'boot=%s\nusb_mode=%s\nusb_mode_run=%s\nuvc_fault=%s\ntap_fault=%s\npreload=%s\n' "$VM_BOOT" "$USB_MODE" "$USB_RUN" "$VM_FAULT" "$VM_TAP" "$PRE" >$VL/state`,
  'echo "boot $VM_BOOT mode=$USB_MODE run=$USB_RUN webcam_fault=$VM_FAULT tap_fault=$VM_TAP" >>$VE',
  'mods_log "usb_mode=$USB_MODE running=$USB_RUN LD_PRELOAD=$PRE"',
  'if [ -n "$PRE" ]; then export LD_PRELOAD="$PRE"; fi',
  "# <<< mods",
];

export const PATCH_POST = [
  "# >>> mods",
  "unset LD_PRELOAD",
  '[ "$USB_RUN" = both ] && [ -f $VD/uvc_start.sh ] && setsid sh $VD/uvc_start.sh </dev/null >/dev/null 2>&1 &',
  "# <<< mods",
];

export const RESTORE_PRE = [
  "# >>> mods restore (runs once at the next boot): remove the USB output mod, then put the stock script back",
  "VM=/usrdata/fpv",
  "if [ -f $VM/mods_stock_gnd_run.sh ]; then mv -f $VM/mods_stock_gnd_run.sh $VM/fpv_gnd_run.sh && chmod 755 $VM/fpv_gnd_run.sh; fi",
  ...CLEANUP_CMDS,
  "sync",
  "# <<< mods restore",
];

const AR_LDY_LINE = /^nice -n -2 \.\/ar_ldy_gnd .*&\s*$/;

function splitScript(data: Uint8Array): string[] {
  const text = scriptToText(data);
  if (text.includes("\r")) throw new Error("stock script has CRLF line endings");
  if (!text.startsWith("#!/bin/sh\n")) throw new Error("stock script does not start with #!/bin/sh");
  return text.split("\n");
}

export function patchedGndRun(stock: Uint8Array): Uint8Array {
  const lines = splitScript(stock);
  const idx = lines.map((l, i) => (AR_LDY_LINE.test(l) ? i : -1)).filter((i) => i >= 0);
  if (idx.length !== 1) throw new Error("Could not find the ar_ldy_gnd start line in the stock fpv_gnd_run.sh.");
  const i = idx[0];
  return textToBytes([...lines.slice(0, i), ...PATCH_PRE, lines[i], ...PATCH_POST, ...lines.slice(i + 1)].join("\n"));
}

export function restoreGndRun(stock: Uint8Array): Uint8Array {
  const lines = splitScript(stock);
  return textToBytes([lines[0], ...RESTORE_PRE, ...lines.slice(1)].join("\n"));
}

export function usbModeFile(mode: UsbMode): Uint8Array {
  return textToBytes(
    [
      "# VRX video output setting, written by the Ascent VRX USB Mod app (USB mode tab) and read at power-on.",
      "#",
      "#   both  - USB webcam (live video in a phone camera app) + network video: RTSP and the app's Live tab (default)",
      "#   rtsp  - network video only: RTSP and the Live tab; no webcam in USB (USB as stock: network + serial)",
      "#   off   - no video output (stock behaviour)",
      "#",
      "# Network and serial (Caddx updater, this app) are always available.",
      mode,
      "",
    ].join("\n"),
  );
}

/** Verifies the stock script extracted from the user's image against the known 18.21.10 hash. */
export async function verifyStock(s: StockScripts): Promise<void> {
  const h = await sha256Hex(s.gndRun);
  if (h !== STOCK.gndRun.sha256)
    throw new Error(`${STOCK.gndRun.imagePath} in this image does not match firmware ${SUPPORTED_VERSION} (SHA-256 ${h.slice(0, 12)}…). Only ${SUPPORTED_VERSION} is supported.`);
}

export interface PatchOptions { usbMode: UsbMode | null }

/** Our payload as staged uploads plus the manifest (needs no firmware image). */
function stagedSteps(): WriteStep[] {
  const staged = PAYLOAD_FILES.map((f) => ({ label: f.what, name: f.name, data: fromBase64(f.b64) }));
  const steps: WriteStep[] = staged.map((f) => ({
    label: f.label,
    path: `${STAGE_PREFIX}${f.name}`,
    data: f.data,
    kind: "added",
    installAs: `${MOD_DIR}/${f.name}`,
  }));
  // the manifest after all staged files: the hook installs nothing without a complete one
  steps.push({
    label: "Upload manifest (file names and sizes)",
    path: MANIFEST,
    data: manifestFile(staged.map((f) => ({ name: f.name, size: f.data.length }))),
    kind: "temp",
  });
  return steps;
}

const GND_PATCHED_LABEL = "Stock script + boot hook (two marked blocks around the ar_ldy_gnd start line)";

/** Patch changes one Caddx file, fpv_gnd_run.sh, plus the mod's own files. */
export function patchPlan(stock: StockScripts, opt: PatchOptions): WriteStep[] {
  const steps = stagedSteps();
  // the boot script after the payload: if anything above fails, the VRX still boots as before
  steps.push({ label: GND_PATCHED_LABEL, path: STOCK.gndRun.vrxPath, data: patchedGndRun(stock.gndRun), kind: "modified" });
  if (opt.usbMode) steps.push(usbModeStep(opt.usbMode));
  return steps;
}

const sized = (s: WriteStep): FileChange => ({ label: s.label, path: s.path, kind: s.kind, installAs: s.installAs, size: s.data.length });

/** Every file Patch can write, for the guide (no firmware image needed; boot script sizes depend on it). */
export function patchOverview(): FileChange[] {
  return [
    ...stagedSteps().map(sized),
    { label: GND_PATCHED_LABEL, path: STOCK.gndRun.vrxPath, kind: "modified" },
    { ...sized(usbModeStep("both")), label: "USB mode setting, only if you choose a USB mode", size: undefined },
    ...RUNTIME_FILES,
  ];
}

export function usbModeStep(mode: UsbMode): WriteStep {
  return { label: `USB mode setting: ${mode}`, path: `${SETTING_PREFIX}usb_mode.txt`, data: usbModeFile(mode), kind: "added", installAs: USB_MODE_FILE };
}

const RESTORE_FILES: FileChange[] = [
  { label: "Stock copy of fpv_gnd_run.sh, moved into place at the next power-on", path: `${FPV}/mods_stock_gnd_run.sh`, kind: "temp" },
  { label: "One-time cleanup + stock script", path: STOCK.gndRun.vrxPath, kind: "modified" },
];

export function restorePlan(stock: StockScripts): WriteStep[] {
  const data = [stock.gndRun, restoreGndRun(stock.gndRun)];
  return RESTORE_FILES.map((f, i) => ({ ...f, data: data[i] }));
}

/** Every file Restore writes, for the guide. */
export const restoreOverview = (): FileChange[] => RESTORE_FILES;

/** Files the installed mod creates on the VRX while it runs (not uploaded by the app). */
export const RUNTIME_FILES: FileChange[] = [
  { label: "Event log: one line per boot, installs and crashes (kept under 16 KB)", path: EVENTS_LOG, kind: "runtime" },
  { label: "Webcam safeguard flag: only after a webcam crash", path: UVC_FAULT_FILE, kind: "runtime" },
  { label: "Frame-tap safeguard flag: only after a crash of the video app while the frame tap was loaded", path: TAP_FAULT_FILE, kind: "runtime" },
  { label: "Crash reports of the crash collector: the latest per program, only after a crash (about 4 KB each)", path: `${MOD_DIR}/crash/*.txt`, kind: "runtime" },
  { label: "Crash dump settings of the kernel, set at every boot to hand dumps to crashd (RAM: stock again at power-on without the mod)", path: "/proc/sys/kernel/core_pattern, core_pipe_limit", kind: "runtime" },
  { label: "Logs of the boot hook, agent (with RTSP), webcam, encoder and DHCP, in RAM (gone at power-off; each kept under 96 KB)", path: `${RAM_LOGS}/*.log`, kind: "runtime" },
  { label: "Access token of the network server, new at every boot (RAM)", path: `${RAM_LOGS}/token`, kind: "runtime" },
];

/** Overwrites the safeguard flag with "cleared": the boot hook deletes it and starts the webcam again. */
export function reenableWebcamStep(): WriteStep {
  return {
    label: "Webcam safeguard: cleared (deleted at the next power-on)",
    path: `${SETTING_PREFIX}uvc_fault.txt`,
    installAs: UVC_FAULT_FILE,
    kind: "temp",
    data: textToBytes("cleared\n# Written by the Ascent VRX USB Mod app (Re-enable webcam). The boot hook deletes this file at the next power-on and starts the webcam again.\n"),
  };
}

/** Overwrites the frame-tap safeguard flag with "cleared": the boot hook deletes it and loads the frame tap again. */
export function reenableTapStep(): WriteStep {
  return {
    label: "Frame-tap safeguard: cleared (deleted at the next power-on)",
    path: `${SETTING_PREFIX}vo_tap_fault.txt`,
    installAs: TAP_FAULT_FILE,
    kind: "temp",
    data: textToBytes("cleared\n# Written by the Ascent VRX USB Mod app (Re-enable video output). The boot hook deletes this file at the next power-on and loads the frame tap again.\n"),
  };
}

/** What the Status tab writes, for the guide. */
export const statusOverview = (): FileChange[] => [
  { label: "Status request (RAM): deleted by the agent when it answers, gone at power-off anyway", path: AGENT_REQUEST, kind: "temp" },
  { ...sized(reenableWebcamStep()), label: "Re-enable webcam only: replaces the safeguard flag with “cleared”, which is deleted at the next power-on" },
  { ...sized(reenableTapStep()), label: "Re-enable video output only: replaces the frame-tap safeguard flag with “cleared”, deleted at the next power-on" },
];

export const STATUS_BOOT_ACTIONS: BootActions = {
  nextBoot: [
    "After Re-enable webcam: deletes the flag and starts the webcam again (in Webcam + network video).",
    "After Re-enable video output: deletes the flag and loads the frame tap into the video app again (USB mode as set).",
  ],
  everyBoot: ["Nothing extra: the agent runs as part of the patch."],
};

/** The file USB mode writes, for the guide. */
export const usbModeOverview = (): FileChange[] => [{ ...sized(usbModeStep("both")), label: "USB mode setting", size: undefined }];
