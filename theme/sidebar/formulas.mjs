/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Typing a formula in a table: suggestions, clicking cells, colors for what it uses, and filling. */

const { encode, FUNCTIONS, HELP, letters, pieces, shift, Wrong } = ChromeUtils.importESModule("chrome://browser/content/komodo/formula.sys.mjs");
import { h } from "./ui.mjs";

export { letters, shift };
export const isFormula = v => typeof v == "string" && /^=\s*[^=\s]/.test(v);
const HUES = 6;
const OFTEN = ["SUM", "AVERAGE", "IF", "COUNT", "MAX", "MIN", "ROUND", "XLOOKUP", "SUMIF", "COUNTIF", "STDEV", "MEDIAN", "TODAY", "LN", "EXP", "SQRT", "PI", "DATE", "SLOPE"];

/** What's wrong with a formula, or null. */
export function wrong(text, book) {
  try {
    encode(text, book, (_, n) => n);
    return null;
  } catch (e) {
    if (e instanceof Wrong) {
      return e;
    }
    throw e;
  }
}

/** The references in a formula that may not be finished yet. */
function refs(text, book) {
  for (let end = text.length; end > 1; ) {
    try {
      return pieces(text.slice(0, end), book).filter(p => p.t == "ref");
    } catch (e) {
      if (!(e instanceof Wrong) || !(e.at < end)) {
        return [];
      }
      end = e.at;
    }
  }
  return [];
}

