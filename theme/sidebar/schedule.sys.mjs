/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Works out a project's dates: the critical path method, with nothing in here
 * that knows about the browser.
 *
 * project: {start: "2027-01-04", week: [0,1,1,1,1,1,0] (from Sunday), off: ["2027-01-18", "2027-12-24..2028-01-01"],
 *           asof: work that isn't done can't be planned before this date; "auto" is today, null is off}
 * tasks, in order: {id, level, name, dur (working days, 0 is a milestone),
 *                   rule: one of RULES, and from: its date or null,
 *                   began, ended: the real dates, once there are any,
 *                   due: the deadline, which moves nothing but gets noticed,
 *                   after: [{id, type: "FS" | "SS" | "FF" | "SF", lag (working days)}],
 *                   done (0..100), cost, base: [start, finish] or null}
 * A task followed by deeper ones is a group, and gets everything from them.
 */

const DAY = 86400000;
const EPS = 1e-6;
const utc = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const iso = t => new Date(t).toISOString().slice(0, 10);
export const isDate = s => /^\d{4}-\d\d-\d\d$/.test(s) && iso(utc(s)) == s;
export const addDays = (s, n) => iso(utc(s) + n * DAY);
export const daysBetween = (a, b) => Math.round((utc(b) - utc(a)) / DAY);
export const weekday = s => new Date(utc(s)).getUTCDay();
export const WEEK = [0, 1, 1, 1, 1, 1, 0];

/**
 * What a task's date means. Links always win: a rule that can't be kept because
 * of them is reported as broken instead of quietly starting something too early.
 * min: holds the start (S) or finish (F) back until the date. max: has to be no later.
 */
export const RULES = {
  snet: { min: "S", says: "Don't start before" },
  mso: { min: "S", max: "S", says: "Must start on" },
  mfo: { min: "F", max: "F", says: "Must finish on" },
  snlt: { max: "S", says: "Start no later than" },
  fnlt: { max: "F", says: "Finish no later than" },
  fnet: { min: "F", says: "Don't finish before" },
  alap: { says: "As late as possible" },
};

/** Turns "working day number n" into a date and back. Day 0 is the first working day from the start on. */
export class Calendar {
  #days = [];

  constructor({ start, week = WEEK, off = [] }) {
    this.start = start;
    this.week = week.some(Boolean) ? week : WEEK;
    this.off = off.map(o => {
      const [a, b = a] = o.split("..");
      return [a, b < a ? a : b];
    });
    this.next = start;
  }

  works(date) {
    return !!this.week[weekday(date)] && !this.off.some(([a, b]) => date >= a && date <= b);
  }

  #grow() {
    // A calendar that's all holidays still has to end somewhere.
    for (let i = 0; i < 4000; i++) {
      const d = this.next;
      this.next = addDays(d, 1);
      if (this.works(d)) {
        break;
      }
    }
    this.#days.push(addDays(this.next, -1));
  }

  date(n) {
    const i = Math.max(0, Math.floor(n + EPS));
    while (this.#days.length <= i) {
      this.#grow();
    }
    return this.#days[i];
  }

  /** The first working day on or after a date. Before the start counts as the start. */
  index(date) {
    while (!this.#days.length || this.#days.at(-1) < date) {
      this.#grow();
    }
    let [lo, hi] = [0, this.#days.length - 1];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      this.#days[mid] < date ? (lo = mid + 1) : (hi = mid);
    }
    return lo;
  }
}

/** Where each group's tasks end: for task i, the ones in it are i+1 .. ends[i]-1. */
export function groups(tasks) {
  const ends = tasks.map((_, i) => i + 1);
  const open = [];
  tasks.forEach((t, i) => {
    while (open.length && tasks[open.at(-1)].level >= t.level) {
      ends[open.pop()] = i;
    }
    open.push(i);
  });
  open.forEach(i => (ends[i] = tasks.length));
  return ends;
}

/**
 * Returns {rows: Map(id -> row), end, days, start, finish, cal, from} or {circle: [ids]}.
 * row: {group, es, ef, ls, lf, slack (below 0: too late for a deadline), critical, start, finish, dur, done, cost,
 *       late, behind (planned in the past and not done), over (days past the baseline), missed (days past the
 *       deadline), broken (a rule that can't be kept), pushed (moved by asof), left (days of work left), mile (a milestone), ready, wbs}
 */
