/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Notes: a folder of plain Markdown files, laid out the way Obsidian does it.
 * This owns every read and write, so a half-typed note is saved even if the
 * window it was typed in is gone, and two windows never fight over a file.
 */

import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const SAVE_AFTER = 700;
const MAX_FILES = 20000;
const MAX_DEPTH = 12;
const BIG = 2 * 1024 * 1024;
const PICTURES = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
const FENCES = /^(```|~~~)[\s\S]*?^\1|`[^`\n]+`/gm;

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

class Vault {
  #listeners = new Set();
  #docs = new Map(); // rel -> {text, saved, mtime, crlf, bom, timer, readonly}
  #files = new Map(); // rel -> {rel, title, dir, mtime, size, note}
  #texts = new Map(); // rel -> {mtime, text, links, tags}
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
          } else if (/\.md$/i.test(name) || PICTURES.test(name)) {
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
    this.#docs.delete(rel);
    await this.scan();
    this.#tell({ type: "gone", rel });
    return async () => {
      await IOUtils.makeDirectory(PathUtils.parent(this.path(rel)), { createAncestors: true });
      await IOUtils.move(to, this.path(rel), { noOverwrite: true });
      await this.scan();
    };
  }

  async addPicture(bytes, ext, from) {
    const s = stamp();
    const known = [...this.#files.values()].find(f => /(^|\/)(attachments|assets|images)$/i.test(f.dir));
    const dir = known?.dir ?? "Attachments";
    const rel = await this.#free(dir, `Pasted ${s.day} ${s.file}`, `.${ext}`);
    await IOUtils.makeDirectory(PathUtils.parent(this.path(rel)), { createAncestors: true });
    await IOUtils.write(this.path(rel), bytes, { mode: "create" });
    await this.scan();
    return rel.slice(rel.lastIndexOf("/") + 1);
  }

  // ---- Search, tags, backlinks ----

  /** Reads whatever has changed since the last time. */
  async load() {
    const stale = this.notes().filter(
      f => f.size < BIG && this.#texts.get(f.rel)?.mtime != f.mtime
    );
    for (let i = 0; i < stale.length; i += 60) {
      await Promise.all(
        stale.slice(i, i + 60).map(async f => {
          try {
            const text = this.#docs.get(f.rel)?.text ?? new TextDecoder().decode(await IOUtils.read(this.path(f.rel)));
            const bare = text.replace(FENCES, " ");
            this.#texts.set(f.rel, {
              mtime: f.mtime,
              text,
              lower: text.toLowerCase(),
              links: [...bare.matchAll(/\[\[([^\]\n]+)\]\]/g)].map(m => m[1]),
              tags: [...new Set([...bare.matchAll(/(?:^|[\s(])#([\p{L}_][\p{L}\p{N}_/-]*)/gu)].map(m => m[1]))],
            });
          } catch {}
        })
      );
    }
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
