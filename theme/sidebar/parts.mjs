/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The parts list: saving a part from a store's page, builds with what they cost, and prices. */

const { KomodoParts: Parts, STATUS } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoParts.sys.mjs");
const { amount, format, money, partKey, read } = ChromeUtils.importESModule("chrome://browser/content/komodo/shop.sys.mjs");
const { KomodoTables: DB, quote } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
const { KomodoProjects } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoProjects.sys.mjs");
import { ask, button, debounce, fail, h, icon, menu, openLink, pickFile, plain, toast, topWindow } from "./ui.mjs";

const LAST = "komodo.parts.build";
const FOLDED = "komodo.parts.folded";
const MONEYS = ["USD", "EUR", "GBP", "CAD", "AUD", "JPY", "CNY", "CHF", "SEK", "NOK", "DKK", "PLN", "CZK", "INR", "KRW", "SGD", "HKD", "NZD", "MXN", "BRL"];
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const near = (a, b) => Math.abs(a - b) < 0.005;
const number = n => String(Number(n.toFixed(4)));
const cents = n => (Math.abs(n * 100 - Math.round(n * 100)) < 1e-6 ? n.toFixed(2) : number(n));

/** Several currencies stay apart: nobody here knows today's rates. */
export function sum(parts) {
  const by = new Map();
  for (const p of parts) {
    p.total != null && by.set(p.currency || "USD", (by.get(p.currency || "USD") ?? 0) + p.total);
  }
  return [...by].sort((a, b) => b[1] - a[1]).map(([c, n]) => format(Math.round(n * 100) / 100, c)).join(" + ");
}

/** All about a part in one dialog. others: more prices that were on its page. */
async function edit(p, { title = "Edit part", ok = "Save", others = [], text = "" } = {}) {
  const builds = await Parts.builds();
  const projects = (await KomodoProjects.list().catch(() => [])).map(x => x.name).filter(n => n && !builds.includes(n));
  const mine = p.build ?? "";
  const names = [...new Set([mine, ...builds].filter(Boolean)), ...projects];
  const f = (name, label, more = {}) => ({ name, label, value: String(p[name] ?? ""), ...more });
  return ask({
    title, text, ok, wide: true, pairs: true,
    fields: [
      f("name", "Name", { full: true }),
      f("build", "Build", { type: "pick", options: [["", "None"], ...names.map(n => [n, n])], fresh: "New build…", placeholder: "Its name" }),
      f("status", "Status", { type: "select", value: p.status || STATUS[0], options: [...(p.status && !STATUS.includes(p.status) ? [p.status] : []), ...STATUS].map(s => [s, s]) }),
      f("price", "Price of one", { chips: others.map(o => ({ label: format(o.price, o.currency), set: { price: cents(o.price), currency: o.currency } })), value: p.price == null ? "" : cents(p.price) }),
      f("currency", "Currency", { type: "select", value: p.currency || "USD", options: [...new Set([p.currency || "USD", ...MONEYS])].map(c => [c, c]) }),
      f("qty", "How many", { value: number(p.qty ?? 1) }),
      f("number", "Part number"),
      f("store", "Store"), f("notes", "Notes"),
      f("link", "Link", { full: true }),
    ],
    check: v => {
      const out = Object.fromEntries(Object.entries(v).map(([k, s]) => [k, s.replace(/\s+/g, " ").trim()]));
      if (!out.name) {
        throw new Error("It needs a name.");
      }
      const num = (s, what) => {
        const m = money(s);
        const n = m ? m.price : amount(s);
        if (n === null) {
          throw new Error(`${what} should be a number.`);
        }
        m?.currency && (out.currency = m.currency);
        return n;
      };
      out.price = out.price ? num(out.price, "The price") : null;
      out.qty = out.qty ? num(out.qty, "How many") : 1;
      if (out.link && !/^https?:\/\/\S+$/i.test(out.link)) {
        throw new Error("The link should start with https://");
      }
      return out;
    },
  });
}

