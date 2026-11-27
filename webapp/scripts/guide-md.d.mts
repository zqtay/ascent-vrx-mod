// Types for guide-md.mjs (used by the tests).
export interface ParsedBlock {
  kind: "p" | "note" | "steps" | "list" | "image" | "app";
  html?: string;
  items?: string[];
  path?: string;
  alt?: string;
  caption?: string;
  name?: string;
  arg?: string;
}
export interface ParsedSection {
  id: string;
  title: string;
  tag: string;
  blocks: ParsedBlock[];
}
export interface ParsedPage {
  id: string;
  title: string;
  intro: string;
  sections: ParsedSection[];
  links: string[];
  anchors: string[];
  images: string[];
}
export function slug(heading: string): string;
export function inline(text: string, page: string): { html: string; links: string[] };
export function parseGuide(md: string, file: string, page: string): ParsedPage;
export function brokenLinks(pages: ParsedPage[]): string[];
