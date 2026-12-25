/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The pen. It draws straight onto the note: into a drawing (an .ink.svg on a
 * line of its own), over an equation, picture or table, or onto the words. What
 * was meant is decided when the pen lifts, so nothing opens, moves or asks
 * beforehand.
 */

const { KomodoVault: Vault, marksFile } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
const Ink = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoInk.sys.mjs");
import { button, h, icon, toast } from "./ui.mjs";

const NS = "http://www.w3.org/2000/svg";
const PREF = "komodo.ink";
const SIZES = { pen: [1.6, 2.6, 4.6], hi: [10, 16, 26] };
const THINGS = ".kd-math, .kd-table, .kd-pic";
const ROOM = 8; // under the last stroke
const paths = new WeakMap(); // stroke -> its path data
const bent = new WeakMap(); // stroke -> {sig, runs, d}, for ink that follows words
const shown = new WeakMap(); // stroke -> what's on screen, for the eraser
const MEMORY = 200; // steps of typing after which undo still brings ink back

document.head.append(h("style", {}, ["light", "dark"].map(k =>
  `@media (prefers-color-scheme: ${k}) { :root { ${Ink.COLORS.map((c, i) => `--ink${i}: ${c[k]};`).join(" ")} } }`).join("\n")));

const svg = (tag, attrs = {}) => {
  const e = document.createElementNS(NS, tag);
  Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v));
  return e;
};
const inkPath = (s, d) => svg("path", { d, class: s.t == "hi" ? "hi" : "pen", fill: `var(--ink${s.c})` });

function paint(el, strokes) {
  const draw = s => {
    paths.has(s) || paths.set(s, Ink.pathOf(s));
    return inkPath(s, paths.get(s));
  };
  // Highlighter goes under the writing.
  el.replaceChildren(...strokes.filter(s => s.t == "hi").map(draw), ...strokes.filter(s => s.t != "hi").map(draw));
}

const isPen = e => e.pointerType == "pen";

export class Pen {
  on = false;
  #view; // the NotesView
  #ed = null;
  #found = null; // what #anchors was made from
  #list = [];
  #byAnchor = new Map(); // anchor -> mark
  #spots = new Map(); // mark -> [from, to] in the note
  #words = new Map(); // mark on words -> for each part, [[from, to] or null, ...]
  #before = []; // [{doc, words}], from before typing took words away
  #tokens = null; // {items, list}
  #fresh = true;
  #undo = [];
  #redo = [];
  #stroke = null;
  #last = null; // {mark | rel, time}
  #touches = new Map();
  #penSeen = false;