/** Saves what a store's page sells. raw: from the page, see gather(). Resolves to the part's id, or null. */
export async function savePart(url, raw) {
  const p = raw ? read(raw, url) : { name: "", link: url };
  let build = Services.prefs.getStringPref(LAST, "");
  const have = await Parts.at(p.link);
  const text = p.price == null ? "I couldn't find the price on this page, so type it in." : !p.sure && p.others?.length ? "There's more than one price on this page. Check that it's the right one." : "";
  const v = await edit({ ...p, build }, { title: "Add to your parts list", ok: "Add", others: p.others ?? [], text: [text, have.length && `You have it ${have.map(q => `${q.build ? `in ${q.build}` : "with no build"} (${number(q.qty)} × ${q.price == null ? "no price" : format(q.price, q.currency)}${q.status ? `, ${q.status.toLowerCase()}` : ""})`).join(" and ")}.`].filter(Boolean).join(" ") });
  if (!v) {
    return null;
  }
  build = v.build;
  Services.prefs.setStringPref(LAST, build);
  const { id, qty, fresh } = await Parts.add(v);
  const total = sum((await Parts.all()).filter(q => q.build == build));
  toast(`${fresh ? "Added" : `You had it already, so now it's ${number(qty)} of them`}${total ? `. ${build || "Parts without a build"}: ${total}` : ""}`, { label: "Open list", run: () => window.komodo.go({ view: "tables", parts: true, part: id }) });
  return id;
}

/** SQL for a build's parts in a note, with the total under them. */
export function listSQL(build, currency = "USD") {
  const t = /^[a-z_]\w*$/i.test(Parts.table) ? Parts.table : quote(Parts.table);
  const where = build ? `WHERE Build = '${build.replaceAll("'", "''")}'` : "WHERE coalesce(Build, '') = ''";
  const sign = { USD: "$", EUR: "€", GBP: "£", CAD: "CA$", AUD: "A$" }[currency];
  const show = x => (sign ? `printf('${sign}%,.2f', ${x})` : `printf('%,.2f ${currency.replace(/[^A-Z]/g, "")}', ${x})`);
  return `SELECT Name, Qty, ${show("Price")} AS Price, ${show("Total")} AS Total, Status, Link\nFROM ${t}\n${where}\nUNION ALL\nSELECT 'Total', NULL, NULL, ${show("sum(Total)")}, NULL, NULL\nFROM ${t}\n${where}`;
}

/** Lets you pick a build. Resolves to SQL for a note, or null. */
export async function pickList() {
  const all = await Parts.all();
  if (!all.length) {
    toast("Your parts list is empty. Open a store's page and press Add to parts list in the Page tab.");
    return null;
  }
  const names = [...new Set(all.map(p => p.build))].sort((a, b) => a.localeCompare(b));
  const r = names.length > 1 ? await ask({ title: "Parts for a build", ok: "Insert", fields: [{ name: "b", label: "Build", type: "select", value: Services.prefs.getStringPref(LAST, ""), options: names.map(n => [n, n || "Without a build"]) }] }) : { b: names[0] };
  return r && listSQL(r.b, all.find(p => p.build == r.b && p.currency)?.currency ?? "USD");
}

const csv = v => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : /^[=+\-@]/.test(String(v)) && typeof v == "string" ? `"'${v.replaceAll('"', '""')}"` : String(v));

// ---- The list ----

export class PartsView {
  all = [];
  shown = [];
  open = null; // the one that shows its details
  checking = null;
  shut = new Set(); // parts whose store didn't answer the last check
  folded = new Set(JSON.parse(Services.prefs.getStringPref(FOLDED, "[]")));

