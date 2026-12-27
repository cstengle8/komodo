/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const { KomodoVault: Vault, safeName, stamp } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
const { KomodoSites: Sites } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoSites.sys.mjs");
const { Komodo } = ChromeUtils.importESModule("chrome://browser/content/komodo/Komodo.sys.mjs");
import { ask, button, debounce, fail, h, icon, menu, openLink, opens, pickFile, plain, toast, topWindow } from "./ui.mjs";
import { render } from "./markdown.mjs";
import { Pen } from "./ink.mjs";
import { height, live, starters } from "./live.mjs";
import { citeInNote, references } from "./papers.mjs";
import { VideoBar, written } from "./video.mjs";
import { addPage, dropped, isPage, pastedPage, resize, Viewers } from "./viewers.mjs";
const { KomodoReminders, when } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoReminders.sys.mjs");
const { KomodoTables } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");

const pref = "komodo.notes.open";
const dirOf = rel => rel.slice(0, Math.max(0, rel.lastIndexOf("/")));
const titleOf = rel => rel.slice(rel.lastIndexOf("/") + 1).replace(/\.md$/i, "");

export class NotesView {
  rel = null;
  editing = false;
  reading = Services.prefs.getBoolPref("komodo.notes.reading", false);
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
          this.editing ? this.ed.focus() : this.title.blur();
        } else if (e.key == "Escape") {
          this.title.value = titleOf(this.rel);
          this.title.blur();
        }
      },
      onchange: () => this.retitle() });
    this.where = h("div", { class: "where" });
    this.flip = button("edit", "Edit (Ctrl+E)", () => this.setEditing(!this.editing, true));
    this.sum = button("math", "Equation (Ctrl+M)", e => menu(e.currentTarget, [
      { label: "In the text  (Ctrl+M)", run: () => this.ed.equation(false) },
      { label: "On its own line  (Ctrl+Shift+M)", run: () => this.ed.equation(true) },
    ]), { class: "ib sum" });
    this.penButton = button("pen", `Draw (${Komodo.penKey})`, () => this.pen.toggle(), { "aria-pressed": "false" });
    this.page = h("article", { class: "page", onclick: e => this.click(e), onauxclick: e => this.click(e),
      onkeydown: e => e.key == "Enter" && e.target.localName == "a" && this.click(e),
      ondblclick: e => !e.target.closest("a, input, pre") && this.readable && this.setEditing(true, true) });
    this.refs = h("details", { class: "refs", onclick: e => this.click(e) });
    this.about = h("div", { class: "about" }); // reminders about this note
    this.scroll = h("div", { class: "scroll", tabindex: "-1" }, this.page);
    this.body = h("div", { class: "body" }, this.scroll);
    this.main = h("section", { class: "main" },
      h("div", { class: "tools" },
        button("back", "Back to the list", () => this.goBack(), { class: "ib back" }),
        h("div", { class: "head" }, this.title, this.where),
        this.penButton,
        this.sum,
        this.flip,
        button("more", "More", e => this.noteMenu(e.currentTarget))),
      (this.video = new VideoBar(() => this.editing && this.main.isConnected)).el, this.body, this.about, this.refs);
    // Pages that run in the note while you're reading it.
    this.viewers = new Viewers({
      scroller: this.scroll,
      spots: () => [...this.page.querySelectorAll(".kd-viewer")].map(el => ({ el, rel: el.dataset.rel, tall: Number(el.dataset.tall), nested: !!el.closest(".embedded") })),
      resize: (rel, nth, tall) => {
        this.ed.sizePage(rel, nth, tall);
        const el = [...this.page.querySelectorAll(".kd-viewer")].filter(e => e.dataset.rel == rel)[nth];
        el && resize(el, tall);
        this.viewers.place();
      },
      remove: (rel, nth) => {
        this.ed.sizePage(rel, nth, null);
        this.draw();
      },
    });
    new ResizeObserver(() => this.viewers.place()).observe(this.page);
    this.pen = new Pen(this);
    this.empty = h("section", { class: "main blank" }, h("p", {}, "Pick a note, or press Ctrl+N for a new one."));
    this.el = h("div", { class: "split notes" }, this.side, this.empty);
    addEventListener("keydown", e => this.el.isConnected && !document.querySelector("dialog[open]") && this.shortcut(e));

    Vault.listen(e => this.heard(e));
    KomodoTables.listen(w => (w == "reminders" || w == "all") && this.rel && this.backlinks(this.rel));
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
    this.video.look();
    this.rel && this.ed && this.placeViewers();
    if (this.main.isConnected && this.editing) {
      this.ed.focus();
    } else if (!this.rel) {
      this.query.focus();
    }
  }

  async go({ note, tag, make }) {
    await this.ready;
    if (note) {
      this.open(note);
    } else if (tag) {
      this.follow({ tag });
    } else if (make) {
      this.create(make);
    }
  }

  heard(e) {
    if (e.type == "list" || e.type == "root") {
      if (e.type == "root") {
        this.close();
      }
      this.list();
      this.rel && this.ed && this.placeViewers();
    } else if (e.type == "ink") {
      this.pen.heard(e);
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
      const [hits, pages] = await Promise.all([Vault.search(q), Sites.search(q).catch(() => [])]);
      this.first = hits[0]?.rel ?? null;
      for (const f of hits) {
        out.push(this.row(f.title, f.snippet || f.dir, () => this.open(f.rel), null, f.rel));
      }
      if (!q.startsWith("#") && !hits.some(f => f.title.toLowerCase() == q.toLowerCase())) {
        out.push(h("button", { type: "button", class: "item make", onclick: () => this.create(q) }, h("span", { class: "name" }, `Make a note called “${q}”`)));
      }
      if (pages.length) {
        out.push(h("div", { class: "group" }, "Web pages"), ...pages.map(({ page, snippet }) => this.row(page.title, snippet || page.site, () => window.komodo.go({ view: "page", key: page.key }))));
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
      const [doc] = await Promise.all([Vault.open(rel), this.editor()]);
      await this.pen.preload(rel, doc.text);
      if (this.rel && this.rel != rel) {
        Vault.save(this.rel);
      }
      if (follow && this.rel && this.rel != rel) {
        this.back.push({ rel: this.rel, top: this.scroll.scrollTop });
      } else if (!follow) {
        this.back = [];
      }
      this.pen.stop();
      this.rel = rel;
      this.readable = !doc.readonly;
      this.pen.load(this.ed);
      this.ed.load(doc.text, doc.readonly);
      this.scroll.scrollTop = 0;
      this.head();
      this.main.isConnected || this.empty.replaceWith(this.main);
      this.el.classList.add("has-note");
      Services.prefs.setStringPref("komodo.notes.last", rel);
      this.main.classList.toggle("followed", !!this.back.length);
      this.setEditing(edit ?? (!this.reading || !doc.text.trim()), false, !quiet);
      this.mark();
      if (doc.readonly) {
        toast("This file isn't plain UTF-8 text, so it's read-only here.");
      }
      if (heading) {
        this.ed.jump(heading);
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
    this.pen.stop();
    this.hidden();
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
    this.ed.update(doc.text);
    this.draw();
  }

  /** The live editor, made the first time a note is opened. */
  editor() {
    this.making ??= import("./editor.mjs").then(({ LiveEditor }) => {
      const at = () => this.rel;
      this.ed = new LiveEditor({
        ...this.host(at),
        names: () => {
          const all = Vault.notes();
          const count = new Map();
          all.forEach(f => count.set(f.title, (count.get(f.title) ?? 0) + 1));
          return all.sort((a, b) => b.mtime - a.mtime).filter(f => f.rel != this.rel)
            .map(f => ({ title: f.title, dir: f.dir, insert: count.get(f.title) > 1 ? f.rel.replace(/\.md$/i, "") : f.title }));
        },
        follow: (data, e) => this.follow(data, e),
        changed: text => Vault.edit(this.rel, text, this.id),
        paste: e => this.paste(e),
        drop: e => dropped(e, this.ed, this.rel),
        menu: e => this.editMenu(e),
        live: e => live(e, () => this.ed.resized(), code => window.komodo.go({ view: "tables", chart: code, note: this.rel })),
        liveHeight: height,
        drawn: u => this.pen.drawn(u),
        pen: () => this.pen.start(),
        inkHeight: t => this.pen.height(t),
      }, {
        spellcheck: Services.prefs.getBoolPref("komodo.notes.spellcheck", false),
        source: Services.prefs.getBoolPref("komodo.notes.source", false),
      });
      this.body.prepend(this.ed.dom);
    });
    return this.making;
  }

  /** What the drawing code needs to know about the notes around this one. */
  host(at) {
    return {
      exists: t => !!Vault.resolve(t, at()),
      live: e => live(e, () => this.pen.dress(), code => window.komodo.go({ view: "tables", chart: code, note: this.rel })),
      ink: t => /\.ink\.svg$/i.test(t) && !!Vault.inkRel(t, at()),
      viewer: t => {
        const r = Vault.resolve(t, at());
        return r && isPage(r) ? r : null;
      },
      picture: t => {
        const r = Vault.resolve(t, at());
        return r && !/\.(?:md|html?)$/i.test(r) ? PathUtils.toFileURI(Vault.path(r)) : null;
      },
      embed: async t => {
        const r = Vault.resolve(t, at());
        if (!r || r == at()) {
          throw new Error("missing");
        }
        return { text: (await Vault.open(r)).text, title: titleOf(r) };
      },
    };
  }

  /** chosen: the person flipped it, so new notes open the same way. */
  setEditing(on, chosen = false, focus = true) {
    if (!on && this.pen.on) {
      this.pen.fromReading = false;
      this.pen.stop();
    }
    this.editing = on && this.readable;
    if (chosen) {
      this.reading = !this.editing;
      Services.prefs.setBoolPref("komodo.notes.reading", this.reading);
    }
    this.main.classList.toggle("editing", this.editing);
    this.flip.replaceChildren(icon(this.editing ? "read" : "edit"));
    this.flip.title = this.editing ? "Read (Ctrl+E)" : "Edit (Ctrl+E)";
    this.flip.setAttribute("aria-label", this.flip.title);
    this.flip.disabled = !this.readable;
    this.draw();
    this.video.look();
    if (focus) {
      this.editing ? this.ed.focus() : this.scroll.focus({ preventScroll: true });
    }
  }

  draw() {
    const { rel } = this;
    if (!rel) {
      return;
    }
    if (!this.editing) {
      const text = this.ed.value;
      const top = this.scroll.scrollTop;
      try {
        this.page.replaceChildren(render(text, this.host(() => rel)));
        this.pen.dress();
      } catch (e) {
        console.error(e);
        this.page.replaceChildren(h("pre", {}, text));
      }
      if (!text.trim()) {
        this.page.append(h("p", { class: "hint" }, "Empty note. Double-click to write."));
      }
      this.scroll.scrollTop = top;
    }
    this.placeViewers();
    this.backlinks(rel);
  }

  /** Only the way of looking at the note that's showing has pages running. */
  placeViewers() {
    const [on, off] = this.editing ? [this.ed.viewers, this.viewers] : [this.viewers, this.ed.viewers];
    off.clear();
    on.place();
    on.soon();
  }

  hidden() {
    this.viewers.clear();
    this.ed?.viewers.clear();
  }

  async backlinks(rel) {
    const list = await Vault.backlinks(rel);
    let due = [];
    if (await KomodoTables.exists()) {
      const mine = new Set([titleOf(rel), rel.replace(/\.md$/i, "")].map(n => `[[${n}]]`));
      due = (await KomodoReminders.list().catch(() => [])).filter(r => !r.done_at && mine.has(r.link));
    }
    if (rel != this.rel) {
      return;
    }
    this.about.replaceChildren(...due.slice(0, 5).map(r =>
      h("button", { type: "button", onclick: () => window.komodo.go({ view: "reminders" }) }, icon("reminders"), h("b", {}, r.title), r.due && h("span", {}, when(r.due)))));
    this.refs.replaceChildren(...(list.length
      ? [h("summary", {}, list.length == 1 ? "1 note links here" : `${list.length} notes link here`),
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
    this.follow(a.dataset, e);
  }

  async follow({ rel, note, tag, url }, e) {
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
      if (to && isPage(to)) {
        Komodo.go(topWindow(), PathUtils.toFileURI(Vault.path(to)), "tab");
      } else if (to && /\.md$/i.test(to)) {
        this.open(to, { heading, follow: true });
      } else if (!to) {
        this.create(target.slice(target.lastIndexOf("/") + 1), dirOf(this.rel));
      }
    } else if (url) {
      if (/^(https?|mailto):/i.test(url) || opens(url)) {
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
    const lines = this.ed.value.split("\n");
    const next = lines[line]?.replace(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)\[[ xX]\]/, `$1[${on ? "x" : " "}]`);
    if (next != null && next != lines[line]) {
      lines[line] = next;
      Vault.edit(this.rel, lines.join("\n"), this.id);
      this.ed.update(lines.join("\n"));
    }
    this.draw();
  }

  // ---- Typing ----

  /** Pictures are saved next to the notes. Returns whether it dealt with it. */
  paste(e) {
    const data = e.clipboardData;
    const file = [...data.files].find(f => f.type.startsWith("image/"));
    if (file && !data.types.includes("text/plain")) {
      e.preventDefault();
      const ext = { "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[file.type] ?? "png";
      file.arrayBuffer()
        .then(b => Vault.addPicture(new Uint8Array(b), ext, this.rel))
        .then(name => { this.ed.insert(`![[${name}]]`); this.ed.refresh(); })
        .catch(fail);
      return true;
    }
    const text = data.getData("text/plain").trim();
    if (pastedPage(text, this.ed, this.rel)) {
      e.preventDefault();
      return true;
    }
    const picked = this.ed.selected();
    if (picked && !picked.includes("\n") && /^https?:\/\/\S+$/.test(text)) {
      e.preventDefault();
      this.ed.insert(`[${picked}](${text})`);
      return true;
    }
    return false;
  }

  editMenu(e) {
    if (e.target.closest("math-field")) {
      return false;
    }
    e.preventDefault();
    const has = !!this.ed.selected();
    const math = e.target.closest?.(".math[data-tex]")?.dataset.tex;
    menu(null, [
      ...this.pen.menuFor(e.target, e.clientX, e.clientY),
      !!math && { label: "Plot this equation", run: () => this.plot(math) },
      has && { label: "Cut", run: () => { this.ed.focus(); document.execCommand("cut"); } },
      has && { label: "Copy", run: () => { this.ed.focus(); document.execCommand("copy"); } },
      { label: "Paste", run: async () => this.ed.insert(await navigator.clipboard.readText()) },
      null,
      { label: `Draw  (${Komodo.penKey})`, run: () => this.pen.start() },
      { label: "Equation", run: () => this.ed.equation(false) },
      { label: "Equation on its own line", run: () => this.ed.equation(true) },
      { label: "Live table, chart or plot…", run: () => this.liveMenu({ x: e.clientX, y: e.clientY }) },
      { label: "HTML page that runs here…", run: () => this.addPage() },
      { label: "Cite a paper…", run: () => this.cite() },
      { label: "Update the reference list", run: () => this.references() },
    ].filter(x => x !== false), { x: e.clientX, y: e.clientY });
    return true;
  }

  /** Opens the plotter with an equation from this note. */
  async plot(math) {
    try {
      const { fromMath } = await import("./plotview.mjs");
      const code = await fromMath(math);
      code && window.komodo.go({ view: "tables", plot: `type: plot\n${code}` });
    } catch (e) {
      fail(e);
    }
  }

  /** Copies a page into the notes folder and runs it in this note. */
  async addPage() {
    try {
      const path = await pickFile({ title: "Pick a page to run in the note", filters: [["Web page", "*.html; *.htm"]] });
      if (path) {
        this.ed.block(await addPage({ path }, this.rel));
        this.ed.refresh();
      }
    } catch (e) {
      fail(e);
    }
  }

  /** Can a time go into the open note? */
  get writing() {
    return !!this.rel && this.editing && this.main.isConnected;
  }

  /** Writes where a video is into the note. */
  async time(m, photo) {
    const { rel } = this;
    const { text, picture } = await written(m, photo, rel);
    if (rel == this.rel) {
      this.ed.moment(text, picture);
      picture && this.ed.refresh();
    }
  }

  /** Puts a link to one of your papers where the cursor is. */
  async cite() {
    try {
      const text = await citeInNote();
      if (text) {
        this.ed.insert(text);
        this.ed.focus();
      }
    } catch (e) {
      fail(e);
    }
  }

  /** Lists every paper the note links to, at its end or where the list was before. */
  async references() {
    try {
      const { rel } = this;
      const r = await references(this.ed.value);
      if (rel != this.rel) {
        return;
      }
      if (!r) {
        toast("This note doesn't cite anything from your library yet. Use “Cite a paper…” where you mention one.");
        return;
      }
      this.ed.view.dispatch({ changes: { from: r.from, to: r.to, insert: r.insert }, userEvent: "input" });
      toast(r.count == 1 ? "1 reference listed" : `${r.count} references listed`);
    } catch (e) {
      fail(e);
    }
  }

  /** Puts a live table on its own lines, with the cursor after it. */
  liveMenu(at) {
    menu(null, starters(text => {
      const { view } = this.ed;
      const line = view.state.doc.lineAt(view.state.selection.main.head);
      const empty = !line.text.trim();
      const from = empty ? line.from : line.to;
      const insert = `${empty ? "" : "\n\n"}${text}\n`;
      view.dispatch({ changes: { from, to: line.to, insert }, selection: { anchor: from + insert.length }, userEvent: "input", scrollIntoView: true });
      view.focus();
    }), at);
  }

  shortcut(e) {
    if (this.rel && Komodo.isPenKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      this.pen.toggle();
      return;
    }
    if (!e.ctrlKey || e.altKey || e.shiftKey) {
      return;
    }
    if (e.key == "e" && this.rel) {
      this.setEditing(!this.editing, true);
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
      ...(rel == this.rel && this.editing && anchor ? [{ label: "Insert live table, chart or plot…", run: () => {
        const r = anchor.getBoundingClientRect();
        this.liveMenu({ x: r.right - 200, y: r.bottom });
      } }, { label: "Insert an HTML page that runs…", run: () => this.addPage() }, { label: "Cite a paper…", run: () => this.cite() }, { label: "Update the reference list", run: () => this.references() }, null] : []),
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
      { label: "Remind me about this…", run: () => window.komodo.go({ view: "reminders", remind: { title: titleOf(rel), link: `[[${Vault.nameFor(rel)}]]` } }) },
      { label: "Show in graph", run: () => window.komodo.go({ view: "graph", around: rel }) },
      { label: "Show file", run: async () => (await IOUtils.getFile(Vault.path(rel))).reveal() },
      null,
      { label: "Delete", danger: true, run: () => this.remove(rel) },
    ], at);
  }

  folderMenu(anchor) {
    menu(anchor, [
      { label: "Browse tags", run: () => { this.query.value = "#"; this.list(); } },
      this.toggle("Check spelling", "spellcheck"),
      this.toggle("Plain Markdown while editing", "source"),
      { label: "Close all folders", run: () => { this.opened.clear(); Services.prefs.clearUserPref(pref); this.list(); } },
      null,
      { label: "Show notes folder", run: async () => (await IOUtils.getFile(Vault.root)).launch() },
      { label: "Use another folder or Obsidian vault…", run: () => this.pickFolder() },
    ]);
  }

  toggle(label, what) {
    const name = `komodo.notes.${what}`;
    const on = Services.prefs.getBoolPref(name, false);
    return { label, checked: on, run: () => {
      Services.prefs.setBoolPref(name, !on);
      if (what == "source" && this.ed) {
        this.pen.load(this.ed);
      }
      this.ed?.set(what, !on);
    } };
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
