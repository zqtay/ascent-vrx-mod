// What the app writes to the VRX. Everything is plain file uploads over the updater protocol.
//
// The updater can only create/overwrite files (no delete, no mkdir, no chmod), and a new file is
// not executable. So:
//  * our files are uploaded flat into /usrdata/fpv as vrxmod_new_<name> (staging names), then a
//    manifest (vrxmod_staged.lst: "<name> <size>" per file, then "end");
//  * the boot hook in fpv_gnd_run.sh renames them into place (vrxmod_<name>) at the next boot,
//    before anything uses them, and sets the exec bits. A re-patch therefore never overwrites a
//    library or script that is currently running;
//  * the hook installs only if the manifest is complete and every staged file has its listed size.
//    Otherwise (upload interrupted) it deletes the staged files and keeps the installed version;
//  * restore writes a one-time cleanup version of fpv_gnd_run.sh that deletes our files at the
//    next boot and then replaces itself with the stock script.
//
// The stock scripts come from the user's own firmware image and are verified by SHA-256, so the
// app ships no Caddx code.

import { fromBase64, scriptToText, sha256Hex, textToBytes } from "./bytes";
import { PAYLOAD_FILES } from "./payload.gen";

export const FPV = "/usrdata/fpv";
/** USB mode setting, in internal flash next to the mod (Restore's vrxmod_* cleanup removes it). */
export const USB_MODE_FILE = "/usrdata/fpv/vrxmod_usb_mode.txt";
/** Webcam crash safeguard: first line "disabled" = the boot hook skips the webcam. Written by the webcam start script. */
export const UVC_FAULT_FILE = "/usrdata/fpv/vrxmod_uvc_fault.txt";
/** Persistent event log of the mod (one line per boot, installs, webcam crashes), kept under 16 KB. */
export const EVENTS_LOG = "/usrdata/fpv/vrxmod_events.log";
/** RAM folder of the mod's logs (gone at power-off). */
export const RAM_LOGS = "/tmp/vrxmod";
/** Request file for the status agent (RAM; the agent deletes it). */
export const AGENT_REQUEST = "/tmp/vrxmod_req";
export const SUPPORTED_VERSION = "18.21.10";

/** The two stock scripts we modify, as found in firmware 18.21.10. */
export const STOCK = {
  gndRun: {
    imagePath: "fpv/fpv_gnd_run.sh",
    vrxPath: `${FPV}/fpv_gnd_run.sh`,
    sha256: "84775bf56f2a4430e6bc813e41c48709418cf4530c7813e2163a1da772fedfe6",
  },
  syncCfg: {
    imagePath: "fpv/fpv_sync_mp_cfg.sh",
    vrxPath: `${FPV}/fpv_sync_mp_cfg.sh`,
    sha256: "1d6427d013cb5b6e38c75af5ddbbd6fde001cb84c11f9a81aad322751f7a3755",
  },
} as const;

export interface StockScripts { gndRun: Uint8Array; syncCfg: Uint8Array }

export type UsbMode = "both" | "uvc" | "rtsp" | "off";
export const USB_MODES: { mode: UsbMode; title: string; detail: string }[] = [
  { mode: "both", title: "Webcam + RTSP", detail: "Default." },
  { mode: "uvc", title: "Webcam only", detail: "Phone camera app. DVR keeps recording." },
  { mode: "rtsp", title: "RTSP only", detail: "VLC on a PC. DVR pauses while watched." },
  { mode: "off", title: "Off", detail: "No video over USB." },
];

