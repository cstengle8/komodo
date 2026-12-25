/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The pen. It draws straight onto the note: into a drawing (an .ink.svg on a
 * line of its own) or over an equation, picture or table. What was meant is
 * decided when the pen lifts, so nothing opens, moves or asks beforehand.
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
    new ResizeObserver(() => this.dress()).observe(view.body);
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
    this.#fresh = true;
    this.#spots.clear();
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
      if (u.transactions.some(t => t.docChanged && !["undo", "redo", "input.ink"].some(x => t.isUserEvent(x)))) {
        this.#redo = [];
      }
    }
    if (u.docChanged || this.#fresh) {
      this.#sort();
    }
    this.dress();
  }

  /** Which marks belong to what. */
  #sort() {
    const list = this.#marks?.list;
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
      this.#spots.clear();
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
    if (!this.#byAnchor.size && !root.querySelector(".ink-over")) {
      return;
    }
    for (const t of this.#things()) {
      this.#overlay(t);
    }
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
    const things = this.#things().map(t => ({ ...t, ...this.#frame(t), row: t.el.getBoundingClientRect() }));
    const boxes = this.#drawings().map(el => ({ el, r: el.getBoundingClientRect() }));
    const inside = (r, px, py, m = 0) => px >= r.left - m && px <= r.right + m && py >= r.top - m && py <= r.bottom + m;
    const over = r => Math.max(0, Math.min(b.x1, r.right + 3) - Math.max(b.x0, r.left - 3)) * Math.max(0, Math.min(b.y1, r.bottom + 3) - Math.max(b.y0, r.top - 3));

    // Where the pen came down.
    const box = boxes.find(o => y >= o.r.top && y <= o.r.bottom);
    if (box) {
      return this.#intoBox(box.el, s);
    }
    let thing = things.find(t => inside(t.r, x, y, 4)) ??
      things.find(t => (t.kind == "picture" || t.el.localName != "span") && y >= t.row.top && y <= t.row.bottom);
    // Carrying on beside something that was marked a moment ago.
    const roomy = !thing && this.#roomy(y);
    if (!thing && !roomy && this.#last?.mark && Date.now() - this.#last.time < 6000) {
      const t = things.find(o => o.mark == this.#last.mark);
      if (t) {
        const k = this.#scale(t, t.r);
        const i = Ink.bounds(t.mark.strokes);
        const near = { left: Math.min(t.r.left, t.x + i.x0 * k), right: Math.max(t.r.right, t.x + i.x1 * k), top: Math.min(t.r.top, t.y + i.y0 * k), bottom: Math.max(t.r.bottom, t.y + i.y1 * k) };
        thing = inside(near, x, y, 30) ? t : null;
      }
    }
    // Then what it went around or across. Where someone left room to draw, only around counts.
    thing ??= things.filter(t => !roomy || inside({ left: b.x0, right: b.x1, top: b.y0, bottom: b.y1 }, t.r.left + t.r.width / 2, t.r.top + t.r.height / 2)).map(t => [over(t.r) / Math.max(1, t.r.width * t.r.height), t]).filter(o => o[0] > 0.02).sort((m, n) => n[0] - m[0])[0]?.[1];
    if (thing) {
      return this.#ontoThing(thing, s);
    }
    const crossed = boxes.find(o => over(o.r) > 0);
    if (crossed) {
      return this.#intoBox(crossed.el, s);
    }
    return this.#newSpace(s);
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
    this.#last = { mark: m, time: Date.now() };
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

  #newSpace(s) {
    const { doc } = this.#ed.view.state;
    let spot = this.#blank(s.p[1]);
    if (!spot) {
      // Came down on words, but nearly all of it is on an empty line.
      const ys = s.p.filter((_, i) => i % 2);
      const empty = ys.map(y => this.#blank(y)).filter(Boolean);
      spot = empty.length > ys.length * 0.6 ? empty.sort((a, b) => a.line.from - b.line.from)[0] : null;
    }
    if (!spot) {
      if (Date.now() - (this.hinted ?? 0) > 8000) {
        this.hinted = Date.now();
        toast("The pen can't mark words yet. Draw on an empty line, an equation, a picture or a table.", null, { time: 5000 });
      }
      return false;
    }
    // Only empty lines between here and the drawing above: it's the same drawing.
    let n = spot.line.number;
    while (n > 1 && !doc.line(n).text.trim()) {
      n--;
    }
    const above = this.#ed.items.find(i => i.ink && i.lineFrom == doc.line(n).from);
    const box = above && this.#drawings().find(el => this.#ed.view.posAtDOM(el) == above.lineFrom);
    if (box) {
      return this.#intoBox(box, s);
    }

    const { rel, name } = Vault.newInk();
    const { list } = Vault.inkAt(rel);
    const full = spot.line.text.trim();
    const at = full ? spot.line.to : spot.line.from;
    const text = `${full ? "\n\n" : ""}![[${name}]]\n`;
    this.#last = { rel };
    let stroke = null;
    this.#run({
      rel,
      do: () => {
        Vault.keepInk(rel);
        stroke && list.push(stroke);
        this.#ed.splice(at, at, text);
        if (!stroke) {
          const el = this.#drawings().find(o => o.inkRel == rel);
          const r = el.getBoundingClientRect();
          stroke = this.#local(s, r.left, r.top, el.inkScale);
          list.push(stroke);
        }
      },
      undo: () => {
        this.#remove(list, stroke);
        this.#ed.splice(at, at + text.length, "");
        Vault.dropInk(rel);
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
        if (spots.some(([a, b]) => Ink.hits(s, (a - x) / k, (b - y) / k, 5 / k))) {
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
  menuFor(target) {
    const box = target.closest(".kd-ink");
    if (box && !this.#ed.readOnly) {
      const { view } = this.#ed;
      return [{ label: "Draw here", run: () => this.start() }, { label: "Delete drawing", danger: true, run: () => {
        const line = view.state.doc.lineAt(view.posAtDOM(box));
        view.dispatch({ changes: { from: line.from, to: Math.min(line.to + 1, view.state.doc.length) }, userEvent: "delete" });
        toast("Drawing removed", { label: "Undo", run: () => this.#ed.history("Undo") });
      } }, null];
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
