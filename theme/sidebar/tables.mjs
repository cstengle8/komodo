/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const { KomodoTables: DB, parseCSV, quote, toCSV } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
const { parseReminder } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoReminders.sys.mjs");
import { cell, lead } from "./live.mjs";
const { OURS } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoIndex.sys.mjs");
const { KomodoParts: Parts } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoParts.sys.mjs");
const { KomodoPapers: Papers } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoPapers.sys.mjs");
const { KomodoVault: Vault } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
import { PapersView } from "./papers.mjs";
import { PartsView } from "./parts.mjs";
import { ChartView, renamed } from "./chartview.mjs";
import { isPlot } from "./plot.mjs";
import { PlotView } from "./plotview.mjs";
import { isFormula, letters, perRow, series, shift, Typing, wrong } from "./formulas.mjs";
import { ask, button, debounce, fail, h, icon, menu, pickFile, plain, toast } from "./ui.mjs";

const PAGE = 200;
const TYPES = [["TEXT", "Text"], ["NUMBER", "Number"], ["DATE", "Date"], ["CHECKBOX", "Checkbox"]];
const isNumber = t => /INT|REAL|FLOA|DOUB|NUM|DEC/.test(t);
const isTick = t => t == "CHECKBOX" || t == "BOOLEAN";
const show = v => (v == null ? "" : typeof v == "object" ? "[data]" : typeof v == "number" && !Number.isInteger(v) ? String(Number(v.toPrecision(15))) : String(v));

export class TablesView {
  info = null;
  rows = [];
  sort = null;
  desc = false;
  sel = null; // {r, c, r2, c2}
  undo = [];
  busy = 0;
  saving = Promise.resolve();

  constructor() {
    this.items = h("div", { class: "items" });
    this.side = h("section", { class: "side" },
      h("div", { class: "tools" },
        h("h1", {}, "Tables"),
        button("sql", "SQL", () => this.openSQL()),
        button("plus", "New table", () => this.create()),
        button("more", "More", e => menu(e.currentTarget, [
          { label: "Import CSV…", run: () => this.importFile() },
          { label: "New table from clipboard", run: () => this.importClipboard() },
          null,
          { label: "Show the database file", run: async () => { await DB.conn(); (await IOUtils.getFile(DB.path)).reveal(); } },
        ]))),
      this.items);

    this.name = h("div", { class: "title" });
    this.filter = h("input", { type: "search", placeholder: "Filter", "aria-label": "Filter rows", spellcheck: false, oninput: debounce(() => this.load(), 180) });
    this.grid = h("table", { class: "grid", tabindex: "0", role: "grid" });
    this.wrap = h("div", { class: "wrap", onscroll: () => this.wrap.scrollTop + this.wrap.clientHeight > this.wrap.scrollHeight - 600 && this.more() }, this.grid);
    this.status = h("div", { class: "status" });
    this.main = h("section", { class: "main" },
      h("div", { class: "tools" },
        button("back", "Back to the list", () => this.close(), { class: "ib back" }),
        h("div", { class: "head" }, this.name),
        h("div", { class: "field small" }, icon("search"), this.filter),
        (this.summer = button("sum", "Add a total", e => this.sumMenu(e.currentTarget))),
        button("chart", "Chart", () => this.openChart({ table: this.info.name, picked: this.picked() })),
        button("more", "More", e => this.tableMenu(e.currentTarget))),
      this.wrap, this.status);
    this.wire();
    this.sqlView();
    this.chart = new ChartView(this);
    this.plot = new PlotView(this);
    this.papers = new PapersView(this);
    this.parts = new PartsView(this);
    this.empty = h("section", { class: "main blank" }, h("p", {}, "Pick a table, or make one."));
    this.el = h("div", { class: "split tables" }, this.side, this.empty);
    DB.listen(what => {
      if (this.busy || (what != "tables" && what != "all" && what != "queries")) {
        return;
      }
      this.list();
      if (this.info && !this.editor) {
        this.refresh();
      } else {
        this.stale = !!this.info;
      }
    });
    this.list().then(all => {
      const last = Services.prefs.getStringPref("komodo.tables.last", "");
      const t = all?.find(x => x.name == last);
      if (t && innerWidth > 760) {
        this.openAny(t.name);
      }
    });
  }

  shown() {
    this.parts.el.parentNode && this.parts.load();
    this.papers.el.parentNode && this.papers.load(); // what changed while another tab was in front
    Vault.scan().catch(() => {}).then(() => this.list());
  }

  go({ table, chart, note, papers, paper, parts, part, plot }) {
    table && this.openAny(table);
    parts && this.openParts(part);
    papers && this.openPapers(paper);
    plot !== undefined && this.openPlot({ code: plot });
    chart !== undefined && this.openChart({ code: chart, note });
  }

  /** The names of the columns that are selected, if it's more than one. */
  picked() {
    const b = this.box();
    return b && b.c2 > b.c1 ? this.info.cols.slice(b.c1, b.c2 + 1).map(c => c.name) : [];
  }

  /** what: {} for the plotter as it was, or a plot like for openChart. */
  openPlot(what = {}) {
    this.info = null;
    this.swap(this.plot.el);
    this.charted = what.name ?? null;
    this.mark();
    return this.plot.open(what);
  }

  openChart(what) {
    if (isPlot(what.code)) {
      return this.openPlot(what);
    }
    this.info = null;
    this.swap(this.chart.el);
    this.charted = what.name ?? null;
    this.mark();
    return this.chart.open(what);
  }

  /** Papers and parts have a look of their own. */
  openAny(name) {
    return Papers.isTable(name) ? this.openPapers() : Parts.isTable(name) ? this.openParts() : this.open(name);
  }

  openParts(id = null) {
    this.info = null;
    this.charted = null;
    this.swap(this.parts.el);
    Services.prefs.setStringPref("komodo.tables.last", Parts.table);
    this.mark();
    return this.parts.load(id);
  }

  openPapers(id = null) {
    this.info = null;
    this.charted = null;
    this.swap(this.papers.el);
    Services.prefs.setStringPref("komodo.tables.last", Papers.table);
    this.mark();
    return this.papers.load(id);
  }

  dropChart(name) {
    DB.charts().then(all => {
      const code = all.find(([n]) => n == name)?.[1];
      return DB.deleteChart(name).then(() => {
        this.charted == name && this.close();
        toast("Chart deleted", { label: "Undo", run: () => DB.saveChart(name, code).catch(fail) });
      });
    }).catch(fail);
  }

  /** Opens a table with the cursor on a certain row. */
  async openRow(name, id) {
    await this.open(name);
    for (let i = 0; i < 500; i++) {
      const r = this.rows.findIndex(q => q.id == id);
      if (r >= 0) {
        this.select(r, 0);
        this.select(r, this.info.cols.length - 1, true, true);
        return;
      }
      if (this.rows.length >= this.total) {
        toast("That row isn't in the table any more.");
        return;
      }
      await this.more();
    }
  }

  swap(to) {
    for (const x of [this.empty, this.main, this.sql, this.chart.el, this.papers.el, this.parts.el, this.plot.el]) {
      if (x.isConnected && x != to) {
        x.replaceWith(to);
      }
    }
    this.el.classList.toggle("has-note", to != this.empty);
  }

  // ---- The list ----

