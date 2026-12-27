/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The parts list: an ordinary table called Parts, plus what each price was
 * before. A price is looked at again when you open the page yourself, or when
 * you ask for it. Nothing is checked behind your back.
 */

import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { KomodoTables as DB, quote } from "chrome://browser/content/komodo/KomodoTables.sys.mjs";
import { stamp } from "chrome://browser/content/komodo/KomodoVault.sys.mjs";
import { gather, partKey, read } from "chrome://browser/content/komodo/shop.sys.mjs";

const PREF = "komodo.parts.table";
const COLS = { name: "Name", build: "Build", qty: "Qty", price: "Price", currency: "Currency", total: "Total", status: "Status", store: "Store", number: "Part number", link: "Link", notes: "Notes", checked: "Checked", added: "Added" };
const TYPE = { qty: "NUMBER", price: "NUMBER", checked: "DATE", added: "DATE" };
const TOTAL = 'NUMBER GENERATED ALWAYS AS (round("Price" * coalesce("Qty", 1), 4)) VIRTUAL';
const FIELDS = Object.keys(COLS);
export const STATUS = ["To buy", "Ordered", "Got it"];

const wait = ms => new Promise(done => setTimeout(done, ms));
const same = (a, b) => a != null && b != null && Math.abs(a - b) < 0.005 && (a > 0.05 || a == b);

class Parts {
  #keys = null; // addresses of parts, for a quick look at every page you open

  constructor() {
    DB.listen(what => (what == "tables" || what == "all") && (this.#keys = null));
  }

  get table() {
    return Services.prefs.getStringPref(PREF, "") || "Parts";
  }

  renamed(from, to) {
    if (this.isTable(from)) {
      Services.prefs.setStringPref(PREF, to);
    }
  }

  isTable(name) {
    return name.toLowerCase() == this.table.toLowerCase();
  }

  async #have() {
    if (!(await DB.exists())) {
      return new Map();
    }
    const rows = await DB.rows(`SELECT name FROM pragma_table_xinfo('${this.table.replaceAll("'", "''")}')`);
    return new Map(rows.map(([n]) => [n.toLowerCase(), n]));
  }

  async #ensure(conn) {
    await conn.execute("CREATE TABLE IF NOT EXISTS _komodo_prices (link TEXT NOT NULL, price REAL NOT NULL, currency TEXT, at TEXT NOT NULL)");
    await conn.execute("CREATE INDEX IF NOT EXISTS _komodo_prices_link ON _komodo_prices (link)");
    let have = await this.#have();
    if (have.size && !["name", "price", "link"].every(c => have.has(c)) && !Services.prefs.prefHasUserValue(PREF)) {
      Services.prefs.setStringPref(PREF, "Parts list"); // “Parts” is something else of yours
      have = await this.#have();
    }
    const type = f => (f == "total" ? TOTAL : TYPE[f] ?? "TEXT");
    if (!have.size) {
      await conn.execute(`CREATE TABLE ${quote(this.table)} (${FIELDS.map(f => `${quote(COLS[f])} ${type(f)}`).join(", ")})`);
      return;
    }
    // Total goes last, because it's made from the others.
    for (const f of [...FIELDS.filter(x => x != "total"), "total"]) {
      have.has(COLS[f].toLowerCase()) || (await conn.execute(`ALTER TABLE ${quote(this.table)} ADD COLUMN ${quote(COLS[f])} ${type(f)}`));
    }
  }

  /** Every part, in the order they were added: {id, name, ...}. */
  async all() {
    const have = await this.#have();
    if (!have.size) {
      return [];
    }
    const cols = FIELDS.map(f => (have.has(COLS[f].toLowerCase()) ? quote(have.get(COLS[f].toLowerCase())) : "NULL"));
    const rows = await DB.rows(`SELECT _rowid_, ${cols.join(", ")} FROM ${quote(this.table)} ORDER BY _rowid_`);
    return rows.map(([id, ...v]) => {
      const p = { id, ...Object.fromEntries(FIELDS.map((f, i) => [f, v[i]])) };
      // Somebody may have typed words into a number.
      p.price = typeof p.price == "number" ? p.price : null;
      p.qty = typeof p.qty == "number" && p.qty >= 0 ? p.qty : 1;
      p.total = p.price == null ? null : p.price * p.qty;
      p.build = String(p.build ?? "").trim();
      p.status = p.status ?? "";
      return p;
    }).filter(p => p.name || p.link);
  }

