// What the app writes to the VRX. Everything is plain file uploads over the updater protocol.
//
// The updater can only create/overwrite files (no delete, no mkdir, no chmod), and a new file is
// not executable. So:
//  * our files are uploaded flat into /usrdata/fpv as vrxmod_new_<name> (staging names);
//  * the boot hook in fpv_gnd_run.sh renames them into place (vrxmod_<name>) at the next boot,
//    before anything uses them, and sets the exec bits. A re-patch therefore never overwrites a
//    library or script that is currently running;
//  * restore writes a one-time cleanup version of fpv_gnd_run.sh that deletes our files at the
//    next boot and then replaces itself with the stock script.
//
// The stock scripts come from the user's own firmware image and are verified by SHA-256, so the
// app ships no Caddx code.

import { fromBase64, scriptToText, sha256Hex, textToBytes } from "./bytes";
import { PAYLOAD_FILES } from "./payload.gen";

export const FPV = "/usrdata/fpv";
export const SD_USB_MODE = "/usrdata/record/usb_mode.txt";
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

export interface WriteStep { label: string; path: string; data: Uint8Array }

/** Files we may leave on the VRX: current names, staging names, and the old manual install. */
const CLEANUP_CMDS = [
  "rm -f $VM/vrxmod_* $VM/librtsp_start.so $VM/libvrx_jpeg.so $VM/vrx_dhcpd $VM/fpv_gnd_run.sh.orig",
  "rm -rf $VM/uvc",
];

export const PATCH_PRE = [
  "# >>> vrxmod: USB output mod (webcam / RTSP / DHCP). Remove with the Ascent VRX USB Mod app's Restore.",
  "VM=/usrdata/fpv",
  "rm -f $VM/librtsp_start.so $VM/libvrx_jpeg.so $VM/vrx_dhcpd $VM/fpv_gnd_run.sh.orig; rm -rf $VM/uvc  # old manual install",
  'for f in $VM/vrxmod_new_*; do [ -f "$f" ] && mv -f "$f" "$VM/vrxmod_${f#$VM/vrxmod_new_}"; done  # files uploaded by the app',
  "for f in $VM/vrxmod_dhcpd $VM/vrxmod_uvc_stream; do [ -f $f ] && [ ! -x $f ] && chmod 755 $f; done",
  "[ -x $VM/vrxmod_dhcpd ] && $VM/vrxmod_dhcpd usb0 </dev/null >/tmp/dhcpd.log 2>&1 &",
  "USB_MODE=both",
  "if [ -f /usrdata/record/usb_mode.txt ]; then",
  "    m=$(grep -v '^#' /usrdata/record/usb_mode.txt | tr -cd 'a-zA-Z\\n' | tr 'A-Z' 'a-z' | grep -E '^(both|uvc|rtsp|off)$' | head -1)",
  '    [ -n "$m" ] && USB_MODE=$m',
  "fi",
  'PRE=""',
  'case "$USB_MODE" in both|rtsp) [ -f $VM/vrxmod_rtsp.so ] && PRE="$VM/vrxmod_rtsp.so" ;; esac',
  'case "$USB_MODE" in both|uvc) [ -f $VM/vrxmod_h264.so ] && PRE="$PRE $VM/vrxmod_h264.so" ;; esac',
  '[ -n "$PRE" ] && export LD_PRELOAD="$PRE"',
  "# <<< vrxmod",
];

export const PATCH_POST = [
  "# >>> vrxmod",
  "unset LD_PRELOAD",
  'case "$USB_MODE" in both|uvc) [ -f $VM/vrxmod_uvc_start.sh ] && setsid sh $VM/vrxmod_uvc_start.sh </dev/null >/dev/null 2>&1 & ;; esac',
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
      "# VRX USB output setting (read at power-on). Put ONE of these words on its own line:",
      "#",
      "#   both  - USB webcam (live video in a phone camera app) + RTSP network stream (default)",
      "#   uvc   - USB webcam only",
      "#   rtsp  - RTSP network stream only (USB as stock: network + serial)",
      "#   off   - neither (stock behaviour)",
      "#",
      "# Network and serial (Caddx updater) are always available.",
      '# If USB ever stops working, set "rtsp" here with a card reader and power-cycle the VRX.',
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

export function patchPlan(stock: StockScripts, opt: PatchOptions): WriteStep[] {
  const steps: WriteStep[] = PAYLOAD_FILES.map((f) => ({
    label: f.what,
    path: `${FPV}/vrxmod_new_${f.name.replace(/^vrxmod_/, "")}`,
    data: fromBase64(f.b64),
  }));
  // boot scripts last: if anything above fails, the VRX still boots the stock way
  steps.push({ label: "Boot script + hook", path: STOCK.gndRun.vrxPath, data: patchedGndRun(stock.gndRun) });
  steps.push({
    label: opt.telnet ? "Config script + telnet" : "Config script (stock)",
    path: STOCK.syncCfg.vrxPath,
    data: opt.telnet ? syncCfgWithTelnet(stock.syncCfg) : stock.syncCfg,
  });
  if (opt.usbMode) steps.push({ label: `USB mode: ${opt.usbMode}`, path: SD_USB_MODE, data: usbModeFile(opt.usbMode) });
  return steps;
}

export function restorePlan(stock: StockScripts): WriteStep[] {
  return [
    { label: "Stock boot script", path: `${FPV}/vrxmod_stock_gnd_run.sh`, data: stock.gndRun },
    { label: "One-time cleanup", path: STOCK.gndRun.vrxPath, data: restoreGndRun(stock.gndRun) },
    { label: "Config script (stock)", path: STOCK.syncCfg.vrxPath, data: stock.syncCfg },
  ];
}
