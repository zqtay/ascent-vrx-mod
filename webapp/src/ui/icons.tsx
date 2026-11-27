// Icons (Lucide, ISC license) and the small components that place them consistently: an icon is
// always next to its text, never instead of it, and hidden from screen readers (the text says it).
import type { ReactNode } from "react";
import {
  Activity, BookOpen, Boxes, Cable, Cast, Circle, CircleAlert, CircleCheck, CircleMinus, CircleX, Clapperboard, Cpu, Fan, FileCode,
  Gauge, Info, LoaderCircle, MonitorPlay, Network, Package, PackagePlus, Radio, RotateCcw, ScanLine, ScrollText, ShieldAlert, SquareTerminal, Timer,
  TriangleAlert, Webcam, Wrench, type LucideIcon,
} from "lucide-react";

export type { LucideIcon };

/** The header's pages. */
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
