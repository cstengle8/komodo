/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const { KomodoVault: Vault, safeName, stamp } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
import { ask, button, debounce, fail, h, icon, menu, openLink, pickFile, plain, toast } from "./ui.mjs";
import { render } from "./markdown.mjs";

const pref = "komodo.notes.open";
const dirOf = rel => rel.slice(0, Math.max(0, rel.lastIndexOf("/")));
const titleOf = rel => rel.slice(rel.lastIndexOf("/") + 1).replace(/\.md$/i, "");

export class NotesView {
  rel = null;
  editing = false;
  back = [];
  opened = new Set(JSON.parse(Services.prefs.getStringPref(pref, "[]")));
  id = {}; // marks our own edits

  constructor() {
    this.query = h("input", { type: "search", placeholder: "Search notes", "aria-label": "Search notes", spellcheck: false,
      oninput: debounce(() => this.list(), 140),
      onkeydown: e => {
        if (e.key == "Enter" && this.query.value.trim()) {
          this.first ? this.open(this.first) : this.create(this.query.value);
        } else if (e.key == "ArrowDown") {
          this.items.querySelector("button")?.focus();
          e.preventDefault();
        }
      } });
    this.items = h("div", { class: "items", onkeydown: e => this.arrows(e) });
    this.side = h("section", { class: "side" },
      h("div", { class: "tools" },
        h("div", { class: "field" }, icon("search"), this.query),
        button("today", "Today's note", () => this.today()),
        button("plus", "New note (Ctrl+N)", () => this.create()),
        button("more", "More", e => this.folderMenu(e.currentTarget))),
      this.items);

    this.title = h("input", { class: "title", type: "text", "aria-label": "Title", spellcheck: false,
      onkeydown: e => {
        if (e.key == "Enter") {
          e.preventDefault();
          this.editing ? this.area.focus() : this.title.blur();
        } else if (e.key == "Escape") {
          this.title.value = titleOf(this.rel);
          this.title.blur();
        }
      },
      onchange: () => this.retitle() });
    this.where = h("div", { class: "where" });
    this.flip = button("edit", "Edit (Ctrl+E)", () => this.setEditing(!this.editing));
    this.area = h("textarea", { "aria-label": "Note", spellcheck: Services.prefs.getBoolPref("komodo.notes.spellcheck", false),
      oninput: () => { this.push(); this.suggest(); },
      onkeydown: e => this.key(e),
      onpaste: e => this.paste(e),
      onblur: () => setTimeout(() => this.hints.remove(), 150) });
    this.hints = h("div", { class: "menu hints", role: "listbox" });
    this.page = h("article", { class: "page", onclick: e => this.click(e), onauxclick: e => this.click(e),
      onkeydown: e => e.key == "Enter" && e.target.localName == "a" && this.click(e),
      ondblclick: e => !e.target.closest("a, input, pre, math") && this.readable && this.setEditing(true) });
    this.refs = h("footer", { class: "refs", onclick: e => this.click(e) });
    this.scroll = h("div", { class: "scroll", tabindex: "-1" }, this.page, this.refs);
    this.main = h("section", { class: "main" },
      h("div", { class: "tools" },
        button("back", "Back to the list", () => this.goBack(), { class: "ib back" }),
        h("div", { class: "head" }, this.title, this.where),
        this.flip,
        button("more", "More", e => this.noteMenu(e.currentTarget))),
      h("div", { class: "body" }, this.area, this.scroll));
    this.empty = h("section", { class: "main blank" }, h("p", {}, "Pick a note, or press Ctrl+N for a new one."));
    this.el = h("div", { class: "split notes" }, this.side, this.empty);
    addEventListener("keydown", e => this.el.isConnected && !document.querySelector("dialog[open]") && this.shortcut(e));

    Vault.listen(e => this.heard(e));
    addEventListener("focus", () => this.el.isConnected && Vault.scan().catch(fail));
    addEventListener("pagehide", () => Vault.flush());
    this.ready = Vault.scan().then(() => {
      const last = Services.prefs.getStringPref("komodo.notes.last", "");
      this.list();
      if (last && innerWidth > 760 && Vault.notes().some(n => n.rel == last)) {
        this.open(last, { quiet: true });
      }
    }).catch(e => {
      this.items.replaceChildren(h("p", { class: "hint" }, `Couldn't open the notes folder (${Vault.root}). ${plain(e)}`),
        h("button", { type: "button", class: "solid", onclick: () => this.pickFolder() }, "Choose a folder…"));
    });
    // Notes can change while the sidebar just sits there.
    setInterval(() => !document.hidden && this.el.isConnected && Vault.scan().catch(() => {}), 20000);
  }

