/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Projects: a list of tasks on the left, the same tasks as bars on the right.
 * Every change works out all the dates again, also halfway through a drag.
 */

const { KomodoProjects: Store } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoProjects.sys.mjs");
const S = ChromeUtils.importESModule("chrome://browser/content/komodo/schedule.sys.mjs");
const { KomodoVault: Vault, safeName, stamp } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
const { parseReminder } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoReminders.sys.mjs");
import { ask, button, debounce, fail, h, icon, menu, pickFile, plain, toast } from "./ui.mjs";
import { fromXML, names, toXML } from "./msproject.mjs";

const PREF = "komodo.projects";
const ROW = 30;
const HEAD = 46;
const ZOOM = [2.5, 5, 9, 16, 26, 42];
const NS = "http://www.w3.org/2000/svg";
const COLS = [
  { key: "n", label: "", w: 40 },
  { key: "name", label: "Task", w: 220 },
  { key: "dur", label: "Time", w: 62 },
  { key: "start", label: "Start", w: 112 },
  { key: "finish", label: "Finish", w: 112 },
  { key: "after", label: "After", w: 84 },
  { key: "done", label: "Done", w: 54 },
  { key: "due", label: "Deadline", w: 98 },
  { key: "who", label: "Who", w: 92 },
  { key: "cost", label: "Cost", w: 76 },
  { key: "slack", label: "Slack", w: 58 },
];
const FEW = ["name", "finish", "done"];
const WEEKS = [["0111110", "Monday to Friday"], ["0111100", "Monday to Thursday"], ["0111111", "Monday to Saturday"], ["1111111", "Every day"]];
const ASAP = "As early as it can";
const dark = matchMedia("(prefers-color-scheme: dark)");
const narrow = matchMedia("(width <= 760px)");
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const today = () => stamp().day;
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const yearFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const show = d => (d ? (d.slice(0, 4) == today().slice(0, 4) ? dayFmt : yearFmt).format(new Date(`${d}T00:00:00Z`)) : "");
const money = v => v.toLocaleString(undefined, { maximumFractionDigits: 2 });

/** "jan 5", "1/5", "1/5/27", "2027-01-05", "monday" -> "2027-01-05". Throws if it isn't a date. */
export function readDate(text) {
  const s = text.trim();
  if (S.isDate(s)) {
    return s;
  }
  const m = /^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2}|\d{4}))?$/.exec(s);
  if (m) {
    const two = n => String(n).padStart(2, "0");
    const now = today();
    let y = m[3] ? (m[3].length == 2 ? `20${m[3]}` : m[3]) : now.slice(0, 4);
    let d = `${y}-${two(m[1])}-${two(m[2])}`;
    if (!m[3] && S.isDate(d) && S.daysBetween(d, now) > 180) {
      d = `${++y}-${two(m[1])}-${two(m[2])}`;
    }
    if (S.isDate(d)) {
      return d;
    }
  }
  const due = parseReminder(`x ${s}`).due?.slice(0, 10);
  if (!due) {
    throw new Error(`I can't read “${s}” as a date. Try 2027-01-05, jan 5 or monday.`);
  }
  return due;
}

const svg = (tag, attrs = {}, ...kids) => {
  const e = document.createElementNS(NS, tag);
  Object.entries(attrs).forEach(([k, v]) => v !== null && v !== undefined && e.setAttribute(k, v));
  e.append(...kids);
  return e;
};

export class ProjectsView {
  p = null;
  tasks = [];
  r = null; // the plan
  vis = []; // tasks in sight, when groups are folded
  sel = { a: 0, b: 0, c: 1 };
  undo = [];
  redo = [];
  id = {}; // marks our own saves

  constructor() {
    this.set = { zoom: 3, left: 604, critical: true, ...JSON.parse(Services.prefs.getStringPref(PREF, "{}")) };
    this.items = h("div", { class: "items" });
    this.side = h("section", { class: "side" },
      h("div", { class: "tools" }, h("h1", {}, "Projects"), button("plus", "New project", () => this.create()),
        button("more", "More", e => menu(e.currentTarget, [{ label: "Open a Microsoft Project file (XML)…", run: () => this.importFile() }]))),
      this.items);
    this.title = h("input", { class: "title", type: "text", "aria-label": "Project name", spellcheck: false,
      onkeydown: e => e.key == "Enter" ? this.title.blur() : e.key == "Escape" && ((this.title.value = this.p.name), this.title.blur()),
      onchange: () => this.title.value.trim() ? this.edit(() => { this.p.name = this.title.value.trim(); }) : (this.title.value = this.p.name) });
    this.where = h("div", { class: "where" });
    const wide = { class: "ib wide" };
    this.flip = button("projects", "Chart or list", () => { this.main.classList.toggle("chart"); this.render(); }, { class: "ib flip" });
    this.main = h("section", { class: "main" },
      h("div", { class: "tools" },
        button("back", "All projects", () => this.close(), { class: "ib back" }),
        h("div", { class: "head" }, this.title, this.where),
        button("undo", "Undo (Ctrl+Z)", () => this.step(this.undo, this.redo), wide),
        button("outdent", "Move out of the group (Alt+Shift+Left)", () => this.indent(-1), wide),
        button("indent", "Make part of the task above (Alt+Shift+Right)", () => this.indent(1), wide),
        button("catchup", "Move unfinished work to today", () => this.catchUp(), wide),
        button("farther", "Zoom out", () => this.zoom(-1), wide),
        button("closer", "Zoom in", () => this.zoom(1), wide),
        this.flip,
        button("more", "More", e => this.more(e.currentTarget))),
      (this.split = h("div", { class: "plan" },
        (this.left = h("div", { class: "plan-left", tabindex: "0", role: "grid", "aria-label": "Tasks" })),
        (this.bar = h("div", { class: "plan-bar", role: "separator", title: "Drag to resize" })),
        (this.right = h("div", { class: "plan-right" })))),
      (this.status = h("div", { class: "status" })));
    this.empty = h("section", { class: "main blank" }, h("p", {}, "Pick a project, or make a new one."));
    this.el = h("div", { class: "split projects" }, this.side, this.empty);
    this.wire();
    this.save = debounce(() => this.flush(), 350);
    Store.listen(e => {
      this.list();
      if (e.id == this.p?.id && e.source != this.id) {
        e.gone ? this.close() : this.open(e.id, true);
      }
    });
    addEventListener("pagehide", () => this.flush());
    new ResizeObserver(() => this.main.isConnected && this.chart()).observe(this.right);
    dark.addEventListener("change", () => this.p && this.chart());
    narrow.addEventListener("change", () => this.p && this.render());
    this.list();
  }

  async shown() {
    await this.list();
    const last = Services.prefs.getIntPref("komodo.projects.last", 0);
    if (!this.p && !this.closed && last && !narrow.matches && this.all?.some(x => x.id == last)) {
      this.open(last);
    }
    this.p && this.render();
  }

  hidden() {
    this.flush();
  }

  go({ project, make }) {
    if (project) {
      this.open(project);
    } else if (make) {
      this.create();
    }
  }

  keep() {
    Services.prefs.setStringPref(PREF, JSON.stringify(this.set));
  }

  // ---- The list of projects ----

  async list() {
    try {
      this.all = await Store.list();
    } catch (e) {
      this.items.replaceChildren(h("p", { class: "hint" }, `Couldn't open the projects. ${plain(e)}`));
      return;
    }
    this.items.replaceChildren(...(this.all.length ? this.all.map(p => {
      const b = h("button", { type: "button", class: "item", onclick: () => this.open(p.id), oncontextmenu: e => { e.preventDefault(); menu(null, [{ label: "Open", run: () => this.open(p.id) }, { label: "Delete project", danger: true, run: () => this.remove(p) }], { x: e.clientX, y: e.clientY }); } },
        h("span", { class: "name" }, p.name), h("span", { class: "count" }, `${p.done ?? 0}%`), h("span", { class: "sub" }, p.finish ? `${show(p.start)} to ${show(p.finish)}` : "No tasks yet"));
      b.classList.toggle("on", p.id == this.p?.id);
      return b;
    }) : [h("div", { class: "welcome" },
      h("p", {}, "Tasks with dates that work themselves out: link them, drag them, and see what holds everything up."),
      h("div", { class: "row" },
        h("button", { type: "button", class: "solid", onclick: () => this.create() }, "New project"),
        h("button", { type: "button", onclick: () => this.importFile() }, "Open Microsoft Project XML…")))]));
  }

  async create() {
    const r = await ask({ title: "New project", ok: "Create", fields: [{ name: "name", label: "Name", placeholder: "Cell rebuild" }, { name: "start", label: "Starts", value: today() }, { name: "week", label: "Work days", type: "select", options: WEEKS, value: WEEKS[0][0] }],
      check: v => {
        if (!v.name.trim()) {
          throw new Error("Give it a name.");
        }
        return { ...v, start: readDate(v.start) };
      } });
    if (r) {
      this.make({ id: null, name: r.name.trim(), start: r.start, week: [...r.week].map(Number), off: [], notes: "", asof: null }, []);
    }
  }

  async make(project, tasks) {
    try {
      const id = await Store.save(project, tasks, this.id);
      await this.open(id);
      this.left.focus();
    } catch (e) {
      fail(e);
    }
  }

  async open(id, again = false) {
    try {
      again || (await this.flush());
      const got = await Store.load(id);
      if (!got) {
        return;
      }
      this.p = got.project;
      this.tasks = got.tasks;
      if (!again) {
        this.undo = [];
        this.redo = [];
        this.sel = { a: 0, b: 0, c: 1 };
        this.main.classList.remove("chart");
      }
      this.closed = false;
      Services.prefs.setIntPref("komodo.projects.last", id);
      this.main.isConnected || this.empty.replaceWith(this.main);
      this.el.classList.add("has-note");
      this.render();
      again || this.center();
      this.list();
    } catch (e) {
      fail(e);
    }
  }

  async close() {
    await this.flush();
    this.p = null;
    this.closed = true;
    this.main.isConnected && this.main.replaceWith(this.empty);
    this.el.classList.remove("has-note");
    this.list();
  }

