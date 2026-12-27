/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * What's in a note, as rows. The files stay the only truth: this is read from
 * them and kept in memory next to the tables, so SQL can ask about notes.
 */

import { COLORS } from "chrome://browser/content/komodo/KomodoInk.sys.mjs";
import { label } from "chrome://browser/content/komodo/KomodoSites.sys.mjs";

const FENCES = /^(```|~~~)[\s\S]*?^\1|`[^`\n]+`/gm;
const TASK = /^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.*\S)/;
const DUE = /(?:📅|⏳|\bdue:?|@)\s*(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d))?/iu;
const LIVE = /^(`{3,}|~{3,})\s*(?:sql\s+live|chart|plot)\b[^\n]*\n([\s\S]*?)^\1/gim;

/** The --- properties --- at the top, as [[key, value], ...]. */
function properties(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const out = [];
  for (const line of m ? m[1].split(/\r?\n/) : []) {
    const kv = /^([^\s:#][^:]*):\s*(.*)$/.exec(line);
    if (kv) {
      out.push([kv[1].trim(), kv[2].replace(/^\[(.*)\]$/, "$1").replace(/^(["'])(.*)\1$/, "$2").trim()]);
    } else if (/^\s*- /.test(line) && out.length) {
      const last = out.at(-1);
      last[1] += (last[1] ? ", " : "") + line.replace(/^\s*- /, "").trim();
    }
  }
  return { props: out, end: m ? m[0].length : 0 };
}

export function parseNote(text) {
  const { props, end } = properties(text);
  // Same length and lines as the note, so that places in it still fit.
  const bare = text.slice(0, end).replace(/[^\n]/g, " ") + text.slice(end).replace(FENCES, s => s.replace(/[^\n]/g, " "));
  const tags = [...bare.matchAll(/(?:^|[\s(])#([\p{L}_][\p{L}\p{N}_/-]*)/gmu)].map(m => m[1]);
  for (const [k, v] of props) {
    if (/^tags?$/i.test(k)) {
      tags.push(...v.split(/[,\s]+/).map(t => t.replace(/^["'#]+|["']+$/g, "")).filter(Boolean));
    }
  }
  const seen = new Set();
  const tasks = [];
  if (/\[[ xX]\]/.test(bare)) {
    for (const [line, s] of bare.split("\n").entries()) {
      const m = TASK.exec(s);
      if (m) {
        const due = DUE.exec(m[2]);
        tasks.push({ line, done: m[1] != " ", text: m[2], due: due ? due[1] + (due[2] ? ` ${due[2]}` : "") : null });
      }
    }
  }
  return {
    links: [...bare.matchAll(/\[\[([^\]\n]+)\]\]/g)].map(m => m[1]),
    tags: tags.filter(t => !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase())),
    tasks,
    props,
    urls: [...bare.matchAll(/\b(?:https?|file):\/\/[^\s<>"')\]]+/g)].map(m => m[0]),
    words: (bare.match(/[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*/gu) ?? []).length,
    live: [...text.matchAll(LIVE)].map(m => m[2]),
  };
}

/** Task text without its Markdown, for showing in a table. */
export const plainTask = s =>
  s.replace(DUE, "").replace(/!?\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/(\*\*|__|~~|==|`)(.+?)\1/g, "$2").replace(/\s+/g, " ").trim();