  constructor(view) {
    this.#view = view;
    this.set = { tool: "pen", pen: 0, hi: 4, size: 1, ...JSON.parse(Services.prefs.getStringPref(PREF, "{}")) };
    this.live = svg("svg", { class: "ink-live", "aria-hidden": "true" });
    this.over = { edit: svg("svg", { class: "ink-words", "aria-hidden": "true" }), read: svg("svg", { class: "ink-words", "aria-hidden": "true" }) };
    view.scroll.append(this.over.read);
    const tool = (name, pic, label) => button(pic, label, () => this.pick({ tool: name }), { "data-tool": name });
    this.strip = h("div", { class: "ink-strip", role: "toolbar", "aria-label": "Pen", tabindex: "-1" },
      tool("pen", "pen", "Pen (P)"),
      tool("hi", "marker", "Highlighter (H)"),
      tool("eraser", "eraser", "Eraser (E, or the right mouse button)"),
      h("span", { class: "gap" }),
      Ink.COLORS.map((c, i) => h("button", { type: "button", class: "dot", title: `${c.name} (${i + 1})`, "aria-label": c.name, "data-color": i, style: `--dot: var(--ink${i})`, onclick: () => this.pick({ color: i }) })),
      h("span", { class: "gap" }),
      h("button", { type: "button", class: "ib width", title: "Line width ([ and ])", "aria-label": "Line width", onclick: () => this.pick({ size: (this.set.size + 1) % 3 }) }, h("i")),
      button("undo", "Undo (Ctrl+Z)", () => this.undo() || this.#ed.history("Undo")),
      button("done", "Done (Esc)", () => this.stop()));
    this.strip.hidden = true;
    view.body.append(this.live, this.strip);

    for (const type of ["pointerdown", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "dragstart", "selectstart"]) {
      view.body.addEventListener(type, e => this.#guard(e), true);
    }
    view.body.addEventListener("pointerover", e => isPen(e) && this.#near(e), true);
    view.body.addEventListener("wheel", e => this.#stroke && e.preventDefault(), { capture: true, passive: false });
    addEventListener("pointermove", e => this.#move(e), true);
    addEventListener("pointerup", e => this.#up(e), true);
    addEventListener("pointercancel", e => this.#up(e, true), true);
    addEventListener("keydown", e => this.#key(e), true);
    const size = new ResizeObserver(() => this.dress());
    size.observe(view.body);
    size.observe(view.page);
    document.fonts.addEventListener("loadingdone", () => this.dress());
    this.pick({});
  }

  // ---- The note underneath ----

  /** Before a note is shown: read its ink so nothing pops in afterwards. */
  async preload(rel, text) {
    const drawings = [...text.matchAll(/!\[\[([^\]|\n]+\.ink\.svg)/gi)].slice(0, 60).map(m => Vault.inkRel(m[1], rel)).filter(Boolean);
    await Promise.all([marksFile(rel), ...drawings].map(r => Vault.loadInk(r)));
  }

  /** Another note: nothing of the last one carries over. */
  load(ed) {
    this.stop();
    this.#ed = ed;
    ed.view.scrollDOM.append(this.over.edit);
    this.#fresh = true;
    this.#forget();
    this.#undo = [];
    this.#redo = [];
    this.#last = null;
  }

  /** What in the note could carry ink. Worked out only when it's needed. */
  get #anchors() {
    const { items } = this.#ed;
    if (this.#found != items) {
      this.#found = items;
      this.#list = Ink.anchorsOf(items);
    }
    return this.#list;
  }

  #forget() {
    this.#spots.clear();
    this.#words.clear();
    this.#before = [];
  }

  /** The note as words, for ink to hold on to. */
  get #source() {
    const { items } = this.#ed;
    if (this.#tokens?.items != items) {
      this.#tokens = { items, list: Ink.tokens(this.#ed.value, items) };
    }
    return this.#tokens.list;
  }

  get #marks() {
    return this.#view.rel ? Vault.inkAt(marksFile(this.#view.rel)) : null;
  }

  /** The editor drew something. */
  drawn(u) {
    if (!this.#ed) {
      return;
    }
    if (u.docChanged) {
      for (const [m, [a, b]] of this.#spots) {
        const from = u.changes.mapPos(a, 1);
        const to = u.changes.mapPos(b, -1);
        from < to ? this.#spots.set(m, [from, to]) : this.#spots.delete(m);
      }
      this.#follow(u);
      if (u.transactions.some(t => t.docChanged && !["undo", "redo", "input.ink"].some(x => t.isUserEvent(x)))) {
        this.#redo = [];
      }
    }
    if (u.docChanged || this.#fresh) {
      this.#sort();
    }
    this.dress();
  }

  /** The text changed under ink that sits on words. */
  #follow(u) {
    if (!this.#words.size) {
      return;
    }
    const { changes } = u;
    const old = u.startState.doc;
    const next = new Map();
    let lost = false;
    const move = spot => {
      if (!spot || spot.length == 3) {
        // The word was deleted by itself. Whatever is typed in its place takes over.
        if (!spot) {
          return null;
        }
        const [a, b] = [changes.mapPos(spot[0], -1), changes.mapPos(spot[0], 1)];
        return a < b && /^\S+$/.test(u.state.sliceDoc(a, b)) ? [a, b] : [a, a, true];
      }
      const [a, b] = spot;
      let from = changes.mapPos(a, 1);
      let to = changes.mapPos(b, -1);
      if (from < to) {
        // Letters added to either end are part of the word.
        const letter = i => /[\p{L}\p{N}]/u.test(u.state.sliceDoc(i, i + 1));
        const [low, high] = [changes.mapPos(a, -1), changes.mapPos(b, 1)];
        while (to < high && letter(to)) {
          to++;
        }
        while (from > low && letter(from - 1)) {
          from--;
        }
        return [from, to];
      }
      lost = true;
      const [x, y] = [changes.mapPos(a, -1), changes.mapPos(b, 1)];
      if (x < y && y - x < 60 && /^\S+$/.test(u.state.sliceDoc(x, y))) {
        return [x, y]; // typed over
      }
      let near = false;
      changes.iterChangedRanges((p, q) => (near ||= p <= a && q >= b && p >= a - 1 && q <= b + 1));
      return near ? [x, x, true] : null;
    };
    for (const [m, parts] of this.#words) {
      const moved = parts.map(list => list.map(move));
      moved.some(list => list.some(Boolean)) && next.set(m, moved);
    }
    if (lost) {
      this.#before.push({ doc: old, words: this.#words });
      this.#before.length > MEMORY && this.#before.shift();
    }
    this.#words = next;
    if (this.#before.length && u.transactions.some(t => t.isUserEvent("undo") || t.isUserEvent("redo"))) {
      const then = this.#before.findLast(b => b.doc.eq(u.state.doc));
      then?.words.forEach((parts, m) => this.#words.set(m, parts));
    }
    this.#renew();
  }

  /** Writes down where the words are now, for when the note is opened again. */
  #renew() {
    const file = this.#marks;
    if (!file?.list) {
      return;
    }
    const text = this.#ed.value;
    let any = false;
    for (const m of file.list) {
      const parts = this.#words.get(m);
      parts?.forEach((spots, i) => {
        const live = spots.map(s => (s?.length == 2 ? s : null));
        if (!live.some(Boolean)) {
          return;
        }
        const was = m.parts[i];
        const now = Ink.describe(text, live, was.boxes);
        if (now.key != was.key || now.pre != was.pre || now.post != was.post || now.at != was.at || now.boxes.some((b, k) => b[0] != was.boxes[k][0])) {
          m.parts[i] = now;
          any = true;
        }
      });
    }
    any && Vault.inkChanged(file.rel, this, true);
  }

  /** Marks on words that haven't been found in the note yet. */
  #find() {
    let text;
    for (const m of this.#marks?.list ?? []) {
      if (m.kind == "text" && !this.#words.has(m)) {
        text ??= this.#ed.value;
        const parts = m.parts.map(p => Ink.locate(p, text, this.#fresh));
        parts.every(Boolean) && this.#words.set(m, parts);
      }
    }
  }

  /** Which marks belong to what. */
  #sort() {
    this.#find();
    const list = this.#marks?.list?.filter(m => m.kind != "text");
    this.#byAnchor = new Map();
    if (!list?.length) {
      this.#fresh = false;
      return;
    }
    const anchors = this.#anchors;
    const known = new Map();
    for (const [m, [from, to]] of this.#spots) {
      const a = anchors.find(x => x.kind == m.kind && x.item.from < to && x.item.to > from);
      a && known.set(m, a);
    }
    const { map, changed } = Ink.match(anchors, list, known, this.#fresh);
    this.#fresh = false;
    this.#byAnchor = map;
    for (const [a, m] of map) {
      this.#spots.set(m, [a.item.from, a.item.to]);
    }
    changed && Vault.inkChanged(this.#marks.rel, this);
  }

  heard(e) {
    if (e.source == this || !this.#ed) {
      return;
    }
    if (e.source === null && this.#mine(e.rel)) {
      // Read again from disk: what we could undo isn't there any more.
      this.#undo = [];
      this.#redo = [];
      this.#forget();
      this.#fresh = true;
    }
    this.#sort();
    this.dress();
  }

  #mine(rel) {
    return rel == this.#marks?.rel || this.#undo.some(op => op.rel == rel);
  }

  // ---- Putting ink on the page ----

  /** Everything in sight that has ink or could take some. */
  #things() {
    const out = [];
    const { editing, page, ed } = this.#view;
    if (editing) {
      const at = new Map(this.#anchors.map(a => [`${a.kind} ${a.item.lineFrom ?? a.item.from}`, a]));
      for (const el of ed.view.contentDOM.querySelectorAll(THINGS)) {
        const kind = el.matches(".kd-math") ? "math" : el.matches(".kd-pic") ? "picture" : "table";
        const anchor = at.get(`${kind} ${ed.view.posAtDOM(el)}`);
        anchor && out.push({ kind, el, anchor });
      }
    } else {
      const seen = new Map();
      const tables = this.#anchors.filter(a => a.kind == "table");
      const find = (kind, key) => {
        const n = seen.get(`${kind} ${key}`) ?? 0;
        seen.set(`${kind} ${key}`, n + 1);
        return this.#anchors.find(a => a.kind == kind && a.key == key && a.n == n);
      };
      for (const el of page.querySelectorAll(".math, table, img[data-target]")) {
        if (el.closest(".embedded") || (el.localName != "table" && el.closest("table"))) {
          continue;
        }
        const kind = el.localName == "table" ? "table" : el.localName == "img" ? "picture" : "math";
        const anchor = kind == "table" ? tables.shift() : find(kind, kind == "math" ? el.dataset.tex.trim() : el.dataset.target);
        anchor && out.push({ kind, el, anchor });
      }
    }
    for (const t of out) {
      t.mark = this.#byAnchor.get(t.anchor);
    }
    return out;
  }

  /** The part of a thing that ink is measured from, and how to get there. */
  #frame({ kind, el }) {
    const body = kind == "math" ? el.querySelector("math") ?? el : kind == "table" ? el.closest("table") ?? el.querySelector("table") ?? el : el.localName == "img" ? el : el.querySelector("img") ?? el;
    const r = body.getBoundingClientRect();
    const big = kind == "math" && el.classList.contains("big");
    let seen = r;
    if (big && body != el) {
      // A centered equation's box is as wide as the page. What counts is what's written.
      const range = document.createRange();
      range.selectNodeContents(body);
      const c = range.getBoundingClientRect();
      seen = c.width ? c : r;
    }
    return { r: seen, x: big ? r.left + r.width / 2 : r.left, y: r.top, body };
  }

  #scale(thing, r) {
    return thing.kind == "picture" && thing.mark && r.width ? r.width / thing.mark.w : 1;
  }

  dress() {
    const { rel, editing, page, ed } = this.#view;
    if (!rel || !this.#ed) {
      return;
    }
    const root = editing ? ed.view.contentDOM : page;
    for (const box of root.querySelectorAll(".kd-ink")) {
      this.#drawing(box, rel);
    }
    if (this.#byAnchor.size || root.querySelector(".ink-over")) {
      for (const t of this.#things()) {
        this.#overlay(t);
      }
    }
    if (!this.#dressing) {
      this.#dressing = true; // measuring can make the editor draw again
      try {
        this.#overWords();
      } finally {
        this.#dressing = false;
      }
    }
  }

  // ---- Ink on words ----

  #dressing = false;

  /** The scrolling page that ink on words is drawn on, and where it starts. */
  #sheet() {
    const { editing, scroll, ed, page } = this.#view;
    const pane = editing ? ed.view.scrollDOM : scroll;
    const r = pane.getBoundingClientRect();
    const text = editing ? ed.view.contentDOM : page;
    return { pane, x: r.left + pane.clientLeft - pane.scrollLeft, y: r.top + pane.clientTop - pane.scrollTop, col: text.getBoundingClientRect().left + 18 };
  }

  /** Looks up a word's place on screen, as {x, y (middle), w, h}. */
  #ruler() {
    const { editing, ed, page } = this.#view;
    const { view } = ed;
    const box = r => ({ x: r.left, y: (r.top + r.bottom) / 2, w: r.right - r.left, h: r.bottom - r.top });
    if (editing) {
      let things = null;
      return ([from, to]) => {
        things ??= new Map([
          ...this.#things().map(t => [t.anchor.item.from, () => this.#frame(t).r]),
          ...this.#drawings().map(el => [this.#ed.items.find(i => i.ink && i.lineFrom == view.posAtDOM(el))?.from, () => el.getBoundingClientRect()]),
        ]);
        if (things.has(from)) {
          return box(things.get(from)());
        }
        const a = view.coordsAtPos(from, 1);
        if (!a) {
          // Scrolled out of what's drawn: about there.
          const b = view.lineBlockAt(from);
          return { x: view.contentDOM.getBoundingClientRect().left + 18, y: view.documentTop + b.top + 12, w: 1, h: 18, far: true };
        }
        const b = view.coordsAtPos(to, -1);
        return box({ left: a.left, top: a.top, bottom: a.bottom, right: b && Math.abs(b.top - a.top) < 4 && b.left > a.left ? b.left : a.left + (to - from) * 7 });
      };
    }
    // The reading view: pair up the note's words with the ones on the page.
    const out = [];
    const walk = document.createTreeWalker(page, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, n => {
      if (n.nodeType == Node.TEXT_NODE) {
        return NodeFilter.FILTER_ACCEPT;
      }
      if (n.matches(".embedded, .props, .ink-chip")) {
        return NodeFilter.FILTER_REJECT;
      }
      const norm = n.matches(".math") ? `$${n.dataset.tex.trim()}` : n.localName == "table" ? "|" : n.matches("img[data-target], .kd-ink") ? `!${n.dataset.target}` : null;
      if (norm) {
        out.push({ norm, rect: () => (n.matches(".math") ? this.#frame({ kind: "math", el: n }).r : n.getBoundingClientRect()) });
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_SKIP;
    });
    while (walk.nextNode()) {
      const node = walk.currentNode;
      for (const m of node.data.matchAll(/\S+/g)) {
        const norm = Ink.normal(m[0]);
        norm && out.push({ norm, rect: () => {
          const range = document.createRange();
          range.setStart(node, m.index);
          range.setEnd(node, m.index + m[0].length);
          return range.getClientRects()[0] ?? range.getBoundingClientRect();
        } });
      }
    }
    const source = this.#source;
    const pairs = Ink.align(source, out);
    return ([from, to]) => {
      const i = source.findIndex(t => t.from < to && t.to > from);
      const t = out[pairs.get(i)];
      return t ? box(t.rect()) : null;
    };
  }

  #overWords() {
    const { editing, ed } = this.#view;
    const over = this.over[editing ? "edit" : "read"];
    const list = (this.#marks?.list ?? []).filter(m => m.kind == "text" && this.#words.has(m));
    if (!list.length) {
      over.firstChild && over.replaceChildren();
      over.style.width = "";
      return;
    }
    const sheet = this.#sheet();
    const at = this.#ruler();
    const { from, to } = ed.view.viewport;
    const under = [];
    const top = [];
    let right = 0;
    for (const m of list) {
      const parts = this.#words.get(m);
      const live = parts.flat().filter(s => s?.length == 2);
      if (editing && !live.some(s => s[1] >= from && s[0] <= to)) {
        continue;
      }
      const now = parts.map(spots => spots.map(s => {
        const b = s?.length == 2 ? at(s) : null;
        return b && { ...b, x: b.x - sheet.x, y: b.y - sheet.y };
      }));
      const how = Ink.settle(m, now, sheet.col - sheet.x);
      if (!how) {
        m.strokes.forEach(s => shown.delete(s));
        continue;
      }
      for (const s of m.strokes) {
        const { d, runs, dx, dy } = this.#fit(s, how, now);
        const p = inkPath(s, d);
        (dx || dy) && p.setAttribute("transform", `translate(${dx} ${dy})`);
        (s.t == "hi" ? under : top).push(p);
        shown.set(s, { runs, dx, dy });
        for (const run of runs) {
          for (let i = 0; i < run.p.length; i += 2) {
            right = Math.max(right, run.p[i] + dx + s.w);
          }
        }
      }
    }
    over.replaceChildren(...under, ...top);
    // Ink that runs off a narrow page can be scrolled to.
    over.style.width = right > sheet.pane.clientWidth ? `${Math.ceil(right)}px` : "";
  }

  /** A stroke as it is now. While its words keep their shape, so does it. */
  #fit(s, how, now) {
    if (!how.bend) {
      paths.has(s) || paths.set(s, Ink.pathOf(s));
      return { d: paths.get(s), runs: [s], dx: how.dx, dy: how.dy };
    }
    const sig = now.flat().map(b => (b ? `${Math.round(b.x)},${Math.round(b.y)}` : "-")).join(" ");
    let c = bent.get(s);
    if (c?.sig != sig) {
      const runs = how.bend(s);
      bent.set(s, (c = { sig, runs, d: runs.map(run => Ink.pathOf(run)).join("") }));
    }
    return { ...c, dx: 0, dy: 0 };
  }

  /** Every word in sight near these screen bounds, with its place. */
  #around(b, pad) {
    const { view } = this.#ed;
    const at = this.#ruler();
    const blocks = view.viewportLineBlocks.filter(l => view.documentTop + l.top <= b.y1 + pad && view.documentTop + l.bottom >= b.y0 - pad);
    if (!blocks.length) {
      return [];
    }
    const [from, to] = [blocks[0].from, blocks.at(-1).to];
    return this.#source.filter(t => t.from >= from && t.to <= to).map(t => ({ ...t, ...at([t.from, t.to]) }));
  }

  /**
   * What a stroke says about the words near it: {mode, parts: [[word, ...], ...]},
   * or null when it isn't about words.
   */
  #meant(s, b, words) {
    const { p } = s;
    const [w, h] = [b.x1 - b.x0, b.y1 - b.y0];
    const reach = Math.hypot(p.at(-2) - p[0], p.at(-1) - p[1]);
    const loop = reach < (w + h) * 0.35;
    const cut = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
    const text = words.filter(o => !o.thing || o.thing == "math");
    if (s.t == "hi") {
      const hit = text.filter(o => {
        for (let i = 0; i < p.length; i += 2) {
          if (p[i] >= o.x - 1 && p[i] <= o.x + o.w + 1 && Math.abs(p[i + 1] - o.y) < o.h / 2 + 2) {
            return true;
          }
        }
        return false;
      });
      return hit.length ? this.#shape(hit) : null;
    }
    // Under or through the words of one row.
    if (w >= 16 && h <= 16 && h <= Math.max(11, w * 0.08) && !(loop && h > 11)) {
      const y = (b.y0 + b.y1) / 2;
      const row = text.filter(o => y >= o.y - o.h / 2 && y <= o.y + o.h / 2 + 7 && (cut(b.x0, b.x1, o.x, o.x + o.w) > o.w * 0.35 || cut(b.x0, b.x1, o.x, o.x + o.w) > w * 0.35));
      const rows = Ink.rowsOf(row);
      const best = row.filter((_, i) => rows[i] == rows[0]);
      if (best.length) {
        return { mode: "words", parts: [best] };
      }
    }
    // An arrow or a line from one place to another.
    // It may start from a circle around the word instead of the word itself.
    const gap = (o, x, y) => Math.hypot(Math.max(o.x - x, x - o.x - o.w, 0), Math.max(Math.abs(y - o.y) - o.h / 2, 0));
    const end = (x, y) => words.filter(o => gap(o, x, y) < 15).sort((m, n) => gap(m, x, y) - gap(n, x, y) || Math.abs(x - m.x - m.w / 2) - Math.abs(x - n.x - n.w / 2))[0];
    const [a, z] = [end(p[0], p[1]), end(p.at(-2), p.at(-1))];
    // Around, or scratched out: it covers whole words.
    const over = words.filter(o => cut(b.x0, b.x1, o.x, o.x + o.w) > o.w * 0.6 && o.y > b.y0 && o.y < b.y1 && h > o.h * 0.55);
    if (a && z && a != z && reach > 45 && !loop && (Math.abs(a.y - z.y) > Math.max(a.h, z.h) * 0.6 || h > 26)) {
      return { mode: "link", parts: [[a], [z]] };
    }
    if (over.length && (loop || Ink.rowsOf(over).every(n => !n))) {
      return this.#shape(over);
    }
    return null;
  }

  #shape(words) {
    return { mode: Ink.rowsOf(words).some(Boolean) ? "block" : "words", parts: [words] };
  }

  /** Puts a stroke on words. mark: one that's already there to add it to. */
  #ontoWords(s, meant, mark = null) {
    const file = this.#marks;
    if (!file?.list) {
      toast("The ink saved for this note can't be read, so I've left it alone.", null, { error: true });
      return false;
    }
    const sheet = this.#sheet();
    let m = mark;
    let stroke;
    if (m) {
      const { dx, dy } = shown.get(m.strokes[0]);
      stroke = this.#local(s, sheet.x + dx, sheet.y + dy, 1);
    } else {
      // Measured from the first word, so the numbers stay small.
      const [ox, oy] = [meant.parts[0][0].x, meant.parts[0][0].y];
      const text = this.#ed.value;
      const spots = meant.parts.map(list => list.map(o => [o.from, o.to]));
      m = {
        kind: "text",
        mode: meant.mode,
        col: sheet.col - ox,
        parts: meant.parts.map((list, i) => Ink.describe(text, spots[i], list.map(o => [0, 0, o.x - ox, o.y - oy, o.w, o.h]))),
        strokes: [],
      };
      this.#words.set(m, spots);
      stroke = this.#local(s, ox, oy, 1);
    }
    this.#run({
      rel: file.rel,
      do: () => {
        m.strokes.push(stroke);
        file.list.includes(m) || file.list.push(m);
      },
      undo: () => {
        this.#remove(m.strokes, stroke);
        m.strokes.length || this.#remove(file.list, m);
      },
    });
    this.#last = { mark: m, time: Date.now(), b: Ink.bounds([s]), loose: m.mode == "pin" || m.mode == "side" };
    return true;
  }

  /** Writing that isn't on any word in particular holds on to the closest one. */
  #beside(s, b) {
    let words = [];
    for (const pad of [30, 160, 1e5]) {
      words = this.#around(b, pad).filter(o => !o.far);
      if (words.length) {
        break;
      }
    }
    if (!words.length) {
      return false;
    }
    const [x, y] = [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
    const far = o => Math.hypot(Math.max(o.x - x, x - o.x - o.w, 0) * 0.35, Math.max(Math.abs(y - o.y) - o.h / 2, 0));
    const word = words.sort((m, n) => far(m) - far(n))[0];
    if (word.thing && word.thing != "ink" && word.thing != "math") {
      const t = this.#things().find(o => o.anchor.item.from == word.from);
      return t ? this.#ontoThing({ ...t, ...this.#frame(t) }, s) : false;
    }
    // Out in the margin it lines up with the page. Next to a sentence it goes with the sentence.
    const { col } = this.#sheet();
    const out = x < col || x > col + this.#ed.view.contentDOM.getBoundingClientRect().width - 36;
    return this.#ontoWords(s, { mode: out ? "side" : "pin", parts: [[word]] });
  }

  #overlay(t) {
    let host = t.el;
    if (host.localName == "img" || host.localName == "table") {
      host = host.closest(".ink-host");
      if (!host) {
        if (!t.mark) {
          return;
        }
        host = h("span", { class: `ink-host ${t.kind}` });
        t.el.replaceWith(host);
        host.append(t.el);
      }
    }
    let over = host.querySelector(":scope > .ink-over");
    if (!t.mark) {
      over?.remove();
      host.querySelector(":scope > .ink-chip")?.remove();
      return;
    }
    if (!over) {
      host.classList.add("ink-host");
      if (t.kind == "math" && !host.querySelector(":scope > .ink-in")) {
        // The equation may scroll sideways; ink that pokes out must not be cut off.
        const inner = h("span", { class: "ink-in", onscroll: () => this.#place(t, host, over) });
        inner.append(...host.childNodes);
        host.append(inner);
      }
      over = svg("svg", { class: "ink-over", "aria-hidden": "true" });
      host.append(over);
      t.kind == "picture" && host.querySelector("img")?.addEventListener("load", () => this.dress());
    }
    paint(over, t.mark.strokes);
    this.#place(t, host, over);
    over.classList.toggle("stale", t.mark.stale);
    let chip = host.querySelector(":scope > .ink-chip");
    if (!t.mark.stale) {
      chip?.remove();
    } else if (!chip) {
      const act = (label, run) => h("button", { type: "button", onclick: e => { e.stopPropagation(); run(); } }, label);
      const what = { math: "Equation", table: "Table", picture: "Picture" }[t.kind];
      chip = h("span", { class: "ink-chip", onmousedown: e => { e.preventDefault(); e.stopPropagation(); } }, `${what} changed`,
        act("Clear ink", () => this.clear(t.mark)), act("Keep", () => this.#keep(t.mark)));
      host.append(chip);
    }
  }

  #place(t, host, over) {
    const f = this.#frame(t);
    const o = host.getBoundingClientRect();
    const k = this.#scale(t, f.r);
    over.style.transform = `translate(${f.x - o.left - host.clientLeft}px, ${f.y - o.top - host.clientTop}px) scale(${k})`;
  }

  /** One drawing on a line of its own. */
  #drawing(box, note) {
    const rel = Vault.inkRel(box.dataset.target, note);
    const ink = rel && Vault.inkAt(rel);
    if (rel && !ink) {
      Vault.loadInk(rel).then(() => box.isConnected && (this.dress(), this.#ed?.resized()));
      return;
    }
    if (!ink?.list) {
      // An .ink.svg that some other program made.
      const url = rel && PathUtils.toFileURI(Vault.path(rel));
      box.querySelector("img") || box.replaceChildren(url ? h("img", { src: url }) : `Couldn't find “${box.dataset.target}”`);
      return;
    }
    let el = box.querySelector("svg");
    if (!el) {
      el = svg("svg", { role: "img", "aria-label": "Drawing" });
      box.replaceChildren(el);
    }
    paint(el, ink.list);
    const b = ink.list.length ? Ink.bounds(ink.list) : { x1: 0, y1: 0 };
    const left = box.getBoundingClientRect().left;
    const pane = (this.#view.editing ? this.#ed.view.scrollDOM : this.#view.scroll).getBoundingClientRect();
    const fit = Math.min(Number(box.dataset.width) || Infinity, pane.right - left - 14);
    const k = fit > 0 && b.x1 > fit ? fit / b.x1 : 1;
    const room = this.on && this.#last?.rel == rel ? 52 : 0;
    const tall = Math.max(24, (b.y1 + ROOM) * k + room);
    box.inkScale = k;
    box.inkRel = rel;
    const was = box.style.height;
    box.style.height = `${Math.round(tall)}px`;
    if (was != box.style.height && this.#view.editing) {
      this.#ed.resized();
    }
    el.style.transform = k == 1 ? "" : `scale(${k})`;
  }

  /** For the editor's first guess, before the drawing is on screen. */
  height(target) {
    const list = Vault.inkAt(Vault.inkRel(target, this.#view.rel))?.list;
    return list?.length ? Math.max(24, Ink.bounds(list).y1 + ROOM) : 24;
  }

  // ---- Pen mode ----

  toggle() {
    this.on ? this.stop() : this.start();
  }

  start() {
    const v = this.#view;
    if (this.on || !v.rel || !this.#ed) {
      return;
    }
    if (!v.readable) {
      toast("This note is read-only.");
      return;
    }
    if (v.ed.source) {
      toast("Drawing works in the live view. Turn off “Plain Markdown while editing” first.");
      return;
    }
    this.fromReading = !v.editing;
    if (!v.editing) {
      const top = v.scroll.scrollTop;
      v.setEditing(true, false, false);
      v.ed.view.scrollDOM.scrollTop = top;
    }
    this.on = true;
    v.ed.view.contentDOM.blur();
    v.main.classList.add("inking");
    v.penButton.setAttribute("aria-pressed", "true");
    this.strip.hidden = false;
    this.strip.focus({ preventScroll: true });
    this.dress();
  }

  stop() {
    if (!this.on) {
      return;
    }
    const v = this.#view;
    this.on = false;
    this.#drop();
    this.#last = null;
    v.main.classList.remove("inking");
    v.penButton.setAttribute("aria-pressed", "false");
    this.strip.hidden = true;
    this.dress();
    if (this.fromReading && v.editing) {
      const top = v.ed.view.scrollDOM.scrollTop;
      v.setEditing(false);
      v.scroll.scrollTop = top;
    } else if (v.editing) {
      v.ed.focus();
    }
  }

  pick({ tool, color, size }) {
    const s = this.set;
    s.tool = tool ?? s.tool;
    if (color != null) {
      s.tool = s.tool == "eraser" ? "pen" : s.tool;
      s[s.tool] = color;
    }
    s.size = Math.max(0, Math.min(2, size ?? s.size));
    Services.prefs.setStringPref(PREF, JSON.stringify(s));
    for (const b of this.strip.querySelectorAll("[data-tool]")) {
      b.setAttribute("aria-pressed", String(b.dataset.tool == s.tool));
    }
    for (const b of this.strip.querySelectorAll("[data-color]")) {
      b.setAttribute("aria-pressed", String(s.tool != "eraser" && Number(b.dataset.color) == s[s.tool]));
    }
    this.strip.querySelector(".width i").style.setProperty("--w", `${[3, 6, 10][s.size]}px`);
    this.#view.body.dataset.ink = s.tool;
  }

  #key(e) {
    if (!this.#view.el.isConnected || document.querySelector("dialog[open]") || e.target.closest?.("input, textarea, math-field, .menu")) {
      return;
    }
    const key = e.key.toLowerCase();
    if (e.ctrlKey && !e.altKey && (key == "z" || key == "y") && (this.on || this.#ed?.view.hasFocus)) {
      const redo = key == "y" || e.shiftKey;
      if (!(redo ? this.redo() : this.undo())) {
        if (!this.on) {
          return; // the editor's own undo
        }
        this.#ed.history(redo ? "Redo" : "Undo");
      }
    } else if (!this.on || e.ctrlKey || e.altKey || e.metaKey) {
      return;
    } else if (key == "escape") {
      this.#stroke ? this.#drop() : this.stop();
    } else if (key == "p" || key == "h" || key == "e") {
      this.pick({ tool: { p: "pen", h: "hi", e: "eraser" }[key] });
    } else if (/^[1-5]$/.test(key)) {
      this.pick({ color: key - 1 });
    } else if (key == "[" || key == "]") {
      this.pick({ size: this.set.size + (key == "]" ? 1 : -1) });
    } else if (e.key == "Shift") {
      return;
    } else if (/^(Arrow|Page|Home|End)/.test(e.key)) {
      const by = { ArrowDown: 60, ArrowUp: -60, PageDown: innerHeight * 0.8, PageUp: -innerHeight * 0.8, Home: -1e9, End: 1e9 }[e.key];
      by && this.#ed.view.scrollDOM.scrollBy({ top: by });
    } else if (key == "tab" || ((key == "enter" || key == " ") && e.target.closest?.("button"))) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  // ---- Drawing ----

  /** The note itself doesn't hear about the mouse while the pen is out. */
  #guard(e) {
    if (e.target.closest(".ink-strip, .ink-chip, .cm-panels, .cm-tooltip") || !e.target.closest(".cm-editor")) {
      return;
    }
    if (!this.on) {
      // A real pen is always a pen.
      if (e.type != "pointerdown" || !isPen(e)) {
        return;
      }
      this.start();
      if (!this.on) {
        return;
      }
    }
    const pane = this.#ed.view.scrollDOM;
    if (e.target == pane && e.clientX > pane.getBoundingClientRect().left + pane.clientWidth) {
      return; // the scroll bar
    }
    e.preventDefault();
    e.stopPropagation();
    e.type == "pointerdown" && this.#down(e);
  }

  /** A pen is hovering: from here on it draws and fingers scroll. */
  #near() {
    this.#penSeen = true;
    this.#view.body.classList.add("pen-near");
  }

  #down(e) {
    if (isPen(e)) {
      this.#near();
    }
    if (e.pointerType == "touch") {
      this.#touches.set(e.pointerId, e.clientY);
      if (this.#penSeen || this.#touches.size > 1) {
        this.#drop();
        return;
      }
    }
    if (this.#stroke || e.button == 1) {
      return;
    }
    this.strip.contains(document.activeElement) || this.strip.focus({ preventScroll: true });
    const erase = this.set.tool == "eraser" || e.button == 2 || e.button == 5;
    const tool = this.set.tool == "hi" ? "hi" : "pen";
    this.#stroke = {
      pointer: e.pointerId,
      erase,
      wiped: [],
      pen: isPen(e),
      s: { t: tool, c: this.set[tool], w: SIZES[tool][this.set.size], p: [], f: [] },
      off: this.live.getBoundingClientRect(),
    };
    this.#add(e);
  }

  #move(e) {
    if (e.pointerType == "touch" && this.#touches.has(e.pointerId) && !this.#stroke) {
      const by = this.#touches.get(e.pointerId) - e.clientY;
      this.#ed.view.scrollDOM.scrollTop += by / this.#touches.size;
      this.#touches.set(e.pointerId, e.clientY);
      return;
    }
    if (this.#stroke?.pointer == e.pointerId) {
      // Every point the mouse or pen reported since the last frame.
      const all = e.getCoalescedEvents?.() ?? [];
      const last = all.at(-1);
      (last && Math.hypot(last.clientX - e.clientX, last.clientY - e.clientY) < 2 ? all : [e]).forEach(x => this.#add(x));
    }
  }

  #add(e) {
    const k = this.#stroke;
    const { p, f } = k.s;
    const [x, y] = [e.clientX, e.clientY];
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
    k.frame ||= requestAnimationFrame(() => {
      k.frame = 0;
      if (this.#stroke == k) {
        this.live.replaceChildren(inkPath(k.s, Ink.pathOf({ ...k.s, f: k.pen ? f : null, p: p.map((n, i) => n - (i % 2 ? k.off.top : k.off.left)) })));
      }
    });
  }

  #drop() {
    const k = this.#stroke;
    this.#stroke = null;
    this.live.replaceChildren();
    k?.wiped.length && this.#wiped(k.wiped);
  }

  #up(e, cancel = false) {
    this.#touches.delete(e.pointerId);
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
    if (this.#commit(k.s)) {
      this.live.replaceChildren();
    } else {
      // Let it fade, so it's clear what happened to it.
      const p = inkPath(k.s, Ink.pathOf({ ...k.s, p: k.s.p.map((n, i) => n - (i % 2 ? k.off.top : k.off.left)) }));
      this.live.replaceChildren(p);
      p.animate({ opacity: [k.s.t == "hi" ? 0.35 : 1, 0] }, 420).finished.then(() => p.remove(), () => {});
    }
  }

  #drawings() {
    return [...this.#ed.view.contentDOM.querySelectorAll(".kd-ink")].filter(b => b.inkRel);
  }

  /** Screen -> the drawing's or thing's own coordinates. */
  #local(s, x, y, k) {
    return { ...s, w: s.w / k, p: s.p.map((n, i) => (n - (i % 2 ? y : x)) / k) };
  }

  #commit(s) {
    const { p } = s;
    const [x, y] = p;
    const b = Ink.bounds([s]);
    this.#ed.resized(true);
    const things = this.#things().map(t => ({ ...t, ...this.#frame(t), row: t.el.getBoundingClientRect() }));
    const boxes = this.#drawings().map(el => ({ el, r: el.getBoundingClientRect() }));
    const inside = (r, px, py, m = 0) => px >= r.left - m && px <= r.right + m && py >= r.top - m && py <= r.bottom + m;
    const over = r => Math.max(0, Math.min(b.x1, r.right + 3) - Math.max(b.x0, r.left - 3)) * Math.max(0, Math.min(b.y1, r.bottom + 3) - Math.max(b.y0, r.top - 3));

    // Where the pen came down.
    const box = boxes.find(o => y >= o.r.top && y <= o.r.bottom);
    if (box) {
      return this.#intoBox(box.el, s);
    }
    const down = things.find(t => inside(t.r, x, y, 4));
    if (down && down.kind != "math") {
      const [ex, ey] = p.slice(-2);
      if (inside(down.r, ex, ey, 40)) {
        return this.#ontoThing(down, s);
      }
    }

    // Writing: small strokes that carry on where the last one was.
    const last = this.#last;
    const near = last?.b && Date.now() - last.time < 5000 && b.x0 < last.b.x1 + 34 && b.x1 > last.b.x0 - 34 && b.y0 < last.b.y1 + 26 && b.y1 > last.b.y0 - 26;
    const small = b.x1 - b.x0 < 46 && b.y1 - b.y0 < 46;
    if (near && small && s.t != "hi" && last.loose && this.#marks?.list?.includes(last.mark) && shown.has(last.mark.strokes[0])) {
      return this.#ontoWords(s, null, last.mark);
    }
    // An arrow's head goes with the end that it's on.
    if (near && small && s.t != "hi" && last.mark?.mode == "link" && this.#words.has(last.mark)) {
      const tip = last.tip ?? last.b;
      const which = Math.hypot(x - tip.x0, y - tip.y0) < Math.hypot(x - tip.x1, y - tip.y1) ? 0 : 1;
      const part = last.mark.parts[which];
      const word = this.#around(b, 60).find(o => o.from == this.#words.get(last.mark)[which][0]?.[0]);
      if (part && word) {
        const keep = { ...last, time: Date.now() };
        const ok = this.#ontoWords(s, { mode: "pin", parts: [[word]] });
        this.#last = keep;
        return ok;
      }
    }

    // What it says about the words, or about the one equation or picture it's on.
    const words = this.#around(b, 18).filter(o => !o.far);
    const meant = this.#meant(s, b, words);
    if (meant) {
      const all = meant.parts.flat();
      const only = all.length == 1 && all[0].thing && things.find(t => t.anchor.item.from == all[0].from);
      if (only) {
        return this.#ontoThing(only, s);
      }
      const done = this.#ontoWords(s, meant);
      if (meant.mode == "link" && done) {
        this.#last.tip = { x0: x, y0: y, x1: p.at(-2), y1: p.at(-1) };
      }
      return done;
    }

    let thing = down ?? things.find(t => (t.kind == "picture" || t.el.localName != "span") && y >= t.row.top && y <= t.row.bottom);
    // Carrying on beside something that was marked a moment ago.
    const roomy = !thing && this.#roomy(y);
    if (!thing && !roomy && last?.mark && last.mark.kind != "text" && Date.now() - last.time < 6000) {
      const t = things.find(o => o.mark == last.mark);
      if (t) {
        const k = this.#scale(t, t.r);
        const i = Ink.bounds(t.mark.strokes);
        const reach = { left: Math.min(t.r.left, t.x + i.x0 * k), right: Math.max(t.r.right, t.x + i.x1 * k), top: Math.min(t.r.top, t.y + i.y0 * k), bottom: Math.max(t.r.bottom, t.y + i.y1 * k) };
        thing = inside(reach, x, y, 30) ? t : null;
      }
    }
    // Then what it crossed. Where someone left room to draw, that doesn't count.
    thing ??= roomy ? null : things.map(t => [over(t.r) / Math.max(1, t.r.width * t.r.height), t]).filter(o => o[0] > 0.02).sort((m, n) => n[0] - m[0])[0]?.[1];
    if (thing) {
      return this.#ontoThing(thing, s);
    }
    const crossed = boxes.find(o => over(o.r) > 0);
    if (crossed) {
      return this.#intoBox(crossed.el, s);
    }
    if (roomy) {
      // An arrow from the empty space up to a word still belongs to the word.
      const [ex, ey] = p.slice(-2);
      const word = words.find(o => !o.thing && ex >= o.x - 3 && ex <= o.x + o.w + 3 && Math.abs(ey - o.y) <= o.h / 2 + 5);
      return word ? this.#ontoWords(s, { mode: "pin", parts: [[word]] }) : this.#newSpace([s]);
    }
    return this.#beside(s, b) || this.#newSpace([s]);
  }

  #ontoThing(t, s) {
    const file = this.#marks;
    if (!file?.list) {
      toast("The ink saved for this note can't be read, so I've left it alone.", null, { error: true });
      return false;
    }
    const { mark } = t;
    const k = this.#scale(t, t.r);
    const stroke = this.#local(s, t.x, t.y, k);
    const m = mark ?? { kind: t.kind, key: t.anchor.key, n: t.anchor.n, stale: false, w: Math.round(t.r.width), h: Math.round(t.r.height), strokes: [] };
    const before = { was: m.was, stale: m.stale };
    this.#run({
      rel: file.rel,
      do: () => {
        m.strokes.push(stroke);
        m.stale = false;
        delete m.was;
        if (!file.list.includes(m)) {
          file.list.push(m);
        }
      },
      undo: () => {
        this.#remove(m.strokes, stroke);
        m.stale = before.stale;
        before.was === undefined || (m.was = before.was);
        m.strokes.length || this.#remove(file.list, m);
      },
    });
    this.#last = { mark: m, time: Date.now(), b: Ink.bounds([s]) };
    return true;
  }

  #intoBox(el, s) {
    const rel = el.inkRel;
    const { list } = Vault.inkAt(rel);
    const r = el.getBoundingClientRect();
    const stroke = this.#local(s, r.left, r.top, el.inkScale);
    this.#last = { rel };
    this.#run({ rel, do: () => list.push(stroke), undo: () => this.#remove(list, stroke) });
    return true;
  }

  /** Is this height on an empty line, or past the end? */
  #blank(y) {
    const { view } = this.#ed;
    const at = y - view.documentTop;
    const { doc } = view.state;
    const last = doc.line(doc.lines);
    const end = view.lineBlockAt(last.from);
    if (at > end.bottom) {
      return { line: last, past: true };
    }
    const block = view.lineBlockAtHeight(at);
    const line = doc.lineAt(block.from);
    return line.text.trim() || block.to > line.to ? null : { line, past: false };
  }

  /** Two empty lines or more, or the end of the note: that's room to draw in. */
  #roomy(y) {
    this.#ed.resized(true);
    const spot = this.#blank(y);
    if (!spot || spot.past) {
      return !!spot;
    }
    const { doc } = this.#ed.view.state;
    const empty = n => n >= 1 && n <= doc.lines && !doc.line(n).text.trim();
    const n = spot.line.number;
    return n == doc.lines || empty(n - 1) || empty(n + 1);
  }

  /** strokes: in screen coordinates. from: a mark that they're taken out of. */
  #newSpace(strokes, from = null) {
    const { view } = this.#ed;
    const { doc } = view.state;
    const top = Ink.bounds(strokes).y0;
    let spot = this.#blank(from ? top : strokes[0].p[1]);
    if (!spot) {
      const line = doc.lineAt(view.lineBlockAtHeight(top - view.documentTop).to);
      spot = { line, past: true };
    }
    // Only empty lines between here and the drawing above: it's the same drawing.
    let n = spot.line.number;
    while (n > 1 && !doc.line(n).text.trim()) {
      n--;
    }
    const above = this.#ed.items.find(i => i.ink && i.lineFrom == doc.line(n).from);
    const box = !from && above && this.#drawings().find(el => this.#ed.view.posAtDOM(el) == above.lineFrom);
    if (box) {
      return this.#intoBox(box, strokes[0]);
    }

    const { rel, name } = Vault.newInk();
    const { list } = Vault.inkAt(rel);
    const full = spot.line.text.trim();
    const at = full ? spot.line.to : spot.line.from;
    const text = `${full ? "\n\n" : ""}![[${name}]]${full && spot.line.number < doc.lines ? "" : "\n"}`;
    const file = this.#marks;
    this.#last = { rel };
    let mine = null;
    this.#run({
      rel,
      rels: from ? [rel, file.rel] : [rel],
      do: () => {
        Vault.keepInk(rel);
        from && this.#remove(file.list, from);
        mine && list.push(...mine);
        this.#ed.splice(at, at, text);
        if (!mine) {
          const el = this.#drawings().find(o => o.inkRel == rel);
          const r = el?.getBoundingClientRect() ?? { left: Ink.bounds(strokes).x0, top };
          const y = from ? top - 6 : r.top; // what moves here starts at the top
          mine = strokes.map(s => this.#local(s, r.left, y, el?.inkScale ?? 1));
          list.push(...mine);
        }
      },
      undo: () => {
        mine.forEach(s => this.#remove(list, s));
        this.#ed.splice(at, at + text.length, "");
        Vault.dropInk(rel);
        from && file.list.push(from);
      },
    });
    return true;
  }

  // ---- The eraser: whole strokes at a time ----

  #wipe(x0, y0, x1, y1) {
    const spots = [];
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 6));
    for (let i = 0; i <= steps; i++) {
      spots.push([x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps]);
    }
    let any = false;
    const sweep = (list, x, y, k, owner) => {
      for (const s of [...list]) {
        const now = owner.words && shown.get(s);
        if (owner.words && !now) {
          continue;
        }
        const on = ([a, b]) => (now ? now.runs.some(run => Ink.hits(run, a - x - now.dx, b - y - now.dy, 5)) : Ink.hits(s, (a - x) / k, (b - y) / k, 5 / k));
        if (spots.some(on)) {
          this.#stroke.wiped.push({ ...owner, list, s, i: list.indexOf(s) });
          this.#remove(list, s);
          any = true;
        }
      }
    };
    for (const el of this.#drawings()) {
      const r = el.getBoundingClientRect();
      sweep(Vault.inkAt(el.inkRel).list, r.left, r.top, el.inkScale, { rel: el.inkRel });
    }
    for (const t of this.#things()) {
      if (t.mark) {
        const f = this.#frame(t);
        sweep(t.mark.strokes, f.x, f.y, this.#scale(t, f.r), { mark: t.mark, rel: this.#marks.rel });
      }
    }
    const sheet = this.#sheet();
    for (const m of this.#marks?.list ? [...this.#marks.list] : []) {
      if (m.kind == "text" && this.#words.has(m)) {
        sweep(m.strokes, sheet.x, sheet.y, 1, { mark: m, rel: this.#marks.rel, words: true });
      }
    }
    any && this.dress();
  }

  #wiped(all) {
    // Already gone from the page. Put them back so that doing it is one step.
    const back = () => [...all].reverse().forEach(({ list, s, i }) => list.splice(i, 0, s));
    back();
    const file = this.#marks;
    const marks = [...new Set(all.map(w => w.mark).filter(Boolean))];
    const drawings = [...new Set(all.filter(w => !w.mark).map(w => w.rel))];
    let cut = [];
    this.#run({
      rel: all[0].rel,
      rels: [...new Set(all.map(w => w.rel))],
      do: () => {
        all.forEach(({ list, s }) => this.#remove(list, s));
        marks.forEach(m => m.strokes.length || this.#remove(file.list, m));
        cut = [];
        for (const rel of drawings) {
          // Nothing left in it, so the space closes up again.
          const i = !Vault.inkAt(rel).list.length && this.#ed.items.find(x => x.ink && Vault.inkRel(x.target, this.#view.rel) == rel);
          if (i) {
            const { doc } = this.#ed.view.state;
            const to = Math.min(i.lineTo + 1, doc.length);
            cut.push({ rel, at: i.lineFrom, text: doc.sliceString(i.lineFrom, to) });
            this.#ed.splice(i.lineFrom, to, "");
            Vault.dropInk(rel);
          }
        }
      },
      undo: () => {
        back();
        marks.forEach(m => file.list.includes(m) || file.list.push(m));
        for (const c of [...cut].reverse()) {
          Vault.keepInk(c.rel);
          this.#ed.splice(c.at, c.at, c.text);
        }
      },
    });
  }

  #remove(list, x) {
    const i = list.indexOf(x);
    i < 0 || list.splice(i, 1);
  }

  clear(m) {
    const file = this.#marks;
    this.#run({ rel: file.rel, do: () => this.#remove(file.list, m), undo: () => file.list.push(m) });
  }

  #keep(m) {
    const { was } = m;
    this.#run({ rel: this.#marks.rel, do: () => { m.stale = false; delete m.was; }, undo: () => { m.stale = true; m.was = was; } });
  }

  /** What's under the mouse, for the right-click menu. */
  menuFor(target, x, y) {
    const box = target.closest(".kd-ink");
    if (box && !this.#ed.readOnly) {
      const { view } = this.#ed;
      return [{ label: "Draw here", run: () => this.start() }, { label: "Delete drawing", danger: true, run: () => {
        const line = view.state.doc.lineAt(view.posAtDOM(box));
        view.dispatch({ changes: { from: line.from, to: Math.min(line.to + 1, view.state.doc.length) }, userEvent: "delete" });
        toast("Drawing removed", { label: "Undo", run: () => this.#ed.history("Undo") });
      } }, null];
    }
    const sheet = this.#sheet();
    const m = this.#marks?.list?.findLast(o => o.kind == "text" && this.#words.has(o) && o.strokes.some(s => {
      const now = shown.get(s);
      return now?.runs.some(run => Ink.hits(run, x - sheet.x - now.dx, y - sheet.y - now.dy, 7));
    }));
    if (m && !this.#ed.readOnly) {
      return [
        { label: "Clear ink", run: () => this.clear(m) },
        (m.mode == "pin" || m.mode == "side") && { label: "Give it its own space", run: () => {
          this.#ed.resized(true);
          this.#newSpace(m.strokes.map(s => {
            const now = shown.get(s);
            return { ...s, p: s.p.map((n, i) => n + (i % 2 ? sheet.y + now.dy : sheet.x + now.dx)) };
          }), m);
        } },
        null,
      ].filter(o => o !== false);
    }
    const host = target.closest(".ink-host");
    const t = host && this.#things().find(x => x.el == host || host.contains(x.el));
    return t?.mark ? [{ label: "Clear ink", run: () => this.clear(t.mark) }, null] : [];
  }

  // ---- Undo ----
  // Each step remembers the note's text. Ctrl+Z takes back ink when the text is
  // still (or again) what it was then; otherwise it's the typing's turn.

  get #doc() {
    return this.#ed.view.state.doc;
  }

  #after(op) {
    for (const rel of op.rels ?? [op.rel]) {
      Vault.inkAt(rel) && Vault.inkChanged(rel, this);
    }
    this.#sort();
    this.dress();
  }

  #run(op) {
    op.do();
    op.doc = this.#doc;
    this.#undo.push(op);
    this.#undo.length > 400 && this.#undo.shift();
    this.#redo = [];
    this.#after(op);
  }

  undo() {
    const op = this.#undo.at(-1);
    if (!op || !this.#view.editing || !this.#doc.eq(op.doc)) {
      return false;
    }
    this.#undo.pop();
    op.undo();
    op.doc = this.#doc;
    this.#redo.push(op);
    this.#after(op);
    return true;
  }

  redo() {
    const op = this.#redo.at(-1);
    if (!op || !this.#view.editing || !this.#doc.eq(op.doc)) {
      return false;
    }
    this.#redo.pop();
    op.do();
    op.doc = this.#doc;
    this.#undo.push(op);
    this.#after(op);
    return true;
  }
}