  async list() {
    let all;
    let queries = [];
    let charts = [];
    try {
      const there = await DB.exists();
      all = there ? await DB.list() : [];
      queries = there ? await DB.queries() : [];
      charts = await DB.charts();
      this.known = all.map(t => t.name);
    } catch (e) {
      this.items.replaceChildren(h("p", { class: "hint" }, `Couldn't open ${DB.path}. ${plain(e)}`));
      return [];
    }
    const papers = all.find(t => Papers.isTable(t.name));
    const parts = all.find(t => Parts.isTable(t.name));
    const out = all.filter(t => t != papers && t != parts).map(t => h("button", { type: "button", class: "item", data: { name: t.name }, onclick: () => this.open(t.name),
      oncontextmenu: e => { e.preventDefault(); this.tableMenu(null, t, { x: e.clientX, y: e.clientY }); } },
      icon("tables"), h("span", { class: "name" }, t.name), h("span", { class: "count" }, t.view ? "view" : t.count.toLocaleString())));
    out.unshift(h("button", { type: "button", class: "item", data: { papers: "" }, onclick: () => this.openPapers(),
      oncontextmenu: e => { e.preventDefault(); papers && this.tableMenu(null, papers, { x: e.clientX, y: e.clientY }); } },
      icon("papers"), h("span", { class: "name" }, "Papers"), h("span", { class: "count" }, papers ? papers.count.toLocaleString() : "Your library")),
      h("button", { type: "button", class: "item", data: { parts: "" }, onclick: () => this.openParts(),
        oncontextmenu: e => { e.preventDefault(); parts && this.tableMenu(null, parts, { x: e.clientX, y: e.clientY }); } },
        icon("parts"), h("span", { class: "name" }, "Parts"), h("span", { class: "count" }, parts ? parts.count.toLocaleString() : "What a build costs")),
      h("button", { type: "button", class: "item", data: { plotter: "" }, onclick: () => this.openPlot() }, icon("plotter"), h("span", { class: "name" }, "Plotter"), h("span", { class: "count" }, "Equations")));
    if (!all.length) {
      out.push(h("div", { class: "welcome" },
        h("p", {}, "Lists you can sort, filter and query. Paste straight from Excel, or import a CSV."),
        h("div", { class: "row" },
          h("button", { type: "button", class: "solid", onclick: () => this.create() }, "New table"),
          h("button", { type: "button", onclick: () => this.importFile() }, "Import CSV…")),
        h("p", { class: "hint" }, "Everything is in one SQLite file that other programs can open too.")));
    }
    if (charts.length) {
      out.push(h("div", { class: "group" }, charts.some(([, c]) => isPlot(c)) ? (charts.every(([, c]) => isPlot(c)) ? "Plots" : "Charts and plots") : "Charts"), ...charts.map(([name, code]) =>
        h("button", { type: "button", class: "item", data: { chart: name }, onclick: () => this.openChart({ name, code }),
          oncontextmenu: e => { e.preventDefault(); menu(null, [{ label: "Delete", danger: true, run: () => this.dropChart(name) }], { x: e.clientX, y: e.clientY }); } },
          icon(isPlot(code) ? "plotter" : "chart"), h("span", { class: "name" }, name))));
    }
    if (queries.length) {
      out.push(h("div", { class: "group" }, "Saved queries"), ...queries.map(([name, sql]) =>
        h("button", { type: "button", class: "item", onclick: () => { this.openSQL(sql); this.run(); },
          oncontextmenu: e => { e.preventDefault(); menu(null, [{ label: "Delete", danger: true, run: () => DB.deleteQuery(name).then(() => toast("Query deleted", { label: "Undo", run: () => DB.saveQuery(name, sql).catch(fail) })).catch(fail) }], { x: e.clientX, y: e.clientY }); } },
          icon("sql"), h("span", { class: "name" }, name))));
    }
    if (Vault.notes().length) {
      const taken = new Set(all.map(t => t.name.toLowerCase()));
      const help = { todo: "Open tasks and reminders", notes: "Every note", note_tags: "Tags", note_links: "Links between notes", note_tasks: "Checkboxes", note_props: "Properties at the top of notes", pages: "Websites and PDFs you've marked", page_marks: "What you marked on them", projects: "Projects", project_tasks: "Tasks in projects" };
      out.push(h("div", { class: "group" }, "From your notes"), ...["todo", ...OURS.filter(n => n != "todo")].filter(n => !taken.has(n)).map(n =>
        h("button", { type: "button", class: "item", title: help[n], onclick: () => { this.openSQL(`SELECT * FROM ${n}${n == "todo" ? "\nORDER BY due IS NULL, due" : ""}`); this.run(); } },
          icon("notes"), h("span", { class: "name" }, n), h("span", { class: "count" }, help[n]))));
    }
    this.items.replaceChildren(...out);
    this.mark();
    return all;
  }

  mark() {
    for (const b of this.items.querySelectorAll("[data-name]")) {
      b.classList.toggle("on", b.dataset.name == this.info?.name);
    }
    this.items.querySelector("[data-papers]")?.classList.toggle("on", this.papers.el.isConnected || (!!this.info && Papers.isTable(this.info.name)));
    this.items.querySelector("[data-parts]")?.classList.toggle("on", this.parts.el.isConnected || (!!this.info && Parts.isTable(this.info.name)));
    this.items.querySelector("[data-plotter]")?.classList.toggle("on", this.plot.el.isConnected && !this.charted);
    for (const b of this.items.querySelectorAll("[data-chart]")) {
      b.classList.toggle("on", !this.info && b.dataset.chart == this.charted);
    }
  }

  // ---- Opening one ----

  async open(name) {
    try {
      this.info = await DB.describe(name);
      this.book = await DB.book(name);
      this.summer.hidden = !this.info.editable;
      this.charted = null;
      this.sort = null;
      this.undo = [];
      this.filter.value = "";
      this.name.textContent = name;
      Services.prefs.setStringPref("komodo.tables.last", name);
      this.swap(this.main);
      this.mark();
      await this.load();
      this.select(0, 0);
      this.grid.focus();
    } catch (e) {
      fail(e);
    }
  }

  close() {
    this.info = null;
    this.charted = null;
    this.swap(this.empty);
    this.mark();
  }

  async refresh() {
    try {
      const next = await DB.describe(this.info.name);
      if (!next.cols.length) {
        this.close();
        return;
      }
      this.info = next;
      this.book = await DB.book(next.name);
      await this.load(true);
    } catch (e) {
      fail(e);
    }
  }

  /** Reads the rows again. keep: stay where the person was scrolled to. */
  async load(keep = false) {
    const info = this.info;
    if (!info) {
      return;
    }
    const top = keep ? this.wrap.scrollTop : 0;
    const limit = keep ? Math.max(PAGE, this.rows.length) : PAGE;
    try {
      const { rows, total, columns, any } = await DB.page(info, { limit, sort: this.sort, desc: this.desc, filter: this.filter.value });
      if (info != this.info) {
        return;
      }
      this.whole = columns;
      this.formulas = any;
      this.rows = rows;
      this.total = total;
      this.build();
      this.wrap.scrollTop = top;
      if (this.sel) {
        this.select(Math.min(this.sel.r, this.last), Math.min(this.sel.c, info.cols.length - 1), false, keep);
      }
    } catch (e) {
      fail(e);
    }
  }

