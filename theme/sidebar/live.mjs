/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Live tables: a ```sql live block in a note, shown as what it finds. Also the
 * cells they share with the SQL box, where links lead somewhere and boxes tick.
 */

const { KomodoTables: DB, quote } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
const { KomodoReminders, when } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoReminders.sys.mjs");
const { KomodoVault: Vault } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
const { KomodoProjects } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoProjects.sys.mjs");
const { KomodoSites: Sites } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoSites.sys.mjs");
import { ask, debounce, fail, h, openLink, plain, toast } from "./ui.mjs";

const MAX = 200;
const shown = new Set(); // WeakRefs to the ones on a page
const last = new Map(); // sql -> {result, html height}, so nothing blinks

/** Goes to whatever a link in a table is about. */
export function lead({ note, tag, url }, e) {
  if (note) {
    const rel = Vault.resolve(note);
    rel ? window.komodo.go({ view: "notes", note: rel }) : toast(`There's no note called “${note}” any more.`);
  } else if (tag) {
    window.komodo.go({ view: "notes", tag });
  } else if (url) {
    openLink(url, e);
  }
}

async function tick(box, value) {
  const [, kind, , id, path] = /^([trp]):(\d):(\d+)(?::([\s\S]+))?$/.exec(value);
  try {
    if (kind == "r") {
      await KomodoReminders.done(Number(id));
      toast("Done", { label: "Undo", run: () => KomodoReminders.undone(Number(id)).catch(fail) });
    } else if (kind == "p") {
      await KomodoProjects.tick(Number(path), Number(id), box.checked);
    } else if (!(await (path.startsWith("site:") ? Sites.tick(path.slice(5), Number(id), box.checked) : Vault.tick(path, Number(id), box.checked)))) {
      toast("That task has changed in the note, so I didn't touch it.");
      box.checked = !box.checked;
      redo();
    }
  } catch (err) {
    box.checked = !box.checked;
    fail(err);
  }
}

const link = (text, data) => h("a", { class: data.tag ? "tag" : data.note ? "wiki" : null, role: "link", tabindex: "0", data }, text);