// Real tables in the connection's private, in-memory corner. The views on top
// have the friendly names, and being views they can't be written to by mistake.
const STORE = {
  _komodo_notes: "path, note, folder, words, tags, tasks, open_tasks, modified",
  _komodo_tags: "path, note, tag",
  _komodo_links: "path, note, target, target_path",
  _komodo_tasks: "path, note, line, task, done, due",
  _komodo_props: "path, note, name, value",
  _komodo_pages: "path, page, site, tags, marks, marked, typed, url, modified",
  _komodo_marks: "path, page, site, number, words, kind, color, url",
};
const TICK = "'t:' || done || ':' || line || ':' || path";
export const VIEWS = {
  notes: `SELECT note, folder, tags, words, tasks, open_tasks,
      (SELECT count(DISTINCT path) FROM temp._komodo_links l WHERE l.target_path = n.path AND l.path <> n.path) AS backlinks, modified, path
    FROM temp._komodo_notes n`,
  note_tags: "SELECT tag, note, path FROM temp._komodo_tags",
  note_links: "SELECT note, target, target_path IS NOT NULL AS found, path, target_path FROM temp._komodo_links",
  note_tasks: `SELECT ${TICK} AS tick, task, due, note, done, path, line FROM temp._komodo_tasks`,
  note_props: "SELECT note, name, value, path FROM temp._komodo_props",
  pages: "SELECT page, site, tags, marks, marked, typed, url, modified FROM temp._komodo_pages",
  page_marks: "SELECT page, number AS pdf_page, words, kind, color, site, url FROM temp._komodo_marks",
  projects: "SELECT name AS project, start, finish, done, tasks, cost, modified FROM main._komodo_projects",
  project_tasks: `SELECT 'p:' || (t.done >= 100) || ':' || t.id || ':' || t.project AS tick, p.name AS project, t.wbs, t.name AS task, t.start, t.finish, t.dur AS days, t.done_all AS done,
      t.who, t.cost_all AS cost, t.slack, t.critical, t.ready, t.is_group, t.began, t.ended, t.due AS deadline, t.missed
    FROM main._komodo_project_tasks t JOIN main._komodo_projects p ON p.id = t.project ORDER BY p.id, t.pos`,
  todo: `SELECT ${TICK} AS tick, task AS what, due, note, 'task' AS kind FROM temp._komodo_tasks WHERE NOT done
    UNION ALL SELECT 'r:0:' || id, title, due, CASE WHEN link GLOB '[[][[]*]]' THEN substr(link, 3, length(link) - 4) END, 'reminder'
    FROM main.reminders WHERE done_at IS NULL
    UNION ALL SELECT 'p:0:' || t.id || ':' || t.project, t.name || ' (' || p.name || ')', t.finish, NULL, 'project'
    FROM main._komodo_project_tasks t JOIN main._komodo_projects p ON p.id = t.project WHERE t.ready`,
};
export const OURS = Object.keys(VIEWS);
export const MENTIONS = new RegExp(`\\b(${OURS.join("|")})\\b`, "i");

const DEFERRED = "DEFERRED";

export class NoteIndex {
  #conn = null;
  #have = new Map(); // path -> what we stored for it, as text
  #shown = new Set();
  #busy = Promise.resolve();

