/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Formulas in tables. The table itself has the answers, as ordinary values, so
 * SQL, charts and other programs see them. The formulas are next to it, in
 * _komodo_formulas: one for a cell, or one for a whole column (rid is '*').
 * One without a formula is a value you typed over a column's formula.
 *
 * After every change everything is worked out again, in the same transaction.
 */

import { compile, decode, encode, Err, forget, moved, Need, norm, Range, rename, store, Wrong } from "chrome://browser/content/komodo/formula.sys.mjs";

const quote = n => `"${n.replaceAll('"', '""')}"`;
const HIDDEN = /^(?:sqlite_|_komodo_)/i;
const MOST = 200000; // formulas worked out at once
const DAY = 86400000;
export const CREATE = "CREATE TABLE IF NOT EXISTS _komodo_formulas (tbl TEXT NOT NULL, col TEXT NOT NULL, rid NOT NULL, formula TEXT, PRIMARY KEY (tbl, col, rid))";
export const isFormula = v => typeof v == "string" && /^=\s*[^=\s]/.test(v);

/** First place in a sorted list that isn't less than x. */
function place(list, x) {
  let [a, b] = [0, list.length];
  while (a < b) {
    const m = (a + b) >> 1;
    list[m] < x ? (a = m + 1) : (b = m);
  }
  return a;
}

/** One table while it's worked out. val has what every cell is, st whether that's known yet. */
class Sheet {
  constructor(name, cols, rids, book) {
    Object.assign(this, { name, rids, book });
    this.cols = cols.map(c => ({ ...c, raw: null, val: null, own: new Map(), all: null, typed: new Set(), st: null }));
  }

  /** Where a row is, counted from 0. Rows that aren't there yet come after the last. -1: gone. */
  at(rid) {
    const { rids } = this;
    const last = rids.at(-1) ?? 0;
    if (rid > last) {
      return rids.length + (rid - last) - 1;
    }
    const i = place(rids, rid);
    return rids[i] == rid ? i : -1;
  }
  rid(n) {
    const { rids } = this;
    return n <= rids.length ? rids[n - 1] : (rids.at(-1) ?? 0) + n - rids.length;
  }
  nth(rid, deep = 0) {
    const i = this.at(rid);
    return i >= 0 ? i + 1 : deep > 0 ? place(this.rids, rid) + 1 : deep < 0 ? place(this.rids, rid) : 0;
  }

  col(name) {
    const i = this.cols.findIndex(c => c.name.toLowerCase() == String(name).toLowerCase());
    if (i < 0) {
      throw new Err("#REF!");
    }
    return i;
  }

  program(c, r) {
    return c.own.get(r) ?? (c.all && r < this.rids.length && !c.typed.has(r) ? c.all : null);
  }

  get(i, r) {
    const c = this.cols[i];
    if (r < 0 || r >= this.rids.length) {
      return null;
    }
    if (c.st[r] != 2) {
      throw new Need([[this, i, r]]);
    }
    const v = c.val[r];
    if (v instanceof Err) {
      throw v;
    }
    return v ?? null;
  }

  missing(i, r1, r2, need) {
    const { st, busy } = this.cols[i];
    if (busy) {
      for (let r = r1; r <= r2; r++) {
        st[r] == 2 || need.push([this, i, r]);
      }
    }
  }

  /** The cells a reference means, seen from where a formula is. */
  resolve(p, x) {
    const sheet = p.table ? this.book.sheet(p.table) : this;
    const n = sheet.rids.length;
    const c = sheet.col(p.col);
    if (p.k == "n") {
      return new Range(sheet, c, c, 0, n - 1);
    }
    const c2 = p.k == "c" ? c : sheet.col(p.col2);
    if (p.k == "C") {
      return new Range(sheet, Math.min(c, c2), Math.max(c, c2), 0, n - 1);
    }
    const row = (r, end) => {
      if (typeof r == "object") {
        return x.row + r.o;
      }
      const i = sheet.at(r);
      return i >= 0 ? i : end ? place(sheet.rids, r) + (end < 0 ? -1 : 0) : -1;
    };
    if (p.k == "c") {
      const r = row(p.row, 0);
      if (r < 0 && typeof p.row != "object") {
        throw new Err("#REF!");
      }
      return new Range(sheet, c, c, r, r);
    }
    const [a, b] = [row(p.row, 1), row(p.row2, -1)];
    return new Range(sheet, Math.min(c, c2), Math.max(c, c2), Math.max(0, Math.min(a, b)), Math.min(n - 1, Math.max(a, b)));
  }
}

