/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Where a chart is put together: pick columns, and it draws while you pick. */

const { KomodoTables: DB, quote } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
const { KomodoVault: Vault, safeName } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
import { dark, draw, kindOf, load, picture, put, read, text, TYPES } from "./chart.mjs";
import * as F from "./fits.mjs";
import { drawMath } from "./markdown.mjs";
import { follow, isPlot } from "./plot.mjs";
import { ask, button, debounce, fail, h, menu, pickFile, plain, toast } from "./ui.mjs";

export const block = spec => `\`\`\`chart\n${text(spec)}\n\`\`\``;
const BLOCK = /^(`{3,}|~{3,})[ \t]*chart\b[^\n]*\n([\s\S]*?)^\1[ \t]*$/gim;
const yes = v => /^(y|on|1|true)/i.test(v ?? "");
const has = (spec, k) => (spec.log ?? []).includes(k);
const f3 = v => (Number.isFinite(v) ? F.number(v, 5) : "");

/** Saves a chart as a picture, or copies it. */
export const savePicture = (spec, data, copy = false) => keepPicture(spec.title || [spec.y?.join(" and "), spec.x].filter(Boolean).join(" by ") || "Chart", () => picture(spec, data), copy);

/** Saves or copies what make() draws: {svg, png}. */
export async function keepPicture(title, make, copy = false) {
  try {
    if (copy) {
      const { png } = await make();
      const image = Cc["@mozilla.org/image/tools;1"].getService(Ci.imgITools).decodeImageFromArrayBuffer(await png.arrayBuffer(), "image/png");
      const t = Cc["@mozilla.org/widget/transferable;1"].createInstance(Ci.nsITransferable);
      t.init(null);
      t.addDataFlavor("application/x-moz-nativeimage");
      t.setTransferData("application/x-moz-nativeimage", image);
      Services.clipboard.setData(t, null, Services.clipboard.kGlobalClipboard);
      toast("Picture copied");
      return;
    }
    const name = safeName(title).slice(0, 80) || "Picture";
    const path = await pickFile({ title: "Save a picture", mode: "save", name: `${name}.png`, filters: [["Picture", "*.png"], ["Drawing that scales", "*.svg"]] });
    if (path) {
      const { svg, png } = await make();
      await (/\.svg$/i.test(path) ? IOUtils.writeUTF8(path, svg) : IOUtils.write(path, new Uint8Array(await png.arrayBuffer())));
      toast("Picture saved", { label: "Show it", run: async () => (await IOUtils.getFile(path)).reveal() });
    }
  } catch (e) {
    fail(e);
  }
}

/** Swaps a block in its note for another one, wherever it is by now. kind: chart or plot. */
export async function putBack(rel, kind, old, code) {
  const doc = await Vault.open(rel);
  let done = false;
  const next = doc.text.replace(new RegExp(BLOCK.source.replace("chart", kind), "gim"), (all, tick, body) => {
    if (done || body.trimEnd() != old.trimEnd()) {
      return all;
    }
    done = true;
    return `${tick}${kind}\n${code}\n${tick}`;
  });
  if (!done) {
    throw new Error(`That ${kind} was changed or removed in the note meanwhile. Use More > Put in a note to add this one.`);
  }
  Vault.edit(rel, next, null);
  window.komodo.go({ view: "notes", note: rel });
}

/** Adds a block to the end of a note that you pick. */
export async function putInNote(text, title, say) {
  Vault.notes().length || (await Vault.scan());
  const notes = Vault.notes().sort((a, b) => b.mtime - a.mtime).slice(0, 300);
  const r = await ask({ title: "Put in a note", text: say, ok: "Put it there", fields: [{ name: "to", label: "Note", type: "select", options: [["", "A new note"], ...notes.map(n => [n.rel, Vault.nameFor(n.rel)])] }] });
  if (!r) {
    return;
  }
  const rel = r.to || (await Vault.create(safeName(title).slice(0, 80)));
  const doc = await Vault.open(rel);
  Vault.edit(rel, `${doc.text.trim() ? `${doc.text.trimEnd()}\n\n` : ""}${text}\n`, null);
  window.komodo.go({ view: "notes", note: rel });
}

/** Asks for a name and keeps a chart or plot under it. from: its name so far, when it's getting another one. */
export function nameIt(kind, value, code, from = null) {
  return ask({ title: `${from ? "Rename" : "Save"} ${kind}`, ok: from ? "Rename" : "Save", fields: [{ name: "name", label: "Name", value: value.slice(0, 80) }], check: async v => {
    const n = v.name.trim();
    if (!n) {
      throw new Error("It needs a name.");
    }
    const same = n.toLowerCase() == from?.toLowerCase();
    if (!same && (await DB.charts()).some(([q]) => q.toLowerCase() == n.toLowerCase())) {
      throw new Error(`There's something called “${n}” already.`);
    }
    from && (await DB.deleteChart(from));
    await DB.saveChart(n, code);
    return n;
  } });
}

