/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The paper library: an ordinary table called Papers, and a folder with the
 * PDFs next to it (Documents/Komodo/Papers).
 *
 * A paper's details are looked up at Crossref and doi.org, by its DOI, only
 * when you save one or ask for it. Nothing else ever goes out.
 */

import { AppConstants } from "resource://gre/modules/AppConstants.sys.mjs";
import { arxivDoi, arxivIn, arxivOf, doiIn, fromCSL, likeness, merge, names, sameDoi, sameTitle, titleKey } from "chrome://browser/content/komodo/cite.sys.mjs";
import { KomodoTables as DB, quote } from "chrome://browser/content/komodo/KomodoTables.sys.mjs";
import { pageKey } from "chrome://browser/content/komodo/KomodoSites.sys.mjs";
import { komodoFolder, safeName, stamp } from "chrome://browser/content/komodo/KomodoVault.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  Downloads: "resource://gre/modules/Downloads.sys.mjs",
});

const PREF = "komodo.papers.table";
/** Where to ask. */
export const SOURCES = { crossref: "https://api.crossref.org/works", doi: "https://doi.org/" };

const COLS = { title: "Title", authors: "Authors", year: "Year", journal: "Journal", volume: "Volume", issue: "Issue", pages: "Pages", doi: "DOI", status: "Status", tags: "Tags", pdf: "PDF", note: "Note", link: "Link", abbreviation: "Abbreviation", publisher: "Publisher", kind: "Kind", editors: "Editors", abstract: "Abstract", added: "Added" };
const TYPE = { year: "NUMBER", added: "DATE" };
export const FIELDS = Object.keys(COLS);
export const STATUS = ["To read", "Reading", "Read"];

/** Couldn't get through, as opposed to: there's no such paper. */
class Offline extends Error {}

async function ask(url, headers = {}) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 12000);
  let r;
  try {
    r = await fetch(url, { headers, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: stop.signal });
    if (r.status == 404 || r.status == 400 || r.status == 406) {
      return null;
    }
    if (!r.ok) {
      throw new Offline(r.status == 429 ? "The lookup service is busy. Try again in a minute." : `The lookup service has a problem right now (${r.status}).`);
    }
    return await r.json();
  } catch (e) {
    if (e instanceof Offline) {
      throw e;
    }
    if (r?.ok && e instanceof SyntaxError) {
      return null; // a web page instead of data
    }
    throw new Offline("Couldn't reach the lookup service. Check your connection.");
  } finally {
    clearTimeout(timer);
  }
}

class Papers {
  /** Where the PDFs came from, for marks that are made there. id -> addresses */
  sources = new Map();

  get folder() {
    return PathUtils.join(komodoFolder(), "Papers");
  }

  // ---- Looking up ----