  async remove(p) {
    try {
      p.id == this.p?.id && (await this.close());
      const back = await Store.remove(p.id);
      toast(`Deleted “${p.name}”`, { label: "Undo", run: () => back().then(id => this.open(id)).catch(fail) });
    } catch (e) {
      fail(e);
    }
  }

  // ---- Changing it ----

  /** Runs a change and keeps it only if the dates still work out. */
  edit(fn) {
    const before = this.copy();
    try {
      fn();
      this.tidy();
      const r = this.work();
      if (r.circle) {
        const loop = r.circle.map(id => this.tasks.find(t => t.id == id)?.name || "Untitled");
        throw new Error(`That would go round in a circle: ${[...loop, loop[0]].join(" → ")}`);
      }
    } catch (e) {
      this.restore(before);
      this.render();
      toast(plain(e), null, { error: true });
      return false;
    }
    this.undo.push(before);
    this.undo.length > 100 && this.undo.shift();
    this.redo = [];
    this.changed();
    return true;
  }

  copy = () => JSON.stringify([this.p, this.tasks]);

  restore(text) {
    [this.p, this.tasks] = JSON.parse(text);
  }

  changed() {
    this.dirty = true;
    this.render();
    this.save();
  }

  step(from, to) {
    if (from.length) {
      to.push(this.copy());
      this.restore(from.pop());
      this.changed();
    }
  }

  async flush() {
    if (this.dirty && this.p) {
      this.dirty = false;
      try {
        await Store.save(this.p, this.tasks, this.id);
      } catch (e) {
        this.dirty = true;
        fail(e);
      }
    }
  }

  /** Levels without gaps, and no links to tasks that are gone. */
  tidy() {
    const ids = new Set(this.tasks.map(t => t.id));
    this.tasks.forEach((t, i) => {
      t.level = clamp(t.level, 0, i ? this.tasks[i - 1].level + 1 : 0);
      t.after = t.after.filter(a => ids.has(a.id) && a.id != t.id);
    });
  }

  work() {
    return S.plan(this.p, this.tasks, today());
  }

  fresh(level, more = {}) {
    return { id: Math.max(0, ...this.tasks.map(t => t.id)) + 1, level, name: "", dur: 1, from: null, after: [], done: 0, who: "", cost: 0, notes: "", shut: false, base: null, rule: null, began: null, ended: null, due: null, ...more };
  }

  /** The chosen rows, as places in tasks, with everything in the groups among them. */
  chosen() {
    const [a, b] = [Math.min(this.sel.a, this.sel.b), Math.max(this.sel.a, this.sel.b)];
    const ends = S.groups(this.tasks);
    const out = new Set();
    for (const t of this.vis.slice(a, b + 1)) {
      const i = this.tasks.indexOf(t);
      for (let k = i; k < ends[i]; k++) {
        out.add(k);
      }
    }
    return [...out].sort((x, y) => x - y);
  }

  indent(by) {
    const rows = this.chosen();
    if (!rows.length) {
      return;
    }
    if (by > 0 && (rows[0] == 0 || this.tasks[rows[0]].level > this.tasks[rows[0] - 1].level)) {
      return;
    }
    this.edit(() => {
      const top = Math.min(...rows.map(i => this.tasks[i].level));
      if (by < 0 && top == 0) {
        rows.forEach(i => (this.tasks[i].level = Math.max(0, this.tasks[i].level - 1)));
      } else {
        rows.forEach(i => (this.tasks[i].level += by));
      }
      by > 0 && this.loosen();
    });
    this.left.focus();
  }

  /** A task that becomes a group drops links with what's now inside it. */
  loosen() {
    const ends = S.groups(this.tasks);
    const at = new Map(this.tasks.map((t, i) => [t.id, i]));
    this.tasks.forEach((t, i) => {
      t.after = t.after.filter(a => {
        const k = at.get(a.id);
        return !(k > i && k < ends[i]) && !(i > k && i < ends[k]);
      });
    });
  }

  /** Moves the chosen tasks to before the task at `to` (a place in tasks). */
  move(to) {
    const rows = this.chosen();
    if (!rows.length || rows.includes(to) || to == rows.at(-1) + 1) {
      return;
    }
    const keep = this.vis[this.sel.a]?.id;
    this.edit(() => {
      const moving = rows.map(i => this.tasks[i]);
      const mark = this.tasks[to];
      const rest = this.tasks.filter((_, i) => !rows.includes(i));
      const at = mark ? rest.indexOf(mark) : rest.length;
      const by = (mark ? mark.level : 0) - moving[0].level;
      moving.forEach(t => (t.level = Math.max(0, t.level + by)));
      rest.splice(at, 0, ...moving);
      this.tasks = rest;
      this.tidy();
      this.loosen();
    });
    const i = this.vis.findIndex(t => t.id == keep);
    this.pick(Math.max(0, i), this.sel.c);
  }

  shift(by) {
    const rows = this.chosen();
    if (!rows.length) {
      return;
    }
    const { level } = this.tasks[rows[0]];
    const ends = S.groups(this.tasks);
    if (by > 0) {
      const next = rows.at(-1) + 1;
      next < this.tasks.length && this.tasks[next].level >= level && this.move(ends[next]);
    } else {
      let prev = rows[0] - 1;
      while (prev >= 0 && this.tasks[prev].level > level) {
        prev--;
      }
      prev >= 0 && this.tasks[prev].level == level && this.move(prev);
    }
  }

  delete() {
    const rows = this.chosen();
    if (rows.length) {
      const n = rows.length;
      this.edit(() => { this.tasks = this.tasks.filter((_, i) => !rows.includes(i)); });
      toast(n == 1 ? "Task deleted" : `${n} tasks deleted`, { label: "Undo", run: () => this.step(this.undo, this.redo) });
      this.pick(Math.min(this.sel.a, this.vis.length), this.sel.c);
    }
  }

  insert(at = this.sel.a) {
    const t = this.vis[at];
    const i = t ? this.tasks.indexOf(t) : this.tasks.length;
    const made = this.fresh(t ? t.level : (this.tasks.at(-1)?.level ?? 0));
    if (this.edit(() => this.tasks.splice(i, 0, made))) {
      this.pick(this.vis.indexOf(this.vis.find(x => x.id == made.id)), 1);
      this.type();
    }
  }

  finishTask(tasks, on) {
    const ends = S.groups(this.tasks);
    const old = [];
    const ok = this.edit(() => {
      for (const { id } of tasks) {
        const i = this.tasks.findIndex(x => x.id == id);
        for (let k = i; k < ends[i]; k++) {
          const t = this.tasks[k];
          const x = this.r.rows.get(t.id);
          if (!x.group && t.done != (on ? 100 : 0)) {
            on && x.finish < today() && old.push(t.id);
            S.progress(t, x, on ? 100 : 0, today());
          }
        }
      }
    });
    // Nobody knows yet whether it was on time.
    ok && old.length && toast(`${old.length == 1 ? "Done" : `${old.length} tasks done`}, down as finished on the day it was planned.`, { label: "It was today", run: () => this.edit(() => {
      this.tasks.filter(t => old.includes(t.id) && t.ended).forEach(t => (t.ended = today()));
    }) });
  }

  /** Nothing that still has to be done stays in the past. */
  catchUp() {
    if (!this.p || !this.r) {
      return;
    }
    const was = this.r;
    const leaves = this.tasks.filter(t => !was.rows.get(t.id).group);
    const n = leaves.filter(t => was.rows.get(t.id).behind).length;
    if (!n) {
      toast(leaves.some(t => t.done < 100) ? "Nothing is behind: all the unfinished work is planned for today or later." : "There's no unfinished work.");
      return;
    }
    if (this.edit(() => { this.p.asof = today(); })) {
      const moved = leaves.filter(t => this.r.rows.get(t.id).ef > was.rows.get(t.id).ef + 1e-6).length;
      const [a, b] = [show(was.finish), show(this.r.finish)];
      toast(`Moved ${moved == 1 ? "1 task" : `${moved} tasks`}. ${a == b ? `Still done ${b}.` : `Done ${b} instead of ${a}.`}`, { label: "Undo", run: () => this.step(this.undo, this.redo) });
    }
    this.left.focus();
  }

  /** A date something really happened on. */
  happened(v) {
    const d = readDate(v);
    if (d > today()) {
      throw new Error("That's still to come, so it can't have happened then.");
    }
    return d;
  }

  /** Makes a task take so many days on the chart, also when part of it was moved. */
  length(t, row, days) {
    const d = row ? S.stretch(t, row, days, this.r.from) : days;
    if (d === null) {
      throw new Error("It has taken longer than that already.");
    }
    return d;
  }

  /** What was typed into a cell. */
  put(t, key, text) {
    const row = t && this.r.rows.get(t.id);
    const task = () => this.tasks.find(x => x.id == t.id);
    const v = text.trim();
    const wrong = m => (toast(m, null, { error: true }), false);
    const days = this.p.week.filter(Boolean).length || 5;
    try {
      if (!t) {
        if (!v) {
          return true;
        }
        const made = this.fresh(this.tasks.at(-1)?.level ?? 0);
        return this.edit(() => {
          this.tasks.push(made);
          key == "name" ? (made.name = v) : ((made.name = "New task"), this.assign(made, null, key, v, days));
        });
      }
      if (row.group && ["dur", "finish"].includes(key)) {
        return wrong("A group gets its dates from the tasks in it.");
      }
      if (row.group && key == "done" && !/^(0|100)\s*%?$/.test(v)) {
        return wrong("A group's progress comes from its tasks. Type 100 to finish all of them.");
      }
      if (row.group && key == "done") {
        this.finishTask([t], v.startsWith("100"));
        return true;
      }
      return this.edit(() => this.assign(task(), row, key, v, days));
    } catch (e) {
      return wrong(plain(e));
    }
  }