  shown() {
    if (this.main.isConnected && this.editing) {
      this.area.focus();
    } else if (!this.rel) {
      this.query.focus();
    }
  }

  async go({ note }) {
    await this.ready;
    if (note) {
      this.open(note);
    }
  }

  heard(e) {
    if (e.type == "list" || e.type == "root") {
      if (e.type == "root") {
        this.close();
      }
      this.list();
    } else if (e.type == "error") {
      toast(e.message, null, { error: true });
    } else if (e.type == "gone" && e.rel == this.rel) {
      this.close();
    } else if (e.type == "moved" && e.from == this.rel) {
      this.rel = e.to;
      this.head();
    } else if (e.type == "text" && e.rel == this.rel && e.source != this.id) {
      this.reload();
    }
  }

  // ---- The list ----

  async list() {
    const q = this.query.value.trim();
    const turn = (this.turn = {});
    const out = [];
    this.first = null;
    if (q == "#") {
      const tags = await Vault.tags();
      for (const [tag, n] of tags) {
        out.push(this.row(`#${tag}`, "", () => { this.query.value = `#${tag}`; this.list(); }, n));
      }
      if (!tags.length) {
        out.push(h("p", { class: "hint" }, "No tags yet. Write #anything in a note to make one."));
      }
    } else if (q) {
      const hits = await Vault.search(q);
      this.first = hits[0]?.rel ?? null;
      for (const f of hits) {
        out.push(this.row(f.title, f.snippet || f.dir, () => this.open(f.rel), null, f.rel));
      }
      if (!q.startsWith("#") && !hits.some(f => f.title.toLowerCase() == q.toLowerCase())) {
        out.push(h("button", { type: "button", class: "item make", onclick: () => this.create(q) }, h("span", { class: "name" }, `Make a note called “${q}”`)));
      }
    } else {
      out.push(...this.tree());
    }
    if (turn == this.turn) {
      const at = this.items.scrollTop;
      this.items.replaceChildren(...out);
      this.items.scrollTop = q ? 0 : at;
      this.mark();
    }
  }

  row(name, sub, run, count = null, rel = null) {
    return h("button", { type: "button", class: "item", onclick: run, data: rel ? { rel } : {},
      oncontextmenu: rel ? e => { e.preventDefault(); this.noteMenu(null, rel, { x: e.clientX, y: e.clientY }); } : null },
      h("span", { class: "name" }, name), count != null && h("span", { class: "count" }, String(count)), sub && h("span", { class: "sub" }, sub));
  }