  constructor(tables) {
    this.tables = tables;
    this.query = h("input", { type: "search", placeholder: "Search parts", "aria-label": "Search parts", spellcheck: false, oninput: debounce(() => this.fill(), 120) });
    this.status = h("select", { "aria-label": "Which parts", onchange: () => this.fill() }, ["", ...STATUS].map(s => h("option", { value: s }, s || "All")));
    this.count = h("div", { class: "where" });
    this.list = h("div", { class: "wrap parts-list" });
    this.foot = h("div", { class: "parts-foot" });
    this.checker = button("repeat", "Check prices", () => this.check());
    this.el = h("section", { class: "main papers parts" },
      h("div", { class: "tools" },
        button("back", "Back", () => tables.close(), { class: "ib back" }),
        h("div", { class: "head" }, h("div", { class: "title" }, "Parts"), this.count),
        this.checker,
        button("plus", "Add a part", () => this.add()),
        button("more", "More", e => this.menu(e.currentTarget))),
      h("div", { class: "narrow" }, h("div", { class: "field" }, icon("search"), this.query), this.status),
      this.list, this.foot);
    const again = debounce(() => this.el.isConnected && this.load(), 80);
    DB.listen(what => (what == "tables" || what == "all") && again());
  }

  /** id: a part to show. */
  async load(id = null) {
    try {
      [this.all, this.past] = await Promise.all([Parts.all(), Parts.history()]);
    } catch (e) {
      this.list.replaceChildren(h("p", { class: "hint error" }, plain(e)));
      return;
    }
    if (id) {
      this.open = id;
      this.query.value = this.status.value = "";
      this.folded.delete(this.all.find(p => p.id == id)?.build ?? "");
    }
    this.fill();
    id && this.list.querySelector(".part.open")?.scrollIntoView({ block: "center" });
  }

  fill() {
    const { all, list } = this;
    const words = this.query.value.toLowerCase().split(/\s+/).filter(Boolean);
    this.shown = all.filter(p => (!this.status.value || p.status == this.status.value) && words.every(w => `${p.name}\n${p.build}\n${p.store}\n${p.number}\n${p.notes}`.toLowerCase().includes(w)));
    const n = this.shown.length;
    this.count.textContent = !all.length ? "" : this.checking ? this.checking.text : n == all.length ? (n == 1 ? "1 part" : `${n} parts`) : `${n} of ${all.length}`;
    this.status.hidden = !all.length;
    this.checker.hidden = !all.length;
    const top = list.scrollTop;
    if (!n) {
      list.replaceChildren(all.length ? h("p", { class: "hint" }, "Nothing found.") : this.welcome());
      this.foot.replaceChildren();
      return;
    }
    const builds = new Map();
    this.shown.forEach(p => builds.set(p.build, [...(builds.get(p.build) ?? []), p]));
    const names = [...builds.keys()].sort((a, b) => !a - !b || a.localeCompare(b, undefined, { numeric: true }));
    const one = names.length == 1 && !names[0];
    list.replaceChildren(...names.map(b => this.build(b, builds.get(b), one, words.length > 0)));
    list.scrollTop = top;
    const parts = s => sum(this.shown.filter(p => (s == STATUS[0] ? !STATUS.slice(1).includes(p.status) : p.status == s)));
    this.foot.replaceChildren(...[...STATUS.map(s => [s, parts(s)]).filter(([, t]) => t), ["Everything", sum(this.shown)]].map(([s, t], i, a) =>
      (a.length > 2 || i == a.length - 1) && h("span", { class: i == a.length - 1 ? "all" : null }, `${s} `, h("b", {}, t || "no prices"))).filter(Boolean));
  }

  build(name, parts, bare, searching) {
    const open = searching || !this.folded.has(name);
    const left = parts.filter(p => p.status != "Got it").length;
    const total = sum(parts);
    const blank = parts.filter(p => p.price == null).length;
    return h("section", { class: "build" },
      !bare && h("button", { type: "button", class: "build-head", "aria-expanded": String(open), onclick: () => this.fold(name),
        oncontextmenu: e => { e.preventDefault(); this.buildMenu(name, parts, { x: e.clientX, y: e.clientY }); } },
        icon("chevron"), h("b", {}, name || "Without a build"),
        h("span", { class: "sub" }, [left ? `${parts.length - left} of ${parts.length} arrived` : "all arrived", blank && `${blank} without a price`].filter(Boolean).join(" · ")),
        h("span", { class: "sum" }, total)),
      open && parts.map(p => this.row(p)));
  }