  async more() {
    if (this.loading || !this.info || this.rows.length >= this.total) {
      return;
    }
    this.loading = true;
    try {
      const info = this.info;
      const { rows } = await DB.page(info, { offset: this.rows.length, limit: PAGE, sort: this.sort, desc: this.desc, filter: this.filter.value });
      if (info == this.info) {
        const from = this.rows.length;
        this.rows.push(...rows);
        this.ghost?.before(...rows.map((r, i) => this.tr(r, from + i)));
        this.ghost || this.body.append(...rows.map((r, i) => this.tr(r, from + i)));
        this.paint();
      }
    } catch (e) {
      fail(e);
    } finally {
      this.loading = false;
    }
  }

  /** Letters above the columns, while a formula is typed or if there are any. */
  letter(on = this.formulas || !!this.fx?.on) {
    this.grid.classList.toggle("lettered", !!on);
  }

  /** Formulas gave other answers: only what's different is drawn again. */
  async resync() {
    const { info } = this;
    if (!info) {
      return;
    }
    const { rows, total, columns, any } = await DB.page(info, { limit: Math.max(PAGE, this.rows.length), sort: this.sort, desc: this.desc, filter: this.filter.value });
    if (info != this.info || this.busy > 1) {
      return; // something newer is on its way
    }
    if (rows.length != this.rows.length || rows.some((r, i) => r.id != this.rows[i].id)) {
      if (this.editor) {
        this.stale = true;
      } else {
        await this.load(true);
      }
      return;
    }
    [this.total, this.whole, this.formulas] = [total, columns, any];
    rows.forEach((next, r) => {
      const row = this.rows[r];
      row.n = next.n;
      const old = row.f;
      row.f = next.f;
      info.cols.forEach((c, i) => {
        const [a, b] = [old?.[c.name], next.f?.[c.name]];
        if (row.cells[i] !== next.cells[i] || !a != !b || a?.error != b?.error || a?.text != b?.text || a?.wait) {
          row.cells[i] = next.cells[i];
          const td = this.cell(r, i);
          td && !td.classList.contains("editing") && td.replaceWith(this.td(row.cells[i], c, i, b));
        }
      });
    });
    this.letter();
    this.paint();
    this.fx?.look();
  }

  /** Index of the last row you can stand on; the blank one at the end counts. */
  get last() {
    return this.rows.length - (this.info.editable && !this.filter.value ? 0 : 1);
  }

  build() {
    const { cols, editable } = this.info;
    const head = h("tr", {}, h("th", { class: "num" }),
      cols.map((c, i) => h("th", { scope: "col", class: isNumber(c.type) ? "n" : null, data: { letter: letters(i) }, "aria-sort": this.sort == c.name ? (this.desc ? "descending" : "ascending") : null },
        h("button", { type: "button", title: `${c.name}${c.type ? ` (${c.type.toLowerCase()})` : ""}`,
          onpointerdown: e => { if (this.fx?.column(i)) { this.pointing = true; e.preventDefault(); } },
          onclick: () => this.fx?.on || this.sortBy(c.name),
          oncontextmenu: e => { e.preventDefault(); this.columnMenu(null, c, { x: e.clientX, y: e.clientY }); } },
          this.whole?.has(c.name) && h("i", { class: "whole", title: `=${this.whole.get(c.name).slice(1)}, for the whole column` }, "ƒ"), h("span", {}, c.name), this.sort == c.name && h("i", {}, this.desc ? "↓" : "↑")),
        h("button", { type: "button", class: "drop", "aria-label": `${c.name} options`, onclick: e => this.columnMenu(e.currentTarget, c) }, icon("chevron")))),
      editable && h("th", { class: "add" }, button("plus", "Add a column", () => this.addColumn())));
    this.body = h("tbody", {}, this.rows.map((r, i) => this.tr(r, i)));
    this.ghost = null;
    if (editable && !this.filter.value) {
      this.ghost = this.tr(null, this.rows.length);
      this.body.append(this.ghost);
    }
    this.grid.replaceChildren(h("thead", {}, head), this.body);
    this.letter();
    this.tell();
  }

  tr(row, r) {
    return h("tr", { class: row ? null : "ghost", data: { r } },
      h("td", { class: "num" }, row ? String(row.n ?? r + 1) : "+"),
      this.info.cols.map((c, i) => this.td(row?.cells[i], c, i, row?.f?.[c.name])));
  }

  /** f: its formula, if it has one. */
  td(value, c, i, f = null) {
    const t = h("td", { data: { c: i }, class: isNumber(c.type) || (typeof value == "number" && !isTick(c.type)) || f?.kind == "number" ? "n" : null });
    if (f) {
      t.classList.add("fx");
      f.whole && t.classList.add("whole");
    }
    if (f?.error || f?.wait) {
      t.classList.add(f.error ? "wrong" : "empty");
      t.textContent = f.error ?? "…";
      t.title = f.why ?? "";
    } else if (isTick(c.type) && value !== undefined) {
      f || (t.className = "");
      t.append(h("input", { type: "checkbox", checked: !!value, tabindex: "-1", disabled: !this.info.editable || !!f }));
      t.classList.add("tickbox");
    } else {
      const s = show(value);
      t.textContent = s.length > 300 ? `${s.slice(0, 300)}…` : s;
      if (value === null) {
        t.classList.add("empty");
      }
    }
    return t;
  }

  cell(r, c) {
    return this.body.children[r]?.children[c + 1];
  }

  tell() {
    const n = this.total?.toLocaleString() ?? "";
    const parts = [this.filter.value ? `${n} matching` : `${n} ${this.total == 1 ? "row" : "rows"}`];
    if (!this.info.editable) {
      parts.push("Read-only");
    }
    const box = this.box();
    const at = box && box.r1 == box.r2 && box.c1 == box.c2 ? this.rows[box.r1] : null;
    const f = at?.f?.[this.info.cols[box?.c1]?.name];
    if (at && this.formulas) {
      parts.length = 0;
      parts.push(`${letters(box.c1)}${at.n}`);
      f && parts.push(f.text + (f.whole ? "  (whole column)" : ""));
      f?.why && parts.push(f.why);
    }
    if (box && (box.r1 != box.r2 || box.c1 != box.c2)) {
      const nums = [];
      let filled = 0;
      for (const row of this.rows.slice(box.r1, box.r2 + 1)) {
        for (let c = box.c1; c <= box.c2; c++) {
          const v = row.cells[c];
          filled += v != null;
          if (typeof v == "number" && !isTick(this.info.cols[c].type)) {
            nums.push(v);
          }
        }
      }
      parts.length = 0;
      parts.push(`Count ${filled.toLocaleString()}`);
      if (nums.length) {
        const f = v => Number(v.toPrecision(10)).toLocaleString(undefined, { maximumFractionDigits: 6 });
        const sum = nums.reduce((a, b) => a + b, 0);
        parts.push(`Sum ${f(sum)}`, `Average ${f(sum / nums.length)}`);
      }
    }
    this.status.textContent = parts.join("   ·   ");
  }

  // ---- Selecting ----

  box() {
    const s = this.sel;
    return s && { r1: Math.min(s.r, s.r2), r2: Math.max(s.r, s.r2), c1: Math.min(s.c, s.c2), c2: Math.max(s.c, s.c2) };
  }