  tree() {
    const notes = Vault.notes();
    if (!notes.length) {
      return [h("div", { class: "welcome" },
        h("h2", {}, "Notes"),
        h("p", {}, "Plain Markdown files in a folder on your computer. [[Links]], #tags, tasks and LaTeX all work."),
        h("p", {}, "Have an Obsidian vault? Open that folder and use both."),
        h("div", { class: "row" },
          h("button", { type: "button", class: "solid", onclick: () => this.create() }, "New note"),
          h("button", { type: "button", onclick: () => this.pickFolder() }, "Open a folder…")),
        h("p", { class: "hint" }, Vault.root))];
    }
    const out = [];
    const recent = [...notes].sort((a, b) => b.mtime - a.mtime).slice(0, 4);
    if (notes.length > 8) {
      out.push(h("div", { class: "group" }, "Recent"), ...recent.map(f => this.row(f.title, "", () => this.open(f.rel), null, f.rel)), h("div", { class: "group" }, "All notes"));
    }
    const root = { dirs: new Map(), notes: [], n: 0 };
    for (const f of notes) {
      let at = root;
      for (const part of f.dir ? f.dir.split("/") : []) {
        if (!at.dirs.has(part)) {
          at.dirs.set(part, { dirs: new Map(), notes: [], n: 0 });
        }
        at = at.dirs.get(part);
        at.n++;
      }
      at.notes.push(f);
    }
    const sort = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
    const walk = (node, path, depth) => {
      for (const name of [...node.dirs.keys()].sort(sort)) {
        const p = path ? `${path}/${name}` : name;
        const open = this.opened.has(p);
        const b = h("button", { type: "button", class: "item folder", "aria-expanded": String(open), onclick: () => this.fold(p) },
          icon("chevron"), h("span", { class: "name" }, name), h("span", { class: "count" }, String(node.dirs.get(name).n)));
        b.style.setProperty("--depth", depth);
        out.push(b);
        if (open) {
          walk(node.dirs.get(name), p, depth + 1);
        }
      }
      for (const f of node.notes.sort((a, b) => sort(a.title, b.title))) {
        const b = this.row(f.title, "", () => this.open(f.rel), null, f.rel);
        b.style.setProperty("--depth", depth);
        out.push(b);
      }
    };
    walk(root, "", 0);
    return out;
  }

  fold(path) {
    this.opened.has(path) ? this.opened.delete(path) : this.opened.add(path);
    Services.prefs.setStringPref(pref, JSON.stringify([...this.opened].slice(-200)));
    const i = [...this.items.children].indexOf(document.activeElement);
    this.list().then(() => this.items.children[i]?.focus());
  }

  arrows(e) {
    if (e.key == "ArrowDown" || e.key == "ArrowUp") {
      const all = [...this.items.querySelectorAll("button")];
      const i = all.indexOf(document.activeElement) + (e.key == "ArrowDown" ? 1 : -1);
      (all[i] ?? this.query).focus();
      e.preventDefault();
    } else if ((e.key == "ArrowRight" || e.key == "ArrowLeft") && document.activeElement.classList.contains("folder")) {
      if ((document.activeElement.getAttribute("aria-expanded") == "true") != (e.key == "ArrowRight")) {
        document.activeElement.click();
      }
    }
  }

  mark() {
    for (const b of this.items.querySelectorAll("[data-rel]")) {
      b.classList.toggle("on", b.dataset.rel == this.rel);
    }
  }

  // ---- One note ----

  /** follow: came here through a link, so Back returns to where it was. */
  async open(rel, { heading = "", quiet = false, edit = null, follow = false } = {}) {
    try {
      const doc = await Vault.open(rel);
      if (this.rel && this.rel != rel) {
        Vault.save(this.rel);
      }
      if (follow && this.rel && this.rel != rel) {
        this.back.push({ rel: this.rel, top: this.scroll.scrollTop });
      } else if (!follow) {
        this.back = [];
      }
      this.rel = rel;
      this.readable = !doc.readonly;
      this.area.value = doc.text;
      this.area.readOnly = doc.readonly;
      this.area.setSelectionRange(0, 0);
      this.area.scrollTop = this.scroll.scrollTop = 0;
      this.head();
      this.main.isConnected || this.empty.replaceWith(this.main);
      this.el.classList.add("has-note");
      Services.prefs.setStringPref("komodo.notes.last", rel);
      this.main.classList.toggle("followed", !!this.back.length);
      this.setEditing(edit ?? (this.readable && !doc.text.trim()), !quiet);
      this.mark();
      if (doc.readonly) {
        toast("This file isn't plain UTF-8 text, so it's read-only here.");
      }
      if (heading) {
        const want = heading.trim().toLowerCase();
        [...this.page.querySelectorAll("h1,h2,h3,h4,h5,h6")].find(x => x.textContent.trim().toLowerCase() == want)?.scrollIntoView();
      }
    } catch (e) {
      fail(e);
    }
  }