/**
 * A file an action writes, for disclosure in the UI. `kind`:
 *  modified = replaces an existing stock file; added = new file (installed at `installAs` at the
 *  next boot when staged); temp = removed at the next boot; runtime = created by the mod while it runs.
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
      "Checks the manifest. If every file arrived complete, renames the 6 staged files into place; otherwise discards them and keeps the current version.",
      "Makes vrxmod_agent, vrxmod_dhcpd and vrxmod_uvc_stream executable.",
      "After an install: clears the webcam crash safeguard, so the webcam gets another chance.",
      "Deletes the manifest and any leftover staged files.",
      `Deletes an older manual install of this mod if present (${OLD_INSTALL}).`,
    ],
    everyBoot: [
      `Writes logs to ${RAM_LOGS} (RAM), plus one line per boot to vrxmod_events.log (internal flash, kept under 16 KB).`,
      "Starts the status agent, which answers this app's Status tab over the serial port, and the DHCP server on the USB network.",
      "Reads the USB mode setting (default: Webcam + RTSP).",
      "Skips the webcam if the crash safeguard disabled it (Webcam + RTSP then runs as RTSP only).",
      "Loads the RTSP and/or webcam library into the Caddx video app (ar_ldy_gnd), depending on the USB mode.",
      "Starts the webcam streamer (Webcam modes only). If the streamer ever exits, it writes vrxmod_uvc_fault.txt so the next boot skips the webcam.",
      "Starts the telnet shell on port 23 (only if Telnet was ticked).",
    ],
  };
}

export const RESTORE_BOOT_ACTIONS: BootActions = {
  nextBoot: [
    "Moves the stock copy over fpv_gnd_run.sh, so the cleanup runs only once.",
    `Deletes every /usrdata/fpv/vrxmod_* file (including the USB mode setting, the event log and the safeguard flag) and any older manual install (${OLD_INSTALL}).`,
  ],
  everyBoot: ["Nothing: both boot scripts are stock again."],
};

export const USB_MODE_BOOT_ACTIONS: BootActions = {
  nextBoot: [],
  everyBoot: [
    "The boot hook of a patched VRX reads the setting and starts the webcam and/or RTSP accordingly (no setting: Webcam + RTSP).",
    "Stock firmware ignores the file, and Restore deletes it.",
  ],
};

/** Files we may leave on the VRX: current names, staging names, and the old manual install. */
const CLEANUP_CMDS = [
  "rm -f $VM/vrxmod_* $VM/librtsp_start.so $VM/libvrx_jpeg.so $VM/vrx_dhcpd $VM/fpv_gnd_run.sh.orig",
  "rm -rf $VM/uvc",
];

export const MANIFEST = `${FPV}/vrxmod_staged.lst`;

/** Manifest written after the staged files: one "<name> <size>" line per file, then "end". */
export function manifestFile(files: { name: string; size: number }[]): Uint8Array {
  return textToBytes([...files.map((f) => `${f.name} ${f.size}`), "end", ""].join("\n"));
}

/** Logging part of the boot hook: RAM log folder, persistent event log (trimmed), boot number. */
export const HOOK_LOG = [
  `VL=${RAM_LOGS}`,
  "mkdir -p $VL",
  "VE=$VM/vrxmod_events.log  # internal flash: one line per boot + install / webcam crash events",
  "if [ -f $VE ] && [ $(wc -c <$VE) -gt 16384 ]; then tail -n 100 $VE >$VE.tmp && mv -f $VE.tmp $VE; fi",
  String.raw`VM_BOOT=$(sed -n 's/^boot \([0-9][0-9]*\) .*/\1/p' $VE 2>/dev/null | tail -n 1)`,
  "VM_BOOT=$((${VM_BOOT:-0} + 1))",
  `vrxmod_log() { echo "[$(cut -d' ' -f1 /proc/uptime 2>/dev/null)] $*" >>$VL/boot.log; }`,
  'vrxmod_log "boot $VM_BOOT: vrxmod boot hook"',
];