export function plan(project, tasks, today = null) {
  // Day 0 is the project's start, or earlier if something really began before that.
  const first = [project.start, ...tasks.flatMap(t => [t.began, t.ended])].filter(Boolean).sort()[0];
  const cal = new Calendar({ ...project, start: first });
  const base = cal.index(project.start);
  const endOf = date => cal.index(addDays(date, 1)); // the moment that day is over
  const asof = project.asof == "auto" ? today : project.asof;
  const from = asof ? cal.index(asof) : 0;
  const n = tasks.length;
  const ends = groups(tasks);
  const at = new Map(tasks.map((t, i) => [t.id, i]));
  const isGroup = i => ends[i] > i + 1;
  const leaves = i => {
    const out = [];
    for (let k = i; k < ends[i]; k++) {
      isGroup(k) || out.push(k);
    }
    return out;
  };

  // Links to and from groups go to the tasks in them.
  const next = tasks.map(() => []);
  const prev = tasks.map(() => []);
  const count = new Array(n).fill(0);
  const seen = new Set();
  tasks.forEach((t, j) => {
    for (const { id, type, lag } of t.after) {
      const i = at.get(id);
      if (i === undefined || (i <= j && j < ends[i]) || (j <= i && i < ends[j])) {
        continue; // gone, or inside one another
      }
      for (const a of leaves(i)) {
        for (const b of leaves(j)) {
          const key = `${a} ${b} ${type} ${lag}`;
          if (!seen.has(key)) {
            seen.add(key);
            next[a].push({ to: b, type, lag });
            prev[b].push({ to: a, type, lag });
            count[b]++;
          }
        }
      }
    }
  });

  const order = [];
  for (let i = 0; i < n; i++) {
    count[i] || isGroup(i) || order.push(i);
  }
  for (let k = 0; k < order.length; k++) {
    for (const e of next[order[k]]) {
      --count[e.to] || order.push(e.to);
    }
  }
  const all = tasks.filter((_, i) => !isGroup(i)).length;
  if (order.length < all) {
    return { circle: circle(tasks, next, count) };
  }

  // A date on a group holds for everything in it.
  const len = i => Math.max(0, tasks[i].dur);
  const hold = new Array(n).fill(base); // no start before this
  const late = new Array(n).fill(0); // no start before this, because of a finish rule
  const cap = new Array(n).fill(Infinity); // no finish after this
  // Groups only know "not before".
  const ruleOf = i => (!tasks[i].from || (isGroup(i) && (tasks[i].rule ?? "snet") != "snet") ? {} : RULES[tasks[i].rule ?? "snet"]);
  tasks.forEach((t, i) => {
    const rule = ruleOf(i);
    for (let k = i; k < ends[i]; k++) {
      if (rule.min == "S") {
        hold[k] = Math.max(hold[k], cal.index(t.from));
      } else if (rule.min == "F") {
        late[k] = Math.max(late[k], endOf(t.from) - len(k));
      }
      if (rule.max) {
        cap[k] = Math.min(cap[k], rule.max == "S" ? cal.index(t.from) + len(k) : endOf(t.from));
      }
      if (t.due) {
        cap[k] = Math.min(cap[k], endOf(t.due));
      }
    }
  });

  const [es, ef, ls, lf] = [0, 0, 0, 0].map(() => new Array(n).fill(0));
  const pushed = new Array(n).fill(false);
  const started = i => !!tasks[i].began || tasks[i].done > 0;
  for (const i of order) {
    const t = tasks[i];
    let s = Math.max(hold[i], late[i]);
    for (const { to: p, type, lag } of prev[i]) {
      s = Math.max(s, (type[0] == "F" ? ef[p] : es[p]) + lag - (type[1] == "F" ? len(i) : 0));
    }
    // What really happened goes before what was planned.
    if (t.began) {
      s = cal.index(t.began);
    } else if (!started(i) && s < from) {
      s = from;
      pushed[i] = true;
    }
    if (t.ended) {
      ef[i] = Math.max(endOf(t.ended), 0);
      es[i] = len(i) < EPS && !t.began ? ef[i] : Math.max(0, Math.min(s, t.began ? ef[i] : ef[i] - len(i)));
      continue;
    }
    es[i] = s;
    ef[i] = s + len(i);
    // Begun but behind: the rest of the work can only be done from here on.
    const did = (len(i) * t.done) / 100;
    if (started(i) && t.done < 100 && s + did < from) {
      ef[i] = from + len(i) - did;
      pushed[i] = true;
    }
  }
  const end = Math.max(base, ...order.map(i => ef[i]));
  for (const i of order.toReversed()) {
    let f = Math.min(end, cap[i]);
    for (const { to: q, type, lag } of next[i]) {
      if (tasks[q].ended || (tasks[q].began && type[1] == "S")) {
        continue; // it didn't wait
      }
      f = Math.min(f, (type[1] == "F" ? lf[q] : ls[q]) - lag + (type[0] == "S" ? ef[i] - es[i] : 0));
    }
    lf[i] = f;
    ls[i] = f - (ef[i] - es[i]);
  }
  // As late as possible, without moving anything that comes after.
  for (const i of order.toReversed()) {
    if (tasks[i].rule == "alap" && !started(i) && !tasks[i].ended) {
      let f = Math.min(end, cap[i]);
      for (const { to: q, type, lag } of next[i]) {
        f = Math.min(f, (type[1] == "F" ? ef[q] : es[q]) - lag + (type[0] == "S" ? len(i) : 0));
      }
      if (f - len(i) > es[i]) {
        [es[i], ef[i]] = [f - len(i), f];
        pushed[i] = false; // later than that anyway
      }
    }
  }

  // Groups, from the inside out.
  const rows = new Map();
  const list = new Array(n);
  const sum = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    const t = tasks[i];
    let r;
    if (isGroup(i)) {
      const kids = [];
      for (let k = i + 1; k < ends[i]; k = ends[k]) {
        kids.push(k);
      }
      const min = key => Math.min(...kids.map(k => list[k][key]));
      const max = key => Math.max(...kids.map(k => list[k][key]));
      const work = kids.reduce((s, k) => s + sum[k][0], 0);
      const did = kids.reduce((s, k) => s + sum[k][1], 0);
      sum[i] = [work, did];
      r = { group: true, es: min("es"), ef: max("ef"), slack: min("slack"), critical: kids.some(k => list[k].critical) };
      r.dur = r.ef - r.es;
      r.done = work ? (did / work) * 100 : kids.reduce((s, k) => s + list[k].done, 0) / kids.length;
      r.cost = (t.cost || 0) + kids.reduce((s, k) => s + list[k].cost, 0);
      const firm = kids.map(k => list[k]);
      r.start = firm.reduce((a, b) => (b.start < a ? b.start : a), firm[0].start);
      r.finish = firm.reduce((a, b) => (b.finish > a ? b.finish : a), firm[0].finish);
      r.ready = false;
      r.behind = kids.some(k => list[k].behind);
      r.pushed = kids.some(k => list[k].pushed);
    } else {
      const slack = ls[i] - es[i];
      r = { group: false, es: es[i], ef: ef[i], ls: ls[i], lf: lf[i], slack: Math.abs(slack) < EPS || (slack < 0 && t.done >= 100) ? 0 : slack, mile: len(i) < EPS, dur: ef[i] - es[i], done: t.done, cost: t.cost || 0 };
      r.critical = r.slack <= 0 && t.done < 100;
      // A milestone right after something is reached the day that finishes.
      const held = Math.max(hold[i], pushed[i] ? from : 0);
      const tail = r.mile && Math.abs(r.es - Math.round(r.es)) < EPS && r.es > EPS && !t.began && (!!t.ended || r.es > held + EPS);
      r.start = t.began ?? cal.date(tail ? r.es - 1 : r.es);
      r.finish = t.ended ?? (r.mile ? r.start : cal.date(Math.max(r.es, Math.ceil(r.ef - EPS) - 1)));
      if (t.ended && r.start > r.finish) {
        r.start = r.finish;
      }
      r.edge = tail;
      r.pushed = pushed[i];
      r.left = len(i) * (1 - t.done / 100);
      const now = today && t.done < 100 ? cal.index(today) : 0;
      r.behind = started(i) ? r.es + len(i) - r.left < now - EPS && r.ef < now + r.left - EPS : r.es < now - EPS;
      r.ready = t.done < 100 && prev[i].every(({ to, type }) => type[0] == "S" || tasks[to].done >= 100);
      sum[i] = [r.dur, (r.dur * t.done) / 100];
    }
    const rule = r.done >= 100 ? {} : ruleOf(i);
    r.broken = rule.max && (rule.max == "S" ? r.start > cal.date(cal.index(t.from)) : r.finish > t.from) ? rule.says : null;
    r.missed = t.due && r.finish > t.due ? Math.max(1, cal.index(r.finish) - cal.index(t.due)) : 0;
    r.late = !!today && r.done < 100 && r.finish < today;
    r.over = t.base && r.finish > t.base[1] ? cal.index(r.finish) - cal.index(t.base[1]) : 0;
    list[i] = r;
  }
  // Numbers like 1.2.3
  const nums = [];
  tasks.forEach((t, i) => {
    nums.length = t.level + 1;
    nums[t.level] = (nums[t.level] ?? 0) + 1;
    list[i].wbs = nums.slice(0, t.level + 1).map(x => x ?? 1).join(".");
    rows.set(t.id, list[i]);
  });
  const finish = list.reduce((a, r) => (r.finish > a ? r.finish : a), cal.date(base));
  const start = list.reduce((a, r) => (r.start < a ? r.start : a), n ? list[0].start : cal.date(base));
  return { rows, end, days: n ? end - Math.min(...order.map(i => es[i])) : 0, start, finish, cal, edges: next, from };
}