  fold(name) {
    this.folded.has(name) ? this.folded.delete(name) : this.folded.add(name);
    Services.prefs.setStringPref(FOLDED, JSON.stringify([...this.folded].slice(-100)));
    this.fill();
    [...this.list.querySelectorAll(".build-head")].find(b => b.querySelector("b").textContent == (name || "Without a build"))?.focus();
  }

  welcome() {
    return h("div", { class: "welcome" },
      h("h2", {}, "Your parts list"),
      h("p", {}, "Open something in a store and press Add to parts list in the Page tab, or right-click the page. Its name, price and part number are filled in for you."),
      h("p", {}, "Put parts in a build to see what the whole thing costs, what's left to buy, and when a price changes."),
      h("div", { class: "row" }, h("button", { type: "button", class: "solid", onclick: () => this.add() }, "Type one in")),
      h("p", { class: "hint" }, "It's an ordinary table on this computer, so you can sort it, chart it, query it and show it in a note."));
  }

  past = new Map();

  row(p) {
    const open = this.open == p.id;
    const old = p.link ? (this.past.get(partKey(String(p.link))) ?? []).filter(x => x.currency == p.currency) : [];
    const before = p.status == STATUS[0] && old.length > 1 && near(old.at(-1).price, p.price ?? NaN) ? old.at(-2) : null;
    const diff = before ? p.price - before.price : 0;
    const step = STATUS[(STATUS.indexOf(p.status) + 1) % STATUS.length];
    const e = h("div", { class: `paper part${open ? " open" : ""}${p.status == "Got it" ? " got" : ""}`, data: { id: p.id }, oncontextmenu: ev => { ev.preventDefault(); this.menuFor(p, null, { x: ev.clientX, y: ev.clientY }); } },
      h("div", { class: "line" },
        h("button", { type: "button", class: `mark s${Math.max(0, STATUS.indexOf(p.status))}`, title: `${p.status || STATUS[0]}. Click for “${step}”`, "aria-label": `${p.status || STATUS[0]}. Change to ${step}`, onclick: () => Parts.update(p.id, { status: step }).catch(fail) }, p.status == "Got it" && icon("done")),
        h("button", { type: "button", class: "named", "aria-expanded": String(open), onclick: () => { this.open = open ? null : p.id; this.fill(); this.list.querySelector(`[data-id="${p.id}"] .named`)?.focus(); } },
          h("b", {}, p.name || p.link), h("span", { class: "sub" }, [p.store, p.number, this.shut.has(p.id) && "open its page to check the price"].filter(Boolean).join(" · "))),
        h("div", { class: "cost" }, h("b", {}, p.total == null ? "?" : format(p.total, p.currency)),
          h("span", { class: "sub" }, p.qty != 1 && p.price != null ? `${number(p.qty)} × ${format(p.price, p.currency)}` : p.qty != 1 ? `${number(p.qty)} of them` : "",
            diff != 0 && h("span", { class: diff < 0 ? "down" : "up", title: `${format(before.price, p.currency)} on ${before.at}` }, ` ${diff < 0 ? "▼" : "▲"} ${format(Math.abs(diff), p.currency)}`)))));
    if (open) {
      const change = d => Parts.update(p.id, { qty: Math.max(1, p.qty + d) }).catch(fail);
      const seen = old.length > 1 ? old.slice(-8).map(x => `${format(x.price, x.currency)} on ${x.at}`).join(", ") : "";
      e.append(h("div", { class: "more-about" },
        p.notes && h("p", {}, p.notes),
        (seen || p.checked) && h("p", { class: "cited" }, seen ? `Was ${seen}. ` : "", p.checked && p.status == STATUS[0] ? `Price from ${p.checked}.` : p.status != STATUS[0] && seen ? "It isn't checked any more since you bought it." : ""),
        h("div", { class: "row" },
          p.link && h("button", { type: "button", onclick: ev => openLink(p.link, ev) }, "Open page"),
          h("span", { class: "many" }, button("minus", "One less", () => change(-1), p.qty <= 1 ? { class: "ib", disabled: true } : {}), h("b", {}, number(p.qty)), button("plus", "One more", () => change(1))),
          h("button", { type: "button", onclick: () => this.change(p) }, "Edit"),
          h("select", { "aria-label": "Status", onchange: ev => Parts.update(p.id, { status: ev.target.value }).catch(fail) }, [...(p.status && !STATUS.includes(p.status) ? [p.status] : []), ...STATUS].map(s => h("option", { value: s, selected: s == p.status }, s))),
          button("more", "More", ev => this.menuFor(p, ev.currentTarget)))));
    }
    return e;
  }