  /** Parts from this page. */
  async at(key) {
    if (!key) {
      return [];
    }
    return (await this.all()).filter(p => p.link && partKey(String(p.link)) == key);
  }

  /** Is this address on the list? Cheap enough for every page you open. */
  async knows(url) {
    if (!(await DB.exists())) {
      return false;
    }
    this.#keys ??= this.all().then(all => new Set(all.map(p => p.link && partKey(String(p.link))).filter(Boolean)), () => new Set());
    const keys = await this.#keys;
    return keys.size > 0 && keys.has(partKey(url));
  }

  async builds() {
    return [...new Set((await this.all()).map(p => p.build).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  #clean(p) {
    const out = {};
    for (const f of FIELDS) {
      if (f in p && f != "total") {
        out[f] = p[f] === "" || p[f] === undefined ? null : p[f];
      }
    }
    return out;
  }

  async #write(conn, id, fields) {
    const row = this.#clean(fields);
    const f = Object.keys(row);
    await conn.execute(`UPDATE ${quote(this.table)} SET ${f.map(k => `${quote(COLS[k])} = :${k}`).join(", ")} WHERE _rowid_ = :id`, { id, ...row });
  }

  async #remember(conn, link, price, currency) {
    const key = link && partKey(String(link));
    if (!key || price == null) {
      return;
    }
    const [last] = await conn.execute("SELECT price, currency FROM _komodo_prices WHERE link = :key ORDER BY rowid DESC LIMIT 1", { key });
    if (!last || !same(last.getResultByIndex(0), price) || last.getResultByIndex(1) != currency) {
      await conn.execute("INSERT INTO _komodo_prices VALUES (:key, :price, :currency, :at)", { key, price, currency, at: stamp().day });
    }
  }

  /** Adds one. The same thing for the same build becomes one more of it. Returns {id, qty, fresh}. */
  async add(p) {
    return DB.change(async conn => {
      await this.#ensure(conn);
      const key = p.link && partKey(p.link);
      const old = key ? (await this.all()).find(q => q.link && partKey(String(q.link)) == key && q.build.toLowerCase() == (p.build ?? "").toLowerCase() && q.status == (p.status || STATUS[0])) : null;
      await this.#remember(conn, p.link, p.price, p.currency);
      if (old) {
        const qty = old.qty + (p.qty ?? 1);
        await this.#write(conn, old.id, { qty, ...(p.price == null ? {} : { price: p.price, currency: p.currency, checked: stamp().day }) });
        return { id: old.id, qty, fresh: false };
      }
      const row = this.#clean({ status: STATUS[0], qty: 1, added: stamp().day, ...(p.link && p.price != null ? { checked: stamp().day } : {}), ...p });
      const f = Object.keys(row);
      await conn.execute(`INSERT INTO ${quote(this.table)} (${f.map(k => quote(COLS[k])).join(", ")}) VALUES (${f.map(k => `:${k}`).join(", ")})`, row);
      const [r] = await conn.execute("SELECT last_insert_rowid()");
      return { id: r.getResultByIndex(0), qty: row.qty, fresh: true };
    });
  }

