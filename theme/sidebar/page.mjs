/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The Page tab: notes and pen marks for the website or PDF you're on, and a list of all of them. */

const { KomodoSites: Sites, inOrder, label: labelOf, pageKey, pdfLink } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoSites.sys.mjs");
const { KomodoVault: Vault, safeName, stamp } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
const { COLORS } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoInk.sys.mjs");
const { Komodo } = ChromeUtils.importESModule("chrome://browser/content/komodo/Komodo.sys.mjs");
import { button, debounce, fail, h, icon, menu, openLink, pickFile, toast, topWindow } from "./ui.mjs";
import { height, live } from "./live.mjs";
import { openNote, savePaper } from "./papers.mjs";
import { savePart } from "./parts.mjs";
import { VideoBar, written } from "./video.mjs";
import { addPage, dropped, isPage, pastedPage } from "./viewers.mjs";
const { KomodoPapers: Papers } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoPapers.sys.mjs");
const { KomodoParts: Parts } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoParts.sys.mjs");
const { format, partKey, read } = ChromeUtils.importESModule("chrome://browser/content/komodo/shop.sys.mjs");
const { KomodoTables: DB } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");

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
    this.cite = button("link", "Link to the page you're on", () => this.link(), { hidden: true });
    this.body = h("div", { class: "body" });
    this.video = new VideoBar(() => this.main.isConnected && (inTab || !this.picked || Sites.same(pageKey(this.browser.currentURI), this.page)));
    this.paper = h("div", { class: "about paper-here" });
    this.marks = h("details", { class: "refs marks", open: true });
    this.main = h("section", { class: "main editing" },
      h("div", { class: "tools" },
        button("back", "All pages", () => this.leave(), { class: "ib back" }),
        h("div", { class: "head" }, this.title, this.where),
        this.penButton, this.eye, this.cite,
        button("more", "More", e => this.menu(e.currentTarget))),
      this.paper, this.video.el, this.body, this.marks);
    this.empty = h("section", { class: "main blank" }, h("p", {}, "Pick a page to see your notes and marks on it."));
    this.el = h("div", { class: "split page-notes" }, this.side, this.empty);

    const again = debounce(() => this.list(), 500);
    DB.listen(what => (what == "tables" || what == "all") && this.el.isConnected && this.page && this.offer(true));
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
    return browser && page && Sites.same(pageKey(browser.currentURI), page) ? Komodo.actor(browser) : null;
  }

  async shown() {
    this.list();
    this.video.look();
    this.ed?.viewers.soon();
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

  /** Writes where a video is into the note about its page. */
  async time(m, photo) {
    if (topWindow().browsingContext.usePrivateBrowsing) {
      toast("Private windows don't keep notes on pages. Open one of your notes to put the time there.");
      return;
    }
    const key = pageKey(m.browser.currentURI);
    this.browsing = false;
    await this.open(key, m.browser.contentTitle, m.browser != this.browser);
    const { page } = this;
    if (!Sites.same(key, page)) {
      return;
    }
    const { text, picture } = await written(m, photo, "");
    if (page == this.page) {
      this.ed.moment(text, picture);
      picture && this.ed.refresh();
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
    this.items.dataset.why = hidden ? "Private windows don't keep notes or marks on pages." : key ? "" : "Open a website or a PDF to write about it or mark it up.";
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
    this.offer();
    this.video.look();
  }

  /** Is this a paper? Then it can go into the library, or it's there already. */
  async offer(again = false) {
    const { page, actor } = this;
    const at = actor && `${page.key}|${actor.manager?.innerWindowId}`;
    if (at && at == this.offered && !again) {
      return;
    }
    this.offered = at;
    const turn = (this.offering = {});
    const show = (...what) => turn == this.offering && page == this.page && this.paper.replaceChildren(...what.filter(Boolean));
    again || this.paper.replaceChildren();
    try {
      let row = await Papers.at(page.key);
      let about = null;
      if (!row && actor) {
        about = await actor.paper();
        const { row: known, likely } = about ? await Papers.recognize(about) : {};
        if (!likely) {
          show(...(await this.shop(actor)));
          return;
        }
        row = known;
      }
      if (!row) {
        show(...(about ? [h("button", { type: "button", onclick: e => this.savePaper(e.currentTarget, about) }, icon("papers"), h("b", {}, "Save to your papers"))] : []));
        return;
      }
      show(
        h("button", { type: "button", onclick: () => window.komodo.go({ view: "tables", papers: true, paper: row.id }) }, icon("papers"), h("b", {}, "In your papers"), row.status && h("span", {}, row.status)),
        h("button", { type: "button", onclick: () => openNote(row, page.key).catch(fail) }, icon("notes"), h("b", {}, row.note ? "Your note" : "Start a note")),
        !row.pdf && about && (page.pdf || about.found.file) && h("button", { type: "button", onclick: e => this.savePaper(e.currentTarget, about) }, icon("pdf"), h("b", {}, "Add the PDF")));
    } catch (e) {
      console.warn("Komodo: couldn't tell if this is a paper", e);
      show();
    }
  }

  /** Buttons for a store's page: add it to the parts list, or what you have of it. */
  async shop(actor) {
    let { url, raw } = (await actor?.product({ brief: true })) ?? {};
    let p = raw && read(raw, url);
    const mine = url ? await Parts.at(p?.link ?? partKey(url)) : [];
    const [old] = mine.filter(q => q.price != null && q.status == "To buy");
    if (old && !p?.sure) {
      ({ url, raw } = (await actor.product()) ?? { url });
      p = raw && read(raw, url);
    }
    // The store doesn't say it outright, so you decide.
    const now = old && p && !p.sure && p.price != null && ![p, ...p.others].some(o => Math.abs(o.price - old.price) < 0.005) ? p : null;
    const add = b => {
      b.disabled = true;
      actor.product().then(got => savePart(url, got?.raw ?? null)).catch(fail).finally(() => (b.disabled = false));
    };
    return [
      ...mine.slice(0, 3).map(q => h("button", { type: "button", onclick: () => window.komodo.go({ view: "tables", parts: true, part: q.id }) }, icon("parts"), h("b", {}, q.build || "On your parts list"), h("span", {}, [q.status, q.price != null && format(q.price, q.currency)].filter(Boolean).join(", ")))),
      now && h("button", { type: "button", onclick: () => Parts.priced(partKey(old.link), { price: now.price, currency: old.currency || now.currency }).catch(fail) }, icon("repeat"), h("b", {}, `Now ${format(now.price, old.currency || now.currency)}? Update`)),
      (p?.likely || mine.length > 0) && h("button", { type: "button", onclick: e => add(e.currentTarget) }, icon(mine.length ? "plus" : "parts"), h("b", {}, mine.length ? "Add again" : "Add to parts list"), !mine.length && p.price != null && p.sure && h("span", {}, format(p.price, p.currency))),
    ];
  }

  async savePaper(b, about = null) {
    b && (b.disabled = true);
    try {
      await savePaper(this.actor, this.browser, about);
    } catch (e) {
      fail(e);
    } finally {
      b && (b.disabled = false);
    }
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
        viewer: t => {
          const r = Vault.resolve(t);
          return r && isPage(r) ? r : null;
        },
        picture: t => {
          const r = Vault.resolve(t);
          return r && !/\.(?:md|html?)$/i.test(r) ? PathUtils.toFileURI(Vault.path(r)) : null;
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
        drop: e => dropped(e, this.ed, ""),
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
      const page = pastedPage(e.clipboardData.getData("text/plain"), this.ed, "");
      page && e.preventDefault();
      return page;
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
    this.where.textContent = page.pdf ? `${page.site} · PDF, ${page.pages == 1 ? "1 page" : `${page.pages} pages`}` : page.site;
    this.cite.hidden = !actor || !page.pdf;
    this.penButton.hidden = !actor;
    this.penButton.setAttribute("aria-pressed", String(!!actor?.penOn));
    this.eye.hidden = !actor || !page.marks.length;
    this.eye.setAttribute("aria-pressed", String(!!actor?.hidden));
    this.eye.title = actor?.hidden ? "Show marks" : "Hide marks";
    const lost = new Set(actor?.lost ?? []);
    const n = page.marks.length;
    const sig = JSON.stringify([page.key, !!actor, [...lost], page.marks.map(m => [m.mode, m.page, m.said ?? m.parts.map(p => p.key), m.strokes.length, m.strokes[0].c])]);
    if (sig == this.sig) {
      return;
    }
    this.sig = sig;
    this.marks.replaceChildren(...(n
      ? [h("summary", {}, n == 1 ? "1 mark" : `${n} marks`),
         ...inOrder(page.marks).map(i => {
           const m = page.marks[i];
           const [s] = m.strokes;
           const a = h("a", { class: "ref mark", role: "link", tabindex: "0", title: lost.has(i) ? "These words aren't on the page right now" : "Show it on the page", onclick: e => this.visit(i, e), onkeydown: e => e.key == "Enter" && this.visit(i, e) },
             icon(s.t == "hi" ? "marker" : "pen"), h("b", {}, labelOf(m)), m.page && h("span", { class: "count" }, `p. ${m.page}`));
           m.page && a.addEventListener("contextmenu", e => {
             e.preventDefault();
             menu(null, [{ label: "Show it", run: () => this.visit(i, e) }, { label: `Copy link to page ${m.page}`, run: () => this.copyLink(page, m.page) }], { x: e.clientX, y: e.clientY });
           });
           a.classList.toggle("lost", lost.has(i));
           a.firstChild.style.color = `light-dark(${COLORS[s.c].light}, ${COLORS[s.c].dark})`;
           return a;
         })]
      : [h("summary", {}, "Marks"), h("p", { class: "hint" }, actor ? `No marks yet. Press ${Komodo.penKey || "the pen button"} to underline, circle, highlight or write on this page.` : "No marks on this page.")]));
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
          h("p", {}, `Press ${Komodo.penKey || "the pen button"} on any website or PDF to underline, circle, highlight and write on it. It's all still there when you come back.`),
          h("p", {}, "You can type notes about a page here too."),
          Komodo.videoKey("time") && h("p", {}, `Watching a video? ${Komodo.videoKey("time")} writes down the time. Click it later to jump back.`),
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

  citation = (page, n) => `[${page.title.replace(/[[\]]/g, "\\$&")}, p. ${n}](${pdfLink(page.key, n)})`;

  copyLink(page, n) {
    navigator.clipboard.writeText(this.citation(page, n));
    toast("Copied. Paste it into any note.");
  }

  /** Writes where you are in the PDF into its note. */
  async link() {
    const { page } = this;
    const n = await this.actor?.page().catch(() => 0);
    if (n && page == this.page) {
      this.ed.insert(`[p. ${n}](${pdfLink(page.key, n)}) `);
      this.ed.focus();
    }
  }

  hide() {
    this.actor?.hide(!this.actor.hidden);
  }

  menu(anchor, page = this.page, at = null) {
    const actor = page == this.page ? this.actor : null;
    menu(anchor, [
      actor && !page.pdf && { label: "Save a picture of this page…", run: () => this.picture(page) },
      actor && page.pdf && page.marks.length > 0 && { label: "Save a copy with the marks in it…", run: () => this.copy(page) },
      actor && page.pdf && { label: "Copy a link to the page you're on", run: async () => this.copyLink(page, await this.actor.page()) },
      actor && !page.pdf && /^http/.test(page.key) && { label: "Add to your parts list…", run: () => actor.product().then(got => savePart(got?.url ?? page.key, got?.raw ?? null)).catch(fail) },
      actor && { label: "Save to your papers", run: () => this.savePaper(null) },
      page == this.page && this.ed && { label: "Put an HTML page in the note…", run: () => this.addPage() },
      { label: "Turn into a note", run: () => this.note(page) },
      { label: "Remind me about this…", run: () => window.komodo.go({ view: "reminders", remind: { title: page.title, link: page.key } }) },
      (page.marks.length || page.note.trim()) && { label: "Show in graph", run: () => window.komodo.go({ view: "graph", around: `page:${page.key}` }) },
      { label: "Copy address", run: () => { navigator.clipboard.writeText(page.key); toast("Copied"); } },
      null,
      page.marks.length && { label: "Clear marks", danger: true, run: () => this.clear(page, false) },
      { label: "Clear marks and note", danger: true, run: () => this.clear(page, true) },
    ].filter(x => x !== false && x !== 0), at);
  }

  async addPage() {
    try {
      const path = await pickFile({ title: "Pick a page to run in the note", filters: [["Web page", "*.html; *.htm"]] });
      if (path) {
        this.ed.block(await addPage({ path }, ""));
        this.ed.refresh();
      }
    } catch (e) {
      fail(e);
    }
  }

  hidden() {
    this.ed?.viewers.clear();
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
      const text = [`[${page.title.replace(/[[\]]/g, "\\$&")}](${page.key.replace(/\(/g, "%28").replace(/\)/g, "%29")}) (${day})`, page.note.trim(), ...inOrder(page.marks).map(i => page.marks[i]).filter(m => m.mode == "words" || m.mode == "block").map(m => [labelOf(m), m.page]).filter(([s]) => s && s != "On a picture").map(([s, n]) => `> ${s}${n ? ` ([p. ${n}](${pdfLink(page.key, n)}))` : ""}`)].filter(Boolean).join("\n\n");
      const rel = await Vault.create(safeName(page.title).slice(0, 80) || page.site);
      const doc = await Vault.open(rel);
      Vault.edit(rel, `${doc.text.trim() ? `${doc.text.trimEnd()}\n\n` : ""}${text}\n`, null);
      window.komodo.go({ view: "notes", note: rel });
    } catch (e) {
      fail(e);
    }
  }

  /** The marks as part of the PDF, so any program shows them. The PDF itself is never touched. */
  async copy(page) {
    try {
      const path = await pickFile({ title: "Save a copy with the marks in it", mode: "save", name: `${safeName(page.title.replace(/\.pdf$/i, "")).slice(0, 80) || "PDF"} marked.pdf`, filters: [["PDF", "*.pdf"]] });
      if (path) {
        if (page.key.startsWith("file:") && Services.io.newURI(page.key).QueryInterface(Ci.nsIFileURL).file.path.toLowerCase() == path.toLowerCase()) {
          throw new Error("Pick another name, so the original stays as it is.");
        }
        const blob = await this.actor.copy();
        await IOUtils.write(path, new Uint8Array(await blob.arrayBuffer()), { tmpPath: `${path}.tmp` });
        toast("Copy saved", { label: "Show it", run: async () => (await IOUtils.getFile(path)).reveal() });
      }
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