  select(r, c, extend = false, quiet = false) {
    const max = this.last;
    const width = this.info.cols.length - 1;
    if (max < 0) {
      this.sel = null;
      return;
    }
    r = Math.max(0, Math.min(r, max));
    c = Math.max(0, Math.min(c, width));
    this.sel = extend && this.sel ? { ...this.sel, r2: r, c2: c } : { r, c, r2: r, c2: c };
    this.paint();
    if (!quiet) {
      this.cell(r, c)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  paint() {
    for (const t of this.painted ?? []) {
      t.classList.remove("sel", "cur", "corner");
    }
    this.painted = [];
    const b = this.box();
    if (!b) {
      return;
    }
    for (let r = b.r1; r <= b.r2; r++) {
      for (let c = b.c1; c <= b.c2; c++) {
        const t = this.cell(r, c);
        if (t) {
          t.classList.add("sel");
          this.painted.push(t);
        }
      }
    }
    this.cell(this.sel.r, this.sel.c)?.classList.add("cur");
    this.handle ??= h("div", { class: "fill", title: "Drag to fill" });
    const corner = this.info.editable && b.r2 < this.rows.length ? this.cell(b.r2, b.c2) : null;
    corner && !this.editor ? corner.append(this.handle) : this.handle.remove();
    corner?.classList.add("corner");
    corner && this.painted.push(corner);
    this.tell();
  }

  wire() {
    const spot = e => {
      const td = e.target.closest?.("td[data-c]");
      return td && [Number(td.parentNode.dataset.r), Number(td.dataset.c)];
    };
    let dragging = false;
    this.grid.addEventListener("pointerdown", e => {
      if (e.target.closest(".editor")) {
        return;
      }
      const at = spot(e);
      if (this.fx && at && e.button == 0 && this.fx.point(...at, e.shiftKey)) {
        dragging = "formula";
        this.pointing = true; // the formula keeps the keyboard
        e.preventDefault();
        return;
      }
      if (e.target == this.handle && e.button == 0) {
        dragging = "fill";
        this.reach = null;
        e.preventDefault();
        return;
      }
      const row = e.target.closest("tbody td.num");
      if (e.button == 2) {
        return;
      }
      if (row) {
        const r = Number(row.parentNode.dataset.r);
        this.select(e.shiftKey && this.sel ? this.sel.r : r, 0);
        this.select(r, this.info.cols.length - 1, true, true);
        this.grid.focus();
        e.preventDefault();
      } else if (at) {
        const box = e.target.closest("input[type=checkbox]");
        this.select(...at, e.shiftKey);
        this.grid.focus({ preventScroll: true });
        dragging = !box;
        if (!box) {
          e.preventDefault();
        }
      }
    });
    this.grid.addEventListener("mousedown", e => this.pointing && e.preventDefault());
    this.grid.addEventListener("pointermove", e => {
      const at = dragging && e.buttons == 1 && spot(e);
      if (at && dragging == "formula") {
        this.fx?.point(...at, true);
      } else if (at && dragging == "fill") {
        this.stretch(...at);
      } else if (at && (at[0] != this.sel.r2 || at[1] != this.sel.c2)) {
        this.select(...at, true);
      }
    });
    addEventListener("pointerup", () => {
      const fill = dragging == "fill";
      dragging = false;
      if (this.pointing) {
        this.pointing = false;
        this.editor?.focus();
      }
      if (fill) {
        const to = this.reach;
        this.stretch(null);
        to && this.fill(to);
      }
    });
    this.grid.addEventListener("change", e => {
      const at = e.target.type == "checkbox" && spot(e);
      if (at) {
        this.write([[...at, e.target.checked ? 1 : 0]]);
      }
    });
    this.grid.addEventListener("dblclick", e => {
      if (e.target == this.handle) {
        const b = this.box();
        this.fill({ ...b, r2: this.rows.length - 1 });
        e.stopImmediatePropagation();
      }
    });
    this.grid.addEventListener("dblclick", e => spot(e) && !e.target.closest(".editor, input") && this.edit());
    this.grid.addEventListener("contextmenu", e => {
      const row = e.target.closest("tbody tr");
      if (!row) {
        return;
      }
      e.preventDefault();
      const r = Number(row.dataset.r);
      const b = this.box();
      if (!b || r < b.r1 || r > b.r2) {
        this.select(r, spot(e)?.[1] ?? 0);
      }
      const n = this.box().r2 - this.box().r1 + 1;
      menu(null, [
        { label: "Copy", run: () => this.copy() },
        ...(this.info.editable ? [
          { label: "Paste", run: async () => this.paste(await navigator.clipboard.readText()) },
          { label: "Clear", run: () => this.clear() },
          this.box().r2 > this.box().r1 && { label: "Fill down  (Ctrl+D)", run: () => this.fillIn(1, 0) },
          this.whole?.has(this.info.cols[this.sel.c].name) || !this.rows[this.sel.r]?.f?.[this.info.cols[this.sel.c].name] ? false : { label: "Use this formula in the whole column", run: () => this.spread(this.sel.r, this.sel.c) },
          null,
          { label: n > 1 ? `Delete ${n} rows` : "Delete row", danger: true, run: () => this.deleteRows() }] : []),
      ].filter(x => x !== false), { x: e.clientX, y: e.clientY });
    });
    this.grid.addEventListener("copy", e => { if (!this.editor) { e.preventDefault(); e.clipboardData.setData("text/plain", this.text()); this.remember(); } });
    this.grid.addEventListener("cut", e => { if (!this.editor) { e.preventDefault(); e.clipboardData.setData("text/plain", this.text()); this.remember(true); this.clear(); } });
    this.grid.addEventListener("paste", e => { if (!this.editor) { e.preventDefault(); this.paste(e.clipboardData.getData("text/plain")); } });
    this.grid.addEventListener("keydown", e => this.key(e));
  }

  key(e) {
    if (this.editor || !this.sel || e.target != this.grid) {
      return;
    }
    const { r2: r, c2: c } = this.sel;
    const far = e.ctrlKey;
    const width = this.info.cols.length;
    const go = (dr, dc) => this.select(r + dr, c + dc, e.shiftKey);
    const keys = {
      ArrowDown: () => go(far ? this.last : 1, 0),
      ArrowUp: () => go(far ? -r : -1, 0),
      ArrowRight: () => go(0, far ? width : 1),
      ArrowLeft: () => go(0, far ? -c : -1),
      PageDown: () => go(20, 0),
      PageUp: () => go(-20, 0),
      Home: () => go(far ? -r : 0, -c),
      End: () => go(far ? this.last : 0, width),
      Enter: () => this.edit(),
      F2: () => this.edit(),
      Delete: () => this.clear(),
      Backspace: () => this.clear(),
      Tab: () => {
        const n = r * width + c + (e.shiftKey ? -1 : 1);
        this.select(Math.floor(n / width), ((n % width) + width) % width);
      },
      Escape: () => this.select(this.sel.r, this.sel.c),
    };
    if (e.key == " " && isTick(this.info.cols[c].type) && this.info.editable) {
      this.write([[r, c, this.rows[r]?.cells[c] ? 0 : 1]]);
    } else if (e.ctrlKey && e.key == "z") {
      this.unwrite();
    } else if (e.ctrlKey && (e.key == "d" || e.key == "r")) {
      e.key == "d" ? this.fillIn(1, 0) : this.fillIn(0, 1);
    } else if (e.ctrlKey && e.key == "a") {
      this.sel = { r: 0, c: 0, r2: Math.max(0, this.rows.length - 1), c2: width - 1 };
      this.paint();
    } else if (keys[e.key]) {
      keys[e.key]();
    } else if (e.key.length == 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
      this.edit(e.key);
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  // ---- Editing ----

  edit(start = null) {
    if (!this.info.editable || !this.sel) {
      return;
    }
    const { r, c } = this.sel;
    const col = this.info.cols[c];
    const value = this.rows[r]?.cells[c];
    const f = this.rows[r]?.f?.[col.name];
    if (col.computed || typeof value == "object" && value !== null) {
      toast("This cell can't be edited here.");
      return;
    }
    if (isTick(col.type) && start != "=" && !f) {
      if (start == null) {
        this.write([[r, c, value ? 0 : 1]]);
      }
      return;
    }
    const td = this.cell(r, c);
    // Text that only looks like a formula keeps the ' that makes it text.
    const old = f?.text ?? (isFormula(value) ? `'${value}` : show(value));
    const long = old.includes("\n") || old.length > 60;
    const box = h(long ? "textarea" : "input", { class: "editor", "aria-label": col.name, value: start ?? old, spellcheck: false });
    td.classList.add("editing");
    td.append(box);
    this.editor = box;
    this.handle?.remove();
    box.focus();
    start == null ? box.select() : box.setSelectionRange(box.value.length, box.value.length);
    const fx = (this.fx = new Typing(this, box, start != null));
    let over = false;
    const end = (save, dr = 0, dc = 0) => {
      if (over) {
        return;
      }
      const v = isFormula(box.value) ? this.closed(box.value) : box.value;
      if (save && v != old && isFormula(v)) {
        const e = wrong(v, this.book);
        if (e) {
          fx.complain(e); // it stays open until it's right, or Esc
          return;
        }
      }
      over = true;
      this.editor = this.fx = null;
      fx.stop();
      box.remove();
      td.classList.remove("editing");
      if (save && v != old) {
        this.write([[r, c, isFormula(v) ? v : this.date(v, col)]]);
        isFormula(v) && this.offer(r, c, v);
      }
      if (dr || dc) {
        this.select(r + dr, c + dc);
      }
      this.grid.focus({ preventScroll: true });
      if (this.stale && !this.editor) {
        this.stale = false;
        this.saving.then(() => this.refresh());
      }
    };
    box.addEventListener("blur", () => this.pointing || end(true));
    box.addEventListener("keydown", e => {
      e.stopPropagation();
      if (!e.isComposing && fx.key(e)) {
        e.preventDefault();
        return;
      }
      if (e.key == "Enter" && !(long && e.shiftKey) && !e.isComposing) {
        end(true, e.shiftKey ? -1 : 1);
      } else if (e.key == "Tab") {
        end(true, 0, e.shiftKey ? -1 : 1);
      } else if (e.key == "Escape") {
        end(false);
      } else if (start != null && (e.key == "ArrowDown" || e.key == "ArrowUp") && !long) {
        end(true, e.key == "ArrowDown" ? 1 : -1);
      } else {
        return;
      }
      e.preventDefault();
    });
  }

  /** Brackets left open at the end are closed, like everywhere else. */
  closed(v) {
    const bare = v.replace(/"[^"]*"/g, "");
    const open = bare.split("(").length - bare.split(")").length;
    return open > 0 && !/["]/.test(bare) ? v.trimEnd() + ")".repeat(open) : v;
  }

  /** After a formula for one row: do the others want it as well? */
  offer(r, c, text) {
    const col = this.info.cols[c];
    const row = this.rows[r];
    if (this.rows.length > 1 && !this.whole?.has(col.name) && this.rows.every((x, i) => i == r || x.cells[c] == null) && perRow(text, row.n ?? r + 1, this.book)) {
      toast("Only this row has the formula", { label: "Use it for the whole column", run: () => this.spread(r, c) });
    }
  }

  /** The formula of one cell, for every row there is and will be. */
  async spread(r, c) {
    await this.saving;
    const row = this.rows[r];
    const col = this.info.cols[c].name;
    row?.f?.[col] && (await this.big(() => DB.setColumn(this.info, col, row.f[col].text, row.n), `“${col}” has one formula now, new rows included`));
  }

  /** What's in a cell, for undo and copying. */
  #held(row, c) {
    const f = row.f?.[this.info.cols[c].name];
    return { value: row.cells[c], f: f && !f.whole ? f.text : null, whole: !!f?.whole };
  }

  /** "tomorrow" or "jan 5" in a date column becomes a real date. */
  date(v, col) {
    if (col.type != "DATE" || !v.trim() || /^\d{4}-\d\d-\d\d/.test(v.trim())) {
      return v;
    }
    const p = parseReminder(`x ${v}`);
    return p.due && p.title == "x" ? p.due.slice(0, 10) : v;
  }

  /**
   * cells: [[row, column, value]]. Everything typed, pasted or cleared ends up
   * here. It shows at once; the file follows in order, so fast typing across a
   * brand new row never gets ahead of the row being made.
   */
  write(cells) {
    const info = this.info;
    const cols = info.cols;
    cells = cells.filter(([, c]) => cols[c] && !cols[c].computed);
    if (!cells.length) {
      return this.saving;
    }
    const undo = { old: [], added: [] };
    const jobs = [];
    for (let [r, c, value] of cells) {
      while (r >= this.rows.length) {
        const row = { id: null, n: (this.filter.value ? 0 : this.total) + 1, f: null, cells: cols.map(() => null) };
        undo.added.push(row);
        this.ghost.before(this.tr(row, this.rows.length));
        this.rows.push(row);
        this.total++;
        this.ghost.dataset.r = this.rows.length;
      }
      const row = this.rows[r];
      undo.old.push({ row, c, ...this.#held(row, c) });
      const name = cols[c].name;
      if (isFormula(value) && wrong(value, this.book)) {
        value = `'${value}`; // pasted, and it isn't one after all
      }
      const formula = isFormula(value);
      formula || (row.cells[c] = DB.coerce(value?.startsWith?.("'=") ? value.slice(1) : value, cols[c].type));
      if (formula || row.f?.[name]) {
        row.f = { ...row.f };
        formula ? (row.f[name] = { text: value, wait: true }) : delete row.f[name];
      }
      this.formulas ||= formula;
      this.cell(r, c)?.replaceWith(this.td(row.cells[c], cols[c], c, row.f?.[name]));
      jobs.push({ row, col: cols[c].name, value });
    }
    this.undo.push(undo);
    this.undo.splice(0, this.undo.length - 100);
    this.paint();
    return this.queue(async () => {
      const ids = await DB.setCells(info, jobs.map(j => ({ ...j, id: j.row.id })));
      for (const [row, id] of ids) {
        row.id = id;
      }
      this.formulas && info == this.info && (await this.resync());
    }, undo.added.length > 0);
  }

  queue(job, relist = false) {
    this.busy++;
    this.saving = this.saving.then(job).then(
      () => { this.busy--; relist && this.list(); },
      e => { this.busy--; fail(e); return this.load(true); }
    );
    return this.saving;
  }

  unwrite() {
    const u = this.undo.pop();
    if (!u) {
      toast("Nothing left to undo here.");
      return this.saving;
    }
    const info = this.info;
    return this.queue(async () => {
      const back = u.old.filter(o => !u.added.includes(o.row));
      if (back.length) {
        // Newest first, in case one cell was written twice. No guessing at types.
        await DB.setCells(info, back.reverse().map(({ row, c, value, f, whole }) => ({ id: row.id, col: info.cols[c].name, value: f ?? (whole ? null : value), exact: !f && !whole })));
      }
      if (u.added.length) {
        await DB.deleteRows(info, u.added.map(r => r.id));
      }
      if (info == this.info) {
        await this.load(true);
      }
    }, u.added.length > 0);
  }

  text() {
    const b = this.box();
    if (!b) {
      return "";
    }
    const cell = v => (/[\t\n"]/.test(show(v)) ? `"${show(v).replaceAll('"', '""')}"` : show(v));
    return this.rows.slice(b.r1, b.r2 + 1).map(r => r.cells.slice(b.c1, b.c2 + 1).map(cell).join("\t")).join("\n");
  }

  copy() {
    navigator.clipboard.writeText(this.text());
    this.remember();
  }

  /** The clipboard has values, for other programs. Pasted here, formulas come along. */
  remember(cut = false) {
    const b = this.box();
    this.held = b && { text: this.text(), cut, table: this.info.name, cells: this.rows.slice(b.r1, b.r2 + 1).map(row => this.info.cols.slice(b.c1, b.c2 + 1).map((_, i) => ({ n: row.n, c: b.c1 + i, text: row.f?.[this.info.cols[b.c1 + i].name]?.text ?? null, value: row.cells[b.c1 + i] }))) };
  }

  /** Copies the first row down (or column right) through the selection, or from above it. */
  fillIn(dr, dc) {
    const b = this.box();
    if (!b || !this.info.editable) {
      return;
    }
    let from = dr ? { ...b, r2: b.r1 } : { ...b, c2: b.c1 };
    if (dr ? b.r1 == b.r2 : b.c1 == b.c2) {
      from = dr ? { ...b, r1: b.r1 - 1, r2: b.r1 - 1 } : { ...b, c1: b.c1 - 1, c2: b.c1 - 1 };
    }
    from.r1 >= 0 && from.c1 >= 0 && this.fill({ ...b, r2: Math.min(b.r2, this.rows.length - 1) }, from, true);
  }

  /** Shows how far a fill will go. One way at a time. */
  stretch(r = null, c = 0) {
    this.reached?.forEach(t => t.classList.remove("reach"));
    this.reached = [];
    if (r === null) {
      this.reach = null;
      return;
    }
    const b = this.box();
    r = Math.min(r, this.rows.length - 1);
    const [down, right] = [Math.max(r - b.r2, b.r1 - r, 0), Math.max(c - b.c2, b.c1 - c, 0)];
    this.reach = !down && !right ? null : down >= right ? { ...b, r1: Math.min(b.r1, r), r2: Math.max(b.r2, r) } : { ...b, c1: Math.min(b.c1, c), c2: Math.max(b.c2, c) };
    for (let i = this.reach?.r1; i <= this.reach?.r2; i++) {
      for (let j = this.reach.c1; j <= this.reach.c2; j++) {
        const t = this.cell(i, j);
        t && (t.classList.add("reach"), this.reached.push(t));
      }
    }
  }

  /** Fills a bigger box from the selection. same: only repeats, without counting on. */
  fill(to, b = this.box(), same = false) {
    const { cols } = this.info;
    const cells = [];
    const put = (src, k, r, c, r0, c0) => {
      // A column with one formula fills itself.
      if (src.f != null && !(src.whole && c == c0)) {
        cells.push([r, c, shift(src.f, this.rows[r].n - this.rows[r0].n, c - c0, this.book)]);
      } else if (src.f == null) {
        cells.push([r, c, src.v]);
      }
    };
    const src = (r, c) => {
      const f = this.rows[r].f?.[cols[c].name];
      return { v: this.rows[r].cells[c], f: f?.text ?? null, whole: f?.whole, r, c };
    };
    const lines = to.c1 == b.c1 && to.c2 == b.c2
      ? Array.from({ length: b.c2 - b.c1 + 1 }, (_, i) => Array.from({ length: b.r2 - b.r1 + 1 }, (_x, j) => src(b.r1 + j, b.c1 + i)))
      : Array.from({ length: b.r2 - b.r1 + 1 }, (_, j) => Array.from({ length: b.c2 - b.c1 + 1 }, (_x, i) => src(b.r1 + j, b.c1 + i)));
    const down = to.c1 == b.c1 && to.c2 == b.c2;
    for (const line of lines) {
      const [before, after] = down ? [b.r1 - to.r1, to.r2 - b.r2] : [b.c1 - to.c1, to.c2 - b.c2];
      for (const [count, back] of [[Math.max(0, after), false], [Math.max(0, before), true]]) {
        const next = same ? Array.from({ length: count }, (_, k) => ({ ...line[k % line.length], k })) : series(line, count, back);
        for (const s of next) {
          const o = s.r === undefined ? line[0] : s;
          const [r, c] = down ? [back ? b.r1 - 1 - s.k : b.r2 + 1 + s.k, line[0].c] : [line[0].r, back ? b.c1 - 1 - s.k : b.c2 + 1 + s.k];
          put(s, s.k, r, c, o.r, o.c);
        }
      }
    }
    if (cells.length) {
      this.write(cells);
      this.sel = { r: to.r1, c: to.c1, r2: to.r2, c2: to.c2 };
      this.paint();
    }
  }

  // ---- Totals ----

  sumMenu(anchor) {
    menu(anchor, [["Sum", "SUM"], ["Average", "AVERAGE"], ["Count", "COUNT"], ["Smallest", "MIN"], ["Largest", "MAX"]].map(([label, fn]) => ({ label, run: () => this.total_(fn) })));
  }

  /** A formula under the numbers of the selected columns. */
  async total_(fn) {
    if (this.sort || this.filter.value) {
      toast("Turn off sorting and filtering first, so it's clear which rows are above it.");
      return;
    }
    while (this.rows.length < this.total) {
      const n = this.rows.length;
      await this.more();
      if (this.rows.length == n) {
        break;
      }
    }
    const b = this.box();
    const cols = this.info.cols;
    const last = c => this.rows.findLastIndex(row => row.cells[c] != null || row.f?.[cols[c].name]);
    const list = [];
    for (let c = b.c1; c <= b.c2; c++) {
      last(c) >= 0 && !cols[c].computed && !this.whole?.has(cols[c].name) && !isTick(cols[c].type) && list.push(c);
    }
    if (!list.length) {
      toast("Pick a column with numbers first.");
      return;
    }
    const below = Math.max(...list.map(last)) + 1;
    this.write(list.map(c => [below, c, `=${fn}(${letters(c)}${this.rows[0].n}:${letters(c)}${this.rows[below - 1].n})`]));
    this.select(below, list[0]);
  }

  paste(text) {
    const b = this.box();
    if (!b || !text || !this.info.editable) {
      return;
    }
    const mine = this.held && this.held.table == this.info.name && this.held.text.replace(/\r/g, "") == text.replace(/\r/g, "") ? this.held : null;
    if (mine?.cells.some(row => row.some(x => x.text))) {
      const [h1, w1] = [mine.cells.length, mine.cells[0].length];
      const one = h1 == 1 && w1 == 1;
      const [high, wide] = one ? [b.r2 - b.r1 + 1, b.c2 - b.c1 + 1] : [h1, w1];
      const first = i => this.rows[b.r1 + i]?.n ?? this.total + 1 + (b.r1 + i - this.rows.length);
      const put = [];
      for (let i = 0; i < high; i++) {
        for (let j = 0; j < wide && b.c1 + j < this.info.cols.length; j++) {
          const x = mine.cells[one ? 0 : i][one ? 0 : j];
          if (b.r1 + i < this.rows.length || this.last >= this.rows.length) {
            put.push([b.r1 + i, b.c1 + j, x.text ? (mine.cut ? x.text : shift(x.text, first(i) - x.n, b.c1 + j - x.c, this.book)) : x.value]);
          }
        }
      }
      this.write(put);
      this.sel = { r: b.r1, c: b.c1, r2: Math.min(b.r1 + high - 1, this.last), c2: Math.min(b.c1 + wide, this.info.cols.length) - 1 };
      this.paint();
      return;
    }
    let data = text.includes("\t") || /^"[\s\S]*"\s*$/.test(text) ? parseCSV(text) : text.replace(/\r?\n$/, "").split(/\r?\n/).map(l => [l]);
    if (data.length == 1 && data[0].length == 1) {
      // One value fills the whole selection
      data = Array.from({ length: b.r2 - b.r1 + 1 }, () => Array(b.c2 - b.c1 + 1).fill(data[0][0]));
    }
    const room = this.info.cols.length - b.c1;
    const max = this.last;
    const cells = [];
    data.forEach((row, i) => row.slice(0, room).forEach((v, j) => {
      if (b.r1 + i < this.rows.length || max >= this.rows.length) {
        cells.push([b.r1 + i, b.c1 + j, isFormula(v) ? v : this.date(v, this.info.cols[b.c1 + j])]);
      }
    }));
    this.write(cells);
    if (cells.length) {
      this.sel = { r: b.r1, c: b.c1, r2: Math.min(b.r1 + data.length - 1, this.last), c2: Math.min(b.c1 + Math.max(...data.map(r => r.length)), this.info.cols.length) - 1 };
      this.sel.c2 = Math.max(this.sel.c2, b.c1);
      this.paint();
    }
    if (data.some(r => r.length > room)) {
      toast("Some columns didn't fit and were left out.");
    }
  }

  clear() {
    const b = this.box();
    if (!b || !this.info.editable) {
      return;
    }
    const cells = [];
    let whole = null;
    for (let r = b.r1; r <= Math.min(b.r2, this.rows.length - 1); r++) {
      for (let c = b.c1; c <= b.c2; c++) {
        const name = this.info.cols[c].name;
        if (this.rows[r].f?.[name]?.whole) {
          whole = name;
        } else if (this.rows[r].cells[c] != null || this.rows[r].f?.[name]) {
          cells.push([r, c, null]);
        }
      }
    }
    whole && !cells.length && toast(`“${whole}” has a formula for the whole column. Change it in the column's menu.`);
    this.write(cells);
  }

  async deleteRows() {
    const b = this.box();
    await this.saving;
    const ids = this.rows.slice(b.r1, b.r2 + 1).map(r => r.id);
    if (!ids.length) {
      return;
    }
    await this.big(() => DB.deleteRows(this.info, ids), ids.length == 1 ? "Row deleted" : `${ids.length} rows deleted`);
  }

  /** For changes that can be taken back as a whole. */
  async big(fn, message) {
    try {
      const result = await fn();
      this.undo = [];
      message && toast(message, { label: "Undo", run: () => DB.undo().then(ok => ok || toast("Something else changed since, so that can't be undone now.")).catch(fail) });
      return result;
    } catch (e) {
      fail(e);
      return null;
    }
  }

  sortBy(name, desc = null) {
    if (desc != null) {
      this.sort = name;
      this.desc = desc;
    } else if (this.sort != name) {
      this.sort = name;
      this.desc = false;
    } else if (!this.desc) {
      this.desc = true;
    } else {
      this.sort = null;
    }
    this.load();
  }

  // ---- Tables and columns ----

  async create() {
    const name = await ask({
      title: "New table",
      text: "Separate columns with commas. Add a type after a colon if it isn't text: number, date or checkbox.",
      ok: "Create",
      fields: [
        { name: "name", label: "Name", value: "" , placeholder: "Parts" },
        { name: "cols", label: "Columns", value: "Item, Quantity: number, Due: date, Done: checkbox" },
      ],
      check: async v => {
        const cols = v.cols.split(/[,\n]/).map(x => x.trim()).filter(Boolean).map(x => {
          const m = /^(.*?)(?:\s*:\s*(text|numbers?|dates?|checkbox|check|yes\/no))?$/i.exec(x);
          const t = (m[2] ?? "text").toLowerCase();
          return { name: m[1], type: t.startsWith("num") ? "NUMBER" : t.startsWith("date") ? "DATE" : t.startsWith("text") ? "TEXT" : "CHECKBOX" };
        });
        if (!cols.length) {
          throw new Error("It needs at least one column.");
        }
        return DB.create(v.name, cols);
      },
    });
    if (name) {
      this.open(name);
    }
  }

  async importFile() {
    const path = await pickFile({ title: "Import a CSV file", filters: [["CSV and text", "*.csv; *.tsv; *.txt"]] });
    if (!path) {
      return;
    }
    try {
      const bytes = await IOUtils.read(path);
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        text = new TextDecoder(bytes[0] == 0xff && bytes[1] == 0xfe ? "utf-16le" : "windows-1252").decode(bytes);
      }
      await this.import(PathUtils.filename(path).replace(/\.\w+$/, ""), text);
    } catch (e) {
      fail(e);
    }
  }

  async importClipboard() {
    const text = await navigator.clipboard.readText();
    if (!text.trim()) {
      toast("Copy some cells first, headings included.");
      return;
    }
    const r = await ask({ title: "New table from clipboard", text: "The first row becomes the column names.", fields: [{ name: "name", label: "Name", value: "Pasted" }], ok: "Create" });
    if (r) {
      await this.import(r.name, text).catch(fail);
    }
  }

  async import(name, text) {
    const r = await this.big(() => DB.importCSV(name, text));
    if (r) {
      await this.open(r.table);
      toast(`Imported ${r.rows.toLocaleString()} rows into “${r.table}”`);
    }
  }

  tableMenu(anchor, t = this.info, at = null) {
    const name = t.name;
    const view = t.view ?? !this.info?.editable;
    menu(anchor, [
      !view && { label: "Rename…", run: async () => {
        const to = await ask({ title: "Rename table", fields: [{ name: "name", label: "Name", value: name }], ok: "Rename", check: async v => { const n = await DB.rename(name, v.name); await renamed(name, n); Papers.renamed(name, n); Parts.renamed(name, n); return n; } });
        to && this.info?.name == name && this.open(to);
      } },
      { label: "Export CSV…", run: () => this.exportCSV(name) },
      Papers.isTable(name) && { label: "Show as your library", run: () => this.openPapers() },
      Parts.isTable(name) && { label: "Show as your parts list", run: () => this.openParts() },
      { label: "Make a chart", run: () => this.openChart({ table: name }) },
      { label: "Query with SQL", run: () => this.openSQL(`SELECT * FROM ${quote(name)}\nLIMIT 100;`) },
      null,
      { label: view ? "Delete view" : "Delete table", danger: true, run: async () => {
        if (this.info?.name == name) {
          this.close();
        }
        await this.big(() => DB.drop({ name, view }), `Deleted “${name}”`);
      } },
    ].filter(x => x !== false), at);
  }

  async exportCSV(name) {
    const path = await pickFile({ title: "Export as CSV", mode: "save", name: `${name}.csv`, filters: [["CSV", "*.csv"]] });
    if (path) {
      try {
        await IOUtils.writeUTF8(path, await DB.exportCSV(await DB.describe(name)));
        toast("Exported");
      } catch (e) {
        fail(e);
      }
    }
  }

  columnMenu(anchor, c, at = null) {
    menu(anchor, [
      { label: "Sort A to Z", run: () => this.sortBy(c.name, false) },
      { label: "Sort Z to A", run: () => this.sortBy(c.name, true) },
      ...(this.info.editable ? [
        null,
        !c.computed && { label: this.whole?.has(c.name) ? "Change the column's formula…" : "Formula for the whole column…", run: () => this.columnFormula(c) },
        this.whole?.has(c.name) && { label: "Keep the values, drop the formula", run: () => this.big(() => DB.setColumn(this.info, c.name, null), `“${c.name}” has plain values now`) },
        { label: "Rename…", run: async () => {
          const info = this.info;
          const done = await ask({ title: "Rename column", fields: [{ name: "name", label: "Name", value: c.name }], ok: "Rename", check: async v => { await DB.renameColumn(info, c.name, v.name); await renamed(info.name, v.name.trim(), c.name); return true; } });
          if (done && this.sort == c.name) {
            this.sort = null;
          }
        } },
        { label: "Delete column", danger: true, run: () => { this.sort = null; this.big(() => DB.dropColumn(this.info, c.name), `Deleted “${c.name}”`); } }] : []),
    ].filter(x => x !== false && x !== undefined), at);
  }

  /** One formula for every row of a column. */
  async columnFormula(c) {
    const { info, book } = this;
    const [first] = this.rows;
    const own = this.whole?.get(c.name) ?? "";
    const others = info.cols.filter(x => x != c && isNumber(x.type)).slice(0, 2).map(x => (/^[\p{L}_][\p{L}\p{N}_]*$/u.test(x.name) ? x.name : `[${x.name}]`));
    const filled = !own && this.rows.some(r => r.cells[info.cols.indexOf(c)] != null);
    const r = await ask({ title: `Formula for “${c.name}”`, ok: "Use it", text: `It goes for every row, new ones too. Use column names for the values in the same row${first ? ", or write it as if for row 1" : ""}.${filled ? " What's in the column now is replaced." : ""}`,
      fields: [{ name: "f", label: "Formula", value: own || "=", placeholder: others.length > 1 ? `=${others.join(" * ")}` : "=Price * Qty" }],
      check: v => {
        const text = this.closed(v.f.trim().replace(/^(?!=)/, "="));
        const e = wrong(text, book);
        if (e) {
          throw e;
        }
        return { f: text };
      } });
    r && r.f != own && this.big(() => DB.setColumn(info, c.name, r.f, 1), `“${c.name}” is worked out by itself now`);
  }

  async addColumn() {
    const info = this.info;
    await ask({ title: "Add a column", ok: "Add", fields: [{ name: "name", label: "Name" }, { name: "type", label: "Type", type: "select", options: TYPES, value: "TEXT" }],
      check: async v => { await DB.addColumn(info, v.name, v.type); return true; } });
  }

  // ---- SQL ----

  sqlView() {
    this.code = h("textarea", { class: "code", "aria-label": "SQL", spellcheck: false, placeholder: "SELECT …",
      onkeydown: e => {
        if (e.key == "Enter" && e.ctrlKey) {
          e.preventDefault();
          this.run();
        } else if (e.key == "Tab" && !e.shiftKey && !e.ctrlKey) {
          e.preventDefault();
          document.execCommand("insertText", false, "  ");
        }
      },
      oninput: debounce(() => Services.prefs.setStringPref("komodo.sql.last", this.code.value.slice(0, 4000)), 500) });
    this.code.value = Services.prefs.getStringPref("komodo.sql.last", "");
    this.go_ = h("button", { type: "button", class: "solid", title: "Run (Ctrl+Enter)", onclick: () => (this.running ? DB.stop() : this.run()) }, "Run");
    this.out = h("div", { class: "wrap", onclick: e => {
      const a = e.target.closest("a");
      if (a) {
        e.preventDefault();
        lead(a.dataset, e);
      }
    } });
    this.note = h("div", { class: "status" });
    this.sql = h("section", { class: "main sql" },
      h("div", { class: "tools" },
        button("back", "Back to the list", () => this.close(), { class: "ib back" }),
        h("div", { class: "head" }, h("div", { class: "title" }, "SQL")),
        this.go_,
        button("chart", "Chart of the results", () => {
          const sql = this.code.value.trim().replace(/;\s*$/, "");
          sql ? this.openChart({ sql }) : toast("Write a query first.");
        }),
        button("more", "More", e => menu(e.currentTarget, [
          { label: "Save this query…", run: async () => {
            const sql = this.code.value.trim();
            sql && (await ask({ title: "Save query", fields: [{ name: "name", label: "Name" }], ok: "Save", check: async v => {
              if (!v.name.trim()) {
                throw new Error("It needs a name.");
              }
              await DB.saveQuery(v.name, sql);
              return true;
            } }));
          } },
          { label: "Export results as CSV…", run: async () => {
            if (!this.result?.columns) {
              toast("Run a query first.");
              return;
            }
            const path = await pickFile({ title: "Export results", mode: "save", name: "results.csv", filters: [["CSV", "*.csv"]] });
            path && IOUtils.writeUTF8(path, toCSV(this.result.columns, this.result.rows)).then(() => toast("Exported"), fail);
          } },
        ]))),
      this.code, this.out, this.note);
  }

  openSQL(text = null) {
    this.info = null;
    this.charted = null;
    this.mark();
    this.swap(this.sql);
    if (text) {
      this.code.value = text;
    }
    this.code.focus();
  }

  async run() {
    if (this.running) {
      return;
    }
    const { selectionStart: s, selectionEnd: e, value } = this.code;
    const script = s != e ? value.slice(s, e) : value;
    this.running = true;
    const slow = setTimeout(() => (this.go_.textContent = "Stop"), 400);
    this.note.classList.remove("error");
    try {
      const r = await DB.run(script);
      this.result = r;
      if (!r) {
        this.out.replaceChildren();
        this.note.textContent = "Nothing to run.";
        return;
      }
      const parts = [];
      if (r.columns) {
        this.out.replaceChildren(h("table", { class: "grid result" },
          h("thead", {}, h("tr", {}, h("th", { class: "num" }), r.columns.map(c => h("th", { scope: "col" }, h("span", {}, c))))),
          h("tbody", {}, r.rows.map((row, i) => h("tr", {}, h("td", { class: "num" }, String(i + 1)), row.map((v, j) => cell(v, r.columns[j])))))));
        parts.push(r.more ? `First ${r.rows.length.toLocaleString()} rows` : `${r.rows.length.toLocaleString()} ${r.rows.length == 1 ? "row" : "rows"}`);
      } else {
        this.out.replaceChildren();
      }
      if (r.writes) {
        parts.push(`${r.changed.toLocaleString()} ${r.changed == 1 ? "row" : "rows"} changed`);
        toast("Done", { label: "Undo", run: () => DB.undo().then(ok => { ok || toast("Something else changed since, so that can't be undone now."); ok && (this.note.textContent = "Undone"); }).catch(fail) });
      }
      parts.push(`${r.ms} ms`);
      this.note.textContent = parts.join("   ·   ");
    } catch (err) {
      this.out.replaceChildren();
      this.note.classList.add("error");
      const what = /interrupt/i.test(plain(err)) ? "Stopped." : `${plain(err)}.`.replace(/\.\.$/, ".");
      this.note.textContent = `${what}${err.statement ? ` (statement ${err.statement + 1})` : ""} Nothing was changed.`;
    } finally {
      clearTimeout(slow);
      this.running = false;
      this.go_.textContent = "Run";
    }
  }
}