/** Charts follow when a table or one of its columns gets another name. */
export async function renamed(table, to, column = null) {
  for (const [name, code] of await DB.charts()) {
    try {
      if (isPlot(code)) {
        const next = follow(code, table, to, column);
        next && (await DB.saveChart(name, next));
        continue;
      }
      const spec = read(code);
      if (spec.from?.toLowerCase() != table.toLowerCase()) {
        continue;
      }
      if (column) {
        const swap = v => (v?.toLowerCase() == column.toLowerCase() ? to : v);
        for (const k of ["x", "color", "group", "error"]) {
          spec[k] &&= swap(spec[k]);
        }
        spec.y &&= spec.y.map(swap);
      } else {
        spec.from = to;
      }
      await DB.saveChart(name, text(spec));
    } catch {} // a chart that can't be read stays as it is
  }
}

export class ChartView {
  spec = { type: "scatter" };
  columns = []; // [{name, kind}]
  name = null; // when it's a saved one
  note = null; // {rel, code} when it came out of a note
  data = null;

  constructor(tables) {
    this.tables = tables;
    this.title = h("div", { class: "title" });
    this.where = h("div", { class: "where" });
    this.keep = h("button", { type: "button", class: "solid", onclick: () => this.save() });
    this.controls = h("div", { class: "picks" });
    this.stage = h("div", { class: "stage" });
    this.found = h("div", { class: "found" });
    this.el = h("section", { class: "main charting" },
      h("div", { class: "tools" },
        button("back", "Back", () => this.leave(), { class: "ib back" }),
        h("div", { class: "head" }, this.title, this.where),
        this.keep, button("more", "More", e => this.menu(e.currentTarget))),
      this.controls, h("div", { class: "wrap" }, this.stage, this.found));
    this.soon = debounce(() => this.show(), 130);
    new ResizeObserver(() => this.data && this.stage.clientWidth != this.wide && this.paint()).observe(this.stage);
    dark.addEventListener("change", () => this.el.isConnected && this.data && this.paint());
    DB.listen(what => (what == "tables" || what == "all") && this.el.isConnected && this.soon());
  }

  /** from: {table, picked: [names]} | {sql} | {name, code} | {note, code} */
  async open({ table = null, picked = [], sql = null, name = null, note = null, code = null }) {
    this.name = name;
    this.note = note ? { rel: note, code } : null;
    this.data = null;
    this.wrong = null;
    this.stage.replaceChildren();
    this.found.replaceChildren();
    try {
      this.spec = code !== null ? read(code) : { type: "scatter", ...(table ? { from: table } : { sql }) };
    } catch (e) {
      this.spec = null;
      this.head();
      this.controls.replaceChildren();
      this.stage.replaceChildren(h("p", { class: "hint error" }, plain(e)));
      return;
    }
    await this.look();
    code === null && this.guess(picked);
    this.head();
    this.build();
    await this.show();
  }

  /** What columns there are, and what's in them. */
  async look() {
    const { spec } = this;
    try {
      const r = await DB.peek(spec.sql || `SELECT * FROM ${quote(spec.from)}`, 300);
      this.columns = r.columns.map((name, i) => ({ name, kind: kindOf(r.rows.map(row => row[i])) })).filter(c => c.name.toLowerCase() != "tick");
    } catch {
      this.columns = [];
    }
  }

