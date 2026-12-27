/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Notes: a folder of plain Markdown files, laid out the way Obsidian does it.
 * This owns every read and write, so a half-typed note is saved even if the
 * window it was typed in is gone, and two windows never fight over a file.
 */

import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { parseNote } from "chrome://browser/content/komodo/KomodoIndex.sys.mjs";
import { fromJSON, fromSVG, toJSON, toSVG } from "chrome://browser/content/komodo/KomodoInk.sys.mjs";

const SAVE_AFTER = 700;
const MAX_FILES = 20000;
const MAX_DEPTH = 12;
const BIG = 2 * 1024 * 1024;
const PAGES = /\.html?$/i; // ones that run inside a note
const PICTURES = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

export function documentsFolder() {
  for (const key of ["Docs", "Pers", "Home"]) {
    try {
      return Services.dirsvc.get(key, Ci.nsIFile).path;
    } catch {}
  }
  throw new Error("No Documents folder");
}

/** Where Komodo keeps its own things. */
export function komodoFolder() {
  return (
    Services.prefs.getStringPref("komodo.folder", "") ||
    PathUtils.join(documentsFolder(), "Komodo")
  );
}

export function safeName(name) {
  let n = name
    .replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .slice(0, 120)
    .trim();
  if (RESERVED.test(n)) {
    n += " note";
  }
  return n;
}

export function stamp(date = new Date()) {
  const p = n => String(n).padStart(2, "0");
  return {
    day: `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`,
    time: `${p(date.getHours())}:${p(date.getMinutes())}`,
    file: `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`,
  };
}

const missing = e => DOMException.isInstance(e) && e.name == "NotFoundError";
const titleOf = rel => rel.slice(rel.lastIndexOf("/") + 1).replace(/\.md$/i, "");
const dirOf = rel => rel.slice(0, Math.max(0, rel.lastIndexOf("/")));
/** Where the marks on a note are kept. */
export const marksFile = rel => rel.replace(/\.md$/i, ".ink.json");

class Vault {
  #listeners = new Set();
  #docs = new Map(); // rel -> {text, saved, mtime, crlf, bom, timer, readonly}
  #files = new Map(); // rel -> {rel, title, dir, mtime, size, note}
  #texts = new Map(); // rel -> {mtime, text, links, tags}
  #ink = new Map(); // rel of an .ink.svg or .ink.json -> {rel, list, saved, mtime, timer}
  #byName = new Map(); // lower-case title or file name -> [rel]
  #scanning = null;
  #queue = Promise.resolve();
  #root = null;

  constructor() {
    IOUtils.profileBeforeChange.addBlocker("Komodo: saving notes", () =>
      this.flush()
    );
  }

  get root() {
    this.#root ??=
      Services.prefs.getStringPref("komodo.notes.folder", "") ||
      PathUtils.join(komodoFolder(), "Notes");
    return this.#root;
  }

  async setRoot(path) {
    await this.flush();
    Services.prefs.setStringPref("komodo.notes.folder", path);
    this.#root = null;
    this.#docs.clear();
    this.#ink.clear();
    this.#files.clear();
    this.#texts.clear();
    this.#byName.clear();
    await this.scan();
    this.#tell({ type: "root" });
  }