  /** A paper by its DOI, or null if nobody knows it. */
  async lookup(doi) {
    let trouble = null;
    if (!arxivOf(doi)) {
      try {
        const j = await ask(`${SOURCES.crossref}/${encodeURIComponent(doi)}`);
        if (j?.message?.title?.length) {
          return fromCSL(j.message);
        }
      } catch (e) {
        trouble = e;
      }
    }
    // Everybody else: arXiv, Zenodo, national labs.
    try {
      const j = await ask(SOURCES.doi + encodeURI(doi).replace(/[?#]/g, encodeURIComponent), { Accept: "application/vnd.citationstyles.csl+json" });
      return j?.title ? fromCSL(j) : null;
    } catch (e) {
      throw trouble ?? e;
    }
  }

  /** Papers that sound like this, best first. */
  async search(words) {
    const q = String(words).replace(/\s+/g, " ").trim().slice(0, 300);
    const j = await ask(`${SOURCES.crossref}?query.bibliographic=${encodeURIComponent(q)}&rows=8`);
    return (j?.message?.items ?? []).filter(x => x.title?.length && x.DOI).map(fromCSL);
  }

  /**
   * Whether a tab shows a paper, going only by the page and the library:
   * {row: the one in the library, likely: is it one at all}.
   */
  async recognize(about) {
    const { found, dois, pdf, text } = about;
    const all = await this.all();
    if (!pdf) {
      return { row: found.sure ? this.match(all, found) : null, likely: found.sure };
    }
    // A PDF can mention any paper, so the title has to be on its first page as well.
    const row = all.find(p => dois.some(d => sameDoi(d, p.doi)) && likeness(p.title, text) >= 0.6) ?? all.find(p => sameTitle(p.title, found.title));
    return { row: row ?? null, likely: true };
  }

  /**
   * What the paper in a tab is, from Crossref and what the page says itself.
   * about comes from the page (see KomodoMarksChild). Returns {paper, sure, trouble}.
   */
  async identify(about) {
    const { text = "", found } = about;
    const ids = found.doi ? [found.doi] : about.dois ?? [];
    let trouble = null;
    for (const doi of ids.slice(0, 3)) {
      try {
        const p = await this.lookup(doi);
        // The first page of a PDF can mention other papers too.
        if (p && (!about.pdf || found.doi || !text || likeness(p.title, text) >= 0.6)) {
          return { paper: merge(p, found), sure: true };
        }
      } catch (e) {
        trouble = e;
      }
    }
    const { title } = found;
    if (found.sure && title) {
      return { paper: found, sure: true, trouble };
    }
    return { paper: { ...found, doi: trouble ? ids[0] ?? null : null }, sure: false, trouble };
  }

  // ---- The table ----

  get table() {
    return Services.prefs.getStringPref(PREF, "") || "Papers";
  }

  /** The table got another name. */
  renamed(from, to) {
    if (from.toLowerCase() == this.table.toLowerCase()) {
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
    const rows = await DB.rows(`SELECT name FROM pragma_table_info('${this.table.replaceAll("'", "''")}')`);
    return new Map(rows.map(([n]) => [n.toLowerCase(), n]));
  }

  /** Makes the table, or puts back columns that it can't do without. */
  async #ensure(conn) {
    let have = await this.#have();
    if (have.size && !have.has("title") && !have.has("doi") && !Services.prefs.prefHasUserValue(PREF)) {
      Services.prefs.setStringPref(PREF, "Paper library"); // “Papers” is something else of yours
      have = await this.#have();
    }
    if (!have.size) {
      await conn.execute(`CREATE TABLE ${quote(this.table)} (${FIELDS.map(f => `${quote(COLS[f])} ${TYPE[f] ?? "TEXT"}`).join(", ")})`);
      return;
    }
    for (const f of FIELDS) {
      have.has(COLS[f].toLowerCase()) || (await conn.execute(`ALTER TABLE ${quote(this.table)} ADD COLUMN ${quote(COLS[f])} ${TYPE[f] ?? "TEXT"}`));
    }
  }

  /** Every paper, newest first: {id, title, ...}. */
  async all() {
    const have = await this.#have();
    if (!have.size) {
      return [];
    }
    const cols = FIELDS.map(f => (have.has(COLS[f].toLowerCase()) ? quote(have.get(COLS[f].toLowerCase())) : "NULL"));
    const rows = await DB.rows(`SELECT _rowid_, ${cols.join(", ")} FROM ${quote(this.table)} ORDER BY _rowid_ DESC`);
    return rows.map(([id, ...v]) => ({ id, ...Object.fromEntries(FIELDS.map((f, i) => [f, v[i]])) })).filter(p => p.title || p.doi || p.authors);
  }

  /** The one in the library that is this paper. */
  match(all, p) {
    return this.#finder(all).find(p);
  }

  /** The same for many at once. */
  #finder(all) {
    const [dois, titles] = [new Map(), new Map()];
    const put = q => {
      q.doi && !dois.has(q.doi.toLowerCase()) && dois.set(q.doi.toLowerCase(), q);
      const k = titleKey(q.title);
      k && titles.set(k, [...(titles.get(k) ?? []), q]);
    };
    all.forEach(put);
    const find = p => {
      const k = titleKey(p.title);
      return dois.get(p.doi?.toLowerCase()) ?? (titles.get(k) ?? []).find(q => (k.length > 7 ? !(q.doi && p.doi) && (!q.year || !p.year || Math.abs(q.year - p.year) < 2) : (q.authors ?? "") == (p.authors ?? "") && (q.year ?? "") == (p.year ?? ""))) ?? null;
    };
    return { put, find };
  }

  /** The paper that a tab shows, by its address. */
  async at(key) {
    if (!key) {
      return null;
    }
    const doi = doiIn(key) ?? (arxivIn(key) ? arxivDoi(arxivIn(key)) : null);
    return (await this.all()).find(p => (p.pdf && pageKey(this.uri(p) ?? "") == key) || (p.link && pageKey(p.link) == key) || sameDoi(p.doi, doi)) ?? null;
  }

  async #write(conn, id, fields) {
    const f = Object.keys(fields).filter(k => COLS[k]);
    await conn.execute(`UPDATE ${quote(this.table)} SET ${f.map(k => `${quote(COLS[k])} = :${k}`).join(", ")} WHERE _rowid_ = :id`, { id, ...Object.fromEntries(f.map(k => [k, fields[k] === "" || fields[k] === undefined ? null : fields[k]])) });
  }

  /**
   * Adds papers, all in one go. One that's there already only gets what it was
   * missing. Returns [{id, fresh}, ...].
   */
  async add(papers, { status = STATUS[0] } = {}) {
    return DB.change(async conn => {
      await this.#ensure(conn);
      const known = this.#finder(await this.all());
      const out = [];
      for (const p of papers) {
        const old = known.find(p);
        if (old) {
          const more = Object.fromEntries(FIELDS.filter(f => (old[f] == null || old[f] === "") && p[f] != null && p[f] !== "").map(f => [f, p[f]]));
          Object.keys(more).length && (await this.#write(conn, old.id, more));
          Object.assign(old, more);
          out.push({ id: old.id, fresh: false });
          continue;
        }
        const row = { status, added: stamp().day, ...Object.fromEntries(FIELDS.filter(f => p[f] != null && p[f] !== "").map(f => [f, p[f]])) };
        const f = Object.keys(row);
        await conn.execute(`INSERT INTO ${quote(this.table)} (${f.map(k => quote(COLS[k])).join(", ")}) VALUES (${f.map(k => `:${k}`).join(", ")})`, row);
        const [r] = await conn.execute("SELECT last_insert_rowid()");
        const id = r.getResultByIndex(0);
        known.put({ id, ...row });
        out.push({ id, fresh: true });
      }
      return out;
    });
  }

  update(id, fields) {
    return DB.change(async conn => {
      await this.#ensure(conn);
      await this.#write(conn, id, fields);
    });
  }

  /** Takes papers out of the table. The PDFs stay. Returns what puts them back. */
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

  // ---- PDFs ----

  /** Where a paper's PDF is. The table has it relative to the Komodo folder, so that can move. */
  path(p) {
    if (!p.pdf) {
      return null;
    }
    try {
      if (/^file:/i.test(p.pdf)) {
        return Services.io.newURI(p.pdf).QueryInterface(Ci.nsIFileURL).file.path;
      }
      if (PathUtils.isAbsolute(p.pdf)) {
        return p.pdf;
      }
      const parts = p.pdf.split(/[\\/]+/).filter(Boolean);
      return parts.includes("..") ? null : PathUtils.join(komodoFolder(), ...parts);
    } catch {
      return null;
    }
  }

  uri(p) {
    const path = this.path(p);
    return path && /\.pdf$/i.test(path) ? PathUtils.toFileURI(path) : null;
  }

  /** Smith 2021 Title of the paper */
  fileName(p) {
    const n = names(p.authors || p.editors).map(a => a.group ?? a.family);
    const who = n.length > 2 ? `${n[0]} et al` : n.join(" and ");
    const all = safeName([who, p.year, p.title].filter(Boolean).join(" "));
    return (all.length > 110 ? all.slice(0, 110).replace(/\s+\S*$/, "") : all).trim() || "Paper";
  }

  async #place(p) {
    await IOUtils.makeDirectory(this.folder, { createAncestors: true });
    const name = this.fileName(p);
    for (let i = 1; ; i++) {
      const file = `${name}${i > 1 ? ` ${i}` : ""}.pdf`;
      const path = PathUtils.join(this.folder, file);
      if (!(await IOUtils.exists(path))) {
        return { path, rel: `Papers/${file}` };
      }
    }
  }

  /** Is this file one of ours already? Then where, for the table. */
  #inside(path) {
    const root = `${komodoFolder()}${AppConstants.platform == "win" ? "\\" : "/"}`;
    return path.startsWith(root) ? path.slice(root.length).replaceAll("\\", "/") : null;
  }