  head() {
    this.title.value = titleOf(this.rel);
    this.title.readOnly = !this.readable;
    this.where.textContent = dirOf(this.rel).replaceAll("/", " / ");
  }

  close() {
    this.rel = null;
    this.back = [];
    this.main.isConnected && this.main.replaceWith(this.empty);
    this.el.classList.remove("has-note");
    this.mark();
  }

  async goBack() {
    Vault.save(this.rel);
    const last = this.back.pop();
    if (last) {
      const rest = this.back;
      await this.open(last.rel);
      this.back = rest;
      this.scroll.scrollTop = last.top;
    } else {
      this.close();
      this.query.focus();
    }
  }

  async reload() {
    const doc = await Vault.open(this.rel);
    if (this.area.value != doc.text) {
      const { selectionStart: s, scrollTop } = this.area;
      this.area.value = doc.text;
      this.area.setSelectionRange(s, s);
      this.area.scrollTop = scrollTop;
    }
    this.draw();
  }

  setEditing(on, focus = true) {
    this.editing = on && this.readable;
    this.main.classList.toggle("editing", this.editing);
    this.flip.replaceChildren(icon(this.editing ? "read" : "edit"));
    this.flip.title = this.editing ? "Read (Ctrl+E)" : "Edit (Ctrl+E)";
    this.flip.setAttribute("aria-label", this.flip.title);
    this.flip.disabled = !this.readable;
    this.draw();
    if (focus) {
      (this.editing ? this.area : this.scroll).focus({ preventScroll: true });
    }
  }

  push() {
    Vault.edit(this.rel, this.area.value, this.id);
    if (innerWidth > 1100) {
      this.redraw();
    }
  }

  redraw = debounce(() => this.draw(), 160);

  draw() {
    const rel = this.rel;
    if (!rel) {
      return;
    }
    const host = {
      exists: t => !!Vault.resolve(t, rel),
      picture: t => {
        const r = Vault.resolve(t, rel);
        return r && !/\.md$/i.test(r) ? PathUtils.toFileURI(Vault.path(r)) : null;
      },
      embed: async t => {
        const r = Vault.resolve(t, rel);
        if (!r || r == rel) {
          throw new Error("missing");
        }
        return { text: (await Vault.open(r)).text, title: titleOf(r) };
      },
    };
    const top = this.scroll.scrollTop;
    try {
      this.page.replaceChildren(render(this.area.value, host));
    } catch (e) {
      console.error(e);
      this.page.replaceChildren(h("pre", {}, this.area.value));
    }
    if (!this.area.value.trim()) {
      this.page.append(h("p", { class: "hint" }, "Empty note. Double-click to write."));
    }
    this.scroll.scrollTop = top;
    this.backlinks(rel);
  }

  async backlinks(rel) {
    const list = await Vault.backlinks(rel);
    if (rel != this.rel) {
      return;
    }
    this.refs.replaceChildren(...(list.length
      ? [h("h2", {}, list.length == 1 ? "1 note links here" : `${list.length} notes link here`),
         ...list.slice(0, 100).map(b => h("a", { class: "ref", role: "link", tabindex: "0", data: { rel: b.rel } }, h("b", {}, b.title), h("span", {}, b.snippet)))]
      : []));
  }

  async click(e) {
    const box = e.target.closest("input[type=checkbox]");
    if (box?.dataset.line) {
      this.tick(Number(box.dataset.line), box.checked);
      return;
    }
    const a = e.target.closest("a");
    if (!a || e.button == 2) {
      return;
    }
    e.preventDefault();
    const { rel, note, tag, url } = a.dataset;
    if (rel) {
      this.open(rel, { follow: true });
    } else if (tag) {
      this.query.value = `#${tag}`;
      if (innerWidth <= 760) {
        this.close();
      }
      this.list();
    } else if (note) {
      const [target, heading = ""] = note.split("#");
      const to = Vault.resolve(note, this.rel);
      if (to && /\.md$/i.test(to)) {
        this.open(to, { heading, follow: true });
      } else if (!to) {
        this.create(target.slice(target.lastIndexOf("/") + 1), dirOf(this.rel));
      }
    } else if (url) {
      if (/^(https?|mailto):/i.test(url)) {
        openLink(url, e);
      } else {
        let t = url;
        try { t = decodeURIComponent(url); } catch {}
        const to = Vault.resolve(t, this.rel);
        to && /\.md$/i.test(to) ? this.open(to, { follow: true }) : toast("That link doesn't lead to a note or a web page.");
      }
    }
  }

