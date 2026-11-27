// The mod's parts, which Patch can install or leave out, and what the VRX reports as installed.
//
// Each part is one or more payload files (scripts/gen-payload.mjs). Patch uploads only the files of
// the ticked parts, and its manifest lists them; at the next power-on the boot hook installs them and
// deletes the program files of parts that aren't listed (mods/hook/hook_pre.sh). statusd reports the
// files it finds as "installed=<name>:<size>:<crc32>,..." (mods/common/status.c).

import { crc32, fromBase64 } from "./bytes";
import { PAYLOAD_FILES } from "./payload.gen";

export type ComponentId = "statusd" | "video" | "webcam" | "rtspd" | "remoted" | "dhcpd" | "fan" | "crashd";

export interface Component {
  id: ComponentId;
  title: string;
  detail: string;
  /** payload file names (in /usrdata/fpv/mods/) */
  files: string[];
  /** parts it can't work without */
  requires: ComponentId[];
  /** always installed: the app can't see the mod without it */
  always?: boolean;
}

/** In the order shown. */
export const COMPONENTS: Component[] = [
  {
    id: "statusd",
    title: "Status (statusd)",
    detail: "Status, logs and settings over the serial port. Always installed: this app needs it to see the mod.",
    files: ["statusd"],
    requires: [],
    always: true,
  },
  {
    id: "video",
    title: "Video capture (frame tap)",
    detail: "Encodes the goggle picture for the webcam, RTSP and the Live tab. Loaded into the Caddx video app, with a crash safeguard.",
    files: ["vo_tap.so"],
    requires: ["crashd"],
  },
  {
    id: "webcam",
    title: "USB webcam",
    detail: "The video as a USB camera, for a phone's camera app.",
    files: ["uvc_stream", "uvc_gadget.sh", "uvc_start.sh"],
    requires: ["video"],
  },
  {
    id: "rtspd",
    title: "RTSP stream (rtspd)",
    detail: "The video for VLC and other players over the USB network.",
    files: ["rtspd"],
    requires: ["video"],
  },
  {
    id: "remoted",
    title: "Live tab and remote terminal (remoted)",
    detail: "Video and a root terminal in this app's Live tab, files and commands for vrx_http.py, over the USB network. Behind a key.",
    files: ["remoted"],
    requires: [],
  },
  {
    id: "dhcpd",
    title: "DHCP server",
    detail: "Gives the PC an address on the USB network, so it needs no manual IP setup.",
    files: ["dhcpd"],
    requires: [],
  },
  {
    id: "fan",
    title: "Fan controller",
    detail: "Fan speed from the chip temperature. Switched on and tuned with the fan setting (below, or in the Fan tab).",
    files: ["fan_ctl.sh"],
    requires: [],
  },
  {
    id: "crashd",
    title: "Crash reports (crashd)",
    detail: "Short crash reports for the mod's programs instead of core dumps in flash. Video capture needs it for its crash safeguard.",
    files: ["crashd"],
    requires: [],
  },
];

export const ALL_COMPONENTS: ComponentId[] = COMPONENTS.map((c) => c.id);
const byId = (id: ComponentId) => COMPONENTS.find((c) => c.id === id)!;

/** The selection plus everything it requires (and the parts that are always installed). */
export function withRequirements(sel: Iterable<ComponentId>): Set<ComponentId> {
  const out = new Set<ComponentId>(COMPONENTS.filter((c) => c.always).map((c) => c.id));
  const add = (id: ComponentId) => {
    if (out.has(id) && !byId(id).always) return;
    out.add(id);
    byId(id).requires.forEach(add);
  };
  for (const id of sel) add(id);
  return out;
}

/** Ticks or unticks a part: ticking adds what it requires, unticking removes what requires it. */
export function toggleComponent(sel: Set<ComponentId>, id: ComponentId, on: boolean): Set<ComponentId> {
  if (on) return withRequirements([...sel, id]);
  if (byId(id).always) return new Set(sel);
  const out = new Set(sel);
  const drop = (x: ComponentId) => {
    out.delete(x);
    COMPONENTS.filter((c) => out.has(c.id) && c.requires.includes(x)).forEach((c) => drop(c.id));
  };
  drop(id);
  return out;
}

