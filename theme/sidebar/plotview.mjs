/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The plotter: a list of equations next to a plot that follows every key. */

const { KomodoTables: DB, quote } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
const { KomodoVault: Vault } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
import { kindOf, look, dark } from "./chart.mjs";
import { keepPicture, nameIt, putBack, putInNote } from "./chartview.mjs";
import * as E from "./equations.mjs";
import * as F from "./fits.mjs";
import { drawMath } from "./markdown.mjs";
import { body, ends, picture, Plot, points, slide, Stage, tag, text } from "./plot.mjs";
import { ask, button, debounce, fail, h, menu, plain, toast } from "./ui.mjs";

const DRAFT = "komodo.plot.draft"; // what was on it last, when it wasn't saved
export const EXAMPLE = "y = a*sin(b*x)\na = 2 [0..5]\nb = 1 [0..5]";
const TRY = [["A wave with sliders", EXAMPLE], ["A decay", "y = A*exp(-x/tau) + c\nA = 5 [0..10]\ntau = 3 [0.1..10]\nc = 1 [0..5]\nview: -1..15, -1..10"], ["A function and its slope", "f(x) = x^3/6 - x\ny = f'(x) ; dashed\nP = (a, f(a))\ny = f(a) + f'(a)*(x - a)\na = 2 [-4..4]"], ["Circle, heart and an area", "x^2 + y^2 = 9\n(x^2 + y^2 - 1)^3 = x^2*y^3\ny < -x - 4"], ["A family of curves", "n = [1, 2, 3, 4, 5]\ny = x^n {0 < x < 1.5}\nview: -0.2..1.6, -0.2..2.5"]];

export class PlotView {
  name = null; // when it's a saved one
  note = null; // {rel, code} when it came out of a note
  chosen = null; // the row that has the cursor
  parts = []; // what each row is made of on the screen

  constructor(tables) {
    this.tables = tables;
    this.title = h("div", { class: "title" });
    this.where = h("div", { class: "where" });
    this.keep = h("button", { type: "button", class: "solid", onclick: () => this.save() });
    this.list = h("div", { class: "rows" });
    this.stage = h("div", { class: "stage-place" });
    this.el = h("section", { class: "main plotter" },
      h("div", { class: "tools" },
        button("back", "Back", () => this.leave(), { class: "ib back" }),
        h("div", { class: "head" }, this.title, this.where),
        this.keep, button("more", "More", e => this.menu(e.currentTarget))),
      h("div", { class: "desk" }, this.stage, h("div", { class: "lines" }, this.list,
        h("div", { class: "row" }, h("button", { type: "button", onclick: () => this.add() }, "Add a line"), h("button", { type: "button", onclick: e => this.addPoints(e.currentTarget) }, "Points from a table"), h("button", { type: "button", onclick: e => this.examples(e.currentTarget) }, "Examples")))));
    this.remember = debounce(() => {
      if (!this.name && !this.note && this.plot) {
        Services.prefs.setStringPref(DRAFT, text(this.plot.p).slice(0, 20000));
      }
    }, 600);
    this.fetch = debounce(() => this.points(), 120);
    DB.listen(what => (what == "tables" || what == "all") && this.el.isConnected && this.fetch());
  }

  /** from: {} | {code} | {name, code} | {note, code} */
  async open({ name = null, note = null, code = null } = {}) {
    this.name = name;
    this.note = note ? { rel: note, code: body(code) } : null;
    this.chosen = null;
    this.start(code !== null ? body(code) : Services.prefs.getStringPref(DRAFT, "") || EXAMPLE);
  }

  /** Puts these lines on the desk. */
  start(code) {
    this.halt();
    this.plot = new Plot(code);
    this.view = new Stage(this.plot, {
      fixed: true,
      chosen: () => this.chosen,
      view: () => {
        this.plot.p.view = structuredClone(this.plot.view);
        this.remember();
      },
      home: () => {
        this.plot.p.view = null;
        this.plot.view = null;
        this.plot.even = !this.plot.p.log.length;
        this.view.redraw();
        this.remember();
      },
      rows: rows => {
        rows.forEach(i => this.fresh(i));
        this.remember();
      },
      pick: (i, now, e) => {
        i !== null && this.choose(i);
        now?.row != null && this.dot(i, now, e);
      },
      menu: (e, i) => (i === null ? this.menu(null, { x: e.clientX, y: e.clientY }) : this.rowMenu(i, null, { x: e.clientX, y: e.clientY })),
    });
    this.stage.replaceChildren(this.view.el);
    this.head();
    this.fill();
    this.points();
  }