  tick(line, on) {
    const lines = this.area.value.split("\n");
    const next = lines[line]?.replace(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)\[[ xX]\]/, `$1[${on ? "x" : " "}]`);
    if (next != null && next != lines[line]) {
      lines[line] = next;
      this.area.value = lines.join("\n");
      Vault.edit(this.rel, this.area.value, this.id);
    }
    this.draw();
  }

  // ---- Typing ----

  insert(text, from = this.area.selectionStart, to = this.area.selectionEnd) {
    this.area.setSelectionRange(from, to);
    // Keeps the box's own undo history, unlike setting its value.
    document.execCommand("insertText", false, text);
  }

  wrap(mark, end = mark) {
    const { selectionStart: s, selectionEnd: e, value } = this.area;
    const sel = value.slice(s, e);
    if (sel.startsWith(mark) && sel.endsWith(end) && sel.length >= mark.length + end.length) {
      this.insert(sel.slice(mark.length, sel.length - end.length));
      this.area.setSelectionRange(s, e - mark.length - end.length);
    } else {
      this.insert(mark + sel + end);
      this.area.setSelectionRange(s + mark.length, s + mark.length + sel.length);
    }
  }

  key(e) {
    if (this.hints.isConnected) {
      const all = [...this.hints.children];
      const i = all.findIndex(x => x.classList.contains("on"));
      if (e.key == "ArrowDown" || e.key == "ArrowUp") {
        all[i]?.classList.remove("on");
        const n = all[(i + (e.key == "ArrowDown" ? 1 : -1) + all.length) % all.length];
        n.classList.add("on");
        n.scrollIntoView({ block: "nearest" });
        e.preventDefault();
        return;
      }
      if (e.key == "Enter" || e.key == "Tab") {
        all[Math.max(0, i)].dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
        e.preventDefault();
        return;
      }
      if (e.key == "Escape") {
        this.hints.remove();
        e.stopPropagation();
        return;
      }
    }
    const a = this.area;
    const { selectionStart: s, selectionEnd: end, value } = a;
    const start = value.lastIndexOf("\n", s - 1) + 1;
    const line = value.slice(start, s);
    if (e.ctrlKey && !e.altKey && !e.shiftKey && "bik".includes(e.key)) {
      e.key == "k" ? this.wrap("[", "]()") : this.wrap(e.key == "b" ? "**" : "*");
      e.preventDefault();
    } else if (e.key == "Enter" && !e.shiftKey && !e.ctrlKey && s == end) {
      const m = /^(\s*(?:>\s?)*)([-*+]|(\d+)([.)]))(\s+)(\[[ xX]\]\s+)?/.exec(line);
      if (m) {
        e.preventDefault();
        if (line == m[0] && value.slice(s).split("\n")[0].trim() == "") {
          a.setSelectionRange(start, s); // an empty bullet ends the list
          document.execCommand("delete");
        } else {
          this.insert(`\n${m[1]}${m[3] ? Number(m[3]) + 1 + m[4] : m[2]}${m[5]}${m[6] ? "[ ] " : ""}`);
        }
      }
    } else if (e.key == "Tab" && !e.ctrlKey && !e.altKey) {
      const to = Math.max(end, start);
      const block = value.slice(start, to);
      if (/^\s*([-*+]|\d+[.)])\s/.test(line + value.slice(s).split("\n")[0]) || block.includes("\n")) {
        const lineEnd = value.indexOf("\n", to) < 0 ? value.length : value.indexOf("\n", to);
        const old = value.slice(start, lineEnd);
        const next = old.split("\n").map(l => (e.shiftKey ? l.replace(/^(\t| {1,4})/, "") : `\t${l}`)).join("\n");
        this.insert(next, start, lineEnd);
        if (s == end) {
          const p = Math.max(start, s + next.length - old.length);
          a.setSelectionRange(p, p);
        } else {
          a.setSelectionRange(start, start + next.length);
        }
        e.preventDefault();
      } else if (!e.shiftKey) {
        this.insert("\t");
        e.preventDefault();
      }
    }
  }

  async paste(e) {
    const data = e.clipboardData;
    const file = [...data.files].find(f => f.type.startsWith("image/"));
    if (file && !data.types.includes("text/plain")) {
      e.preventDefault();
      try {
        const ext = { "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[file.type] ?? "png";
        const name = await Vault.addPicture(new Uint8Array(await file.arrayBuffer()), ext, this.rel);
        this.area.focus();
        this.insert(`![[${name}]]`);
      } catch (err) {
        fail(err);
      }
      return;
    }
    const text = data.getData("text/plain").trim();
    const { selectionStart: s, selectionEnd: end, value } = this.area;
    if (s != end && /^https?:\/\/\S+$/.test(text) && !value.slice(s, end).includes("\n")) {
      e.preventDefault();
      this.insert(`[${value.slice(s, end)}](${text})`);
    }
  }

  /** Note names while typing [[ */
  suggest() {
    const { selectionStart: s, value } = this.area;
    const m = /\[\[([^[\]\n|#]*)$/.exec(value.slice(Math.max(0, s - 120), s));
    this.hints.remove();
    if (!m) {
      return;
    }
    const q = m[1].toLowerCase();
    const hits = Vault.notes()
      .filter(f => f.title.toLowerCase().includes(q) && f.rel != this.rel)
      .sort((a, b) => b.title.toLowerCase().startsWith(q) - a.title.toLowerCase().startsWith(q) || b.mtime - a.mtime)
      .slice(0, 8);
    if (!hits.length) {
      return;
    }
    const twice = new Set(hits.map(f => f.title).filter((t, i, all) => all.indexOf(t) != i));
    this.hints.replaceChildren(...hits.map((f, i) =>
      h("button", { type: "button", class: i ? null : "on", onpointerdown: e => {
        e.preventDefault();
        e.stopPropagation();
        const at = this.area.selectionStart;
        const name = twice.has(f.title) ? f.rel.replace(/\.md$/i, "") : f.title;
        this.area.focus();
        this.insert(`${name}]]`, at - m[1].length, value.slice(at, at + 2) == "]]" ? at + 2 : at);
        this.hints.remove();
      } }, f.title, f.dir && h("small", {}, f.dir))));
    this.main.querySelector(".body").append(this.hints);
  }

  shortcut(e) {
    if (!e.ctrlKey || e.altKey || e.shiftKey) {
      return;
    }
    if (e.key == "e" && this.rel) {
      this.setEditing(!this.editing);
    } else if (e.key == "n") {
      this.create();
    } else if (e.key == "s") {
      Vault.save(this.rel).then(() => toast("Saved. Notes save themselves as you type, too."));
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  // ---- Making, moving, deleting ----

  async create(title = "", dir = null) {
    try {
      await this.ready;
      const here = dir ?? (this.rel ? dirOf(this.rel) : "");
      const fresh = !title.trim();
      const rel = await Vault.create(title, { dir: here == "Daily" ? "" : here });
      this.query.value = "";
      await this.open(rel, { edit: true });
      if (fresh) {
        this.title.focus();
        this.title.select();
      }
    } catch (e) {
      fail(e);
    }
  }

  async today() {
    try {
      const { day } = stamp();
      const known = Vault.notes().find(f => f.title == day);
      const older = Vault.notes().find(f => /^\d{4}-\d\d-\d\d$/.test(f.title));
      const dir = older ? older.dir : "Daily";
      this.open(known?.rel ?? (await Vault.ensure(`${dir ? `${dir}/` : ""}${day}.md`)));
    } catch (e) {
      fail(e);
    }
  }

  async retitle() {
    const want = safeName(this.title.value);
    if (!want) {
      this.title.value = titleOf(this.rel);
      return;
    }
    await this.move(this.rel, want, dirOf(this.rel));
  }

  async move(rel, title, dir) {
    try {
      const linked = (await Vault.linksTo(rel)).filter(l => l.rel != rel);
      let fixLinks = true;
      if (linked.length) {
        const r = await ask({
          title: `${titleOf(rel) == title ? "Move" : "Rename"} this note?`,
          text: `${linked.length == 1 ? "1 other note links" : `${linked.length} other notes link`} to it.`,
          fields: [{ name: "fix", label: linked.length == 1 ? "Update the link in that note" : "Update the links in those notes", type: "checkbox", value: true }],
          ok: titleOf(rel) == title ? "Move" : "Rename",
        });
        if (!r) {
          this.rel && this.head();
          return;
        }
        fixLinks = r.fix;
      }
      await Vault.rename(rel, title, { dir, fixLinks });
      this.rel && this.reload();
    } catch (e) {
      fail(e);
      this.rel && this.head();
    }
  }

  async remove(rel) {
    try {
      const undo = await Vault.trash(rel);
      if (rel == this.rel) {
        this.close();
      }
      toast(`Deleted “${titleOf(rel)}”`, { label: "Undo", run: () => undo().then(() => this.open(rel)).catch(fail) });
    } catch (e) {
      fail(e);
    }
  }

  noteMenu(anchor, rel = this.rel, at = null) {
    menu(anchor, [
      { label: "Rename…", run: async () => {
        const r = await ask({ title: "Rename note", fields: [{ name: "name", label: "Name", value: titleOf(rel) }], ok: "Rename" });
        r && safeName(r.name) && this.move(rel, safeName(r.name), dirOf(rel));
      } },
      { label: "Move to folder…", run: async () => {
        const dirs = [...new Set(Vault.notes().map(f => f.dir))].sort();
        const r = await ask({ title: "Move note", text: "Pick a folder, or type a new one.", ok: "Move", fields: [
          { name: "dir", label: "Folder", type: "select", value: dirOf(rel), options: [...new Set(["", ...dirs])].map(d => [d, d || "(top level)"]) },
          { name: "fresh", label: "New folder", placeholder: "Optional" }] });
        if (r) {
          this.move(rel, titleOf(rel), r.fresh.trim() ? r.fresh.split(/[\\/]/).map(safeName).filter(Boolean).join("/") : r.dir);
        }
      } },
      { label: "Copy link", run: () => { navigator.clipboard.writeText(`[[${titleOf(rel)}]]`); toast("Copied"); } },
      { label: "Show file", run: async () => (await IOUtils.getFile(Vault.path(rel))).reveal() },
      null,
      { label: "Delete", danger: true, run: () => this.remove(rel) },
    ], at);
  }

  folderMenu(anchor) {
    menu(anchor, [
      { label: "Browse tags", run: () => { this.query.value = "#"; this.list(); } },
      { label: "Check spelling", checked: this.area.spellcheck, run: () => {
        this.area.spellcheck = !this.area.spellcheck;
        Services.prefs.setBoolPref("komodo.notes.spellcheck", this.area.spellcheck);
      } },
      { label: "Close all folders", run: () => { this.opened.clear(); Services.prefs.clearUserPref(pref); this.list(); } },
      null,
      { label: "Show notes folder", run: async () => (await IOUtils.getFile(Vault.root)).launch() },
      { label: "Use another folder or Obsidian vault…", run: () => this.pickFolder() },
    ]);
  }

  async pickFolder() {
    const path = await pickFile({ title: "Choose your notes folder", mode: "folder" });
    if (path) {
      try {
        await Vault.setRoot(path);
        this.list();
      } catch (e) {
        fail(e);
      }
    }
  }
}