export class Formulas {
  #list = null; // what's in _komodo_formulas
  #tables = null; // lower case name -> {name, cols: [{name, type, made}]}
  #sheets = new Map();
  #programs = new Map();
  #seen = null; // PRAGMA data_version when it was last worked out
  #when = 0;
  #volatile = false;

  async #rows(conn, sql, params) {
    const res = await conn.execute(sql, params);
    return res.map(r => Array.from({ length: r.numEntries }, (_, i) => r.getResultByIndex(i)));
  }

  /** Forget what was read, because something else changed it. */
  drop() {
    this.#list = this.#tables = null;
    this.#sheets.clear();
  }

  async list(conn) {
    return (this.#list ??= (await this.#rows(conn, "SELECT tbl, col, rid, formula FROM _komodo_formulas ORDER BY tbl, col, rid")).map(([tbl, col, rid, formula]) => ({ tbl, col, rid, formula })));
  }

  async tables(conn) {
    if (!this.#tables) {
      const out = new Map();
      for (const [name] of await this.#rows(conn, "SELECT name FROM sqlite_master WHERE type = 'table'")) {
        if (!HIDDEN.test(name) && name != "reminders") {
          const cols = (await this.#rows(conn, `PRAGMA table_xinfo(${quote(name)})`)).filter(c => c[6] != 1).map(c => ({ name: c[1], type: (c[2] || "").toUpperCase(), made: c[6] > 1 }));
          out.set(name.toLowerCase(), { name, cols });
        }
      }
      this.#tables = out;
    }
    return this.#tables;
  }

  /** What formulas in a table can mention, for reading and writing them. */
  async book(conn, home) {
    const all = await this.tables(conn);
    const slim = t => t && { name: t.name, cols: t.cols.map(c => c.name) };
    return { home: slim(all.get(home.toLowerCase())), find: n => slim(all.get(n.toLowerCase())) ?? null, tables: [...all.values()].map(slim) };
  }

  async #sheet(conn, name) {
    const key = name.toLowerCase();
    let s = this.#sheets.get(key);
    if (!s) {
      const t = (await this.tables(conn)).get(key);
      if (!t) {
        return null;
      }
      let rids;
      try {
        rids = (await this.#rows(conn, `SELECT _rowid_ FROM ${quote(t.name)} ORDER BY _rowid_`)).map(r => r[0]);
      } catch {
        return null; // one of the few kinds without row numbers
      }
      s = new Sheet(t.name, t.cols, rids, { sheet: n => { const x = this.#sheets.get(n.toLowerCase()); if (!x) { throw new Err("#REF!"); } return x; } });
      this.#sheets.set(key, s);
    }
    return s;
  }

  async #load(conn, s, i, again = false) {
    const c = s.cols[i];
    if (!c.raw || again) {
      c.raw = (await this.#rows(conn, `SELECT ${quote(c.name)} FROM ${quote(s.name)} ORDER BY _rowid_`)).map(r => r[0]);
    }
  }

  #program(kept) {
    let p = this.#programs.get(kept);
    if (!p) {
      this.#programs.size > 50000 && this.#programs.clear();
      p = compile(kept);
      this.#programs.set(kept, p);
    }
    return p;
  }

  /**
   * Works everything out and writes what's different. hint: {table, ids} if only
   * those rows changed. Returns whether anything was written.
   */
  async after(conn, hint = null) {
    const [[seen]] = await this.#rows(conn, "PRAGMA data_version");
    if (!hint || (this.#seen !== null && seen != this.#seen)) {
      this.drop();
    }
    this.#seen = seen;
    this.#when = Date.now();
    if (!(await this.list(conn)).length) {
      this.#volatile = false;
      this.#sheets.clear();
      return false;
    }
    const simple = hint && this.#tables && (await this.#touch(conn, hint));
    if (!simple) {
      this.drop();
      await this.#prune(conn);
    }
    return this.#work(conn);
  }

  /** Reads changed rows again. False if it's not that simple. */
  async #touch(conn, { table, ids }) {
    const s = this.#sheets.get(table.toLowerCase());
    if (!s || !ids.length) {
      return true;
    }
    if (ids.length > 2000) {
      return false;
    }
    const cols = s.cols.filter(c => c.raw);
    for (const id of [...new Set(ids)].sort((a, b) => a - b)) {
      const [row] = await this.#rows(conn, `SELECT ${["_rowid_", ...cols.map(c => quote(c.name))].join(", ")} FROM ${quote(s.name)} WHERE _rowid_ = :id`, { id });
      let i = s.at(id);
      if (!row || i < 0 || i > s.rids.length || (i == s.rids.length && id <= (s.rids.at(-1) ?? 0))) {
        return false;
      }
      i == s.rids.length && s.rids.push(id);
      cols.forEach((c, k) => (c.raw[i] = row[k + 1]));
    }
    return true;
  }

  /** Lets go of formulas whose row, column or table is gone. */
  async #prune(conn) {
    let lost = false;
    for (const f of await this.list(conn)) {
      const s = await this.#sheet(conn, f.tbl);
      if (!s || !s.cols.some(c => c.name == f.col) || (f.rid != "*" && (s.at(f.rid) < 0 || s.at(f.rid) >= s.rids.length))) {
        await conn.executeCached("DELETE FROM _komodo_formulas WHERE tbl = :t AND col = :c AND rid = :r", { t: f.tbl, c: f.col, r: f.rid });
        lost = true;
        continue;
      }
      if (f.formula) {
        for (const p of this.#program(f.formula).refs) {
          p.table && (await this.#sheet(conn, p.table));
        }
        const next = forget(f.formula, f.tbl, (t, r) => (this.#sheets.get(t.toLowerCase())?.at(r) ?? 0) < 0);
        if (next != f.formula) {
          await this.#put(conn, f.tbl, f.col, f.rid, next);
          lost = true;
        }
      }
    }
    if (lost) {
      this.#list = null;
    }
  }

  async #work(conn) {
    const list = await this.list(conn);
    const sheets = new Set();
    const want = new Set(); // columns to read
    this.#volatile = false;
    this.#sheets.forEach(s => s.cols.forEach(c => { c.own = new Map(); c.all = null; c.typed = new Set(); c.busy = false; }));
    let many = 0;
    for (const f of list) {
      const s = await this.#sheet(conn, f.tbl);
      const i = s.col(f.col);
      const c = s.cols[i];
      sheets.add(s);
      want.add(`${s.name}\n${i}`);
      if (!f.formula) {
        c.typed.add(s.at(f.rid));
        continue;
      }
      const p = this.#program(f.formula);
      this.#volatile ||= p.volatile;
      f.rid == "*" ? (c.all = p) : c.own.set(s.at(f.rid), p);
      c.busy = true;
      many += f.rid == "*" ? s.rids.length : 1;
      for (const ref of p.refs) {
        const to = ref.table ? await this.#sheet(conn, ref.table) : s;
        const [a, b] = [ref.col, ref.col2 ?? ref.col].map(n => to?.cols.findIndex(x => x.name.toLowerCase() == String(n).toLowerCase()) ?? -1);
        for (let k = Math.min(a, b); a >= 0 && b >= 0 && k <= Math.max(a, b); k++) {
          want.add(`${to.name}\n${k}`);
        }
      }
    }
    if (many > MOST) {
      throw new Error(`That's more than ${MOST.toLocaleString()} formulas, which would make every change slow.`);
    }
    const wanted = [...want].map(w => { const [t, i] = w.split(/\n(?=\d+$)/); return [this.#sheets.get(t.toLowerCase()), Number(i)]; });
    let wrote = false;
    // Columns that SQLite makes from others can depend on formulas too, so then it goes round again.
    for (let round = 0; round < 4; round++) {
      for (const [s, i] of wanted) {
        await this.#load(conn, s, i, round > 0 && s.cols[i].made);
        const c = s.cols[i];
        const n = s.rids.length;
        c.val = c.raw.map(norm);
        c.st = new Uint8Array(n).fill(2);
        if (c.all) {
          c.st.fill(0);
          c.typed.forEach(r => (c.st[r] = 2));
        }
        c.own.forEach((_, r) => (c.st[r] = 0));
      }
      for (const s of sheets) {
        for (let r = 0; r < s.rids.length; r++) {
          for (let i = 0; i < s.cols.length; i++) {
            s.cols[i].busy && s.cols[i].st[r] == 0 && this.#solve(s, i, r);
          }
        }
      }
      let some = false;
      for (const s of sheets) {
        for (const c of s.cols.filter(x => x.busy)) {
          const jobs = [];
          c.errors = new Map();
          for (let r = 0; r < s.rids.length; r++) {
            if (!s.program(c, r)) {
              continue;
            }
            let v = null;
            try {
              v = store(c.val[r], c.type);
            } catch (e) {
              c.errors.set(r, e);
            }
            if (v !== c.raw[r]) {
              c.raw[r] = v;
              jobs.push({ v, id: s.rids[r] });
            }
          }
          for (let k = 0; k < jobs.length; k += 500) {
            await conn.executeCached(`UPDATE ${quote(s.name)} SET ${quote(c.name)} = :v WHERE _rowid_ = :id`, jobs.slice(k, k + 500));
          }
          some ||= jobs.length > 0;
        }
      }
      wrote ||= some;
      if (!some || !wanted.some(([s, i]) => s.cols[i].made)) {
        break;
      }
    }
    return wrote;
  }

  /** One cell, and whatever it waits for. No recursion: a running total can be as long as it likes. */
  #solve(sheet, col, row) {
    const stack = [[sheet, col, row]];
    while (stack.length) {
      const [s, i, r] = stack.at(-1);
      const c = s.cols[i];
      if (c.st[r] == 2) {
        stack.pop();
        continue;
      }
      c.st[r] = 1;
      let v;
      try {
        v = s.program(c, r).run({ sheet: s, row: r, col: i });
      } catch (e) {
        if (e instanceof Need) {
          if (e.cells.some(([t, j, q]) => t.cols[j].st[q] == 1)) {
            v = new Err("#CIRC!");
          } else {
            for (let k = e.cells.length - 1; k >= 0; k--) {
              stack.push(e.cells[k]);
            }
            continue;
          }
        } else if (e instanceof Err) {
          v = e;
        } else {
          console.error("Komodo: formula", e);
          v = new Err("#VALUE!");
        }
      }
      c.val[r] = v;
      c.st[r] = 2;
      stack.pop();
    }
  }

  // ---- Changing formulas ----

  #put(conn, tbl, col, rid, formula) {
    return conn.executeCached("INSERT OR REPLACE INTO _komodo_formulas VALUES (:tbl, :col, :rid, :formula)", { tbl, col, rid, formula });
  }

  /** cells: [{id, col, value}], after the rows are there. Values that were typed take the place of formulas. */
  async set(conn, table, cells) {
    const list = await this.list(conn);
    // A cell that's in there twice ends up as the last one says.
    cells = [...new Map(cells.map(c => [`${c.id} ${c.col}`, c])).values()];
    const some = cells.filter(c => isFormula(c.value));
    if (!list.length && !some.length) {
      return;
    }
    const mine = list.filter(f => f.tbl == table);
    const all = new Set(mine.filter(f => f.rid == "*").map(f => f.col));
    const own = new Set(mine.filter(f => f.rid != "*").map(f => `${f.rid} ${f.col}`));
    let write = null;
    if (some.length) {
      const book = await this.book(conn, table);
      const rows = new Map();
      for (const t of book.tables) {
        some.some(c => t.name == table || c.value.toLowerCase().includes(t.name.toLowerCase().replaceAll("'", "''"))) && rows.set(t.name.toLowerCase(), new Sheet(t.name, [], (await this.#rows(conn, `SELECT _rowid_ FROM ${quote(t.name)} ORDER BY _rowid_`).catch(() => [])).map(r => r[0])));
      }
      write = text => encode(text, book, (t, n) => rows.get(t.toLowerCase()).rid(n));
    }
    for (const { id, col, value } of cells) {
      if (isFormula(value)) {
        await this.#put(conn, table, col, id, write(value));
      } else if (all.has(col) && value != null && value !== "") {
        await this.#put(conn, table, col, id, null);
      } else if (own.has(`${id} ${col}`)) {
        await conn.executeCached("DELETE FROM _komodo_formulas WHERE tbl = :t AND col = :c AND rid = :r", { t: table, c: col, r: id });
      }
    }
    this.#list = null;
  }

  /** One formula for a whole column, or none. row: the row number its text is written for. */
  async column(conn, table, col, text, row = 1) {
    let kept = null;
    if (text) {
      const book = await this.book(conn, table);
      const rows = new Map();
      for (const t of book.tables) {
        rows.set(t.name.toLowerCase(), new Sheet(t.name, [], (await this.#rows(conn, `SELECT _rowid_ FROM ${quote(t.name)} ORDER BY _rowid_`).catch(() => [])).map(r => r[0])));
      }
      kept = encode(text, book, (t, n) => rows.get(t.toLowerCase()).rid(n), row);
    }
    // Without one, single formulas stay and what the column had becomes plain values.
    await conn.execute(`DELETE FROM _komodo_formulas WHERE tbl = :table AND col = :col${text ? "" : " AND (rid = '*' OR formula IS NULL)"}`, { table, col });
    kept && (await this.#put(conn, table, col, "*", kept));
    this.#list = null;
  }

  /** A table or column got another name, or is gone (to: null). */
  async renamed(conn, table, col, to) {
    this.drop();
    for (const f of await this.list(conn)) {
      const next = f.formula && rename(f.formula, f.tbl, { table, col, to });
      if (next != f.formula) {
        await this.#put(conn, f.tbl, f.col, f.rid, next);
      }
    }
    const old = { table, ...(col === null ? {} : { col }) };
    const which = `lower(tbl) = lower(:table)${col === null ? "" : " AND lower(col) = lower(:col)"}`;
    await conn.execute(to === null ? `DELETE FROM _komodo_formulas WHERE ${which}` : `UPDATE _komodo_formulas SET ${col === null ? "tbl" : "col"} = :to WHERE ${which}`, to === null ? old : { ...old, to });
    this.#list = null;
  }

  /** Before and after the file is packed, which can give rows other identities. */
  async identities(conn) {
    const out = new Map();
    if ((await this.list(conn)).length) {
      for (const t of (await this.tables(conn)).values()) {
        const rids = await this.#rows(conn, `SELECT _rowid_ FROM ${quote(t.name)} ORDER BY _rowid_`).catch(() => []);
        out.set(t.name.toLowerCase(), rids.map(r => r[0]));
      }
    }
    return out;
  }
  async packed(conn, before) {
    const after = await this.identities(conn);
    const to = (t, r, inwards) => {
      const [a, b] = [before.get(t.toLowerCase()), after.get(t.toLowerCase())];
      if (!a || a.length != b?.length) {
        return r;
      }
      const i = place(a, r);
      if (a[i] == r) {
        return b[i];
      }
      if (i < a.length && inwards) {
        return inwards > 0 ? b[i] : (b[i - 1] ?? b[0] - 1);
      }
      return (b.at(-1) ?? 0) + Math.max(1, r - (a.at(-1) ?? 0));
    };
    const list = await this.list(conn);
    if (![...before].some(([t, a]) => after.get(t)?.some((r, i) => r != a[i]))) {
      return;
    }
    await conn.execute("DELETE FROM _komodo_formulas");
    for (const f of list) {
      await this.#put(conn, f.tbl, f.col, f.rid == "*" ? "*" : to(f.tbl, f.rid), f.formula && moved(f.formula, f.tbl, to));
    }
    this.drop();
  }

  // ---- Showing them ----

  /** Does it have to be worked out before anybody looks? */
  async stale(conn) {
    if (this.#seen === null) {
      return (await this.list(conn)).length > 0;
    }
    const [[seen]] = await this.#rows(conn, "PRAGMA data_version");
    const zone = new Date().getTimezoneOffset() * 60000;
    return (seen != this.#seen && ((await conn.execute("SELECT 1 FROM _komodo_formulas LIMIT 1")).length > 0 || !!this.#list?.length)) || (this.#volatile && (Date.now() - this.#when > 60000 || Math.floor((Date.now() - zone) / DAY) != Math.floor((this.#when - zone) / DAY)));
  }

  /** Formulas of these rows: row identity -> {column: {text, error, why, whole}}. columns: those with one of their own. */
  async shown(conn, table, ids) {
    const out = { cells: new Map(), columns: new Map(), any: false };
    const list = (await this.list(conn)).filter(f => f.tbl == table);
    out.any = list.length > 0;
    const s = list.length ? await this.#sheet(conn, table) : null;
    if (!s) {
      return out;
    }
    const book = await this.book(conn, table);
    for (const f of list) {
      for (const p of f.formula ? this.#program(f.formula).refs : []) {
        p.table && (await this.#sheet(conn, p.table));
      }
    }
    const nth = (t, r, deep) => this.#sheets.get(t.toLowerCase())?.nth(r, deep) ?? 0;
    const whole = new Map(list.filter(f => f.rid == "*").map(f => [f.col, f]));
    const own = new Map(list.filter(f => f.rid != "*").map(f => [`${f.rid} ${f.col}`, f]));
    for (const f of whole.values()) {
      out.columns.set(f.col, decode(f.formula, book, nth, 1));
    }
    for (const id of ids) {
      const r = s.at(id);
      const row = {};
      for (const c of s.cols) {
        const f = own.get(`${id} ${c.name}`);
        const kept = f ? f.formula : whole.get(c.name)?.formula;
        if (!kept) {
          continue;
        }
        const e = c.errors?.get(r);
        row[c.name] = { text: decode(kept, book, nth, r + 1), whole: !f, kind: typeof c.val?.[r], ...(e ? { error: e.code, why: e.why } : {}) };
      }
      Object.keys(row).length && out.cells.set(id, row);
    }
    return out;
  }
}

export { Wrong };
