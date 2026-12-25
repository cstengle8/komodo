/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The Page tab: notes and pen marks for the website you're on, and a list of all of them. */

const { KomodoSites: Sites, label: labelOf, pageKey } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoSites.sys.mjs");
const { KomodoVault: Vault, safeName, stamp } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
const { COLORS } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoInk.sys.mjs");
const { Komodo } = ChromeUtils.importESModule("chrome://browser/content/komodo/Komodo.sys.mjs");
import { button, debounce, fail, h, icon, menu, openLink, pickFile, toast, topWindow } from "./ui.mjs";
import { height, live } from "./live.mjs";

const inTab = location.href.startsWith("about:");

export class PageView {
  page = null;
  picked = false; // chosen from the list, so it stays when you change tabs
  browsing = false; // looking at the list
  id = {}; // marks our own edits

  constructor() {
    this.query = h("input", { type: "search", placeholder: "Search pages", "aria-label": "Search pages", spellcheck: false, oninput: debounce(() => this.list(), 140) });
    this.items = h("div", { class: "items" });
    this.side = h("section", { class: "side" },
      h("div", { class: "tools" }, h("div", { class: "field" }, icon("search"), this.query),
        !inTab && button("page", "The page you're on", () => { this.browsing = false; this.picked = false; this.here(); })),
      this.items);
    this.title = h("a", { class: "title", role: "link", tabindex: "0", onclick: e => this.visit(null, e), onkeydown: e => e.key == "Enter" && this.visit(null, e) });
    this.where = h("div", { class: "where" });
    this.penButton = button("pen", `Mark up this page (${Komodo.penKey})`, () => this.draw(), { "aria-pressed": "false" });
    this.eye = button("eye", "Hide marks", () => this.hide(), { "aria-pressed": "false" });
    this.body = h("div", { class: "body" });
    this.marks = h("details", { class: "refs marks", open: true });
    this.main = h("section", { class: "main editing" },
      h("div", { class: "tools" },
        button("back", "All pages", () => this.leave(), { class: "ib back" }),
        h("div", { class: "head" }, this.title, this.where),
        this.penButton, this.eye,
        button("more", "More", e => this.menu(e.currentTarget))),
      this.body, this.marks);
    this.empty = h("section", { class: "main blank" }, h("p", {}, "Pick a page to see your notes and marks on it."));
    this.el = h("div", { class: "split page-notes" }, this.side, this.empty);

    const again = debounce(() => this.list(), 500);
    Sites.listen(e => {
      if (e.error) {
        this.el.isConnected && toast(e.error, null, { error: true });
        return;
      }
      again();
      if (e.page == this.page) {
        e.source == this.id || this.ed?.update(e.page.note);
        this.head();
      }
    });
    if (!inTab) {
      // The sidebar goes where you go.
      const moved = debounce(() => this.el.isConnected && !this.picked && !this.browsing && this.here(), 60);
      const win = topWindow();
      const tabs = win.gBrowser.tabContainer;
      const change = () => {
        this.picked = this.browsing = false;
        moved();
      };
      const watch = { observe: () => (this.head(), moved()) };
      tabs.addEventListener("TabSelect", change);
      Services.obs.addObserver(watch, "komodo-page");
      addEventListener("unload", () => {
        tabs.removeEventListener("TabSelect", change);
        Services.obs.removeObserver(watch, "komodo-page");
      });
    }
    addEventListener("pagehide", () => Sites.flush());
  }

  get browser() {
    return inTab ? null : topWindow().gBrowser.selectedBrowser;
  }

  /** The actor for the shown page, when that's also the one in front. */
  get actor() {
    const { browser, page } = this;
    return browser && page && pageKey(browser.currentURI) == page.key ? Komodo.actor(browser) : null;
  }

  async shown() {
    this.list();
    if (!inTab && !this.picked && !this.browsing) {
      await this.here();
    }
  }

  /** write: put the cursor in the note. key: a page's address. */
  async go({ write, key }) {
    if (key) {
      await this.open(key, "", true);
    }
    if (write) {
      this.picked = this.browsing = false;
      await this.here();
      this.ed?.focus();
    }
  }

  /** Shows whatever page is in front. */
  async here() {
    const { browser } = this;
    if (!browser) {
      return;
    }
    const hidden = topWindow().browsingContext.usePrivateBrowsing;
    const key = hidden ? null : pageKey(browser.currentURI);
    this.items.dataset.why = hidden ? "Private windows don't keep notes or marks on pages." : key ? "" : "Open a website to write about it or mark it up.";
    if (key) {
      await this.open(key, browser.contentTitle);
    } else {
      this.close();
    }
  }