  head() {
    this.title.textContent = this.name ?? (this.note ? "Plot in a note" : "Plotter");
    this.where.textContent = this.note ? Vault.nameFor(this.note.rel) : "";
    this.keep.textContent = this.note ? "Put back" : "Save";
    this.keep.title = this.note ? "Put the plot back in its note" : "Keep this plot in the list";
  }

  leave() {
    this.halt();
    this.note ? window.komodo.go({ view: "notes", note: this.note.rel }) : this.tables.close();
  }

  halt() {
    this.parts.forEach(p => p.slide?.stop());
  }

  async points() {
    const { plot } = this;
    const data = await points(plot.p);
    if (plot != this.plot || data.length != plot.p.rows.length) {
      return;
    }
    const first = !plot.p.view && data.some((d, i) => d?.X && !plot.data[i]?.X);
    plot.data = data;
    first && (plot.view = null);
    this.states();
    this.view.redraw();
  }

  // ---- The lines ----

  fill() {
    this.halt();
    const { rows } = this.plot.p;
    rows.length || rows.push({ text: "" });
    this.parts = rows.map((r, i) => this.row(r, i));
    this.list.replaceChildren(...this.parts.map(p => p.el));
    this.states();
  }

  row(r, i) {
    const part = {};
    const at = () => this.parts.indexOf(part);
    part.key = h("button", { type: "button", class: "key", onclick: () => this.hide(at()), oncontextmenu: e => { e.preventDefault(); e.stopPropagation(); this.rowMenu(at(), e.currentTarget); } });
    part.say = h("div", { class: "say" });
    part.under = h("div", { class: "under" });
    if (r.data) {
      part.pick = h("div", { class: "from" });
      this.columns(r, part);
    } else {
      part.math = h("div", { class: "math", onclick: () => part.input.focus() });
      part.input = h("input", { type: "text", value: r.text, spellcheck: false, "aria-label": `Line ${i + 1}`, placeholder: i ? "" : "y = x^2", autocomplete: "off",
        oninput: () => { this.plot.p.rows[at()].text = part.input.value; this.typed(); },
        onfocus: () => { part.el.classList.add("typing"); this.choose(at(), false); },
        onblur: () => part.el.classList.remove("typing"),
        onkeydown: e => this.key(e, at()),
        onpaste: e => this.paste(e, at()) });
    }
    part.el = h("div", { class: "eq" }, part.key, h("div", { class: "mid" }, part.math, part.input, part.pick, part.under, part.say), button("more", "More", e => this.rowMenu(at(), e.currentTarget)));
    return part;
  }

  /** The table and columns of a line with points. The first two number columns, until others are picked. */
  async columns(r, part) {
    const tables = (await DB.exists()) ? (await DB.list()).map(t => t.name) : [];
    const { data } = r;
    let cols = [];
    try {
      const got = await DB.peek(`SELECT * FROM ${quote(data.from)}`, 200);
      cols = got.columns.filter((_, k) => kindOf(got.rows.map(q => q[k])) == "number");
    } catch {} // the table is gone, which the line says
    const with_ = (list, v) => (v && !list.includes(v) ? [v, ...list] : list);
    const set = (k, v) => {
      data[k] = v;
      k == "from" && (data.x = data.y = "");
      this.columns(r, part);
      this.typed();
      this.points();
    };
    const pick = (label, k, list) => h("select", { "aria-label": label, title: label, onchange: e => set(k, e.target.value) }, [...(data[k] ? [] : [["", label]]), ...with_(list, data[k]).map(v => [v, v])].map(([v, l]) => h("option", { value: v, selected: v == (data[k] ?? "") }, l)));
    part.pick.replaceChildren(pick("Table", "from", tables), pick("Along", "x", cols), pick("Up", "y", cols),
      ...(data.where ? [h("span", { class: "hint" }, data.where)] : []));
    if (!data.x && data.from && cols.length > 1) {
      [data.x, data.y] = cols;
      this.columns(r, part);
      this.points();
    }
  }