  assign(t, row, key, v, days) {
    switch (key) {
      case "name":
        t.name = v;
        break;
      case "who":
        t.who = names(v).join(", ");
        break;
      case "dur": {
        const d = S.parseLength(v || "1", days);
        if (d === null) {
          throw new Error(`I can't read “${v}”. Try 3d, 2w, 4h, or 0 for a milestone.`);
        }
        if (row && t.ended && !row.mile) {
          throw new Error("It's finished, so its time comes from the days it really started and finished.");
        }
        t.dur = this.length(t, row, d);
        break;
      }
      case "start":
        if (row && !row.group && (t.began || t.done > 0)) {
          if (!v) {
            throw new Error("It has started already. Set Done to 0 to plan it again.");
          }
          t.began = this.happened(v);
          if (t.ended && t.began > t.ended) {
            throw new Error("That's after it finished.");
          }
          break;
        }
        this.pin(t, v ? readDate(v) : null);
        break;
      case "finish": {
        const { cal } = this.r;
        if (row && !row.group && t.done >= 100) {
          if (!v) {
            throw new Error("It's finished. Lower Done to plan the rest of it.");
          }
          t.ended = this.happened(v);
          if (t.began && t.ended < t.began) {
            throw new Error("That's before it started. Change the start first.");
          }
          break;
        }
        const n = cal.index(readDate(v));
        const s = Math.floor((row?.es ?? 0) + 1e-6);
        if (n < s) {
          throw new Error("That's before it starts. Change the start first.");
        }
        t.dur = this.length(t, row, n - s + 1);
        break;
      }
      case "after":
        t.after = S.parseAfter(v, this.tasks.map(x => x.id), days);
        break;
      case "done": {
        const n = v ? Number(v.replace(/%\s*$/, "").replace(",", ".")) : 0;
        if (!(n >= 0 && n <= 100)) {
          throw new Error("Type a number from 0 to 100.");
        }
        Math.round(n) == t.done || S.progress(t, row, Math.round(n), today());
        break;
      }
      case "due":
        t.due = v ? readDate(v) : null;
        break;
      case "cost": {
        const n = v ? Number(v.replace(/[$€£\s,]/g, "")) : 0;
        if (!Number.isFinite(n)) {
          throw new Error(`I can't read “${v}” as a number.`);
        }
        t.cost = n;
        break;
      }
    }
  }

  /** Gives a task that hasn't started a start date. One that must start on a date keeps that rule. */
  pin(t, date) {
    const must = t.rule == "mso" && date;
    t.from = must ? date : date && this.settle(t, date);
    t.rule = must ? "mso" : null;
  }

  /** A start date that the links already give isn't worth pinning. */
  settle(t, date) {
    const free = this.tasks.map(x => (x.id == t.id ? { ...x, from: null, rule: null } : x));
    const r = S.plan(this.p, free);
    return r.rows && r.cal.index(date) <= Math.floor(r.rows.get(t.id).es + 1e-6) && r.rows.get(t.id).es >= 0 ? null : date;
  }

  // ---- Drawing ----

  get cols() {
    return narrow.matches ? COLS.filter(c => FEW.includes(c.key)) : COLS;
  }

  render() {
    if (!this.p) {
      return;
    }
    const r = this.work();
    if (r.circle) {
      // Only possible in a file from somewhere else.
      const t = this.tasks.find(x => x.id == r.circle[0]);
      t.after = t.after.filter(a => !r.circle.includes(a.id));
      this.dirty = true;
      toast(`“${t.name}” was linked in a circle, so I took that link out.`);
      this.render();
      return;
    }
    this.r = r;
    document.activeElement == this.title || (this.title.value = this.p.name);
    // Rows in folded groups stay out of sight.
    this.vis = [];
    let shut = Infinity;
    for (const t of this.tasks) {
      if (t.level > shut) {
        continue;
      }
      shut = t.shut && r.rows.get(t.id).group ? t.level : Infinity;
      this.vis.push(t);
    }
    this.sel.a = clamp(this.sel.a, 0, this.vis.length);
    this.sel.b = clamp(this.sel.b, 0, this.vis.length);
    this.table();
    this.chart();
    this.foot();
  }

  foot() {
    const { r, tasks } = this;
    const leaves = tasks.filter(t => !r.rows.get(t.id).group);
    const work = leaves.reduce((s, t) => s + r.rows.get(t.id).dur, 0);
    const did = leaves.reduce((s, t) => s + (r.rows.get(t.id).dur * t.done) / 100, 0);
    const cost = tasks.reduce((s, t) => s + t.cost, 0);
    const late = leaves.filter(t => r.rows.get(t.id).late).length;
    const missed = tasks.filter(t => r.rows.get(t.id).missed).length;
    const broken = tasks.filter(t => r.rows.get(t.id).broken).length;
    const crit = leaves.filter(t => r.rows.get(t.id).critical).length;
    const bits = tasks.length ? [
      h("b", {}, `Done ${show(r.finish)}`), `${+r.days.toFixed(1)} working days`, `${work ? Math.round((did / work) * 100) : 0}% complete`,
      crit && h("span", { class: "crit" }, `${crit} critical`), late && h("span", { class: "late" }, `${late} late`),
      missed && h("span", { class: "late" }, `${missed} past the deadline`), broken && h("span", { class: "late" }, `${broken} can't keep ${broken == 1 ? "its" : "their"} date`),
      r.from > 0 && [...r.rows.values()].some(x => x.pushed) && `Unfinished work moved to ${this.p.asof == "auto" ? "today" : show(this.p.asof)}`, cost && `Cost ${money(cost)}`,
    ].filter(Boolean) : ["Type a task name in the first row and press Enter."];
    this.where.textContent = tasks.length ? `${show(r.start)} to ${show(r.finish)}` : `Starts ${show(this.p.start)}`;
    this.status.replaceChildren(...bits.map(b => (typeof b == "string" ? h("span", {}, b) : b)));
  }

  text(t, key) {
    const x = this.r.rows.get(t.id);
    switch (key) {
      case "n":
        return String(this.tasks.indexOf(t) + 1);
      case "name":
        return t.name;
      case "dur":
        return x.dur < 1e-6 ? "0d" : S.showLength(x.dur);
      case "start":
      case "finish":
        return show(x[key]);
      case "after":
        return S.showAfter(t.after, id => this.tasks.findIndex(o => o.id == id) + 1);
      case "done":
        return `${Math.round(x.done)}%`;
      case "due":
        return show(t.due);
      case "who":
        return t.who;
      case "cost":
        return x.cost ? money(x.cost) : "";
      case "slack":
        return x.group ? "" : S.showLength(x.slack);
    }
    return "";
  }

  days = n => (Math.abs(n) == 1 ? `${n} working day` : `${+n.toFixed(1)} working days`);

  /** The rows worth drawing: all of a normal project, and what's in view of a huge one. */
  range() {
    const n = this.vis.length + 1;
    if (n < 90) {
      return [0, n];
    }
    const first = Math.floor(this.left.scrollTop / ROW);
    return [clamp(first - 12, 0, n), clamp(first + Math.ceil((this.left.clientHeight || 900) / ROW) + 12, 0, n)];
  }

