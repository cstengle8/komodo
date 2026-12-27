/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tables: one ordinary SQLite file (Documents/Komodo/tables.sqlite). Reminders
 * live in it too, so they can be queried like anything else.
 */

import { Sqlite } from "resource://gre/modules/Sqlite.sys.mjs";
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  komodoFolder,
  KomodoVault,
  stamp,
} from "chrome://browser/content/komodo/KomodoVault.sys.mjs";

import { MENTIONS, NoteIndex, OURS } from "chrome://browser/content/komodo/KomodoIndex.sys.mjs";
import { LATER, PROJECTS } from "chrome://browser/content/komodo/schema.sys.mjs";
import { CREATE as FORMULAS, Formulas, isFormula } from "chrome://browser/content/komodo/KomodoFormulas.sys.mjs";

import { KomodoSites } from "chrome://browser/content/komodo/KomodoSites.sys.mjs";

// Copying the file: 1,000 pages at a time, 1 ms between. It's 5 pages and 250 ms otherwise.
const STEPS = [1000, 1];
const HIDDEN = /^(sqlite_|_komodo)/i;
export const TYPES = ["TEXT", "NUMBER", "DATE", "CHECKBOX"];

export const quote = name => `"${String(name).replaceAll('"', '""')}"`;

/**
 * Firefox refuses LIKE with a plain text after it, to keep its own code from
 * building queries out of strings. People typing SQL need it, and a comment in
 * between is all it takes. Names and text that happen to contain the word stay as they are.
 */
function allowLike(sql) {
  return sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|\blike\b/gi, m => (/^like$/i.test(m) ? `${m}/**/` : m));
}

/** Splits a script into statements, minding quotes, comments and triggers. */
export function splitSQL(sql) {
  const out = [];
  let from = 0;
  let i = 0;
  let words = [];
  let depth = 0; // inside CREATE TRIGGER ... BEGIN ... END
  const push = to => {
    const text = sql.slice(from, to).trim();
    if (words.length) {
      out.push({ sql: allowLike(text), words });
    }
    from = to + 1;
    words = [];
    depth = 0;
  };
  while (i < sql.length) {
    const c = sql[i];
    if (c == "-" && sql[i + 1] == "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end;
    } else if (c == "/" && sql[i + 1] == "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
    } else if (c == "'" || c == '"' || c == "`" || c == "[") {
      const close = c == "[" ? "]" : c;
      i++;
      while (i < sql.length && (sql[i] != close || (c != "[" && sql[i + 1] == close))) {
        i += sql[i] == close ? 2 : 1;
      }
      i++;
      words.push("x");
    } else if (/[A-Za-z_]/.test(c)) {
      const word = /^\w+/.exec(sql.slice(i, i + 200))[0].toUpperCase();
      i += word.length;
      words.push(word);
      if (words[0] == "CREATE" && words.slice(1, 5).includes("TRIGGER")) {
        if (word == "BEGIN" || word == "CASE") {
          depth++;
        } else if (word == "END") {
          depth--;
        }
      }
    } else if (c == ";" && depth <= 0) {
      push(i);
      i++;
    } else {
      if (!/\s|;/.test(c)) {
        words.push(c);
      }
      i++;
    }
  }
  push(sql.length);
  return out;
}

/** Only looks, never changes anything. */
function reads(s) {
  const w = s.words;
  if (w[0] == "SELECT" || w[0] == "VALUES" || w[0] == "EXPLAIN") {
    return true;
  }
  if (w[0] == "WITH") {
    return !w.some(x => ["INSERT", "UPDATE", "DELETE", "REPLACE"].includes(x));
  }
  return w[0] == "PRAGMA" && !w.includes("=");
}

