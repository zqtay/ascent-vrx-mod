// The user guide's structure, as scripts/gen-guide.mjs generates it from docs/guide/*.md
// (guide.gen.ts). Text fields hold HTML made from the guide's own Markdown (escaped there).

export type GuideBlock =
  | { kind: "p" | "note"; html: string }
  | { kind: "steps" | "list"; items: string[] }
  | { kind: "image"; src: string; alt: string; caption: string }
  /** content the app generates from its own data, e.g. { name: "action", arg: "patch" } */
  | { kind: "app"; name: string; arg: string };

export interface GuideSection {
  /** the heading's GitHub anchor: links and the app's "How?" buttons use it */
  id: string;
  title: string;
  /** the italic line under the heading ("PC · Chrome or Edge"), HTML; "" if none */
  tag: string;
  blocks: GuideBlock[];
}

export interface GuidePage {
  /** the Markdown file's name without .md: "connection", "patch" */
  id: string;
  title: string;
  /** HTML */
  intro: string;
  sections: GuideSection[];
}

/** Anchors the app links to from its tabs (checked by the tests against docs/guide). */
export const GUIDE_ANCHORS = { usbNetwork: "usb-network-windows-setup--dhcp" } as const;
