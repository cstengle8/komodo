/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The paper library: saving a paper from a tab, the list, notes and citations. */

const Cite = ChromeUtils.importESModule("chrome://browser/content/komodo/cite.sys.mjs");
const { KomodoPapers: Papers, STATUS } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoPapers.sys.mjs");
const { KomodoTables: DB } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
const { KomodoSites: Sites, pageKey } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoSites.sys.mjs");
const { KomodoVault: Vault } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
import { ask, button, debounce, fail, h, icon, menu, openLink, pickFile, plain, toast } from "./ui.mjs";

const STYLE = "komodo.papers.style";
const style = () => {
  const s = Services.prefs.getStringPref(STYLE, "acs");
  return Cite.STYLES[s] ? s : "acs";
};
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

// ---- Finding a paper by hand ----

/**
 * Asks which paper is meant: a DOI, an arXiv number, a link or a title. Several
 * DOIs at once are fine. Resolves to a list of papers, or null.
 */
export function findPaper({ title = "Add a paper", text = "", query = "", start = {}, ok = false } = {}) {
  return new Promise(resolve => {
    let result = null;
    let turn = {};
    const input = h("textarea", { rows: "2", value: query, spellcheck: false, placeholder: "DOI, arXiv number, link or title", "aria-label": "DOI, arXiv number, link or title",
      onkeydown: e => e.key == "Enter" && !e.shiftKey && (e.preventDefault(), look()) });
    const list = h("div", { class: "found-papers" });
    const say = h("p", { class: "hint", role: "status" });
    const done = papers => {
      result = papers;
      dialog.close();
    };
    const row = p => h("button", { type: "button", class: "item", onclick: () => done([p]) },
      h("span", { class: "name" }, p.title), h("span", { class: "sub" }, [Cite.short(p), p.journal || p.publisher, p.year].filter(Boolean).join(" · ")));
    const look = async () => {
      const me = (turn = {});
      const s = input.value.trim();
      if (!s) {
        return;
      }
      list.replaceChildren();
      say.textContent = "Looking it up…";
      go.disabled = true;
      try {
        const ids = s.split(/[\s,;]+/).map(w => Cite.doiIn(w) ?? (Cite.arxivIn(w) || /^\d{4}\.\d{4,5}(v\d+)?$/.test(w) ? Cite.arxivDoi(Cite.arxivIn(w) ?? w.replace(/v\d+$/, "")) : null)).filter(Boolean);
        const one = ids.length ? [] : [Cite.doiIn(s), Cite.arxivIn(s) && Cite.arxivDoi(Cite.arxivIn(s))].filter(Boolean);
        const all = [...new Set([...ids, ...one])];
        if (all.length) {
          const got = [];
          const lost = [];
          for (const [i, d] of all.entries()) {
            all.length > 1 && (say.textContent = `Looking up ${i + 1} of ${all.length}…`);
            const p = await Papers.lookup(d);
            if (me != turn) {
              return;
            }
            p ? got.push(p) : lost.push(d);
          }
          if (got.length && !lost.length && !ok) {
            done(got);
            return;
          }
          say.textContent = lost.length ? `Nobody knows ${lost.join(", ")}. Check for a typo${got.length ? "." : ", or type it in yourself."}` : "Is it this one?";
          list.replaceChildren(...got.map(row));
          got.length > 1 && list.append(h("button", { type: "button", class: "solid", onclick: () => done(got) }, `Add these ${got.length}`));
        } else {
          const got = await Papers.search(s);
          if (me != turn) {
            return;
          }
          say.textContent = got.length ? "Is it one of these?" : "Nothing found.";
          list.replaceChildren(...got.map(row));
        }
      } catch (e) {
        if (me == turn) {
          say.textContent = plain(e);
        }
      } finally {
        me == turn && (go.disabled = false);
      }
    };
    const go = h("button", { type: "submit", class: "solid" }, "Look it up");
    const dialog = h("dialog", { class: "find-paper" },
      h("form", { onsubmit: e => { e.preventDefault(); look(); } },
        h("h2", {}, title), text && h("p", {}, text), input, say, list,
        h("div", { class: "row end" },
          h("button", { type: "button", onclick: async () => {
            const s = input.value.trim();
            const p = await edit({ kind: "Article", title: Cite.doiIn(s) || Cite.arxivIn(s) ? "" : s, ...start, doi: Cite.doiIn(s) ?? start.doi ?? "" }, "Type it in");
            p && done([{ ...start, ...p }]);
          } }, "Type it in"),
          h("span", { class: "grow" }),
          h("button", { type: "button", onclick: () => dialog.close() }, "Cancel"), go)));
    dialog.addEventListener("close", () => { turn = {}; dialog.remove(); resolve(result); });
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
    input.select();
    query && look();
  });
}