  /** A first chart that makes some sense of the columns. */
  guess(picked) {
    const { spec } = this;
    const C = picked.length ? this.columns.filter(c => picked.includes(c.name)) : this.columns;
    const N = C.filter(c => c.kind == "number");
    const time = C.find(c => c.kind == "time");
    const words = C.find(c => c.kind == "text");
    if (time && N.length) {
      Object.assign(spec, { type: "line", x: time.name, y: picked.length ? N.map(c => c.name) : [N[0].name] });
    } else if (N.length > 1) {
      Object.assign(spec, { x: N[0].name, y: picked.length ? N.slice(1).map(c => c.name) : [N[1].name] });
    } else if (N.length && words) {
      Object.assign(spec, { type: "bar", x: words.name, y: [N[0].name] });
    } else if (N.length) {
      Object.assign(spec, { type: "histogram", x: N[0].name });
    } else if (words ?? C[0]) {
      Object.assign(spec, { type: "bar", x: (words ?? C[0]).name });
    }
  }

  head() {
    const { spec } = this;
    this.title.textContent = this.name ?? (this.note ? "Chart in a note" : "New chart");
    this.where.textContent = this.note ? Vault.nameFor(this.note.rel) : spec?.from ?? (spec?.sql ? "From a query" : "");
    this.keep.textContent = this.note ? "Put back" : "Save";
    this.keep.title = this.note ? "Put the chart back in its note" : "Keep this chart in the list";
    this.keep.hidden = !spec;
  }

  leave() {
    const { spec, note } = this;
    if (note) {
      window.komodo.go({ view: "notes", note: note.rel });
    } else if (spec?.from && this.tables.known?.includes(spec.from)) {
      this.tables.open(spec.from);
    } else if (spec?.sql) {
      this.tables.openSQL(spec.sql);
    } else {
      this.tables.close();
    }
  }

  // ---- Picking ----

  set(changes) {
    for (const [k, v] of Object.entries(changes)) {
      v === "" || v == null || (Array.isArray(v) && !v.length) ? delete this.spec[k] : (this.spec[k] = v);
    }
    this.soon();
  }

  pick(label, value, options, run, more = {}) {
    const s = h("select", { onchange: e => run(e.target.value), ...more }, options.map(([v, l]) => h("option", { value: v, selected: v == (value ?? "") }, l)));
    return h("label", {}, h("span", {}, label), s);
  }

  type(label, value, run, more = {}) {
    // A box that only counts once you're done typing, or stop for a moment.
    let last = value ?? "";
    const go = v => v != last && ((last = v), run(v.trim()));
    const later = debounce(go, 600);
    return h("label", { class: more.full ? "full" : null }, h("span", {}, label), h("input", { type: "text", value: last, placeholder: more.hint, title: more.title, spellcheck: false, oninput: e => later(e.target.value), onchange: e => go(e.target.value) }));
  }

  check(label, on, run) {
    return h("label", { class: "tick" }, h("input", { type: "checkbox", checked: !!on, onchange: e => run(e.target.checked) }), label);
  }