  listen(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #tell(event) {
    for (const fn of [...this.#listeners]) {
      try {
        fn(event);
      } catch (e) {
        // A closed window: forget it.
        this.#listeners.delete(fn);
      }
    }
  }

  path(rel) {
    const parts = rel.split("/").filter(Boolean);
    if (!parts.length || parts.some(p => p == ".." || p == ".")) {
      throw new Error(`Bad note path: ${rel}`);
    }
    return PathUtils.join(this.root, ...parts);
  }

  // ---- The list ----

  scan() {
    this.#scanning ??= this.#scan().finally(() => (this.#scanning = null));
    return this.#scanning;
  }

  async #scan() {
    const root = this.root;
    await IOUtils.makeDirectory(root, { createAncestors: true });
    const files = new Map();
    const walk = async (dir, rel, depth) => {
      let names;
      try {
        names = await IOUtils.getChildren(dir);
      } catch {
        return;
      }
      await Promise.all(
        names.map(async path => {
          const name = PathUtils.filename(path);
          if (name.startsWith(".") || name == "node_modules" || files.size > MAX_FILES) {
            return;
          }
          let info;
          try {
            info = await IOUtils.stat(path);
          } catch {
            return;
          }
          const r = rel ? `${rel}/${name}` : name;
          if (info.type == "directory") {
            if (depth < MAX_DEPTH) {
              await walk(path, r, depth + 1);
            }
          } else if (/\.md$/i.test(name) || PICTURES.test(name) || PAGES.test(name)) {
            files.set(r, {
              rel: r,
              title: titleOf(r),
              dir: rel,
              mtime: info.lastModified,
              size: info.size,
              note: /\.md$/i.test(name),
            });
          }
        })
      );
    };
    await walk(root, "", 0);
    if (root != this.root) {
      return; // the folder was switched meanwhile
    }
    let changed = files.size != this.#files.size;
    for (const [rel, f] of files) {
      changed ||= this.#files.get(rel)?.mtime != f.mtime;
    }
    if (changed) {
      this.#files = files;
      this.#reindex();
    }
    // Pick up edits made by other programs to notes that are open here.
    for (const [rel, doc] of [...this.#docs]) {
      if (doc.text != doc.saved) {
        continue;
      }
      const f = files.get(rel);
      if (!f) {
        this.#docs.delete(rel);
        this.#tell({ type: "gone", rel });
      } else if (f.mtime != doc.mtime) {
        this.#docs.delete(rel);
        try {
          await this.open(rel);
          this.#tell({ type: "text", rel, source: null });
        } catch {}
      }
    }
    for (const [rel, ink] of [...this.#ink]) {
      const f = files.get(rel);
      if (f && ink.mtime && !ink.dirty && f.mtime != ink.mtime) {
        this.#ink.delete(rel);
        await this.loadInk(rel);
        this.#tell({ type: "ink", rel, source: null });
      }
    }
    if (changed) {
      this.#tell({ type: "list" });
    }
  }

  #reindex() {
    this.#byName.clear();
    for (const f of this.#files.values()) {
      const key = f.title.toLowerCase();
      if (!this.#byName.has(key)) {
        this.#byName.set(key, []);
      }
      this.#byName.get(key).push(f.rel);
    }
    for (const list of this.#byName.values()) {
      list.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
    }
    for (const rel of this.#texts.keys()) {
      if (!this.#files.has(rel)) {
        this.#texts.delete(rel);
      }
    }
  }

  notes() {
    return [...this.#files.values()].filter(f => f.note);
  }

  /** The file a [[link]] points at, or null. */
  resolve(target, from = "") {
    const t = target.split(/[#^|]/)[0].trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!t) {
      return from || null;
    }
    const plain = t.replace(/\.md$/i, "").toLowerCase();
    const hits = this.#byName.get(plain.slice(plain.lastIndexOf("/") + 1)) ?? [];
    const fit = hits.filter(r => {
      const p = r.replace(/\.md$/i, "").toLowerCase();
      return p == plain || p.endsWith(`/${plain}`);
    });
    if (fit.length) {
      return fit.find(r => dirOf(r) == dirOf(from)) ?? fit[0];
    }
    // ../pictures/x.png and friends
    const parts = dirOf(from).split("/").filter(Boolean);
    for (const p of t.split("/")) {
      if (p == "..") {
        parts.pop();
      } else if (p != ".") {
        parts.push(p);
      }
    }
    const rel = parts.join("/");
    return [rel, `${rel}.md`].find(r => this.#files.has(r)) ?? null;
  }

  // ---- One note ----

  async open(rel) {
    let doc = this.#docs.get(rel);
    if (doc) {
      return { ...doc, timer: undefined };
    }
    const path = this.path(rel);
    const { lastModified, size } = await IOUtils.stat(path);
    const bytes = await IOUtils.read(path);
    let raw;
    let readonly = size > 8 * BIG;
    try {
      raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      raw = new TextDecoder("windows-1252").decode(bytes);
      readonly = true;
    }
    const bom = raw.startsWith("\ufeff");
    if (bom) {
      raw = raw.slice(1);
    }
    const crlf = /\r\n/.test(raw) && !/[^\r]\n/.test(raw);
    // A lone mix of line endings would come back changed, so leave those be.
    readonly ||= !crlf && raw.includes("\r");
    const text = raw.replace(/\r\n?/g, "\n");
    doc = this.#docs.get(rel) ?? { text, saved: text, mtime: lastModified, crlf, bom, readonly };
    this.#docs.set(rel, doc);
    return { ...doc, timer: undefined };
  }

  /** Called on every keystroke. Saves itself shortly after. */
  edit(rel, text, source) {
    const doc = this.#docs.get(rel);
    if (!doc || doc.readonly || doc.text == text) {
      return;
    }
    doc.text = text;
    clearTimeout(doc.timer);
    doc.timer = setTimeout(() => this.save(rel), SAVE_AFTER);
    this.#tell({ type: "text", rel, source });
  }

  save(rel) {
    const job = this.#queue.then(() => this.#save(rel));
    this.#queue = job.catch(e => {
      console.error("Komodo: could not save", rel, e);
      // Often just a sync or backup program holding the file for a moment.
      const doc = this.#docs.get(rel);
      if (doc) {
        doc.fails = (doc.fails ?? 0) + 1;
        clearTimeout(doc.timer);
        doc.timer = setTimeout(() => this.save(rel), Math.min(60000, 2000 * doc.fails));
        if (doc.fails == 3) {
          this.#tell({ type: "error", rel, message: `Can't save “${titleOf(rel)}” yet. Your text is still here and I'll keep trying. Check that the notes folder is reachable.` });
        }
      }
    });
    return this.#queue;
  }

  async #save(rel) {
    const doc = this.#docs.get(rel);
    if (!doc || doc.text == doc.saved || doc.readonly) {
      return;
    }
    clearTimeout(doc.timer);
    const path = this.path(rel);
    const text = doc.text;
    let now = null;
    try {
      now = (await IOUtils.stat(path)).lastModified;
    } catch (e) {
      if (!missing(e)) {
        throw e;
      }
    }
    if (now !== null && now != doc.mtime) {
      const theirs = new TextDecoder().decode(await IOUtils.read(path)).replace(/\r\n?/g, "\n");
      if (theirs != doc.saved && theirs != text) {
        // Someone else changed it too. Keep both.
        const s = stamp();
        const copy = await this.#free(dirOf(rel), `${titleOf(rel)} (my copy ${s.day} ${s.file})`);
        await this.#write(this.path(copy), text, doc);
        this.#docs.delete(rel);
        await this.open(rel);
        this.#tell({ type: "text", rel, source: null });
        this.#tell({ type: "error", rel, message: `“${titleOf(rel)}” was changed by another program too. Your version is saved next to it as “${titleOf(copy)}”.` });
        await this.scan();
        return;
      }
    }
    await IOUtils.makeDirectory(PathUtils.parent(path), { createAncestors: true });
    await this.#write(path, text, doc);
    const info = await IOUtils.stat(path);
    doc.saved = text;
    doc.mtime = info.lastModified;
    doc.fails = 0;
    const f = this.#files.get(rel);
    if (f) {
      f.mtime = info.lastModified;
      f.size = info.size;
    } else {
      this.#files.set(rel, { rel, title: titleOf(rel), dir: dirOf(rel), mtime: info.lastModified, size: info.size, note: true });
      this.#reindex();
    }
    this.#texts.delete(rel);
    this.#tell({ type: "saved", rel });
  }

  async #write(path, text, { crlf, bom }) {
    const out = (bom ? "\ufeff" : "") + (crlf ? text.replace(/\n/g, "\r\n") : text);
    // Written beside the note, then swapped in, so a crash can't leave half a file.
    const tmpPath = PathUtils.join(PathUtils.parent(path), `.${PathUtils.filename(path)}.tmp`);
    await IOUtils.writeUTF8(path, out, { tmpPath, flush: true });
  }