export function parseCSV(text) {
  text = text.replace(/^\ufeff/, "");
  const first = text.slice(0, (text.indexOf("\n") + 1 || text.length + 1) - 1);
  const count = ch => first.split(ch).length;
  const sep = ["\t", ";", ","].reduce((a, b) => (count(b) >= count(a) ? b : a));
  const rows = [];
  let row = [];
  let cell = "";
  let i = 0;
  let quoted = false;
  let wasQuoted = false;
  const endCell = () => {
    row.push(cell);
    cell = "";
    wasQuoted = false;
  };
  const endRow = () => {
    endCell();
    if (row.length > 1 || row[0] !== "") {
      rows.push(row);
    }
    row = [];
  };
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c == '"' && text[i + 1] == '"') {
        cell += '"';
        i++;
      } else if (c == '"') {
        quoted = false;
      } else {
        cell += c;
      }
    } else if (c == '"' && !cell && !wasQuoted) {
      quoted = wasQuoted = true;
    } else if (c == sep) {
      endCell();
    } else if (c == "\n" || c == "\r") {
      if (c == "\r" && text[i + 1] == "\n") {
        i++;
      }
      endRow();
    } else {
      cell += c;
    }
  }
  if (cell || row.length) {
    endRow();
  }
  return rows;
}

const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** Guesses a column's type. Codes like 00123 stay text so they keep their zeros. */
export function guessType(values) {
  const v = values.filter(x => x !== "" && x != null);
  if (!v.length) {
    return "TEXT";
  }
  if (v.every(x => /^\d{4}-\d\d-\d\d$/.test(x))) {
    return "DATE";
  }
  if (v.every(x => NUMERIC.test(x) && !/^[+-]?0\d/.test(x) && x.replace(/\D/g, "").length < 16)) {
    return "NUMBER";
  }
  return "TEXT";
}

