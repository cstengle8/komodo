/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The pen on web pages. The ink lives in a layer of the browser's own on top
 * of the page: it scrolls with it, and the website can't see that it's there.
 * Every mark holds on to words, pictures or equations of the page, so it finds
 * its place again when the window is resized or the page comes back changed.
 *
 * PDFs are drawn on page by page instead, see KomodoPdf.
 *
 * None of this is loaded for a page without marks until the pen comes out.
 */

import * as Ink from "chrome://browser/content/komodo/KomodoInk.sys.mjs";
import { ICONS } from "chrome://browser/content/komodo/icons.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PdfPages: "chrome://browser/content/komodo/KomodoPdf.sys.mjs",
  gather: "chrome://browser/content/komodo/shop.sys.mjs",
});

const NS = "http://www.w3.org/2000/svg";
const HTML = "http://www.w3.org/1999/xhtml";
const HOLE = "\uFFFC";
const SKIP = new Set(["script", "style", "noscript", "template", "textarea", "select", "option", "head", "title", "datalist", "audio"]);
const THING = new Set(["img", "video", "canvas", "svg", "iframe", "object", "embed", "math", "mjx-container"]);
const INLINE = new Set(["a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "dfn", "em", "font", "i", "ins", "kbd", "label", "mark", "q", "s", "samp", "small", "span", "strong", "sub", "sup", "time", "tt", "u", "var", "wbr"]);
const NOSPACES = /[\u0E00-\u0E7F\u3040-\u30FF\u3400-\u9FFF]/;
const MOUSE = ["pointerdown", "pointermove", "pointerup", "pointercancel", "pointerover", "pointerout", "mousedown", "mousemove", "mouseup", "mouseover", "mouseout", "click", "dblclick", "auxclick", "contextmenu", "dragstart", "selectstart", "touchstart", "touchmove", "touchend"];
const LONGEST = 3e6; // characters of page text to look through

const CSS = `
  :host { all: initial; }
  .layer { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; pointer-events: none; }
  .hi { opacity: .35; }
  .flash { animation: flash .5s ease-in-out 3; }
  @keyframes flash { 50% { opacity: .15; } }
  .shield { position: absolute; pointer-events: auto; cursor: crosshair; }
  .away .shield { pointer-events: none; }
  .strip {
    position: fixed; left: 50%; bottom: 18px; translate: -50% 0; display: flex; align-items: center; gap: 1px; padding: 4px 6px;
    border-radius: 999px; pointer-events: auto; cursor: default; user-select: none; color: #17262b;
    background: rgb(244 250 250 / .86); backdrop-filter: blur(14px) saturate(1.4);
    box-shadow: 0 4px 18px rgb(0 0 0 / .28), 0 0 0 1px rgb(0 0 0 / .08), inset 0 1px 0 rgb(255 255 255 / .5);
    font: 12.5px/1.3 system-ui, sans-serif;
  }
  .strip.dark { color: #e9f3f2; background: rgb(24 36 40 / .86); box-shadow: 0 4px 18px rgb(0 0 0 / .4), 0 0 0 1px rgb(255 255 255 / .1), inset 0 1px 0 rgb(255 255 255 / .14); }
  .b { width: 30px; height: 30px; border-radius: 999px; display: grid; place-items: center; }
  .b:hover { background: rgb(128 150 150 / .22); }
  .b.on { background: rgb(20 150 140 / .28); }
  .b svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
  .dot::before { content: ""; width: 14px; height: 14px; border-radius: 50%; background: var(--dot); box-shadow: 0 0 0 1px rgb(150 172 172 / .55); }
  .dot { width: 24px; }
  .width::before { content: ""; width: 16px; height: var(--thick); border-radius: 9px; background: currentColor; }
  .gap { width: 1px; height: 18px; margin: 0 5px; background: currentColor; opacity: .2; }
  .toast { position: fixed; left: 50%; bottom: 74px; translate: -50% 0; max-width: 420px; padding: 8px 14px; border-radius: 12px; pointer-events: none; color: #e9f3f2; background: rgb(24 36 40 / .92); font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 4px 18px rgb(0 0 0 / .3); }
  .tip { bottom: 62px; padding: 4px 10px; border-radius: 8px; font-size: 12px; }
  [hidden] { display: none !important; }
  @media print { .strip, .toast { display: none; } }
`;

export class KomodoMarksChild extends JSWindowActorChild {
  #key = null;
  #marks = [];
  #on = false;
  #hidden = false;
  #set = { tool: "pen", pen: 0, hi: 4, size: 1 };
  #content = null; // the browser's layer over the page
  #ui = null;
  #page = null; // {text, words, nodes, roots}
  #refs = new Map(); // mark -> for each part, [ref or null, ...]
  #shown = new Map(); // mark -> {dx, dy} | {runs}, g, sig
  #lost = "";
  #undo = [];
  #redo = [];
  #stroke = null;
  #last = null;
  #watch = null;
  #frame = 0;
  #timer = 0;
  #looked = 0;
  #cost = 0;
  #sheet = null;
  #dead = false;
  #pdf = null;

  get #win() {
    return this.contentWindow;
  }

  get #doc() {
    return this.document;
  }

  receiveMessage({ name, data }) {
    switch (name) {
      case "load":
        this.#load(data);
        break;
      case "pen":
        this.#set = { ...this.#set, ...data.tools };
        this.#pen(data.on ?? !this.#on);
        break;
      case "find":
        this.#find(data);
        break;
      case "pdf":
        return this.#open();
      case "paper":
        return this.#source();
      case "product":
        return this.#product(data);
      case "bytes":
        return this.#pdf?.bytes() ?? null;
      case "copied":
        return this.#pdf?.isCopy(Ink.cleanMarks(data)) ?? false;
      case "copy":
        return this.#pdf.copy(this.#marks);
      case "page":
        data && this.#pdf?.go(data);
        return this.#pdf?.page ?? null;
      case "size": {
        const { scrollWidth: width, scrollHeight: height } = this.#doc.scrollingElement ?? this.#doc.documentElement;
        return { width, height };
      }
      case "hide":
        this.#hidden = data;
        this.#draw();
        break;
    }
    return undefined;
  }

  didDestroy() {
    this.#dead = true;
    this.#unwatch();
    try {
      this.#pdf?.stop();
    } catch {} // the page is already gone
  }

  /** The PDF viewer, once it shows something: what PDF is it? */
  async #open() {
    if (!this.#pdf) {
      const pdf = new lazy.PdfPages(this.#win, () => this.#soon());
      if (!(await pdf.ready(() => this.#dead))) {
        return null;
      }
      this.#pdf ??= pdf;
      this.#win.windowRoot.addEventListener("beforeprint", e => {
        e.target == this.#doc || e.target == this.#win ? this.#hidden || !this.#marks.length || this.#pdf.print(this.#marks) : null;
      }, true);
    }
    return { ...(await this.#pdf.info()), title: this.#doc.title };
  }

  /** What the page says about the paper on it: its <meta> tags, or the first page of the PDF. */
  async #source() {
    if (this.#doc.nodePrincipal.originNoSuffix == "resource://pdf.js") {
      return (await this.#open()) && this.#pdf.paper();
    }
    if (this.#doc.readyState == "loading") {
      await new Promise(done => this.#win.addEventListener("DOMContentLoaded", done, { once: true, mozSystemGroup: true }));
    }
    const meta = [];
    for (const e of this.#doc.querySelectorAll("meta[name][content], meta[property][content]")) {
      const name = e.getAttribute("name") ?? e.getAttribute("property");
      if (/^(?:(?:bepress_)?citation_|dc(?:terms)?[.:]|prism[.:]|eprints[.:]|doi$|publication_doi$)/i.test(name)) {
        meta.push([name.slice(0, 60), e.getAttribute("content").slice(0, 8000)]);
      }
      if (meta.length > 1500) {
        break;
      }
    }
    return { meta, title: this.#doc.title.slice(0, 500) };
  }

  /** What a store's page says about the thing it sells. settle: it may still be loading. */
  async #product({ brief = false, settle = false } = {}) {
    if (this.#doc.nodePrincipal.originNoSuffix == "resource://pdf.js") {
      return null;
    }
    for (let i = 0; i < (settle ? 60 : 20) && this.#doc.readyState != "complete" && !this.#dead; i++) {
      await new Promise(done => this.#win.setTimeout(done, 200));
    }
    if (settle) {
      await new Promise(done => this.#win.setTimeout(done, 1200));
    }
    return this.#dead ? null : lazy.gather(this.#doc, this.#win, brief);
  }

  async #load({ key, marks, pen, find }) {
    if (this.#doc.readyState == "loading") {
      await new Promise(done => this.#win.addEventListener("DOMContentLoaded", done, { once: true, mozSystemGroup: true }));
    }
    if (this.#dead) {
      return;
    }
    if (key != this.#key) {
      this.#pen(false);
      this.#hidden = false;
    }
    this.#key = key;
    this.#marks = Ink.cleanMarks(marks);
    this.#undo = [];
    this.#redo = [];
    this.#last = null;
    this.#refs.clear();
    this.#shown.forEach(o => o.g.remove());
    this.#shown.clear();
    this.#lost = "";
    if (this.#pdf) {
      this.#draw();
    } else if (this.#marks.length) {
      this.#attach();
      this.#look(true);
      this.#watchPage();
    } else if (!this.#on) {
      this.#unwatch();
    }
    if (pen) {
      this.#set = { ...this.#set, ...pen.tools };
      this.#pen(pen.on);
    }
    find != null && this.#find(find);
  }

  // ---- The layer on top ----

  #attach() {
    if (this.#content || !this.#doc.documentElement) {
      return;
    }
    this.#content = this.#doc.insertAnonymousContent();
    const { root } = this.#content;
    const sheet = new this.#win.CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];
    const layer = this.#svg("svg", { class: "layer", "aria-hidden": "true" });
    const under = this.#svg("g");
    const over = this.#svg("g");
    const live = this.#svg("g");
    layer.append(under, over, live);
    const shields = this.#el("div");
    root.append(shields, layer);
    this.#ui = { root, layer, under, over, live, shields };
  }

  #el(tag, cls = null, attrs = {}) {
    const e = this.#doc.createElementNS(HTML, tag);
    cls && (e.className = cls);
    Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v));
    return e;
  }

  #svg(tag, attrs = {}) {
    const e = this.#doc.createElementNS(NS, tag);
    Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v));
    return e;
  }

  #path(s, d, dark) {
    return this.#svg("path", { d, class: s.t, fill: Ink.COLORS[s.c][dark ? "dark" : "light"] });
  }

  // ---- The page underneath ----

  /** The page as one long text, and where each word of it lives. */
  #read() {
    const body = this.#doc.body ?? this.#doc.documentElement;
    const nodes = [];
    const words = [];
    const roots = [];
    const text = [];
    let n = 0;
    let block = null;
    const add = s => {
      text.push(s);
      n += s.length;
    };
    const word = (node, a, s) => {
      Ink.normal(s) && words.push({ from: n + a.at, to: n + a.at + s.length, node, a: a.raw, b: a.raw + s.length });
    };
    const thing = (el, kind, name) => {
      add(" ");
      const s = HOLE + name.replace(/\s+/g, "").slice(-40);
      const first = words.length;
      words.push({ from: n, to: n + s.length, node: el, thing: kind });
      nodes.push({ node: el, first, last: words.length });
      add(`${s} `);
    };
    const walk = (parent, box) => {
      const shadow = parent.openOrClosedShadowRoot;
      if (shadow && parent.localName != "input" && !parent.isNativeAnonymous) {
        roots.push(shadow);
      }
      const slotted = parent.localName == "slot" ? parent.assignedNodes() : [];
      const list = slotted.length ? slotted : (shadow && !shadow.isUAWidget?.() ? shadow : parent).childNodes;
      for (const node of list) {
        if (n > LONGEST) {
          return;
        }
        if (node.nodeType == 3) {
          const raw = node.data;
          if (!/\S/.test(raw)) {
            raw && add(" ");
            continue;
          }
          if (block != box) {
            add(" ");
            block = box;
          }
          const first = words.length;
          // Runs of spaces and line breaks in the source don't show, so they don't count.
          let out = "";
          let end = 0;
          for (const m of raw.matchAll(/\S+/g)) {
            out += m.index > end || (!end && m.index) ? " " : "";
            const at = out.length;
            if (NOSPACES.test(m[0]) && m[0].length > 2) {
              for (const p of new Intl.Segmenter(undefined, { granularity: "word" }).segment(m[0])) {
                word(node, { at: at + p.index, raw: m.index + p.index }, p.segment);
              }
            } else {
              word(node, { at, raw: m.index }, m[0]);
            }
            out += m[0];
            end = m.index + m[0].length;
          }
          add(end < raw.length ? `${out} ` : out);
          words.length > first && nodes.push({ node, first, last: words.length });
        } else if (node.nodeType == 1) {
          const tag = node.localName;
          if (SKIP.has(tag)) {
            continue;
          }
          if (THING.has(tag)) {
            const src = tag == "math" || tag == "mjx-container" ? node.textContent : (node.getAttribute("src") ?? node.getAttribute("data") ?? "").replace(/^data:.*/s, "").replace(/[?#].*/, "").replace(/.*\//, "");
            thing(node, tag == "math" || tag == "mjx-container" ? "math" : "picture", src || tag);
          } else if (tag == "span" && (node.classList.contains("katex") || node.classList.contains("MathJax"))) {
            thing(node, "math", node.querySelector("annotation")?.textContent ?? node.textContent);
          } else if (tag == "br") {
            add(" ");
          } else {
            walk(node, INLINE.has(tag) ? box : node);
          }
        }
      }
    };
    walk(body, body);
    return { text: text.join(""), words, nodes, roots };
  }

  #fresh() {
    const t = this.#win.performance.now();
    this.#page = this.#read();
    this.#cost = this.#win.performance.now() - t;
    this.#looked = t;
    return this.#page;
  }

  /** The words at [from, to] of the text, as something that can be measured. */
  #ref([from, to]) {
    const { words } = this.#page;
    let [lo, hi] = [0, words.length - 1];
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      words[mid].from <= from ? (lo = mid) : (hi = mid - 1);
    }
    const w = words[lo];
    if (!w || from < w.from || from >= w.to) {
      return null;
    }
    if (w.thing) {
      return { node: w.node, thing: w.thing };
    }
    const a = w.a + from - w.from;
    const b = Math.min(w.b, a + to - from);
    return { node: w.node, a, b, s: w.node.data.slice(a, b) };
  }

  #whole = r => r.node.isConnected && (r.thing || r.node.data.slice(r.a, r.b) == r.s);

  /** Where something is on the page, from its top left corner. y is the middle. */
  #box(r) {
    let q;
    if (r.a === undefined) {
      q = r.node.getBoundingClientRect?.() ?? this.#rangeOf(r.node, 0, r.node.length).getBoundingClientRect();
    } else {
      q = this.#rangeOf(r.node, r.a, r.b).getBoundingClientRect();
    }
    return q.width && q.height ? { x: q.left + this.#win.scrollX, y: (q.top + q.bottom) / 2 + this.#win.scrollY, w: q.width, h: q.height } : null;
  }

  #range = null;
  #rangeOf(node, a, b) {
    this.#range ??= this.#doc.createRange();
    this.#range.setStart(node, a);
    this.#range.setEnd(node, b);
    return this.#range;
  }

  /** Looks up every mark that isn't holding on to anything right now. */
  #look(all = false) {
    if (this.#pdf) {
      this.#draw();
      return;
    }
    this.#stopTimer();
    const todo = this.#marks.filter(m => m.mode != "page" && (all || !this.#refs.get(m)?.every(p => p.every(r => !r || this.#whole(r)))));
    if (todo.length) {
      const { text } = this.#fresh();
      for (const m of todo) {
        const spots = m.parts.map(p => Ink.locate(p, text, true));
        if (spots.every(Boolean)) {
          this.#refs.set(m, spots.map(list => list.map(s => s && this.#ref(s))));
        } else {
          this.#refs.delete(m);
        }
      }
      if (this.#watch) {
        this.#page.roots.forEach(r => this.#watch.dom.observe(r, WATCHED));
      }
      this.#on || (this.#page = null);
    }
    this.#draw();
    const lost = this.#marks.flatMap((m, i) => (this.#refs.has(m) || m.mode == "page" ? [] : [i])).join();
    if (lost != this.#lost) {
      this.#lost = lost;
      this.sendAsyncMessage("lost", { key: this.#key, lost: lost ? lost.split(",").map(Number) : [] });
    }
  }

  #watchPage() {
    if (this.#watch || this.#pdf) {
      return;
    }
    const [win, doc] = [this.#win, this.#doc];
    const soon = () => this.#soon();
    const dom = new win.MutationObserver(list => {
      if (list.some(m => m.type != "attributes")) {
        this.#page = null;
        // A page that never sits still only gets looked at now and then.
        const wait = Math.max(200, this.#cost * 25) - (win.performance.now() - this.#looked);
        this.#timer ||= win.setTimeout(() => this.#look(), Math.max(120, wait));
      }
      soon();
    });
    dom.observe(this.#doc, WATCHED);
    const size = new win.ResizeObserver(soon);
    size.observe(this.#doc.documentElement);
    this.#doc.body && size.observe(this.#doc.body);
    const opts = { capture: true, passive: true, mozSystemGroup: true };
    // Only what sticks to the window or scrolls by itself has to be moved along.
    const scroll = e => (e.target != doc || this.#sticky) && soon();
    const leave = () => this.#pen(false);
    win.addEventListener("scroll", scroll, opts);
    win.addEventListener("pagehide", leave, opts);
    for (const type of ["load", "transitionend", "animationend", "resize", "toggle"]) {
      win.addEventListener(type, soon, opts);
    }
    this.#doc.fonts.addEventListener("loadingdone", soon);
    this.#watch = {
      dom,
      stop: () => {
        dom.disconnect();
        size.disconnect();
        win.removeEventListener("scroll", scroll, opts);
        win.removeEventListener("pagehide", leave, opts);
        for (const type of ["load", "transitionend", "animationend", "resize", "toggle"]) {
          win.removeEventListener(type, soon, opts);
        }
      },
    };
  }

  #unwatch() {
    try {
      this.#watch?.stop();
      this.#guards?.();
    } catch {} // the page is already gone
    this.#watch = null;
  }

  #soon() {
    if (!this.#frame && !this.#dead) {
      this.#frame = this.#win.requestAnimationFrame(() => {
        this.#frame = 0;
        this.#dead || this.#draw();
      });
    }
  }

  #stopTimer() {
    this.#timer && this.#win.clearTimeout(this.#timer);
    this.#timer = 0;
  }

  // ---- Showing the ink ----

  #sticky = false;

  #edge(m, r) {
    // Writing in the margin keeps its distance from the side of the text it's next to.
    let el = r.node.nodeType == 1 ? r.node : r.node.parentElement;
    while (el?.parentElement && INLINE.has(el.localName)) {
      el = el.parentElement;
    }
    const q = el.getBoundingClientRect();
    return (m.right ? q.right : q.left) + this.#win.scrollX;
  }

  #middle() {
    return this.#doc.documentElement.clientWidth / 2;
  }

  /** What's behind something: is it dark? And what cuts it off when it scrolls? */
  #ground(node) {
    let dark = null;
    let clip = null;
    let stuck = false;
    let out = false;
    const { innerWidth, innerHeight } = this.#win;
    for (let el = node?.nodeType == 1 ? node : node?.flattenedTreeParentNode ?? node?.parentNode; el; el = el.flattenedTreeParentNode ?? el.parentNode ?? el.host) {
      if (el.nodeType != 1) {
        continue;
      }
      const cs = this.#win.getComputedStyle(el);
      const c = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?/.exec(cs.backgroundColor);
      if (dark === null && c && (c[4] ?? 1) > 0.5) {
        dark = c[1] * 0.299 + c[2] * 0.587 + c[3] * 0.114 < 118;
      }
      if (el == this.#doc.body || el == this.#doc.documentElement) {
        continue;
      }
      if (cs.position == "fixed" || cs.position == "sticky") {
        stuck = true;
      }
      if (!out && /auto|scroll|hidden|clip/.test(cs.overflowX + cs.overflowY) && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)) {
        const q = el.getBoundingClientRect();
        const x0 = Math.max(clip?.x0 ?? -Infinity, q.left);
        const y0 = Math.max(clip?.y0 ?? -Infinity, q.top);
        clip = { x0, y0, x1: Math.max(x0, Math.min(clip?.x1 ?? Infinity, q.right)), y1: Math.max(y0, Math.min(clip?.y1 ?? Infinity, q.bottom)) };
      }
      out ||= cs.position == "fixed";
    }
    if (clip && clip.x0 <= 0 && clip.y0 <= 0 && clip.x1 >= innerWidth - 20 && clip.y1 >= innerHeight) {
      clip = null; // the whole window
    }
    dark ??= /dark/.test(this.#win.getComputedStyle(this.#doc.documentElement).colorScheme) && this.#win.matchMedia("(prefers-color-scheme: dark)").matches;
    return { dark, clip, stuck };
  }

  #draw() {
    if (this.#dead || !this.#win) {
      return;
    }
    if (this.#pdf) {
      this.#pdf.draw(this.#hidden ? [] : this.#marks);
      this.#win.requestIdleCallback(() => this.#dead || this.#pdf.prepare(this.#marks).catch(() => {}));
      return;
    }
    if (!this.#ui) {
      return;
    }
    const { scrollX, scrollY } = this.#win;
    this.#sticky = false;
    const keep = new Set();
    // Measure everything first, then draw, so the page is only laid out once.
    const plan = [];
    for (const m of this.#hidden ? [] : this.#marks) {
      const refs = this.#refs.get(m);
      if (!refs && m.mode != "page") {
        continue;
      }
      const now = (refs ?? []).map(p => p.map(r => r && r.node.isConnected && this.#box(r)));
      const first = refs?.[0].find(r => r?.node.isConnected);
      const where = Ink.settle(m, now, m.mode == "side" && first ? this.#edge(m, first) : this.#middle());
      if (!where) {
        continue;
      }
      plan.push([m, where, now, this.#ground(first?.node ?? this.#doc.body)]);
    }
    for (const [m, where, now, { dark, clip, stuck }] of plan) {
      this.#sticky ||= stuck;
      let o = this.#shown.get(m);
      if (!o) {
        this.#shown.set(m, (o = { g: this.#svg("svg", { overflow: "visible" }), h: this.#svg("svg", { overflow: "visible" }) }));
        o.g.append(this.#svg("g"));
        o.h.append(this.#svg("g"));
      }
      const sig = `${dark}|${m.strokes.map(s => s.id)}|${where.bend ? JSON.stringify(now.map(p => p.map(b => b && [b.x, b.y, b.w, b.h].map(Math.round)))) : ""}`;
      if (o.sig != sig) {
        o.sig = sig;
        o.runs = where.bend ? new Map(m.strokes.map(s => [s, where.bend(s)])) : null;
        const make = s => this.#path(s, (o.runs?.get(s) ?? [s]).map(r => Ink.pathOf(r)).join(""), dark);
        o.g.firstChild.replaceChildren(...m.strokes.filter(s => s.t != "hi").map(make));
        o.h.firstChild.replaceChildren(...m.strokes.filter(s => s.t == "hi").map(make));
        this.#ui.over.append(o.g);
        this.#ui.under.append(o.h);
      }
      [o.dx, o.dy] = where.bend ? [0, 0] : [where.dx, where.dy];
      for (const svg of [o.g, o.h]) {
        // Cut off where the scrolling box it's in ends.
        const [cx, cy] = clip ? [clip.x0 + scrollX, clip.y0 + scrollY] : [0, 0];
        svg.setAttribute("x", cx);
        svg.setAttribute("y", cy);
        svg.setAttribute("overflow", clip ? "hidden" : "visible");
        svg.setAttribute("width", clip ? clip.x1 - clip.x0 : 1);
        svg.setAttribute("height", clip ? clip.y1 - clip.y0 : 1);
        svg.firstChild.setAttribute("transform", `translate(${(o.dx - cx).toFixed(1)} ${(o.dy - cy).toFixed(1)})`);
      }
      keep.add(m);
    }
    for (const [m, o] of this.#shown) {
      if (!keep.has(m)) {
        o.g.remove();
        o.h.remove();
        this.#shown.delete(m);
      }
    }
    this.#on && this.#shieldUp();
  }

  #find(i) {
    const m = this.#marks[i];
    this.#hidden = false;
    if (this.#pdf) {
      this.#draw();
      m && this.#pdf.find(m);
      return;
    }
    this.#look();
    const r = this.#refs.get(m)?.[0].find(Boolean);
    if (r) {
      const el = r.node.nodeType == 1 ? r.node : r.node.parentElement;
      // Open anything it's folded into.
      for (let p = el; p; p = p.parentElement) {
        p.localName == "details" && (p.open = true);
      }
      el.scrollIntoView({ block: "center", behavior: "instant" });
      const b = this.#box(r);
      b && el.getBoundingClientRect().height > this.#win.innerHeight && this.#win.scrollTo({ top: b.y - this.#win.innerHeight / 2, behavior: "instant" });
    } else if (m?.mode == "page") {
      const b = Ink.bounds(m.strokes);
      this.#win.scrollTo({ top: (b.y0 + b.y1) / 2 - this.#win.innerHeight / 2, behavior: "instant" });
    } else {
      m && this.#say("Those words aren't on the page anymore, so I can't show where this was.");
      return;
    }
    this.#draw();
    const o = this.#shown.get(m);
    for (const g of o ? [o.g, o.h] : []) {
      g.classList.remove("flash");
      this.#win.requestAnimationFrame(() => g.classList.add("flash"));
      this.#win.setTimeout(() => g.classList.remove("flash"), 1700);
    }
  }

  #say(text, cls = "toast", time = 3600) {
    this.#attach();
    this.#ui.toast?.remove();
    const t = this.#el("div", cls, { role: "status" });
    t.textContent = text;
    this.#ui.root.append((this.#ui.toast = t));
    time && this.#win.setTimeout(() => t.remove(), time);
  }

  // ---- The pen ----

  #guards = null;

  #pen(on) {
    if (on == this.#on) {
      on && this.#dress();
      return;
    }
    const win = this.#win;
    if (!on) {
      this.#drop();
      this.#on = false;
      this.#guards?.();
      this.#guards = null;
      this.#ui.strip.hidden = true;
      this.#ui.toast?.remove();
      this.#ui.shields.replaceChildren();
      win.windowUtils.removeSheetUsingURIString(this.#sheet, win.windowUtils.USER_SHEET);
      this.#page = null;
      this.#marks.length || this.#unwatch();
      this.sendAsyncMessage("pen", false);
      return;
    }
    if (!this.#key || !this.#doc.documentElement) {
      return;
    }
    this.#on = true;
    this.#hidden = false;
    this.#attach();
    this.#ui.strip || this.#makeStrip();
    this.#ui.strip.hidden = false;
    this.#ui.strip.classList.toggle("dark", this.#ground(this.#doc.body).dark);
    this.#dress();
    this.#doc.activeElement?.blur?.();
    win.focus();
    this.#sheet = `data:text/css,${encodeURIComponent(this.#pdf ? "#viewerContainer, #viewerContainer * { cursor: crosshair !important; user-select: none !important; touch-action: pan-x pan-y pinch-zoom !important; }" : "* { cursor: crosshair !important; user-select: none !important; touch-action: pan-x pan-y pinch-zoom !important; }")}`;
    win.windowUtils.loadSheetUsingURIString(this.#sheet, win.windowUtils.USER_SHEET);
    const root = win.windowRoot;
    const mouse = e => this.#guard(e);
    const key = e => this.#keys(e);
    const wheel = e => {
      if (this.#stroke) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    MOUSE.forEach(t => root.addEventListener(t, mouse, { capture: true, passive: false }));
    root.addEventListener("keydown", key, true);
    root.addEventListener("wheel", wheel, { capture: true, passive: false });
    this.#guards = () => {
      MOUSE.forEach(t => root.removeEventListener(t, mouse, { capture: true }));
      root.removeEventListener("keydown", key, true);
      root.removeEventListener("wheel", wheel, { capture: true });
    };
    this.#watchPage();
    this.#draw();
    // Reads the page while the hand is still on its way, so the first stroke doesn't wait for it.
    this.#pdf || win.requestIdleCallback(() => this.#on && !this.#dead && (this.#page ??= this.#fresh()));
    this.sendAsyncMessage("pen", true);
  }

  #makeStrip() {
    const strip = this.#el("div", "strip", { role: "toolbar", "aria-label": "Pen" });
    const add = (name, label, run, cls = "", data = {}) => {
      const b = this.#el("div", `b ${cls}`, { role: "button", "aria-label": label });
      if (ICONS[name]) {
        const s = this.#svg("svg", { viewBox: "0 0 20 20" });
        s.append(this.#svg("path", { d: ICONS[name] }));
        b.append(s);
      }
      strip.append(b);
      return { el: b, label, run, ...data };
    };
    const gap = () => strip.append(this.#el("div", "gap"));
    const all = [];
    all.push(add("pen", "Pen (P)", () => this.#pick({ tool: "pen" }), "", { tool: "pen" }));
    all.push(add("marker", "Highlighter (H)", () => this.#pick({ tool: "hi" }), "", { tool: "hi" }));
    all.push(add("eraser", "Eraser (E, or the right mouse button)", () => this.#pick({ tool: "eraser" }), "", { tool: "eraser" }));
    gap();
    Ink.COLORS.forEach((c, i) => all.push(add(null, `${c.name} (${i + 1})`, () => this.#pick({ color: i }), "dot", { color: i })));
    gap();
    all.push(add(null, "Line width ([ and ])", () => this.#pick({ size: (this.#set.size + 1) % 3 }), "width", { width: true }));
    all.push(add("undo", "Undo (Ctrl+Z)", () => this.#step(this.#undo, this.#redo, "undo")));
    all.push(add("notes", "Type a note about this page (N)", () => this.sendAsyncMessage("note")));
    all.push(add("done", "Done (Esc)", () => this.#pen(false)));
    this.#ui.strip = strip;
    this.#ui.buttons = all;
    this.#ui.root.append(strip);
  }

  #pick(change) {
    const s = this.#set;
    if (change.tool) {
      s.tool = change.tool;
    }
    if (change.color !== undefined) {
      s.tool == "eraser" && (s.tool = "pen");
      s[s.tool] = change.color;
    }
    if (change.size !== undefined) {
      s.size = Math.max(0, Math.min(2, change.size));
    }
    this.sendAsyncMessage("tools", { ...s });
    this.#dress();
  }

  #dress() {
    const s = this.#set;
    const dark = this.#ui.strip.classList.contains("dark");
    for (const b of this.#ui.buttons) {
      const on = b.tool ? b.tool == s.tool : b.color !== undefined ? s.tool != "eraser" && s[s.tool] == b.color : false;
      b.el.classList.toggle("on", on);
      b.color !== undefined && b.el.style.setProperty("--dot", Ink.COLORS[b.color][dark && !this.#pdf ? "dark" : "light"]);
      b.width && b.el.style.setProperty("--thick", `${[2, 4, 7][s.size]}px`);
    }
  }

  #over(e) {
    const q = this.#ui.strip.getBoundingClientRect();
    if (e.clientX < q.left || e.clientX > q.right || e.clientY < q.top || e.clientY > q.bottom) {
      return null;
    }
    return this.#ui.buttons.find(b => {
      const r = b.el.getBoundingClientRect();
      return e.clientX >= r.left && e.clientX <= r.right;
    }) ?? {};
  }

  /** Pages from other sites inside this one would keep the pen for themselves. */
  #shieldUp() {
    const { scrollX, scrollY } = this.#win;
    const frames = [...this.#doc.querySelectorAll("iframe, object, embed")].map(f => f.getBoundingClientRect()).filter(q => q.width > 1 && q.height > 1);
    const sig = frames.map(q => [q.left + scrollX, q.top + scrollY, q.width, q.height].map(Math.round)).join();
    if (sig != this.#ui.sig) {
      this.#ui.sig = sig;
      this.#ui.shields.replaceChildren(...frames.map(q => {
        const d = this.#el("div", "shield");
        Object.assign(d.style, { left: `${q.left + scrollX}px`, top: `${q.top + scrollY}px`, width: `${q.width}px`, height: `${q.height}px` });
        return d;
      }));
    }
  }

  /** Asks the page something with the shields out of the way. */
  #aside(fn) {
    const { shields } = this.#ui;
    shields.classList.add("away");
    try {
      return fn();
    } finally {
      shields.classList.remove("away");
    }
  }

  /** The website doesn't hear about the mouse while the pen is out. */
  #guard(e) {
    const { documentElement: d } = this.#doc;
    const bar = e.clientX >= d.clientWidth && d.clientWidth && this.#win.innerWidth > d.clientWidth;
    // The PDF viewer's own buttons still work: other pages, zoom, search.
    if (this.#pdf && !this.#stroke && !this.#press && !this.#over(e) && !this.#pdf.inside(e.clientX, e.clientY)) {
      this.#tip(null);
      return;
    }
    if (!e.isTrusted || (bar && !this.#stroke) || (e.type.startsWith("touch") && !this.#stroke)) {
      return;
    }
    // Two fingers scroll and zoom as always.
    if (e.pointerType == "touch" && e.type == "pointerdown" && this.#stroke) {
      this.#drop();
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    switch (e.type) {
      case "pointerdown": {
        const b = this.#over(e);
        if (b) {
          this.#press = b;
        } else {
          this.#down(e);
        }
        break;
      }
      case "pointermove":
        if (this.#stroke) {
          this.#stroke.pointer == e.pointerId && this.#move(e);
        } else {
          this.#tip(this.#over(e));
        }
        break;
      case "pointerup":
        if (this.#press) {
          const b = this.#over(e);
          b == this.#press && b.run?.();
          this.#press = null;
        } else {
          this.#up(e);
        }
        break;
      case "pointercancel":
        this.#press = null;
        this.#up(e, true);
    }
  }

  #press = null;
  #hover = null;

  #tip(b) {
    if (b?.label != this.#hover?.label) {
      this.#hover = b;
      this.#ui.buttons.forEach(x => x.el.style.removeProperty("cursor"));
      b?.label ? this.#say(b.label, "toast tip", 0) : this.#ui.toast?.classList.contains("tip") && this.#ui.toast.remove();
    }
  }

  #keys(e) {
    if (!e.isTrusted || (this.#pdf && /^(input|select|textarea)$/.test(this.#doc.activeElement?.localName))) {
      return;
    }
    const key = e.key.toLowerCase();
    if (e.ctrlKey && !e.altKey && (key == "z" || key == "y")) {
      key == "y" || e.shiftKey ? this.#step(this.#redo, this.#undo, "do") : this.#step(this.#undo, this.#redo, "undo");
    } else if (e.ctrlKey || e.altKey || e.metaKey) {
      return;
    } else if (key == "escape") {
      this.#stroke ? this.#drop() : this.#pen(false);
    } else if (key == "p" || key == "h" || key == "e") {
      this.#pick({ tool: { p: "pen", h: "hi", e: "eraser" }[key] });
    } else if (key == "n") {
      this.sendAsyncMessage("note");
    } else if (/^[1-5]$/.test(key)) {
      this.#pick({ color: key - 1 });
    } else if (key == "[" || key == "]") {
      this.#pick({ size: this.#set.size + (key == "]" ? 1 : -1) });
    } else if (key.length > 1 || key == " ") {
      return; // scrolling and the like
    }
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  #down(e) {
    if (this.#stroke || e.button == 1) {
      return;
    }
    const erase = this.#set.tool == "eraser" || e.button == 2 || e.button == 5;
    const t = this.#set.tool == "hi" ? "hi" : "pen";
    const page = this.#pdf?.at(e.clientX, e.clientY);
    if (this.#pdf && !page) {
      return;
    }
    const under = this.#aside(() => this.#doc.elementFromPoint(e.clientX, e.clientY));
    this.#stroke = {
      pointer: e.pointerId, erase, wiped: [], pen: e.pointerType == "pen",
      page, dark: !page && this.#ground(under).dark,
      s: { t, c: this.#set[t], w: Ink.SIZES[t][this.#set.size], p: [], f: [] },
    };
    this.#add(e);
  }

  #move(e) {
    const all = e.getCoalescedEvents?.() ?? [];
    const last = all.at(-1);
    (last && Math.hypot(last.clientX - e.clientX, last.clientY - e.clientY) < 2 ? all : [e]).forEach(x => this.#add(x));
  }

  #add(e) {
    const k = this.#stroke;
    const { p, f } = k.s;
    const [x, y] = [e.clientX + this.#win.scrollX, e.clientY + this.#win.scrollY];
    if (k.erase) {
      this.#wipe(k.x ?? x, k.y ?? y, x, y);
      [k.x, k.y] = [x, y];
      return;
    }
    if (e.shiftKey && p.length > 2) {
      p.length = 2;
      f.length = 1;
    } else if (p.length && Math.hypot(x - p.at(-2), y - p.at(-1)) < 0.4) {
      return;
    }
    p.push(x, y);
    f.push(k.pen ? e.pressure || 0.5 : 0.5);
    k.frame ||= this.#win.requestAnimationFrame(() => {
      k.frame = 0;
      this.#stroke == k && this.#ui.live.replaceChildren(this.#path(k.s, Ink.pathOf({ ...k.s, f: k.pen ? f : null }), k.dark));
    });
  }

  #drop() {
    const k = this.#stroke;
    this.#stroke = null;
    this.#ui?.live.replaceChildren();
    if (k?.wiped.length) {
      const list = k.wiped;
      const step = {
        do: () => list.forEach(([m, s]) => this.#take(m, s)),
        undo: () => list.toReversed().forEach(([m, s, at, i]) => {
          this.#marks.includes(m) || this.#marks.splice(at, 0, m);
          m.strokes.splice(i, 0, s);
        }),
      };
      this.#undo.push(step);
      this.#redo = [];
      this.#save();
    }
  }

  #up(e, cancel = false) {
    const k = this.#stroke;
    if (k?.pointer != e.pointerId) {
      return;
    }
    if (k.erase || cancel) {
      this.#drop();
      return;
    }
    this.#stroke = null;
    k.pen || delete k.s.f;
    k.s.id = Ink.newId();
    k.page ? this.#paper(k.s, k.page) : this.#commit(k.s);
    this.#draw();
    this.#ui.live.replaceChildren();
  }

  #wipe(x0, y0, x1, y1) {
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 4));
    for (let i = 0; i <= n; i++) {
      const [x, y] = [x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n];
      if (this.#pdf) {
        for (const [m, s] of this.#pdf.hits(this.#marks, x, y, 7)) {
          this.#stroke.wiped.push([m, s, this.#marks.indexOf(m), m.strokes.indexOf(s)]);
          this.#take(m, s);
          this.#soon();
        }
        continue;
      }
      for (const [m, o] of [...this.#shown]) {
        for (const s of [...m.strokes]) {
          if ((o.runs?.get(s) ?? [s]).some(r => Ink.hits(r, x - o.dx, y - o.dy, 7))) {
            this.#stroke.wiped.push([m, s, this.#marks.indexOf(m), m.strokes.indexOf(s)]);
            this.#take(m, s);
            this.#soon();
          }
        }
      }
    }
  }

  #take(m, s) {
    const i = m.strokes.indexOf(s);
    i >= 0 && m.strokes.splice(i, 1);
    if (!m.strokes.length) {
      const j = this.#marks.indexOf(m);
      j >= 0 && this.#marks.splice(j, 1);
    }
  }

  #run(step) {
    step.do();
    this.#undo.push(step);
    this.#undo.length > 300 && this.#undo.shift();
    this.#redo = [];
    this.#save();
  }

  #step(from, to, way) {
    const s = from.pop();
    if (s) {
      this.#last = null;
      s[way]();
      to.push(s);
      this.#save();
      this.#look();
    }
  }

  #save() {
    this.sendAsyncMessage("save", { key: this.#key, marks: Ink.packMarks(this.#marks) });
  }

  // ---- What a stroke belongs to ----

  /** The words within reach of a stroke that can really be seen. */
  #around(b, pad) {
    this.#page ??= this.#fresh();
    const { words, nodes } = this.#page;
    const { scrollX, scrollY, innerWidth, innerHeight } = this.#win;
    const out = [];
    for (const { node, first, last } of nodes) {
      const q = node.nodeType == 1 ? node.getBoundingClientRect() : this.#rangeOf(node, 0, node.length).getBoundingClientRect();
      if (!q.width || !q.height || q.bottom + scrollY < b.y0 - pad || q.top + scrollY > b.y1 + pad || q.right + scrollX < b.x0 - pad || q.left + scrollX > b.x1 + pad) {
        continue;
      }
      for (let i = first; i < last; i++) {
        const w = words[i];
        const r = this.#box(w);
        if (r && r.y + r.h / 2 >= b.y0 - pad && r.y - r.h / 2 <= b.y1 + pad && r.x + r.w >= b.x0 - pad && r.x <= b.x1 + pad && !(w.thing && Math.min(r.w, r.h) < 9)) {
          out.push({ ...w, ...r });
        }
      }
    }
    const clear = o => {
      const [x, y] = [o.x + o.w / 2 - scrollX, o.y - scrollY];
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) {
        return true;
      }
      const el = o.node.nodeType == 1 ? o.node : o.node.parentElement ?? o.node.parentNode.host;
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
        return false;
      }
      const hit = this.#doc.elementFromPoint(x, y);
      if (!hit || el.contains(hit)) {
        return true;
      }
      for (let p = el; p; p = p.flattenedTreeParentNode ?? p.parentNode) {
        if (p == hit) {
          return true;
        }
      }
      return false;
    };
    const seen = this.#aside(() => out.filter(clear));
    return (seen.length ? seen : out).sort((m, n) => m.from - n.from);
  }

  #onto(s, meant, mark = null, edge = null) {
    let m = mark;
    let stroke;
    const move = (x, y) => ({ ...s, p: s.p.map((n, i) => n - (i % 2 ? y : x)) });
    if (m) {
      const { dx, dy } = this.#shown.get(m);
      stroke = move(dx, dy);
    } else if (meant) {
      const [ox, oy] = [meant.parts[0][0].x, meant.parts[0][0].y];
      const { text } = this.#page;
      m = {
        kind: "text",
        mode: meant.mode,
        col: 0,
        parts: meant.parts.map(list => Ink.describe(text, list.map(o => [o.from, o.to]), list.map(o => [0, 0, o.x - ox, o.y - oy, o.w, o.h]))),
        strokes: [],
      };
      const refs = meant.parts.map(list => list.map(o => (o.thing ? { node: o.node, thing: o.thing } : { node: o.node, a: o.a, b: o.b, s: o.node.data.slice(o.a, o.b) })));
      if (meant.mode == "side") {
        edge && (m.right = true);
        m.col = this.#edge(m, refs[0][0]) - ox;
      }
      this.#refs.set(m, refs);
      stroke = move(ox, oy);
    } else {
      m = { kind: "text", mode: "page", col: this.#middle(), parts: [], strokes: [] };
      stroke = move(0, 0);
    }
    this.#run({
      do: () => {
        m.strokes.push(stroke);
        this.#marks.includes(m) || this.#marks.push(m);
      },
      undo: () => this.#take(m, stroke),
    });
    this.#last = { mark: m, time: Date.now(), b: Ink.bounds([s]), loose: ["pin", "side", "page"].includes(m.mode) || (meant?.on ?? false) };
  }

  /** On a PDF: the stroke stays where it is, and only what it's about has to be found out. */
  #paper(drawn, page) {
    const s = this.#pdf.take(page, drawn);
    const b = Ink.bounds([s]);
    const last = this.#last;
    let m = null;
    if (last && last.mark.page == page && Date.now() - last.time < 5000 && s.t != "hi" && this.#marks.includes(last.mark) && this.#pdf.small(page, b, 46)) {
      // More of the same writing, or the head of an arrow.
      m = last.loose && this.#pdf.near(page, b, last.b, 34, 26) ? last.mark : last.ends?.some(e => this.#pdf.near(page, b, e, 34, 26)) ? last.mark : null;
    }
    const more = !!m;
    m ??= { kind: "pdf", page, ...this.#pdf.about(page, s), strokes: [] };
    this.#run({
      do: () => {
        m.strokes.push(s);
        this.#marks.includes(m) || this.#marks.push(m);
      },
      undo: () => this.#take(m, s),
    });
    const spot = i => ({ x0: s.p.at(i), x1: s.p.at(i), y0: s.p.at(i + 1), y1: s.p.at(i + 1) });
    this.#last = {
      mark: m, time: Date.now(), b, loose: ["pin", "page"].includes(m.mode),
      ends: more ? last.ends : m.mode == "link" ? [spot(0), { x0: s.p.at(-2), x1: s.p.at(-2), y0: s.p.at(-1), y1: s.p.at(-1) }] : null,
    };
  }

  #commit(s) {
    const { p } = s;
    const [x, y] = p;
    const b = Ink.bounds([s]);
    const last = this.#last;
    const near = last && Date.now() - last.time < 5000 && b.x0 < last.b.x1 + 34 && b.x1 > last.b.x0 - 34 && b.y0 < last.b.y1 + 26 && b.y1 > last.b.y0 - 26;
    const small = b.x1 - b.x0 < 46 && b.y1 - b.y0 < 46;
    const words = this.#around(b, 24);
    // Writing: small strokes that carry on where the last one was.
    if (near && small && s.t != "hi" && last.loose && this.#marks.includes(last.mark) && this.#shown.has(last.mark) && !this.#shown.get(last.mark).runs) {
      this.#onto(s, null, last.mark);
      return;
    }
    // An arrow's head goes with the end that it's on.
    if (near && small && s.t != "hi" && last.tip && this.#marks.includes(last.mark)) {
      const { tip } = last;
      const which = Math.hypot(x - tip.x0, y - tip.y0) < Math.hypot(x - tip.x1, y - tip.y1) ? 0 : 1;
      this.#onto(s, { mode: "pin", parts: [[last.ends[which]]] });
      this.#last = { ...last, time: Date.now() };
      return;
    }
    // On a picture or an equation: it goes along with that, and grows and shrinks with it.
    const inside = (o, px, py) => px >= o.x - 3 && px <= o.x + o.w + 3 && Math.abs(py - o.y) <= o.h / 2 + 3;
    const part = o => (Math.max(0, Math.min(b.x1, o.x + o.w) - Math.max(b.x0, o.x)) * Math.max(0, Math.min(b.y1, o.y + o.h / 2) - Math.max(b.y0, o.y - o.h / 2))) / Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
    const on = words.filter(o => o.thing && o.w * o.h > 1500 && ((inside(o, x, y) && inside(o, p.at(-2), p.at(-1))) || part(o) > 0.6)).sort((m, n) => m.w * m.h - n.w * n.h)[0];
    // Unless it's a backdrop that has words of its own on top.
    if (on && !words.some(o => !o.thing && inside(on, o.x + o.w / 2, o.y) && b.x0 < o.x + o.w && b.x1 > o.x && b.y0 < o.y + o.h / 2 && b.y1 > o.y - o.h / 2)) {
      this.#onto(s, { mode: "block", parts: [[on]], on: true });
      return;
    }
    const meant = Ink.meaning(s, b, words.filter(o => b.x0 - 18 <= o.x + o.w && b.x1 + 18 >= o.x));
    if (meant) {
      this.#onto(s, meant);
      if (meant.mode == "link") {
        this.#last.tip = { x0: x, y0: y, x1: p.at(-2), y1: p.at(-1) };
        this.#last.ends = meant.parts.map(q => q[0]);
      }
      return;
    }
    // Anywhere else it holds on to the closest word.
    let list = words.filter(o => o.thing != "picture" || o.w * o.h < 250000);
    if (!list.length) {
      list = this.#around(b, 320).filter(o => o.thing != "picture" || o.w * o.h < 250000);
    }
    if (!list.length) {
      this.#onto(s, null);
      return;
    }
    const [mx, my] = [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
    const far = o => Math.hypot(Math.max(o.x - mx, mx - o.x - o.w, 0) * 0.35, Math.max(Math.abs(my - o.y) - o.h / 2, 0));
    const word = list.sort((m, n) => far(m) - far(n))[0];
    const ref = { node: word.node };
    const [left, right] = [this.#edge({}, ref), this.#edge({ right: true }, ref)];
    const out = mx < left ? "left" : mx > right ? "right" : null;
    this.#onto(s, { mode: out ? "side" : "pin", parts: [[word]] }, null, out == "right");
  }
}

const WATCHED = { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "open", "hidden", "src"] };