  table() {
    const { cols } = this;
    const [lo, hi] = (this.drawn = this.range());
    this.left.style.setProperty("--cols", narrow.matches ? "minmax(0, 1fr) 92px 48px" : cols.map(c => `${c.w}px`).join(" "));
    this.split.style.setProperty("--left", `${this.set.left}px`);
    const [a, b] = [Math.min(this.sel.a, this.sel.b), Math.max(this.sel.a, this.sel.b)];
    const top = h("div", { class: "pr head-row", role: "row" }, cols.map(c => h("span", { role: "columnheader" }, c.label)));
    const rows = [...this.vis, null].slice(lo, hi).map((t, k) => {
      const i = lo + k;
      const x = t && this.r.rows.get(t.id);
      const row = h("div", { class: "pr", role: "row", data: { i } }, cols.map(c => {
        const cell = h("span", { role: "gridcell", data: { c: COLS.indexOf(c) }, class: `c-${c.key}` });
        if (!t) {
          c.key == "name" && cell.append(h("i", {}, "Add a task…"));
          return cell;
        }
        if (c.key == "name") {
          cell.style.paddingInlineStart = `${6 + t.level * 16}px`;
          x.group ? cell.append(h("button", { type: "button", class: "fold", tabindex: "-1", "aria-label": "Fold", "aria-expanded": String(!t.shut) }, icon("chevron"))) : cell.append(h("span", { class: "nofold" }));
          cell.append(h("span", { class: "tx" }, t.name.replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1") || "Untitled"));
          /\[\[/.test(t.name + t.notes) && cell.append(h("button", { type: "button", class: "to-note", tabindex: "-1", title: "Open its note" }, icon("notes")));
          return cell;
        }
        cell.textContent = this.text(t, c.key);
        const real = { start: t.began, finish: t.ended }[c.key];
        if (real && !x.group) {
          cell.classList.add("real");
          cell.title = `Really ${c.key == "start" ? "started" : "finished"} ${show(real)}`;
        } else if (c.key == "start" && x.broken) {
          cell.classList.add("bad");
          cell.title = `${x.broken} ${show(t.from)}: that can't be kept`;
        } else if (c.key == "due" && x.missed) {
          cell.classList.add("bad");
          cell.title = `Missed by ${this.days(x.missed)}`;
        }
        return cell;
      }));
      row.classList.toggle("on", i >= a && i <= b);
      if (x) {
        row.classList.toggle("is-group", x.group);
        row.classList.toggle("is-done", x.done >= 100);
        row.classList.toggle("is-late", x.late);
        row.classList.toggle("is-critical", x.critical && this.set.critical);
      }
      if (i == this.sel.a) {
        row.querySelector(`[data-c="${this.sel.c}"]`)?.classList.add("cur");
      }
      return row;
    });
    const at = this.left.scrollTop;
    const room = n => h("div", { class: "room", style: `height: ${n * ROW}px` });
    this.left.replaceChildren(top, room(lo), ...rows, room(this.vis.length + 1 - hi));
    this.left.scrollTop = at;
  }

  /** After scrolling a huge project: draws the rows that came into view. */
  refill() {
    const [lo, hi] = this.range();
    if (this.r && (lo < this.drawn[0] - 6 || lo > this.drawn[0] + 6 || Math.abs(hi - this.drawn[1]) > 6) && !this.left.querySelector(".cell-edit")) {
      this.table();
      this.chart();
    }
  }

  colors() {
    const d = dark.matches;
    return {
      text: d ? "#dcebea" : "#1c2e33", soft: d ? "#8aa5a8" : "#5d757b", line: d ? "rgba(255,255,255,.07)" : "rgba(10,40,50,.08)", strong: d ? "rgba(255,255,255,.16)" : "rgba(10,40,50,.18)", off: d ? "rgba(0,0,0,.2)" : "rgba(10,50,60,.05)",
      bar: d ? ["#3fae9f", "#1d6a63"] : ["#4bbcae", "#23877d"], crit: d ? ["#f09a52", "#a8571b"] : ["#f3a25d", "#c9671f"], done: d ? "rgba(2,20,22,.42)" : "rgba(4,45,48,.34)",
      group: d ? "#9fc0c1" : "#3b565c", mile: d ? "#ffd94a" : "#c79400", link: d ? "#7d9a9d" : "#6d868b", today: "#e0586f", due: d ? "#7fd6a0" : "#2f8f55", base: d ? "rgba(160,190,192,.55)" : "rgba(60,90,95,.45)", sheet: d ? "#0f1e21" : "#f5fafa",
    };
  }

  /** Where things are across the chart. */
  scale() {
    const z = ZOOM[this.set.zoom];
    const { r } = this;
    const first = [this.p.start, r.start, today() < this.p.start ? this.p.start : null, ...this.tasks.map(t => t.base?.[0])].filter(Boolean).sort()[0];
    const day0 = S.addDays(first, -(S.weekday(first) + 7) % 7 - (z > 10 ? 0 : 7));
    const room = this.right.clientWidth || 600;
    const last = [r.finish, ...this.tasks.flatMap(t => [t.base?.[1], t.due])].filter(Boolean).sort().at(-1);
    const days = Math.max(Math.ceil(room / z), S.daysBetween(day0, last) + Math.ceil(200 / z) + 3);
    const x = date => S.daysBetween(day0, date) * z;
    const frac = n => n - Math.floor(n + 1e-6);
    const begin = n => x(r.cal.date(n)) + Math.max(0, frac(n)) * z;
    const end = n => (frac(n) < 1e-6 && n > 1e-6 ? x(r.cal.date(Math.round(n) - 1)) + z : x(r.cal.date(n)) + Math.max(0, frac(n)) * z);
    return {
      z, day0, days, width: days * z, x, begin, end,
      /** From where to where a row goes. Real dates can be on days off. */
      span: (t, q) => {
        if (q.mile) {
          const at = t.ended || t.began ? x(q.finish) + (t.ended ? z : 0) : q.edge ? end(q.es) : begin(q.es);
          return [at, at];
        }
        const from = (t.began || q.group) && q.start < r.cal.date(q.es) ? x(q.start) : begin(q.es);
        const to = q.ef < 1e-6 || ((t.ended || q.group) && q.finish > r.cal.date(Math.max(0, Math.ceil(q.ef - 1e-6) - 1))) ? x(q.finish) + z : end(q.ef);
        return [from, Math.max(from + 3, to)];
      },
      date: px => S.addDays(day0, Math.floor(px / z)),
    };
  }

  /** The bars. all: every row and the names, for a picture. */
  chart(picture = false) {
    if (!this.r || (narrow.matches && !this.main.classList.contains("chart") && !picture)) {
      return null;
    }
    const c = this.colors();
    const { r, vis } = this;
    const k = (this.k = this.scale());
    const height = Math.max(vis.length * ROW + ROW, picture ? 0 : this.right.clientHeight - HEAD);
    const place = new Map(vis.map((t, i) => [t.id, i]));
    const mid = i => i * ROW + ROW / 2;
    const grad = (id, [a, b]) => svg("linearGradient", { id, x1: 0, y1: 0, x2: 0, y2: 1 }, svg("stop", { offset: 0, "stop-color": a }), svg("stop", { offset: 1, "stop-color": b }));
    const defs = svg("defs", {}, grad("g-bar", c.bar), grad("g-crit", c.crit),
      svg("marker", { id: "g-tip", viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: "auto" }, svg("path", { d: "M0 .8 7.2 4 0 7.2z", fill: c.link })));

    // Days off, and lines for weeks or months.
    const back = svg("g");
    if (k.z >= 5) {
      let from = -1;
      for (let d = 0; d <= k.days; d++) {
        const off = d < k.days && !r.cal.works(S.addDays(k.day0, d));
        if (off && from < 0) {
          from = d;
        } else if (!off && from >= 0) {
          back.append(svg("rect", { x: from * k.z, y: 0, width: (d - from) * k.z, height, fill: c.off }));
          from = -1;
        }
      }
    }
    const head = svg("g", { "font-size": 11, fill: c.soft });
    const text = (x, y, s, more = {}) => svg("text", { x, y, ...more }, s);
    const month = new Intl.DateTimeFormat(undefined, { month: k.z < 5 ? "short" : "long", year: "numeric", timeZone: "UTC" });
    const small = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
    for (let d = 0; d < k.days; d++) {
      const date = S.addDays(k.day0, d);
      const [x, day, wd] = [d * k.z, Number(date.slice(8)), S.weekday(date)];
      const at = new Date(`${date}T00:00:00Z`);
      if (day == 1 || d == 0) {
        const left = S.addDays(date, 32).slice(0, 8);
        const room = Math.min(k.days, S.daysBetween(k.day0, `${left}01`)) - d;
        day == 1 && head.append(svg("line", { x1: x, x2: x, y1: 0, y2: HEAD, stroke: c.strong }));
        room * k.z > (k.z < 5 ? 50 : 88) && head.append(text(x + 6, 16, month.format(at), { fill: c.text, "font-weight": 600 }));
      }
      if (k.z >= 16) {
        k.z >= 26 && head.append(text(x + k.z / 2, 37, String(day), { "text-anchor": "middle", ...(date == today() ? { fill: c.today, "font-weight": 700 } : {}) }));
        k.z < 26 && wd == 1 && head.append(text(x + 4, 37, small.format(at)));
        wd == 1 && back.append(svg("line", { x1: x, x2: x, y1: 0, y2: height, stroke: c.line }));
        wd == 1 && head.append(svg("line", { x1: x, x2: x, y1: 24, y2: HEAD, stroke: c.line }));
      } else if (k.z >= 5 && wd == 1) {
        (k.z > 5 || Math.floor(d / 7) % 2 == 0) && head.append(text(x + 3, 37, small.format(at)));
        back.append(svg("line", { x1: x, x2: x, y1: 0, y2: height, stroke: c.line }));
      } else if (k.z < 5 && day == 1) {
        back.append(svg("line", { x1: x, x2: x, y1: 0, y2: height, stroke: c.line }));
      }
    }
    const now = k.x(today());
    const line = now >= 0 && now < k.width ? svg("line", { x1: now + k.z / 2, x2: now + k.z / 2, y1: 0, y2: height, stroke: c.today, "stroke-width": 1.4, "stroke-dasharray": "4 3" }) : "";

    // Bars
    const bars = svg("g", { "font-size": 12 });
    const ends = new Map();
    const [lo, hi] = picture ? [0, vis.length] : this.range();
    vis.forEach((t, i) => {
      const x = r.rows.get(t.id);
      if (i < lo || i >= hi) {
        const [e0, e1] = k.span(t, x);
        ends.set(t.id, x.mile ? [e0 - 7, e0 + 7] : [e0, e1]);
        return;
      }
      const y = mid(i);
      const crit = x.critical && this.set.critical;
      const g = svg("g", { "data-id": t.id, class: "gb" });
      const about = `${t.name || "Untitled"}\n${show(x.start)}${x.finish == x.start ? "" : ` to ${show(x.finish)}`}, ${x.mile ? "milestone" : S.showLength(x.dur)}, ${Math.round(x.done)}% done${x.group || x.done >= 100 ? "" : x.slack > 0 ? `\n${S.showLength(x.slack)} of slack` : x.slack < 0 ? `\nCritical: ${this.days(-x.slack)} too late for a date that can't move` : "\nCritical: if this slips, everything does"}${x.group || !t.began ? "" : `\nReally started ${show(t.began)}${t.ended ? `, finished ${show(t.ended)}` : ""}`}${x.pushed && !x.group ? `\n${t.began || t.done ? "What's left was" : "It was"} moved to ${show(r.cal.date(r.from))}` : ""}${t.due ? `\nDeadline ${show(t.due)}${x.missed ? `, missed by ${this.days(x.missed)}` : ""}` : ""}${x.broken ? `\n${x.broken} ${show(t.from)}: that can't be kept` : ""}${x.late ? "\nLate" : ""}${x.over ? `\n${x.over} working days later than the baseline` : ""}`;
      g.append(svg("title", {}, about));
      if (t.base) {
        const [b0, b1] = [k.x(t.base[0]), k.x(t.base[1]) + k.z];
        g.append(svg("rect", { x: b0, y: y + 9.5, width: Math.max(2, b1 - b0), height: 3, rx: 1.5, fill: c.base }));
      }
      let label;
      const [x0, x1] = k.span(t, x);
      if (x.mile) {
        const mx = x0;
        ends.set(t.id, [mx - 7, mx + 7]);
        g.append(svg("path", { d: `M${mx} ${y - 8}L${mx + 8} ${y}L${mx} ${y + 8}L${mx - 8} ${y}Z`, fill: crit ? "url(#g-crit)" : c.mile, stroke: c.sheet, "stroke-width": 1, "data-part": "bar" }));
        label = mx + 13;
      } else {
        ends.set(t.id, [x0, x1]);
        if (x.group) {
          const w = Math.min(6, (x1 - x0) / 2);
          g.append(svg("path", { d: `M${x0} ${y - 5}H${x1}V${y + 6}L${x1 - w} ${y}H${x0 + w}L${x0} ${y + 6}Z`, fill: crit ? c.crit[1] : c.group, "data-part": "bar" }));
        } else {
          const w = x1 - x0;
          const piece = (a, b) => {
            const rx = Math.min(5, (b - a) / 2);
            g.append(svg("rect", { x: a, y: y - 8, width: b - a, height: 16, rx, fill: `url(#${crit ? "g-crit" : "g-bar"})`, stroke: "rgba(255,255,255,.28)", "stroke-width": .8, opacity: x.done >= 100 ? .55 : 1, "data-part": "bar" }));
          };
          const did = width => g.append(svg("rect", { x: x0, y: y + 3, width, height: 5, rx: Math.min(2.5, w / 2), fill: c.done, "pointer-events": "none" }));
          if (x.pushed && (t.began || t.done > 0)) {
            // What was done then, and the rest from the day it was moved to.
            const [a, b] = [t.done > 0 ? Math.max(x0 + 3, k.end(x.es + (t.dur * t.done) / 100)) : x0, k.begin(r.from)];
            b > a && g.append(svg("line", { x1: a, x2: b, y1: y, y2: y, stroke: crit ? c.crit[0] : c.bar[0], "stroke-width": 2, "stroke-dasharray": "2 3" }), svg("rect", { x: a, y: y - 8, width: b - a, height: 16, fill: "transparent", "data-part": "bar" }));
            a > x0 && piece(x0, a);
            a > x0 && did(a - x0);
            piece(Math.min(b, x1 - 3), x1);
          } else {
            piece(x0, x1);
            x.done > 0 && x.done < 100 && did((w * x.done) / 100);
          }
          x.done >= 100 && w > 16 && g.append(svg("path", { d: `M${x0 + w / 2 - 4} ${y}l3 3 5-6`, fill: "none", stroke: "#fff", "stroke-width": 1.8, "pointer-events": "none" }));
          picture || g.append(svg("rect", { x: x1 - Math.min(6, w / 3), y: y - 9, width: Math.min(6, w / 3) + 2, height: 18, fill: "transparent", "data-part": "size" }));
        }
        label = x1 + 9;
      }
      if (t.due) {
        const dx = k.x(t.due) + k.z;
        g.append(svg("path", { d: `M${dx} ${y + 9}l-5.5-7h3.2v-10h4.6v10h3.2z`, fill: x.missed ? c.today : c.sheet, stroke: x.missed ? c.sheet : c.due, "stroke-width": x.missed ? 3 : 1.5, "stroke-linejoin": "round", ...(x.missed ? { "paint-order": "stroke" } : {}), class: "due-mark", "pointer-events": "none" }));
        label = Math.abs(dx - label) < 14 || (dx > label && dx < label + 60) ? dx + 12 : label;
      }
      if (!picture) {
        const [e0, e1] = ends.get(t.id);
        g.append(svg("circle", { cx: e1 + 7, cy: y, r: 4.5, class: "dot", fill: c.sheet, stroke: c.link, "stroke-width": 1.6, "data-part": "FS" }));
        g.append(svg("circle", { cx: e0 - 7, cy: y, r: 4.5, class: "dot", fill: c.sheet, stroke: c.link, "stroke-width": 1.6, "data-part": "SS" }));
        label += 8;
      }
      const side = [t.who, x.over > 0 ? `+${x.over}d` : ""].filter(Boolean).join("  ");
      const name = narrow.matches ? t.name : side;
      name && g.append(text(label, y + 4, name, { fill: x.over > 0 && !narrow.matches ? c.today : c.soft, "pointer-events": "none", stroke: c.sheet, "stroke-width": 3.5, "stroke-linejoin": "round", "paint-order": "stroke" }));
      bars.append(g);
    });

    // Links
    const links = svg("g", { fill: "none", stroke: c.link, "stroke-width": 1.2 });
    for (const t of vis) {
      for (const a of t.after) {
        const [i, j] = [place.get(a.id), place.get(t.id)];
        if (i === undefined || (i < lo && j < lo) || (i >= hi && j >= hi)) {
          continue;
        }
        const [x1, y1] = [ends.get(a.id)[a.type[0] == "F" ? 1 : 0], mid(i)];
        const [x2, y2] = [ends.get(t.id)[a.type[1] == "F" ? 1 : 0], mid(j)];
        const [o, n] = [a.type[0] == "F" ? 1 : -1, a.type[1] == "F" ? 1 : -1];
        const down = y2 > y1 ? 1 : -1;
        let d;
        if (o == 1 && n == -1 && x2 - x1 >= -2) {
          // straight over, then down onto the start
          const xx = Math.max(x2 + 5, x1 + 5);
          d = `M${x1} ${y1}H${xx - 3}q3 0 3 ${3 * down}V${y2 - 9 * down}`;
        } else {
          const [ax, bx] = [x1 + 9 * o, x2 + 11 * n];
          if (o == n) {
            const far = o > 0 ? Math.max(ax, bx) : Math.min(ax, bx);
            d = `M${x1} ${y1}H${far}V${y2}H${x2 + 1 * n}`;
          } else {
            const ym = y1 + (ROW / 2) * down;
            d = `M${x1} ${y1}H${ax}V${ym}H${bx}V${y2}H${x2 + 1 * n}`;
          }
        }
        const both = this.set.critical && r.rows.get(a.id).critical && r.rows.get(t.id).critical;
        links.append(svg("path", { d, "marker-end": "url(#g-tip)", ...(both ? { stroke: c.crit[0] } : {}) }));
        picture || links.append(svg("path", { d, stroke: "transparent", "stroke-width": 9, class: "hit", "data-from": a.id, "data-to": t.id }, svg("title", {}, "Click to change or remove this link")));
      }
    }
    const font = `"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif`;
    if (picture) {
      return { c, k, defs, back, line, links, bars, head, height: vis.length * ROW, font };
    }
    const [sx, sy] = [this.right.scrollLeft, this.left.scrollTop];
    const [a, b] = [Math.min(this.sel.a, this.sel.b), Math.max(this.sel.a, this.sel.b)];
    const band = svg("rect", { x: 0, y: a * ROW, width: k.width, height: (b - a + 1) * ROW, fill: c.line });
    const topSvg = svg("svg", { class: "plan-head", width: k.width, height: HEAD, "font-family": font }, head);
    this.pic = svg("svg", { class: "plan-pic", width: k.width, height, "font-family": font }, defs, back, band, line, links, bars, svg("path", { class: "rubber", fill: "none", stroke: c.link, "stroke-width": 1.6, "stroke-dasharray": "4 3" }));
    this.right.replaceChildren(topSvg, this.pic);
    this.right.scrollLeft = sx;
    this.right.scrollTop = sy;
    return null;
  }

  center() {
    // Start with the first unfinished work in view.
    const open = this.tasks.map(t => this.r.rows.get(t.id)).filter(x => !x.group && x.done < 100).map(x => x.start).sort()[0];
    this.left.scrollTop = this.right.scrollTop = 0;
    this.right.scrollLeft = this.k && open ? Math.max(0, this.k.x(open) - 60) : 0;
  }

  zoom(by) {
    const was = this.k;
    const mid = this.right.scrollLeft + this.right.clientWidth / 2;
    const date = was && mid / was.z;
    this.set.zoom = clamp(this.set.zoom + by, 0, ZOOM.length - 1);
    this.keep();
    this.chart();
    if (was && this.k.z != was.z) {
      const shift = S.daysBetween(was.day0, this.k.day0);
      this.right.scrollLeft = (date - shift) * this.k.z - this.right.clientWidth / 2;
    }
  }

  // ---- The table ----

  pick(i, c, more = false) {
    const cols = this.cols.map(x => COLS.indexOf(x));
    this.sel.c = cols.includes(c) ? c : cols.reduce((m, x) => (Math.abs(x - c) < Math.abs(m - c) ? x : m));
    if (more) {
      this.sel.b = this.sel.a;
      this.sel.a = clamp(i, 0, this.vis.length);
      this.sel.b = this.from ?? this.sel.b;
    } else {
      this.sel.a = this.sel.b = this.from = clamp(i, 0, this.vis.length);
    }
    this.table();
    this.chart();
    const [y, t] = [HEAD + this.sel.a * ROW, this.left.scrollTop];
    if (y < t + HEAD) {
      this.left.scrollTop = y - HEAD;
    } else if (y + ROW > t + this.left.clientHeight) {
      this.left.scrollTop = y + ROW - this.left.clientHeight;
    }
    this.refill();
    this.left.querySelector(`[data-i="${this.sel.a}"] [data-c="${this.sel.c}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  /** Opens the cell for typing. */
  type(first = null) {
    const { a, c } = this.sel;
    const { key } = COLS[c];
    const t = this.vis[a] ?? null;
    if (key == "n" || key == "slack") {
      return;
    }
    const cell = this.left.querySelector(`[data-i="${a}"] [data-c="${c}"]`);
    const x = t && this.r.rows.get(t.id);
    const now = !t ? "" : key == "start" || key == "finish" ? x[key] : key == "due" ? (t.due ?? "") : key == "cost" ? String(t.cost || "") : key == "done" ? String(Math.round(x.done)) : key == "name" ? t.name : this.text(t, key);
    const box = h("input", { type: "text", class: "cell-edit", value: first ?? now, spellcheck: false, placeholder: { after: "3, 5SS+2d", dur: "3d, 2w, 4h, 0", start: "jan 5", finish: "jan 9", due: "jan 9" }[key] ?? "" });
    const pad = key == "name" && t ? cell.querySelector(".tx").offsetLeft - cell.offsetLeft - 5 : 0;
    box.style.marginInlineStart = `${Math.max(0, pad)}px`;
    let over = false;
    const end = (save, dy = 0, dx = 0) => {
      if (over) {
        return;
      }
      over = true;
      const text = box.value;
      box.remove();
      const good = !save || text == now || this.put(t, key, text);
      if (!good && document.hasFocus()) {
        this.pick(a, c);
        this.type(text);
        return;
      }
      if (dy || dx) {
        dx ? this.next(dx) : this.pick(a + dy, c);
      } else {
        this.table();
      }
      this.left.focus({ preventScroll: true });
    };
    box.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.key == "Enter" && !e.isComposing) {
        end(true, e.shiftKey ? -1 : 1);
      } else if (e.key == "Tab") {
        end(true, 0, e.shiftKey ? -1 : 1);
      } else if (e.key == "Escape") {
        end(false);
      } else {
        return;
      }
      e.preventDefault();
    });
    box.addEventListener("paste", e => {
      const text = e.clipboardData.getData("text/plain");
      if (key == "name" && /\n./.test(text.trim())) {
        e.preventDefault();
        over = true;
        box.remove();
        this.paste(text);
      }
    });
    box.addEventListener("blur", () => end(true));
    cell.append(box);
    cell.classList.add("typing");
    box.focus();
    first == null ? box.select() : box.setSelectionRange(box.value.length, box.value.length);
  }

  next(dx) {
    const cols = this.cols.map(x => COLS.indexOf(x)).filter(i => !["n", "slack"].includes(COLS[i].key));
    const i = cols.indexOf(this.sel.c) + dx;
    const wrap = i < 0 ? -1 : i >= cols.length ? 1 : 0;
    this.pick(this.sel.a + wrap, cols[(i + cols.length) % cols.length]);
  }

  /** A list from anywhere: one task per line, indented lines go in the one above. A time may follow a tab. */
  paste(text) {
    const lines = text.replace(/\r/g, "").split("\n").filter(l => l.trim());
    if (!lines.length) {
      return;
    }
    const t = this.vis[this.sel.a];
    const at = t ? this.tasks.indexOf(t) : this.tasks.length;
    const base = t ? t.level : 0;
    const depth = l => /^[\t ]*/.exec(l)[0].replace(/\t/g, "    ").length;
    const steps = [...new Set(lines.map(depth))].sort((a, b) => a - b);
    const days = this.p.week.filter(Boolean).length || 5;
    let id = Math.max(0, ...this.tasks.map(x => x.id));
    const made = lines.map(l => {
      const [name, len = ""] = l.trim().split("\t");
      const done = /^(?:[-*+]\s+)?\[[xX]\]\s/.test(name);
      return { ...this.fresh(base + steps.indexOf(depth(l))), id: ++id, name: name.replace(/^(?:[-*+•]\s+|\d+[.)]\s+)?(?:\[[ xX]\]\s+)?/, "").trim(), dur: S.parseLength(len, days) ?? 1, done: done ? 100 : 0 };
    });
    this.edit(() => this.tasks.splice(at, 0, ...made));
    this.left.focus();
  }

  key(e) {
    if (e.target != this.left || !this.p) {
      return;
    }
    const { a, c } = this.sel;
    const cols = this.cols.map(x => COLS.indexOf(x));
    const ci = cols.indexOf(c);
    const t = this.vis[a];
    if (e.altKey && e.shiftKey && (e.key == "ArrowRight" || e.key == "ArrowLeft")) {
      this.indent(e.key == "ArrowRight" ? 1 : -1);
    } else if (e.altKey && !e.ctrlKey && (e.key == "ArrowUp" || e.key == "ArrowDown")) {
      this.shift(e.key == "ArrowDown" ? 1 : -1);
    } else if (e.ctrlKey && !e.altKey && /^[zy]$/i.test(e.key)) {
      e.key.toLowerCase() == "y" || e.shiftKey ? this.step(this.redo, this.undo) : this.step(this.undo, this.redo);
    } else if (e.ctrlKey && e.key == "a") {
      this.from = this.sel.b = 0;
      this.sel.a = Math.max(0, this.vis.length - 1);
      this.table();
      this.chart();
    } else if (e.ctrlKey || e.altKey || e.metaKey) {
      return;
    } else if (e.key == "ArrowDown" || e.key == "ArrowUp") {
      this.pick(a + (e.key == "ArrowDown" ? 1 : -1), c, e.shiftKey);
    } else if (e.key == "PageDown" || e.key == "PageUp") {
      this.pick(a + (e.key == "PageDown" ? 15 : -15), c, e.shiftKey);
    } else if (e.key == "ArrowRight" || e.key == "ArrowLeft") {
      this.pick(a, cols[clamp(ci + (e.key == "ArrowRight" ? 1 : -1), 0, cols.length - 1)]);
    } else if (e.key == "Home" || e.key == "End") {
      this.pick(e.key == "Home" ? 0 : this.vis.length, c);
    } else if (e.key == "Tab") {
      this.next(e.shiftKey ? -1 : 1);
    } else if (e.key == "Enter" || e.key == "F2") {
      this.type();
    } else if (e.key == "Insert") {
      this.insert();
    } else if (e.key == "Delete" || e.key == "Backspace") {
      ["n", "name"].includes(COLS[c].key) ? this.delete() : t && this.put(t, COLS[c].key, "");
    } else if (e.key == " " && t) {
      this.finishTask([t], this.r.rows.get(t.id).done < 100);
    } else if (e.key.length == 1) {
      this.type(e.key);
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  wire() {
    const { left, right } = this;
    left.addEventListener("keydown", e => this.key(e));
    left.addEventListener("paste", e => {
      if (e.target == left) {
        e.preventDefault();
        this.paste(e.clipboardData.getData("text/plain"));
      }
    });
    left.addEventListener("copy", e => {
      if (e.target.closest?.("input")) {
        return;
      }
      e.preventDefault();
      const [a, b] = [Math.min(this.sel.a, this.sel.b), Math.max(this.sel.a, this.sel.b)];
      e.clipboardData.setData("text/plain", this.vis.slice(a, b + 1).map(t => "\t".repeat(t.level) + ["name", "dur", "start", "finish", "after", "done", "who", "cost"].map(k => this.text(t, k)).join("\t")).join("\n"));
    });
    const spot = e => {
      const row = e.target.closest(".pr[data-i]");
      return row && { i: Number(row.dataset.i), c: Number(e.target.closest("[data-c]")?.dataset.c ?? 1) };
    };
    left.addEventListener("pointerdown", e => {
      const at = spot(e);
      if (!at || e.target.closest("input")) {
        return;
      }
      const t = this.vis[at.i];
      if (e.target.closest(".fold")) {
        e.preventDefault();
        t.shut = !t.shut;
        this.changed();
        return;
      }
      if (e.target.closest(".to-note")) {
        const name = /\[\[([^\]|#^]+)/.exec(`${t.name} ${t.notes}`)[1];
        const rel = Vault.resolve(name);
        window.komodo.go(rel ? { view: "notes", note: rel } : { view: "notes", make: name });
        return;
      }
      if (e.button == 2 && this.chosen().includes(this.tasks.indexOf(t))) {
        return;
      }
      const grab = COLS[at.c].key == "n" && t && e.button == 0 && !e.shiftKey;
      const inside = grab && at.i >= Math.min(this.sel.a, this.sel.b) && at.i <= Math.max(this.sel.a, this.sel.b);
      inside || this.pick(at.i, at.c, e.shiftKey);
      grab && this.grab(e);
    });
    left.addEventListener("dblclick", e => {
      const at = spot(e);
      if (at && !e.target.closest("input, button")) {
        COLS[at.c].key == "n" ? this.details(this.vis[at.i]) : this.type();
      }
    });
    left.addEventListener("click", e => {
      // The row for new tasks takes one click, and so does a cell that's already chosen.
      const at = spot(e);
      at && at.i == this.vis.length && !e.target.closest("input") && this.type();
    });
    left.addEventListener("contextmenu", e => {
      const at = spot(e);
      if (!e.target.closest("input")) {
        e.preventDefault();
        at && this.vis[at.i] && this.rowMenu(e);
      }
    });
    left.addEventListener("wheel", e => {
      if (!e.ctrlKey && !e.shiftKey && e.deltaY) {
        e.preventDefault();
        left.scrollTop += e.deltaY * (e.deltaMode ? 18 : 1);
      }
    }, { passive: false });
    // The two halves scroll together.
    left.addEventListener("scroll", () => Math.abs(right.scrollTop - left.scrollTop) > 0.5 && (right.scrollTop = left.scrollTop));
    left.addEventListener("scroll", () => this.refill());
    right.addEventListener("scroll", () => Math.abs(right.scrollTop - left.scrollTop) > 0.5 && (left.scrollTop = right.scrollTop));
    right.addEventListener("wheel", e => {
      if (e.ctrlKey) {
        e.preventDefault();
        this.wheel = (this.wheel ?? 0) + e.deltaY * (e.deltaMode ? 18 : 1);
        if (Math.abs(this.wheel) > 50) {
          this.zoom(this.wheel < 0 ? 1 : -1);
          this.wheel = 0;
        }
      } else if (e.shiftKey && !e.deltaX) {
        e.preventDefault();
        right.scrollLeft += e.deltaY * (e.deltaMode ? 18 : 1);
      }
    }, { passive: false });
    this.bar.addEventListener("pointerdown", e => {
      e.preventDefault();
      this.bar.setPointerCapture(e.pointerId);
      const was = this.set.left - e.clientX;
      const move = m => {
        this.set.left = clamp(was + m.clientX, 160, this.split.clientWidth - 160);
        this.split.style.setProperty("--left", `${this.set.left}px`);
      };
      this.bar.addEventListener("pointermove", move);
      this.bar.addEventListener("lostpointercapture", () => {
        this.bar.removeEventListener("pointermove", move);
        this.keep();
      }, { once: true });
    });
    right.addEventListener("pointerdown", e => this.down(e));
    right.addEventListener("dblclick", e => {
      const id = e.target.closest("[data-id]")?.dataset.id;
      id && this.details(this.tasks.find(t => t.id == id));
    });
    right.addEventListener("contextmenu", e => {
      e.preventDefault();
      const g = e.target.closest("[data-id]");
      if (g) {
        this.pick(this.vis.findIndex(t => t.id == g.dataset.id), this.sel.c);
        this.rowMenu(e);
      }
    });
  }

  /** Dragging a row by its number. */
  grab(e) {
    const { left } = this;
    const y0 = e.clientY;
    let to = null;
    left.setPointerCapture(e.pointerId);
    const move = m => {
      if (Math.abs(m.clientY - y0) < 5 && to === null) {
        return;
      }
      const y = m.clientY - left.getBoundingClientRect().top - HEAD + left.scrollTop;
      to = clamp(Math.round(y / ROW), 0, this.vis.length);
      left.querySelectorAll(".drop").forEach(x => x.classList.remove("drop"));
      left.querySelector(`[data-i="${to}"]`)?.classList.add("drop");
    };
    left.addEventListener("pointermove", move);
    left.addEventListener("lostpointercapture", () => {
      left.removeEventListener("pointermove", move);
      left.querySelectorAll(".drop").forEach(x => x.classList.remove("drop"));
      if (to !== null) {
        const mark = this.vis[to];
        this.move(mark ? this.tasks.indexOf(mark) : this.tasks.length);
      }
    }, { once: true });
  }

  // ---- The chart ----

  down(e) {
    if (e.button) {
      return;
    }
    const { right } = this;
    const hit = e.target.closest(".hit");
    if (hit) {
      this.linkMenu(Number(hit.dataset.from), Number(hit.dataset.to), e);
      return;
    }
    const g = e.target.closest("[data-id]");
    const x0 = e.clientX;
    const y0 = e.clientY;
    if (!g) {
      // Drag the paper.
      const [sx, sy] = [right.scrollLeft, right.scrollTop];
      if (e.target.closest(".plan-pic, .plan-head")) {
        right.setPointerCapture(e.pointerId);
        const move = m => {
          right.scrollLeft = sx - (m.clientX - x0);
          right.scrollTop = sy - (m.clientY - y0);
        };
        right.addEventListener("pointermove", move);
        right.addEventListener("lostpointercapture", () => right.removeEventListener("pointermove", move), { once: true });
      }
      return;
    }
    e.preventDefault();
    const id = Number(g.dataset.id);
    const { part } = e.target.dataset;
    const row = this.r.rows.get(id);
    const { k } = this;
    this.pick(this.vis.findIndex(t => t.id == id), this.sel.c);
    this.left.focus({ preventScroll: true });
    right.setPointerCapture(e.pointerId);
    const before = this.copy();
    const { cal } = this.r;
    let moved = false;
    let to = null;
    const held = this.tasks.find(t => t.id == id);
    const stuck = row.group ? "" : part == "size" ? held.ended && "It's finished. Change the day it finished in the list." : part == "bar" && (held.began || held.done > 0) && "It has started already, so it stays there. The day it started can be changed in the list.";
    const point = m => {
      const q = this.pic.getBoundingClientRect();
      return [m.clientX - q.left, m.clientY - q.top];
    };
    const [px] = point(e);
    const edge = k.span(held, row)[part == "size" ? 1 : 0];
    const move = m => {
      if (!moved && Math.hypot(m.clientX - x0, m.clientY - y0) < 4) {
        return;
      }
      if (stuck) {
        moved || toast(stuck);
        moved = true;
        return;
      }
      moved = true;
      const [x, y] = point(m);
      if (part == "FS" || part == "SS") {
        const t = this.vis[Math.floor(y / ROW)];
        to = t && t.id != id ? t.id : null;
        const [cx, cy] = [Number(e.target.getAttribute("cx")), Number(e.target.getAttribute("cy"))];
        this.pic.querySelector(".rubber").setAttribute("d", `M${cx} ${cy}L${x} ${y}`);
        this.pic.querySelectorAll(".aim").forEach(q => q.classList.remove("aim"));
        to && this.pic.querySelector(`[data-id="${to}"]`)?.classList.add("aim");
        return;
      }
      const [p, tasks] = JSON.parse(before);
      const t = tasks.find(q => q.id == id);
      const at = edge + x - px;
      if (part == "size") {
        // The last day it still covers.
        const last = cal.index(S.addDays(k.day0, Math.ceil(at / k.z - 0.5) - 1));
        t.dur = S.stretch(t, row, Math.max(1, last - Math.floor(row.es + 1e-6) + 1), this.r.from) ?? t.dur;
      } else {
        const day = S.addDays(k.day0, Math.round(at / k.z) - (row.edge ? 1 : 0));
        [this.p, this.tasks] = [p, tasks];
        this.pin(t, cal.date(cal.index(day)));
      }
      [this.p, this.tasks] = [p, tasks];
      const keep = right.scrollLeft;
      this.render();
      right.scrollLeft = keep;
    };
    const stop = () => {
      right.removeEventListener("pointermove", move);
      removeEventListener("keydown", quit, true);
      this.pic.querySelector(".rubber")?.removeAttribute("d");
      if (!moved) {
        return;
      }
      if (part == "FS" || part == "SS") {
        this.pic.querySelectorAll(".aim").forEach(q => q.classList.remove("aim"));
        to && this.edit(() => {
          const t = this.tasks.find(q => q.id == to);
          t.after = [...t.after.filter(a => a.id != id), { id, type: part, lag: 0 }];
          this.inside(id, to);
        });
      } else if (this.copy() != before) {
        this.undo.push(before);
        this.redo = [];
        this.changed();
      }
    };
    const quit = ev => {
      if (ev.key == "Escape") {
        ev.stopPropagation();
        to = null;
        this.restore(before);
        this.render();
        right.releasePointerCapture(e.pointerId);
      }
    };
    right.addEventListener("pointermove", move);
    right.addEventListener("lostpointercapture", stop, { once: true });
    addEventListener("keydown", quit, true);
  }

  inside(a, b) {
    const ends = S.groups(this.tasks);
    const [i, j] = [a, b].map(id => this.tasks.findIndex(t => t.id == id));
    if ((i < j && j < ends[i]) || (j < i && i < ends[j])) {
      throw new Error("A task can't be linked to the group it's in.");
    }
  }

  // ---- Menus and dialogs ----

  linkMenu(from, to, e) {
    const t = this.tasks.find(x => x.id == to);
    const a = t.after.find(x => x.id == from);
    const [n1, n2] = [this.tasks.find(x => x.id == from).name || "Untitled", t.name || "Untitled"];
    menu(null, [
      { label: "Change link…", run: async () => {
        const r = await ask({ title: "Link", text: `“${n1}” to “${n2}”`, ok: "Change", fields: [
          { name: "type", label: "How", type: "select", value: a.type, options: [["FS", "Starts when the first one finishes"], ["SS", "Both start together"], ["FF", "Both finish together"], ["SF", "Finishes when the first one starts"]] },
          { name: "lag", label: "Wait (or -2d to overlap)", value: a.lag ? `${a.lag < 0 ? "-" : ""}${S.showLength(Math.abs(a.lag))}` : "0" }],
          check: v => {
            const m = /^\s*([+-]?)(.*)$/.exec(v.lag);
            const lag = S.parseLength(m[2] || "0", this.p.week.filter(Boolean).length);
            if (lag === null) {
              throw new Error(`I can't read “${v.lag}”. Try 2d, 1w or -1d.`);
            }
            return { type: v.type, lag: m[1] == "-" ? -lag : lag };
          } });
        r && this.edit(() => { const x = this.tasks.find(q => q.id == to); x.after = x.after.map(q => (q.id == from ? { id: from, ...r } : q)); });
      } },
      { label: "Remove link", danger: true, run: () => this.edit(() => { const x = this.tasks.find(q => q.id == to); x.after = x.after.filter(q => q.id != from); }) },
    ], { x: e.clientX, y: e.clientY });
  }

  rowMenu(e) {
    const rows = this.chosen();
    const t = this.vis[this.sel.a];
    if (!t) {
      return;
    }
    const x = this.r.rows.get(t.id);
    const picked = this.vis.slice(Math.min(this.sel.a, this.sel.b), Math.max(this.sel.a, this.sel.b) + 1);
    const chain = picked.length > 1 && !picked.some(q => this.r.rows.get(q.id).group);
    const note = /\[\[([^\]|#^]+)/.exec(`${t.name} ${t.notes}`)?.[1];
    menu(null, [
      { label: "Details…", run: () => this.details(t) },
      { label: x.done >= 100 ? "Not done after all" : "Mark done", run: () => this.finishTask(picked, x.done < 100) },
      chain && { label: "Link in order", run: () => this.edit(() => {
        picked.slice(1).forEach((q, i) => {
          const b = this.tasks.find(o => o.id == q.id);
          b.after.some(a => a.id == picked[i].id) || b.after.push({ id: picked[i].id, type: "FS", lag: 0 });
        });
      }) },
      !x.group && !t.began && !t.done && { label: "Started today", run: () => this.edit(() => { this.tasks.find(q => q.id == t.id).began = today(); }) },
      !t.began && !t.done && (t.from || t.rule == "alap") && { label: `Let it start as early as it can (now: ${S.RULES[t.rule ?? "snet"].says.toLowerCase()}${t.from ? ` ${show(t.from)}` : ""})`, run: () => this.edit(() => Object.assign(this.tasks.find(q => q.id == t.id), { from: null, rule: null })) },
      null,
      { label: "Add a task above", run: () => this.insert() },
      { label: "Make part of the task above", run: () => this.indent(1) },
      t.level > 0 && { label: "Move out of the group", run: () => this.indent(-1) },
      null,
      { label: "Remind me when it's due…", run: () => window.komodo.go({ view: "reminders", remind: { title: `${t.name} (${this.p.name})`, link: null, when: `${t.due ?? x.finish} 9am` } }) },
      note && { label: "Open its note", run: () => window.komodo.go(Vault.resolve(note) ? { view: "notes", note: Vault.resolve(note) } : { view: "notes", make: note }) },
      { label: rows.length == 1 ? "Delete" : `Delete ${rows.length} tasks`, danger: true, run: () => this.delete() },
    ].filter(q => q !== false && q !== undefined && q !== 0), { x: e.clientX, y: e.clientY });
  }

  async details(t) {
    if (!t) {
      return;
    }
    const x = this.r.rows.get(t.id);
    const f = (name, label, value, more = {}) => ({ name, label, value, ...more });
    const rule = t.rule ?? (t.from ? "snet" : "");
    const r = await ask({ title: `Task ${this.tasks.indexOf(t) + 1}`, ok: "Save", wide: true, fields: [
      f("name", "Name", t.name, { full: true }), ...(x.group ? [] : [f("dur", "Time (0 for a milestone)", this.text(t, "dur"))]), f("after", "After (row numbers)", this.text(t, "after"), { placeholder: "3, 5SS+2d" }),
      ...(x.group ? [f("start", "Don't start before", t.from ?? "", { placeholder: ASAP })] : [f("rule", "When", rule, { type: "select", options: [["", ASAP], ...Object.entries(S.RULES).map(([k, v]) => [k, v.says])] }), f("start", "Date for that", t.from ?? "", { placeholder: "jan 5" })]),
      f("due", "Deadline", t.due ?? "", { placeholder: "None" }),
      ...(x.group ? [] : [f("done", "Done, in %", String(t.done)), f("began", "Really started", t.began ?? "", { placeholder: "Not yet" }), f("ended", "Really finished", t.ended ?? "", { placeholder: "Not yet" })]),
      f("who", "Who", t.who), f("cost", "Cost", t.cost ? String(t.cost) : ""), f("notes", "Notes", t.notes, { placeholder: "[[Name of a note]] links to it", full: true })],
      check: v => {
        const days = this.p.week.filter(Boolean).length || 5;
        const copy = { ...t };
        for (const key of ["name", "dur", "after", "done", "who", "cost", "due"]) {
          key in v && (key != "dur" || v.dur.trim() != this.text(t, "dur")) && this.assign(copy, x, key, v[key].trim(), days);
        }
        const from = v.start.trim() ? readDate(v.start) : null;
        // A date without a rule, or the other way round, says enough.
        const kind = v.rule || (from && from != t.from ? "snet" : "");
        if (kind && kind != "alap" && !from && !x.group) {
          throw new Error(`“${S.RULES[kind].says}” needs a date.`);
        }
        copy.from = x.group ? from : !kind || kind == "alap" ? null : from;
        copy.rule = x.group || !kind || kind == "snet" ? null : kind;
        if (!x.group) {
          // Only what was changed here; Done may have changed them too.
          v.began.trim() == (t.began ?? "") || (copy.began = v.began.trim() ? this.happened(v.began) : null);
          if (v.ended.trim() != (t.ended ?? "")) {
            copy.ended = v.ended.trim() ? this.happened(v.ended) : null;
            copy.ended && copy.done < 100 && S.progress(copy, x, 100, today());
          }
          if (copy.began && copy.ended && copy.began > copy.ended) {
            throw new Error("It can't finish before it started.");
          }
        }
        copy.notes = v.notes.trim();
        return copy;
      } });
    r && this.edit(() => {
      const i = this.tasks.findIndex(q => q.id == t.id);
      this.tasks[i] = r;
    });
    this.left.focus();
  }

  more(anchor) {
    const base = this.tasks.some(t => t.base);
    menu(anchor, [
      { label: "Project settings…", run: () => this.settings() },
      { label: "Show the critical path", checked: this.set.critical, run: () => { this.set.critical = !this.set.critical; this.keep(); this.render(); } },
      { label: base ? "Save a new baseline" : "Save this plan as the baseline", run: () => this.baseline() },
      ...(base ? [{ label: "Remove the baseline", run: () => this.edit(() => this.tasks.forEach(t => (t.base = null))) }] : []),
      { label: "Fold or unfold all groups", run: () => this.foldAll() },
      null,
      { label: "Save for Microsoft Project (XML)…", run: () => this.exportFile("xml") },
      { label: "Save as a spreadsheet (CSV)…", run: () => this.exportFile("csv") },
      { label: "Save as a picture (PNG)…", run: () => this.exportFile("png") },
      null,
      { label: "Delete project", danger: true, run: () => this.remove(this.p) },
    ]);
  }

  baseline() {
    const ok = this.edit(() => this.tasks.forEach(t => {
      const x = this.r.rows.get(t.id);
      t.base = [x.start, x.finish];
    }));
    ok && toast("Saved. Later changes show against this plan.");
  }

  foldAll() {
    const on = this.tasks.some(t => this.r.rows.get(t.id).group && !t.shut);
    this.tasks.forEach(t => (t.shut = on));
    this.changed();
  }

  async settings() {
    const week = this.p.week.join("");
    const r = await ask({ title: "Project settings", ok: "Save", fields: [
      { name: "start", label: "Starts", value: this.p.start },
      { name: "week", label: "Work days", type: "select", value: week, options: WEEKS.some(w => w[0] == week) ? WEEKS : [[week, "As it is now"], ...WEEKS] },
      { name: "off", label: "Days off", value: this.p.off.join(", "), placeholder: "2027-01-18, 2027-12-24..2028-01-01" },
      { name: "asof", label: "Work that isn't done in time", type: "select", value: this.p.asof ?? "", options: [["", "Stays where it was planned"], ...(S.isDate(this.p.asof ?? "") ? [[this.p.asof, `Was moved to ${show(this.p.asof)}`]] : []), ["auto", "Moves along with today, every day"]] },
      { name: "notes", label: "Notes", value: this.p.notes, placeholder: "[[Name of a note]] links to it" }],
      check: v => ({ asof: v.asof || null, start: readDate(v.start), week: [...v.week].map(Number), notes: v.notes.trim(), off: v.off.split(/[,;]+/).map(s => s.trim()).filter(Boolean).map(s => {
        const [a, b] = s.split(/\s*(?:\.\.|\bto\b)\s*/).map(readDate);
        return b && b != a ? `${a}..${b}` : a;
      }) }) });
    r && this.edit(() => Object.assign(this.p, r));
  }

  async importFile() {
    try {
      const path = await pickFile({ title: "Open a Microsoft Project XML file", filters: [["Microsoft Project XML", "*.xml"]] });
      path && (await this.bring(await IOUtils.readUTF8(path)));
    } catch (e) {
      fail(e);
    }
  }

  async bring(text) {
    const { project, tasks } = fromXML(text);
    await this.make({ ...project, id: null }, tasks);
  }

  async exportFile(kind) {
    try {
      const [label, pattern] = { xml: ["Microsoft Project XML", "*.xml"], csv: ["CSV", "*.csv"], png: ["Picture", "*.png"] }[kind];
      const path = await pickFile({ title: "Save", mode: "save", name: `${safeName(this.p.name) || "Project"}.${kind}`, filters: [[label, pattern]] });
      if (!path) {
        return;
      }
      if (kind == "png") {
        await IOUtils.write(path, await this.picture());
      } else {
        await IOUtils.writeUTF8(path, kind == "xml" ? toXML(this.p, this.tasks, this.r) : this.csv());
      }
      toast("Saved", { label: "Show it", run: async () => (await IOUtils.getFile(path)).reveal() });
    } catch (e) {
      fail(e);
    }
  }

  csv() {
    const q = v => (/[",\n]/.test(String(v)) || /^[=+@-]/.test(String(v)) ? `"${(/^[=+@-]/.test(String(v)) ? `'${v}` : String(v)).replaceAll('"', '""')}"` : String(v));
    const head = ["Row", "WBS", "Task", "Days", "Start", "Finish", "After", "Done %", "Who", "Cost", "Slack days", "Critical", "Deadline", "Really started", "Really finished", "Rule", "Notes"];
    return `\ufeff${[head, ...this.tasks.map((t, i) => {
      const x = this.r.rows.get(t.id);
      return [i + 1, x.wbs, t.name, +x.dur.toFixed(3), x.start, x.finish, this.text(t, "after"), Math.round(x.done), t.who, x.cost || "", x.group ? "" : +x.slack.toFixed(3), x.critical ? "yes" : "", t.due ?? "", (!x.group && t.began) || "", (!x.group && t.ended) || "", t.from || t.rule == "alap" ? `${S.RULES[t.rule ?? "snet"].says}${t.from ? ` ${t.from}` : ""}` : "", t.notes];
    })].map(r => r.map(q).join(",")).join("\r\n")}\r\n`;
  }

  /** Task names and bars in one picture. */
  async picture() {
    const { c, k, defs, back, line, links, bars, head, height, font } = this.chart(true);
    const pen = new OffscreenCanvas(1, 1).getContext("2d");
    pen.font = `12.5px ${font}`;
    const wide = clamp(Math.max(...this.vis.map(t => pen.measureText(t.name).width + t.level * 14)) + 34, 140, 460);
    // Up to the end of the last bar and its label.
    const right = Math.min(k.width, k.x([this.r.finish, ...this.tasks.map(t => t.due)].filter(Boolean).sort().at(-1)) + k.z + 130);
    const rows = svg("g", { "font-size": 12.5, fill: c.text }, ...this.vis.map((t, i) => svg("text", { x: 14 + t.level * 14, y: i * ROW + ROW / 2 + 4, ...(this.r.rows.get(t.id).group ? { "font-weight": 600 } : {}) }, t.name)));
    const lines = svg("g", { stroke: c.line }, ...this.vis.map((_, i) => svg("line", { x1: 0, x2: wide + right, y1: i * ROW, y2: i * ROW })));
    const [w, t] = [wide + right, HEAD + height + 44];
    const all = svg("svg", { xmlns: NS, width: w, height: t, viewBox: `0 0 ${w} ${t}`, "font-family": font }, defs,
      svg("rect", { width: w, height: t, fill: c.sheet }),
      svg("text", { x: 14, y: 26, "font-size": 15, "font-weight": 600, fill: c.text }, this.p.name),
      svg("svg", { x: wide, y: 38, width: right, height: HEAD, overflow: "hidden" }, head),
      svg("g", { transform: `translate(0 ${38 + HEAD})` }, lines, svg("svg", { x: wide, width: right, height, overflow: "hidden" }, back, line, links, bars), rows),
      svg("line", { x1: wide, x2: wide, y1: 38, y2: t, stroke: c.strong }));
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(all))}`;
    await img.decode();
    const scale = Math.min(2, 16000 / Math.max(w, t));
    const canvas = new OffscreenCanvas(Math.round(w * scale), Math.round(t * scale));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  }
}