/** File-management part of the boot hook (tested on its own, after HOOK_LOG). */
export const HOOK_INSTALL = [
  "rm -f $VM/librtsp_start.so $VM/libvrx_jpeg.so $VM/vrx_dhcpd $VM/fpv_gnd_run.sh.orig; rm -rf $VM/uvc  # old manual install",
  "# install files uploaded by the app, but only if the upload finished: the manifest is written last",
  "vrxmod_staged_ok() {",
  "    grep -qx end $VM/vrxmod_staged.lst 2>/dev/null || return 1",
  "    while read VM_N VM_S; do",
  '        [ "$VM_N" = end ] && return 0',
  '        [ -f "$VM/vrxmod_new_$VM_N" ] || return 1',
  '        VM_Z=$(wc -c < "$VM/vrxmod_new_$VM_N")',
  '        [ $VM_Z -eq "$VM_S" ] 2>/dev/null || return 1',
  "    done < $VM/vrxmod_staged.lst",
  "    return 1",
  "}",
  'VM_X=; [ -f $VM/vrxmod_staged.lst ] && VM_X=1; for f in $VM/vrxmod_new_*; do [ -f "$f" ] && VM_X=1; done',
  "if vrxmod_staged_ok; then",
  '    for f in $VM/vrxmod_new_*; do [ -f "$f" ] && mv -f "$f" "$VM/vrxmod_${f#$VM/vrxmod_new_}"; done',
  "    rm -f $VM/vrxmod_uvc_fault.txt  # new files: the webcam gets another chance",
  "    sync",
  '    vrxmod_log "installed the uploaded files; webcam safeguard reset"',
  '    echo "boot $VM_BOOT: installed the uploaded files; webcam safeguard reset" >>$VE',
  'elif [ -n "$VM_X" ]; then',
  '    vrxmod_log "discarded an incomplete upload; the installed files are kept"',
  '    echo "boot $VM_BOOT: discarded an incomplete upload" >>$VE',
  "fi",
  "rm -f $VM/vrxmod_new_* $VM/vrxmod_staged.lst  # installed, or an incomplete upload",
  "for f in $VM/vrxmod_agent $VM/vrxmod_dhcpd $VM/vrxmod_uvc_stream; do [ -f $f ] && [ ! -x $f ] && chmod 755 $f; done",
];

/** USB mode and the webcam crash safeguard: sets USB_MODE (the setting) and USB_RUN (what runs this boot). */
export const HOOK_MODE = [
  "USB_MODE=both",
  "if [ -f $VM/vrxmod_usb_mode.txt ]; then",
  "    m=$(grep -v '^#' $VM/vrxmod_usb_mode.txt | tr -cd 'a-zA-Z\\n' | tr 'A-Z' 'a-z' | grep -E '^(both|uvc|rtsp|off)$' | head -1)",
  '    [ -n "$m" ] && USB_MODE=$m',
  "fi",
  '# webcam crash safeguard: vrxmod_uvc_start.sh writes "disabled" when the streamer exits (USB is then down until',
  '# a power-cycle). Skip the webcam until the app re-enables it (writes "cleared") or a patch is installed.',
  "VM_FAULT=none",
  "if [ -f $VM/vrxmod_uvc_fault.txt ]; then",
  '    if [ "$(head -n 1 $VM/vrxmod_uvc_fault.txt)" = disabled ]; then VM_FAULT=disabled',
  '    else rm -f $VM/vrxmod_uvc_fault.txt; vrxmod_log "webcam re-enabled by the app"; echo "boot $VM_BOOT: webcam re-enabled by the app" >>$VE; fi',
  "fi",
  "USB_RUN=$USB_MODE",
  "if [ $VM_FAULT = disabled ]; then",
  '    case "$USB_MODE" in both) USB_RUN=rtsp ;; uvc) USB_RUN=off ;; esac',
  '    vrxmod_log "webcam skipped: disabled by the crash safeguard (vrxmod_uvc_fault.txt)"',
  "fi",
];

export const PATCH_PRE = [
  "# >>> vrxmod: USB output mod (webcam / RTSP / DHCP). Remove with the Ascent VRX USB Mod app's Restore.",
  "VM=/usrdata/fpv",
  ...HOOK_LOG,
  ...HOOK_INSTALL,
  "[ -x $VM/vrxmod_agent ] && setsid $VM/vrxmod_agent </dev/null >>$VL/agent.log 2>&1 &",
  "[ -x $VM/vrxmod_dhcpd ] && $VM/vrxmod_dhcpd usb0 </dev/null >>$VL/dhcpd.log 2>&1 &",
  ...HOOK_MODE,
  'PRE=""',
  'case "$USB_RUN" in both|rtsp) [ -f $VM/vrxmod_rtsp.so ] && PRE="$VM/vrxmod_rtsp.so" ;; esac',
  'case "$USB_RUN" in both|uvc) [ -f $VM/vrxmod_h264.so ] && PRE="$PRE $VM/vrxmod_h264.so" ;; esac',
  String.raw`printf 'boot=%s\nusb_mode=%s\nusb_mode_run=%s\nuvc_fault=%s\npreload=%s\n' "$VM_BOOT" "$USB_MODE" "$USB_RUN" "$VM_FAULT" "$PRE" >$VL/state`,
  'echo "boot $VM_BOOT mode=$USB_MODE run=$USB_RUN webcam_fault=$VM_FAULT" >>$VE',
  'vrxmod_log "usb_mode=$USB_MODE running=$USB_RUN LD_PRELOAD=$PRE"',
  '[ -n "$PRE" ] && export LD_PRELOAD="$PRE"',
  "# <<< vrxmod",
];