  async open(key, title = "", picked = false) {
    const turn = (this.turn = {});
    const [page] = await Promise.all([Sites.get(key, title), this.editor()]).catch(e => (fail(e), []));
    if (!page || turn != this.turn) {
      return;
    }
    this.picked = picked;
    if (this.page != page) {
      this.page = page;
      this.ed.load(page.note, false);
    }
    this.main.isConnected || this.empty.replaceWith(this.main);
    this.el.classList.add("has-note");
    this.head();
    this.list();
  }

  close() {
    this.turn = {};
    this.page = null;
    this.main.isConnected && this.main.replaceWith(this.empty);
    this.el.classList.remove("has-note");
    this.list();
  }

  leave() {
    this.browsing = true;
    this.close();
    this.query.focus();
  }

  editor() {
    this.making ??= import("./editor.mjs").then(({ LiveEditor }) => {
      this.ed = new LiveEditor({
        exists: t => !!Vault.resolve(t),
        ink: () => false,
        picture: t => {
          const r = Vault.resolve(t);
          return r && !/\.md$/i.test(r) ? PathUtils.toFileURI(Vault.path(r)) : null;
        },
        embed: async () => {
          throw new Error("missing");
        },
        names: () => Vault.notes().sort((a, b) => b.mtime - a.mtime).map(f => ({ title: f.title, dir: f.dir, insert: Vault.nameFor(f.rel) })),
        follow: ({ note, tag, url }, e) => {
          if (note) {
            const rel = Vault.resolve(note);
            window.komodo.go(rel ? { view: "notes", note: rel } : { view: "notes", make: note.split("#")[0] });
          } else if (tag) {
            window.komodo.go({ view: "notes", tag });
          } else {
            openLink(url, e);
          }
        },
        changed: text => this.page && Sites.setNote(this.page, text, this.id),
        paste: e => this.paste(e),
        menu: () => false,
        live: e => live(e, () => this.ed.resized()),
        liveHeight: height,
        drawn: () => {},
        pen: () => {},
        inkHeight: () => -1,
      }, { spellcheck: Services.prefs.getBoolPref("komodo.notes.spellcheck", false), hint: "Notes about this page. They stay on this computer." });
      this.body.append(this.ed.dom);
      Vault.notes().length || Vault.scan().then(() => this.ed.refresh(), () => {});
    });
    return this.making;
  }