/** All the details of a paper in one dialog. */
export function edit(p, title = "Edit details") {
  const f = (name, label, more = {}) => ({ name, label, value: String(p[name] ?? ""), ...more });
  const kinds = Object.values(Cite.KINDS);
  return ask({
    title, ok: "Save", wide: true,
    fields: [
      f("title", "Title", { full: true }), f("authors", "Authors", { full: true, placeholder: "Smith, John; Doe, Jane" }),
      f("year", "Year"), f("kind", "Kind", { type: "select", options: [...(p.kind && !kinds.includes(p.kind) ? [[p.kind, p.kind]] : []), ...kinds.map(k => [k, k])] }),
      f("journal", "Journal or book"), f("abbreviation", "Journal, abbreviated"),
      f("volume", "Volume"), f("issue", "Issue"), f("pages", "Pages"), f("doi", "DOI"),
      f("publisher", "Publisher"), f("editors", "Editors"), f("tags", "Tags", { placeholder: "molten salt, theory" }), f("link", "Link"),
    ],
    check: v => {
      if (!v.title.trim()) {
        throw new Error("It needs a title.");
      }
      if (v.year.trim() && !/^\d{4}$/.test(v.year.trim())) {
        throw new Error("The year is four digits.");
      }
      const out = Object.fromEntries(Object.entries(v).map(([k, s]) => [k, s.replace(/\s+/g, " ").trim()]));
      out.doi = out.doi ? Cite.doiIn(out.doi) ?? out.doi : "";
      out.year = out.year ? Number(out.year) : null;
      return out;
    },
  });
}

// ---- Saving the paper in a tab ----

/** Saves the paper that a tab shows, with its PDF if it can. Resolves to the paper, or null. */
export async function savePaper(actor, browser, about = null) {
  about ??= await actor.paper();
  if (!about) {
    throw new Error("This page isn't ready yet. Try again in a moment.");
  }
  let { paper, sure, trouble } = await Papers.identify(about);
  if (!sure) {
    const text = trouble ? plain(trouble) : about.pdf ? "This PDF doesn't say which paper it is." : "This page doesn't say which paper it is.";
    const got = await findPaper({ title: "Which paper is this?", text, query: trouble ? "" : paper.title, start: paper, ok: true });
    if (!got) {
      return null;
    }
    paper = Cite.merge(got[0], { link: paper.link });
  }
  const [{ id, fresh }] = await Papers.add([paper]);
  const get = async () => (await Papers.all()).find(p => p.id == id);
  let row = await get();
  const show = { label: "Open library", run: () => window.komodo.go({ view: "tables", papers: true, paper: id }) };
  const { file } = about.found;
  const from = about.pdf ? about.url : file && pageKey(file);
  from && Papers.sources.set(id, [...new Set([...(Papers.sources.get(id) ?? []), from])]);
  let word = fresh ? "Saved" : "It was in your library already";
  if (!row.pdf && (about.pdf || file)) {
    try {
      about.pdf || toast(`${word}. Getting the PDF…`);
      if (about.pdf && about.url.startsWith("file:")) {
        await Papers.attach(row, Services.io.newURI(about.url).QueryInterface(Ci.nsIFileURL).file.path);
      } else if (about.pdf) {
        const blob = await actor.bytes();
        await Papers.keep(row, new Uint8Array(await blob.arrayBuffer()));
      } else {
        await Papers.download(row, file, browser);
      }
      word = fresh ? "Saved with its PDF" : "PDF added to the one in your library";
    } catch (e) {
      console.warn("Komodo: no PDF", e);
      word = `${word}, but not the PDF. Open the PDF and save again to add it`;
    }
  }
  row = await get();
  toast(`${word}: “${cut(row.title, 70)}”`, show);
  trouble && fresh && toast("Its details came from the page, because the lookup didn't work. Check them when you cite it.");
  return row;
}

