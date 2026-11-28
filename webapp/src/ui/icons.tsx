// Icons (Lucide, ISC license) and the small components that place them consistently: an icon is
// always next to its text, never instead of it, and hidden from screen readers (the text says it).
import type { ReactNode } from "react";
import {
  Activity, BookOpen, Boxes, Bug, Cable, Cast, Check, Circle, CircleAlert, CircleCheck, CircleHelp, CircleMinus, CircleX, Clapperboard,
  Copy, Cpu, Download, Fan, FileCode, FileUp, Gauge, Info, LoaderCircle, Monitor, MonitorPlay, Network, Package, PackagePlus, Pause, Play,
  Radio, RefreshCw, RotateCcw, Save, ScanLine, ScrollText, ShieldAlert, Smartphone, Square, SquareTerminal, Thermometer, Timer,
  TriangleAlert, Unplug, Usb, Webcam, Wrench, X, ZoomIn, type LucideIcon,
} from "lucide-react";
import type { ComponentId } from "../core/components";

export type { LucideIcon };

/** The header's pages. */
/** The app's own icon: the header and the browser tab (index.html has the same one as an SVG). */
export const APP_ICON = Package;
export const PAGE_ICONS = { install: PackagePlus, use: Gauge, guide: BookOpen } as const;
/** The tabs of the Install and Use pages. */
export const TAB_ICONS: Record<string, LucideIcon> = {
  patch: Wrench,
  restore: RotateCcw,
  status: Activity,
  fan: Fan,
  video: MonitorPlay,
  terminal: SquareTerminal,
  logs: ScrollText,
};
/** The tabs of How it works (docs/guide/<id>.md). */
export const GUIDE_ICONS: Record<string, LucideIcon> = { connection: Cable, patch: FileCode };
/** The rows of the Status tab. */
export const STATUS_ICONS = {
  mod: Package,
  parts: Boxes,
  frameTap: ScanLine,
  webcam: Webcam,
  rtsp: Cast,
  remote: Network,
  fan: Fan,
  radio: Radio,
  videoApp: Clapperboard,
  system: Cpu,
} as const;

/** An icon inline with text: 16 px, the text's colour, hidden from screen readers. */
export function Ico({ icon: Icon, size = 16, className = "" }: { icon: LucideIcon; size?: number; className?: string }) {
  return <Icon size={size} strokeWidth={2} aria-hidden="true" focusable="false" className={`ico ${className}`} />;
}

/** A state in the Status tab: on (green check), off (grey), or a problem (red). */
export function State({ kind, children }: { kind: "on" | "off" | "bad"; children: ReactNode }) {
  const icon = kind === "on" ? CircleCheck : kind === "bad" ? CircleAlert : CircleMinus;
  return (
    <span className={`state ${kind === "on" ? "good" : kind === "bad" ? "bad" : "muted"}`}>
      <Ico icon={icon} />
      {children}
    </span>
  );
}

/** A file's state in the Progress card. */
export function StepIcon({ state }: { state: "done" | "active" | "failed" | "" }) {
  if (state === "done") return <Ico icon={CircleCheck} className="step-ico" />;
  if (state === "active") return <Ico icon={LoaderCircle} className="step-ico spin" />;
  if (state === "failed") return <Ico icon={CircleX} className="step-ico" />;
  return <Ico icon={Circle} className="step-ico" />;
}

export type NoticeKind = "info" | "warn" | "safeguard" | "timer" | "done" | "error";
const NOTICE_ICONS: Record<NoticeKind, LucideIcon> = {
  info: Info,
  warn: TriangleAlert,
  safeguard: ShieldAlert,
  timer: Timer,
  done: CircleCheck,
  error: CircleX,
};

/**
 * A notice with its kind's icon on the left. "error" looks like a banner (red), the others like a notice.
 * between: the content is a row with a text and actions at its ends (e.g. a link to another tab).
 */
export function Notice({ kind, between, className = "", children }: { kind: NoticeKind; between?: boolean; className?: string; children: ReactNode }) {
  return (
    <div className={`${kind === "error" ? "banner" : "notice"} with-icon notice-${kind} ${className}`}>
      <Ico icon={NOTICE_ICONS[kind]} size={18} className="notice-ico" />
      <div className={between ? "notice-body between" : "notice-body"}>{children}</div>
    </div>
  );
}

export { CircleCheck, CircleX, ShieldAlert, TriangleAlert };

// ---- step 2: action buttons and selection cards ----
/** Icons for buttons, each next to the button's text (class "lead" spaces it). */
export const BUTTON_ICONS = {
  connect: Usb,
  disconnect: Unplug,
  chooseFile: FileUp,
  patch: Wrench,
  restore: RotateCcw,
  save: Save,
  refresh: RefreshCw,
  pause: Pause,
  resume: Play,
  download: Download,
  play: Play,
  stop: Square,
  openTerminal: SquareTerminal,
  close: X,
  copy: Copy,
  copied: Check,
  reenable: RotateCcw,
  help: CircleHelp,
} as const;

/** A button's icon, before its text. */
export const Lead = ({ icon }: { icon: LucideIcon }) => <Ico icon={icon} className="lead" />;

/** The parts in Patch: the same icons as their Status tiles and tabs. */
export const PART_ICONS: Record<ComponentId, LucideIcon> = {
  statusd: Activity,
  video: ScanLine,
  webcam: Webcam,
  rtspd: Cast,
  remoted: MonitorPlay,
  dhcpd: Network,
  fan: Fan,
  crashd: Bug,
};

/** The fan setting's two cards. */
export const FAN_ICONS = { off: Fan, on: Thermometer } as const;

/** The guide's section tags ("PC · …", "Phone · …") and its screenshots. */
export const GUIDE_TAG_ICONS = { PC: Monitor, Phone: Smartphone } as const;
export { ZoomIn };
