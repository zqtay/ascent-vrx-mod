// Reads the user guide (docs/guide/*.md) into the structure the app's "How it works" page shows.
// Used by gen-guide.mjs at build time and by the tests; no dependencies.
//
// The guide is plain Markdown that also reads well on GitHub, in a small subset with a few rules:
//   # Title                   the page (a tab in the app); the first paragraph after it is the intro
//   ## Section                one card; its GitHub anchor is its id (links like #usb-network-windows-setup--dhcp)
//   *one italic line*         right after "##": the section's tag ("PC · Chrome or Edge")
//   paragraphs                text; paragraphs after a numbered list are its note (shown smaller)
//   1. 2. 3.                  the steps (the app adds a "Steps" heading)
//   - items                   a plain list
//   ![alt](images/x.png "caption")   a screenshot on a line of its own; click to enlarge in the app
//   <!-- app: action patch -->        content the app generates from its own data (file lists, boot actions)
//   <!-- github --> ... <!-- /github -->   shown on GitHub only (the app drops it)
// Inline: **bold**, *italic* or _italic_, `code`, [links](...). Links to "#anchor" or to another
// guide page ("connection.md#anchor") work inside the app; links elsewhere in docs/ become plain
// text there (the app is offline); http(s) links open in the browser.
// Anything else (tables, code blocks, ### headings, HTML) is an error: the build fails rather
// than the page looking wrong.

/** GitHub's heading anchor: lowercase, punctuation dropped, spaces to dashes (as in the docs' link check). */
export function slug(heading) {
  return heading
    .replace(/`/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\- ]/gu, "")
    .replace(/ /g, "-");
}

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Inline Markdown to HTML. page: this page's id, for links. Returns { html, links } where links
 * are the in-app targets ("page#anchor") for checking.
 */
export function inline(text, page) {
  const links = [];
  const codes = [];
  // code spans first, so nothing inside them is formatted
  let s = text.replace(/`([^`]+)`/g, (_, c) => {
    codes.push(`<code>${escapeHtml(c)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  const parts = [];
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    let html;
    if (/^https?:\/\//.test(url)) html = `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${fmt(label)}</a>`;
    else {
      const m = url.match(/^(?:([\w-]+)\.md)?(?:#([\w-]+))?$/);
      if (m && (m[1] || m[2])) {
        const target = `${m[1] ?? page}#${m[2] ?? ""}`;
        links.push(target);
        html = `<a href="#" data-guide-link="${escapeHtml(target)}">${fmt(label)}</a>`;
      } else html = fmt(label); // elsewhere in docs/: not reachable from the offline app
    }
    parts.push(html);
    return `\u0001${parts.length - 1}\u0001`;
  });
  s = fmt(s);
  s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => parts[+i]).replace(/\u0000(\d+)\u0000/g, (_, i) => codes[+i]);
  return { html: s, links };
}

function fmt(s) {
  return escapeHtml(s)
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?![\w*])/g, "$1<i>$2</i>")
    .replace(/(^|[^\w])_([^_\s][^_]*?)_(?![\w])/g, "$1<i>$2</i>");
}

/**
 * Parses one guide page. file: its path (for messages); page: its id (the file name without .md).
 * Returns { id, title, intro, sections: [{ id, title, tag, blocks }], links, anchors, images }.
 * Blocks: { kind: "p" | "note", html } | { kind: "steps" | "list", items: html[] } |
 *         { kind: "image", path, alt, caption } | { kind: "app", name, arg }.
 */
export function parseGuide(md, file, page) {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out = { id: page, title: "", intro: "", sections: [], links: [], anchors: [], images: [] };
  const fail = (n, why) => {
    throw new Error(`${file}:${n + 1}: ${why}`);
  };
  let sec = null;
  let afterSteps = false;
  let githubOnly = false;
  const text = (t) => {
    const r = inline(t, page);
    out.links.push(...r.links);
    return r.html;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (githubOnly) {
      if (line.trim() === "<!-- /github -->") githubOnly = false;
      continue;
    }
    if (!line.trim()) continue;
    if (line.trim() === "<!-- github -->") {
      githubOnly = true;
      continue;
    }
    let m;
    if ((m = line.match(/^<!-- app: ([\w-]+)(?: ([\w-]+))? -->$/))) {
      if (!sec) fail(i, "app content outside a section");
      sec.blocks.push({ kind: "app", name: m[1], arg: m[2] ?? "" });
      continue;
    }
    if ((m = line.match(/^# (.+)$/))) {
      if (out.title) fail(i, "a second # title");
      out.title = m[1].trim();
      continue;
    }
    if ((m = line.match(/^## (.+)$/))) {
      const title = m[1].trim();
      sec = { id: slug(title), title, tag: "", blocks: [] };
      if (out.anchors.includes(sec.id)) fail(i, `two sections with the anchor #${sec.id}`);
      out.anchors.push(sec.id);
      out.sections.push(sec);
      afterSteps = false;
      continue;
    }
    if (/^(#{3,}|```|\||<(?!!--))/.test(line)) fail(i, `not part of the guide's Markdown subset: ${line.slice(0, 40)}`);
    if (!out.title) fail(i, "text before the # title");

    if ((m = line.match(/^!\[([^\]]+)\]\(([^)\s]+)(?: "([^"]*)")?\)$/))) {
      if (!sec) fail(i, "image outside a section");
      if (!m[3]) fail(i, 'image without a caption: ![alt](path "caption")');
      sec.blocks.push({ kind: "image", path: m[2], alt: m[1], caption: text(m[3]) });
      out.images.push(m[2]);
      continue;
    }
    const ol = /^\d+\. /;
    const ul = /^- /;
    if (ol.test(line) || ul.test(line)) {
      if (!sec) fail(i, "list outside a section");
      const isOl = ol.test(line);
      const items = [];
      for (; i < lines.length && lines[i].trim(); i++) {
        const l = lines[i];
        if (isOl ? ol.test(l) : ul.test(l)) items.push(l.replace(isOl ? ol : ul, ""));
        else if (/^\s+\S/.test(l) && items.length) items[items.length - 1] += " " + l.trim(); // continued item
        else fail(i, "mixed list");
      }
      i--;
      sec.blocks.push({ kind: isOl ? "steps" : "list", items: items.map(text) });
      if (isOl) afterSteps = true;
      continue;
    }
    // a paragraph: up to the next blank line
    let para = line.trim();
    while (i + 1 < lines.length && lines[i + 1].trim() && !/^(#|!\[|<!--|\d+\. |- )/.test(lines[i + 1])) para += " " + lines[++i].trim();
    if (!sec) {
      if (out.intro) fail(i, "more than one paragraph before the first section");
      out.intro = text(para);
    } else if (!sec.blocks.length && !sec.tag && /^\*[^*].*\*$/.test(para)) sec.tag = text(para.slice(1, -1));
    else sec.blocks.push({ kind: afterSteps ? "note" : "p", html: text(para) });
  }
  if (githubOnly) fail(lines.length - 1, "<!-- github --> without <!-- /github -->");
  if (!out.title) fail(0, "no # title");
  return out;
}

/** Every in-app link of the pages must reach a section of a page. Returns the broken ones. */
export function brokenLinks(pages) {
  const known = new Set(pages.flatMap((p) => [`${p.id}#`, ...p.anchors.map((a) => `${p.id}#${a}`)]));
  return pages.flatMap((p) => p.links.filter((l) => !known.has(l)).map((l) => `${p.id}: ${l}`));
}