export function toCSV(columns, rows) {
  const cell = v => {
    const s = v == null ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return "\ufeff" + [columns, ...rows].map(r => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

class Tables {
  #conn = null;
  #listeners = new Set();
  #snapshot = null; // file to go back to, valid until the next change
  #backedUp = null;
  #stopped = false;
  #notes = new NoteIndex();
  #looked = 0;
  #asking = Promise.resolve();
  #mentioned = null; // which notes the tables mention
  #formulas = new Formulas();

  constructor() {
    Sqlite.shutdown.addBlocker("Komodo: closing tables", async () => {
      await (await this.#conn)?.close();
    });
  }

  get path() {
    return PathUtils.join(komodoFolder(), "tables.sqlite");
  }

  listen(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  tell(what) {
    for (const fn of [...this.#listeners]) {
      try {
        fn(what);
      } catch {
        this.#listeners.delete(fn);
      }
    }
  }

  async exists() {
    return this.#conn != null || IOUtils.exists(this.path);
  }

  conn() {
    this.#conn ??= this.#open().catch(e => {
      this.#conn = null;
      throw e;
    });
    return this.#conn;
  }

  async #open() {
    await IOUtils.makeDirectory(komodoFolder(), { createAncestors: true });
    // Shared, so DB Browser or a script can have the file open as well.
    const c = await Sqlite.openConnection({ path: this.path, openNotExclusive: true });
    // One plain file with no side files: safe in OneDrive and easy to copy.
    await c.execute("PRAGMA journal_mode = DELETE");
    await c.execute("PRAGMA busy_timeout = 4000");
    await c.execute("PRAGMA foreign_keys = ON");
    await c.execute(
      `CREATE TABLE IF NOT EXISTS reminders (id INTEGER PRIMARY KEY, title TEXT NOT NULL,
       due TEXT, repeat TEXT, link TEXT, done_at TEXT, notified TEXT, created TEXT)`
    );
    const have = (await c.execute("PRAGMA table_info(reminders)")).map(r => r.getResultByName("name"));
    for (const col of ["title", "due", "repeat", "link", "done_at", "notified", "created"]) {
      if (!have.includes(col)) {
        await c.execute(`ALTER TABLE reminders ADD COLUMN ${col} TEXT`);
      }
    }
    await c.execute("CREATE TABLE IF NOT EXISTS _komodo_queries (name TEXT PRIMARY KEY, sql TEXT NOT NULL)");
    await c.execute("CREATE TABLE IF NOT EXISTS _komodo_charts (name TEXT PRIMARY KEY, spec TEXT NOT NULL)");
    await c.execute(FORMULAS);
    for (const sql of PROJECTS) {
      await c.execute(sql);
    }
    for (const [table, column, type] of LATER) {
      const has = await c.execute(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = '${column}'`);
      has.length || (await c.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`));
    }
    return c;
  }

  /** Makes the notes askable: SELECT * FROM notes, note_tags, note_links, note_tasks, note_props, pages, projects, project_tasks, todo. */
  async indexNotes() {
    if (Date.now() - this.#looked > 15000) {
      await KomodoVault.scan(); // files other programs changed
      this.#looked = Date.now();
    }
    const { KomodoProjects } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoProjects.sys.mjs");
    await KomodoProjects.catchUp();
    await this.#notes.update(await this.conn(), KomodoVault, KomodoSites);
  }

  async rows(sql, params) {
    const c = await this.conn();
    const res = await c.execute(sql, params);
    return res.map(r => Array.from({ length: r.numEntries }, (_, i) => r.getResultByIndex(i)));
  }

  /** One backup a day, the last ten kept. */
  async #daily() {
    const { day } = stamp();
    if (this.#backedUp == day) {
      return;
    }
    this.#backedUp = day;
    try {
      const dir = PathUtils.join(komodoFolder(), "Backups");
      await IOUtils.makeDirectory(dir, { createAncestors: true });
      const file = PathUtils.join(dir, `tables ${day}.sqlite`);
      if (!(await IOUtils.exists(file))) {
        await (await this.conn()).backup(file, ...STEPS);
        const old = (await IOUtils.getChildren(dir)).filter(p => /tables \d{4}-\d\d-\d\d\.sqlite$/.test(p)).sort();
        for (const p of old.slice(0, -10)) {
          await IOUtils.remove(p);
        }
      }
    } catch (e) {
      console.error("Komodo: backup failed", e);
    }
  }

  /** Every change goes through here. `big` ones can be taken back as a whole. */
  async change(fn, { big = false, what = "tables", transaction = true, rows = null } = {}) {
    await this.#daily();
    const c = await this.conn();
    let snapshot = null;
    if (big) {
      snapshot = PathUtils.join(komodoFolder(), "Backups", "before last change.sqlite");
      await IOUtils.makeDirectory(PathUtils.parent(snapshot), { createAncestors: true });
      await IOUtils.remove(snapshot, { ignoreAbsent: true });
      await c.backup(snapshot, ...STEPS);
    }
    this.#snapshot = null;
    const go = async () => {
      const out = await fn(c);
      // rows: what was changed, if it was only that.
      what == "queries" || (await this.#formulas.after(c, rows).catch(e => console.error("Komodo: formulas", e)));
      return out;
    };
    const result = transaction ? await c.executeTransaction(go) : await go();
    this.#snapshot = snapshot;
    this.#mentioned = null;
    if (big) {
      await this.#notes.free(c);
    }
    this.tell(what);
    return result;
  }

  get canUndo() {
    return !!this.#snapshot;
  }

  /** Puts the whole file back the way it was before the last big change. */
  async undo() {
    const from = this.#snapshot;
    if (!from) {
      return false;
    }
    this.#snapshot = null;
    const old = await this.conn();
    await old.close();
    this.#conn = null;
    this.#formulas = new Formulas();
    try {
      await IOUtils.copy(from, this.path);
    } finally {
      await this.conn();
    }
    this.tell("all");
    return true;
  }

  /** Formulas can be out of date: another program changed something, or it's another day. */
  async #fresh() {
    const c = await this.conn();
    if (await this.#formulas.stale(c)) {
      await c.executeTransaction(() => this.#formulas.after(c)).catch(e => console.error("Komodo: formulas", e));
    }
    return c;
  }

  /** The tables and columns that a formula can mention. */
  async book(home) {
    return this.#formulas.book(await this.conn(), home);
  }

  /** The formulas in these rows, see KomodoFormulas. */
  async formulas(info, ids) {
    return info.editable ? this.#formulas.shown(await this.conn(), info.name, ids) : { cells: new Map(), columns: new Map(), any: false };
  }

  /** One formula for a whole column, or none. row: the row number that it's written for. */
  setColumn(info, col, text, row = 1) {
    return this.change(async conn => {
      const [n] = (await conn.execute(`SELECT count(*) FROM ${quote(info.name)}`)).map(r => r.getResultByIndex(0));
      if (text && n > 100000) {
        throw new Error("That's too many rows for a formula in each. A query in the SQL box can do it.");
      }
      await this.#formulas.column(conn, info.name, col, text, row);
    }, { big: true });
  }

  // ---- What's in it ----

  async list() {
    const rows = await this.rows(
      "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') ORDER BY name COLLATE NOCASE"
    );
    const out = [];
    for (const [name, type] of rows) {
      if (HIDDEN.test(name) || name == "reminders") {
        continue;
      }
      let count = null;
      if (type == "table") {
        [[count]] = await this.rows(`SELECT count(*) FROM ${quote(name)}`);
      }
      out.push({ name, view: type == "view", count });
    }
    return out;
  }

  async describe(name) {
    const cols = (await this.rows(`PRAGMA table_xinfo(${quote(name)})`))
      .filter(c => c[6] != 1)
      .map(([, n, type, notnull, , pk, hidden]) => ({ name: n, type: (type || "").toUpperCase(), notnull: !!notnull, pk, computed: hidden > 1 }));
    // Rows are edited by their hidden row number; views and a few special tables have none.
    let editable = true;
    try {
      await this.rows(`SELECT _rowid_ FROM ${quote(name)} LIMIT 0`);
      const [[type]] = await this.rows("SELECT type FROM sqlite_master WHERE name = :name", { name });
      editable = type == "table" && !cols.some(c => c.name.toLowerCase() == "_rowid_");
    } catch {
      editable = false;
    }
    return { name, cols, editable };
  }

  async page(info, { offset = 0, limit = 200, sort = null, desc = false, filter = "" } = {}) {
    offset || (await this.#fresh());
    const cols = info.cols.map(c => quote(c.name));
    const params = { limit, offset };
    let where = "";
    if (filter.trim()) {
      params.f = `%${filter.trim().replace(/[\\%_]/g, "\\$&")}%`;
      where = ` WHERE ${cols.map(c => `CAST(${c} AS TEXT) LIKE :f ESCAPE '\\'`).join(" OR ")}`;
    }
    const order = [];
    if (sort) {
      order.push(`${quote(sort)} IS NULL`, `${quote(sort)} COLLATE NOCASE ${desc ? "DESC" : "ASC"}`);
    }
    if (info.editable) {
      order.push("_rowid_");
    }
    const id = info.editable ? "_rowid_" : "NULL";
    const from = `FROM ${quote(info.name)}${where}`;
    const rows = await this.rows(
      `SELECT ${[id, ...cols].join(", ")} ${from}${order.length ? ` ORDER BY ${order.join(", ")}` : ""} LIMIT :limit OFFSET :offset`,
      params
    );
    let total = null;
    if (!offset) {
      delete params.limit;
      delete params.offset;
      [[total]] = await this.rows(`SELECT count(*) ${from}`, Object.keys(params).length ? params : null);
    }
    const f = rows.length ? await this.formulas(info, rows.map(r => r[0])) : null;
    // Row numbers go with the row, so that they're right in a formula when it's sorted.
    let nth = null;
    if (info.editable && (sort || filter.trim()) && rows.length) {
      const from2 = await this.rows(`SELECT _rowid_ FROM ${quote(info.name)} ORDER BY _rowid_`);
      const want = new Set(rows.map(r => r[0]));
      nth = new Map();
      from2.forEach(([id], i) => want.has(id) && nth.set(id, i + 1));
    }
    return { rows: rows.map(([rid, ...cells], i) => ({ id: rid, cells, n: nth?.get(rid) ?? offset + i + 1, f: f?.cells.get(rid) ?? null })), total, columns: f?.columns ?? new Map(), any: !!f?.any };
  }

  // ---- Changes ----

  coerce(value, type) {
    if (value === "" || value == null) {
      return null;
    }
    if (type == "CHECKBOX" || type == "BOOLEAN") {
      return /^(1|true|yes|y|x|on|✓)$/i.test(String(value)) ? 1 : 0;
    }
    if (/INT|REAL|FLOA|DOUB|NUM|DEC/.test(type) && typeof value == "string") {
      const v = value.trim().replace(/^\$/, "").replace(/(\d),(?=\d{3}(\D|$))/g, "$1");
      return NUMERIC.test(v) && Number.isFinite(Number(v)) ? Number(v) : value;
    }
    return value;
  }

  setCell(info, id, col, value) {
    const c = info.cols.find(x => x.name == col);
    return this.change(conn =>
      conn.execute(`UPDATE ${quote(info.name)} SET ${quote(col)} = :v WHERE _rowid_ = :id`, { v: this.coerce(value, c.type), id })
    );
  }

  /**
   * cells: [{id, row, col, value}], all or nothing. Without an id a row is added
   * for each `row`; returns a Map from `row` to its new id. A value like =A1*2
   * is a formula. exact: a value to put back just as it was.
   */
  setCells(info, cells) {
    const rows = { table: info.name, ids: [] };
    return this.change(async conn => {
      const added = new Map();
      const formulas = [];
      for (let { id, row, col, value, exact } of cells) {
        const c = info.cols.find(x => x.name == col);
        let rid = id ?? added.get(row);
        if (rid == null) {
          rid = await this.#insert(conn, info);
          added.set(row, rid);
        }
        rows.ids.push(rid);
        const plain = exact || !isFormula(value);
        formulas.push({ id: rid, col, value: plain && isFormula(value) ? `'${value}` : value });
        if (plain) {
          // '=5 is the text =5, like in other spreadsheets.
          value = !exact && typeof value == "string" && value.startsWith("'=") ? value.slice(1) : value;
          await conn.executeCached(`UPDATE ${quote(info.name)} SET ${quote(col)} = :v WHERE _rowid_ = :id`, { v: exact ? value : this.coerce(value, c.type), id: rid });
        }
      }
      await this.#formulas.set(conn, info.name, formulas);
      return added;
    }, { rows });
  }

  async #insert(conn, info) {
    // Required columns without a default would refuse an empty row, so fill them.
    const need = info.cols.filter(c => c.notnull && !c.pk);
    await conn.execute(
      need.length
        ? `INSERT INTO ${quote(info.name)} (${need.map(c => quote(c.name)).join(", ")}) VALUES (${need.map(c => (/TEXT|DATE/.test(c.type) ? "''" : "0")).join(", ")})`
        : `INSERT INTO ${quote(info.name)} DEFAULT VALUES`
    );
    const r = await conn.execute("SELECT last_insert_rowid()");
    return r[0].getResultByIndex(0);
  }

  addRow(info) {
    return this.change(conn => this.#insert(conn, info));
  }

  deleteRows(info, ids) {
    return this.change(
      async conn => {
        for (const id of ids) {
          await conn.execute(`DELETE FROM ${quote(info.name)} WHERE _rowid_ = :id`, { id });
        }
      },
      { big: true }
    );
  }

  #name(name, taken = []) {
    const n = name.trim().replace(/\s+/g, " ");
    if (!n) {
      throw new Error("It needs a name.");
    }
    if (HIDDEN.test(n) || n.toLowerCase() == "reminders" || OURS.includes(n.toLowerCase())) {
      throw new Error(`“${n}” is a name the browser uses itself. Pick another.`);
    }
    if (taken.some(t => t.toLowerCase() == n.toLowerCase())) {
      throw new Error(`There's already one called “${n}”.`);
    }
    return n;
  }

  async #taken() {
    return (await this.rows("SELECT name FROM sqlite_master")).map(r => r[0]);
  }

  async create(name, cols) {
    const n = this.#name(name, await this.#taken());
    const seen = [];
    const defs = cols.map(c => {
      const cn = this.#name(c.name, seen);
      seen.push(cn);
      return `${quote(cn)} ${TYPES.includes(c.type) ? c.type : "TEXT"}`;
    });
    await this.change(conn => conn.execute(`CREATE TABLE ${quote(n)} (${defs.join(", ")})`));
    return n;
  }

  async rename(name, to) {
    const n = this.#name(to, (await this.#taken()).filter(t => t.toLowerCase() != name.toLowerCase()));
    if (n != name) {
      await this.change(async conn => {
        await conn.execute(`ALTER TABLE ${quote(name)} RENAME TO ${quote(n)}`);
        await this.#formulas.renamed(conn, name, null, n);
      }, { big: true });
    }
    return n;
  }

  drop({ name, view }) {
    return this.change(async conn => {
      await conn.execute(`DROP ${view ? "VIEW" : "TABLE"} ${quote(name)}`);
      view || (await this.#formulas.renamed(conn, name, null, null));
    }, { big: true });
  }

  addColumn(info, name, type) {
    const n = this.#name(name, info.cols.map(c => c.name));
    return this.change(conn => conn.execute(`ALTER TABLE ${quote(info.name)} ADD COLUMN ${quote(n)} ${type}`), { big: true });
  }

  renameColumn(info, from, to) {
    const n = this.#name(to, info.cols.map(c => c.name).filter(c => c != from));
    return this.change(async conn => {
      await conn.execute(`ALTER TABLE ${quote(info.name)} RENAME COLUMN ${quote(from)} TO ${quote(n)}`);
      await this.#formulas.renamed(conn, info.name, from, n);
    }, { big: true });
  }

  dropColumn(info, name) {
    return this.change(async conn => {
      await conn.execute(`ALTER TABLE ${quote(info.name)} DROP COLUMN ${quote(name)}`);
      await this.#formulas.renamed(conn, info.name, name, null);
    }, { big: true });
  }

  async importCSV(name, text) {
    const data = parseCSV(text);
    if (!data.length) {
      throw new Error("That file is empty.");
    }
    const [head, ...body] = data;
    const width = Math.min(1000, Math.max(...data.slice(0, 5000).map(r => r.length)));
    const cols = [];
    for (let i = 0; i < width; i++) {
      const base = (head[i] ?? "").trim() || `Column ${i + 1}`;
      let n = base;
      for (let k = 2; cols.some(c => c.name.toLowerCase() == n.toLowerCase()) || HIDDEN.test(n); k++) {
        n = `${base} ${k}`;
      }
      cols.push({ name: n, type: guessType(body.map(r => r[i])) });
    }
    const taken = (await this.#taken()).map(t => t.toLowerCase());
    let table = name.trim() || "Imported";
    for (let k = 2; taken.includes(table.toLowerCase()) || HIDDEN.test(table) || OURS.includes(table.toLowerCase()) || table.toLowerCase() == "reminders"; k++) {
      table = `${name.trim() || "Imported"} ${k}`;
    }
    await this.change(
      async conn => {
        await conn.execute(`CREATE TABLE ${quote(table)} (${cols.map(c => `${quote(c.name)} ${c.type}`).join(", ")})`);
        const sql = `INSERT INTO ${quote(table)} VALUES (${cols.map((_, j) => `:p${j}`).join(", ")})`;
        const batch = 400;
        for (let i = 0; i < body.length; i += batch) {
          await conn.executeCached(sql, body.slice(i, i + batch).map(r => Object.fromEntries(cols.map((c, j) => [`p${j}`, this.coerce(r[j] ?? "", c.type)]))));
        }
      },
      { big: true }
    );
    return { table, rows: body.length };
  }

  async exportCSV(info) {
    await this.#fresh();
    const cols = info.cols.map(c => c.name);
    return toCSV(cols, await this.rows(`SELECT ${cols.map(quote).join(", ")} FROM ${quote(info.name)}`));
  }

  /** Which notes are mentioned as [[Note]] in the tables: [[table, name], ...]. */
  async mentions() {
    return (this.#mentioned ??= this.#mentions().catch(e => {
      this.#mentioned = null;
      throw e;
    }));
  }

  async #mentions() {
    const out = [];
    for (const { name, view, count } of await this.list()) {
      if (view || count > 50000) {
        continue;
      }
      const cols = (await this.describe(name)).cols.filter(c => !/INT|REAL|FLOA|DOUB|NUM|DEC|CHECKBOX|DATE|BLOB/.test(c.type));
      const seen = new Set();
      for (const c of cols) {
        for (const [v] of await this.rows(`SELECT DISTINCT ${quote(c.name)} FROM ${quote(name)} WHERE instr(${quote(c.name)}, '[[') LIMIT 2000`)) {
          for (const m of String(v).matchAll(/\[\[([^\]|#^\n]+)[^\]\n]*\]\]/g)) {
            seen.add(m[1].trim());
          }
        }
      }
      out.push(...[...seen].map(n => [name, n]));
    }
    return out;
  }

  // ---- The SQL box ----

  /**
   * One question, for a live table in a note. It can only read: notes come from
   * all sorts of places, and opening one must never change anything.
   */
  async peek(sql, max = 200) {
    const statements = splitSQL(sql);
    if (!statements.length) {
      throw new Error("Write a question for it, like SELECT * FROM todo");
    }
    if (statements.length > 1 || !["SELECT", "WITH", "VALUES"].includes(statements[0].words[0]) || !reads(statements[0])) {
      throw new Error("A live table can only show things. Use one SELECT here, and the SQL box in Tables for changes.");
    }
    if (MENTIONS.test(sql)) {
      await this.indexNotes();
    }
    const c = await this.conn();
    let slow = false; // the clock runs while it waits for its turn, too
    const timer = setTimeout(() => {
      slow = true;
      c.interrupt();
    }, 6000);
    try {
      await this.#fresh();
      const r = await this.#query(c, statements[0], max);
      if (slow) {
        throw new Error("interrupted");
      }
      return r;
    } catch (e) {
      throw slow ? new Error("That took too long, so it was stopped.") : e;
    } finally {
      clearTimeout(timer);
    }
  }

  async run(script, max = 1000) {
    const statements = splitSQL(script);
    if (!statements.length) {
      return null;
    }
    const alone = s => ["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE", "VACUUM", "ATTACH", "DETACH", "PRAGMA"].includes(s.words[0]);
    if (MENTIONS.test(script)) {
      await this.indexNotes();
      const taking = statements.map(s => /^create\s+(?:table|view)\s+(?:if\s+not\s+exists\s+)?(?:main\.)?["`[]?(\w+)/i.exec(s.sql)?.[1].toLowerCase()).filter(n => OURS.includes(n));
      if (taking.length) {
        await this.#notes.free(await this.conn(), taking);
      }
    }
    const started = Date.now();
    let last = null;
    this.#stopped = false;
    const check = () => {
      // A stopped statement ends quietly, so say it: that also undoes a script.
      if (this.#stopped) {
        throw new Error("interrupted");
      }
    };
    const go = async c => {
      const packing = statements.some(s => s.words[0] == "VACUUM") ? await this.#formulas.identities(c) : null;
      const [[before]] = await this.rows("SELECT total_changes()");
      for (const [i, s] of statements.entries()) {
        try {
          if (reads(s)) {
            last = await this.#query(c, s, max);
          } else {
            await c.execute(s.sql);
            await this.#told(c, s.sql);
          }
          check();
        } catch (e) {
          e.statement = i;
          throw e;
        }
      }
      const [[after]] = await this.rows("SELECT total_changes()");
      packing?.size && (await this.#formulas.packed(c, packing));
      return after - before;
    };
    let changed = 0;
    const writes = !statements.every(reads);
    if (writes) {
      changed = await this.change(go, { big: true, what: "all", transaction: !statements.some(alone) });
    } else {
      await go(await this.#fresh());
    }
    return { ...last, changed, writes, count: statements.length, ms: Date.now() - started };
  }

  /** Renaming with SQL keeps formulas right as well. */
  async #told(c, sql) {
    const NAME = '("(?:[^"]|"")+"|`[^`]+`|\\[[^\\]]+\\]|[\\w$]+)';
    const bare = n => (/^["`[]/.test(n) ? n.slice(1, -1).replaceAll('""', '"') : n);
    const m = new RegExp(`^\\s*ALTER\\s+TABLE\\s+(?:main\\.)?${NAME}\\s+RENAME\\s+(?:TO\\s+${NAME}|(?:COLUMN\\s+)?${NAME}\\s+TO\\s+${NAME})`, "i").exec(sql);
    if (m) {
      await (m[2] ? this.#formulas.renamed(c, bare(m[1]), null, bare(m[2])) : this.#formulas.renamed(c, bare(m[1]), bare(m[3]), bare(m[4])));
    }
  }

  /** One at a time: they share the view that column names are read from. */
  #query(c, s, max) {
    const job = this.#asking.then(() => this.#ask(c, s, max));
    this.#asking = job.catch(() => {});
    return job;
  }

  async #ask(c, s, max) {
    let columns = null;
    if (["SELECT", "WITH", "VALUES"].includes(s.words[0])) {
      // Async statements don't say what their columns are called; a view does.
      try {
        await c.execute(`CREATE TEMP VIEW _komodo_result AS ${s.sql}`);
        columns = (await c.execute("PRAGMA temp.table_info(_komodo_result)")).map(r => r.getResultByName("name"));
      } catch {
      } finally {
        await c.execute("DROP VIEW IF EXISTS temp._komodo_result");
      }
    }
    const rows = [];
    let more = false;
    await c.execute(s.sql, null, (row, cancel) => {
      if (rows.length >= max) {
        more = true;
        cancel();
        return;
      }
      rows.push(Array.from({ length: row.numEntries }, (_, i) => row.getResultByIndex(i)));
    });
    columns ??= (rows[0] ?? []).map((_, i) => `${i + 1}`);
    return { columns: columns.map(n => n.replace(/:\d+$/, "")), rows, more };
  }

  async stop() {
    this.#stopped = true;
    (await this.conn()).interrupt();
  }

  queries() {
    return this.rows("SELECT name, sql FROM _komodo_queries ORDER BY name COLLATE NOCASE");
  }

  saveQuery(name, sql) {
    return this.change(c => c.execute("INSERT OR REPLACE INTO _komodo_queries VALUES (:name, :sql)", { name: name.trim(), sql }), { what: "queries" });
  }

  /** Charts are kept the way they're written in notes. */
  async charts() {
    return (await this.exists()) ? this.rows("SELECT name, spec FROM _komodo_charts ORDER BY name COLLATE NOCASE") : [];
  }

  saveChart(name, spec) {
    return this.change(c => c.execute("INSERT OR REPLACE INTO _komodo_charts VALUES (:name, :spec)", { name, spec }), { what: "queries" });
  }

  deleteChart(name) {
    return this.change(c => c.execute("DELETE FROM _komodo_charts WHERE name = :name", { name }), { what: "queries" });
  }

  deleteQuery(name) {
    return this.change(c => c.execute("DELETE FROM _komodo_queries WHERE name = :name", { name }), { what: "queries" });
  }
}

export const KomodoTables = new Tables();