export const PATCH_POST = [
  "# >>> vrxmod",
  "unset LD_PRELOAD",
  'case "$USB_RUN" in both|uvc) [ -f $VM/vrxmod_uvc_start.sh ] && setsid sh $VM/vrxmod_uvc_start.sh </dev/null >/dev/null 2>&1 & ;; esac',
  "# <<< vrxmod",
];

export const RESTORE_PRE = [
  "# >>> vrxmod restore (runs once at the next boot): remove the USB output mod, then put the stock script back",
  "VM=/usrdata/fpv",
  "if [ -f $VM/vrxmod_stock_gnd_run.sh ]; then mv -f $VM/vrxmod_stock_gnd_run.sh $VM/fpv_gnd_run.sh && chmod 755 $VM/fpv_gnd_run.sh; fi",
  ...CLEANUP_CMDS,
  "sync",
  "# <<< vrxmod restore",
];

export const TELNET_LINES = [
  "# >>> vrxmod: telnet root shell on port 23 (USB network 192.168.3.102)",
  "/usr/sbin/telnetd -p 23 -l /bin/sh </dev/null >/dev/null 2>&1 &",
  "# <<< vrxmod",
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

export function syncCfgWithTelnet(stock: Uint8Array): Uint8Array {
  const lines = splitScript(stock);
  return textToBytes([lines[0], ...TELNET_LINES, ...lines.slice(1)].join("\n"));
}

export function usbModeFile(mode: UsbMode): Uint8Array {
  return textToBytes(
    [
      "# VRX USB output setting, written by the Ascent VRX USB Mod app (USB mode tab) and read at power-on.",
      "#",
      "#   both  - USB webcam (live video in a phone camera app) + RTSP network stream (default)",
      "#   uvc   - USB webcam only",
      "#   rtsp  - RTSP network stream only (USB as stock: network + serial)",
      "#   off   - neither (stock behaviour)",
      "#",
      "# Network and serial (Caddx updater, this app) are always available.",
      mode,
      "",
    ].join("\n"),
  );
}

/** Verifies the stock scripts extracted from the user's image against the known 18.21.10 hashes. */
export async function verifyStock(s: StockScripts): Promise<void> {
  for (const [key, data] of [["gndRun", s.gndRun], ["syncCfg", s.syncCfg]] as const) {
    const h = await sha256Hex(data);
    if (h !== STOCK[key].sha256)
      throw new Error(`${STOCK[key].imagePath} in this image does not match firmware ${SUPPORTED_VERSION} (SHA-256 ${h.slice(0, 12)}…). Only ${SUPPORTED_VERSION} is supported.`);
  }
}

export interface PatchOptions { telnet: boolean; usbMode: UsbMode | null }

/** Our payload as staged uploads plus the manifest (needs no firmware image). */
function stagedSteps(): WriteStep[] {
  const staged = PAYLOAD_FILES.map((f) => ({ label: f.what, name: f.name.replace(/^vrxmod_/, ""), data: fromBase64(f.b64) }));
  const steps: WriteStep[] = staged.map((f) => ({
    label: f.label,
    path: `${FPV}/vrxmod_new_${f.name}`,
    data: f.data,
    kind: "added",
    installAs: `${FPV}/vrxmod_${f.name}`,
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
const SYNC_TELNET_LABEL = "Stock script + 3 lines that start telnet";
const SYNC_STOCK_LABEL = "Rewritten with the stock content: no change on a stock VRX, removes telnet if present";

export function patchPlan(stock: StockScripts, opt: PatchOptions): WriteStep[] {
  const steps = stagedSteps();
  // boot scripts last: if anything above fails, the VRX still boots as before
  steps.push({ label: GND_PATCHED_LABEL, path: STOCK.gndRun.vrxPath, data: patchedGndRun(stock.gndRun), kind: "modified" });
  steps.push({
    label: opt.telnet ? SYNC_TELNET_LABEL : SYNC_STOCK_LABEL,
    path: STOCK.syncCfg.vrxPath,
    data: opt.telnet ? syncCfgWithTelnet(stock.syncCfg) : stock.syncCfg,
    kind: "modified",
  });
  if (opt.usbMode) steps.push(usbModeStep(opt.usbMode));
  return steps;
}

const sized = (s: WriteStep): FileChange => ({ label: s.label, path: s.path, kind: s.kind, installAs: s.installAs, size: s.data.length });

/** Every file Patch can write, for the guide (no firmware image needed; boot script sizes depend on it). */
export function patchOverview(): FileChange[] {
  return [
    ...stagedSteps().map(sized),
    { label: GND_PATCHED_LABEL, path: STOCK.gndRun.vrxPath, kind: "modified" },
    { label: `${SYNC_TELNET_LABEL} if Telnet is ticked; otherwise rewritten with the stock content (removes telnet if present)`, path: STOCK.syncCfg.vrxPath, kind: "modified" },
    { label: "USB mode setting, only if you choose a USB mode", path: USB_MODE_FILE, kind: "added" },
    ...RUNTIME_FILES,
  ];
}

export function usbModeStep(mode: UsbMode): WriteStep {
  return { label: `USB mode setting: ${mode}`, path: USB_MODE_FILE, data: usbModeFile(mode), kind: "added" };
}

const RESTORE_FILES: FileChange[] = [
  { label: "Stock copy of fpv_gnd_run.sh, moved into place at the next power-on", path: `${FPV}/vrxmod_stock_gnd_run.sh`, kind: "temp" },
  { label: "One-time cleanup + stock script", path: STOCK.gndRun.vrxPath, kind: "modified" },
  { label: "Stock content (removes telnet if present)", path: STOCK.syncCfg.vrxPath, kind: "modified" },
];

export function restorePlan(stock: StockScripts): WriteStep[] {
  const data = [stock.gndRun, restoreGndRun(stock.gndRun), stock.syncCfg];
  return RESTORE_FILES.map((f, i) => ({ ...f, data: data[i] }));
}

/** Every file Restore writes, for the guide. */
export const restoreOverview = (): FileChange[] => RESTORE_FILES;

/** Files the installed mod creates on the VRX while it runs (not uploaded by the app). */
export const RUNTIME_FILES: FileChange[] = [
  { label: "Event log: one line per boot, installs and webcam crashes (kept under 16 KB)", path: EVENTS_LOG, kind: "runtime" },
  { label: "Webcam safeguard flag: only after a webcam crash", path: UVC_FAULT_FILE, kind: "runtime" },
  { label: "Logs of the boot hook, agent, webcam, encoder, RTSP and DHCP, in RAM (gone at power-off; each kept under 96 KB)", path: `${RAM_LOGS}/*.log`, kind: "runtime" },
];

/** Overwrites the safeguard flag with "cleared": the boot hook deletes it and starts the webcam again. */
export function reenableWebcamStep(): WriteStep {
  return {
    label: "Webcam safeguard: cleared (deleted at the next power-on)",
    path: UVC_FAULT_FILE,
    kind: "temp",
    data: textToBytes("cleared\n# Written by the Ascent VRX USB Mod app (Re-enable webcam). The boot hook deletes this file at the next power-on and starts the webcam again.\n"),
  };
}

/** What the Status tab writes, for the guide. */
export const statusOverview = (): FileChange[] => [
  { label: "Status request (RAM): deleted by the agent when it answers, gone at power-off anyway", path: AGENT_REQUEST, kind: "temp" },
  { ...sized(reenableWebcamStep()), label: "Re-enable webcam only: overwrites the safeguard flag with “cleared”; deleted at the next power-on" },
];

export const STATUS_BOOT_ACTIONS: BootActions = {
  nextBoot: ["After Re-enable webcam: deletes the flag and starts the webcam again (in a Webcam USB mode)."],
  everyBoot: ["Nothing extra: the agent runs as part of the patch."],
};

/** The file USB mode writes, for the guide. */
export const usbModeOverview = (): FileChange[] => [{ ...sized(usbModeStep("both")), label: "USB mode setting", size: undefined }];