  /** Brings the connection up to date with the notes. Only touches what changed. */
  update(conn, vault, sites) {
    return (this.#busy = this.#busy.catch(() => {}).then(() => this.#update(conn, vault, sites)));
  }

  async #update(conn, vault, sites) {
    if (conn != this.#conn) {
      this.#have.clear();
      this.#shown.clear();
      for (const [name, cols] of Object.entries(STORE)) {
        await conn.execute(`CREATE TEMP TABLE IF NOT EXISTS ${name} (${cols})`);
        await conn.execute(`CREATE INDEX IF NOT EXISTS temp.${name}_path ON ${name} (path)`);
      }
      await conn.execute("CREATE INDEX IF NOT EXISTS temp._komodo_links_target ON _komodo_links (target_path)");
      this.#conn = conn;
    }
    await this.free(conn);
    const all = new Map();
    for (const [path, n] of await vault.parsed()) {
      all.set(path, this.#rows(path, n, vault));
    }
    for (const p of await sites.parsed()) {
      all.set(`site:${p.page.key}`, this.#site(p, vault));
    }
    const gone = [...this.#have.keys()].filter(p => !all.has(p));
    const fresh = [];
    for (const [path, rows] of all) {
      const sig = JSON.stringify(rows);
      if (this.#have.get(path) != sig) {
        fresh.push([path, rows, sig]);
      }
    }
    if (!gone.length && !fresh.length) {
      return;
    }
    await conn.executeTransaction(async () => {
      const old = [...gone, ...fresh.filter(f => this.#have.has(f[0])).map(f => f[0])].map(path => ({ path }));
      for (const [name, cols] of Object.entries(STORE)) {
        if (old.length) {
          await conn.executeCached(`DELETE FROM temp.${name} WHERE path = :path`, old);
        }
        const keys = cols.split(", ");
        const add = fresh.flatMap(f => f[1][name] ?? []).map(r => Object.fromEntries(keys.map((k, i) => [k, r[i]])));
        for (let i = 0; i < add.length; i += 2000) {
          await conn.executeCached(`INSERT INTO temp.${name} VALUES (${keys.map(k => `:${k}`).join(", ")})`, add.slice(i, i + 2000));
        }
      }
    }, DEFERRED);
    gone.forEach(p => this.#have.delete(p));
    fresh.forEach(([p, , sig]) => this.#have.set(p, sig));
  }

  /** A web page's typed note. Its tags and tasks count, with the address as the note. */
  #site({ page, tags, tasks, when, words }) {
    const [path, url] = [`site:${page.key}`, page.key];
    return {
      _komodo_pages: [[path, page.title, page.site, tags.join(", "), page.marks.length, words.join("; "), page.note.trim(), url, when]],
      _komodo_marks: page.marks.map(m => [path, page.title, page.site, m.page ?? null, label(m), m.strokes[0].t == "hi" ? "highlight" : m.mode == "pin" || m.mode == "side" ? "writing" : m.mode == "page" ? "drawing" : "pen", COLORS[m.strokes[0].c].name.toLowerCase(), url]),
      _komodo_tags: tags.map(t => [path, url, t]),
      _komodo_tasks: tasks.map(t => [path, url, t.line, plainTask(t.text), t.done ? 1 : 0, t.due]),
    };
  }

  #rows(path, n, vault) {
    const { dir } = n;
    const title = vault.nameFor(path); // with its folder if another has the same name
    const targets = new Map();
    for (const l of n.links) {
      const name = l.split(/[|#^]/)[0].trim();
      if (name && !targets.has(name)) {
        targets.set(name, vault.resolve(name, path));
      }
    }
    return {
      _komodo_notes: [[path, title, dir, n.words, n.tags.join(", "), n.tasks.length, n.tasks.filter(t => !t.done).length, n.modified]],
      _komodo_tags: n.tags.map(t => [path, title, t]),
      _komodo_links: [...targets].map(([name, to]) => [path, title, to ? vault.nameFor(to) : name, to]),
      _komodo_tasks: n.tasks.map(t => [path, title, t.line, plainTask(t.text), t.done ? 1 : 0, t.due]),
      _komodo_props: n.props.map(([k, v]) => [path, title, k, v]),
    };
  }

  /**
   * Somebody's own table called "notes" always comes first: ours would hide it,
   * so ours goes away for as long as theirs is there.
   */
  async free(conn, taking = []) {
    if (conn != this.#conn) {
      return;
    }
    const theirs = new Set([...taking, ...(await conn.execute("SELECT lower(name) FROM main.sqlite_master WHERE type IN ('table', 'view')")).map(r => r.getResultByIndex(0))]);
    for (const [name, sql] of Object.entries(VIEWS)) {
      if (theirs.has(name) && this.#shown.has(name)) {
        await conn.execute(`DROP VIEW IF EXISTS temp.${name}`);
        this.#shown.delete(name);
      } else if (!theirs.has(name) && !this.#shown.has(name)) {
        await conn.execute(`CREATE TEMP VIEW IF NOT EXISTS ${name} AS ${sql}`);
        this.#shown.add(name);
      }
    }
  }

  get names() {
    return OURS.filter(n => this.#shown.has(n));
  }
}