  paste(e) {
    const file = [...e.clipboardData.files].find(f => f.type.startsWith("image/"));
    if (!file || e.clipboardData.types.includes("text/plain")) {
      return false;
    }
    e.preventDefault();
    const ext = { "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[file.type] ?? "png";
    file.arrayBuffer().then(b => Vault.addPicture(new Uint8Array(b), ext, "")).then(name => { this.ed.insert(`![[${name}]]`); this.ed.refresh(); }).catch(fail);
    return true;
  }

  // ---- What's shown ----

  head() {
    const { page } = this;
    if (!page) {
      return;
    }
    const actor = this.actor;
    this.title.textContent = page.title;
    this.title.title = page.key;
    this.where.textContent = page.site;
    this.penButton.hidden = !actor;
    this.penButton.setAttribute("aria-pressed", String(!!actor?.penOn));
    this.eye.hidden = !actor || !page.marks.length;
    this.eye.setAttribute("aria-pressed", String(!!actor?.hidden));
    this.eye.title = actor?.hidden ? "Show marks" : "Hide marks";
    const lost = new Set(actor?.lost ?? []);
    const n = page.marks.length;
    const sig = JSON.stringify([page.key, !!actor, [...lost], page.marks.map(m => [m.mode, m.parts.map(p => p.key), m.strokes.length, m.strokes[0].c])]);
    if (sig == this.sig) {
      return;
    }
    this.sig = sig;
    this.marks.replaceChildren(...(n
      ? [h("summary", {}, n == 1 ? "1 mark" : `${n} marks`),
         ...page.marks.map((m, i) => {
           const [s] = m.strokes;
           const a = h("a", { class: "ref mark", role: "link", tabindex: "0", title: lost.has(i) ? "These words aren't on the page right now" : "Show it on the page", onclick: e => this.visit(i, e), onkeydown: e => e.key == "Enter" && this.visit(i, e) },
             icon(s.t == "hi" ? "marker" : "pen"), h("b", {}, labelOf(m)));
           a.classList.toggle("lost", lost.has(i));
           a.firstChild.style.color = `light-dark(${COLORS[s.c].light}, ${COLORS[s.c].dark})`;
           return a;
         })]
      : [h("p", { class: "hint" }, actor ? `No marks yet. Press ${Komodo.penKey || "the pen button"} to underline, circle, highlight or write on this page.` : "No marks on this page.")]));
  }

  async list() {
    const q = this.query.value.trim();
    const turn = (this.asked = {});
    let out;
    try {
      const hits = q ? await Sites.search(q, 200) : (await Sites.all()).slice(0, 500).map(page => ({ page, snippet: "" }));
      out = hits.map(({ page, snippet }) => this.row(page, snippet));
      if (!out.length) {
        out = q ? [h("p", { class: "hint" }, "Nothing found.")] : [h("div", { class: "welcome" },
          h("h2", {}, "Pages"),
          h("p", {}, `Press ${Komodo.penKey || "the pen button"} on any website to underline, circle, highlight and write on it. It's all still there when you come back.`),
          h("p", {}, "You can type notes about a page here too."),
          h("p", { class: "hint" }, "Everything stays on this computer. Websites can't see it."))];
      }
    } catch (e) {
      out = [h("p", { class: "hint" }, `Couldn't open ${Sites.folder}. ${e.message ?? e}`)];
    }
    const { why } = this.items.dataset;
    why && out.unshift(h("p", { class: "hint" }, why));
    if (turn == this.asked) {
      const at = this.items.scrollTop;
      this.items.replaceChildren(...out);
      this.items.scrollTop = q ? 0 : at;
    }
  }

  row(page, snippet) {
    const n = page.marks.length;
    const b = h("button", { type: "button", class: "item", onclick: e => this.pick(page, e),
      oncontextmenu: e => { e.preventDefault(); this.menu(null, page, { x: e.clientX, y: e.clientY }); } },
      h("span", { class: "name" }, page.title), n > 0 && h("span", { class: "count" }, n == 1 ? "1 mark" : `${n} marks`),
      h("span", { class: "sub" }, snippet || page.site));
    b.classList.toggle("on", page == this.page);
    return b;
  }

  /** In the sidebar a page opens where you're browsing. In a full tab it opens here. */
  pick(page, e) {
    if (inTab) {
      this.open(page.key, "", true);
    } else {
      this.browsing = this.picked = false;
      Komodo.visit(topWindow(), page.key, null, e.ctrlKey ? "tab" : "current");
    }
  }

  visit(i, e) {
    if (this.actor && i !== null) {
      this.browser.focus();
      this.actor.find(i);
    } else if (!this.actor) {
      Komodo.visit(topWindow(), this.page.key, i, inTab || e.ctrlKey ? "tab" : "current");
    }
  }

  draw() {
    Komodo.pen(topWindow());
  }

  hide() {
    this.actor?.hide(!this.actor.hidden);
  }

  menu(anchor, page = this.page, at = null) {
    const actor = page == this.page ? this.actor : null;
    menu(anchor, [
      actor && { label: "Save a picture of this page…", run: () => this.picture(page) },
      { label: "Turn into a note", run: () => this.note(page) },
      { label: "Remind me about this…", run: () => window.komodo.go({ view: "reminders", remind: { title: page.title, link: page.key } }) },
      (page.marks.length || page.note.trim()) && { label: "Show in graph", run: () => window.komodo.go({ view: "graph", around: `page:${page.key}` }) },
      { label: "Copy address", run: () => { navigator.clipboard.writeText(page.key); toast("Copied"); } },
      null,
      page.marks.length && { label: "Clear marks", danger: true, run: () => this.clear(page, false) },
      { label: "Clear marks and note", danger: true, run: () => this.clear(page, true) },
    ].filter(x => x !== false && x !== 0), at);
  }

  clear(page, all) {
    const undo = Sites.clear(page, all);
    page == this.page && all && this.ed?.update("");
    toast(all ? `Cleared “${page.title.slice(0, 60)}”` : "Marks cleared", { label: "Undo", run: () => {
      undo();
      page == this.page && this.ed?.update(page.note);
    } });
  }

  /** Everything on the page as a normal note, with a link back. */
  async note(page) {
    try {
      const { day } = stamp();
      const text = [`[${page.title.replace(/[[\]]/g, "\\$&")}](${page.key.replace(/\(/g, "%28").replace(/\)/g, "%29")}) (${day})`, page.note.trim(), ...page.marks.filter(m => m.mode == "words" || m.mode == "block").map(m => labelOf(m)).filter(s => s != "On a picture").map(s => `> ${s}`)].filter(Boolean).join("\n\n");
      const rel = await Vault.create(safeName(page.title).slice(0, 80) || page.site);
      const doc = await Vault.open(rel);
      Vault.edit(rel, `${doc.text.trim() ? `${doc.text.trimEnd()}\n\n` : ""}${text}\n`, null);
      window.komodo.go({ view: "notes", note: rel });
    } catch (e) {
      fail(e);
    }
  }

  async picture(page) {
    try {
      const { day } = stamp();
      const path = await pickFile({ title: "Save a picture of this page", mode: "save", name: `${safeName(page.title).slice(0, 80) || page.site} ${day}.png`, filters: [["Picture", "*.png"]] });
      if (path) {
        const blob = await Komodo.picture(this.browser);
        await IOUtils.write(path, new Uint8Array(await blob.arrayBuffer()));
        toast("Picture saved", { label: "Show it", run: async () => (await IOUtils.getFile(path)).reveal() });
      }
    } catch (e) {
      fail(e);
    }
  }
}