  build() {
    const { spec } = this;
    const t = spec.type;
    const redo = changes => {
      this.set(changes);
      this.build();
    };
    const cols = (kinds, none = null) => {
      const C = this.columns.filter(c => !kinds || kinds.includes(c.kind));
      return [...(none == null ? [] : [["", none]]), ...C.map(c => [c.name, c.name])];
    };
    /** Also shows a column that doesn't seem to fit, if it's what the chart says. */
    const with_ = (list, v) => (v && !list.some(q => q[0] == v) ? [...list, [v, v]] : list);
    const col = (label, k, kinds, none) => this.pick(label, spec[k], with_(cols(kinds, none), spec[k]), v => redo({ [k]: v }));
    const numbers = cols(["number"]);
    const ys = spec.y ?? [];
    const many = ["scatter", "line", "bar", "box"].includes(t) && !spec.color && !(t == "box" && spec.x);
    const up = many || !ys.length ? [...ys, null] : ys.slice(0, 1);
    const tall = up.filter((y, i) => i < 8 && (y !== null || i == 0 || numbers.length > ys.length)).map((y, i) => this.pick(i ? "Also" : t == "control" ? "Watch" : t == "bar" ? "Bars show" : "Up the side", y, with_([["", y === null && i ? "Add another…" : t == "bar" && !i ? "How many rows" : i ? "None" : "Pick one"], ...numbers.filter(q => q[0] == y || !ys.includes(q[0]))], y),
      v => redo({ y: v ? (y === null ? [...ys, v] : ys.map((q, k) => (k == i ? v : q))) : ys.filter((_, k) => k != i) })));

    const first = [this.pick("Chart", t, Object.entries(TYPES), v => {
      const keep = { type: v };
      if (v == "histogram" && !spec.x) {
        keep.x = ys[0];
      } else if (v == "histogram" && ys.length && this.columns.find(c => c.name == spec.x)?.kind != "number") {
        keep.x = ys[0];
      } else if (t == "histogram" && v != "histogram" && !ys.length && spec.x) {
        Object.assign(keep, { y: [spec.x], x: "" });
      }
      v == "histogram" || /normal/i.test(spec.fit ?? "") ? (keep.fit = v == "histogram" && /normal/i.test(spec.fit ?? "") ? spec.fit : "") : null;
      redo(keep);
    })];
    if (t == "histogram") {
      first.push(col("Of", "x", ["number"]), col("Color by", "color", ["text", "number"], "Nothing"), this.pick("Curve", /normal/i.test(spec.fit ?? "") ? "normal" : "", [["", "None"], ["normal", "Normal distribution"]], v => redo({ fit: v })));
    } else if (t == "control") {
      first.push(...tall.slice(0, 1), col("In order of", "x", null, "The table"), col("In groups of", "group", null, "One point per row"));
    } else {
      first.push(col(t == "bar" ? "One bar for each" : t == "box" ? "One box for each" : "Along the bottom", "x", null, t == "box" ? "Column" : t == "line" ? "Row number" : t == "bar" ? "Pick one" : "Pick one"), ...tall);
      t == "box" || ys.length > 1 || first.push(col("Color by", "color", ["text", "number", "time"], "Nothing"));
      if (t == "bar") {
        ys.length && first.push(this.pick("Several rows", spec.bars ?? "mean", [["mean", "Average"], ["sum", "Total"], ["median", "Median"], ["min", "Lowest"], ["max", "Highest"], ["count", "Count"]], v => redo({ bars: v == "mean" ? "" : v })));
      } else if (t != "box") {
        const own = spec.fit && !F.MODELS[spec.fit];
        first.push(this.pick("Curve", own || this.own ? "own" : spec.fit, [["", "None"], ...Object.entries(F.MODELS).map(([k, m]) => [k, m.label]), ["own", "My own equation…"]], v => {
          this.own = v == "own";
          redo({ fit: v == "own" ? "" : v, start: "" });
          this.own && this.controls.querySelector("[data-own] input")?.focus();
        }));
        if (own || this.own) {
          const eq = this.type("y =", own ? spec.fit : "", v => this.set({ fit: v }), { hint: "a*exp(-x/b) + c", title: "Letters are what it looks for. exp, ln, log, sqrt, sin and so on work, and ^ is a power." });
          eq.dataset.own = "";
          first.push(eq, this.type("Start from (optional)", spec.start, v => this.set({ start: v }), { hint: "a=10, b=2" }));
        }
      }
    }
    const more = [];
    const curved = (t == "scatter" || t == "line") && (spec.fit || this.own);
    if (t == "scatter" || t == "line") {
      more.push(this.pick("Error bars", spec.error, with_(cols(["number"], "None"), spec.error), v => this.set({ error: v })));
    } else if (t == "bar" && (spec.bars ?? "mean") == "mean" && ys.length) {
      more.push(this.pick("Error bars", spec.error, [["", "None"], ["sd", "Standard deviation"], ["se", "Standard error"], ["ci", "95% confidence"]], v => this.set({ error: v })));
    }
    t == "histogram" && more.push(this.type("How many bars", spec.bins, v => this.set({ bins: v }), { hint: "Automatic" }));
    more.push(this.type("Limits", spec.limits, v => this.set({ limits: v }), { hint: "2..8", title: "The lowest and highest that's fine, with two dots in between. Leave one out for a limit on one side." }));
    t == "scatter" || t == "line" || more.push(this.type("Target", spec.target, v => this.set({ target: v }), { hint: "5" }));
    spec.from && more.push(this.type("Only rows where", spec.where, v => this.set({ where: v }), { hint: "Sample = 'A'", title: "A condition in SQL" }));
    more.push(this.type("Title", spec.title, v => this.set({ title: v })), this.type("Name along the bottom", spec["x label"], v => this.set({ "x label": v }), { hint: spec.x }), this.type("Name up the side", spec["y label"], v => this.set({ "y label": v }), { hint: ys[0] }));
    if (t == "scatter" || t == "line" || t == "histogram") {
      more.push(this.type("Bottom from, to", spec["x range"], v => this.set({ "x range": v }), { hint: "0..10" }));
    }
    more.push(this.type("Side from, to", spec["y range"], v => this.set({ "y range": v }), { hint: "0..10" }));
    const log = (k, on) => this.set({ log: ["x", "y"].filter(q => (q == k ? on : has(spec, q))) });
    const ticks = [
      curved && this.check("Show how sure the curve is (95%)", yes(spec.band), on => this.set({ band: on ? "yes" : "" })),
      (t == "scatter" || t == "line") && this.check("Log scale along the bottom", has(spec, "x"), on => log("x", on)),
      (t == "scatter" || t == "line" || t == "box") && this.check("Log scale up the side", has(spec, "y"), on => log("y", on)),
    ].filter(Boolean);
    const open = this.controls.querySelector("details")?.open ?? ["error", "limits", "target", "where", "title", "x label", "y label", "x range", "y range", "log", "bins", "band"].some(k => spec[k]?.length);
    this.controls.replaceChildren(h("div", { class: "row1" }, first), h("details", { open }, h("summary", {}, "More"), h("div", { class: "row1" }, more), ticks.length ? h("div", { class: "ticks" }, ticks) : null));
  }