  async #isPdf(path) {
    const head = await IOUtils.read(path, { maxBytes: 1024 });
    return String.fromCharCode(...head).includes("%PDF-");
  }

  /** Puts a PDF from this computer into the library. */
  async attach(p, path) {
    if (!(await this.#isPdf(path))) {
      throw new Error("That file isn't a PDF.");
    }
    let rel = this.#inside(path);
    if (!rel) {
      const to = await this.#place(p);
      await IOUtils.copy(path, to.path);
      rel = to.rel;
    }
    await this.update(p.id, { pdf: rel });
    return rel;
  }

  async keep(p, bytes) {
    const to = await this.#place(p);
    await IOUtils.write(to.path, bytes, { tmpPath: `${to.path}.tmp` });
    await this.update(p.id, { pdf: to.rel });
    return to.rel;
  }

  /** Gets the PDF the way a click on its link would, signed in like you are. browser: the tab it's for. */
  async download(p, url, browser) {
    const uri = Services.io.newURI(url);
    if (!/^https?$/.test(uri.scheme)) {
      throw new Error("There's no address for the PDF.");
    }
    const to = await this.#place(p);
    const tmp = `${to.path}.part`;
    const info = Cc["@mozilla.org/referrer-info;1"].createInstance(Ci.nsIReferrerInfo);
    info.init(Ci.nsIReferrerInfo.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, true, browser?.currentURI ?? null);
    const job = await lazy.Downloads.createDownload({
      source: { url, referrerInfo: info, ...(browser ? { cookieJarSettings: browser.cookieJarSettings, userContextId: browser.contentPrincipal.originAttributes.userContextId } : {}) },
      target: tmp,
    });
    const timer = setTimeout(() => job.cancel().catch(() => {}), 90000);
    try {
      await job.start();
      if (!(await this.#isPdf(tmp))) {
        throw new Error("The website sent something else.");
      }
      await IOUtils.move(tmp, to.path);
    } finally {
      clearTimeout(timer);
      job.finalize(true).catch(() => {});
      await IOUtils.remove(tmp, { ignoreAbsent: true }).catch(() => {});
    }
    await this.update(p.id, { pdf: to.rel });
    return to.rel;
  }
}

export const KomodoPapers = new Papers();