/** The parts that need this one (ticked ones only), for the UI. */
export const dependents = (sel: Set<ComponentId>, id: ComponentId) => COMPONENTS.filter((c) => sel.has(c.id) && c.requires.includes(id));

/** Payload file names of a selection, in payload order. */
export function componentFiles(sel: Set<ComponentId>): string[] {
  const names = new Set(COMPONENTS.filter((c) => sel.has(c.id)).flatMap((c) => c.files));
  return PAYLOAD_FILES.map((f) => f.name).filter((n) => names.has(n));
}

export interface InstalledFile { size: number; crc: number }

/** The files statusd reported in "installed=", by name; null if it didn't report any (older statusd or agent). */
export function installedFiles(status: Record<string, string> | undefined): Map<string, InstalledFile> | null {
  if (status?.installed === undefined) return null;
  const m = new Map<string, InstalledFile>();
  for (const e of status.installed.split(",")) {
    const [name, size, crc] = e.split(":");
    if (name && size && crc) m.set(name, { size: Number(size), crc: parseInt(crc, 16) >>> 0 });
  }
  return m;
}

/** Files of an upload waiting for the next power-on ("pending="), or none. */
export const pendingFiles = (status: Record<string, string> | undefined): string[] => (status?.pending ? status.pending.split(",").filter(Boolean) : []);

/** The parts whose files are all there. */
export function installedComponents(files: Map<string, InstalledFile>): Set<ComponentId> {
  return new Set(COMPONENTS.filter((c) => c.files.every((f) => files.has(f))).map((c) => c.id));
}

const crcCache = new Map<string, number>();
function payloadCrc(name: string): number | undefined {
  if (!crcCache.has(name)) {
    const f = PAYLOAD_FILES.find((p) => p.name === name);
    if (!f) return undefined;
    crcCache.set(name, crc32(fromBase64(f.b64)) >>> 0);
  }
  return crcCache.get(name);
}

/** "current": all files there and the same as this app's; "different": there, but another version; "partial": some
 * files missing; "missing": none there. */
export type ComponentState = "current" | "different" | "partial" | "missing";

export function componentState(id: ComponentId, files: Map<string, InstalledFile>): ComponentState {
  const c = byId(id);
  const have = c.files.filter((f) => files.has(f));
  if (have.length === 0) return "missing";
  if (have.length < c.files.length) return "partial";
  const same = c.files.every((f) => {
    const p = PAYLOAD_FILES.find((x) => x.name === f);
    const i = files.get(f)!;
    return p && i.size === p.size && i.crc === payloadCrc(f);
  });
  return same ? "current" : "different";
}

/** What runs this boot, as the boot hook decided it (mods/hook/hook_pre.sh, section "video"), with the reason when not. */
export interface RunningNow {
  /** the frame tap is loaded: the source of the webcam, RTSP and the Live tab's video */
  video: boolean;
  webcam: boolean;
  /** why video is off, when it is */
  videoWhy?: string;
  /** why the webcam is off, when it is */
  webcamWhy?: string;
}

/**
 * From the status: the boot hook's video= and webcam= (mod version 7 on). An older mod reports its USB mode instead
 * (usb_mode_run: both, rtsp, off), read the same way until it's patched again.
 */
export function runningNow(s: Record<string, string>): RunningNow {
  const files = installedFiles(s);
  const has = (name: string) => !files || files.has(name);
  const video = s.video !== undefined ? s.video === "on" : s.usb_mode_run === "both" || s.usb_mode_run === "rtsp";
  const webcam = s.webcam !== undefined ? s.webcam === "on" : s.usb_mode_run === "both";
  const videoWhy = video
    ? undefined
    : !has("vo_tap.so")
      ? "video capture isn't installed"
      : s.tap_fault === "disabled"
        ? "turned off by the frame-tap crash safeguard"
        : !has("crashd")
          ? "video capture needs the crash collector, which isn't installed"
          : s.video === undefined
            ? "the USB mode of this older mod version is Off"
            : "nothing installed shows the video (webcam, RTSP or Live tab)";
  const webcamWhy = webcam
    ? undefined
    : !has("uvc_start.sh")
      ? "not installed"
      : !video
        ? "no video this boot"
        : s.uvc_fault === "disabled"
          ? "turned off by its crash safeguard"
          : "off in this older mod version's USB mode";
  return { video, webcam, videoWhy, webcamWhy };
}
