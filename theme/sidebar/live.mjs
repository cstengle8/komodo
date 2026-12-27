/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Live tables: a ```sql live block in a note, shown as what it finds, and
 * ```chart and ```plot blocks, drawn. Also the
 * cells they share with the SQL box, where links lead somewhere and boxes tick.
 */

const { KomodoTables: DB, quote } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
const { KomodoReminders, when } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoReminders.sys.mjs");
const { KomodoVault: Vault } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
const { KomodoProjects } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoProjects.sys.mjs");
const { KomodoSites: Sites } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoSites.sys.mjs");
import { ask, button, debounce, fail, h, menu, openLink, plain, toast } from "./ui.mjs";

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

// ---- Charts ----

// Only for notes that have one.
const drawing = () => Promise.all([import("./chart.mjs"), import("./chartview.mjs")]);
const wide = new ResizeObserver(all => all.forEach(({ target: el }) => el.isConnected && el.data && el.clientWidth != el.wide && el.paint()));
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => shown.forEach(r => r.deref()?.paint?.()));

// ---- Plots ----

const plotting = () => Promise.all([import("./plot.mjs"), import("./chartview.mjs"), import("./equations.mjs"), import("./markdown.mjs"), import("./chart.mjs")]);

async function runPlot(el) {
  const code = el.dataset.chart;
  const key = `chart ${code}`;
  const turn = (el.turn = {});
  try {
    const [P, V, E, M, C] = await plotting();
    const p = P.read(code);
    const data = await P.points(p);
    if (turn != el.turn) {
      return;
    }
    const sig = JSON.stringify(data);
    if (el.sig == sig) {
      return;
    }
    el.sig = sig;
    if (el.plot) { // only the numbers changed
      el.plot.data = data;
      el.stage.redraw();
      return;
    }
    // Where it was left, if the note was only redrawn around it.
    const before = last.get(key);
    const plot = (el.plot = new P.Plot(p, data));
    const saved = p.rows.map(r => r.text);
    if (before?.rows?.length == p.rows.length) {
      p.rows.forEach((r, i) => (r.text = before.rows[i]));
      plot.rebuild();
      [plot.view, plot.even] = [before.view, before.even];
    }
    const keep = () => {
      last.delete(key);
      last.set(key, { tall: el.getBoundingClientRect().height || before?.tall || 340, rows: p.rows.map(r => r.text), view: plot.view, even: plot.even });
    };
    const slides = [];
    const fresh = () => {
      slides.forEach(s => s.set());
      legend();
      keep();
    };
    const stage = (el.stage = new P.Stage(plot, { fixed: true, view: keep, home: keep, rows: fresh }, { calm: true }));
    const list = h("div", { class: "kd-key" });
    const legend = (el.paint = () => {
      const c = C.look(C.dark.matches);
      const math = (r, it) => {
        const s = it.error ? null : E.lineTeX(it.source, plot.eq.defs);
        const m = h("span", { class: "math", ...(s ? { data: { tex: s } } : {}) }, r.text);
        s && M.drawMath(m);
        return m;
      };
      list.replaceChildren(...p.rows.flatMap((r, i) => {
        const it = plot.eq.items[i];
        const bad = it.error ?? plot.data[i]?.error;
        if (r.hidden || (plot.hues[i] == null && it.kind != "value" && !bad)) {
          return [];
        }
        const n = plot.hues[i];
        const box = h("span", { class: "one" }, n == null ? null : h("i", { style: `background: ${n < 0 ? c.other : c.hues[n]}` }), r.data ? `${r.data.y} by ${r.data.x}` : math(r, it),
          it.kind == "value" && !bad && ` = ${E.number(it.value(), 8)}`, bad && h("span", { class: "hint error" }, bad));
        return [box];
      }));
    });
    legend();
    const sliders = h("div", { class: "kd-slides" });
    p.rows.forEach((r, i) => {
      const it = plot.eq.items[i];
      if (it.kind != "slider" || r.hidden) {
        return;
      }
      const value = h("span", { class: "math" });
      const say = () => {
        value.dataset.tex = E.lineTeX(E.sliderText(plot.eq.items[i].slider), plot.eq.defs);
        M.drawMath(value);
      };
      const s = P.slide(() => plot.eq.items[i].slider, v => {
        plot.slide(i, v);
        say();
        stage.point(null);
        stage.redraw(true);
        plot.eq.items.some(q => q.kind == "value") && legend();
      }, keep);
      slides.push({ set: () => { s.set(); say(); } });
      say();
      sliders.append(h("div", { class: "one" }, value, s.el));
    });
    const reset = () => {
      p.rows.forEach((r, i) => (r.text = saved[i]));
      plot.rebuild();
      stage.home();
      fresh();
    };
    if (p.height && Number(p.height) >= 120) {
      stage.el.style.height = `${Math.min(1200, Number(p.height))}px`;
    }
    el.replaceChildren(...[p.title && h("div", { class: "kd-title" }, p.title), stage.el, list, sliders.childElementCount && sliders, h("div", { class: "over" },
      el.edit && button("edit", "Change this plot", () => el.edit(code)),
      button("more", "More", e => menu(e.currentTarget, [
        el.edit && { label: "Change this plot", run: () => el.edit(code) },
        { label: "Change it as text", run: () => el.dispatchEvent(new CustomEvent("komodo-text")) },
        { label: "Back to how it was", run: reset },
        { label: "Save a picture…", run: () => V.keepPicture(p.title || "Plot", () => P.picture(plot)) },
        { label: "Copy the picture", run: () => V.keepPicture(p.title || "Plot", () => P.picture(plot), true) },
      ].filter(Boolean))))].filter(Boolean));
    el.style.minHeight = "";
    keep();
  } catch (e) {
    if (turn != el.turn) {
      return;
    }
    el.sig = null;
    el.replaceChildren(h("p", { class: "hint error" }, plain(e)));
  }
  el.resized?.();
}

async function runChart(el) {
  const code = el.dataset.chart;
  if (/^type:\s*plot\s*(?:\n|$)/.test(code)) {
    return runPlot(el);
  }
  const turn = (el.turn = {});
  try {
    const [C, V] = await drawing();
    const spec = C.read(code);
    const data = await C.load(spec);
    if (turn != el.turn) {
      return;
    }
    const sig = JSON.stringify([[...data.cols], data.more, data.order]);
    if (el.sig == sig) {
      return;
    }
    el.sig = sig;
    el.data = data;
    el.paint = () => {
      el.wide = el.clientWidth;
      if (!el.wide) {
        return;
      }
      try {
        const box = h("div", { class: "stage" });
        el.replaceChildren(box, h("div", { class: "over" },
          el.edit && button("edit", "Change this chart", () => el.edit(code)),
          button("more", "More", e => menu(e.currentTarget, [
            el.edit && { label: "Change this chart", run: () => el.edit(code) },
            { label: "Change it as text", run: () => el.dispatchEvent(new CustomEvent("komodo-text")) },
            { label: "Save a picture…", run: () => V.savePicture(spec, el.data) },
            { label: "Copy the picture", run: () => V.savePicture(spec, el.data, true) },
            spec.from && { label: "Open the table", run: () => window.komodo.go({ view: "tables", table: spec.from }) },
          ].filter(Boolean)))));
        C.put(box, C.draw(spec, el.data, { width: el.wide }));
        el.style.minHeight = "";
      } catch (e) {
        el.replaceChildren(h("p", { class: "hint error" }, plain(e)));
        el.append(h("button", { type: "button", onclick: () => el.edit?.(code) }, "Change this chart"));
      }
    };
    el.paint();
    wide.observe(el);
    last.delete(`chart ${code}`);
    last.set(`chart ${code}`, { data, sig, tall: el.getBoundingClientRect().height, paint: el.paint });
  } catch (e) {
    if (turn != el.turn) {
      return;
    }
    el.sig = null;
    el.replaceChildren(...[h("p", { class: "hint error" }, plain(e)), el.edit && h("button", { type: "button", onclick: () => el.edit(code) }, "Change this chart")].filter(Boolean));
  }
  el.resized?.();
}

async function run(el) {
  if (el.dataset.chart !== undefined) {
    return runChart(el);
  }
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

/**
 * Turns an element with data-sql or data-chart into a live one. resized: called
 * when its height changes. edit(code): opens a chart where it can be changed.
 */
export function live(el, resized = null, edit = null) {
  el.resized = resized;
  el.edit = edit;
  el.addEventListener("click", e => {
    const a = e.target.closest("a");
    if (a) {
      e.preventDefault();
      e.stopPropagation();
      lead(a.dataset, e);
    }
  });
  const old = last.get(el.dataset.sql);
  if (el.dataset.chart !== undefined) {
    el.style.minHeight = `${height(el.dataset.chart, true)}px`;
  } else if (old) {
    paint(el, old.r);
    el.sig = old.sig;
  } else {
    el.replaceChildren(h("p", { class: "hint" }, "Looking…"));
  }
  shown.add(new WeakRef(el));
  run(el);
  return el;
}

export const height = (code, chart = false) => last.get(chart ? `chart ${code}` : code)?.tall ?? (chart ? 340 : 60);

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
    { label: "Parts for a build…", run: async () => {
      const { pickList } = await import("./parts.mjs");
      const sql = await pickList();
      sql && put(sql);
    } },
    { label: "One of my tables…", run: async () => {
      const all = (await DB.exists()) ? await DB.list() : [];
      if (!all.length) {
        toast("No tables yet. Make one in the Tables tab first.");
        return;
      }
      const r = await ask({ title: "Show a table here", ok: "Insert", fields: [{ name: "t", label: "Table", type: "select", options: all.map(t => [t.name, t.name]) }] });
      r && put(`SELECT *\nFROM ${/^[a-z_]\w*$/i.test(r.t) ? r.t : quote(r.t)}\nLIMIT 50`);
    } },
    { label: "A chart…", run: async () => {
      const all = (await DB.exists()) ? await DB.list() : [];
      const charts = (await DB.charts()).filter(([, c]) => !/^type:\s*plot\b/.test(c));
      if (!all.length && !charts.length) {
        toast("Charts show a table, so make or import one in the Tables tab first.");
        return;
      }
      const r = await ask({ title: "Put a chart here", ok: "Insert", fields: [{ name: "c", label: "Chart", type: "select", options: [...charts.map(([n]) => [`c${n}`, n]), ...all.map(t => [`t${t.name}`, `New chart of ${t.name}`])] }] });
      if (r?.c[0] == "c") {
        insert(`\`\`\`chart\n${charts.find(([n]) => n == r.c.slice(1))[1]}\n\`\`\``);
      } else if (r) {
        insert(await (await drawing())[1].fresh(r.c.slice(1)));
      }
    } },
    { label: "A plot of equations…", run: async () => {
      const plots = (await DB.charts()).filter(([, c]) => /^type:\s*plot\b/.test(c));
      const { EXAMPLE } = await import("./plotview.mjs");
      const r = plots.length ? await ask({ title: "Put a plot here", ok: "Insert", fields: [{ name: "c", label: "Plot", type: "select", options: [["", "A new one"], ...plots.map(([n]) => [n, n])] }] }) : { c: "" };
      r && insert(`\`\`\`plot\n${r.c ? plots.find(([n]) => n == r.c)[1].replace(/^type:.*\n/, "") : EXAMPLE}\n\`\`\``);
    } },
    { label: "Something else (SQL)", run: () => put("SELECT note, words, backlinks\nFROM notes\nORDER BY backlinks DESC\nLIMIT 10") },
  ];
}