/**
 * Sets how much of a task is done, and with it when it really began and ended:
 * as planned, but never in the future. row: how it's planned now.
 */
export function progress(t, row, done, today) {
  const past = d => (d && d < today ? d : today);
  t.done = done;
  if (!done) {
    t.began = t.ended = null;
    return;
  }
  t.began ??= past(row?.start);
  t.ended = done < 100 ? null : (t.ended ?? past(row?.finish));
  if (t.ended && t.began > t.ended) {
    t.began = t.ended;
  }
}

/** How long a task has to be to take `shown` days on the chart, with what's left of it moved along. Null: more than that is gone already. */
export function stretch(t, row, shown, from) {
  if (!(t.began || t.done > 0) || t.done >= 100 || row.es + (shown * t.done) / 100 >= from - EPS) {
    return shown;
  }
  const d = (row.es + shown - from) / (1 - t.done / 100);
  return d > EPS ? Math.round(d * 1e9) / 1e9 : null;
}

/** One way round, to show what's wrong. */
function circle(tasks, next, count) {
  const from = count.findIndex(c => c > 0);
  const path = [];
  const on = new Map();
  let i = from;
  // Everything still counted has something counted before it, so walk backwards.
  const back = tasks.map(() => []);
  next.forEach((list, a) => list.forEach(e => back[e.to].push(a)));
  while (!on.has(i)) {
    on.set(i, path.length);
    path.push(i);
    i = back[i].find(k => count[k] > 0);
  }
  return path.slice(on.get(i)).toReversed().map(k => tasks[k].id);
}