  /** Something was typed: work it out again. */
  typed() {
    this.plot.rebuild();
    this.states();
    this.view.redraw();
    this.remember();
  }

  /** A line whose number was changed by dragging. */
  fresh(i) {
    const part = this.parts[i];
    const r = this.plot.p.rows[i];
    if (part?.input && part.input.value != r.text) {
      part.input.value = r.text;
      this.tex(i);
      part.slide?.set();
    }
    this.values();
  }

  tex(i) {
    const part = this.parts[i];
    const it = this.plot.eq.items[i];
    const s = it.kind == "wrong" || it.kind == "words" || it.kind == "empty" ? null : E.lineTeX(it.source, this.plot.eq.defs);
    part.el.classList.toggle("raw", !s);
    if (s && part.shown != s) {
      part.math.dataset.tex = s;
      drawMath(part.math);
    }
    part.shown = s;
  }

  /** Brings every line up to date: color, math, slider, what's wrong. */
  states() {
    const { plot, parts } = this;
    const c = look(dark.matches);
    plot.p.rows.forEach((r, i) => {
      const part = parts[i];
      const it = plot.eq.items[i];
      const hue = plot.hues[i];
      const color = hue == null ? null : hue < 0 ? c.other : c.hues[hue];
      part.key.style.setProperty("--hue", color ?? "transparent");
      part.key.classList.toggle("off", !!r.hidden);
      part.key.classList.toggle("none", color === null);
      part.key.disabled = color === null;
      part.key.title = color === null ? "" : r.hidden ? "Show it" : "Hide it. Right-click for its color";
      part.key.setAttribute("aria-label", part.key.title);
      part.input && this.tex(i);
      // A slider under a number
      const s = it.kind == "slider" ? it.slider : null;
      if (s && !part.slide) {
        const row = part;
        const at = () => this.parts.indexOf(row);
        part.slide = slide(() => this.plot.eq.items[at()]?.slider ?? s, v => {
          const n = at();
          this.plot.slide(n, v);
          row.input.value = this.plot.p.rows[n].text;
          this.tex(n);
          this.values();
          this.view.point(null);
          this.view.redraw(true);
        }, () => this.remember());
        const limits = h("button", { type: "button", class: "limits", title: "Change how far it goes", onclick: () => this.limits(at()) });
        part.limits = limits;
        part.under.replaceChildren(part.slide.el, limits);
      } else if (!s && part.slide) {
        part.slide.stop();
        part.slide = part.limits = null;
        part.under.replaceChildren();
      }
      if (s) {
        part.slide.set();
        const e = ends(s);
        part.limits.textContent = `${F.number(e.lo, 4)} to ${F.number(e.hi, 4)}`;
      }
      const bad = it.error ?? plot.data[i]?.error;
      const typing = it.lost?.length && it.lost.every(n => /^[A-Za-z\u0370-\u03FF]+(?:_\w+|\d+)?$/.test(n));
      part.say.replaceChildren(...(bad ? [h("span", {}, plain(bad)), ...(typing ? [h("button", { type: "button", onclick: () => this.sliders(it.lost, i) }, `Add ${it.lost.length > 1 ? "sliders" : "a slider"} for ${it.lost.join(", ")}`)] : [])] : r.fit ? [h("span", { class: "good" }, r.fit)] : []));
      part.el.classList.toggle("bad", !!bad);
    });
    this.values();
  }

  /** The results of lines that come out as a number. */
  values() {
    this.plot.eq.items.forEach((it, i) => {
      if (it.kind == "value" && !it.error) {
        const v = it.value();
        this.parts[i].say.replaceChildren(h("span", { class: "result" }, `= ${Number.isFinite(v) ? F.number(v, 8) : "not a number"}`));
      }
    });
  }

  choose(i, focus = true) {
    if (this.chosen != i) {
      this.chosen = i;
      this.parts.forEach((p, k) => p.el.classList.toggle("on", k == i));
      this.view.redraw();
    }
    focus && this.parts[i]?.el.scrollIntoView({ block: "nearest" });
  }

