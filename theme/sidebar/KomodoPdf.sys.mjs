/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The pen in Firefox's PDF viewer. A page of a PDF never changes its shape, so
 * marks simply keep their place on the paper: a quarter of a point is one unit,
 * counted from the top left corner of the page the way it opens. The ink is put
 * inside the viewer's own page, so it scrolls, zooms and turns along with it.
 *
 * The viewer is the browser's own page. Nothing in a PDF can see any of this.
 */

import * as Ink from "chrome://browser/content/komodo/KomodoInk.sys.mjs";

const NS = "http://www.w3.org/2000/svg";
const UNIT = 4; // per point
const SCREEN = 3; // units in a pixel at 100%
const OURS = "Komodo"; // the author on marks saved into a copy

export const isViewer = doc => doc?.nodePrincipal.originNoSuffix == "resource://pdf.js";

export class PdfPages {
  #win;
  #doc;
  #shown = new Map(); // page number -> {div, ink, hi, sig}
  #ports = new Map(); // page number -> how its units go to the PDF's own
  #watch;
  #again;

  /** again: called when the viewer has rebuilt a page. */
  constructor(win, again) {
    this.#win = win;
    this.#doc = win.document;
    this.#again = again;
    this.#watch = new win.MutationObserver(() => {
      for (const o of this.#shown.values()) {
        o.ink.parentNode == o.div && o.hi.parentNode == o.div || o.div.append(o.hi, o.ink);
      }
      this.#again();
    });
  }

  get #app() {
    return Cu.waiveXrays(this.#win).PDFViewerApplication;
  }

  get #viewer() {
    return this.#app.pdfViewer;
  }

  get #box() {
    return this.#doc.getElementById("viewerContainer");
  }

  /** Waits for the pages. A PDF with a password can take as long as it likes. */
  async ready(dead) {
    for (let i = 0; !dead(); i++) {
      const app = this.#app;
      if (app?.pdfDocument && app.pdfViewer?.pagesCount && app.isInitialViewSet) {
        if (!this.turned) {
          this.turned = Cu.exportFunction(() => this.#again(), this.#win);
          app.eventBus.on("rotationchanging", this.turned);
          app.eventBus.on("pagesloaded", this.turned);
        }
        return true;
      }
      await new Promise(done => this.#win.setTimeout(done, i < 40 ? 50 : 400));
    }
    return false;
  }

  /** One of the viewer's own objects, ready to be used. */
  async #ask(promise) {
    return Cu.waiveXrays(await promise);
  }

  /** What tells this PDF from others, wherever it's kept. */
  async info() {
    const { pdfDocument: pdf } = this.#app;
    let text = "";
    let size = "";
    try {
      const page = await this.#ask(pdf.getPage(1));
      const { width, height } = page.getViewport(Cu.cloneInto({ scale: 1 }, this.#win));
      size = `${Math.round(width)}x${Math.round(height)}`;
      const { items } = await this.#ask(page.getTextContent());
      for (let i = 0; i < items.length && text.length < 300; i++) {
        text += items[i].str ?? "";
      }
    } catch (e) {
      console.warn("Komodo: the first page of this PDF can't be read", e);
    }
    return { id: `${pdf.fingerprints[0]}|${pdf.numPages}|${size}|${text.slice(0, 300)}`, second: String(pdf.fingerprints[1] ?? ""), pages: pdf.numPages };
  }

  /** The words on the first page, what's in big letters there, and what the PDF says about itself. */
  async paper() {
    const { pdfDocument: pdf } = this.#app;
    let text = "";
    let title = "";
    const about = {};
    try {
      const items = Array.from((await this.#ask((await this.#ask(pdf.getPage(1))).getTextContent())).items);
      const lines = []; // [size, text], in the order they're written
      for (const o of items) {
        const s = String(o.str ?? "");
        const [a, b] = o.transform ?? [];
        text += s + (o.hasEOL ? "\n" : "");
        if (!s.trim() || Math.abs(b) > Math.abs(a)) {
          continue; // written sideways, like arXiv's stamp
        }
        const size = Math.round(Math.hypot(a, b) * 2) / 2;
        lines.at(-1)?.[0] == size ? (lines.at(-1)[1] += (lines.at(-1)[2] ? " " : "") + s) : lines.push([size, s]);
        lines.at(-1)[2] = o.hasEOL;
        if (text.length > 20000) {
          break;
        }
      }
      const enough = lines.filter(l => l[1].replace(/[^\p{L}]/gu, "").length > 11);
      const big = enough.reduce((m, l) => Math.max(m, l[0]), 0);
      title = enough.find(l => l[0] == big)?.[1].replace(/\s+/g, " ").trim().slice(0, 400) ?? "";
      const { info, metadata } = await this.#ask(pdf.getMetadata());
      about.title = String(info?.Title ?? "").slice(0, 400);
      about.author = String(info?.Author ?? "").slice(0, 1000);
      about.doi = ["prism:doi", "pdfx:doi", "dc:identifier", "crossmark:doi"].map(k => String(metadata?.get(k) ?? "")).concat([String(info?.doi ?? ""), String(info?.Subject ?? "")]).join("\n").slice(0, 2000);
    } catch (e) {
      console.warn("Komodo: couldn't read the first page of this PDF", e);
    }
    return { pdf: true, text: text.slice(0, 20000), big: title, about };
  }

  /** The PDF as it came, without anything drawn on it. */
  async bytes() {
    const data = await this.#app.pdfDocument.getData();
    return new Blob([new Uint8Array(Cu.unwaiveXrays(data))], { type: "application/pdf" });
  }

  /** Is this a copy that we saved with the marks already in it? */
  async isCopy(marks) {
    try {
      const page = await this.#ask(this.#app.pdfDocument.getPage(Math.min(...marks.map(m => m.page))));
      const list = await this.#ask(page.getAnnotations());
      return Array.prototype.some.call(list, a => a.titleObj?.str == OURS);
    } catch {
      return false;
    }
  }

  get page() {
    return this.#viewer.currentPageNumber;
  }

  // ---- Places ----

  #view(n) {
    return this.#viewer.getPageView(n - 1);
  }

  /** A page: its element, its size in units before it was turned, and how it's turned. */
  #geo(n) {
    const view = this.#view(n);
    if (!view) {
      return null;
    }
    const { width, height, scale } = view.viewport;
    const [w, h] = [(width / scale) * UNIT, (height / scale) * UNIT];
    const rot = (((this.#viewer.pagesRotation % 360) + 360) % 360) || 0;
    return { div: Cu.unwaiveXrays(view.div), w, h, rot, W: rot % 180 ? h : w, H: rot % 180 ? w : h };
  }

  /** The same with where it is in the window right now. z: pixels in a unit. */
  #spot(n) {
    const g = this.#geo(n);
    const q = g?.div.getBoundingClientRect();
    if (!q?.width) {
      return null;
    }
    const edge = g.div.clientLeft;
    return { ...g, n, x: q.left + edge, y: q.top + g.div.clientTop, z: (q.width - 2 * edge) / g.w, q };
  }

  /** From the window to the paper. */
  #paper({ W, H, rot, x, y, z }, px, py) {
    const [a, b] = [(px - x) / z, (py - y) / z];
    return rot == 90 ? [b, H - a] : rot == 180 ? [W - a, H - b] : rot == 270 ? [W - b, a] : [a, b];
  }

  /** Is this over the pages, and not over the viewer's own buttons? */
  inside(x, y) {
    const box = this.#box;
    const q = box.getBoundingClientRect();
    return x >= q.left && x < q.left + box.clientWidth && y >= q.top && y < q.top + box.clientHeight && box.contains(this.#doc.elementFromPoint(x, y));
  }

  /** The page under a point, or the closest one. */
  at(x, y) {
    const hit = this.#doc.elementFromPoint(x, y)?.closest(".page[data-page-number]");
    if (hit) {
      return Number(hit.dataset.pageNumber);
    }
    let best = null;
    for (let n = Math.max(1, this.page - 4); n <= Math.min(this.#viewer.pagesCount, this.page + 4); n++) {
      const q = this.#spot(n)?.q;
      const d = q && Math.hypot(Math.max(q.left - x, x - q.right, 0), Math.max(q.top - y, y - q.bottom, 0));
      if (q && (!best || d < best[1])) {
        best = [n, d];
      }
    }
    return best?.[0] ?? null;
  }

  /** A stroke drawn in the window, as it goes on the paper. */
  take(n, s) {
    const g = this.#spot(n);
    const p = [];
    for (let i = 0; i < s.p.length; i += 2) {
      p.push(...this.#paper(g, s.p[i], s.p[i + 1]));
    }
    return { ...s, w: s.w / g.z, p };
  }

  /** The words around a stroke on the paper, in pixels at 100%. */
  #words(n, b, pad) {
    const g = this.#spot(n);
    const layer = g.div.querySelector(".textLayer");
    const out = [];
    if (!layer) {
      return out;
    }
    const range = this.#doc.createRange();
    const place = q => {
      const [x0, y0] = this.#paper(g, q.left, q.top);
      const [x1, y1] = this.#paper(g, q.right, q.bottom);
      return { x: Math.min(x0, x1) / SCREEN, y: (y0 + y1) / 2 / SCREEN, w: Math.abs(x1 - x0) / SCREEN, h: Math.abs(y1 - y0) / SCREEN };
    };
    const near = o => o.x + o.w >= b.x0 - pad && o.x <= b.x1 + pad && o.y + o.h / 2 >= b.y0 - pad && o.y - o.h / 2 <= b.y1 + pad;
    const walk = this.#doc.createTreeWalker(layer, 4);
    let from = 0;
    for (let node; (node = walk.nextNode()); from += node.length + 1) {
      if (!/\S/.test(node.data)) {
        continue;
      }
      range.selectNodeContents(node);
      if (!near(place(range.getBoundingClientRect()))) {
        continue;
      }
      for (const m of node.data.matchAll(/\S+/g)) {
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        const q = range.getBoundingClientRect();
        const o = q.width && q.height && place(q);
        o && near(o) && out.push({ ...o, from: from + m.index, text: m[0] });
      }
    }
    return out;
  }

  /** What a stroke on the paper is about: {mode, said: ["the words", ...]}. */
  about(n, stroke) {
    const s = { ...stroke, w: stroke.w / SCREEN, p: stroke.p.map(v => v / SCREEN) };
    const b = Ink.bounds([s]);
    let words = this.#words(n, b, 24);
    const meant = Ink.meaning(s, b, words.filter(o => b.x0 - 18 <= o.x + o.w && b.x1 + 18 >= o.x));
    if (meant) {
      return { mode: meant.mode, said: meant.parts.map(say) };
    }
    words = words.length ? words : this.#words(n, b, 260);
    if (!words.length) {
      return { mode: "page", said: [] };
    }
    // The line it was written next to, or a bit of it.
    const [mx, my] = [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
    const far = o => Math.hypot(Math.max(o.x - mx, mx - o.x - o.w, 0) * 0.35, Math.max(Math.abs(my - o.y) - o.h / 2, 0));
    const word = words.reduce((a, o) => (far(o) < far(a) ? o : a));
    const row = words.filter(o => Math.abs(o.y - word.y) < Math.max(o.h, word.h) * 0.6).sort((a, c) => a.x - c.x);
    const i = row.indexOf(word);
    const first = Math.max(0, Math.min(i - 2, row.length - 5));
    return { mode: "pin", said: [say(row.slice(first, first + 5))] };
  }

  // ---- Showing the ink ----

  #svg(tag, attrs = {}) {
    const e = this.#doc.createElementNS(NS, tag);
    Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v));
    return e;
  }

  #sheet(blend) {
    const e = this.#svg("svg", { preserveAspectRatio: "none", "aria-hidden": "true", class: "komodo-ink" });
    Object.assign(e.style, { position: "absolute", left: 0, top: 0, width: "100%", height: "100%", overflow: "visible", pointerEvents: "none", zIndex: 3, ...(blend ? { mixBlendMode: "multiply" } : {}) });
    e.append(this.#svg("g"));
    return e;
  }

  draw(marks) {
    if (!this.#app?.pdfDocument) {
      return; // closing
    }
    const pages = new Map();
    for (const m of marks) {
      m.page <= this.#viewer.pagesCount && pages.set(m.page, [...(pages.get(m.page) ?? []), m]);
    }
    for (const [n, o] of this.#shown) {
      if (!pages.has(n)) {
        o.ink.remove();
        o.hi.remove();
        this.#shown.delete(n);
      }
    }
    for (const [n, list] of pages) {
      const { div, w, h, W, H, rot } = this.#geo(n);
      let o = this.#shown.get(n);
      if (o?.div != div) {
        o?.ink.remove();
        o?.hi.remove();
        this.#shown.set(n, (o = { div, ink: this.#sheet(false), hi: this.#sheet(true) }));
        this.#watch.observe(div, { childList: true });
      }
      const strokes = list.flatMap(m => m.strokes);
      const sig = `${w}|${h}|${rot}|${strokes.map(s => s.id)}`;
      if (o.sig != sig) {
        o.sig = sig;
        const turn = { 0: "", 90: `translate(${H} 0) rotate(90)`, 180: `translate(${W} ${H}) rotate(180)`, 270: `translate(0 ${W}) rotate(270)` }[rot] ?? "";
        for (const [svg, hi] of [[o.ink, false], [o.hi, true]]) {
          svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
          svg.firstChild.setAttribute("transform", turn);
          svg.firstChild.replaceChildren(...list.flatMap(m => m.strokes.filter(s => (s.t == "hi") == hi).map(s => {
            const p = this.#svg("path", { d: Ink.pathOf(s), fill: Ink.COLORS[s.c].light, ...(hi ? { opacity: ".42" } : {}) });
            p.mark = m;
            return p;
          })));
        }
      }
      o.ink.parentNode == div && o.hi.parentNode == div || div.append(o.hi, o.ink);
    }
  }

  /** The strokes at a point of the window, as [mark, stroke]. */
  hits(marks, x, y, r) {
    const n = this.at(x, y);
    const g = n && this.#spot(n);
    if (!g) {
      return [];
    }
    const [a, b] = this.#paper(g, x, y);
    return marks.filter(m => m.page == n).flatMap(m => m.strokes.filter(s => Ink.hits(s, a, b, r / g.z)).map(s => [m, s]));
  }

  /** Are two places on a page close enough to be the same bit of writing? */
  near(n, a, b, dx, dy) {
    const { z } = this.#spot(n);
    return a.x0 < b.x1 + dx / z && a.x1 > b.x0 - dx / z && a.y0 < b.y1 + dy / z && a.y1 > b.y0 - dy / z;
  }

  small(n, b, px) {
    const { z } = this.#spot(n);
    return (b.x1 - b.x0) * z < px && (b.y1 - b.y0) * z < px;
  }

  go(n) {
    if (n >= 1 && n <= this.#viewer.pagesCount) {
      this.#viewer.currentPageNumber = n;
    }
  }

  /** Brings a mark into the middle and lets it blink. */
  async find(m) {
    this.go(m.page);
    await new Promise(done => this.#win.requestAnimationFrame(() => this.#win.requestAnimationFrame(done)));
    const box = this.#box;
    const g = this.#spot(m.page);
    if (!g) {
      return;
    }
    const b = Ink.bounds(m.strokes);
    const [cx, cy] = [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
    const [a, c] = { 0: [cx, cy], 90: [g.H - cy, cx], 180: [g.W - cx, g.H - cy], 270: [cy, g.W - cx] }[g.rot] ?? [cx, cy];
    const q = box.getBoundingClientRect();
    box.scrollBy({ top: g.y + c * g.z - q.top - box.clientHeight / 2, left: box.scrollWidth > box.clientWidth ? g.x + a * g.z - q.left - box.clientWidth / 2 : 0, behavior: "instant" });
    const o = this.#shown.get(m.page);
    for (const p of [...(o?.ink.firstChild.children ?? []), ...(o?.hi.firstChild.children ?? [])]) {
      p.mark == m && p.animate([{}, { opacity: 0.1 }, {}], { duration: 500, iterations: 3 });
    }
  }

  // ---- Marks as part of the PDF ----

  /** Puts the marks where the viewer keeps things to be saved or printed. Returns a function that takes them out. */
  #lend(marks) {
    const { pdfDocument: pdf } = this.#app;
    const store = pdf.annotationStorage;
    const { onSetModified, onResetModified } = store;
    const used = !!store.size;
    const keys = [];
    const todo = [];
    for (const m of marks) {
      const view = this.#ports.get(m.page);
      for (const s of view ? m.strokes : []) {
        const value = this.#annotation(m, s, view);
        value && todo.push(value);
      }
    }
    // Marks aren't changes to the PDF: closing it shouldn't ask about them.
    store.onSetModified = store.onResetModified = null;
    todo.forEach((value, i) => {
      const key = `pdfjs_internal_editor_komodo_${i}`;
      keys.push(key);
      store.setValue(key, Cu.cloneInto(value, this.#win));
    });
    return () => {
      keys.forEach(k => store.remove(k));
      used || store.resetModified();
      store.onSetModified = onSetModified;
      store.onResetModified = onResetModified;
    };
  }

  /** A stroke the way the viewer saves a freehand highlight: its outline, filled in. */
  #annotation(m, s, view) {
    const d = Ink.pathOf(s);
    const n = d.match(/-?[\d.]+/g)?.map(Number);
    if (!n || n.length < 6) {
      return null;
    }
    const at = (x, y) => [...view.convertToPdfPoint(x, y)];
    let last = at(n[0], n[1]);
    const outline = [NaN, NaN, NaN, NaN, ...last];
    for (let i = 2; i + 3 < n.length; i += 4) {
      const c = at(n[i], n[i + 1]);
      const e = at(n[i + 2], n[i + 3]);
      outline.push(last[0] + ((c[0] - last[0]) * 2) / 3, last[1] + ((c[1] - last[1]) * 2) / 3, e[0] + ((c[0] - e[0]) * 2) / 3, e[1] + ((c[1] - e[1]) * 2) / 3, ...e);
      last = e;
    }
    const line = [];
    for (let i = 0; i < s.p.length; i += 2) {
      line.push(...at(s.p[i], s.p[i + 1]));
    }
    const [xs, ys] = [0, 1].map(k => outline.filter((v, i) => i % 2 == k && !isNaN(v)));
    const hex = Ink.COLORS[s.c].light;
    return {
      annotationType: 9,
      color: [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)),
      opacity: s.t == "hi" ? 0.42 : 1,
      thickness: s.w / UNIT,
      outlines: { outline, points: [line] },
      pageIndex: m.page - 1,
      rect: [Math.min(...xs) - 1, Math.min(...ys) - 1, Math.max(...xs) + 1, Math.max(...ys) + 1],
      rotation: 0,
      structTreeParentId: null,
      user: OURS,
      date: null,
    };
  }

  /** The whole PDF with the marks in it, for any other program. */
  async copy(marks) {
    await this.prepare(marks);
    const back = this.#lend(marks);
    try {
      const data = await this.#app.pdfDocument.saveDocument();
      return new Blob([new Uint8Array(Cu.unwaiveXrays(data))], { type: "application/pdf" });
    } finally {
      back();
    }
  }

  /** Printing doesn't wait for anybody, so what it needs is looked up beforehand. */
  async prepare(marks) {
    const { pdfDocument: pdf } = this.#app;
    for (const n of new Set(marks.map(m => m.page))) {
      if (!this.#ports.has(n) && n <= pdf.numPages) {
        const page = await this.#ask(pdf.getPage(n));
        this.#ports.set(n, page.getViewport(Cu.cloneInto({ scale: UNIT }, this.#win)));
      }
    }
  }

  /** The viewer is about to print: marks go on paper as well. */
  async print(marks) {
    const back = this.#lend(marks);
    try {
      await new Promise(done => this.#win.setTimeout(done, 0));
      await this.#app._printAnnotationStoragePromise;
    } finally {
      back();
    }
  }

  stop() {
    this.#watch.disconnect();
    try {
      const { eventBus } = this.#app;
      this.turned && eventBus.off("rotationchanging", this.turned);
      this.turned && eventBus.off("pagesloaded", this.turned);
    } catch {} // the viewer is already gone
    this.#shown.forEach(o => (o.ink.remove(), o.hi.remove()));
    this.#shown.clear();
  }
}

/** Words on the paper as text. A PDF can cut them up, and lines end with hyphens. */
function say(words) {
  let out = "";
  let last = null;
  for (const o of words) {
    const same = last && Math.abs(o.y - last.y) < Math.max(o.h, last.h) * 0.6;
    if (last && !same && /\p{L}[-\u00AD]$/u.test(out) && /^\p{Ll}/u.test(o.text)) {
      out = out.slice(0, -1);
    } else if (last && !(same && Math.abs(o.x - last.x - last.w) < o.h * 0.12)) {
      out += " ";
    }
    out += o.text;
    last = o;
  }
  return out.slice(0, 2000);
}