  async flush() {
    for (const [rel, doc] of this.#docs) {
      if (doc.text != doc.saved) {
        this.save(rel);
      }
    }
    for (const ink of this.#ink.values()) {
      if (ink.dirty) {
        this.#saveInk(ink);
      }
    }
    await this.#queue;
  }

  async #free(dir, title, ext = ".md") {
    for (let i = 0; ; i++) {
      const rel = `${dir ? `${dir}/` : ""}${title}${i ? ` ${i + 1}` : ""}${ext}`;
      if (!(await IOUtils.exists(this.path(rel)))) {
        return rel;
      }
    }
  }

  async create(title, { dir = "", text = "" } = {}) {
    const rel = await this.#free(dir, safeName(title) || "Untitled");
    const path = this.path(rel);
    await IOUtils.makeDirectory(PathUtils.parent(path), { createAncestors: true });
    await IOUtils.writeUTF8(path, text, { mode: "create" });
    await this.scan();
    return rel;
  }

  /** Opens a note by exact path, making it first if it isn't there. */
  async ensure(rel, text = "") {
    const path = this.path(rel);
    if (!(await IOUtils.exists(path))) {
      await IOUtils.makeDirectory(PathUtils.parent(path), { createAncestors: true });
      await IOUtils.writeUTF8(path, text, { mode: "create" });
      await this.scan();
    }
    return rel;
  }

  async append(rel, text) {
    await this.ensure(rel);
    const doc = await this.open(rel);
    if (doc.readonly) {
      throw new Error("That note can't be edited here");
    }
    const gap = !doc.text ? "" : doc.text.endsWith("\n\n") ? "" : doc.text.endsWith("\n") ? "\n" : "\n\n";
    this.edit(rel, doc.text + gap + text, null);
    await this.save(rel);
  }

  /** Notes that would need a [[link]] updated if `rel` were renamed. */
  async linksTo(rel) {
    await this.load();
    const out = [];
    for (const [from, { links }] of this.#texts) {
      const n = links.filter(l => this.resolve(l, from) == rel).length;
      if (n) {
        out.push({ rel: from, count: n });
      }
    }
    return out;
  }

  async rename(rel, title, { fixLinks = true, dir = dirOf(rel) } = {}) {
    const name = safeName(title);
    if (!name || (name == titleOf(rel) && dir == dirOf(rel))) {
      return rel;
    }
    await this.save(rel);
    const linked = fixLinks ? await this.linksTo(rel) : [];
    const old = titleOf(rel);
    const caseOnly = name.toLowerCase() == old.toLowerCase() && dir == dirOf(rel);
    const next = caseOnly ? `${dir ? `${dir}/` : ""}${name}.md` : await this.#free(dir, name);
    await IOUtils.makeDirectory(PathUtils.parent(this.path(next)), { createAncestors: true });
    await IOUtils.move(this.path(rel), this.path(next), { noOverwrite: !caseOnly });
    await this.#moveMarks(rel, next);
    const newTitle = titleOf(next);
    this.#docs.delete(rel);
    for (const { rel: from } of linked) {
      const at = from == rel ? next : from;
      const doc = await this.open(at);
      if (doc.readonly) {
        continue;
      }
      const text = doc.text.replace(/(\[\[)([^\]|#^\n]+)([^\]\n]*\]\])/g, (all, a, target, b) =>
        this.resolve(target, from) == rel
          ? a + (target.includes("/") ? next.replace(/\.md$/i, "") : newTitle) + b
          : all
      );
      this.edit(at, text, null);
      await this.save(at);
    }
    await this.scan();
    this.#tell({ type: "moved", from: rel, to: next });
    return next;
  }

  /** Deleted notes go to .trash inside the notes folder, same as Obsidian. */
  async trash(rel) {
    await this.save(rel);
    const s = stamp();
    const to = PathUtils.join(this.root, ".trash", `${titleOf(rel)} ${s.day} ${s.file}.md`);
    await IOUtils.makeDirectory(PathUtils.parent(to), { createAncestors: true });
    await IOUtils.move(this.path(rel), to);
    const marks = marksFile(rel);
    const marksTo = to.replace(/\.md$/, ".ink.json");
    await this.flush();
    this.#ink.delete(marks);
    const marked = await IOUtils.exists(this.path(marks));
    if (marked) {
      await IOUtils.move(this.path(marks), marksTo);
    }
    this.#docs.delete(rel);
    await this.scan();
    this.#tell({ type: "gone", rel });
    return async () => {
      await IOUtils.makeDirectory(PathUtils.parent(this.path(rel)), { createAncestors: true });
      await IOUtils.move(to, this.path(rel), { noOverwrite: true });
      if (marked) {
        await IOUtils.move(marksTo, this.path(marks), { noOverwrite: true });
      }
      await this.scan();
    };
  }

  /** Where pictures already live, or where they should. */
  #pictures() {
    return [...this.#files.values()].find(f => /(^|\/)(attachments|assets|images)$/i.test(f.dir))?.dir ?? "Attachments";
  }

  // ---- Ink ----
  // Drawings are .ink.svg files among the pictures. Marks on equations, tables
  // and pictures are in "Note.ink.json", next to "Note.md".

  /** The file behind ![[Drawing.ink.svg]], also one that isn't on disk yet. */
  inkRel(target, from) {
    const name = target.slice(target.lastIndexOf("/") + 1);
    return this.resolve(target, from) ?? [...this.#ink.keys()].find(k => k.slice(k.lastIndexOf("/") + 1) == name) ?? null;
  }

  /** {list} if it's loaded, else undefined. A picture that isn't ours has no list. */
  inkAt(rel) {
    return this.#ink.get(rel);
  }

  async loadInk(rel) {
    if (this.#ink.has(rel)) {
      return this.#ink.get(rel);
    }
    const ink = { rel, list: [], mtime: 0, dirty: false };
    try {
      ink.mtime = (await IOUtils.stat(this.path(rel))).lastModified;
      const text = await IOUtils.readUTF8(this.path(rel));
      ink.list = rel.endsWith(".json") ? fromJSON(text) : fromSVG(text);
    } catch (e) {
      if (!missing(e)) {
        console.error("Komodo: could not read", rel, e);
        ink.list = null; // leave a damaged file alone
      } else if (rel.endsWith(".svg")) {
        ink.lost = true;
      }
    }
    if (!this.#ink.has(rel)) {
      this.#ink.set(rel, ink);
    }
    return this.#ink.get(rel);
  }

  newInk() {
    const s = stamp();
    const dir = this.#pictures();
    let rel;
    for (let i = 1; !rel || this.#ink.has(rel) || this.#files.has(rel); i++) {
      rel = `${dir}/Drawing ${s.day} ${s.file}${i > 1 ? ` ${i}` : ""}.ink.svg`;
    }
    this.#ink.set(rel, { rel, list: [], mtime: 0, dirty: false });
    this.inkChanged(rel, null);
    return { rel, name: rel.slice(rel.lastIndexOf("/") + 1) };
  }

  /** Call after changing a list. Saves itself shortly after. */
  inkChanged(rel, source, quiet = false) {
    const ink = this.#ink.get(rel);
    if (!ink?.list) {
      return;
    }
    if (!ink.gone) {
      ink.dirty = true;
      clearTimeout(ink.timer);
      ink.timer = setTimeout(() => this.#saveInk(ink), SAVE_AFTER);
    }
    quiet || this.#tell({ type: "ink", rel, source });
  }

  /** Undo brought it back. */
  keepInk(rel) {
    const ink = this.#ink.get(rel);
    if (ink) {
      ink.gone = false;
    }
  }

  /** A drawing that was taken back, or rubbed out completely. */
  dropInk(rel) {
    const ink = this.#ink.get(rel);
    if (ink) {
      clearTimeout(ink.timer);
      ink.dirty = false;
      ink.gone = true;
      this.#queue = this.#queue.then(() => ink.gone && IOUtils.remove(this.path(rel), { ignoreAbsent: true })).catch(() => {});
    }
  }

  #saveInk(ink) {
    clearTimeout(ink.timer);
    this.#queue = this.#queue.then(async () => {
      if (!ink.dirty || ink.gone || this.#ink.get(ink.rel) != ink) {
        return;
      }
      ink.dirty = false;
      const path = this.path(ink.rel);
      const json = ink.rel.endsWith(".json");
      try {
        if (json && !ink.list.length) {
          await IOUtils.remove(path, { ignoreAbsent: true });
          return;
        }
        await IOUtils.makeDirectory(PathUtils.parent(path), { createAncestors: true });
        await this.#write(path, json ? toJSON(ink.list) : toSVG(ink.list), {});
        ink.mtime = (await IOUtils.stat(path)).lastModified;
        ink.fails = 0;
      } catch (e) {
        console.error("Komodo: could not save ink", ink.rel, e);
        ink.dirty = true;
        ink.fails = (ink.fails ?? 0) + 1;
        ink.timer = setTimeout(() => this.#saveInk(ink), Math.min(60000, 2000 * ink.fails));
        if (ink.fails == 3) {
          this.#tell({ type: "error", rel: ink.rel, message: "Can't save your drawing yet. It's still here and I'll keep trying. Check that the notes folder is reachable." });
        }
        return;
      }
      if (!json) {
        const known = this.#files.has(ink.rel);
        const { size } = await IOUtils.stat(path);
        this.#files.set(ink.rel, { rel: ink.rel, title: titleOf(ink.rel), dir: dirOf(ink.rel), mtime: ink.mtime, size, note: false });
        known || this.#reindex();
      }
    });
    return this.#queue;
  }

  async #moveMarks(from, to) {
    await this.flush();
    const [a, b] = [marksFile(from), marksFile(to)];
    const ink = this.#ink.get(a);
    this.#ink.delete(a);
    this.#ink.delete(b);
    if (ink) {
      ink.rel = b; // the same marks, so anyone drawing right now can carry on
      this.#ink.set(b, ink);
    }
    if (await IOUtils.exists(this.path(a))) {
      await IOUtils.move(this.path(a), this.path(b), { noOverwrite: a.toLowerCase() != b.toLowerCase() });
    }
  }

  async addPicture(bytes, ext, from, name = "Pasted") {
    const s = stamp();
    const dir = this.#pictures();
    const rel = await this.#free(dir, `${name} ${s.day} ${s.file}`, `.${ext}`);
    await IOUtils.makeDirectory(PathUtils.parent(this.path(rel)), { createAncestors: true });
    await IOUtils.write(this.path(rel), bytes, { mode: "create" });
    await this.scan();
    return rel.slice(rel.lastIndexOf("/") + 1);
  }

  /** A file that's in the folder: {rel, title, dir, mtime, size}. */
  info(rel) {
    return this.#files.get(rel) ?? null;
  }

  /** A web page to run in a note. others: [[path from the page, where it is now], ...] */
  async addPage(title, bytes, from, others = []) {
    title = title.replace(/[[\]#^|]/g, " ").replace(/\s+/g, " ").trim() || "Page";
    let dir = this.#pictures();
    if (others.length) {
      // Its files keep their names, so they get a folder to themselves.
      const at = await this.#free(dir, title, "");
      dir = at;
    }
    const rel = await this.#free(dir, title, ".html");
    await IOUtils.makeDirectory(PathUtils.parent(this.path(rel)), { createAncestors: true });
    for (const [name, file] of others) {
      const to = this.path(`${dir}/${name}`);
      await IOUtils.makeDirectory(PathUtils.parent(to), { createAncestors: true });
      await IOUtils.copy(file, to);
    }
    await IOUtils.write(this.path(rel), bytes, { mode: "create" });
    await this.scan();
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    return { rel, insert: this.resolve(name, from) == rel ? name : rel };
  }

  // ---- Search, tags, backlinks ----

  /** Reads whatever has changed since the last time. */
  async load() {
    const stale = this.notes().filter(
      f => {
        const t = this.#texts.get(f.rel);
        return f.size < BIG && (t?.mtime != f.mtime || (this.#docs.get(f.rel)?.text ?? t.text) != t.text);
      }
    );
    for (let i = 0; i < stale.length; i += 60) {
      await Promise.all(
        stale.slice(i, i + 60).map(async f => {
          try {
            const text = this.#docs.get(f.rel)?.text ?? new TextDecoder().decode(await IOUtils.read(this.path(f.rel)));
            this.#texts.set(f.rel, {
              mtime: f.mtime,
              text,
              lower: text.toLowerCase(),
              ...parseNote(text.replace(/\r\n/g, "\n")),
            });
          } catch {}
        })
      );
    }
  }

  /** Every note with what's in it: Map(rel -> {title, dir, modified, links, tags, tasks, props, words, live}). */
  async parsed() {
    await this.load();
    const out = new Map();
    for (const f of this.notes()) {
      const t = this.#texts.get(f.rel);
      if (t) {
        const { day, time } = stamp(new Date(f.mtime));
        out.set(f.rel, { ...t, title: f.title, dir: f.dir, modified: `${day} ${time}` });
      }
    }
    return out;
  }

  /** How to write a link to a note: its title, or its path if two share one. */
  nameFor(rel) {
    const title = titleOf(rel);
    return this.resolve(title) == rel ? title : rel.replace(/\.md$/i, "");
  }

  /** Ticks a task from somewhere else. False if the note no longer has it there. */
  async tick(rel, line, on, source = null) {
    await this.load();
    const task = this.#texts.get(rel)?.tasks.find(t => t.line == line);
    const doc = await this.open(rel);
    const lines = doc.text.split("\n");
    const next = lines[line]?.replace(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)\[[ xX]\]/, `$1[${on ? "x" : " "}]`);
    if (!task || doc.readonly || next == null || !lines[line].includes(task.text)) {
      return false;
    }
    if (next != lines[line]) {
      lines[line] = next;
      this.edit(rel, lines.join("\n"), source);
    }
    return true;
  }

  async search(query, limit = 80) {
    const q = query.trim().toLowerCase();
    if (!q) {
      return [];
    }
    await this.load();
    const words = q.split(/\s+/);
    const hits = [];
    for (const f of this.notes()) {
      const t = this.#texts.get(f.rel);
      const title = f.title.toLowerCase();
      let score = 0;
      let at = -1;
      if (q.startsWith("#") && words.length == 1) {
        const tag = q.slice(1);
        if (!t?.tags.some(x => x.toLowerCase() == tag || x.toLowerCase().startsWith(`${tag}/`))) {
          continue;
        }
        score = 1;
        at = t.lower.indexOf(q);
      } else {
        if (!words.every(w => title.includes(w) || t?.lower.includes(w))) {
          continue;
        }
        at = t ? t.lower.indexOf(q) : -1;
        score =
          (title == q ? 100 : title.startsWith(q) ? 60 : title.includes(q) ? 40 : 0) +
          words.filter(w => title.includes(w)).length * 8 +
          (at >= 0 ? 6 : 0);
        if (at < 0 && t) {
          at = Math.max(...words.map(w => t.lower.indexOf(w)));
        }
      }
      hits.push({ ...f, score, snippet: at >= 0 ? this.#snippet(t.text, at) : "" });
    }
    return hits.sort((a, b) => b.score - a.score || b.mtime - a.mtime).slice(0, limit);
  }

  #snippet(text, at) {
    const from = Math.max(0, at - 36);
    return (from ? "…" : "") + text.slice(from, at + 90).replace(/\s+/g, " ").trim();
  }

  async backlinks(rel) {
    await this.load();
    const out = [];
    for (const [from, t] of this.#texts) {
      if (from == rel) {
        continue;
      }
      const hit = t.links.find(l => this.resolve(l, from) == rel);
      if (hit) {
        out.push({ rel: from, title: titleOf(from), snippet: this.#snippet(t.text, t.text.indexOf(`[[${hit}`)) });
      }
    }
    return out.sort((a, b) => a.title.localeCompare(b.title));
  }

  async tags() {
    await this.load();
    const count = new Map();
    for (const { tags } of this.#texts.values()) {
      for (const t of tags) {
        count.set(t, (count.get(t) ?? 0) + 1);
      }
    }
    return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }

  async picture(rel) {
    if (!PICTURES.test(rel)) {
      return null;
    }
    return PathUtils.toFileURI(this.path(rel));
  }
}

export const KomodoVault = new Vault();