/** Does a formula say something about its own row? Then the other rows may want it too. */
export function perRow(text, n, book) {
  const list = refs(text, book);
  const sums = [...text.matchAll(/([a-z][a-z0-9.]*)\s*\(/gi)].some(m => FUNCTIONS[m[1].toUpperCase()]?.kind == "A");
  return list.some(p => (p.k == "c" && !p.table && p.a.r == n && !(p.a.abs & 2)) || (p.k == "n" && !p.table && (p.style == 2 || !sums)));
}

const nameOf = c => (/^[\p{L}_][\p{L}\p{N}_]*$/u.test(c) && !/^\$?[a-z]{1,3}\$?\d+$/i.test(c) ? c : `[${c}]`);

/** While a formula is typed. view: the table, at: {r, c} of the cell. */
export class Typing {
  #pick = -1; // suggestion that's chosen with the arrows
  #list = [];
  #from = 0;
  #spot = null; // {from, to, r, c, r2, c2}: a reference that was clicked, until something is typed

  constructor(view, box, typed) {
    Object.assign(this, { view, box, typed });
    this.pop = h("div", { class: "fx-pop", onpointerdown: e => e.preventDefault() });
    document.body.append(this.pop);
    this.input = () => this.look();
    this.place = () => this.#place();
    box.addEventListener("input", () => { this.#spot = null; this.#pick = -1; this.look(); });
    box.addEventListener("click", () => { this.#spot = null; this.look(); });
    box.addEventListener("keyup", e => /^(?:Arrow(?:Left|Right)|Home|End)$/.test(e.key) && this.look());
    view.wrap.addEventListener("scroll", this.place, { passive: true });
    this.look();
  }

  get on() {
    return this.box.value.startsWith("=");
  }

  stop() {
    this.pop.remove();
    this.view.wrap.removeEventListener("scroll", this.place);
    this.#paint([]);
    this.view.letter();
  }

  /** Shows what's wrong, with the cursor there. */
  complain(e) {
    this.error = e.message;
    this.look();
    e.at >= 0 && this.box.setSelectionRange(e.at, e.at);
  }

  // ---- Colors ----

  #paint(list) {
    for (const td of this.painted ?? []) {
      td.classList.remove("ref");
      td.style.removeProperty("--ref");
      td.style.removeProperty("--edge");
    }
    this.painted = [];
    const { view } = this;
    const seen = new Map();
    const at = new Map(view.rows.map((r, i) => [r.n, i]));
    for (const p of list) {
      const key = JSON.stringify([p.table, p.k, p.a, p.b, p.c, p.c2]);
      seen.has(key) || seen.set(key, seen.size % HUES);
      const hue = seen.get(key);
      if (p.table && p.table.toLowerCase() != view.info.name.toLowerCase()) {
        continue;
      }
      let [c1, c2, r1, r2] = p.k == "n" ? [p.c, p.c, 1, Infinity] : p.k == "C" ? [p.c, p.c2, 1, Infinity] : p.k == "c" ? [p.a.c, p.a.c, p.a.r, p.a.r] : [p.a.c, p.b.c, p.a.r, p.b.r];
      [c1, c2, r1, r2] = [Math.min(c1, c2), Math.max(c1, c2), Math.min(r1, r2), Math.max(r1, r2)];
      const rows = r2 - r1 > view.rows.length ? view.rows.map((_, i) => i) : Array.from({ length: r2 - r1 + 1 }, (_, i) => at.get(r1 + i)).filter(i => i != null);
      for (const i of rows) {
        for (let c = c1; c <= c2; c++) {
          const td = view.cell(i, c);
          if (td && !td.classList.contains("ref")) {
            const n = view.rows[i].n;
            td.classList.add("ref");
            td.style.setProperty("--ref", `var(--fx${hue})`);
            const e = (yes, s) => (yes ? `inset ${s} var(--fx${hue})` : null);
            td.style.setProperty("--edge", [e(n == r1 || i == 0, "0 2px"), e(n == r2 || i == view.rows.length - 1, "0 -2px"), e(c == c1, "2px 0"), e(c == c2, "-2px 0")].filter(Boolean).join(", ") || "none");
            this.painted.push(td);
          }
        }
      }
    }
  }

  // ---- Suggestions ----

  look() {
    const { box, view } = this;
    box.classList.toggle("formula", this.on);
    if (!this.on) {
      this.pop.replaceChildren();
      this.#paint([]);
      this.#list = [];
      return;
    }
    view.letter(true);
    const { book } = view;
    const text = box.value;
    const at = box.selectionStart ?? text.length;
    const before = text.slice(0, at);
    this.#paint(refs(text, book));
    const inText = (before.match(/"/g) ?? []).length % 2 == 1;
    const word = inText ? "" : /[\p{L}_[][\p{L}\p{N}_. ]*$/u.exec(before)?.[0] ?? "";
    const w = (word[0] == "[" ? word.slice(1) : /[\p{L}_][\p{L}\p{N}_.]*$/u.exec(before)?.[0] ?? "").toLowerCase();
    this.#list = [];
    if (w && !/!$/.test(before.slice(0, at - w.length)) && !this.#spot) {
      this.#from = at - w.length - (word[0] == "[" ? 1 : 0);
      const cols = book.home.cols.filter(c => c.toLowerCase().includes(w)).sort((a, b) => b.toLowerCase().startsWith(w) - a.toLowerCase().startsWith(w));
      const fns = word[0] == "[" ? [] : Object.keys(HELP).filter(f => f.toLowerCase().startsWith(w)).sort((a, b) => OFTEN.includes(b) - OFTEN.includes(a) || a.length - b.length || a.localeCompare(b));
      const tables = word[0] == "[" ? [] : book.tables.filter(t => t.name != book.home.name && t.name.toLowerCase().startsWith(w));
      this.#list = [
        ...cols.slice(0, 4).map(c => ({ show: c, about: `Column ${letters(book.home.cols.indexOf(c))}`, put: nameOf(c) })),
        ...fns.slice(0, 7).map(f => ({ show: f, about: HELP[f][1], put: `${f}(`, close: !HELP[f][0] })),
        ...tables.slice(0, 3).map(t => ({ show: t.name, about: "Another table", put: `${/^[\p{L}_][\p{L}\p{N}_]*$/u.test(t.name) ? t.name : `'${t.name.replaceAll("'", "''")}'`}!` })),
      ].filter(s => s.put.toLowerCase() != w).slice(0, 9);
    }
    const parts = [];
    if (this.#list.length) {
      this.#pick = Math.min(this.#pick, this.#list.length - 1);
      parts.push(h("div", { class: "fx-list", role: "listbox" }, this.#list.map((s, i) =>
        h("div", { role: "option", "aria-selected": String(i == this.#pick), class: i == this.#pick ? "on" : null, onpointerdown: e => { e.preventDefault(); this.accept(i); } }, h("b", {}, s.show), h("span", {}, s.about)))));
    } else {
      const f = inText ? null : this.#inside(before);
      f && parts.push(h("div", { class: "fx-hint" }, h("b", {}, f), `(${HELP[f][0]})`, h("span", {}, HELP[f][1])));
    }
    if (this.error) {
      parts.unshift(h("div", { class: "fx-error", role: "alert" }, this.error));
      this.error = null;
    }
    this.pop.replaceChildren(...parts);
    this.#place();
  }

  /** The function whose brackets the cursor is in. */
  #inside(before) {
    const open = [];
    for (const m of before.replace(/"[^"]*"/g, "").matchAll(/([a-z][a-z0-9.]*)?\s*\(|\)/gi)) {
      m[0] == ")" ? open.pop() : open.push((m[1] ?? "").toUpperCase());
    }
    const f = open.findLast(Boolean);
    const known = f && Object.hasOwn(FUNCTIONS, f) ? FUNCTIONS[f].same ?? f : null;
    return known && HELP[known] ? known : null;
  }

  #place() {
    // Near the edge the box reaches to the left instead.
    this.box.style.insetInlineStart = "";
    this.box.style.setProperty("--long", this.box.value.length);
    const over = this.on ? this.box.getBoundingClientRect().right - this.view.wrap.getBoundingClientRect().right + 6 : 0;
    over > 0 && (this.box.style.insetInlineStart = `${-1 - over}px`);
    const r = this.box.getBoundingClientRect();
    const p = this.pop.getBoundingClientRect();
    this.pop.style.left = `${Math.max(6, Math.min(r.left, innerWidth - p.width - 6))}px`;
    this.pop.style.top = `${r.bottom + 4 + p.height > innerHeight ? Math.max(6, r.top - p.height - 4) : r.bottom + 4}px`;
  }

  #write(from, to, text, caret = from + text.length) {
    const { box } = this;
    box.setRangeText(text, from, to, "end");
    box.setSelectionRange(caret, caret);
  }

  accept(i = Math.max(0, this.#pick)) {
    const s = this.#list[i];
    if (!s) {
      return false;
    }
    const at = this.box.selectionStart;
    const next = this.box.value[at];
    const put = s.close ? `${s.put})` : s.put;
    this.#write(this.#from, at + (next == "(" && put.endsWith("(") ? 1 : 0), put);
    this.#pick = -1;
    this.look();
    this.box.focus();
    return true;
  }

  // ---- Clicking and arrows ----

  /** Can a cell go where the cursor is? */
  get open() {
    if (!this.on) {
      return false;
    }
    const at = this.box.selectionStart;
    if (this.#spot) {
      return at == this.#spot.to;
    }
    const before = this.box.value.slice(0, at);
    return /[=(,;+\-*/^&<>:]\s*$/.test(before) && (before.match(/"/g) ?? []).length % 2 == 0;
  }

  #say({ r, c, r2, c2 }) {
    const n = i => this.view.rows[i]?.n ?? (this.view.total ?? 0) + 1;
    const [a, b] = [`${letters(Math.min(c, c2))}${Math.min(n(r), n(r2))}`, `${letters(Math.max(c, c2))}${Math.max(n(r), n(r2))}`];
    return a == b ? a : `${a}:${b}`;
  }

  /** A cell was clicked, or dragged over (extend). Returns whether it went into the formula. */
  point(r, c, extend = false) {
    if (!this.open || (r == this.view.sel.r && c == this.view.sel.c && !extend)) {
      return false;
    }
    const s = extend && this.#spot ? { ...this.#spot, r2: r, c2: c } : { from: this.#spot?.from ?? this.box.selectionStart, to: this.#spot?.to ?? this.box.selectionStart, r, c, r2: r, c2: c };
    const text = this.#say(s);
    this.#write(s.from, s.to, text);
    s.to = s.from + text.length;
    this.#spot = s;
    this.look();
    this.view.cell(r, c)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return true;
  }

  /** A column's name was clicked. */
  column(c) {
    if (!this.open) {
      return false;
    }
    const text = nameOf(this.view.book.home.cols[c]);
    const from = this.#spot?.from ?? this.box.selectionStart;
    this.#write(from, this.#spot?.to ?? from, text);
    this.#spot = null;
    this.look();
    return true;
  }

  /** Returns true if the key was for this. */
  key(e) {
    if (!this.on) {
      return false;
    }
    const move = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
    if (this.#list.length && (e.key == "ArrowDown" || e.key == "ArrowUp")) {
      const n = this.#list.length;
      this.#pick = e.key == "ArrowDown" ? (this.#pick + 1) % n : (this.#pick <= 0 ? n : this.#pick) - 1;
      this.look();
      return true;
    }
    if ((e.key == "Tab" && !e.shiftKey && this.#list.length) || (e.key == "Enter" && this.#pick >= 0 && this.#list.length)) {
      return this.accept();
    }
    if (e.key == "Escape" && this.#list.length) {
      this.#list = [];
      this.pop.replaceChildren();
      return true;
    }
    if (move && !e.ctrlKey && !e.altKey && this.typed && this.open) {
      const { view } = this;
      const s = this.#spot ?? { r: view.sel.r, c: view.sel.c, r2: view.sel.r, c2: view.sel.c };
      const r = Math.max(0, Math.min(view.rows.length - 1, s.r2 + move[0]));
      const c = Math.max(0, Math.min(view.info.cols.length - 1, s.c2 + move[1]));
      this.point(r, c, e.shiftKey && !!this.#spot);
      return true;
    }
    if (e.key == "F4") {
      this.#dollars();
      return true;
    }
    // Up and down would save it, which is easy to do by accident halfway.
    return e.key == "ArrowDown" || e.key == "ArrowUp";
  }

  /** B2, $B$2, B$2, $B2 and round again. */
  #dollars() {
    const { box } = this;
    const at = box.selectionStart;
    const p = refs(box.value, this.view.book).find(x => x.from <= at && x.to >= at && (x.k == "c" || x.k == "r"));
    if (!p) {
      return;
    }
    const next = { 0: 3, 3: 2, 2: 1, 1: 0 }[p.a.abs];
    const cell = a => `${next & 1 ? "$" : ""}${letters(a.c)}${next & 2 ? "$" : ""}${a.r}`;
    const old = box.value.slice(p.from, p.to);
    const text = `${/^(?:'(?:[^']|'')+'|[^!'$]+)!/.exec(old)?.[0] ?? ""}${[p.a, p.b].filter(Boolean).map(cell).join(":")}`;
    this.#write(p.from, p.to, text);
    this.#spot = null;
    this.look();
  }
}

/**
 * What goes into new cells when some are dragged out: formulas move along,
 * numbers with an even step go on, dates count days, the rest repeats.
 * from: [{v, f}] in a line, count: how many more, back: against the direction.
 */
export function series(from, count, back = false) {
  const n = from.length;
  const vals = from.map(x => x.v);
  const plain = !from.some(x => x.f);
  const at = k => (back ? from[(((n - 1 - (k % n)) % n) + n) % n] : from[k % n]);
  const day = s => (typeof s == "string" && /^\d{4}-\d\d-\d\d$/.test(s) ? Date.parse(`${s}T00:00Z`) / 86400000 : null);
  let step = null;
  let base = null;
  let out = x => x;
  if (plain && vals.every(v => typeof v == "number") && n > 1) {
    base = vals;
  } else if (plain && vals.every(v => day(v) !== null)) {
    base = vals.map(day);
    out = x => new Date(Math.round(x) * 86400000).toISOString().slice(0, 10);
  }
  if (base) {
    step = n > 1 ? (base[n - 1] - base[0]) / (n - 1) : 1;
    if (base.some((v, i) => Math.abs(v - base[0] - i * step) > 1e-9 * Math.max(1, Math.abs(v)))) {
      step = null;
    }
  }
  return Array.from({ length: count }, (_, k) => (step === null ? { ...at(k), k } : { v: out(Number((back ? base[0] - (k + 1) * step : base[n - 1] + (k + 1) * step).toPrecision(12))), k }));
}