  update(id, fields) {
    return DB.change(async conn => {
      await this.#ensure(conn);
      await this.#write(conn, id, fields);
      if ("price" in fields) {
        const p = (await this.all()).find(q => q.id == id);
        p && (await this.#remember(conn, p.link, p.price, p.currency));
      }
    });
  }

  /** The same change to many at once. */
  updateAll(ids, fields) {
    return DB.change(async conn => {
      await this.#ensure(conn);
      for (const id of ids) {
        await this.#write(conn, id, fields);
      }
    });
  }

  /** Takes parts off the list. Returns what puts them back. */
  async remove(ids) {
    const { name, cols } = await DB.describe(this.table);
    const list = cols.filter(c => !c.computed).map(c => quote(c.name)).join(", ");
    const rows = [];
    for (const id of ids) {
      rows.push(...(await DB.rows(`SELECT _rowid_, ${list} FROM ${quote(name)} WHERE _rowid_ = :id`, { id })));
    }
    await DB.change(async conn => {
      for (const id of ids) {
        await conn.execute(`DELETE FROM ${quote(name)} WHERE _rowid_ = :id`, { id });
      }
    });
    return () => DB.change(async conn => {
      for (const row of rows) {
        await conn.execute(`INSERT INTO ${quote(name)} (_rowid_, ${list}) VALUES (${row.map((_, i) => `?${i + 1}`).join(", ")})`, row);
      }
    });
  }

  // ---- Prices ----

  /** What things cost before: link -> [{price, currency, at}], oldest first. */
  async history() {
    const out = new Map();
    if (!(await DB.exists()) || !(await DB.rows("SELECT 1 FROM sqlite_master WHERE name = '_komodo_prices'")).length) {
      return out;
    }
    for (const [link, price, currency, at] of await DB.rows("SELECT link, price, currency, at FROM _komodo_prices ORDER BY rowid")) {
      out.has(link) ? out.get(link).push({ price, currency, at }) : out.set(link, [{ price, currency, at }]);
    }
    return out;
  }

  /**
   * The price that a store says a thing has now. Only for what you haven't
   * bought yet: after that, the list says what you paid. Returns how many
   * parts got another price.
   */
  async priced(key, { price, currency }) {
    const mine = (await this.at(key)).filter(p => p.status == STATUS[0] || !p.status);
    const today = stamp().day;
    const ok = mine.filter(p => p.price == null || !p.currency || p.currency == currency);
    const other = ok.filter(p => !same(p.price, price));
    if (ok.some(p => p.checked != today) || other.length) {
      await DB.change(async conn => {
        await this.#ensure(conn);
        for (const p of ok) {
          await this.#write(conn, p.id, { price: same(p.price, price) ? p.price : price, currency, checked: today });
        }
        ok.length && (await this.#remember(conn, key, price, currency));
      });
    }
    return other.length;
  }

  /** You opened a page that's on the list. raw: from gather(). */
  async visited(url, raw) {
    const p = read(raw, url);
    if (p.sure && p.price != null) {
      return this.priced(partKey(url), p);
    }
    // The store doesn't say it outright, but what you noted is still on the page.
    const [mine] = await this.at(partKey(url));
    const still = mine && [p, ...p.others].find(o => same(o.price, mine.price) && o.currency == mine.currency);
    return still ? this.priced(partKey(url), still) : 0;
  }

  /** Reads a store's page without opening it. Null if the store doesn't let that happen. */
  async #fetch(link) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 15000);
    try {
      const r = await fetch(link, { credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: stop.signal, headers: { Accept: "text/html,application/xhtml+xml" } });
      // Sent somewhere else, usually to the front page or a check for robots.
      if (!r.ok || !/html/.test(r.headers.get("content-type") ?? "") || new URL(r.url).hostname.replace(/^www\./, "") != new URL(link).hostname.replace(/^www\./, "")) {
        return null;
      }
      const text = await r.text();
      if (text.length > 12e6) {
        return null;
      }
      const doc = new DOMParser().parseFromString(text, "text/html");
      const p = read(gather(doc), link);
      // A page about something else, like “this item is gone”.
      return p.sure && p.price != null && p.likely ? p : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Asks the stores what these cost now, one page at a time for each store.
   * said(done, all) as it goes. Returns {checked, changed, shut: [parts]}.
   */
  async check(parts, said = () => {}, stopped = () => false) {
    const stores = new Map();
    for (const p of parts) {
      const key = p.link && partKey(String(p.link));
      if (key) {
        const host = new URL(key).hostname;
        stores.has(host) || stores.set(host, new Map());
        const s = stores.get(host);
        s.has(key) ? s.get(key).push(p) : s.set(key, [p]);
      }
    }
    const out = { checked: 0, changed: 0, shut: [] };
    const all = [...stores.values()].reduce((n, s) => n + s.size, 0);
    let done = 0;
    const queue = [...stores.values()];
    const work = async () => {
      for (let s; (s = queue.shift()); ) {
        let no = 0;
        for (const [key, mine] of s) {
          if (stopped()) {
            return;
          }
          // Twice no is no. There's nothing to gain from asking a store again and again.
          const p = no < 2 ? await this.#fetch(String(mine[0].link)) : null;
          if (p) {
            out.checked++;
            out.changed += (await this.priced(key, p)) ? 1 : 0;
          } else {
            no++;
            out.shut.push(mine[0]);
          }
          said(++done, all);
          no < 2 && done < all && (await wait(1200));
        }
      }
    };
    await Promise.all([work(), work(), work()]);
    return out;
  }
}

export const KomodoParts = new Parts();