// ---- Notes about a paper ----

const yaml = s => `"${String(s).replace(/\s+/g, " ").replaceAll('"', "'")}"`;
const target = u => u.replace(/\(/g, "%28").replace(/\)/g, "%29");

/** Opens the note about a paper. The first time, it starts one. key: a page that shows the paper. */
export async function openNote(p, key = null) {
  await Vault.scan();
  const name = /\[\[([^\]|#]+)/.exec(p.note ?? "")?.[1];
  const known = name && Vault.resolve(name);
  if (known) {
    window.komodo.go({ view: "notes", note: known });
    return;
  }
  const uri = Papers.uri(p);
  const where = [uri, p.link && pageKey(p.link), key, ...(Papers.sources.get(p.id) ?? [])].filter(Boolean);
  if (uri) {
    // The PDF's marks may have been made where it was online.
    for (const s of await Sites.all()) {
      s.pdf && [s.key, ...(s.was ?? [])].some(k => where.includes(k)) && where.push(s.key);
    }
  }
  const urls = [...new Set(where)].map(u => `'${u.replaceAll("'", "''")}'`);
  const links = [p.doi && `[${p.doi}](${target(Cite.doiLink(p.doi))})`, !p.doi && p.link && `[Link](${target(p.link)})`, uri && `[PDF](${target(uri)})`].filter(Boolean);
  const text = [
    `---\ntitle: ${yaml(p.title)}\nauthors: ${yaml(p.authors ?? "")}\nyear: ${p.year ?? ""}\ntags: [${["paper", ...String(p.tags ?? "").split(",").map(t => t.trim().replace(/[^\p{L}\p{N}_/-]+/gu, "-")).filter(Boolean)].join(", ")}]\n---`,
    `# ${p.title}`,
    `${[Cite.short(p), p.journal && `*${p.journal.replace(/([*_])/g, "\\$1")}*`, p.year].filter(Boolean).join(", ")}${links.length ? `  \n${links.join(" · ")}` : ""}`,
    "## Notes\n\n",
    ...(urls.length ? [`## Marked in the paper\n\n\`\`\`sql live\nSELECT words, pdf_page AS page, kind FROM page_marks\nWHERE url IN (${urls.join(", ")})\nORDER BY pdf_page\n\`\`\``] : []),
  ].join("\n\n");
  const rel = await Vault.create(Papers.fileName(p), { dir: "Papers", text: `${text}\n` });
  await Papers.update(p.id, { note: `[[${Vault.nameFor(rel)}]]` });
  const notes = window.komodo.show("notes");
  await notes.open(rel);
  // Ready to type, under Notes.
  const view = notes.ed?.view;
  const at = view?.state.doc.toString().indexOf("\n## Notes\n\n");
  at > 0 && notes.rel == rel && view.dispatch({ selection: { anchor: at + 11 }, scrollIntoView: true });
  notes.ed?.focus();
}

// ---- Citations ----

async function copyCite(papers, s) {
  Services.prefs.setStringPref(STYLE, s);
  const all = papers.map(p => Cite.cite(p, s));
  const many = all.length > 1;
  await navigator.clipboard.write([new ClipboardItem({
    "text/plain": new Blob([all.map((c, i) => (many ? `${i + 1}. ` : "") + c.text).join("\n")], { type: "text/plain" }),
    "text/html": new Blob([many ? `<ol>${all.map(c => `<li>${c.html}</li>`).join("")}</ol>` : all[0].html], { type: "text/html" }),
  })]);
  toast(many ? `Copied ${all.length} citations, ${Cite.STYLES[s]}` : `Copied, ${Cite.STYLES[s]}`);
}

const inText = p => {
  const link = p.doi ? Cite.doiLink(p.doi) : p.link;
  const name = Cite.label(p).replace(/([[\]\\])/g, "\\$1");
  return link ? `[${name}](${target(link)})` : `(${name})`;
};

const citeItems = papers => [
  ...Object.entries(Cite.STYLES).map(([k, l]) => ({ label: `Copy as ${l}`, checked: k == style(), run: () => copyCite(papers, k).catch(fail) })),
  null,
  { label: "Copy as BibTeX", run: () => { navigator.clipboard.writeText(Cite.toBibTeX(papers)); toast("Copied"); } },
  papers.length == 1 && { label: "Copy for a note", run: () => { navigator.clipboard.writeText(inText(papers[0])); toast("Copied. It links to the paper."); } },
].filter(x => x !== false);

async function exportList(papers) {
  const path = await pickFile({ title: `Export ${papers.length == 1 ? "1 paper" : `${papers.length} papers`}`, mode: "save", name: "Papers.bib", filters: [["BibTeX", "*.bib"], ["RIS (EndNote, Zotero, Mendeley)", "*.ris"]] });
  if (path) {
    await IOUtils.writeUTF8(path, /\.ris$/i.test(path) ? Cite.toRIS(papers) : Cite.toBibTeX(papers), { tmpPath: `${path}.tmp` });
    toast("Exported", { label: "Show it", run: async () => (await IOUtils.getFile(path)).reveal() });
  }
}

/** Adds everything from a .bib or .ris file, which is what other programs export. */
export async function importList() {
  const path = await pickFile({ title: "Import papers", filters: [["BibTeX and RIS", "*.bib; *.ris; *.txt"]] });
  if (!path) {
    return 0;
  }
  const bytes = await IOUtils.read(path);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("windows-1252").decode(bytes);
  }
  const papers = Cite.readList(text);
  if (!papers.length) {
    throw new Error("There are no papers in that file. It should be a .bib or .ris file.");
  }
  const got = await Papers.add(papers);
  const n = got.filter(g => g.fresh).length;
  toast(`${n == 1 ? "1 paper" : `${n} papers`} added${n < got.length ? `. ${got.length - n} you had already` : ""}`);
  return n;
}

/** Lets you pick a paper from the library. */
function choose(all) {
  return new Promise(resolve => {
    let result = null;
    const list = h("div", { class: "found-papers" });
    const fill = () => {
      const hits = filter(all, input.value).slice(0, 60);
      list.replaceChildren(...(hits.length ? hits.map(p => h("button", { type: "button", class: "item", onclick: () => { result = p; dialog.close(); } },
        h("span", { class: "name" }, p.title), h("span", { class: "sub" }, [Cite.short(p), p.journal, p.year].filter(Boolean).join(" · ")))) : [h("p", { class: "hint" }, "Nothing found.")]));
    };
    const input = h("input", { type: "text", placeholder: "Search your papers", "aria-label": "Search your papers", spellcheck: false, oninput: fill });
    const dialog = h("dialog", { class: "find-paper" }, h("form", { onsubmit: e => { e.preventDefault(); list.querySelector("button")?.click(); } },
      h("h2", {}, "Cite a paper"), input, list, h("div", { class: "row end" }, h("button", { type: "button", onclick: () => dialog.close() }, "Cancel"))));
    dialog.addEventListener("close", () => { dialog.remove(); resolve(result); });
    document.body.append(dialog);
    dialog.showModal();
    fill();
    input.focus();
  });
}

/** Text to put in a note for a paper you pick, or null. */
export async function citeInNote() {
  const all = await Papers.all();
  if (!all.length) {
    toast("Your library is empty. Open a paper and press Save in the Page tab.");
    return null;
  }
  const p = await choose(all);
  return p && inText(p);
}

const HEAD = /^#{1,6}[ \t]+(?:references|bibliography|literature)[ \t]*$/im;

/**
 * The reference list for a note: every paper from the library that it links to,
 * in the order they come up. Returns {from, to, insert, count} to change it with.
 */
export async function references(text) {
  const m = HEAD.exec(text);
  let [from, to] = [text.trimEnd().length, text.length];
  if (m) {
    from = m.index;
    const level = /^#+/.exec(m[0])[0].length;
    const next = new RegExp(`^#{1,${level}}[ \\t]`, "m").exec(text.slice(from + m[0].length));
    to = next ? from + m[0].length + next.index : text.length;
  }
  const body = `${text.slice(0, from)}\n${m ? text.slice(to) : ""}`;
  const all = await Papers.all();
  const seen = new Set();
  const out = [];
  for (const [url] of body.matchAll(/https?:\/\/(?:[^\s()<>\]]|\([^\s()<>]*\))+/g)) {
    const doi = Cite.doiIn(url);
    const key = pageKey(url);
    const p = all.find(q => Cite.sameDoi(q.doi, doi)) ?? all.find(q => q.link && pageKey(q.link) == key);
    if (p && !seen.has(p.id)) {
      seen.add(p.id);
      out.push(p);
    }
  }
  if (!out.length) {
    return null;
  }
  const list = out.map((p, i) => `${i + 1}. ${Cite.cite(p, style()).markdown}`).join("\n");
  const rest = m && text.slice(to).trim();
  return { from, to, insert: `${m ? "" : text.trim() ? "\n\n" : ""}${m ? m[0].trimEnd() : "## References"}\n\n${list}\n${rest ? "\n" : ""}`, count: out.length };
}

// ---- The list ----

function filter(all, q, status = "") {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter(p => {
    if (status && p.status != status) {
      return false;
    }
    p.hay ??= [p.title, p.authors, p.journal, p.abbreviation, p.year, p.doi, p.publisher, p.editors, p.abstract, String(p.tags ?? "").split(/\s*,\s*/).filter(Boolean).map(t => `#${t}`).join(" ")].filter(Boolean).join("\n").toLowerCase();
    p.flat ??= p.hay.normalize("NFKD").replace(/\p{M}/gu, "");
    return words.every(w => p.hay.includes(w) || p.flat.includes(w));
  });
}

const SORTS = { added: "Newest first", year: "Year", authors: "Author", title: "Title" };
const ORDER = { added: (a, b) => b.id - a.id, year: (a, b) => (b.year ?? 0) - (a.year ?? 0) || b.id - a.id, authors: (a, b) => (a.authors || "\uffff").localeCompare(b.authors || "\uffff") || (a.year ?? 0) - (b.year ?? 0), title: (a, b) => (a.title ?? "").localeCompare(b.title ?? "") };

export class PapersView {
  all = [];
  shown = [];
  open = null; // the one that shows its details
  sort = "added";
  many = 100;

  constructor(tables) {
    this.tables = tables;
    this.query = h("input", { type: "search", placeholder: "Search papers", "aria-label": "Search papers", spellcheck: false, oninput: debounce(() => { this.many = 100; this.fill(); }, 120) });
    this.status = h("select", { "aria-label": "Which papers", onchange: () => { this.many = 100; this.fill(); } }, ["", ...STATUS].map(s => h("option", { value: s }, s || "All")));
    this.count = h("div", { class: "where" });
    this.list = h("div", { class: "wrap papers-list", onscroll: () => this.list.scrollTop + this.list.clientHeight > this.list.scrollHeight - 500 && this.many < this.shown.length && ((this.many += 100), this.fill()) });
    this.el = h("section", { class: "main papers" },
      h("div", { class: "tools" },
        button("back", "Back", () => tables.close(), { class: "ib back" }),
        h("div", { class: "head" }, h("div", { class: "title" }, "Papers"), this.count),
        button("plus", "Add a paper", () => this.add()),
        button("more", "More", e => this.menu(e.currentTarget))),
      h("div", { class: "narrow" }, h("div", { class: "field" }, icon("search"), this.query), this.status),
      this.list);
    const again = debounce(() => this.el.isConnected && this.load(), 80);
    DB.listen(what => (what == "tables" || what == "all") && again());
  }

  /** id: a paper to show. */
  async load(id = null) {
    try {
      this.all = await Papers.all();
    } catch (e) {
      this.list.replaceChildren(h("p", { class: "hint error" }, plain(e)));
      return;
    }
    if (id) {
      this.open = id;
      this.query.value = this.status.value = "";
      this.many = Math.max(100, this.all.findIndex(p => p.id == id) + 20);
      this.sort = "added";
    }
    this.fill();
    id && this.list.querySelector(".paper.open")?.scrollIntoView({ block: "center" });
  }

  fill() {
    const { all, list } = this;
    this.shown = filter(all, this.query.value, this.status.value).sort(ORDER[this.sort]);
    const n = this.shown.length;
    this.count.textContent = !all.length ? "" : n == all.length ? (n == 1 ? "1 paper" : `${n.toLocaleString()} papers`) : `${n.toLocaleString()} of ${all.length.toLocaleString()}`;
    this.status.hidden = !all.length;
    const top = list.scrollTop;
    list.replaceChildren(...(n ? this.shown.slice(0, this.many).map(p => this.row(p)) : [all.length ? h("p", { class: "hint" }, "Nothing found.") : this.welcome()]));
    list.scrollTop = top;
  }

  welcome() {
    return h("div", { class: "welcome" },
      h("h2", {}, "Your papers"),
      h("p", {}, "Open a paper, on its website or as a PDF, and press Save in the Page tab. Its title, authors and DOI are filled in for you, and the PDF is kept with it."),
      h("div", { class: "row" },
        h("button", { type: "button", class: "solid", onclick: () => this.add() }, "Add by DOI or title"),
        h("button", { type: "button", onclick: () => this.bring() }, "Import from Zotero, Mendeley…")),
      h("p", { class: "hint" }, "Details are looked up at Crossref and doi.org, which only get the DOI or title. The library itself stays on this computer, as an ordinary table and a folder of PDFs."));
  }

  row(p) {
    const open = this.open == p.id;
    const uri = Papers.uri(p);
    const tags = String(p.tags ?? "").split(/\s*,\s*/).filter(Boolean);
    const from = [[Cite.short(p), p.year].filter(Boolean).join(" "), p.abbreviation || p.journal || p.publisher].filter(Boolean).join(" · ");
    const e = h("div", { class: `paper${open ? " open" : ""}`, data: { id: p.id }, oncontextmenu: ev => { ev.preventDefault(); this.menuFor(p, null, { x: ev.clientX, y: ev.clientY }); } },
      h("div", { class: "line" },
        h("button", { type: "button", class: "named", "aria-expanded": String(open), onclick: () => { this.open = open ? null : p.id; this.fill(); this.list.querySelector(`[data-id="${p.id}"] .named`)?.focus(); } },
          h("b", {}, p.title || p.doi || "No title"), h("span", { class: "sub" }, from)),
        p.status && p.status != "Read" && h("span", { class: `state${p.status == "Reading" ? " now" : ""}` }, p.status),
        uri && button("pdf", "Open the PDF", ev => this.pdf(p, ev)),
        button(p.note ? "notes" : "edit", p.note ? "Open your note" : "Start a note", () => openNote(p).catch(fail)),
        button("cite", "Cite", ev => menu(ev.currentTarget, citeItems([p])))));
    if (open) {
      const link = p.doi ? Cite.doiLink(p.doi) : p.link;
      e.append(h("div", { class: "more-about" },
        p.authors && h("p", { class: "who" }, Cite.names(p.authors).map(a => a.group ?? [a.given, a.family, a.suffix].filter(Boolean).join(" ")).join(", ")),
        h("p", { class: "cited" }, Cite.cite(p, style()).text),
        tags.length > 0 && h("div", { class: "tags" }, tags.map(t => h("button", { type: "button", onclick: () => { this.query.value = `#${t}`; this.fill(); } }, `#${t}`))),
        p.abstract && h("p", { class: "abstract" }, p.abstract),
        h("div", { class: "row" },
          uri ? h("button", { type: "button", onclick: ev => this.pdf(p, ev) }, "Open PDF") : h("button", { type: "button", onclick: () => this.attach(p) }, "Add a PDF…"),
          link && h("button", { type: "button", onclick: ev => openLink(link, ev) }, "Open website"),
          h("button", { type: "button", onclick: () => this.change(p) }, "Edit"),
          h("select", { "aria-label": "Status", onchange: ev => Papers.update(p.id, { status: ev.target.value }).catch(fail) }, [...(p.status && !STATUS.includes(p.status) ? [p.status] : []), ...STATUS].map(s => h("option", { value: s, selected: s == p.status }, s))),
          button("more", "More", ev => this.menuFor(p, ev.currentTarget)))));
    }
    return e;
  }

  menuFor(p, anchor, at = null) {
    const uri = Papers.uri(p);
    menu(anchor, [
      { label: p.note ? "Open your note" : "Start a note", run: () => openNote(p).catch(fail) },
      { label: "Edit details…", run: () => this.change(p) },
      p.doi && { label: "Look up its details again", run: () => this.again(p) },
      { label: uri ? "Use another PDF…" : "Add a PDF…", run: () => this.attach(p) },
      uri && { label: "Show the PDF in its folder", run: async () => { try { (await IOUtils.getFile(Papers.path(p))).reveal(); } catch (e) { fail(e); } } },
      { label: "Remind me about this…", run: () => window.komodo.go({ view: "reminders", remind: { title: p.title, link: uri ?? (p.doi ? Cite.doiLink(p.doi) : p.link ?? "") } }) },
      null,
      ...citeItems([p]),
      null,
      { label: "Take out of the library", danger: true, run: () => this.drop(p) },
    ].filter(x => x !== false && x !== "" && x !== undefined && (x === null || x.label)), at);
  }

  menu(anchor) {
    const { shown, all } = this;
    const some = shown.length && shown.length < all.length ? `these ${shown.length}` : "all";
    menu(anchor, [
      { label: "Import from Zotero, Mendeley…", run: () => this.bring() },
      shown.length > 0 && { label: `Export ${some}…`, run: () => exportList(shown).catch(fail) },
      shown.length > 0 && { label: `Copy ${some} as a reference list`, run: () => copyCite(shown, style()).catch(fail) },
      null,
      ...Object.entries(SORTS).map(([k, label]) => ({ label, checked: this.sort == k, run: () => { this.sort = k; this.fill(); } })),
      null,
      all.length > 0 && { label: "Show as a table", run: () => this.tables.open(Papers.table) },
      { label: "Open the folder with the PDFs", run: async () => { await IOUtils.makeDirectory(Papers.folder, { createAncestors: true }); (await IOUtils.getFile(Papers.folder)).launch(); } },
    ].filter(x => x !== false));
  }

  async pdf(p, e) {
    const path = Papers.path(p);
    if (path && (await IOUtils.exists(path))) {
      openLink(Papers.uri(p), e);
    } else {
      toast("The PDF isn't there any more.", { label: "Pick it…", run: () => this.attach(p) }, { error: false });
    }
  }

  async add() {
    try {
      const got = await findPaper();
      if (got) {
        const out = await Papers.add(got);
        const n = out.filter(o => o.fresh).length;
        toast(n ? (out.length == 1 ? "Added" : `${n} papers added`) : "It's in your library already");
        await this.load(out.length == 1 ? out[0].id : null);
        out.length > 1 && (this.list.scrollTop = 0);
      }
    } catch (e) {
      fail(e);
    }
  }

  bring() {
    importList().then(n => n && this.load(), fail);
  }

  async change(p) {
    const v = await edit(p);
    v && Papers.update(p.id, v).catch(fail);
  }

  /** Fresh details from Crossref. What you added yourself stays. */
  async again(p) {
    try {
      const q = await Papers.lookup(p.doi);
      if (!q) {
        throw new Error(`Nobody knows ${p.doi}. Check it for a typo.`);
      }
      const old = Object.fromEntries(Object.keys(q).map(k => [k, p[k]]));
      await Papers.update(p.id, Object.fromEntries(Object.entries(q).filter(([, v]) => v != null && v !== "")));
      toast("Details updated", { label: "Undo", run: () => Papers.update(p.id, old).catch(fail) });
    } catch (e) {
      fail(e);
    }
  }

  async attach(p) {
    try {
      const path = await pickFile({ title: "Pick the PDF of this paper", filters: [["PDF", "*.pdf"]] });
      if (path) {
        await Papers.attach(p, path);
        toast("PDF added");
      }
    } catch (e) {
      fail(e);
    }
  }

  async drop(p) {
    try {
      const undo = await Papers.remove([p.id]);
      toast(p.pdf ? "Taken out. Its PDF is still in the folder." : "Taken out", { label: "Undo", run: () => undo().catch(fail) });
    } catch (e) {
      fail(e);
    }
  }
}