  menuFor(p, anchor, at = null) {
    menu(anchor, [
      { label: "Edit…", run: () => this.change(p) },
      p.link && { label: "Open its page", run: () => openLink(p.link) },
      p.link && { label: "Copy link", run: () => { navigator.clipboard.writeText(p.link); toast("Copied"); } },
      { label: "Remind me about this…", run: () => window.komodo.go({ view: "reminders", remind: { title: p.name, link: p.link ?? "" } }) },
      null,
      ...STATUS.map(s => ({ label: s, checked: p.status == s, run: () => Parts.update(p.id, { status: s }).catch(fail) })),
      null,
      { label: "Take off the list", danger: true, run: () => this.drop([p]) },
    ].filter(x => x !== false && x !== undefined && x !== "" && (x === null || x.label)), at);
  }

  buildMenu(name, parts, at) {
    const ids = parts.map(p => p.id);
    menu(null, [
      { label: "Rename…", run: async () => {
        const r = await ask({ title: name ? "Rename build" : "Put these in a build", fields: [{ name: "n", label: "Name", value: name }], ok: "Rename" });
        r && Parts.updateAll(ids, { build: r.n.trim() }).catch(fail);
      } },
      { label: "Everything ordered", run: () => this.all_(parts.filter(p => p.status == STATUS[0]), STATUS[1]) },
      { label: "Everything's here", run: () => this.all_(parts, STATUS[2]) },
      { label: "Check these prices", run: () => this.check(parts) },
      { label: "Copy for a note", run: () => { navigator.clipboard.writeText(`\`\`\`sql live\n${listSQL(name, parts.find(p => p.currency)?.currency)}\n\`\`\``); toast("Copied. Paste it into any note, and it stays up to date."); } },
      null,
      { label: `Take all ${parts.length} off the list`, danger: true, run: () => this.drop(parts) },
    ], at);
  }

  all_(parts, status) {
    const old = parts.filter(p => p.status != status);
    old.length && Parts.updateAll(old.map(p => p.id), { status }).then(() => toast(`${old.length == 1 ? "1 part" : `${old.length} parts`}: ${status}`, { label: "Undo", run: async () => {
      for (const p of old) {
        await Parts.update(p.id, { status: p.status });
      }
    } })).catch(fail);
  }

  menu(anchor) {
    const { shown, all } = this;
    menu(anchor, [
      all.length > 0 && { label: "Check prices", run: () => this.check() },
      shown.length > 0 && { label: "Copy as a table (for Excel, email)", run: () => this.copy() },
      shown.length > 0 && { label: "Export CSV…", run: () => this.export().catch(fail) },
      shown.some(p => p.link && p.status == STATUS[0]) && { label: "Open what's left to buy", run: () => this.pages(shown.filter(p => p.link && p.status == STATUS[0])) },
      null,
      { label: "Type one in…", run: () => this.add() },
      all.length > 0 && { label: "Show as a table", run: () => this.tables.open(Parts.table) },
    ].filter(x => x !== false));
  }

