// What the app writes to the VRX. Everything is plain file uploads over the updater protocol.
//
// The mod lives in its own folder, /usrdata/fpv/mods (MOD_DIR). But the updater can only
// create/overwrite files (no mkdir, delete, rename or chmod), and a new file is not executable. So:
//  * every upload goes flat into /usrdata/fpv, which always exists, under a staging name:
//      mods_new_<name>  payload files, followed by a manifest (mods_staged.lst: "<name> <size>"
//                       per file, then "end");
//      mods_set_<name>  settings (fan, safeguard re-enable);
//  * the boot hook in fpv_gnd_run.sh creates the folder and moves them in at the next boot, before
//    anything uses them, and sets the exec bits. A re-patch therefore never overwrites a library or
//    program that is currently running;
//  * payload files are installed only if the manifest is complete and every file has its listed
//    size. Otherwise (upload interrupted) the hook deletes them and keeps the installed version;
//  * restore writes a one-time cleanup version of fpv_gnd_run.sh that deletes the folder and any
//    uploads left over at the next boot and then replaces itself with the stock script.
//  * the boot hook's text is in mods/hook/ (see hookSections below).
//
// The stock scripts come from the user's own firmware image and are verified by SHA-256, so the
// app ships no Caddx code.

import { fromBase64, scriptToText, sha256Hex, textToBytes } from "./bytes";
import { HOOK_TEXT, PAYLOAD_FILES } from "./payload.gen";
import { ALL_COMPONENTS, componentFiles, withRequirements, type ComponentId } from "./components";

export const FPV = "/usrdata/fpv";
/** The mod's folder in internal flash (created by the boot hook). */
export const MOD_DIR = `${FPV}/mods`;
/** Fan controller setting (optional): the curve, or "off"; no file = off. Read by mods/fan_ctl.sh. */
export const FAN_CURVE_FILE = `${MOD_DIR}/fan_curve.txt`;
/** Webcam crash safeguard: first line "disabled" = the boot hook skips the webcam. Written by the webcam start script. */
export const UVC_FAULT_FILE = `${MOD_DIR}/uvc_fault.txt`;
/** Frame-tap crash safeguard: first line "disabled" = the boot hook starts ar_ldy_gnd without vo_tap.so (no video).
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
/** Request file for statusd (RAM; statusd deletes it). */
export const STATUSD_REQUEST = "/tmp/mods/req/status";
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

export function patchBootActions(): BootActions {
  return {
    nextBoot: [
      `Creates the folder ${MOD_DIR} if needed.`,
      "Checks the manifest. If every file arrived complete, moves the uploaded files into the folder, and deletes the program files of parts you left out (and the agent of earlier patches); otherwise discards the upload and keeps the current version.",
      "Makes statusd, rtspd, remoted, dhcpd, uvc_stream and crashd executable.",
      "After an install: clears both crash safeguards (webcam and frame tap), so they get another chance, and deletes the agent of earlier patches (now statusd, rtspd and remoted).",
      "Deletes the manifest, any leftover uploads, and half-written files of a power loss.",
    ],
    everyBoot: [
      `Writes logs to ${RAM_LOGS} (RAM), plus one line per boot to mods/events.log (internal flash, kept under 16 KB).`,
      "Hands crash dumps to the mod's crash collector (crashd): a crash of one of the mod's programs, or of the video app with the frame tap loaded, gives a short crash report in mods/crash/ instead of a core dump in flash; every other program's crash still gives its stock core file.",
      "Starts the daemons: statusd (status over the serial port), rtspd (RTSP for VLC) and remoted (the Video and Terminal tabs), and the DHCP server on the USB network.",
      "Starts the fan controller if it's switched on (mods/fan_curve.txt, set in the Fan tab): the fan speed follows the chip temperature along a curve instead of the stock 100 %. Off, or no setting: the stock fan.",
      "Runs what's installed: there's no setting for it, the parts you chose in Patch decide.",
      "Loads the frame tap (vo_tap.so: passes each displayed frame on and encodes a copy) into the Caddx video app (ar_ldy_gnd) if video capture is installed, with the crash collector, and something shows its video (the webcam, RTSP or the Video tab). If the video app crashes while it is loaded, the crash collector writes mods/vo_tap_fault.txt, and the next boots run the video app without it, exactly as stock, until you re-enable it.",
      "Starts the webcam streamer if the webcam is installed and the frame tap runs. If the streamer ever exits, it writes mods/uvc_fault.txt, and the next boots skip the webcam until you re-enable it.",
      "Deletes the USB mode setting of earlier versions (mods/usb_mode.txt), which nothing reads any more.",
    ],
  };
}