/** One value as a table cell. name: its column. */
export function cell(value, name) {
  const col = name.toLowerCase();
  if (value == null) {
    return h("td", { class: "empty" });
  }
  if (col == "tick" && /^[trp]:\d:\d/.test(value)) {
    return h("td", { class: "tickbox" }, h("input", { type: "checkbox", checked: value[2] == "1", "aria-label": "Done",
      onchange: e => tick(e.target, value), onmousedown: e => e.stopPropagation() }));
  }
  if (typeof value == "number") {
    return h("td", { class: "n" }, Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(12))));
  }
  const s = typeof value == "object" ? "[data]" : String(value);
  const whole = /^\[\[([^\]\n]+)\]\]$/.exec(s);
  if (/^(https?|file):\/\/\S+$/i.test(s)) {
    return h("td", {}, link(s.replace(/^\w+:\/\/(www\.)?/i, "").slice(0, 60), { url: s }));
  }
  if (whole || col == "note") {
    const t = whole?.[1] ?? s;
    const a = link(t.replace(/^.*[|/]/, ""), { note: t.split("|")[0] });
    a.title = a.dataset.note;
    return h("td", {}, a);
  }
  if (col == "tag" || col == "tags") {
    return h("td", { class: "tags" }, s.split(/,\s*/).filter(Boolean).map(t => link(`#${t}`, { tag: t })));
  }
  if (col == "due" && /^\d{4}-\d\d-\d\d/.test(s)) {
    const today = new Date();
    const late = s.slice(0, 10) < `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const full = s.length > 10 ? when(s) : when(`${s} 00:00`).replace(/,[^,]*$/, "");
    return h("td", { class: `due${late ? " late" : ""}`, title: s }, full || s);
  }
  return h("td", {}, s.length > 300 ? `${s.slice(0, 300)}…` : s);
}

function paint(el, r) {
  const { columns, rows, more } = r;
  el.replaceChildren(...[
    !rows.length ? h("p", { class: "hint" }, "Nothing here right now.") : h("div", { class: "kd-live-scroll" }, h("table", {},
      h("thead", {}, h("tr", {}, columns.map(c => h("th", {}, c.toLowerCase() == "tick" ? "" : c)))),
      h("tbody", {}, rows.map(row => h("tr", {}, row.map((v, i) => cell(v, columns[i]))))))),
    more && h("p", { class: "hint" }, `The first ${rows.length}`),
  ].filter(Boolean));
}

async function run(el) {
  const { sql } = el.dataset;
  const turn = (el.turn = {});
  try {
    const r = await DB.peek(sql, MAX);
    if (turn != el.turn) {
      return;
    }
    const sig = JSON.stringify(r);
    if (el.sig == sig) {
      return;
    }
    el.sig = sig;
    paint(el, r);
    last.delete(sql);
    last.set(sql, { r, sig, tall: el.getBoundingClientRect().height });
    if (last.size > 100) {
      last.delete(last.keys().next().value);
    }
  } catch (e) {
    if (turn != el.turn) {
      return;
    }
    el.sig = null;
    el.replaceChildren(h("p", { class: "hint error" }, plain(e)));
  }
  el.resized?.();
}

/** Turns an element with data-sql into a live table. resized: called when its height changes. */
export function live(el, resized = null) {
  el.resized = resized;
  el.addEventListener("click", e => {
    const a = e.target.closest("a");
    if (a) {
      e.preventDefault();
      e.stopPropagation();
      lead(a.dataset, e);
    }
  });
  const old = last.get(el.dataset.sql);
  if (old) {
    paint(el, old.r);
    el.sig = old.sig;
  } else {
    el.replaceChildren(h("p", { class: "hint" }, "Looking…"));
  }
  shown.add(new WeakRef(el));
  run(el);
  return el;
}

export const height = sql => last.get(sql)?.tall ?? 60;

/** Something changed somewhere: ask again, for the ones in sight. */
const redo = debounce(() => {
  for (const ref of shown) {
    const el = ref.deref();
    if (!el || (!el.isConnected && el.seen)) {
      shown.delete(ref);
    } else if (el.isConnected) {
      el.seen = true;
      run(el);
    }
  }
}, 500);
DB.listen(what => what != "queries" && what != "notified" && redo());
Vault.listen(e => ["list", "text", "moved", "root"].includes(e.type) && shown.size && redo());
Sites.listen(() => shown.size && redo());

const block = sql => `\`\`\`sql live\n${sql}\n\`\`\``;

/** Ready-made ones to put in a note. insert(text) */
export function starters(insert) {
  const put = sql => insert(block(sql));
  return [
    { label: "Everything to do", run: () => put("SELECT tick, what, due, note\nFROM todo\nORDER BY due IS NULL, due") },
    { label: "Notes with a tag…", run: async () => {
      const tags = (await Vault.tags()).slice(0, 200);
      if (!tags.length) {
        toast("No tags yet. Write #anything in a note to make one.");
        return;
      }
      const r = await ask({ title: "Notes with a tag", ok: "Insert", fields: [{ name: "tag", label: "Tag", type: "select", options: tags.map(([t, n]) => [t, `#${t} (${n})`]) }] });
      r && put(`SELECT notes.note, notes.tags, notes.modified\nFROM notes JOIN note_tags USING (path)\nWHERE tag = '${r.tag.replaceAll("'", "''")}'\nORDER BY modified DESC`);
    } },
    { label: "Recently changed notes", run: () => put("SELECT note, tags, modified\nFROM notes\nORDER BY modified DESC\nLIMIT 10") },
    { label: "Web pages I've marked", run: () => put("SELECT page, marked, url, modified\nFROM pages\nORDER BY modified DESC\nLIMIT 20") },
    { label: "Project tasks to do next", run: () => put("SELECT tick, task, project, finish, who\nFROM project_tasks\nWHERE ready\nORDER BY finish") },
    { label: "One of my tables…", run: async () => {
      const all = (await DB.exists()) ? await DB.list() : [];
      if (!all.length) {
        toast("No tables yet. Make one in the Tables tab first.");
        return;
      }
      const r = await ask({ title: "Show a table here", ok: "Insert", fields: [{ name: "t", label: "Table", type: "select", options: all.map(t => [t.name, t.name]) }] });
      r && put(`SELECT *\nFROM ${/^[a-z_]\w*$/i.test(r.t) ? r.t : quote(r.t)}\nLIMIT 50`);
    } },
    { label: "Something else (SQL)", run: () => put("SELECT note, words, backlinks\nFROM notes\nORDER BY backlinks DESC\nLIMIT 10") },
  ];
}
