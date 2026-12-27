/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Markdown to elements, with the parts Obsidian adds: [[links]], ![[embeds]],
 * #tags, ==marks==, %%comments%%, callouts, tasks, properties and LaTeX math.
 *
 * This page runs with the browser's own rights, so nothing written in a note
 * may ever become live HTML: raw HTML is shown as text, links carry no href,
 * and only pictures from the notes folder are loaded.
 */

import { isPage, spot, tallOf } from "./viewers.mjs";

const { momentOf } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVideo.sys.mjs");

const md = window.markdownit({ html: false, linkify: true, breaks: true });
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });

const inline = (name, char, fn, before = "escape") =>
  md.inline.ruler.before(before, name, (state, silent) => (state.src[state.pos] == char ? fn(state, silent) : false));

inline("math", "$", (state, silent) => {
  const { src, pos } = state;
  const big = src[pos + 1] == "$";
  const open = pos + (big ? 2 : 1);
  if (!big && /\s/.test(src[open] ?? " ")) {
    return false;
  }
  let end = open;
  for (;;) {
    end = src.indexOf(big ? "$$" : "$", end);
    if (end < 0) {
      return false;
    }
    if (src[end - 1] != "\\" && (big || (!/\s/.test(src[end - 1]) && !/\d/.test(src[end + 1] ?? "")))) {
      break;
    }
    end++;
  }
  if (end == open) {
    return false;
  }
  if (!silent) {
    const t = state.push("math", "", 0);
    t.content = src.slice(open, end);
    t.meta = { big };
  }
  state.pos = end + (big ? 2 : 1);
  return true;
});

md.block.ruler.before("fence", "math_block", (state, start, endLine, silent) => {
  const at = state.bMarks[start] + state.tShift[start];
  if (state.sCount[start] - state.blkIndent >= 4 || state.src.slice(at, at + 2) != "$$") {
    return false;
  }
  let line = start;
  let text = state.src.slice(at + 2, state.eMarks[start]);
  const lines = [];
  let closed = false;
  for (;;) {
    const end = text.indexOf("$$");
    if (end >= 0) {
      if (text.slice(end + 2).trim()) {
        return false; // text after it: let the inline rule have it
      }
      lines.push(text.slice(0, end));
      closed = true;
      break;
    }
    lines.push(text);
    if (++line >= endLine || state.sCount[line] < state.blkIndent) {
      break;
    }
    text = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
  }
  if (!closed) {
    return false;
  }
  if (!silent) {
    const t = state.push("math", "", 0);
    t.block = true;
    t.content = lines.join("\n");
    t.meta = { big: true };
    t.map = [start, line + 1];
    state.line = line + 1;
  }
  return true;
}, { alt: ["paragraph", "blockquote", "list"] });