  // ---- Drawing ----

  async show() {
    const turn = (this.turn = {});
    const { spec } = this;
    if (!spec) {
      return;
    }
    try {
      const data = await load(spec);
      if (turn == this.turn) {
        this.data = data;
        this.wrong = null;
        this.paint();
      }
    } catch (e) {
      if (turn == this.turn) {
        this.data = null;
        this.stage.replaceChildren(h("p", { class: "hint error" }, plain(e)));
        this.found.replaceChildren();
      }
    }
  }

  paint() {
    this.wide = this.stage.clientWidth;
    if (!this.wide) {
      return;
    }
    try {
      this.out = draw(this.spec, this.data, { width: this.wide });
      put(this.stage, this.out, { pick: (s, e) => this.dot(s, e) });
      this.tell();
    } catch (e) {
      this.stage.replaceChildren(h("p", { class: "hint error" }, plain(e)));
      this.found.replaceChildren();
    }
  }

  /** The numbers behind the curves, to read and to copy. */
  tell() {
    const { results, capability: q } = this.out;
    const many = results.length > 1;
    this.found.replaceChildren(...results.filter(r => r.fit).map(({ name, fit: r }) => {
      const tex = `y = ${F.write(r.tree)} = ${F.write(r.tree, { p: r.p, n: r.show })}`;
      const eq = h("div", { class: "math big", data: { tex } });
      drawMath(eq);
      return h("div", { class: "fit" }, many && h("h3", {}, name), eq,
        h("table", {}, h("thead", {}, h("tr", {}, ["", "Value", "± standard error", "95% between", "and"].map(s => h("th", {}, s)))),
          h("tbody", {}, r.names.map((n, i) => h("tr", {}, h("th", {}, n), h("td", {}, F.number(r.p[i], 6)), h("td", {}, Number.isFinite(r.se[i]) ? F.number(r.se[i], 3) : "unknown"), h("td", {}, f3(r.low[i])), h("td", {}, f3(r.high[i])))))),
        h("p", { class: "hint" }, `${Number.isFinite(r.r2) ? `R² ${r.r2.toFixed(5)}   ·   ` : ""}typical miss ${F.number(r.rmse, 4)}   ·   ${r.n.toLocaleString()} points   `,
          h("button", { type: "button", onclick: () => { navigator.clipboard.writeText(`$$${tex}$$`); toast("Copied. It pastes into a note as an equation."); } }, "Copy equation")));
    }), ...(q ? [h("div", { class: "fit" }, h("table", {}, h("tbody", {}, [["Cp", q.cp, "how well the spread fits between the limits, short term"], ["Cpk", q.cpk, "the same, counting how centered it is"], ["Pp", q.pp, "how well the overall spread fits"], ["Ppk", q.ppk, "the same, counting how centered it is"]].filter(r => Number.isFinite(r[1]) && r[1] !== null).map(([n, v, say]) => h("tr", {}, h("th", {}, n), h("td", {}, v.toFixed(3)), h("td", { class: "say" }, say))))))] : []));
  }

