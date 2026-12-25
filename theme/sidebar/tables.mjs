/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const { KomodoTables: DB, parseCSV, quote, toCSV } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
const { parseReminder } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoReminders.sys.mjs");
import { cell, lead } from "./live.mjs";
const { OURS } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoIndex.sys.mjs");
const { KomodoVault: Vault } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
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
        button("more", "More", e => this.tableMenu(e.currentTarget))),
      this.wrap, this.status);
    this.wire();
    this.sqlView();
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
        this.open(t.name);
      }
    });
  }

  shown() {
    Vault.scan().catch(() => {}).then(() => this.list());
  }

  go({ table }) {
    table && this.open(table);
  }

  swap(to) {
    for (const x of [this.empty, this.main, this.sql]) {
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
    try {
      const there = await DB.exists();
      all = there ? await DB.list() : [];
      queries = there ? await DB.queries() : [];
    } catch (e) {
      this.items.replaceChildren(h("p", { class: "hint" }, `Couldn't open ${DB.path}. ${plain(e)}`));
      return [];
    }
    const out = all.map(t => h("button", { type: "button", class: "item", data: { name: t.name }, onclick: () => this.open(t.name),
      oncontextmenu: e => { e.preventDefault(); this.tableMenu(null, t, { x: e.clientX, y: e.clientY }); } },
      icon("tables"), h("span", { class: "name" }, t.name), h("span", { class: "count" }, t.view ? "view" : t.count.toLocaleString())));
    if (!all.length) {
      out.push(h("div", { class: "welcome" },
        h("p", {}, "Lists you can sort, filter and query. Paste straight from Excel, or import a CSV."),
        h("div", { class: "row" },
          h("button", { type: "button", class: "solid", onclick: () => this.create() }, "New table"),
          h("button", { type: "button", onclick: () => this.importFile() }, "Import CSV…")),
        h("p", { class: "hint" }, "Everything is in one SQLite file that other programs can open too.")));
    }
    if (queries.length) {
      out.push(h("div", { class: "group" }, "Saved queries"), ...queries.map(([name, sql]) =>
        h("button", { type: "button", class: "item", onclick: () => { this.openSQL(sql); this.run(); },
          oncontextmenu: e => { e.preventDefault(); menu(null, [{ label: "Delete", danger: true, run: () => DB.deleteQuery(name).then(() => toast("Query deleted", { label: "Undo", run: () => DB.saveQuery(name, sql).catch(fail) })).catch(fail) }], { x: e.clientX, y: e.clientY }); } },
          icon("sql"), h("span", { class: "name" }, name))));
    }
    if (Vault.notes().length) {
      const taken = new Set(all.map(t => t.name.toLowerCase()));
      const help = { todo: "Open tasks and reminders", notes: "Every note", note_tags: "Tags", note_links: "Links between notes", note_tasks: "Checkboxes", note_props: "Properties at the top of notes", pages: "Websites you've marked", projects: "Projects", project_tasks: "Tasks in projects" };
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
  }

  // ---- Opening one ----

  async open(name) {
    try {
      this.info = await DB.describe(name);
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
      const { rows, total } = await DB.page(info, { limit, sort: this.sort, desc: this.desc, filter: this.filter.value });
      if (info != this.info) {
        return;
      }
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

  /** Index of the last row you can stand on; the blank one at the end counts. */
  get last() {
    return this.rows.length - (this.info.editable && !this.filter.value ? 0 : 1);
  }

  build() {
    const { cols, editable } = this.info;
    const head = h("tr", {}, h("th", { class: "num" }),
      cols.map(c => h("th", { scope: "col", class: isNumber(c.type) ? "n" : null, "aria-sort": this.sort == c.name ? (this.desc ? "descending" : "ascending") : null },
        h("button", { type: "button", title: `${c.name}${c.type ? ` (${c.type.toLowerCase()})` : ""}`,
          onclick: () => this.sortBy(c.name),
          oncontextmenu: e => { e.preventDefault(); this.columnMenu(null, c, { x: e.clientX, y: e.clientY }); } },
          h("span", {}, c.name), this.sort == c.name && h("i", {}, this.desc ? "↓" : "↑")),
        h("button", { type: "button", class: "drop", "aria-label": `${c.name} options`, onclick: e => this.columnMenu(e.currentTarget, c) }, icon("chevron")))),
      editable && h("th", { class: "add" }, button("plus", "Add a column", () => this.addColumn())));
    this.body = h("tbody", {}, this.rows.map((r, i) => this.tr(r, i)));
    this.ghost = null;
    if (editable && !this.filter.value) {
      this.ghost = this.tr(null, this.rows.length);
      this.body.append(this.ghost);
    }
    this.grid.replaceChildren(h("thead", {}, head), this.body);
    this.tell();
  }

  tr(row, r) {
    return h("tr", { class: row ? null : "ghost", data: { r } },
      h("td", { class: "num" }, row ? String(r + 1) : "+"),
      this.info.cols.map((c, i) => this.td(row?.cells[i], c, i)));
  }

  td(value, c, i) {
    const t = h("td", { data: { c: i }, class: isNumber(c.type) || typeof value == "number" && !isTick(c.type) ? "n" : null });
    if (isTick(c.type) && value !== undefined) {
      t.append(h("input", { type: "checkbox", checked: !!value, tabindex: "-1", disabled: !this.info.editable }));
      t.className = "tickbox";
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
      t.classList.remove("sel", "cur");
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
    this.grid.addEventListener("pointermove", e => {
      const at = dragging && e.buttons == 1 && spot(e);
      if (at && (at[0] != this.sel.r2 || at[1] != this.sel.c2)) {
        this.select(...at, true);
      }
    });
    addEventListener("pointerup", () => (dragging = false));
    this.grid.addEventListener("change", e => {
      const at = e.target.type == "checkbox" && spot(e);
      if (at) {
        this.write([[...at, e.target.checked ? 1 : 0]]);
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
          null,
          { label: n > 1 ? `Delete ${n} rows` : "Delete row", danger: true, run: () => this.deleteRows() }] : []),
      ], { x: e.clientX, y: e.clientY });
    });
    this.grid.addEventListener("copy", e => { if (!this.editor) { e.preventDefault(); e.clipboardData.setData("text/plain", this.text()); } });
    this.grid.addEventListener("cut", e => { if (!this.editor) { e.preventDefault(); e.clipboardData.setData("text/plain", this.text()); this.clear(); } });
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
    if (col.computed || typeof value == "object" && value !== null) {
      toast("This cell can't be edited here.");
      return;
    }
    if (isTick(col.type)) {
      if (start == null) {
        this.write([[r, c, value ? 0 : 1]]);
      }
      return;
    }
    const td = this.cell(r, c);
    const old = show(value);
    const long = old.includes("\n") || old.length > 60;
    const box = h(long ? "textarea" : "input", { class: "editor", "aria-label": col.name, value: start ?? old, spellcheck: false });
    td.classList.add("editing");
    td.append(box);
    this.editor = box;
    box.focus();
    start == null ? box.select() : box.setSelectionRange(box.value.length, box.value.length);
    let over = false;
    const end = (save, dr = 0, dc = 0) => {
      if (over) {
        return;
      }
      over = true;
      this.editor = null;
      const v = box.value;
      box.remove();
      td.classList.remove("editing");
      if (save && v != old) {
        this.write([[r, c, this.date(v, col)]]);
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
    box.addEventListener("blur", () => end(true));
    box.addEventListener("keydown", e => {
      e.stopPropagation();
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
    for (const [r, c, value] of cells) {
      while (r >= this.rows.length) {
        const row = { id: null, cells: cols.map(() => null) };
        undo.added.push(row);
        this.ghost.before(this.tr(row, this.rows.length));
        this.rows.push(row);
        this.total++;
        this.ghost.dataset.r = this.rows.length;
      }
      const row = this.rows[r];
      undo.old.push({ row, c, value: row.cells[c] });
      row.cells[c] = DB.coerce(value, cols[c].type);
      this.cell(r, c)?.replaceWith(this.td(row.cells[c], cols[c], c));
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
        await DB.change(async conn => {
          // Newest first, in case one cell was written twice. No guessing at types.
          for (const { row, c, value } of back.reverse()) {
            await conn.execute(`UPDATE ${quote(info.name)} SET ${quote(info.cols[c].name)} = :value WHERE _rowid_ = :id`, { value, id: row.id });
          }
        });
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
  }

  paste(text) {
    const b = this.box();
    if (!b || !text || !this.info.editable) {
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
        cells.push([b.r1 + i, b.c1 + j, this.date(v, this.info.cols[b.c1 + j])]);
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
    for (let r = b.r1; r <= Math.min(b.r2, this.rows.length - 1); r++) {
      for (let c = b.c1; c <= b.c2; c++) {
        if (this.rows[r].cells[c] != null) {
          cells.push([r, c, null]);
        }
      }
    }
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
        const to = await ask({ title: "Rename table", fields: [{ name: "name", label: "Name", value: name }], ok: "Rename", check: v => DB.rename(name, v.name) });
        to && this.info?.name == name && this.open(to);
      } },
      { label: "Export CSV…", run: () => this.exportCSV(name) },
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
        { label: "Rename…", run: async () => {
          const info = this.info;
          const done = await ask({ title: "Rename column", fields: [{ name: "name", label: "Name", value: c.name }], ok: "Rename", check: async v => { await DB.renameColumn(info, c.name, v.name); return true; } });
          if (done && this.sort == c.name) {
            this.sort = null;
          }
        } },
        { label: "Delete column", danger: true, run: () => { this.sort = null; this.big(() => DB.dropColumn(this.info, c.name), `Deleted “${c.name}”`); } }] : []),
    ], at);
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