// ---- What people type ----

/** "3d", "2w", "4h", "1mo", "1.5" -> working days, or null. */
export function parseLength(text, perWeek = 5) {
  const m = /^\s*(\d+(?:[.,]\d+)?|[.,]\d+)\s*(h|hrs?|hours?|d|days?|w|wks?|weeks?|mo|mons?|months?)?\s*$/i.exec(text);
  if (!m) {
    return null;
  }
  const v = Number(m[1].replace(",", "."));
  const u = (m[2] ?? "d")[0].toLowerCase();
  const days = u == "h" ? v / 8 : u == "w" ? v * perWeek : u == "m" ? v * perWeek * 4 : v;
  return days > 20000 ? null : Math.round(days * 1000) / 1000;
}

export function showLength(d) {
  if (d < 1 && d > 0) {
    return `${+(d * 8).toFixed(2)}h`;
  }
  return `${+d.toFixed(2)}d`;
}

/** "3, 5SS+2d, 7FS-1d" with row numbers -> [{id, type, lag}]. Throws something a person can read. */
export function parseAfter(text, ids, perWeek = 5) {
  const out = [];
  for (const part of text.split(/[,;]+/).map(s => s.trim()).filter(Boolean)) {
    const m = /^(\d+)\s*(FS|SS|FF|SF)?\s*(?:([+-])\s*([\d.,]+\s*[a-z]*))?$/i.exec(part);
    const id = m && ids[m[1] - 1];
    if (!m) {
      throw new Error(`I can't read “${part}”. Use row numbers, like 3 or 3SS+2d.`);
    }
    if (id === undefined) {
      throw new Error(`There's no row ${m[1]}.`);
    }
    const lag = m[4] ? parseLength(m[4], perWeek) : 0;
    if (lag === null) {
      throw new Error(`I can't read “${m[4]}” in “${part}”.`);
    }
    if (!out.some(o => o.id == id)) {
      out.push({ id, type: (m[2] ?? "FS").toUpperCase(), lag: m[3] == "-" ? -lag : lag });
    }
  }
  return out;
}

export const showAfter = (after, rowOf) =>
  after.map(a => [rowOf(a.id), a]).filter(([r]) => r).sort((a, b) => a[0] - b[0]).map(([r, { type, lag }]) => `${r}${type != "FS" || lag ? type : ""}${lag ? `${lag > 0 ? "+" : "-"}${showLength(Math.abs(lag))}` : ""}`).join(", ");
