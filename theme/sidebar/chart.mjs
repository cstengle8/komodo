/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Charts of tables and queries. A chart is a few lines of text, so it can live
 * in a note, and it's drawn again from the data every time:
 *
 *   type: scatter
 *   from: Cell data
 *   x: Time
 *   y: Current
 *   fit: decay
 */

const { KomodoTables: DB, quote } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
import * as F from "./fits.mjs";
import { h } from "./ui.mjs";

const NS = "http://www.w3.org/2000/svg";
const MOST = 20000; // rows
const DAY = 864e5;
export const dark = matchMedia("(prefers-color-scheme: dark)");

export const TYPES = { scatter: "Scatter", line: "Line", bar: "Bars", histogram: "Histogram", box: "Box plot", control: "Control chart" };
const KEYS = ["type", "title", "from", "where", "x", "y", "color", "fit", "start", "band", "error", "bars", "bins", "group", "limits", "target", "log", "x label", "y label", "x range", "y range", "height", "without", "sql"];
const LISTS = new Set(["y", "log", "without"]);

// Checked for color blindness against both backgrounds. Always given out in this order.
const HUES = {
  light: ["#00b894", "#f47230", "#257de0", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"],
  dark: ["#00a888", "#e76624", "#338ced", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"],
};
export const look = d => ({
  sheet: d ? "#0f1e21" : "#f5fafa", text: d ? "#dcebea" : "#1c2e33", soft: d ? "#8aa5a8" : "#5d757b",
  grid: d ? "#1d2f33" : "#e0eaea", axis: d ? "#38504f" : "#b9caca", other: d ? "#6f8587" : "#93a6a8", bad: d ? "#f0676b" : "#cf2f38",
  hues: HUES[d ? "dark" : "light"],
});

// ---- Text and back ----

export const named = s => (/[",\n]|^\s|\s$/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);

/** Names with commas in between. One with a comma of its own is in quotes. */
export const names = s => [...s.matchAll(/\s*(?:"((?:[^"]|"")*)"|([^,]+))\s*(?:,|$)/g)].map(m => (m[1] !== undefined ? m[1].replaceAll('""', '"') : m[2].trim())).filter(Boolean);

export function read(text) {
  const spec = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim() || /^\s*#/.test(lines[i])) {
      continue;
    }
    const m = /^\s*([a-z ]+?)\s*:\s*(.*)$/i.exec(lines[i]);
    const key = m?.[1].toLowerCase();
    if (!m || !KEYS.includes(key)) {
      throw new Error(`I don't know what “${lines[i].trim().slice(0, 40)}” means in a chart.`);
    }
    if (key == "sql") {
      spec.sql = [m[2], ...lines.slice(i + 1)].join("\n").trim();
      break;
    }
    if (m[2].trim()) {
      spec[key] = LISTS.has(key) ? names(m[2]) : m[2].trim();
    }
  }
  spec.type ??= "scatter";
  if (!TYPES[spec.type]) {
    throw new Error(`There's no “${spec.type}” chart. Pick one of: ${Object.keys(TYPES).join(", ")}.`);
  }
  return spec;
}

export const text = spec => KEYS.filter(k => (LISTS.has(k) ? spec[k]?.length : spec[k]))
  .map(k => `${k}: ${LISTS.has(k) ? spec[k].map(named).join(", ") : k == "sql" ? spec[k] : String(spec[k]).replace(/\s*\n\s*/g, " ")}`).join("\n");

const numberIn = s => {
  const v = Number(String(s ?? "").trim());
  return String(s ?? "").trim() && Number.isFinite(v) ? v : null;
};
/** "2..8", "..8" or "2.." */
const range = s => {
  const m = /^\s*(.*?)\s*\.\.\s*(.*?)\s*$/.exec(s ?? "");
  return m ? [m[1], m[2]].map(v => (DATE.test(v) ? Date.parse(iso(v)) : numberIn(v))) : [null, null];
};

// ---- Getting the data ----

const DATE = /^\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d(?::\d\d(?:\.\d+)?)?)?$/;
const iso = s => `${s.length > 10 ? s.replace(" ", "T") : `${s}T00:00`}${s.length > 10 && s.length < 19 ? ":00" : ""}Z`;

/** A column as numbers if it can be: {kind: "number" | "time" | "text", v: [...]}. */
function column(values) {
  const some = values.filter(v => v !== null && v !== "");
  if (some.length && some.every(v => typeof v == "number" || numberIn(v) !== null)) {
    return { kind: "number", v: values.map(v => (v === null || v === "" ? NaN : Number(v))) };
  }
  if (some.length && some.every(v => typeof v == "string" && DATE.test(v.trim()))) {
    return { kind: "time", v: values.map(v => (v === null || v === "" ? NaN : Date.parse(iso(v.trim())))) };
  }
  return { kind: "text", v: values.map(v => (v === null || v === "" ? null : String(v))) };
}

export const kindOf = values => column(values).kind;

const find = (names, name) => {
  const i = names.indexOf(name);
  return i >= 0 ? i : names.findIndex(n => n.toLowerCase() == name.toLowerCase());
};

/** Reads what a chart needs: {cols: Map(name -> column), ids, more, order: colors in a fixed order}. */
export async function load(spec) {
  const names = [...new Set([spec.x, ...(spec.y ?? []), spec.color, spec.group, /^(sd|se|ci)$/i.test(spec.error ?? "") ? null : spec.error].filter(Boolean))];
  if (!spec.sql && !spec.from) {
    throw new Error("The chart needs to know where its numbers are: a line like “from: My table”.");
  }
  if (!names.length) {
    throw new Error("Pick a column to show.");
  }
  let r;
  let ids = null;
  let order = null;
  if (spec.sql) {
    r = await DB.peek(spec.sql, MOST);
  } else {
    const what = names.map(quote).join(", ");
    const where = spec.where ? ` WHERE (${spec.where}\n)` : "";
    const ask = first => DB.peek(`SELECT ${first}${what} FROM ${quote(spec.from)}${where}`, MOST);
    try {
      r = await ask("_rowid_, ");
      ids = r.rows.map(row => row.shift());
      r.columns = r.columns.slice(1);
      ids[0] === null && (ids = null); // a view has no rows of its own
    } catch (e) {
      if (!/no such column: _rowid_/i.test(String(e?.errors?.[0]?.message ?? e))) {
        const m = String(e?.errors?.[0]?.message ?? e);
        throw /no such table/i.test(m) ? new Error(`There's no table called “${spec.from}”.`) : /no such column/i.test(m) ? new Error(`${m.replace(/^.*no such column:\s*/i, "“").trim()}” isn't a column in “${spec.from}”.`) : e;
      }
      r = await ask("");
    }
    // A name nobody has comes back as itself, in quotes, from every row.
    const real = new Set((await DB.peek(`SELECT * FROM ${quote(spec.from)}`, 1)).columns.map(c => c.toLowerCase()));
    const odd = names.find(n => !real.has(n.toLowerCase()));
    if (odd) {
      throw new Error(`“${odd}” isn't a column in “${spec.from}”.`);
    }
    if (spec.color && where) {
      // Showing fewer rows doesn't hand anybody a new color.
      order = (await DB.peek(`SELECT ${quote(spec.color)} FROM ${quote(spec.from)} GROUP BY 1 ORDER BY min(rowid)`, 500).catch(() => ({ rows: [] }))).rows.map(q => (q[0] === null ? "(empty)" : String(q[0])));
    }
  }
  if (!r.rows.length) {
    throw new Error(spec.where ? "No rows fit that condition." : spec.sql ? "The query finds nothing." : `“${spec.from}” has no rows yet.`);
  }
  const cols = new Map();
  for (const n of names) {
    const i = find(r.columns, n);
    if (i < 0) {
      throw new Error(`“${n}” isn't one of the columns: ${r.columns.join(", ")}.`);
    }
    cols.set(n, column(r.rows.map(row => row[i])));
  }
  return { cols, ids, more: r.more, order, n: r.rows.length };
}

// ---- Scales ----

const pen = new OffscreenCanvas(1, 1).getContext("2d");
let font = null;
export const wide = (s, size = 11.5, weight = 400) => {
  font ??= getComputedStyle(document.body).fontFamily;
  pen.font = `${weight} ${size}px ${font}`;
  return pen.measureText(s).width;
};
const cut = (s, most, size) => {
  if (wide(s, size) <= most) {
    return s;
  }
  while (s.length > 1 && wide(`${s}…`, size) > most) {
    s = s.slice(0, -1);
  }
  return `${s.trimEnd()}…`;
};

export const plainNumber = (v, step) => {
  const e = Math.floor(Math.log10(Math.abs(step || v) || 1) + 1e-9);
  if (v && (Math.abs(v) >= 1e6 || Math.abs(v) < 1e-3)) {
    const top = Math.floor(Math.log10(Math.abs(v)) + 1e-9);
    return F.number(v, Math.max(1, Math.min(8, top - e + 1)));
  }
  return v.toLocaleString(undefined, { maximumFractionDigits: Math.max(0, Math.min(8, -e + (Math.abs((step / 10 ** e) % 1) > 1e-6 ? 1 : 0))) }).replace("-", "−");
};

const TIMES = [[1e3, "s"], [5e3, "s"], [15e3, "s"], [6e4, "m"], [3e5, "m"], [9e5, "m"], [18e5, "m"], [36e5, "m"], [108e5, "m"], [216e5, "m"], [432e5, "m"], [DAY, "d"], [2 * DAY, "d"], [7 * DAY, "d"], [14 * DAY, "d"], [30.4 * DAY, "M", 1], [91.3 * DAY, "M", 3], [182.6 * DAY, "M", 6], [365.25 * DAY, "Y", 1], [730.5 * DAY, "Y", 2], [1826 * DAY, "Y", 5], [3652 * DAY, "Y", 10], [18262 * DAY, "Y", 50]];
const when = (v, opts) => new Intl.DateTimeFormat(undefined, { ...opts, timeZone: "UTC" }).format(v);
const moment = v => when(v, v % DAY ? { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", year: "numeric" });

/** kind: number, time, log. Returns {at(v) -> 0..1, ticks: [[v, label]], lo, hi}. */
function scale(kind, lo, hi, room, fixed = [null, null], zero = false, tight = false) {
  if (kind == "log") {
    [lo, hi] = [fixed[0] > 0 ? fixed[0] : lo, fixed[1] > 0 ? fixed[1] : hi];
    let [a, b] = [Math.log10(lo), Math.log10(hi)];
    if (b - a < 1e-9) {
      [a, b] = [a - 0.5, b + 0.5];
    }
    const pad = (b - a) * 0.04;
    a -= fixed[0] > 0 ? 0 : pad;
    b += fixed[1] > 0 ? 0 : pad;
    const ticks = [];
    const minor = [];
    const every = Math.max(1, Math.ceil((b - a) / Math.max(2, room / 46)));
    for (let e = Math.floor(a); e <= Math.ceil(b); e++) {
      for (let k = 1; k < 10; k++) {
        const v = e + Math.log10(k);
        if (v < a - 1e-9 || v > b + 1e-9) {
          continue;
        }
        const main = k == 1 ? e % every == 0 : b - a < 1.2 ? k < 6 || k == 7 : b - a < 2.6 && (k == 2 || k == 5);
        main ? ticks.push([k * 10 ** e, plainNumber(Number(`${k}e${e}`), 10 ** e)]) : minor.push(k * 10 ** e);
      }
    }
    return { kind, lo: 10 ** a, hi: 10 ** b, at: v => (Math.log10(v) - a) / (b - a), back: u => 10 ** (a + u * (b - a)), ticks, minor };
  }
  if (lo > hi) {
    [lo, hi] = [0, 1];
  }
  if (zero) {
    [lo, hi] = [Math.min(0, lo), Math.max(0, hi)];
  }
  if (hi - lo < 1e-12 * Math.max(1e-300, Math.abs(hi))) {
    const d = kind == "time" ? DAY / 2 : Math.abs(hi) * 0.1 || 1;
    [lo, hi] = [lo - d, hi + d];
  }
  const pad = tight ? 0 : (hi - lo) * 0.045;
  let [a, b] = [fixed[0] ?? (zero && lo == 0 ? 0 : lo - pad), fixed[1] ?? (zero && hi == 0 ? 0 : hi + pad)];
  if (a >= b) {
    [a, b] = [lo - pad, hi + pad];
  }
  const ticks = [];
  if (kind == "time") {
    const most = Math.max(2, room / 86);
    const [step, unit, k] = TIMES.find(([s]) => (b - a) / s <= most) ?? TIMES.at(-1);
    if (unit == "M" || unit == "Y") {
      const d = new Date(a);
      let [y, m] = [d.getUTCFullYear(), unit == "M" ? Math.floor(d.getUTCMonth() / k) * k : 0];
      y = unit == "Y" ? Math.floor(y / k) * k : y;
      for (let t; (t = Date.UTC(y, m, 1)) <= b;) {
        t >= a && ticks.push([t, unit == "Y" ? String(y) : when(t, { month: "short", ...(m == 0 || !ticks.length ? { year: "numeric" } : {}) })]);
        unit == "Y" ? (y += k) : (m += k);
        m > 11 && ([y, m] = [y + 1, m - 12]);
      }
    } else {
      let day = null;
      const from = unit == "d" && step >= 7 * DAY ? 4 * DAY : 0; // weeks start on Mondays
      for (let t = Math.ceil((a - from) / step) * step + from; t <= b; t += step) {
        const d = Math.floor(t / DAY);
        const date = when(t, { month: "short", day: "numeric" });
        ticks.push([t, unit == "d" ? date : d != day ? date + (t % DAY ? `, ${when(t, { hour: "numeric", minute: "2-digit" })}` : "") : when(t, { hour: "numeric", minute: "2-digit", ...(unit == "s" ? { second: "2-digit" } : {}) })]);
        day = d;
      }
    }
  } else {
    const step = F.round((b - a) / Math.max(2, room / 52));
    for (let i = Math.ceil(a / step - 1e-9); i * step <= b + step * 1e-9; i++) {
      const v = Number((i * step).toPrecision(12));
      ticks.push([v, plainNumber(v, step)]);
    }
  }
  return { kind, lo: a, hi: b, at: v => (v - a) / (b - a), back: u => a + u * (b - a), ticks };
}

/** Places next to each other for names. */
const bands = names => ({ kind: "text", names, at: i => (i + 0.5) / names.length, step: 1 / names.length });

// ---- Drawing ----

const svg = (tag, attrs = {}, ...kids) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    v == null || e.setAttribute(k, v);
  }
  e.append(...kids.flat(3).filter(k => k != null && k !== false));
  return e;
};
const f1 = n => Math.round(n * 10) / 10;

// A shape for each color, so they can be told apart without it.
const SHAPES = [
  (x, y, r) => `M${f1(x - r)} ${f1(y)}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`,
  (x, y, r) => `M${f1(x - r * 0.88)} ${f1(y - r * 0.88)}h${f1(r * 1.76)}v${f1(r * 1.76)}h${f1(-r * 1.76)}z`,
  (x, y, r) => `M${f1(x)} ${f1(y - r * 1.2)}l${f1(r * 1.12)} ${f1(r * 1.95)}h${f1(-r * 2.24)}z`,
  (x, y, r) => `M${f1(x)} ${f1(y - r * 1.3)}l${f1(r * 1.15)} ${f1(r * 1.3)}l${f1(-r * 1.15)} ${f1(r * 1.3)}l${f1(-r * 1.15)} ${f1(-r * 1.3)}z`,
  (x, y, r) => `M${f1(x)} ${f1(y + r * 1.2)}l${f1(r * 1.12)} ${f1(-r * 1.95)}h${f1(-r * 2.24)}z`,
  (x, y, r) => `M${f1(x - r * 0.45)} ${f1(y - r * 1.15)}h${f1(r * 0.9)}v${f1(r * 0.7)}h${f1(r * 0.7)}v${f1(r * 0.9)}h${f1(-r * 0.7)}v${f1(r * 0.7)}h${f1(-r * 0.9)}v${f1(-r * 0.7)}h${f1(-r * 0.7)}v${f1(-r * 0.9)}h${f1(r * 0.7)}z`,
  (x, y, r) => `M${f1(x - r * 1.2)} ${f1(y)}l${f1(r * 1.95)} ${f1(-r * 1.12)}v${f1(r * 2.24)}z`,
  (x, y, r) => `M${f1(x + r * 1.2)} ${f1(y)}l${f1(-r * 1.95)} ${f1(-r * 1.12)}v${f1(r * 2.24)}z`,
];

const fits = new Map(); // so that moving the mouse or changing a title doesn't work it all out again
function fitted(what, X, Y, sd, start) {
  const key = JSON.stringify([what, X, Y, sd, start]);
  if (!fits.has(key)) {
    let r;
    try {
      r = F.fit(what, X, Y, { sd, start });
    } catch (e) {
      r = { error: e.message };
    }
    fits.size > 60 && fits.delete(fits.keys().next().value);
    fits.set(key, r);
  }
  return fits.get(key);
}

/** The data as series: [{name, i (its color), x, y, sd, rows}]. */
function series(spec, data) {
  const { cols, order } = data;
  const ys = spec.y ?? [];
  const X = spec.x ? cols.get(spec.x) : null;
  const sdCol = spec.error && !/^(sd|se|ci)$/i.test(spec.error) ? cols.get(spec.error) : null;
  const out = [];
  if (spec.color) {
    const C = cols.get(spec.color).v.map((v, i) => (v === null || Number.isNaN(v) ? "(empty)" : cols.get(spec.color).kind == "time" ? moment(v) : String(v)));
    const names = [...new Set([...(order ?? []), ...C])];
    const here = new Set(C);
    // More than eight can't be told apart. The biggest seven keep a color.
    const count = new Map();
    C.forEach(c => count.set(c, (count.get(c) ?? 0) + 1));
    const big = names.length <= 8 ? names : names.filter(n => new Set([...count].sort((a, b) => b[1] - a[1]).slice(0, 7).map(q => q[0])).has(n));
    for (const [i, n] of big.entries()) {
      here.has(n) && out.push({ name: n, i, rows: C.flatMap((c, r) => (c == n ? [r] : [])) });
    }
    const rest = names.length - big.length;
    rest > 0 && out.push({ name: `${rest} others`, i: -1, rows: C.flatMap((c, r) => (big.includes(c) ? [] : [r])) });
    return { list: out.map(s => ({ ...s, x: X && s.rows.map(r => X.v[r]), y: ys[0] && s.rows.map(r => cols.get(ys[0]).v[r]), sd: sdCol && s.rows.map(r => sdCol.v[r]) })), X, sdCol };
  }
  const all = Array.from({ length: data.n }, (_, i) => i);
  return { list: (ys.length ? ys : [null]).map((n, i) => ({ name: n ?? "", i: i < 8 ? i : -1, rows: all, x: X?.v, y: n && cols.get(n).v, sd: i ? null : sdCol?.v })), X, sdCol };
}

/**
 * Draws a chart. Returns {svg, results: [{name, fit | error}], notes, near(x, y) -> {x, y, title, lines, row}, stops}
 * stops: the same places in order, for the keyboard.
 */
export function draw(spec, data, { width, d = dark.matches, height = null, still = false } = {}) {
  const c = look(d);
  const H = height ?? (Math.max(160, Math.min(1200, numberIn(spec.height) ?? 0)) || 340);
  const H0 = numberIn(spec.height) || height ? H : Math.max(260, Math.min(380, width * 0.62));
  const W = Math.max(220, width);
  const S = series(spec, data);
  const need = (what, why) => {
    if (!what) {
      throw new Error(why);
    }
  };
  const yOf = n => {
    const q = data.cols.get(n);
    if (q.kind != "number") {
      throw new Error(`“${n}” isn't a column of numbers.`);
    }
  };
  const out = { results: [], notes: [], spots: [], limits: [], still };
  const logs = new Set((spec.log ?? []).map(s => s.toLowerCase()));
  const hue = i => (i < 0 ? c.other : c.hues[i]);
  const ctx = { spec, data, S, c, W, H: H0, out, logs, hue, need, yOf };
  const body = { scatter: points, line: points, bar: columns, histogram, box, control }[spec.type](ctx);
  return finish(ctx, body);
}

/** The frame around it all: title, legend, axes, and the equations underneath. */
function finish({ spec, c, W, H, out, hue }, b) {
  const P = [];
  let top = 10;
  if (spec.title) {
    P.push(svg("text", { x: 12, y: 24, "font-size": 14, "font-weight": 600, fill: c.text }, cut(spec.title, W - 24, 14)));
    top = 36;
  }
  // Who's who, when there's more than one.
  if (b.legend?.length > 1) {
    let [x, y] = [12, top + 11];
    for (const s of b.legend) {
      const name = cut(s.name, W - 50, 11.5);
      const w = 18 + wide(name) + 16;
      if (x > 12 && x + w > W - 6) {
        [x, y] = [12, y + 18];
      }
      P.push(s.mark == "line" ? svg("path", { d: `M${x} ${y - 4}h14`, stroke: hue(s.i), "stroke-width": 2, "stroke-linecap": "round" }) : s.mark == "bar" ? svg("rect", { x: x + 1, y: y - 9, width: 10, height: 10, rx: 2, fill: hue(s.i) }) : svg("path", { d: SHAPES[Math.max(0, s.i) % 8](x + 6, y - 4, 4.2), fill: hue(s.i) }),
        svg("text", { x: x + 18, y, "font-size": 11.5, fill: c.text }, name));
      x += w;
    }
    top = y + 12;
  }
  // What was found goes under the chart, so it's there in a picture too.
  const foot = [];
  for (const r of out.results) {
    const many = out.results.length > 1;
    if (r.error) {
      foot.push([r.i, `${many ? `${r.name}: ` : ""}${r.error}`]);
    } else if (r.fit) {
      foot.push([r.i, `y = ${F.write(r.fit.tree, { p: r.fit.p, tex: false, n: r.fit.show })}`, ...(Number.isFinite(r.fit.r2) ? [`R² ${r.fit.r2.toLocaleString(undefined, { maximumFractionDigits: 4, minimumFractionDigits: 3 })}`] : [])]);
    }
  }
  out.notes.forEach(n => foot.push([null, n]));
  const lines = foot.flatMap(([i, ...parts]) => {
    // What doesn't fit on one line goes on in the next.
    const rows = [];
    for (const p of parts.flatMap(q => q.split("  ·  "))) {
      const longer = rows.length ? `${rows.at(-1)}  ·  ${p}` : p;
      rows.length && wide(longer) <= W - 44 ? (rows[rows.length - 1] = longer) : rows.push(p);
    }
    return rows.map((s, k) => (k ? [null, s, i != null] : [i, s]));
  });
  const under = lines.length ? lines.length * 17 + 6 : 0;
  H += Math.max(0, under - 57) + Math.max(0, top - 60); // many curves make it taller, not flatter
  const yName = spec["y label"] || b.yName;
  const xName = spec["x label"] || b.xName;
  // The room that the numbers on the left take depends on how many fit, so twice.
  let left = 50;
  let plot;
  let Y;
  let X;
  let tilt = false;
  let xRoom = 20;
  for (let k = 0; k < 2; k++) {
    const h = H - top - 4 - under - xRoom - (xName ? 20 : 6);
    plot = { x: left, y: top + 4, w: W - left - (b.right ?? 14), h: Math.max(60, h) };
    plot.h1 = b.second ? Math.round(plot.h * 0.68) - 10 : plot.h;
    Y = b.y(plot.h1);
    X = b.x(plot.w);
    left = Math.ceil(Math.max(...Y.ticks.map(t => wide(t[1])), ...(b.second ? b.second.y(plot.h * 0.32).ticks.map(t => wide(t[1])) : [0]), 12)) + (yName ? 32 : 16);
    if (X.kind == "text") {
      const most = Math.max(...X.names.map(n => wide(n)));
      tilt = most > plot.w * X.step - 8;
      xRoom = tilt ? Math.min(74, most * 0.62 + 16) : 20;
    }
  }
  const px = v => plot.x + X.at(v) * plot.w;
  const py = v => plot.y + plot.h1 - Y.at(v) * plot.h1;
  const axes = [];
  const sideways = (Y1, y0, h) => {
    for (const [v, label] of Y1.ticks) {
      const y = Math.round(y0 + h - Y1.at(v) * h) + 0.5;
      axes.push(svg("line", { x1: plot.x, x2: plot.x + plot.w, y1: y, y2: y, stroke: c.grid }), svg("text", { x: plot.x - 7, y: y + 4, "text-anchor": "end", fill: c.soft }, label));
    }
  };
  sideways(Y, plot.y, plot.h1);
  const floor = plot.y + plot.h;
  if (X.kind == "text") {
    const every = tilt ? Math.max(1, Math.ceil(15 / (plot.w * X.step))) : 1;
    X.names.forEach((n, i) => {
      if (i % every) {
        return;
      }
      const x = plot.x + X.at(i) * plot.w;
      axes.push(tilt ? svg("text", { x: x + 4, y: floor + 13, "text-anchor": "end", transform: `rotate(-38 ${f1(x + 4)} ${floor + 13})`, fill: c.soft }, cut(n, 104)) : svg("text", { x, y: floor + 15, "text-anchor": "middle", fill: c.soft }, n));
    });
  } else {
    let end = -Infinity;
    for (const [v, label] of X.ticks) {
      const x = Math.round(px(v)) + 0.5;
      b.plainX || axes.push(svg("line", { x1: x, x2: x, y1: plot.y, y2: floor, stroke: c.grid }));
      const w = wide(label) / 2;
      if (x - w > end + 6 && x + w < W - 1) {
        axes.push(svg("text", { x, y: floor + 15, "text-anchor": "middle", fill: c.soft }, label));
        end = x + w;
      }
    }
  }
  axes.push(svg("line", { x1: plot.x, x2: plot.x + plot.w, y1: floor + 0.5, y2: floor + 0.5, stroke: c.axis }));
  xName && axes.push(svg("text", { x: plot.x + plot.w / 2, y: floor + xRoom + 14, "text-anchor": "middle", fill: c.soft }, cut(xName, plot.w)));
  yName && axes.push(svg("text", { x: 15, y: plot.y + plot.h1 / 2, "text-anchor": "middle", transform: `rotate(-90 15 ${f1(plot.y + plot.h1 / 2)})`, fill: c.soft }, cut(yName, plot.h1 + 20)));
  const id = `kc${Math.random().toString(36).slice(2, 9)}`;
  const inside = svg("g", { "clip-path": `url(#${id})` });
  const free = svg("g"); // labels that may stick out
  b.paint({ px, py, X, Y, plot, g: inside, free });
  if (b.second) {
    const y0 = plot.y + plot.h1 + 24;
    const h2 = plot.h - plot.h1 - 24;
    const Y2 = b.second.y(h2);
    sideways(Y2, y0, h2);
    axes.push(svg("text", { x: plot.x, y: y0 - 7, fill: c.soft }, b.second.name));
    b.second.paint({ px, py: v => y0 + h2 - Y2.at(v) * h2, Y: Y2, plot: { ...plot, y: y0, h: h2 }, g: inside, free });
  }
  lines.forEach(([i, s, indent], k) => {
    const y = H - under + 12 + k * 17;
    i != null && P.push(svg("path", { d: `M12 ${y - 4}h14`, stroke: hue(i), "stroke-width": 2, "stroke-linecap": "round" }));
    P.push(svg("text", { x: i != null || indent ? 33 : 12, y, "font-size": 11.5, fill: i != null ? c.text : c.soft }, cut(s, W - 44)));
  });
  font ??= getComputedStyle(document.body).fontFamily;
  out.svg = svg("svg", { xmlns: NS, width: W, height: H, viewBox: `0 0 ${W} ${H}`, "font-family": font, "font-size": 11.5, role: "img", "aria-label": spec.title || `${TYPES[spec.type]} of ${yName || xName}` },
    svg("defs", {}, svg("clipPath", { id }, svg("rect", { x: plot.x - 5, y: plot.y - 5, width: plot.w + 10, height: plot.h + 10 }))),
    svg("g", {}, axes), inside, free, svg("g", {}, P));
  out.plot = plot;
  // Closest to the pointer: by both ways for dots, only sideways for everything in a row.
  out.stops = out.spots.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  out.near = (x, y) => {
    let best = null;
    let far = b.across ? Infinity : 28;
    for (const s of out.spots) {
      const q = b.across ? Math.abs(s.x - x) + Math.abs(s.y - y) * 0.001 : Math.hypot(s.x - x, s.y - y);
      if (q < far) {
        [best, far] = [s, q];
      }
    }
    return x < plot.x - 12 || x > plot.x + plot.w + 12 || y < plot.y - 12 || y > plot.y + plot.h + 12 ? null : best;
  };
  return out;
}

/** Dashed lines for limits, each with its name and number. at: [[value, name, color]] */
function reference({ c }, { py, plot, free, g }, at, side = "right") {
  const used = [];
  for (const [v, name, color = c.soft, solid = false] of at.filter(q => q[0] != null).sort((a, b) => b[0] - a[0])) {
    const y = py(v);
    if (y < plot.y - 1 || y > plot.y + plot.h + 1) {
      continue;
    }
    g.append(svg("line", { x1: plot.x, x2: plot.x + plot.w, y1: f1(y), y2: f1(y), stroke: color, "stroke-width": 1.5, "stroke-dasharray": solid ? null : "6 4" }));
    if (side == "out") {
      const at = Math.max(y + 4, (used.at(-1) ?? -Infinity) + 12);
      used.push(at);
      free.append(svg("text", { x: plot.x + plot.w + 6, y: f1(at), "font-size": 11, fill: c.text }, `${name} ${F.number(v)}`));
    } else if (used.every(u => Math.abs(u - y) > 12)) {
      used.push(y);
      const label = `${name} ${F.number(v)}`;
      const x = side == "right" ? plot.x + plot.w - 3 : plot.x + 3;
      free.append(svg("text", { x, y: f1(y - 4), "text-anchor": side == "right" ? "end" : "start", "font-size": 10.5, fill: c.text, stroke: c.sheet, "stroke-width": 3, "stroke-linejoin": "round", "paint-order": "stroke" }, label));
    }
  }
}

const tip = (v, kind) => (kind == "time" ? moment(v) : typeof v == "number" ? F.number(v, 6) : String(v));

// ---- Scatter and lines ----

function points({ spec, data, S, c, W, out, logs, hue, need, yOf }) {
  need(spec.x || spec.type == "line", "Pick a column for the bottom axis.");
  need(spec.y?.length, "Pick a column of numbers to show.");
  spec.y.forEach(yOf);
  const isLine = spec.type == "line";
  const names = S.X?.kind == "text" ? [...new Set(S.X.v.map(v => v ?? "(empty)"))] : null;
  const index = names && new Map(names.map((n, i) => [n, i]));
  const gone = new Set((spec.without ?? []).map(Number));
  const list = S.list.map(s => {
    const P = s.rows.map((r, k) => ({ r, x: names ? index.get(s.x[k] ?? "(empty)") : s.x ? s.x[k] : k + 1, y: s.y[k], sd: s.sd?.[k], out: !!data.ids && gone.has(data.ids[r]) }))
      .filter(p => Number.isFinite(p.x) && Number.isFinite(p.y) && !(logs.has("x") && p.x <= 0) && !(logs.has("y") && p.y <= 0));
    isLine && !names && P.sort((a, b) => a.x - b.x);
    return { ...s, P };
  });
  const lost = S.list.reduce((n, s) => n + s.rows.length, 0) - list.reduce((n, s) => n + s.P.length, 0);
  const total = list.reduce((n, s) => n + s.P.length, 0);
  need(total, "There are no numbers to show yet.");
  if (logs.size && lost) {
    out.notes.push(`${lost} ${lost == 1 ? "point" : "points"} left out: a log scale can't show zero or less`);
  }
  data.more && out.notes.push(`Only the first ${MOST.toLocaleString()} rows`);
  // Curves
  const what = spec.fit?.trim();
  if (what && !names) {
    const start = Object.fromEntries((spec.start ?? "").split(/[,;]/).map(s => s.split("=").map(q => q.trim())).filter(q => q.length == 2 && q[1] && Number.isFinite(Number(q[1]))).map(([n, v]) => [n, Number(v)]));
    const time = S.X?.kind == "time";
    const t0 = time ? list.flatMap(s => s.P).reduce((m, p) => Math.min(m, p.x), Infinity) : 0;
    const T0 = Math.floor(t0 / DAY) * DAY;
    for (const s of list) {
      const P = s.P.filter(p => !p.out);
      const X = P.map(p => (time ? (p.x - T0) / DAY : p.x));
      const r = s.i < 0 ? null : fitted(what, X, P.map(p => p.y), s.sd ? P.map(p => p.sd) : null, start);
      if (r) {
        const [lo, hi] = [X.reduce((m, v) => Math.min(m, v), Infinity), X.reduce((m, v) => Math.max(m, v), -Infinity)];
        s.fit = r.error ? null : { ...r, lo, hi, on: v => (time ? (v - T0) / DAY : v), off: v => (time ? v * DAY + T0 : v) };
        out.results.push({ name: s.name, i: s.i, ...(r.error ? { error: r.error } : { fit: r }) });
      }
    }
    time && out.results.some(r => r.fit) && out.notes.push(`x is in days since ${moment(T0)}`);
    const n = list.reduce((k, s) => k + s.P.filter(p => p.out).length, 0);
    n && out.notes.push(`${n} ${n == 1 ? "point" : "points"} left out of the fit`);
  } else if (what) {
    out.notes.push("A curve needs numbers or dates along the bottom.");
  }
  const every = f => list.flatMap(s => s.P.map(f));
  const least = a => a.reduce((m, v) => (v < m ? v : m), Infinity);
  const most = a => a.reduce((m, v) => (v > m ? v : m), -Infinity);
  const xs = every(p => p.x);
  const reach = p => (Number.isFinite(p.sd) ? p.sd : 0);
  const [lower, upper] = range(spec.limits);
  const ys = [...every(p => p.y - reach(p)), ...every(p => p.y + reach(p)), ...[lower, upper, numberIn(spec.target)].filter(v => v != null)].filter(v => !logs.has("y") || v > 0);
  const kindX = names ? "text" : logs.has("x") && S.X?.kind != "time" ? "log" : S.X?.kind ?? "number";
  return {
    legend: list.map(s => ({ name: s.name, i: s.i, mark: isLine ? "line" : "dot" })),
    xName: spec.x ?? "Row", yName: spec.y.length == 1 ? spec.y[0] : "",
    across: isLine,
    x: room => (names ? bands(names) : scale(kindX, least(xs), most(xs), room, range(spec["x range"]), false, isLine)),
    y: room => scale(logs.has("y") ? "log" : "number", least(ys), most(ys), room, range(spec["y range"])),
    paint(at) {
      const { px, py, X, Y, plot, g } = at;
      const few = total <= 1500;
      const r = total > 6000 ? 1.8 : total > 1500 ? 2.6 : total > 400 ? 3.4 : 4.2;
      const jit = p => (names && list.length == 1 && !isLine ? (((p.r * 0.618034) % 1) - 0.5) * plot.w * X.step * 0.42 : 0);
      const curves = svg("g");
      for (const s of list) {
        const color = hue(s.i);
        const at = s.P.map(p => [px(p.x) + jit(p), py(p.y), p]);
        if (isLine && at.length) {
          g.append(svg("path", { d: at.map(([x, y], k) => `${k ? "L" : "M"}${f1(x)} ${f1(y)}`).join(""), fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
        }
        const bars = at.filter(q => reach(q[2]) > 0);
        bars.length && g.append(svg("path", { d: bars.map(([x, , p]) => {
          const [a, b] = [py(p.y + p.sd), logs.has("y") && p.y - p.sd <= 0 ? plot.y + plot.h1 : py(p.y - p.sd)];
          return `M${f1(x)} ${f1(a)}V${f1(b)}M${f1(x - 3)} ${f1(a)}h6M${f1(x - 3)} ${f1(b)}h6`;
        }).join(""), fill: "none", stroke: color, "stroke-width": 1.2, opacity: 0.75 }));
        const shape = SHAPES[isLine ? 0 : Math.max(0, s.i) % 8];
        if (!isLine || at.length <= 40) {
          const inn = at.filter(q => !q[2].out);
          const outs = at.filter(q => q[2].out);
          if (few) {
            for (const [x, y] of inn) {
              g.append(svg("path", { d: shape(x, y, r), fill: color, stroke: c.sheet, "stroke-width": 1.6, "paint-order": "stroke" }));
            }
          } else {
            g.append(svg("path", { d: inn.map(([x, y]) => `M${f1(x)} ${f1(y)}h0`).join(""), stroke: color, "stroke-width": r * 2, "stroke-linecap": "round", opacity: total > 6000 ? 0.45 : 0.7 }));
          }
          outs.length && g.append(svg("path", { d: outs.map(([x, y]) => shape(x, y, r)).join(""), fill: c.sheet, stroke: c.other, "stroke-width": 1.4 }));
        }
        if (s.fit) {
          const f = s.fit;
          const a = X.at(f.off(f.lo));
          const b = X.at(f.off(f.hi));
          const path = [];
          const up = [];
          const down = [];
          for (let k = 0; k <= 160; k++) {
            const u = a + ((b - a) * k) / 160;
            const x = f.on(X.back(u));
            const y = f.at(x);
            if (!Number.isFinite(y) || (logs.has("y") && y <= 0)) {
              continue;
            }
            const sx = f1(plot.x + u * plot.w);
            path.push(`${path.length ? "L" : "M"}${sx} ${f1(py(y))}`);
            if (/^(y|on|1|true)/i.test(spec.band ?? "")) {
              const w = f.band(x);
              if (Number.isFinite(w)) {
                up.push(`${sx} ${f1(py(y + w))}`);
                down.unshift(`${sx} ${f1(py(logs.has("y") && y - w <= 0 ? Y.lo : y - w))}`);
              }
            }
          }
          up.length && g.prepend(svg("path", { d: `M${up.join("L")}L${down.join("L")}Z`, fill: color, opacity: 0.16 }));
          // On top of its own dots, so it needs an edge to stand out.
          curves.append(svg("path", { d: path.join(""), fill: "none", stroke: c.sheet, "stroke-width": isLine ? 0 : 4.5, "stroke-linecap": "round", opacity: 0.8 }), svg("path", { d: path.join(""), fill: "none", stroke: isLine ? c.text : color, "stroke-width": 2, "stroke-linecap": "round", "stroke-dasharray": isLine ? "1 5" : null }));
        }
        for (const [x, y, p] of at) {
          out.spots.push({ x, y, p, s, row: data.ids?.[p.r] ?? null, i: s.i });
        }
      }
      g.append(curves);
      reference({ c }, { ...at, plot: { ...plot, h: plot.h1 } }, [[upper, "Upper limit", c.bad], [lower, "Lower limit", c.bad], [numberIn(spec.target), "Target"]]);
      // On a line everything at that place is said at once.
      const by = new Map();
      if (isLine) {
        out.spots.forEach(q => by.set(q.p.x, [...(by.get(q.p.x) ?? []), q]));
      }
      const xs = q => (names ? names[q.p.x] : tip(q.p.x, S.X?.kind));
      for (const q of out.spots) {
        q.tell = () => ({
          title: xs(q),
          lines: (isLine ? by.get(q.p.x) : [q]).slice(0, 9).map(o => ({ i: o.i, value: `${tip(o.p.y)}${reach(o.p) ? ` ± ${F.number(o.p.sd, 3)}` : ""}`, name: list.length > 1 ? o.s.name : spec.y[0] })),
          extra: [q.s.fit && !q.p.out ? `${F.number(q.p.y - q.s.fit.at(q.s.fit.on(q.p.x)), 3)} from the curve` : null, q.p.out ? "Left out of the fit" : null].filter(Boolean),
        });
      }
    },
  };
}

// ---- Bars ----

const SUMS = { mean: "Mean of", sum: "Total", median: "Median of", min: "Lowest", max: "Highest", count: "Count" };

function columns({ spec, data, S, c, out, hue, need, yOf }) {
  need(spec.x, "Pick a column for the names under the bars.");
  const how = spec.bars && SUMS[spec.bars] ? spec.bars : spec.y?.length ? "mean" : "count";
  need(spec.y?.length || how == "count", "Pick a column of numbers to show.");
  how == "count" || spec.y.forEach(yOf);
  const text = v => (v === null || Number.isNaN(v) ? "(empty)" : S.X.kind == "time" ? moment(v) : typeof v == "number" ? F.number(v, 6) : v);
  const names = S.X.kind == "text" ? [...new Set(S.X.v.map(text))] : [...new Set(S.X.v)].sort((a, b) => a - b).map(text);
  need(names.length, "There's nothing to show yet.");
  if (names.length > 80) {
    throw new Error(`That would be ${names.length} bars. Pick a column with fewer different names, or a histogram for numbers.`);
  }
  const index = new Map(names.map((n, i) => [n, i]));
  const err = /^(sd|se|ci)$/i.test(spec.error ?? "") ? spec.error.toLowerCase() : null;
  let single = true;
  const list = S.list.map(s => {
    const got = names.map(() => []);
    s.rows.forEach((r, k) => {
      const v = how == "count" ? 1 : s.y[k];
      Number.isFinite(v) && got[index.get(text(s.x[k]))].push([v, r]);
    });
    return { ...s, name: how == "count" && !spec.color ? "Count" : s.name, B: got.map(g => {
      if (!g.length) {
        return null;
      }
      single &&= g.length == 1;
      const q = F.describe(g.map(a => a[0]));
      const v = how == "count" ? q.n : q[how];
      const e = !err || how != "mean" || q.n < 2 ? null : err == "sd" ? q.sd : err == "se" ? q.se : q.se * F.tFor(0.95, q.n - 1);
      return { v, e, n: q.n, row: g.length == 1 ? g[0][1] : null };
    }) };
  });
  const all = list.flatMap(s => s.B.filter(Boolean));
  need(all.length, "There are no numbers to show yet.");
  data.more && out.notes.push(`Only the first ${MOST.toLocaleString()} rows`);
  err && how == "mean" && !single && out.notes.push(`Whiskers: ${{ sd: "one standard deviation", se: "one standard error", ci: "95% confidence" }[err]} up and down`);
  const ends = all.flatMap(b => [b.v + (b.e ?? 0), b.v - (b.e ?? 0)]);
  const [lower, upper] = range(spec.limits);
  ends.push(...[lower, upper, numberIn(spec.target)].filter(v => v != null));
  const word = how == "count" ? "Count" : single && how != "sum" ? spec.y[0] : `${SUMS[how]} ${spec.y.length == 1 ? spec.y[0] : ""}`.trim();
  return {
    legend: list.map(s => ({ name: s.name, i: s.i, mark: "bar" })), xName: spec.x, yName: spec.y?.length > 1 && single ? "" : word,
    x: () => bands(names),
    y: room => scale("number", ends.reduce((m, v) => Math.min(m, v), Infinity), ends.reduce((m, v) => Math.max(m, v), -Infinity), room, range(spec["y range"]), true),
    paint(at) {
      const { py, X, plot, g, free, Y } = at;
      const slot = plot.w * X.step;
      const w = Math.max(2, Math.min(24, (slot * 0.78) / list.length - 2));
      const base = py(Math.max(Y.lo, Math.min(Y.hi, 0)));
      const label = names.length * list.length <= 14 && !all.some(b => b.e);
      list.forEach((s, k) => s.B.forEach((b, i) => {
        if (!b) {
          return;
        }
        const x = plot.x + X.at(i) * plot.w + (k - (list.length - 1) / 2) * (w + 2) - w / 2;
        const y = py(b.v);
        const [tall, r] = [Math.abs(base - y), Math.min(4, w / 2, Math.abs(base - y))];
        const down = b.v < 0 ? -1 : 1;
        g.append(svg("path", { d: `M${f1(x)} ${f1(base)}v${f1(-down * (tall - r))}q0 ${f1(-down * r)} ${f1(r)} ${f1(-down * r)}h${f1(w - 2 * r)}q${f1(r)} 0 ${f1(r)} ${f1(down * r)}v${f1(down * (tall - r))}z`, fill: hue(s.i) }));
        b.e && g.append(svg("path", { d: `M${f1(x + w / 2)} ${f1(py(b.v + b.e))}V${f1(py(b.v - b.e))}m-4 0h8M${f1(x + w / 2 - 4)} ${f1(py(b.v + b.e))}h8`, stroke: c.text, "stroke-width": 1.4, fill: "none" }));
        const said = F.number(b.v, 3);
        label && wide(said, 10.5) < slot / list.length + 6 && free.append(svg("text", { x: f1(x + w / 2), y: f1(y - down * 5 + (down < 0 ? 8 : 0)), "text-anchor": "middle", "font-size": 10.5, fill: c.text }, said));
        out.spots.push({ x: x + w / 2, y: Math.min(y, base) + tall / 2, i: s.i, row: b.row === null ? null : data.ids?.[b.row] ?? null, tell: () => ({ title: names[i], lines: [{ i: s.i, value: `${tip(b.v)}${b.e ? ` ± ${F.number(b.e, 3)}` : ""}`, name: list.length > 1 ? s.name : word }], extra: b.n > 1 && how != "count" ? [`from ${b.n} rows`] : [] }) });
      }));
      g.append(svg("line", { x1: plot.x, x2: plot.x + plot.w, y1: f1(base), y2: f1(base), stroke: c.axis }));
      reference({ c }, at, [[upper, "Upper limit", c.bad], [lower, "Lower limit", c.bad], [numberIn(spec.target), "Target"]]);
    },
    across: true,
  };
}

// ---- Histogram ----

function histogram({ spec, data, S, c, out, hue, need, yOf }) {
  const col = spec.x ?? spec.y?.[0];
  need(col, "Pick a column of numbers to show.");
  yOf(col);
  const V = data.cols.get(col).v;
  const list = S.list.slice(0, spec.color ? undefined : 1).map(s => ({ ...s, name: spec.color ? s.name : col, v: s.rows.map(r => V[r]).filter(Number.isFinite) })).filter(s => s.v.length);
  need(list.length, "There are no numbers to show yet.");
  const all = list.flatMap(s => s.v);
  const B = F.bins(list.map(s => s.v), Math.min(200, Math.max(0, Math.round(numberIn(spec.bins) ?? 0))));
  const n = B.counts[0].length;
  const [lower, upper] = range(spec.limits);
  const target = numberIn(spec.target);
  const curve = /normal|gauss|bell/i.test(spec.fit ?? "");
  const D = list.map(s => F.describe(s.v));
  D.forEach((q, k) => list.length < 4 && out.notes.push(`${list.length > 1 ? `${list[k].name}: ` : ""}n ${q.n.toLocaleString()}  ·  mean ${F.number(q.mean)}  ·  standard deviation ${Number.isFinite(q.sd) ? F.number(q.sd, 3) : "none"}`));
  if ((lower != null || upper != null) && list.length == 1 && all.length > 2) {
    const within = F.individuals(all).sigma;
    const q = F.capability(all, lower, upper, within);
    const say = (a, v) => (v == null || !Number.isFinite(v) ? null : `${a} ${v.toFixed(2)}`);
    out.notes.push([say("Cp", q.cp), say("Cpk", q.cpk), say("Pp", q.pp), say("Ppk", q.ppk), `${q.out} outside (${((100 * q.out) / all.length).toFixed(all.length > 999 ? 2 : 1)}%)`].filter(Boolean).join("  ·  "));
    out.capability = q;
  }
  const most = Math.max(...B.counts.flat(), ...(curve ? D.map(q => (q.n * B.step) / (q.sd * Math.sqrt(2 * Math.PI)) || 0) : []));
  const ends = [B.from, B.from + n * B.step, lower, upper, target].filter(v => v != null);
  return {
    legend: list.map(s => ({ name: s.name, i: s.i, mark: "bar" })), xName: col, yName: "Count", across: true, plainX: true,
    x: room => scale("number", Math.min(...ends), Math.max(...ends), room, range(spec["x range"]), false, true),
    y: room => scale("number", 0, most, room, range(spec["y range"]), true),
    paint(at) {
      const { px, py, plot, g, free } = at;
      const base = py(0);
      list.forEach((s, k) => {
        B.counts[k].forEach((v, i) => {
          const [x0, x1] = [px(B.from + i * B.step) + 1, px(B.from + (i + 1) * B.step) - 1];
          if (v && list.length == 1) {
            const r = Math.min(4, Math.max(0, x1 - x0) / 2, base - py(v));
            g.append(svg("path", { d: `M${f1(x0)} ${f1(base)}V${f1(py(v) + r)}q0 ${f1(-r)} ${f1(r)} ${f1(-r)}H${f1(x1 - r)}q${f1(r)} 0 ${f1(r)} ${f1(r)}V${f1(base)}z`, fill: hue(s.i) }));
          }
          out.spots.push({ x: (x0 + x1) / 2, y: (py(v) + base) / 2, i: s.i, row: null, bin: i, tell: () => ({ title: `${F.number(B.from + i * B.step, 5)} to ${F.number(B.from + (i + 1) * B.step, 5)}`, lines: list.map((o, j) => ({ i: o.i, value: B.counts[j][i].toLocaleString(), name: list.length > 1 ? o.name : `${((100 * v) / s.v.length).toFixed(1)}% of all` })), extra: [] }) });
        });
        if (list.length > 1) {
          // Several on top of each other: outlines with a wash of color.
          const d = B.counts[k].map((v, i) => `${i ? "L" : "M"}${f1(px(B.from + i * B.step))} ${f1(py(i ? v : 0))}${i ? "" : `V${f1(py(v))}`}H${f1(px(B.from + (i + 1) * B.step))}`).join("").replace(/L([\d.-]+) ([\d.-]+)/g, "V$2");
          g.append(svg("path", { d: `${d}V${f1(base)}z`, fill: hue(s.i), "fill-opacity": 0.13, stroke: hue(s.i), "stroke-width": 2, "stroke-linejoin": "round" }));
        }
        if (curve && D[k].sd > 0) {
          const q = D[k];
          const p = [];
          for (let i = 0; i <= 160; i++) {
            const x = plot.x + (plot.w * i) / 160;
            const v = at.X.back(i / 160);
            p.push(`${i ? "L" : "M"}${f1(x)} ${f1(py(((q.n * B.step) / (q.sd * Math.sqrt(2 * Math.PI))) * Math.exp(-((v - q.mean) ** 2) / (2 * q.sd ** 2))))}`);
          }
          g.append(svg("path", { d: p.join(""), fill: "none", stroke: list.length > 1 ? hue(s.i) : c.text, "stroke-width": 2, "stroke-dasharray": list.length > 1 ? "2 5" : null, "stroke-linecap": "round" }));
        }
      });
      const edges = [[lower, "Lower limit", c.bad], [target, "Target", c.soft], [upper, "Upper limit", c.bad]].filter(q => q[0] != null);
      edges.forEach(([v, name, color], k) => {
        const x = f1(px(v));
        const right = px(v) > plot.x + plot.w / 2;
        g.append(svg("line", { x1: x, x2: x, y1: plot.y, y2: base, stroke: color, "stroke-width": 1.5, "stroke-dasharray": "6 4" }));
        free.append(svg("text", { x: x + (right ? -4 : 4), y: plot.y + 10 + (k % 2) * 13, "text-anchor": right ? "end" : "start", "font-size": 10.5, fill: c.text, stroke: c.sheet, "stroke-width": 3, "stroke-linejoin": "round", "paint-order": "stroke" }, `${name} ${F.number(v)}`));
      });
    },
  };
}

// ---- Box plot ----

function box({ spec, data, S, c, out, hue, need, yOf }) {
  need(spec.y?.length, "Pick a column of numbers to show.");
  spec.y.forEach(yOf);
  const text = v => (v === null || Number.isNaN(v) ? "(empty)" : S.X.kind == "time" ? moment(v) : typeof v == "number" ? F.number(v, 6) : v);
  // One box per name along the bottom, or per column when there's nothing there.
  const names = !spec.x ? spec.y : S.X.kind == "text" ? [...new Set(S.X.v.map(text))] : [...new Set(S.X.v)].sort((a, b) => a - b).map(text);
  if (names.length > 60) {
    throw new Error(`That would be ${names.length} boxes. Pick a column with fewer different names.`);
  }
  const V = data.cols.get(spec.y[0]).v;
  const groups = !spec.x ? spec.y.map(n => data.cols.get(n).v.map((v, r) => [v, r])) : names.map(n => S.X.v.flatMap((x, r) => (text(x) == n ? [[V[r], r]] : [])));
  const list = groups.map((g, i) => ({ name: names[i], P: g.filter(p => Number.isFinite(p[0])) }));
  const all = list.flatMap(g => g.P.map(p => p[0]));
  need(all.length, "There are no numbers to show yet.");
  list.forEach(g => (g.d = g.P.length ? F.describe(g.P.map(p => p[0])) : null));
  data.more && out.notes.push(`Only the first ${MOST.toLocaleString()} rows`);
  const [lower, upper] = range(spec.limits);
  const ends = [...all, lower, upper, numberIn(spec.target)].filter(v => v != null);
  const logs = (spec.log ?? []).includes("y") && ends.every(v => v > 0);
  return {
    xName: spec.x ?? "", yName: spec.x || spec.y.length == 1 ? spec.y[0] : "", across: true,
    x: () => bands(names),
    y: room => scale(logs ? "log" : "number", ends.reduce((m, v) => Math.min(m, v), Infinity), ends.reduce((m, v) => Math.max(m, v), -Infinity), room, range(spec["y range"])),
    paint(at) {
      const { py, X, plot, g } = at;
      const w = Math.max(8, Math.min(44, plot.w * X.step * 0.5));
      const color = hue(0);
      list.forEach((b, i) => {
        if (!b.d) {
          return;
        }
        const x = plot.x + X.at(i) * plot.w;
        const q = b.d;
        if (all.length <= 600) {
          g.append(svg("path", { d: b.P.filter(([v]) => v >= q.low && v <= q.high).map(([v, r]) => `M${f1(x + (((r * 0.618034) % 1) - 0.5) * w * 0.7)} ${f1(py(v))}h0`).join(""), stroke: color, "stroke-width": 4, "stroke-linecap": "round", opacity: 0.45 }));
        }
        g.append(
          svg("path", { d: `M${f1(x)} ${f1(py(q.high))}V${f1(py(q.q3))}M${f1(x)} ${f1(py(q.q1))}V${f1(py(q.low))}M${f1(x - w / 5)} ${f1(py(q.high))}h${f1(w / 2.5)}M${f1(x - w / 5)} ${f1(py(q.low))}h${f1(w / 2.5)}`, stroke: color, "stroke-width": 1.6, fill: "none" }),
          svg("rect", { x: f1(x - w / 2), y: f1(py(q.q3)), width: f1(w), height: f1(Math.max(1, py(q.q1) - py(q.q3))), rx: 4, fill: color, "fill-opacity": 0.22, stroke: color, "stroke-width": 1.6 }),
          svg("path", { d: `M${f1(x - w / 2)} ${f1(py(q.median))}h${f1(w)}`, stroke: c.text, "stroke-width": 2 }));
        const odd = b.P.filter(([v]) => v < q.low || v > q.high);
        odd.length && g.append(svg("path", { d: odd.map(([v]) => SHAPES[0](x, py(v), 3.6)).join(""), fill: c.sheet, stroke: color, "stroke-width": 1.6 }));
        out.spots.push({ x, y: py(q.median), i: 0, row: null, tell: () => ({ title: b.name, lines: [["Median", q.median], ["Upper quarter from", q.q3], ["Lower quarter to", q.q1], ["Mean", q.mean], ["Highest", q.max], ["Lowest", q.min]].map(([name, v]) => ({ value: F.number(v, 5), name })), extra: [`${q.n} values${odd.length ? `, ${odd.length} far out` : ""}`] }) });
      });
      reference({ c }, at, [[upper, "Upper limit", c.bad], [lower, "Lower limit", c.bad], [numberIn(spec.target), "Target"]]);
    },
  };
}

// ---- Control chart ----

function control({ spec, data, S, c, out, hue, need, yOf }) {
  const col = spec.y?.[0];
  need(col, "Pick a column of numbers to show.");
  yOf(col);
  const V = data.cols.get(col).v;
  const X = spec.x ? data.cols.get(spec.x) : null;
  const label = v => (v === null || Number.isNaN(v) ? "(empty)" : X.kind == "time" ? moment(v) : typeof v == "number" ? F.number(v, 6) : v);
  let rows = V.map((v, r) => ({ v, r, x: X ? X.v[r] : r + 1 })).filter(p => Number.isFinite(p.v));
  X && X.kind != "text" && rows.sort((a, b) => a.x - b.x);
  let R;
  let names;
  if (spec.group) {
    const G = data.cols.get(spec.group).v;
    const by = new Map();
    rows.forEach(p => by.set(G[p.r], [...(by.get(G[p.r]) ?? []), p]));
    R = F.averages([...by.values()].map(g => g.map(p => p.v)));
    names = [...by.keys()].map(k => (data.cols.get(spec.group).kind == "time" ? moment(k) : String(k)));
    rows = [...by.values()].map(g => ({ r: g.length == 1 ? g[0].r : null, n: g.length }));
  } else {
    need(rows.length, "There are no numbers to show yet.");
    R = F.individuals(rows.map(p => p.v));
    names = rows.map((p, i) => (X ? label(p.x) : String(i + 1)));
  }
  data.more && out.notes.push(`Only the first ${MOST.toLocaleString()} rows`);
  const [lower, upper] = range(spec.limits);
  const bad = R.points.filter(p => p.why);
  const second = R.second.points.filter(p => p?.why).length;
  out.notes.push(bad.length || second ? `${bad.length + second} ${bad.length + second == 1 ? "point" : "points"} to look at, in red${out.still ? "" : "  ·  hover for why"}` : "In control: nothing here that chance doesn't explain");
  if (lower != null || upper != null) {
    const q = F.capability(V.filter(Number.isFinite), lower, upper, R.sigma);
    const say = (a, v) => (v == null || !Number.isFinite(v) ? null : `${a} ${v.toFixed(2)}`);
    out.notes.push([say("Cp", q.cp), say("Cpk", q.cpk), say("Pp", q.pp), say("Ppk", q.ppk), `${q.out} outside the limits you gave`].filter(Boolean).join("  ·  "));
    out.capability = q;
  }
  out.control = R;
  const N = names.length;
  const pos = { kind: "count", at: i => (i + 0.5) / N, back: u => u * N - 0.5, step: 1 / N };
  const level = new Set(R.points.map(p => p.hi.toPrecision(9))).size == 1;
  const steps = (P, key, { py, plot }) => P.map((p, i) => (p ? `M${f1(plot.x + (i / N) * plot.w)} ${f1(py(p[key]))}h${f1(plot.w / N)}` : "")).join("");
  const panel = (P, at, center, first) => {
    const { py, plot, g } = at;
    const color = hue(0);
    const place = { ...at, plot: { ...plot, h: first ? plot.h1 : plot.h } };
    if (level || !spec.group) {
      const q = P.find(Boolean);
      reference({ c }, place, [[q.hi, "UCL", c.soft], [center, "Mean", c.soft, true], ...(first || q.lo > 0 ? [[q.lo, "LCL", c.soft]] : [])], "out");
    } else {
      g.append(svg("path", { d: steps(P, "hi", at) + steps(P, "lo", at), stroke: c.soft, "stroke-width": 1.5, fill: "none" }));
      reference({ c }, place, [[center, "Mean", c.soft, true]], "out");
    }
    first && reference({ c }, place, [[upper, "Upper limit", c.bad], [lower, "Lower limit", c.bad], [numberIn(spec.target), "Target"]], "left");
    const xy = P.map((p, i) => (p ? [plot.x + pos.at(i) * plot.w, py(p.v), p, i] : null));
    let d = "";
    xy.forEach((q, i) => (d += q ? `${xy[i - 1] ? "L" : "M"}${f1(q[0])} ${f1(q[1])}` : ""));
    g.append(svg("path", { d, fill: "none", stroke: color, "stroke-width": N > 300 ? 1.2 : 2, "stroke-linejoin": "round" }));
    const r = Math.min(4, Math.max(1.5, (plot.w / N) * 0.42));
    const dots = xy.filter(Boolean);
    N <= 1500 && g.append(svg("path", { d: dots.filter(q => !q[2].why).map(q => SHAPES[0](q[0], q[1], r)).join(""), fill: color, stroke: c.sheet, "stroke-width": r < 3.5 ? 0 : 1.6, "paint-order": "stroke" }));
    const odd = dots.filter(q => q[2].why);
    odd.length && g.append(svg("path", { d: odd.map(q => SHAPES[3](q[0], q[1], Math.max(3.4, r + 1.4))).join(""), fill: c.bad, stroke: c.sheet, "stroke-width": 1.6, "paint-order": "stroke" }));
    for (const [x, y, p, i] of dots) {
      out.spots.push({ x, y, i: 0, row: data.ids?.[rows[i].r] ?? null, tell: () => ({ title: names[i], lines: [{ i: 0, value: F.number(p.v, 6), name: first ? (spec.group ? `Mean of ${p.n}` : col) : R.second.name }], extra: [p.why ? `⚠ ${p.why}` : null, `Limits ${F.number(p.lo, 5)} to ${F.number(p.hi, 5)}`].filter(Boolean) }) });
    }
  };
  const reach = (P, more, zero) => {
    const a = [...P.filter(Boolean).flatMap(p => [p.v, p.lo, p.hi]), ...more].filter(v => v != null);
    return room => scale("number", a.reduce((m, v) => Math.min(m, v), Infinity), a.reduce((m, v) => Math.max(m, v), -Infinity), room, zero ? [null, null] : range(spec["y range"]), zero);
  };
  return {
    // The lines are named beside the chart, where no point can be under the words.
    right: 12 + Math.max(...[R.points, R.second.points].flatMap((P, i) => {
      const q = P.find(Boolean);
      return [`Mean ${F.number(i ? R.second.center : R.center)}`, ...(q && (level || !spec.group) ? [`UCL ${F.number(q.hi)}`, `LCL ${F.number(q.lo)}`] : [])];
    }).map(s => wide(s, 11))),
    xName: spec.group ?? spec.x ?? "Row", yName: spec.group ? `Mean of ${col}` : col, plainX: true,
    x: room => {
      const every = Math.max(1, Math.ceil((Math.max(...names.slice(0, 400).map(n => wide(cut(n, 110)))) + 14) / (room / N)));
      return { ...pos, ticks: names.flatMap((n, i) => (i % every ? [] : [[i, cut(n, 110)]])) };
    },
    y: reach(R.points, [lower, upper, numberIn(spec.target)], false),
    second: { name: R.second.name, y: reach(R.second.points, [], true), paint: at => panel(R.second.points, at, R.second.center, false) },
    paint: at => panel(R.points, at, R.center, true),
  };
}

// ---- Putting it on a page ----

/** Shows a chart in an element, with what's under the pointer. pick(spot, event): a click on something. */
export function put(el, out, { pick = null } = {}) {
  const c = look(dark.matches);
  const tipBox = h("div", { class: "kd-tip", hidden: true });
  const { svg: pic } = out;
  pic.setAttribute("tabindex", "0");
  const mark = svg("g", { "pointer-events": "none" });
  pic.append(mark);
  let now = null;
  const show = s => {
    if (s == now) {
      return;
    }
    now = s;
    tipBox.hidden = !s;
    mark.replaceChildren();
    if (!s) {
      return;
    }
    const t = s.tell();
    mark.append(svg("line", { x1: f1(s.x), x2: f1(s.x), y1: out.plot.y, y2: out.plot.y + out.plot.h, stroke: c.axis }), svg("circle", { cx: f1(s.x), cy: f1(s.y), r: 7, fill: "none", stroke: c.text, "stroke-width": 1.6 }));
    tipBox.replaceChildren(h("div", { class: "t" }, t.title), ...t.lines.map(l => {
      const key = h("i");
      key.style.background = l.i == null ? "transparent" : l.i < 0 ? c.other : c.hues[l.i];
      return h("div", { class: "l" }, key, h("b", {}, l.value), h("span", {}, l.name));
    }), ...t.extra.map(x => h("div", { class: "x" }, x)));
    const w = tipBox.offsetWidth;
    const right = s.x + 14 + w < pic.clientWidth;
    tipBox.style.left = `${Math.max(2, right ? s.x + 14 : s.x - w - 14)}px`;
    tipBox.style.top = `${Math.max(2, Math.min(s.y - 20, pic.clientHeight - tipBox.offsetHeight - 2))}px`;
  };
  const at = e => {
    const q = pic.getBoundingClientRect();
    return out.near(e.clientX - q.left, e.clientY - q.top);
  };
  pic.addEventListener("pointermove", e => show(at(e)));
  pic.addEventListener("pointerleave", () => show(null));
  pic.addEventListener("blur", () => show(null));
  pic.addEventListener("click", e => {
    const s = at(e);
    s && pick?.(s, e);
  });
  pic.addEventListener("keydown", e => {
    const i = out.stops.indexOf(now);
    const go = { ArrowRight: i + 1, ArrowLeft: i < 0 ? out.stops.length - 1 : i - 1, Home: 0, End: out.stops.length - 1 }[e.key];
    if (go !== undefined && out.stops.length) {
      show(out.stops[Math.max(0, Math.min(out.stops.length - 1, go))]);
    } else if (e.key == "Enter" && now) {
      const q = pic.getBoundingClientRect();
      pick?.(now, { clientX: q.left + now.x, clientY: q.top + now.y });
    } else if (e.key == "Escape" && now) {
      show(null);
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  });
  el.replaceChildren(pic, tipBox);
}

/** A chart as a picture file: {svg: text, png: blob}. */
export async function picture(spec, data, { width = 900, d = false } = {}) {
  const out = draw(spec, data, { width, d, height: numberIn(spec.height) ?? 540, still: true });
  const pic = out.svg;
  pic.prepend(svg("rect", { width: "100%", height: "100%", fill: d ? look(d).sheet : "#ffffff" }));
  const code = new XMLSerializer().serializeToString(pic);
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(code)}`;
  await img.decode();
  const canvas = new OffscreenCanvas(pic.getAttribute("width") * 2, pic.getAttribute("height") * 2);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  return { svg: code, png: await canvas.convertToBlob({ type: "image/png" }) };
}
