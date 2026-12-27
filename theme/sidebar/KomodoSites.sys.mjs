/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Notes and pen marks on web pages and PDFs. One small file per page, in
 * Documents/Komodo/Sites/<website>/. A PDF is known by what's in it, so its
 * marks stay with it when it's moved, renamed or downloaded again. Nothing is ever sent anywhere, and
 * nothing is kept from private windows.
 */

import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { cleanMarks, packMarks } from "chrome://browser/content/komodo/KomodoInk.sys.mjs";
import { parseNote } from "chrome://browser/content/komodo/KomodoIndex.sys.mjs";
import { komodoFolder, safeName, stamp } from "chrome://browser/content/komodo/KomodoVault.sys.mjs";

const SAVE_AFTER = 700;
/** Where a video's address says when to start or which list it's in. It's the same video. */
const VIDEOS = /^(?:www\.|m\.|music\.)?(?:youtube\.com|twitch\.tv)$/;
const NOISE = /^(utm_\w+|fbclid|gclid|gbraid|wbraid|dclid|msclkid|twclid|yclid|igshid|mc_[ce]id|_hs(enc|mi)|mkt_tok|ref_src|ref_url|si|spm|cmpid)$/i;

function video(u) {
  if (u.hostname.endsWith("twitch.tv")) {
    /^\/videos\//.test(u.pathname) && u.searchParams.delete("t");
    return;
  }
  const short = u.hostname == "youtu.be" ? /^\/([\w-]{6,})\/?$/.exec(u.pathname) : /^\/(?:live|shorts)\/([\w-]{6,})\/?$/.exec(u.pathname);
  const id = short?.[1] ?? (u.pathname == "/watch" ? u.searchParams.get("v") : null);
  if (id) {
    u.host = u.hostname == "youtu.be" ? "www.youtube.com" : u.hostname;
    u.pathname = "/watch";
    u.search = `?v=${encodeURIComponent(id)}`;
  }
}

/** The address a page's marks belong to: no #part and no tracking bits. Null if it's not a web page. */
export function pageKey(uri) {
  try {
    const u = new URL(typeof uri == "string" ? uri : uri.spec);
    if (!/^(https?|file):$/.test(u.protocol)) {
      return null;
    }
    // Some sites keep the page itself behind the #.
    u.hash = /^#!?\//.test(u.hash) ? u.hash : "";
    u.username = u.password = "";
    if (u.hostname == "youtu.be" || VIDEOS.test(u.hostname)) {
      video(u);
    }
    for (const k of [...u.searchParams.keys()]) {
      NOISE.test(k) && u.searchParams.delete(k);
    }
    return u.href.replace(/\?$/, "");
  } catch {
    return null;
  }
}

