/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Projects, kept in the same file as the tables. The dates are worked out by
 * schedule.sys.mjs; what's stored of them is a copy, so that SQL can ask.
 */

import { KomodoTables } from "chrome://browser/content/komodo/KomodoTables.sys.mjs";
import { plan, progress, WEEK } from "chrome://browser/content/komodo/schedule.sys.mjs";
import { stamp } from "chrome://browser/content/komodo/KomodoVault.sys.mjs";

const TASK = ["id", "pos", "level", "name", "dur", "hold", "done", "who", "cost", "notes", "shut", "base_start", "base_finish", "rule", "began", "ended", "due"];
const FOUND = ["wbs", "is_group", "start", "finish", "slack", "critical", "ready", "done_all", "cost_all", "missed"];
const objects = (cols, rows) => rows.map(r => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
const now = () => {
  const { day, time } = stamp();
  return `${day} ${time}`;
};

class Projects {
  #listeners = new Set();

  listen(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #tell(e) {
    for (const fn of [...this.#listeners]) {
      try {
        fn(e);
      } catch {
        this.#listeners.delete(fn);
      }
    }
  }

  /** Projects whose unfinished work moves along with today get their dates once a day. */
  async catchUp() {
    if (!(await KomodoTables.exists())) {
      return;
    }
    const { day } = stamp();
    for (const [id] of await KomodoTables.rows("SELECT id FROM _komodo_projects WHERE asof = 'auto' AND coalesce(planned, '') < :day", { day })) {
      const p = await this.load(id);
      await this.save(p.project, p.tasks, null, true);
    }
  }

  async list() {
    if (!(await KomodoTables.exists())) {
      return [];
    }
    await this.catchUp();
    const cols = ["id", "name", "start", "finish", "done", "tasks", "modified"];
    return objects(cols, await KomodoTables.rows(`SELECT ${cols.join(", ")} FROM _komodo_projects ORDER BY modified DESC, id DESC`));
  }

  async load(id) {
    const pc = ["id", "name", "start", "week", "off", "notes", "asof"];
    const [p] = objects(pc, await KomodoTables.rows(`SELECT ${pc.join(", ")} FROM _komodo_projects WHERE id = :id`, { id }));
    if (!p) {
      return null;
    }
    const rows = objects(TASK, await KomodoTables.rows(`SELECT ${TASK.join(", ")} FROM _komodo_project_tasks WHERE project = :id ORDER BY pos`, { id }));
    const links = await KomodoTables.rows("SELECT task, after, type, lag FROM _komodo_project_links WHERE project = :id ORDER BY rowid", { id });
    const tasks = rows.map(t => ({
      id: t.id, level: t.level, name: t.name ?? "", dur: Number(t.dur) || 0, from: t.hold, after: [], done: Number(t.done) || 0,
      who: t.who ?? "", cost: Number(t.cost) || 0, notes: t.notes ?? "", shut: !!t.shut, base: t.base_start && t.base_finish ? [t.base_start, t.base_finish] : null,
      rule: t.rule, began: t.began, ended: t.ended, due: t.due,
    }));
    const byId = new Map(tasks.map(t => [t.id, t]));
    for (const [task, after, type, lag] of links) {
      byId.has(after) && byId.get(task)?.after.push({ id: after, type, lag });
    }
    return {
      project: { ...p, week: /^[01]{7}$/.test(p.week) ? [...p.week].map(Number) : WEEK, off: (p.off ?? "").split(/[\s,;]+/).filter(Boolean), notes: p.notes ?? "" },
      tasks,
    };
  }

  /** Writes a project as it is now. source: who changed it, so they don't hear their own echo. same: only the dates moved along. */
  async save(project, tasks, source = null, same = false) {
    const { day } = stamp();
    const r = plan(project, tasks, day);
    const total = r.rows ? this.#total(tasks, r) : { done: 0, cost: 0 };
    const p = {
      name: project.name, start: project.start, week: project.week.join(""), off: project.off.join(", "), notes: project.notes,
      finish: r.finish ?? null, done: total.done, tasks: r.rows ? [...r.rows.values()].filter(x => !x.group).length : tasks.length, cost: total.cost, asof: project.asof ?? null, planned: day,
      ...(same ? {} : { modified: now() }),
    };
    let { id } = project;
    await KomodoTables.change(async c => {
      const keys = Object.keys(p);
      if (id) {
        await c.execute(`UPDATE _komodo_projects SET ${keys.map(k => `${k} = :${k}`).join(", ")} WHERE id = :id`, { ...p, id });
      } else {
        await c.execute(`INSERT INTO _komodo_projects (${keys.join(", ")}) VALUES (${keys.map(k => `:${k}`).join(", ")})`, p);
        id = (await c.execute("SELECT last_insert_rowid()"))[0].getResultByIndex(0);
      }
      await c.execute("DELETE FROM _komodo_project_tasks WHERE project = :id", { id });
      await c.execute("DELETE FROM _komodo_project_links WHERE project = :id", { id });
      const all = ["project", ...TASK, ...FOUND];
      const rows = tasks.map((t, pos) => {
        const x = r.rows?.get(t.id);
        return {
          project: id, id: t.id, pos, level: t.level, name: t.name, dur: t.dur, hold: t.from, done: t.done, who: t.who, cost: t.cost, notes: t.notes, shut: t.shut ? 1 : 0,
          base_start: t.base?.[0] ?? null, base_finish: t.base?.[1] ?? null, rule: t.rule ?? null, began: t.began ?? null, ended: t.ended ?? null, due: t.due ?? null, missed: x?.missed ?? null,
          wbs: x?.wbs ?? null, is_group: x?.group ? 1 : 0, start: x?.start ?? null, finish: x?.finish ?? null, slack: x?.slack ?? null, critical: x?.critical ? 1 : 0, ready: x?.ready ? 1 : 0,
          done_all: x ? Math.round(x.done) : t.done, cost_all: x?.cost ?? t.cost,
        };
      });
      if (rows.length) {
        await c.executeCached(`INSERT INTO _komodo_project_tasks (${all.join(", ")}) VALUES (${all.map(k => `:${k}`).join(", ")})`, rows);
      }
      const links = tasks.flatMap(t => t.after.map(a => ({ project: id, task: t.id, after: a.id, type: a.type, lag: a.lag })));
      if (links.length) {
        await c.executeCached("INSERT INTO _komodo_project_links (project, task, after, type, lag) VALUES (:project, :task, :after, :type, :lag)", links);
      }
    }, { what: "projects" });
    this.#tell({ id, source });
    return id;
  }

  #total(tasks, r) {
    let [work, did, cost] = [0, 0, 0];
    for (const t of tasks) {
      const x = r.rows.get(t.id);
      cost += t.cost;
      if (!x.group) {
        work += x.dur;
        did += (x.dur * x.done) / 100;
      }
    }
    return { done: work ? Math.round((did / work) * 100) : 0, cost };
  }

  /** Deletes a project. Returns a function that brings it back. */
  async remove(id) {
    const old = await this.load(id);
    await KomodoTables.change(async c => {
      for (const [t, col] of [["_komodo_project_links", "project"], ["_komodo_project_tasks", "project"], ["_komodo_projects", "id"]]) {
        await c.execute(`DELETE FROM ${t} WHERE ${col} = :id`, { id });
      }
    }, { what: "projects" });
    this.#tell({ id, gone: true });
    return () => this.save({ ...old.project, id: null }, old.tasks);
  }

  /** Ticks a task off from somewhere else, like a table in a note. */
  async tick(id, task, on) {
    const p = await this.load(id);
    const t = p?.tasks.find(x => x.id == task);
    if (!t) {
      return false;
    }
    const { day } = stamp();
    progress(t, plan(p.project, p.tasks, day).rows?.get(t.id), on ? 100 : 0, day);
    await this.save(p.project, p.tasks);
    return true;
  }

  /** Names of notes that projects mention: [[project id, name, note], ...] */
  async mentions() {
    const out = [];
    const rows = (await KomodoTables.exists()) ? await KomodoTables.rows(
      `SELECT p.id, p.name, coalesce(p.notes, '') || ' ' || coalesce((SELECT group_concat(t.name || ' ' || coalesce(t.notes, ''), ' ') FROM _komodo_project_tasks t WHERE t.project = p.id), '') FROM _komodo_projects p`) : [];
    for (const [id, name, text] of rows) {
      out.push([id, name, [...new Set([...text.matchAll(/\[\[([^\]|#^\n]+)[^\]\n]*\]\]/g)].map(m => m[1].trim()))]]);
    }
    return out;
  }
}

export const KomodoProjects = new Projects();