  #cells() {
    return [["Build", "Name", "Part number", "Store", "Qty", "Price", "Total", "Currency", "Status", "Link", "Notes"], ...this.shown.map(p => [p.build, p.name, p.number, p.store, p.qty, p.price, p.total == null ? null : Number(p.total.toFixed(4)), p.currency, p.status, p.link, p.notes])];
  }

  async copy() {
    const rows = this.#cells();
    const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;");
    await navigator.clipboard.write([new ClipboardItem({
      "text/plain": new Blob([rows.map(r => r.map(v => String(v ?? "").replace(/[\t\n]+/g, " ")).join("\t")).join("\n")], { type: "text/plain" }),
      "text/html": new Blob([`<table>${rows.map((r, i) => `<tr>${r.map(v => (i ? `<td>${esc(v)}</td>` : `<th>${esc(v)}</th>`)).join("")}</tr>`).join("")}</table>`], { type: "text/html" }),
    })]).catch(fail);
    toast("Copied");
  }

  async export() {
    const path = await pickFile({ title: "Export the parts list", mode: "save", name: "Parts.csv", filters: [["CSV", "*.csv"]] });
    if (path) {
      await IOUtils.writeUTF8(path, `\ufeff${this.#cells().map(r => r.map(csv).join(",")).join("\r\n")}\r\n`, { tmpPath: `${path}.tmp` });
      toast("Exported", { label: "Show it", run: async () => (await IOUtils.getFile(path)).reveal() });
    }
  }

  async add() {
    const v = await edit({ build: Services.prefs.getStringPref(LAST, "") }, { title: "Add a part", ok: "Add" });
    if (v) {
      Services.prefs.setStringPref(LAST, v.build);
      await Parts.add(v).then(r => this.load(r.id)).catch(fail);
    }
  }

  async change(p) {
    const v = await edit(p);
    v && Parts.update(p.id, v).catch(fail);
  }

  async drop(parts) {
    try {
      const undo = await Parts.remove(parts.map(p => p.id));
      toast(parts.length == 1 ? `Took “${cut(parts[0].name || "it", 50)}” off the list` : `Took ${parts.length} parts off the list`, { label: "Undo", run: () => undo().catch(fail) });
    } catch (e) {
      fail(e);
    }
  }

  /** Opens pages in the background, a few at a time so nothing drowns. */
  pages(parts) {
    const some = parts.slice(0, 10);
    for (const p of some) {
      topWindow().openWebLinkIn(p.link, "tab", { inBackground: true });
    }
    parts.length > some.length && toast(`Opened the first ${some.length} of ${parts.length}`);
  }

  async check(parts = this.shown) {
    if (this.checking) {
      this.checking.stop = true;
      return;
    }
    const mine = parts.filter(p => p.link && p.price != null && (p.status == STATUS[0] || !p.status));
    if (!mine.length) {
      toast("There's nothing left to buy that has a link and a price, so there's nothing to check.");
      return;
    }
    const me = (this.checking = { stop: false, text: "Checking prices…" });
    const look = () => {
      this.count.textContent = me.text;
      this.checker.title = "Stop checking";
      this.checker.replaceChildren(icon("close"));
    };
    look();
    try {
      const r = await Parts.check(mine, (n, all) => { me.text = `Checking prices, ${n} of ${all}…`; look(); }, () => me.stop);
      this.shut = new Set(r.shut.map(p => p.id));
      const said = [r.checked && (r.changed ? `${r.changed} of ${r.checked} ${r.changed == 1 ? "has" : "have"} a new price` : r.checked == 1 ? "Still the same price" : `All ${r.checked} still cost the same`),
        r.shut.length && `${r.shut.length == 1 ? "1 page has" : `${r.shut.length} pages have`} to be opened to see the price`].filter(Boolean).join(". ");
      const open = r.shut.slice(0, 10);
      toast(said || "Stopped", r.shut.length ? { label: open.length == 1 ? "Open it" : `Open ${open.length}`, run: () => this.pages(r.shut) } : null);
    } catch (e) {
      fail(e);
    } finally {
      this.checking = null;
      this.checker.title = "Check prices";
      this.checker.replaceChildren(icon("repeat"));
      this.load();
    }
  }
}