  dot(s, e) {
    const { spec } = this;
    if (s.row == null || !spec.from) {
      return;
    }
    const id = String(s.row);
    const out = spec.without ?? [];
    const curve = (spec.type == "scatter" || spec.type == "line") && spec.fit;
    menu(null, [
      curve && (out.includes(id) ? { label: "Count it in the curve again", run: () => this.set({ without: out.filter(v => v != id) }) } : { label: "Leave it out of the curve", run: () => this.set({ without: [...out, id] }) }),
      curve && out.length > 0 && { label: `Count all ${out.length} left out again`, run: () => this.set({ without: [] }) },
      this.tables.known?.includes(spec.from) && { label: "Show this row in the table", run: () => this.tables.openRow(spec.from, s.row) },
    ].filter(Boolean), { x: e.clientX, y: e.clientY });
  }

  // ---- Keeping it ----

  async save(fresh = false) {
    const code = text(this.spec);
    try {
      if (this.note) {
        await putBack(this.note.rel, "chart", this.note.code, code);
        return;
      }
      if (this.name && !fresh) {
        await DB.saveChart(this.name, code);
        toast("Saved");
        return;
      }
      const { spec } = this;
      const value = spec.title || (spec.y?.length ? `${spec.y.join(", ")}${spec.x ? ` by ${spec.x}` : ""}` : `${TYPES[spec.type]} of ${spec.x ?? spec.from}`);
      const name = await nameIt("chart", value, code);
      if (name) {
        this.name = name;
        this.head();
        this.tables.list();
      }
    } catch (e) {
      fail(e);
    }
  }

  insert() {
    putInNote(block(this.spec), this.spec.title || this.name || "Chart", "It goes at the end, and always shows the table as it is at that moment.").catch(fail);
  }

  /** The chart as it goes into a file. */
  pictures() {
    return picture(this.spec, this.data);
  }

  menu(anchor) {
    const { spec, name } = this;
    menu(anchor, [
      ...(spec ? [
        { label: "Put in a note…", run: () => this.insert() },
        this.data && { label: "Save a picture…", run: () => savePicture(spec, this.data) },
        this.data && { label: "Copy the picture", run: () => savePicture(spec, this.data, true) },
        name && { label: "Save as another chart…", run: () => this.save(true) },
      ] : []),
      ...(name ? [null, { label: "Rename…", run: async () => {
        const to = await nameIt("chart", name, spec ? text(spec) : "", name);
        to && ((this.name = to), this.head());
      } }, { label: "Delete chart", danger: true, run: () => this.tables.dropChart(name) }] : []),
    ].filter(x => x !== false && x !== undefined), null);
  }
}

/** A first chart of a table, as text for a note. */
export async function fresh(table) {
  const v = Object.create(ChartView.prototype);
  v.spec = { type: "scatter", from: table };
  await v.look();
  v.guess([]);
  return block(v.spec);
}