function hash(key) {
  const h = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
  h.init(Ci.nsICryptoHash.SHA256);
  const bytes = new TextEncoder().encode(key.replace(/^http:/, "https:"));
  h.update(bytes, bytes.length);
  return [...h.finish(false)].slice(0, 8).map(c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
}

export const siteOf = key => {
  const u = new URL(key);
  return u.protocol == "file:" ? "This computer" : u.host.replace(/^www\./, "");
};

/** Without how many messages are waiting. */
const clean = title => String(title ?? "").replace(/^\(\d+\+?\)\s+/, "");

class Sites {
  #files = null; // hash -> path
  #pages = new Map(); // hash -> page
  #where = new Map(); // address of a PDF -> hash of the PDF itself
  #listeners = new Set();
  #queue = Promise.resolve();
  #starting = null;
  #finding = Promise.resolve();
  #root = null;

  constructor() {
    IOUtils.profileBeforeChange.addBlocker("Komodo: saving website notes", () => this.flush());
  }

  get folder() {
    return PathUtils.join(komodoFolder(), "Sites");
  }

  listen(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #tell(event) {
    for (const fn of [...this.#listeners]) {
      try {
        fn(event);
      } catch {
        this.#listeners.delete(fn);
      }
    }
  }

  /** Only looks at file names, so it's quick however many there are. */
  start() {
    if (this.#root != this.folder) {
      this.#root = this.folder;
      this.#files = null;
      this.#starting = null;
      this.#pages.clear();
      this.#where.clear();
    }
    this.#starting ??= (async () => {
      const files = new Map();
      const videos = [];
      try {
        for (const dir of await IOUtils.getChildren(this.folder)) {
          if (PathUtils.filename(dir).startsWith(".")) {
            continue;
          }
          for (const path of await IOUtils.getChildren(dir).catch(() => [])) {
            const m = /([0-9a-f]{16})\.json$/.exec(path);
            m && files.set(m[1], path);
            m && VIDEOS.test(PathUtils.filename(dir)) && videos.push([m[1], path]);
          }
        }
      } catch {} // no folder yet
      // Notes from before all the addresses of a video counted as one.
      await Promise.all(videos.map(async ([id, path]) => {
        const key = pageKey((await IOUtils.readJSON(path).catch(() => null))?.url);
        key && !files.has(hash(key)) && !this.#where.has(key) && this.#where.set(key, id);
      }));
      this.#files = files;
    })();
    return this.#starting;
  }

  #id(key) {
    return this.#where.get(key) ?? hash(key);
  }

  /** Is this address that page? A PDF can have been in several places. */
  same(key, page) {
    return !!key && this.#id(key) == page.id;
  }

  /** The address a page is listed under. */
  known(key) {
    return key && (this.#pages.get(this.#id(key))?.key ?? key);
  }

  /** Is there anything for this address? Cheap enough for every page load. */
  has(key) {
    const id = this.#id(key);
    const page = this.#pages.get(id);
    return page ? !!(page.marks.length || page.note.trim()) : !!this.#files?.has(id);
  }

  async #read(id, path) {
    try {
      const j = JSON.parse(await IOUtils.readUTF8(path));
      const key = pageKey(j.url);
      if (!key) {
        return null;
      }
      const pdf = j.pdf ? { pdf: true, pages: Number(j.pages) || 0, was: (Array.isArray(j.was) ? j.was : []).map(pageKey).filter(Boolean) } : {};
      for (const k of pdf.pdf ? [key, ...pdf.was] : []) {
        this.#where.has(k) || this.#where.set(k, id);
      }
      return { ...pdf, id, key, url: String(j.url), title: String(j.title || key), site: siteOf(key), note: String(j.note ?? ""), marks: cleanMarks(j.marks), created: Number(j.created) || Date.now(), modified: Number(j.modified) || Date.now(), path };
    } catch (e) {
      console.error("Komodo: could not read", path, e);
      return null;
    }
  }

  /** The page for an address, made up on the spot if there's nothing yet. */
  async get(key, title = "") {
    title = clean(title);
    await this.start();
    const page = await this.#open(this.#id(key), key, title);
    if (title && (page.title == page.key || !page.modified)) {
      page.title = title;
      page.named = Date.now();
    }
    return page;
  }

  /**
   * The tab got another title. Sites that change pages by themselves are often
   * late with it, so a note from the first moments can have the last page's.
   */
  retitle(key, title) {
    const page = this.#pages.get(this.#id(key));
    title = clean(title);
    if (!page || page.pdf || !title || title == page.title || !(Date.now() - page.named < 20000)) {
      return;
    }
    page.title = title;
    if (page.modified) {
      page.stale ??= page.path;
      page.path = null;
      this.#touch(page);
      this.#tell({ key: page.key, page, source: null, marks: false });
    }
  }

  /** The marks on a PDF, without saying that it's here now. */
  async marksOn(about) {
    await this.start();
    const id = hash(`pdf:${about.id}`);
    return this.#pages.has(id) || this.#files.has(id) ? (await this.#open(id, "", "")).marks : [];
  }

  /**
   * The page for a PDF. about: {id, pages}, from the viewer. Notes that were
   * typed about its address before the pen worked on PDFs come along.
   */
  pdf(key, about, title = "") {
    // One at a time: a tab can ask twice while the first is still being read.
    return (this.#finding = this.#finding.catch(() => {}).then(() => this.#pdf(key, about, title)));
  }

  async #pdf(key, about, title) {
    await this.start();
    const id = hash(`pdf:${about.id}`);
    const old = hash(key);
    const typed = this.#pages.has(old) || this.#files.has(old) ? await this.#open(old, key, title) : null;
    let page = this.#pages.has(id) || this.#files.has(id) ? await this.#open(id, key, title) : null;
    if (typed && typed != page) {
      this.#pages.delete(old);
      this.#files.delete(old);
      clearTimeout(typed.timer);
      const { note, path } = typed;
      if (!page) {
        page = Object.assign(typed, { id, path: null });
        this.#pages.set(id, page);
      } else if (note.trim()) {
        page.note = [page.note, note].filter(s => s.trim()).join("\n\n");
        this.changed(page);
      }
      if (path) {
        page.stale = path;
        this.#touch(page);
      }
    }
    page ??= await this.#open(id, key, title);
    this.#where.set(key, id);
    page.pdf = true;
    page.pages = Number(about.pages) || 0;
    page.was ??= [];
    if (page.key != key) {
      page.was = [...new Set([page.key, ...page.was])].filter(k => k != key).slice(0, 12);
      page.key = page.url = key;
      page.site = siteOf(key);
      page.modified && this.#touch(page);
    }
    if (title && title != page.title) {
      page.title = title; // usually the name of the file
      page.modified && this.#touch(page);
    }
    return page;
  }

  /** Writes a page again without counting it as changed. */
  #touch(page) {
    clearTimeout(page.timer);
    page.dirty = true;
    page.timer = setTimeout(() => this.#save(page), SAVE_AFTER);
  }

  async #open(id, key, title) {
    if (!this.#pages.has(id)) {
      const path = this.#files.get(id);
      const page = path && (await this.#read(id, path));
      if (path && !page) {
        // Damaged: keep it, and start another one next to it.
        await IOUtils.move(path, `${path}.damaged`).catch(() => {});
        this.#files.delete(id);
      }
      this.#pages.has(id) || this.#pages.set(id, page || { id, key, url: key, title: title || key, site: key && siteOf(key), note: "", marks: [], created: Date.now(), modified: 0, path: null });
    }
    return this.#pages.get(id);
  }

  /** Call after changing a page. source: who did it, so they don't hear their own echo. */
  changed(page, source = null, marks = false) {
    page.modified = Date.now();
    clearTimeout(page.timer);
    page.dirty = true;
    page.timer = setTimeout(() => this.#save(page), SAVE_AFTER);
    this.#tell({ key: page.key, page, source, marks });
  }

  setMarks(page, marks, source) {
    page.marks = cleanMarks(marks);
    this.changed(page, source, true);
  }

  setNote(page, text, source) {
    page.note = text;
    this.changed(page, source);
  }

  #save(page) {
    clearTimeout(page.timer);
    this.#queue = this.#queue.then(async () => {
      if (!page.dirty) {
        return;
      }
      page.dirty = false;
      try {
        if (!page.marks.length && !page.note.trim()) {
          for (const path of [page.path, page.stale].filter(Boolean)) {
            await IOUtils.remove(path, { ignoreAbsent: true });
          }
          this.#files.delete(page.id);
          page.path = page.stale = null;
          return;
        }
        if (!page.path) {
          const dir = PathUtils.join(this.folder, safeName(page.site.replace(/:/g, " ")) || "Website");
          await IOUtils.makeDirectory(dir, { createAncestors: true });
          page.path = PathUtils.join(dir, `${safeName(page.title).slice(0, 60).trim() || "Page"} ${page.id}.json`);
        }
        const { url, title, note, created, modified, marks, pdf, pages, was } = page;
        const text = `${JSON.stringify({ v: 1, about: `Your note and pen marks on a ${pdf ? "PDF" : "web page"}, kept by Komodo`, url, title, ...(pdf ? { pdf, pages, was } : {}), note, created, modified, marks: packMarks(marks) })}\n`;
        await IOUtils.writeUTF8(page.path, text, { tmpPath: `${page.path}.tmp` });
        this.#files.set(page.id, page.path);
        if (page.stale) {
          await IOUtils.remove(page.stale, { ignoreAbsent: true });
          page.stale = null;
        }
        page.fails = 0;
      } catch (e) {
        console.error("Komodo: could not save a page's notes", e);
        page.dirty = true;
        page.fails = (page.fails ?? 0) + 1;
        page.timer = setTimeout(() => this.#save(page), Math.min(60000, 2000 * page.fails));
        page.fails == 3 && this.#tell({ key: page.key, page, error: "Can't save your notes on this page yet. They're still here and I'll keep trying. Check that your Komodo folder is reachable." });
      }
    });
    return this.#queue;
  }

  async flush() {
    for (const page of this.#pages.values()) {
      page.dirty && this.#save(page);
    }
    await this.#queue;
  }

  /** Every page with something on it, newest first. */
  async all() {
    await this.start();
    const todo = [...this.#files].filter(([id]) => !this.#pages.has(id));
    for (let i = 0; i < todo.length; i += 60) {
      await Promise.all(todo.slice(i, i + 60).map(async ([id, path]) => {
        const page = await this.#read(id, path);
        page && !this.#pages.has(id) && this.#pages.set(id, page);
      }));
    }
    return [...this.#pages.values()].filter(p => p.marks.length || p.note.trim()).sort((a, b) => b.modified - a.modified);
  }

  /** Ticks a task in a page's note. False if it isn't there any more. */
  async tick(key, line, on) {
    const page = await this.get(key);
    const lines = page.note.split("\n");
    const next = lines[line]?.replace(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)\[[ xX]\]/, `$1[${on ? "x" : " "}]`);
    if (next == null || !parseNote(page.note).tasks.some(t => t.line == line)) {
      return false;
    }
    lines[line] = next;
    this.setNote(page, lines.join("\n"), null);
    return true;
  }

  /** Takes the marks off a page, and the note too if all. Returns a function that puts it back. */
  clear(page, all) {
    const { marks } = page;
    const note = all ? page.note : "";
    page.marks = [];
    page.note = all ? "" : page.note;
    this.changed(page, null, true);
    return () => {
      page.marks = [...marks, ...page.marks];
      page.note = [note, page.note].filter(s => s.trim()).join("\n\n");
      this.changed(page, null, true);
    };
  }

  /** For search, the graph and SQL. */
  async parsed() {
    return (await this.all()).map(p => {
      if (p.parsedFrom != p.note) {
        p.parsed = parseNote(p.note);
        p.parsedFrom = p.note;
      }
      const { day, time } = stamp(new Date(p.modified));
      return { ...p.parsed, page: p, when: `${day} ${time}`, words: quotes(p.marks) };
    });
  }

  async search(query, limit = 30) {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) {
      return [];
    }
    const tag = words.length == 1 && words[0][0] == "#" ? words[0].slice(1) : null;
    return (await this.parsed()).filter(x => {
      if (tag) {
        return x.tags.some(t => t.toLowerCase() == tag || t.toLowerCase().startsWith(`${tag}/`));
      }
      x.hay = `${x.page.title}\n${x.page.site}\n${x.page.note}\n${x.words.join("\n")}`.toLowerCase();
      return words.every(w => x.hay.includes(w));
    }).slice(0, limit).map(x => {
      const line = [x.page.note, ...x.words].join("\n").split("\n").find(l => l.toLowerCase().includes(words[0]));
      return { page: x.page, snippet: (line ?? "").trim().slice(0, 120) };
    });
  }
}