const wiki = (state, silent) => {
  const embed = state.src[state.pos] == "!";
  const m = /^!?\[\[([^[\]\n]+)\]\]/.exec(state.src.slice(state.pos, state.pos + 600));
  if (!m) {
    return false;
  }
  if (!silent) {
    const cut = m[1].replace(/\\\|/g, "|");
    const bar = cut.indexOf("|");
    const t = state.push(embed ? "embed" : "wikilink", "", 0);
    t.content = bar < 0 ? cut.replace(/^#/, "").replace(/#/g, " › ") : cut.slice(bar + 1);
    t.meta = { target: bar < 0 ? cut : cut.slice(0, bar), label: bar < 0 ? "" : cut.slice(bar + 1) };
  }
  state.pos += m[0].length;
  return true;
};
inline("wikilink", "[", wiki, "link");
inline("embed", "!", wiki, "image");

inline("tag", "#", (state, silent) => {
  if (state.pos && !/[\s(]/.test(state.src[state.pos - 1])) {
    return false;
  }
  const m = /^#([\p{L}_][\p{L}\p{N}_/-]*)/u.exec(state.src.slice(state.pos, state.pos + 120));
  if (!m) {
    return false;
  }
  if (!silent) {
    state.push("tag", "", 0).content = m[1];
  }
  state.pos += m[0].length;
  return true;
});

inline("mark", "=", (state, silent) => {
  const { src, pos } = state;
  const end = src.indexOf("==", pos + 2);
  if (src[pos + 1] != "=" || end < 0 || end == pos + 2 || end > state.posMax || /\s/.test(src[pos + 2])) {
    return false;
  }
  if (!silent) {
    const max = state.posMax;
    state.push("mark_open", "mark", 1);
    state.pos = pos + 2;
    state.posMax = end;
    state.md.inline.tokenize(state);
    state.push("mark_close", "mark", -1);
    state.posMax = max;
  }
  state.pos = end + 2;
  return true;
});

inline("comment", "%", (state) => {
  const end = state.src.indexOf("%%", state.pos + 2);
  if (state.src[state.pos + 1] != "%" || end < 0) {
    return false;
  }
  state.pos = end + 2;
  return true;
});

// Remember which line each list item came from, so ticking it can edit the file.
md.core.ruler.push("lines", state => {
  for (const t of state.tokens) {
    if (t.type == "list_item_open" && t.map) {
      t.attrSet("data-line", String(t.map[0]));
    }
  }
});

const esc = md.utils.escapeHtml;
const R = md.renderer.rules;
R.math = (ts, i) => {
  const t = ts[i];
  return `<${t.block ? "div" : "span"} class="math${t.meta.big ? " big" : ""}" data-tex="${esc(t.content)}"></${t.block ? "div" : "span"}>`;
};
R.wikilink = (ts, i) => `<a class="wiki" data-note="${esc(ts[i].meta.target)}">${esc(ts[i].content)}</a>`;
R.embed = (ts, i) => `<span class="embed" data-note="${esc(ts[i].meta.target)}" data-label="${esc(ts[i].meta.label)}"></span>`;
R.tag = (ts, i) => `<a class="tag" data-tag="${esc(ts[i].content)}">#${esc(ts[i].content)}</a>`;
R.image = (ts, i) => `<span class="picture" data-src="${esc(ts[i].attrGet("src"))}" data-label="${esc(ts[i].content)}"></span>`;

const fence = R.fence;
R.fence = (ts, i, ...rest) =>
  /^\s*plot\b/i.test(ts[i].info) ? `<div class="kd-live" data-chart="${esc(`type: plot\n${ts[i].content.replace(/\n$/, "")}`)}"></div>` :
  /^\s*chart\b/i.test(ts[i].info) ? `<div class="kd-live" data-chart="${esc(ts[i].content.replace(/\n$/, ""))}"></div>` :
  /^\s*sql\s+live\b/i.test(ts[i].info) ? `<div class="kd-live" data-sql="${esc(ts[i].content.replace(/\n$/, ""))}"></div>` : fence(ts, i, ...rest);

const OK_ATTRS = new Set(["data-sql", "data-chart", "class", "start", "data-line", "data-tex", "data-note", "data-label", "data-tag", "data-src"]);
const OK_TAGS = new Set("a,p,h1,h2,h3,h4,h5,h6,ul,ol,li,blockquote,pre,code,em,strong,s,del,mark,hr,br,table,thead,tbody,tr,th,td,span,div".split(","));

/** Copies a parsed tree, letting only known-harmless parts through. */
function clean(node, into) {
  for (const c of node.childNodes) {
    if (c.nodeType == Node.TEXT_NODE) {
      into.append(c.data);
    } else if (c.nodeType == Node.ELEMENT_NODE && OK_TAGS.has(c.localName)) {
      const e = document.createElement(c.localName);
      for (const { name, value } of c.attributes) {
        if (OK_ATTRS.has(name)) {
          e.setAttribute(name, value);
        } else if (c.localName == "a" && name == "href") {
          e.dataset.url = value;
        } else if (name == "style" && /^text-align:(left|right|center)$/.test(value)) {
          e.style.textAlign = value.slice(11);
        }
      }
      clean(c, e);
      into.append(e);
    }
  }
}

export function drawMath(el) {
  try {
    window.temml.render(el.dataset.tex, el, { displayMode: el.classList.contains("big"), throwOnError: false, trust: false, maxExpand: 500, errorColor: "currentColor" });
  } catch {
    el.textContent = el.dataset.tex;
  }
}

/** Splits off the --- properties --- at the top. */
export function properties(text) {
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!m) {
    return { props: [], body: text, offset: 0 };
  }
  const props = [];
  for (const line of m[1].split("\n")) {
    const kv = /^([^\s:#][^:]*):\s*(.*)$/.exec(line);
    if (kv) {
      props.push([kv[1].trim(), kv[2].replace(/^\[(.*)\]$/, "$1").replace(/^(["'])(.*)\1$/, "$2")]);
    } else if (/^\s*- /.test(line) && props.length) {
      const last = props.at(-1);
      last[1] += (last[1] ? ", " : "") + line.replace(/^\s*- /, "").trim();
    }
  }
  return { props, body: text.slice(m[0].length), offset: m[0].split("\n").length - 1 };
}

/**
 * render(text, {picture(target) -> url or null, exists(target) -> bool,
 *               embed(target) -> Promise<{text, title}> or null})
 */
export function render(text, host, depth = 0) {
  const out = document.createDocumentFragment();
  const { props, body, offset } = properties(text);
  if (props.length && !depth) {
    const dl = document.createElement("dl");
    dl.className = "props";
    for (const [k, v] of props) {
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      if (/^tags?$/i.test(k)) {
        for (const tag of v.split(/[,\s]+/).filter(Boolean)) {
          const a = document.createElement("a");
          a.className = "tag";
          a.dataset.tag = tag.replace(/^#/, "");
          a.textContent = `#${a.dataset.tag}`;
          dd.append(a, " ");
        }
      } else {
        dd.textContent = v;
      }
      dl.append(dt, dd);
    }
    out.append(dl);
  }
  clean(new DOMParser().parseFromString(md.render(body), "text/html").body, out);

  for (const el of out.querySelectorAll(".math")) {
    drawMath(el);
  }
  for (const el of out.querySelectorAll(".kd-live")) {
    host.live(el);
  }
  for (const li of out.querySelectorAll("li[data-line]")) {
    const first = li.firstElementChild?.localName == "p" ? li.firstElementChild.firstChild : li.firstChild;
    const m = first?.nodeType == Node.TEXT_NODE && /^\[([ xX])\]\s/.exec(first.data);
    if (m) {
      first.data = first.data.slice(m[0].length);
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = m[1] != " ";
      box.disabled = depth > 0;
      box.dataset.line = Number(li.dataset.line) + offset;
      first.before(box);
      li.classList.add("task");
      li.classList.toggle("done", box.checked);
    }
  }
  for (const q of out.querySelectorAll("blockquote")) {
    const p = q.firstElementChild;
    const t = p?.localName == "p" ? p.firstChild : null;
    const m = t?.nodeType == Node.TEXT_NODE && /^\[!([\w-]+)\][+-]?[ \t]*/.exec(t.data);
    if (m) {
      const type = m[1].toLowerCase();
      const title = document.createElement("div");
      title.className = "callout-title";
      t.data = t.data.slice(m[0].length);
      while (p.firstChild && p.firstChild.localName != "br") {
        title.append(p.firstChild);
      }
      p.firstChild?.remove();
      if (!p.textContent.trim() && !p.firstElementChild) {
        p.remove();
      }
      if (!title.textContent.trim() && !title.firstElementChild) {
        title.textContent = type[0].toUpperCase() + type.slice(1);
      }
      q.prepend(title);
      q.className = `callout ${/^(warn|caution|attention|danger|error|bug|fail|missing)/.test(type) ? "warm" : ""}`;
    }
  }
  for (const a of out.querySelectorAll("a")) {
    a.tabIndex = 0;
    a.setAttribute("role", "link");
    if (a.dataset.note && !host.exists(a.dataset.note)) {
      a.classList.add("missing");
      a.title = "This note doesn't exist yet. Click to make it.";
    } else if (a.dataset.url) {
      a.title = a.dataset.url;
      momentOf(a.dataset.url) && a.classList.add("kd-time");
    }
  }
  for (const s of out.querySelectorAll(".picture, .embed")) {
    const target = s.dataset.src ?? s.dataset.note;
    let src = target;
    try {
      src = decodeURIComponent(target);
    } catch {}
    if (!depth && host.ink?.(src)) {
      const box = document.createElement("span");
      box.className = "kd-ink";
      box.dataset.target = src;
      box.dataset.width = /(?:^|\|)(\d+)(?:x\d+)?$/.exec(s.dataset.label)?.[1] ?? "";
      s.replaceWith(box);
      continue;
    }
    const run = isPage(src.split("|")[0]) && host.viewer?.(src);
    if (run) {
      s.replaceWith(spot(run, tallOf(s.dataset.label), src));
      continue;
    }
    const url = host.picture(src);
    if (url) {
      const img = document.createElement("img");
      img.src = url;
      img.loading = "lazy";
      img.dataset.target = target;
      const w = /(?:^|\|)(\d+)(?:x\d+)?$/.exec(s.dataset.label);
      if (w) {
        img.width = w[1];
      }
      img.alt = w ? "" : s.dataset.label;
      s.replaceWith(img);
    } else if (/^https?:/i.test(target)) {
      // Not fetched by itself: a note shouldn't phone home.
      const a = document.createElement("a");
      a.dataset.url = target;
      a.tabIndex = 0;
      a.setAttribute("role", "link");
      a.className = "chip";
      a.textContent = `Picture: ${s.dataset.label || new URL(target).host}`;
      s.replaceWith(a);
    } else if (s.classList.contains("embed") && depth < 2) {
      host.embed(target)?.then(({ text: inner, title }) => {
        const box = document.createElement("section");
        box.className = "embedded";
        const head = document.createElement("a");
        head.className = "wiki";
        head.dataset.note = target;
        head.tabIndex = 0;
        head.textContent = title;
        box.append(head, render(inner, host, depth + 1));
        s.replaceWith(box);
      }).catch(() => (s.textContent = `Couldn't find “${target}”`));
      s.textContent = target;
    } else {
      s.textContent = `Couldn't find “${target}”`;
      s.classList.add("lost");
    }
  }
  return out;
}