  key(e, i) {
    const { rows } = this.plot.p;
    const part = this.parts[i];
    if (e.key == "Enter") {
      this.add(i + 1);
    } else if (e.key == "Backspace" && !part.input.value && rows.length > 1) {
      this.remove(i, true);
    } else if (e.key == "ArrowUp" && i) {
      this.parts.slice(0, i).findLast(p => p.input)?.input.focus();
    } else if (e.key == "ArrowDown") {
      this.parts.slice(i + 1).find(p => p.input)?.input.focus();
    } else if (e.key == "Escape") {
      part.input.blur();
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  /** Several lines at once become several rows, and LaTeX becomes something to type on. */
  paste(e, i) {
    const s = e.clipboardData.getData("text/plain");
    const lines = s.replace(/\\\\\s*(?=\n|$)/g, "").split(/\r?\n/).map(l => l.replace(/^\s*\$\$?|\$\$?\s*$/g, "").trim()).filter(Boolean);
    if (lines.length < 2 && !/\\|[_^]\{|^\$/.test(s)) {
      return;
    }
    e.preventDefault();
    let clean;
    try {
      clean = lines.map(E.fromTeX);
    } catch {
      clean = lines;
    }
    const { input } = this.parts[i];
    input.setRangeText(clean[0] ?? "", input.selectionStart, input.selectionEnd, "end");
    this.plot.p.rows[i].text = input.value;
    if (clean.length > 1) {
      this.plot.p.rows.splice(i + 1, 0, ...clean.slice(1).map(t => ({ text: t })));
      this.settle();
      this.fill();
      this.parts[i + clean.length - 1].input.focus();
    }
    this.typed();
  }

  /** After rows were added or taken away: rows keep the color they have. */
  settle(before = null) {
    const { plot } = this;
    const had = before ?? new Map(plot.p.rows.map((r, i) => [r, plot.hues[i]]));
    plot.data = plot.p.rows.map(r => this.have?.get(r) ?? null);
    plot.rebuild();
    plot.p.rows.forEach((r, i) => {
      const was = had.get(r);
      if (was != null && was >= 0 && plot.hues[i] != null && plot.hues[i] != was) {
        r.color = was;
        plot.rebuild();
      }
    });
  }

  /** Changes the rows, with everybody keeping their color and points. */
  change(f) {
    const { plot } = this;
    this.have = new Map(plot.p.rows.map((r, i) => [r, plot.data[i]]));
    const hues = new Map(plot.p.rows.map((r, i) => [r, plot.hues[i]]));
    f(plot.p.rows);
    this.settle(hues);
    this.chosen = null;
    this.fill();
    this.view.point(null);
    this.view.redraw();
    this.remember();
  }

  add(i = this.plot.p.rows.length, row = { text: "" }) {
    const { rows } = this.plot.p;
    if (!row.text && !row.data && rows.at(-1) && !rows.at(-1).data && !rows.at(-1).text && i == rows.length) {
      this.parts.at(-1).input.focus();
      return;
    }
    this.change(q => q.splice(i, 0, row));
    this.parts[i].input?.focus();
  }

  remove(i, back = false) {
    const row = this.plot.p.rows[i];
    this.change(q => q.splice(i, 1));
    back && (this.parts.slice(0, i).findLast(p => p.input) ?? this.parts.find(p => p.input))?.input.focus();
    if (row.text || row.data) {
      toast("Line removed", { label: "Undo", run: () => this.change(q => q.splice(Math.min(i, q.length), 0, row)) });
    }
  }

  sliders(list, i) {
    this.change(q => q.splice(i + 1, 0, ...list.map(n => ({ text: `${n} = 1` }))));
  }

  hide(i) {
    const r = this.plot.p.rows[i];
    r.hidden = !r.hidden;
    this.typed();
  }

  async limits(i) {
    const s = this.plot.eq.items[i].slider;
    const e = ends(s);
    const num = v => {
      const n = Number(v.replace("−", "-"));
      if (!v.trim() || !Number.isFinite(n)) {
        throw new Error("Those have to be numbers.");
      }
      return n;
    };
    const r = await ask({ title: `How far ${s.name} goes`, ok: "Done", fields: [{ name: "lo", label: "From", value: E.tidy(e.lo) }, { name: "hi", label: "To", value: E.tidy(e.hi) }, { name: "step", label: "In steps of", value: s.step ? E.tidy(s.step) : "", placeholder: "Smooth" }], check: v => {
      const [lo, hi, step] = [num(v.lo), num(v.hi), v.step.trim() ? num(v.step) : null];
      if (lo >= hi) {
        throw new Error("“To” has to be more than “From”.");
      }
      if (step !== null && step <= 0) {
        throw new Error("The steps have to be more than 0.");
      }
      return { lo, hi, step };
    } });
    if (r) {
      Object.assign(s, r, { value: Math.max(r.lo, Math.min(r.hi, s.value)) });
      this.plot.p.rows[i].text = this.parts[i].input.value = E.sliderText(s);
      this.typed();
    }
  }

  // ---- Points ----

  async addPoints(anchor) {
    try {
      const all = (await DB.exists()) ? await DB.list() : [];
      if (!all.length) {
        toast("No tables yet. Make or import one in the Tables tab first.");
        return;
      }
      menu(anchor, all.map(t => ({ label: t.name, run: () => this.add(undefined, { text: "", data: { from: t.name, x: "", y: "" } }) })));
    } catch (e) {
      fail(e);
    }
  }

  dot(i, now, e) {
    const { data } = this.plot.p.rows[i];
    this.tables.known?.includes(data.from) && menu(null, [{ label: "Show this row in the table", run: () => this.tables.openRow(data.from, now.row) }], { x: e.clientX, y: e.clientY });
  }

  /** The sliders that move a line. */
  loose(i) {
    const { eq } = this.plot;
    return [...(eq.items[i].uses ?? [])].filter(d => eq.items[d.i]?.kind == "slider" && eq.defs.get(d.name) == d);
  }

  /** Moves the sliders until the curve goes through the points as well as it can. */
  fit(i, k) {
    const { plot } = this;
    const { eq } = plot;
    const free = this.loose(i);
    const old = free.map(d => d.value);
    const it = eq.items[i];
    const { X, Y } = plot.data[k];
    try {
      let last = null;
      const r = F.fit({ names: free.map(d => d.name), value: (x, p) => {
        if (p != last || free.some((d, n) => d.value !== p[n])) {
          free.forEach((d, n) => (d.value = p[n]));
          eq.refresh();
          last = p;
        }
        return it.f(x);
      } }, X, Y, { start: Object.fromEntries(free.map((d, n) => [d.name, old[n]])) });
      if (!r.p.every(Number.isFinite)) {
        throw new Error("I couldn't make that curve fit. Move the sliders closer first.");
      }
      const before = free.map(d => plot.p.rows[d.i].text);
      const put = list => {
        list.forEach((t, n) => (plot.p.rows[free[n].i].text = this.parts[free[n].i].input.value = t));
        this.typed();
      };
      const rows = free.map(d => plot.p.rows[d.i]);
      put(free.map((d, n) => {
        const s = { ...eq.items[d.i].slider, value: Number(r.p[n].toPrecision(6)) };
        s.lo !== null && (s.lo = Math.min(s.lo, s.value));
        s.hi !== null && (s.hi = Math.max(s.hi, s.value));
        return E.sliderText(s);
      }));
      rows.forEach((q, n) => (q.fit = Number.isFinite(r.se[n]) ? `± ${F.number(r.se[n], 2)} (standard error)` : "The points don't pin this one down"));
      plot.p.rows[i].fit = [Number.isFinite(r.r2) && `R² ${r.r2.toFixed(5)}`, `typical miss ${F.number(r.rmse, 3)}`, `${r.n.toLocaleString()} points`].filter(Boolean).join(", ");
      this.states();
      toast("Fitted", { label: "Undo", run: () => { [...rows, plot.p.rows[i]].forEach(q => delete q.fit); put(before); } });
    } catch (e) {
      free.forEach((d, n) => (d.value = old[n]));
      eq.refresh();
      this.view.redraw();
      fail(e);
    }
  }

  // ---- Menus ----

  rowMenu(i, anchor, at = null) {
    const { plot } = this;
    const r = plot.p.rows[i];
    const it = plot.eq.items[i];
    const drawn = plot.hues[i] != null;
    const c = look(dark.matches);
    const dots = plot.p.rows.map((q, k) => k).filter(k => plot.data[k]?.X);
    const fits = it.kind == "curve" && it.along == "x" && !it.error && this.loose(i).length;
    const names = ["Teal", "Orange", "Blue", "Yellow", "Pink", "Green", "Violet", "Red"];
    menu(anchor, [
      ...(fits ? dots.map(k => ({ label: dots.length > 1 ? `Fit it to ${plot.p.rows[k].data.y}` : "Fit it to the points", run: () => this.fit(i, k) })) : []),
      it.kind == "curve" && it.along == "x" && !it.error && { label: "Add its slope", run: () => this.derive(i) },
      it.kind == "slider" && { label: "How far it goes…", run: () => this.limits(i) },
      drawn && { label: r.hidden ? "Show" : "Hide", run: () => this.hide(i) },
      drawn && !r.data && { label: "Dashed", checked: !!r.dashed, run: () => { r.dashed = !r.dashed; this.typed(); } },
      r.data && { label: r.data.where ? "Change the condition…" : "Only some rows…", run: async () => {
        const v = await ask({ title: "Only rows where", ok: "Done", fields: [{ name: "w", label: "A condition in SQL", value: r.data.where ?? "", placeholder: "Sample = 'A'" }] });
        v && ((r.data.where = v.w.trim()), this.columns(r, this.parts[i]), this.points(), this.remember());
      } },
      ...(drawn ? [null, ...names.map((n, k) => ({ label: n, swatch: c.hues[k], checked: plot.hues[i] == k, run: () => { r.color = k; this.typed(); } }))] : []),
      null,
      !r.data && { label: "Copy as LaTeX", run: () => { const s = E.lineTeX(it.source, plot.eq.defs); s ? (navigator.clipboard.writeText(`$$${s}$$`), toast("Copied. It pastes into a note as an equation.")) : toast("That line can't be read yet."); } },
      { label: "Remove", danger: true, run: () => this.remove(i) },
    ].filter(x => x !== false && x !== undefined), at);
  }

  derive(i) {
    const it = this.plot.eq.items[i];
    const m = /^([A-Za-z\u0370-\u03FF]\w*)\((\w+)\)$/.exec(it.name ?? "");
    const right = it.source.replace(/^\s*y\s*(?:\(\s*x\s*\))?\s*=\s*/, "");
    this.add(i + 1, { text: m ? `y = ${m[1]}'(x)` : `y = d/dx (${it.name ?? right})` });
  }

  examples(anchor) {
    menu(anchor, TRY.map(([label, code]) => ({ label, run: () => {
      const old = text(this.plot.p);
      this.start(code);
      this.remember();
      old && toast("Your lines were replaced", { label: "Undo", run: () => { this.start(old); this.remember(); } });
    } })));
  }

  menu(anchor, at = null) {
    const { plot, name } = this;
    const { p } = plot;
    const log = k => () => {
      p.log = ["x", "y"].filter(q => (q == k ? !p.log.includes(k) : p.log.includes(q)));
      p.view = plot.view = null;
      plot.even = !p.log.length;
      this.view.redraw();
      this.remember();
    };
    const title = p.title || name || "Plot";
    menu(anchor, [
      { label: "Put in a note…", run: () => putInNote(`\`\`\`plot\n${text(p)}\n\`\`\``, title, "It goes at the end. Its sliders work there too.").catch(fail) },
      { label: "Save a picture…", run: () => keepPicture(title, () => this.pictures()) },
      { label: "Copy the picture", run: () => keepPicture(title, () => this.pictures(), true) },
      null,
      { label: "Same scale both ways", checked: plot.even, run: () => {
        plot.even = !plot.even;
        plot.even && (p.log = []);
        this.view.redraw();
      } },
      { label: "Log scale along the bottom", checked: p.log.includes("x"), run: log("x") },
      { label: "Log scale up the side", checked: p.log.includes("y"), run: log("y") },
      { label: "Angles in degrees", checked: p.deg, run: () => { p.deg = !p.deg; this.typed(); } },
      { label: "Title and names…", run: async () => {
        const v = await ask({ title: "Title and names", ok: "Done", fields: [{ name: "title", label: "Title", value: p.title ?? "" }, { name: "x", label: "Along the bottom", value: p["x label"] ?? "" }, { name: "y", label: "Up the side", value: p["y label"] ?? "" }] });
        v && (Object.assign(p, { title: v.title.trim(), "x label": v.x.trim(), "y label": v.y.trim() }), this.view.redraw(), this.remember());
      } },
      null,
      { label: "Start over", run: () => {
        const old = text(p);
        this.name = this.note ? this.name : null;
        this.start("");
        this.remember();
        toast("Cleared", { label: "Undo", run: () => { this.start(old); this.remember(); } });
      } },
      ...(name ? [
        { label: "Save as another plot…", run: () => this.save(true) },
        { label: "Rename…", run: async () => {
          const to = await nameIt("plot", name, tag(text(p)), name);
          to && ((this.name = to), (this.tables.charted = to), this.head(), this.tables.list());
        } },
        { label: "Delete plot", danger: true, run: () => this.tables.dropChart(name) },
      ] : []),
    ], at);
  }

  /** The plot as it goes into a file. */
  pictures() {
    return picture(this.plot);
  }

  async save(fresh = false) {
    const { p } = this.plot;
    const code = text(p);
    try {
      if (this.note) {
        await putBack(this.note.rel, "plot", this.note.code, code);
        return;
      }
      if (this.name && !fresh) {
        await DB.saveChart(this.name, tag(code));
        toast("Saved");
        return;
      }
      const name = await nameIt("plot", p.title || p.rows.find(r => r.text)?.text || "Plot", tag(code));
      if (name) {
        this.name = this.tables.charted = name;
        this.head();
        this.tables.list();
      }
    } catch (e) {
      fail(e);
    }
  }
}

/** An equation out of a note, ready to plot. Asks which letter is x if it can't tell. */
export async function fromMath(tex) {
  let s = E.fromTeX(tex).replace(/[.,;]\s*$/, "").trim();
  const parts = s.split(/(?<![<>])=/);
  const free = t => E.build([`q_plot = ${t}`]).items[0].lost ?? [];
  if (parts.length > 2) {
    s = `${parts[0]} = ${parts.at(-1)}`; // y = this = that
  }
  let [left, right] = parts.length > 1 ? [parts[0].trim(), parts.at(-1).trim()] : ["y", s];
  const uses = t => new RegExp(`(^|[^\\p{L}_])${t}(?![\\p{L}\\d_])`, "u");
  const item = E.build([s]).items[0];
  if (/[<>]/.test(s) || (["implicit", "path", "region", "point"].includes(item.kind)) || (uses("x").test(s) && uses("y").test(s) && parts.length > 1)) {
    const lost = item.lost ?? [];
    return [s, ...lost.map(n => `${n} = 1`)].join("\n");
  }
  // f(t) = ... says it itself.
  const said = /^[\p{L}_\d]+\s*\(\s*([\p{L}_\d]+)\s*\)$/u.exec(left)?.[1];
  let along = said ?? (uses("x").test(right) ? "x" : null);
  if (!along) {
    const all = [...new Set([...(uses("t").test(right) ? ["t"] : []), ...(uses("theta").test(right) ? ["theta"] : []), ...free(right)])];
    if (!all.length) {
      return `y = ${right}`;
    }
    along = all[0];
    if (all.length > 1) {
      const r = await ask({ title: "Plot this equation", text: "Which letter goes along the bottom? The others become sliders.", ok: "Plot", fields: [{ name: "x", label: "Along the bottom", type: "select", options: all.map(n => [n, n]) }] });
      if (!r) {
        return null;
      }
      along = r.x;
    }
  }
  if (along != "x") {
    right = right.replace(new RegExp(uses(along).source, "gu"), "$1x");
  }
  const line = `y = ${right}`;
  const lost = E.build([line]).items[0].lost ?? [];
  const name = /^[\p{L}_\d]+(?=\s*(?:\(|$))/u.exec(left)?.[0];
  return [line, ...lost.map(n => `${n} = 1`), ...(along != "x" ? [`x label: ${along}`] : []), ...(name && name != "y" ? [`y label: ${name}`] : [])].join("\n");
}