export const RESTORE_BOOT_ACTIONS: BootActions = {
  nextBoot: [
    "Moves the stock copy over fpv_gnd_run.sh, so the cleanup runs only once.",
    `Deletes the folder ${MOD_DIR} (including the settings, the event log, the safeguard flags and the crash reports) and any mods_* uploads left in ${FPV}.`,
  ],
  everyBoot: ["Nothing: fpv_gnd_run.sh is stock again."],
};

/** Manifest written after the staged files: one "<name> <size>" line per file, then "end". */
export function manifestFile(files: { name: string; size: number }[]): Uint8Array {
  return textToBytes([...files.map((f) => `${f.name} ${f.size}`), "end", ""].join("\n"));
}

/**
 * The boot hook's text is kept as shell files in mods/hook/ (hook_pre.sh, hook_post.sh, restore.sh), bundled as text
 * by scripts/gen-payload.mjs. A line "#@ section <name>" starts a part; the header above the first one and the
 * marker lines themselves are not shipped. The parts are also run on their own by the tests.
 */
export function hookSections(text: string): Map<string, string[]> {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const out = new Map<string, string[]>();
  let cur: string[] | null = null;
  for (const l of lines) {
    const m = l.match(/^#@ section (\w+)\s*$/);
    if (m) {
      if (out.has(m[1])) throw new Error(`boot hook: section ${m[1]} appears twice`);
      cur = [];
      out.set(m[1], cur);
    } else if (cur) cur.push(l);
  }
  return out;
}

function sections(text: string, file: string, order: string[]): Map<string, string[]> {
  const m = hookSections(text);
  if ([...m.keys()].join() !== order.join()) throw new Error(`mods/hook/${file}: sections ${[...m.keys()].join()}, expected ${order.join()}`);
  return m;
}

/** Order of the parts of hook_pre.sh (inserted before the ar_ldy_gnd start line). */
export const HOOK_PRE_SECTIONS = ["head", "dir", "log", "install", "crash", "programs", "video", "preload"];
const PRE = sections(HOOK_TEXT.pre, "hook_pre.sh", HOOK_PRE_SECTIONS);

/** The mod's folder. Sets VD. */
export const HOOK_DIR = PRE.get("dir")!;
/** RAM log folder, persistent event log (trimmed), boot number. */
export const HOOK_LOG = PRE.get("log")!;
/** File management: install the uploaded files, settings, exec bits (tested on its own, after HOOK_DIR and HOOK_LOG). */
export const HOOK_INSTALL = PRE.get("install")!;
/** Crash collector: the kernel hands every crash dump to crashd (kernel settings in RAM, stock again without the mod). */
export const HOOK_CRASH = PRE.get("crash")!;
/** What runs, from the installed parts and the two crash safeguards: sets VIDEO and WEBCAM (on/off), VM_FAULT and VM_TAP. */
export const HOOK_VIDEO = PRE.get("video")!;

export const PATCH_PRE = HOOK_PRE_SECTIONS.flatMap((n) => PRE.get(n)!);
export const PATCH_POST = sections(HOOK_TEXT.post, "hook_post.sh", ["post"]).get("post")!;
export const RESTORE_PRE = sections(HOOK_TEXT.restore, "restore.sh", ["restore"]).get("restore")!;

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

/** Verifies the stock script extracted from the user's image against the known 18.21.10 hash. */
export async function verifyStock(s: StockScripts): Promise<void> {
  const h = await sha256Hex(s.gndRun);
  if (h !== STOCK.gndRun.sha256)
    throw new Error(`${STOCK.gndRun.imagePath} in this image does not match firmware ${SUPPORTED_VERSION} (SHA-256 ${h.slice(0, 12)}…). Only ${SUPPORTED_VERSION} is supported.`);
}

/** One point of the fan curve: at c degC, pct percent (linear in between). */
export interface FanPoint { c: number; pct: number }
/** The fan controller's setting: off (stock: GlassesUI runs the fan at 100 %), or on with a curve. */
export type FanSetting = { on: false } | { on: true; curve: FanPoint[] };

/** Conservative default curve: about 84 % at the 59 degC measured at idle, full speed from 68 degC. */
export const DEFAULT_FAN_CURVE: FanPoint[] = [
  { c: 45, pct: 60 },
  { c: 55, pct: 75 },
  { c: 62, pct: 90 },
  { c: 68, pct: 100 },
];
/** Built into fan_ctl.sh: never slower than this; 100 % at or above FAN_HOT_C, and when the temperature can't be read. */
export const FAN_MIN_PCT = 40;
export const FAN_HOT_C = 80;

/** Why a curve can't be used, or null. */
export function fanCurveError(curve: FanPoint[]): string | null {
  if (curve.length < 2 || curve.length > 8) return "Use 2 to 8 points.";
  for (let i = 0; i < curve.length; i++) {
    const { c, pct } = curve[i];
    if (!Number.isInteger(c) || c < 20 || c > 90) return `Point ${i + 1}: the temperature must be a whole number from 20 to 90 °C.`;
    if (!Number.isInteger(pct) || pct < FAN_MIN_PCT || pct > 100) return `Point ${i + 1}: the speed must be a whole number from ${FAN_MIN_PCT} to 100 %.`;
    if (i > 0 && c <= curve[i - 1].c) return `Point ${i + 1}: temperatures must rise from point to point.`;
    if (i > 0 && pct < curve[i - 1].pct) return `Point ${i + 1}: the speed must not drop as the temperature rises.`;
  }
  return null;
}

/** Fan speed for a temperature, as fan_ctl.sh computes it (for the preview). */
export function fanPctAt(curve: FanPoint[], c: number): number {
  if (c >= FAN_HOT_C || curve.length === 0) return 100;
  let p = curve[curve.length - 1].pct;
  if (c <= curve[0].c) p = curve[0].pct;
  else
    for (let i = 0; i < curve.length - 1; i++)
      if (c >= curve[i].c && c <= curve[i + 1].c) {
        p = curve[i].pct + ((curve[i + 1].pct - curve[i].pct) * (c - curve[i].c)) / (curve[i + 1].c - curve[i].c);
        break;
      }
  return Math.min(100, Math.max(FAN_MIN_PCT, Math.round(p)));
}

export function fanCurveFile(s: FanSetting): Uint8Array {
  if (s.on && fanCurveError(s.curve)) throw new Error(`fan curve: ${fanCurveError(s.curve)}`);
  return textToBytes(
    [
      "# Fan controller setting, written by the Ascent VRX Mod app (Fan tab) and read by mods/fan_ctl.sh.",
      "#",
      '#   "off"                 the fan is left to the stock firmware (always 100 %)',
      '#   lines "<degC> <pct>"  the fan speed follows the chip temperature along this curve (linear in between),',
      `#                         never below ${FAN_MIN_PCT} %, 100 % from ${FAN_HOT_C} degC and whenever the temperature can't be read`,
      ...(s.on ? s.curve.map((p) => `${p.c} ${p.pct}`) : ["off"]),
      "",
    ].join("\n"),
  );
}

/** The setting in a fan_curve.txt (as statusd sends it); null if it can't be read. */
export function parseFanCurve(text: string | undefined): FanSetting | null {
  if (text === undefined) return null;
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (lines.length === 0) return null;
  if (lines[0].toLowerCase() === "off") return { on: false };
  const curve: FanPoint[] = [];
  for (const l of lines) {
    const m = l.match(/^(-?\d+)\s+(\d+)$/);
    if (!m) return null;
    curve.push({ c: Number(m[1]), pct: Number(m[2]) });
  }
  return { on: true, curve };
}

export function fanStep(s: FanSetting): WriteStep {
  return {
    label: s.on ? `Fan controller: on, ${s.curve.length}-point curve` : "Fan controller: off (stock, 100 %)",
    path: `${SETTING_PREFIX}fan_curve.txt`,
    data: fanCurveFile(s),
    kind: "added",
    installAs: FAN_CURVE_FILE,
  };
}

/** components: the parts to install (default: all; what they require is added); the boot hook removes the others.
 * The fan setting isn't part of Patch: it has its own tab (fanStep). */
export interface PatchOptions { components?: ComponentId[] }

/** Our payload as staged uploads plus the manifest (needs no firmware image). */
function stagedSteps(components: Iterable<ComponentId> = ALL_COMPONENTS): WriteStep[] {
  const names = new Set(componentFiles(withRequirements(components)));
  const staged = PAYLOAD_FILES.filter((f) => names.has(f.name)).map((f) => ({ label: f.what, name: f.name, data: fromBase64(f.b64) }));
  const steps: WriteStep[] = staged.map((f) => ({
    label: f.label,
    path: `${STAGE_PREFIX}${f.name}`,
    data: f.data,
    kind: "added",
    installAs: `${MOD_DIR}/${f.name}`,
  }));
  // the manifest after all staged files: the hook installs nothing without a complete one, and removes the parts it
  // doesn't list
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
export function patchPlan(stock: StockScripts, opt: PatchOptions = {}): WriteStep[] {
  const steps = stagedSteps(opt.components ?? ALL_COMPONENTS);
  // the boot script after the payload: if anything above fails, the VRX still boots as before
  steps.push({ label: GND_PATCHED_LABEL, path: STOCK.gndRun.vrxPath, data: patchedGndRun(stock.gndRun), kind: "modified" });
  return steps;
}

const sized = (s: WriteStep): FileChange => ({ label: s.label, path: s.path, kind: s.kind, installAs: s.installAs, size: s.data.length });

/** Every file Patch can write, for the guide (no firmware image needed; boot script sizes depend on it). */
export function patchOverview(): FileChange[] {
  return [
    ...stagedSteps().map(sized),
    { label: GND_PATCHED_LABEL, path: STOCK.gndRun.vrxPath, kind: "modified" },
    ...RUNTIME_FILES,
  ];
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
  { label: "Logs of the boot hook, the daemons, webcam, frame tap, DHCP, crash collector and fan controller, in RAM (gone at power-off; each kept under 96 KB)", path: `${RAM_LOGS}/*.log`, kind: "runtime" },
  { label: "Access token of remoted (Video and Terminal tabs), new at every boot (RAM)", path: `${RAM_LOGS}/token`, kind: "runtime" },
  { label: "Fan controller's current temperature and fan speed (RAM)", path: `${RAM_LOGS}/fan`, kind: "runtime" },
];

/** Overwrites the safeguard flag with "cleared": the boot hook deletes it and starts the webcam again. */
export function reenableWebcamStep(): WriteStep {
  return {
    label: "Webcam safeguard: cleared (deleted at the next power-on)",
    path: `${SETTING_PREFIX}uvc_fault.txt`,
    installAs: UVC_FAULT_FILE,
    kind: "temp",
    data: textToBytes("cleared\n# Written by the Ascent VRX Mod app (Re-enable webcam). The boot hook deletes this file at the next power-on and starts the webcam again.\n"),
  };
}

/** Overwrites the frame-tap safeguard flag with "cleared": the boot hook deletes it and loads the frame tap again. */
export function reenableTapStep(): WriteStep {
  return {
    label: "Frame-tap safeguard: cleared (deleted at the next power-on)",
    path: `${SETTING_PREFIX}vo_tap_fault.txt`,
    installAs: TAP_FAULT_FILE,
    kind: "temp",
    data: textToBytes("cleared\n# Written by the Ascent VRX Mod app (Re-enable video output). The boot hook deletes this file at the next power-on and loads the frame tap again.\n"),
  };
}

/** What the Status tab writes, for the guide. */
export const statusOverview = (): FileChange[] => [
  { label: "Status request (RAM): deleted by statusd when it answers, gone at power-off anyway", path: STATUSD_REQUEST, kind: "temp" },
  { ...sized(reenableWebcamStep()), label: "Re-enable webcam only: replaces the safeguard flag with “cleared”, which is deleted at the next power-on" },
  { ...sized(reenableTapStep()), label: "Re-enable video output only: replaces the frame-tap safeguard flag with “cleared”, deleted at the next power-on" },
];

export const STATUS_BOOT_ACTIONS: BootActions = {
  nextBoot: [
    "After Re-enable webcam: deletes the flag and starts the webcam again.",
    "After Re-enable video output: deletes the flag and loads the frame tap into the video app again.",
  ],
  everyBoot: ["Nothing extra: statusd runs as part of the patch."],
};

export const fanOverview = (): FileChange[] => [{ ...sized(fanStep({ on: false })), label: "Fan controller setting: the curve, or off", size: undefined }];

export const FAN_BOOT_ACTIONS: BootActions = {
  nextBoot: [`The boot hook moves the setting into ${MOD_DIR}.`],
  everyBoot: [
    "On: the boot hook starts the fan controller, which sets the fan from the chip temperature every 3 s along the curve.",
    "Off (or no setting): the controller isn't started, and the stock firmware runs the fan at 100 %.",
    "Restore deletes the setting with the rest of the mod.",
  ],
};