/** The words that marks are on, to show in a list. */
export function quotes(marks) {
  return marks.filter(m => ["words", "block", "link"].includes(m.mode)).map(label).filter(s => s != PICTURE);
}

const PICTURE = "On a picture";
const said = p => p.key.replace(/\uFFFC\S*/g, " ").replace(/\s+/g, " ").replace(/^[\s,;:.]+|[\s,;:]+$/g, "");

/** What a mark is on, in a few words. */
export function label(m) {
  if (m.kind == "pdf") {
    const [a = "", b = ""] = m.said;
    return m.mode == "page" ? "Drawing" : m.mode == "pin" ? `Written next to “${a}”` : [a, b].filter(Boolean).join(" → ");
  }
  switch (m.mode) {
    case "page":
      return "Drawing";
    case "pin":
    case "side":
      return said(m.parts[0]) ? `Written next to “${said(m.parts[0])}”` : "Written next to a picture";
    default:
      return m.parts.map(said).filter(Boolean).join(" → ") || PICTURE;
  }
}

/** The order marks are listed in, as places in the list. A PDF's go by page, then from the top. */
export function inOrder(marks) {
  const top = m => Math.min(...m.strokes.map(s => s.p[1]));
  const all = marks.map((_, i) => i);
  return marks[0]?.kind == "pdf" ? all.sort((i, j) => marks[i].page - marks[j].page || top(marks[i]) - top(marks[j])) : all;
}

/** The address of a page inside a PDF, for a link in Markdown. */
export const pdfLink = (key, n) => `${key.replace(/\(/g, "%28").replace(/\)/g, "%29")}#page=${n}`;

export const KomodoSites = new Sites();
