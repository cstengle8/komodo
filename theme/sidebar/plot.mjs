/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Plots of typed equations, to drag, zoom and play with. A plot is a few lines
 * of text, so it can live in a note:
 *
 *   y = a*sin(b*x)
 *   a = 2 [0..5]
 *   b = 1
 *   points: Cell data, Time, Current
 *   view: -10..10, -5..5
 *
 * After a ; a line can say: hidden, dashed, color 3.
 */

import { dark, load, look, names, named, plainNumber, wide } from "./chart.mjs";
import * as E from "./equations.mjs";
import { button, h } from "./ui.mjs";

const HEAD = "type: plot\n"; // how a saved plot is told apart from a chart
export const isPlot = code => /^type:\s*plot\s*(?:\n|$)/.test(code ?? "");
export const tag = body => HEAD + body;
export const body = code => code.replace(/^type:\s*plot\s*(?:\n|$)/, "");

// ---- Text and back ----

const SETTINGS = ["title", "view", "log", "angles", "x label", "y label", "height"];
const span = s => {
  const m = /^\s*(\S+?)\s*\.\.\s*(\S+)\s*$/.exec(s ?? "");
  const [a, b] = m ? [Number(m[1]), Number(m[2])] : [];
  return m && Number.isFinite(a) && Number.isFinite(b) && a < b ? [a, b] : null;
};

/** {rows: [{text, hidden, dashed, color} or {data: {from, x, y, where}, ...}], view, log, deg, title, ...} */
export function read(code) {
  const p = { rows: [], view: null, log: [], deg: false };
  for (const line of body(code).split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const m = /^\s*([a-z][a-z ]*?)\s*:\s*(.*?)\s*$/i.exec(line);
    const key = m?.[1].toLowerCase();
    if (SETTINGS.includes(key)) {
      if (key == "view") {
        const [x, y] = m[2].split(",").map(span);
        x && y && (p.view = { x, y });
      } else if (key == "log") {
        p.log = names(m[2].toLowerCase()).filter(v => v == "x" || v == "y");
      } else if (key == "angles") {
        p.deg = /^deg/i.test(m[2]);
      } else {
        p[key] = m[2];
      }
      continue;
    }
    const [, text, more = ""] = /^(.*?)(?:\s*;([^;]*(?:;[^;]*)*))?$/.exec(line);
    const row = { text: text.trim() };
    for (const w of more.split(";").map(s => s.trim().toLowerCase())) {
      w == "hidden" && (row.hidden = true);
      w == "dashed" && (row.dashed = true);
      const c = /^colou?r\s+(\d)$/.exec(w);
      c && (row.color = (Number(c[1]) + 7) % 8);
    }
    if (key == "points") {
      const [from, x, y, ...where] = names(text.replace(/^\s*points\s*:/i, ""));
      row.data = { from, x, y, where: where.join(", ") };
      row.text = "";
    }
    p.rows.push(row);
  }
  return p;
}

const pretty = v => String(Number(v.toPrecision(6)));
export function text(p) {
  const out = p.rows.filter(r => r.data ? r.data.from : r.text.trim()).map(r => {
    const s = r.data ? `points: ${[r.data.from, r.data.x ?? "", r.data.y ?? "", ...(r.data.where ? [r.data.where] : [])].map(named).join(", ")}` : r.text.trim().replace(/\s*\n\s*/g, " ");
    return [s, r.hidden && "hidden", r.dashed && "dashed", r.color != null && `color ${r.color + 1}`].filter(Boolean).join(" ; ");
  });
  p.title && out.push(`title: ${p.title}`);
  p.view && out.push(`view: ${p.view.x.map(pretty).join("..")}, ${p.view.y.map(pretty).join("..")}`);
  p.log.length && out.push(`log: ${p.log.join(", ")}`);
  p.deg && out.push("angles: degrees");
  for (const k of ["x label", "y label", "height"]) {
    p[k] && out.push(`${k}: ${p[k]}`);
  }
  return out.join("\n");
}

/** A saved plot when a table or a column gets another name, or null if it isn't about that. */
export function follow(code, table, to, column = null) {
  const p = read(code);
  const same = (a, b) => a?.toLowerCase() == b.toLowerCase();
  let any = false;
  for (const { data } of p.rows) {
    if (data && same(data.from, table)) {
      any = true;
      if (column) {
        same(data.x, column) && (data.x = to);
        same(data.y, column) && (data.y = to);
      } else {
        data.from = to;
      }
    }
  }
  return any ? tag(text(p)) : null;
}

/** Gets the points of a plot out of its tables: one {X, Y, ids} for each row, or {error}. */
export async function points(p) {
  return Promise.all(p.rows.map(async r => {
    if (!r.data) {
      return null;
    }
    const { from, x, y, where } = r.data;
    try {
      if (!from || !x || !y) {
        throw new Error("Pick a table and two columns.");
      }
      const d = await load({ type: "scatter", from, x, y: [y], where });
      const [a, b] = [d.cols.get(x), d.cols.get(y)];
      if (a.kind != "number" || b.kind != "number") {
        throw new Error(`“${a.kind == "number" ? y : x}” isn't a column of numbers.`);
      }
      return { X: a.v, Y: b.v, ids: d.ids };
    } catch (e) {
      return { error: String(e?.errors?.[0]?.message ?? e?.message ?? e) };
    }
  }));
}

// ---- Curves ----

/** Halves [a, b] until it's tiny. left(v): is it still like a? */
function halve(a, b, left, n = 40) {
  for (let i = 0; i < n; i++) {
    const m = (a + b) / 2;
    if (m == a || m == b) {
      break;
    }
    left(m) ? (a = m) : (b = m);
  }
  return [a, b];
}

/**
 * Follows f along pixels 0..n. at(u): the pixel across, or NaN. Returns pieces
 * [[u, q], ...], broken where the curve jumps or doesn't exist. late(): no
 * time left for looking closer.
 */
function follow1(at, n, most, step, late) {
  const lines = [];
  let line = null;
  const clamp = q => Math.max(-1e5, Math.min(1e5, q));
  const real = q => q === q; // not NaN
  const start = (u, q) => lines.push((line = [[u, clamp(q)]]));
  const out = q => (q < -20 ? -1 : q > most + 20 ? 1 : 0);
  const join = (u0, q0, u1, q1, deep) => {
    if (!real(q0) && !real(q1)) {
      return;
    }
    if (!real(q0) || !real(q1)) {
      // Right up to where it begins or ends.
      const [a, b] = halve(u0, u1, u => real(at(u)) == real(q0));
      if (real(q0)) {
        line.push([a, clamp(at(a))]);
        line = null;
      } else {
        start(b, at(b));
        join(b, at(b), u1, q1, 9);
      }
      return;
    }
    const jump = Math.abs(clamp(q1) - clamp(q0));
    if (jump <= 2 || late() || (out(q0) && out(q0) == out(q1) && deep > 2)) {
      line.push([u1, clamp(q1)]);
      return;
    }
    if (deep < 9) {
      const m = (u0 + u1) / 2;
      const q = at(m);
      join(u0, q0, m, q, deep + 1);
      join(m, q, u1, q1, deep + 1);
      return;
    }
    // Still a big step over next to nothing: a jump, or only very steep?
    let [a, b, qa, qb] = [u0, u1, q0, q1];
    for (let i = 0; i < 40; i++) {
      const m = (a + b) / 2;
      const q = at(m);
      if (m == a || m == b || !real(q)) {
        break;
      }
      Math.abs(clamp(q) - clamp(qa)) > Math.abs(clamp(qb) - clamp(q)) ? ([b, qb] = [m, q]) : ([a, qa] = [m, q]);
    }
    if (Math.abs(clamp(qb) - clamp(qa)) > Math.min(2, jump / 2)) {
      line.push([a, clamp(qa)]);
      start(b, qb);
    }
    line.push([u1, clamp(q1)]);
  };
  let u0 = 0;
  let q0 = at(0);
  real(q0) && start(0, q0);
  for (let i = 1; ; i++) {
    const u1 = Math.min(n, i * step);
    const q1 = at(u1);
    join(u0, q0, u1, q1, 0);
    if (real(q1) && !line) {
      start(u1, q1);
    }
    [u0, q0] = [u1, q1];
    if (u1 >= n) {
      return lines.filter(l => l.length > 1).map(thin);
    }
  }
}

/** A curve that goes up and down many times within a pixel only needs its ends there. */
function thin(line) {
  if (line.length < 4000) {
    return line;
  }
  const out = [];
  for (let i = 0; i < line.length; ) {
    const col = Math.floor(line[i][0] * 2);
    let j = i;
    let [lo, hi] = [i, i];
    for (; j < line.length && Math.floor(line[j][0] * 2) == col; j++) {
      line[j][1] < line[lo][1] && (lo = j);
      line[j][1] > line[hi][1] && (hi = j);
    }
    [...new Set([i, Math.min(lo, hi), Math.max(lo, hi), j - 1])].forEach(k => out.push(line[k]));
    i = j;
  }
  return out;
}

/** Follows a curve that runs on a parameter. at(t) -> [px, py] */
function follow2(at, lo, hi, W, H, n, late) {
  const lines = [];
  let line = null;
  const real = p => Number.isFinite(p[0]) && Number.isFinite(p[1]);
  const away = (p, q) => (p[0] < -20 && q[0] < -20) || (p[0] > W + 20 && q[0] > W + 20) || (p[1] < -20 && q[1] < -20) || (p[1] > H + 20 && q[1] > H + 20);
  const cap = p => p.map(v => Math.max(-1e5, Math.min(1e5, v)));
  const join = (t0, p0, t1, p1, deep) => {
    if (!real(p0) || !real(p1)) {
      if (real(p0) != real(p1) && deep < 12) {
        const m = (t0 + t1) / 2;
        const p = at(m);
        join(t0, p0, m, p, deep + 1);
        join(m, p, t1, p1, deep + 1);
      } else if (real(p1)) {
        lines.push((line = [cap(p1)]));
      } else {
        line = null;
      }
      return;
    }
    line ?? lines.push((line = [cap(p0)]));
    const d = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    if (d > 3 && deep < 10 && !(deep > 1 && away(p0, p1)) && !late()) {
      const m = (t0 + t1) / 2;
      const p = at(m);
      join(t0, p0, m, p, deep + 1);
      join(m, p, t1, p1, deep + 1);
      return;
    }
    if (d > 40 && !away(p0, p1)) {
      lines.push((line = [cap(p1)]));
      return;
    }
    line.push(cap(p1));
  };
  let p0 = at(lo);
  for (let i = 1; i <= n; i++) {
    const [t0, t1] = [lo + ((hi - lo) * (i - 1)) / n, lo + ((hi - lo) * i) / n];
    const p1 = at(t1);
    join(t0, p0, t1, p1, 0);
    p0 = p1;
  }
  return lines.filter(l => l.length > 1);
}

/** Where f(px, py) is 0, and for areas what's inside. Returns {lines, areas}. */
function contour(f, W, H, size, area) {
  const [nx, ny] = [Math.ceil(W / size), Math.ceil(H / size)];
  const v = new Float64Array((nx + 1) * (ny + 1));
  for (let j = 0; j <= ny; j++) {
    for (let i = 0; i <= nx; i++) {
      v[j * (nx + 1) + i] = f(i * size, j * size);
    }
  }
  const spots = new Map(); // edge -> [x, y] or null
  const inside = area ? q => q > 0 : q => q >= 0;
  // The place between two corners where it changes.
  const cut = (i, j, down) => {
    const id = (j * (nx + 1) + i) * 2 + down;
    if (spots.has(id)) {
      return spots.get(id);
    }
    const [x, y] = [i * size, j * size];
    const [a, b] = [v[j * (nx + 1) + i], down ? v[(j + 1) * (nx + 1) + i] : v[j * (nx + 1) + i + 1]];
    const at = u => (down ? f(x, y + u * size) : f(x + u * size, y));
    const [lo, hi] = halve(0, 1, u => inside(at(u)) == inside(a), 14);
    const [fa, fb] = [at(lo), at(hi)];
    let ok = true;
    if (!area && !(Math.abs(fa) <= Math.abs(a) + 1e-300 && Math.abs(fb) <= Math.abs(b) + 1e-300)) {
      ok = false; // it jumps past 0, like 1/x
    }
    const u = (lo + hi) / 2;
    const p = ok ? [down ? x : x + u * size, down ? y + u * size : y, Number.isNaN(a) || Number.isNaN(b)] : null;
    spots.set(id, p);
    return p;
  };
  const segs = [];
  const areas = [];
  for (let j = 0; j < ny; j++) {
    let run = -1;
    const stop = i => {
      run >= 0 && areas.push([[run * size, j * size], [i * size, j * size], [i * size, (j + 1) * size], [run * size, (j + 1) * size]]);
      run = -1;
    };
    for (let i = 0; i < nx; i++) {
      const k = j * (nx + 1) + i;
      const c = [v[k], v[k + 1], v[k + nx + 2], v[k + nx + 1]]; // round the cell from the top left
      const s = c.map(inside);
      const n = s[0] + s[1] + s[2] + s[3];
      if (n == 4) {
        area && run < 0 && (run = i);
        continue;
      }
      stop(i);
      if (!n || (!area && c.some(Number.isNaN))) {
        continue;
      }
      const e = [s[0] != s[1] && cut(i, j, 0), s[1] != s[2] && cut(i + 1, j, 1), s[2] != s[3] && cut(i, j + 1, 0), s[3] != s[0] && cut(i, j, 1)];
      const join = (a, b) => a && b && !(a[2] || b[2]) && segs.push([a, b]);
      const corner = [[i * size, j * size], [(i + 1) * size, j * size], [(i + 1) * size, (j + 1) * size], [i * size, (j + 1) * size]];
      if (n == 2 && s[0] == s[2]) {
        const mid = inside(f((i + 0.5) * size, (j + 0.5) * size));
        // Two corners facing each other: joined in the middle or not.
        if (mid == s[0]) {
          join(e[0], e[1]);
          join(e[2], e[3]);
          area && areas.push([0, 1, 2, 3].flatMap(q => [...(s[q] ? [corner[q]] : []), ...(e[q] ? [e[q]] : [])]));
        } else {
          join(e[3], e[0]);
          join(e[1], e[2]);
          area && [0, 1, 2, 3].forEach(q => s[q] && e[q] && e[(q + 3) % 4] && areas.push([e[(q + 3) % 4], corner[q], e[q]]));
        }
        continue;
      }
      const two = e.filter(Boolean);
      two.length == 2 && join(...two);
      area && areas.push([0, 1, 2, 3].flatMap(q => [...(s[q] ? [corner[q]] : []), ...(e[q] ? [e[q]] : [])]));
    }
    stop(nx);
  }
  return { lines: chain(segs), areas };
}

/** Loose pieces, put together into long lines. */
function chain(segs) {
  const ends = new Map();
  const at = p => ends.get(p) ?? ends.set(p, []).get(p);
  segs.forEach(s => s.forEach(p => at(p).push(s)));
  const used = new Set();
  const out = [];
  const walk = (s, from) => {
    const line = [];
    let p = from;
    while (s && !used.has(s)) {
      used.add(s);
      p = s[0] == p ? s[1] : s[0];
      line.push(p);
      s = at(p).find(q => !used.has(q));
    }
    return line;
  };
  for (const s of segs) {
    if (!used.has(s)) {
      const ahead = walk(s, s[0]);
      const behind = walk(at(s[0]).find(q => !used.has(q)), s[0]);
      out.push([...behind.reverse(), s[0], ...ahead]);
    }
  }
  return out;
}

// ---- Two kinds of paper ----

const f2 = n => Math.round(n * 100) / 100;

class Canvas {
  constructor(g) {
    this.g = g;
  }
  line(lines, color, width, dash = null) {
    const { g } = this;
    g.beginPath();
    for (const l of lines) {
      l.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    }
    g.strokeStyle = color;
    g.lineWidth = width;
    g.lineJoin = "round";
    g.lineCap = dash ? "butt" : "round";
    g.setLineDash(dash ?? []);
    g.stroke();
  }
  area(polys, color, alpha) {
    const { g } = this;
    g.beginPath();
    for (const l of polys) {
      l.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.closePath();
    }
    g.globalAlpha = alpha;
    g.fillStyle = color;
    g.fill();
    g.globalAlpha = 1;
  }
  dot(x, y, r, color, ring, width = 1.5) {
    const { g } = this;
    g.beginPath();
    g.arc(x, y, r, 0, 7);
    g.fillStyle = color;
    g.fill();
    if (ring) {
      g.setLineDash([]);
      g.strokeStyle = ring;
      g.lineWidth = width;
      g.stroke();
    }
  }
  /** Lots of small dots at once. */
  many(dots, r, color) {
    const { g } = this;
    g.fillStyle = color;
    const seen = new Set(); // what's on top of another anyway
    for (const [x, y] of dots) {
      const k = Math.round(x * 2) * 65536 + Math.round(y * 2);
      if (!seen.has(k)) {
        seen.add(k);
        g.fillRect(x - r * 0.85, y - r * 0.85, r * 1.7, r * 1.7);
      }
    }
  }
  text(s, x, y, { align = "center", color, halo = null, size = 11.5, weight = 400 }) {
    const { g } = this;
    g.font = `${weight} ${size}px ${this.font}`;
    g.textAlign = align;
    if (halo) {
      g.setLineDash([]);
      g.lineJoin = "round";
      g.strokeStyle = halo;
      g.lineWidth = 4;
      g.strokeText(s, x, y);
    }
    g.fillStyle = color;
    g.fillText(s, x, y);
  }
}

class Svg {
  out = [];
  #d(lines, close = "") {
    return lines.map(l => `M${l.map(p => `${f2(p[0])} ${f2(p[1])}`).join("L")}${close}`).join("");
  }
  line(lines, color, width, dash = null) {
    lines.length && this.out.push(`<path d="${this.#d(lines)}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round"${dash ? ` stroke-dasharray="${dash.join(" ")}"` : ""}/>`);
  }
  area(polys, color, alpha) {
    polys.length && this.out.push(`<path d="${this.#d(polys, "z")}" fill="${color}" fill-opacity="${alpha}"/>`);
  }
  dot(x, y, r, color, ring, width = 1.5) {
    this.out.push(`<circle cx="${f2(x)}" cy="${f2(y)}" r="${r}" fill="${color}"${ring ? ` stroke="${ring}" stroke-width="${width}"` : ""}/>`);
  }
  many(dots, r, color) {
    dots.forEach(([x, y]) => this.dot(x, y, r, color));
  }
  text(s, x, y, { align = "center", color, halo = null, size = 11.5, weight = 400 }) {
    const t = s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
    this.out.push(`<text x="${f2(x)}" y="${f2(y)}" font-size="${size}" font-weight="${weight}" text-anchor="${{ left: "start", center: "middle", right: "end" }[align]}" fill="${color}"${halo ? ` stroke="${halo}" stroke-width="4" stroke-linejoin="round" paint-order="stroke"` : ""}>${t}</text>`);
  }
}

// ---- The plot itself ----

/** Numbers for the lines of a grid: {main: [[v, label]], minor: [v]} */
function grid(lo, hi, room, gap, log) {
  if (log) {
    const [a, b] = [Math.log10(lo), Math.log10(hi)];
    const every = Math.max(1, Math.ceil((b - a) / Math.max(1, room / gap)));
    const [main, minor] = [[], []];
    if (b - a < 0.8) {
      return grid(lo, hi, room, gap, false);
    }
    for (let e = Math.floor(a); e <= Math.ceil(b); e++) {
      for (let k = 1; k < 10; k++) {
        const v = Number(`${k}e${e}`);
        if (v < lo || v > hi) {
          continue;
        }
        (k == 1 ? e % every == 0 : b - a < 1.7 && (k == 2 || k == 5)) ? main.push([v, plainNumber(v, 10 ** e)]) : (every == 1 || k == 1) && minor.push(v);
      }
    }
    return { main, minor };
  }
  const raw = ((hi - lo) / room) * gap;
  const e = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].find(k => k * e >= raw * 0.999) * e;
  const parts = Math.round(step / 10 ** Math.floor(Math.log10(step) + 1e-9)) == 2 ? 4 : 5;
  const [main, minor] = [[], []];
  const small = step / parts;
  for (let n = Math.ceil(lo / small - 1e-9); n * small <= hi + small * 1e-9 && main.length + minor.length < 400; n++) {
    n % parts ? minor.push(n * small) : main.push([(n / parts) * step, plainNumber(n ? Number(((n / parts) * step).toPrecision(12)) : 0, step)]);
  }
  return { main, minor };
}

const START = 10;
/** The ends of a slider that doesn't say. */
export function ends(s) {
  const a = Math.abs(s.value);
  const wide = a > START ? 2 * a : a && a < 0.05 ? 2 * a : START;
  let [lo, hi] = [s.lo ?? (wide == START || s.value < 0 ? -wide : 0), s.hi ?? (wide == START || s.value > 0 ? wide : 0)];
  if (lo >= hi) {
    [lo, hi] = [lo - 1, lo + 1];
  }
  const raw = (hi - lo) / 200;
  const e = 10 ** Math.floor(Math.log10(raw));
  return { lo: Math.min(lo, s.value), hi: Math.max(hi, s.value), step: s.step || [1, 2, 5, 10].find(k => k * e >= raw * 0.999) * e };
}

/** The whole plot, without anything on the screen: what's in it, and drawing it. */
export class Plot {
  view = null; // {x: [lo, hi], y: [lo, hi]}
  even = true; // the same scale both ways

  constructor(code, data = null) {
    this.p = typeof code == "string" ? read(code) : code;
    this.data = data ?? this.p.rows.map(() => null);
    this.rebuild();
    this.view = this.p.view && structuredClone(this.p.view);
    this.even = !this.p.view && !this.p.log.length;
  }

  rebuild() {
    const { p } = this;
    this.eq = E.build(p.rows.map(r => (r.data ? "" : r.text)), { deg: p.deg });
    // Colors in order, for everything that has one. Hiding a line doesn't hand its color to the next.
    let n = 0;
    this.hues = p.rows.map((r, i) => {
      const { kind } = this.eq.items[i];
      const own = r.data || ["curve", "implicit", "region", "path", "point", "wrong"].includes(kind) || (r.hidden && kind != "slider");
      return own ? r.color ?? (n < 8 ? n++ : -1) : null;
    });
  }

  get log() {
    return { x: this.p.log.includes("x"), y: this.p.log.includes("y") };
  }

  // Between numbers and pixels
  scale(W, H) {
    const { log, view } = this;
    const axis = ([lo, hi], n, on, flip) => {
      const f = on ? Math.log10 : v => v;
      const [a, b] = [f(lo), f(hi)];
      const k = n / (b - a);
      return [
        flip ? v => n - (f(v) - a) * k : v => (f(v) - a) * k,
        flip ? (on ? q => 10 ** (a + (n - q) / k) : q => a + (n - q) / k) : on ? q => 10 ** (a + q / k) : q => a + q / k,
      ];
    };
    const [X, ix] = axis(view.x, W, log.x, false);
    const [Y, iy] = axis(view.y, H, log.y, true);
    return { X, Y, ix, iy, W, H };
  }

  /** The view for a new plot: around 0, or around the points. */
  home(W, H) {
    const { log } = this;
    const all = { x: [Infinity, -Infinity], y: [Infinity, -Infinity] };
    this.data.forEach((d, i) => {
      if (d?.X && !this.p.rows[i].hidden) {
        for (let k = 0; k < d.X.length; k++) {
          const [x, y] = [d.X[k], d.Y[k]];
          if (Number.isFinite(x) && Number.isFinite(y) && (!log.x || x > 0) && (!log.y || y > 0)) {
            all.x = [Math.min(all.x[0], x), Math.max(all.x[1], x)];
            all.y = [Math.min(all.y[0], y), Math.max(all.y[1], y)];
          }
        }
      }
    });
    if (all.x[0] <= all.x[1]) {
      const pad = ([lo, hi], on) => {
        if (on) {
          const d = Math.max(0.15, Math.log10(hi / lo) * 0.08);
          return [lo / 10 ** d, hi * 10 ** d];
        }
        const d = (hi - lo) * 0.08 || Math.abs(hi) * 0.1 || 1;
        return [lo - d, hi + d];
      };
      this.view = { x: pad(all.x, log.x), y: pad(all.y, log.y) };
      this.even = false;
      return;
    }
    if (log.x || log.y) {
      this.view = { x: log.x ? [0.01, 1000] : [-10, 10], y: log.y ? [0.01, 1000] : [-10, 10] };
      this.even = false;
      return;
    }
    const half = Math.min(10, (10 * W) / Math.max(1, H));
    this.view = { x: [-half, half], y: [(-half * H) / W, (half * H) / W] };
    this.even = true;
  }

  /** Keeps circles round when the size changes. */
  settle(W, H) {
    this.view ?? this.home(W, H);
    const { log, view } = this;
    for (const k of ["x", "y"]) {
      if (log[k] && !(view[k][0] > 0)) {
        view[k] = view[k][1] > 0 ? [view[k][1] / 1e4, view[k][1]] : [0.01, 1000];
      }
    }
    if (this.even && !log.x && !log.y) {
      const per = (view.x[1] - view.x[0]) / W;
      const mid = (view.y[0] + view.y[1]) / 2;
      view.y = [mid - (per * H) / 2, mid + (per * H) / 2];
    }
  }

  /** Everything as lines and dots in pixels. quick: while something is moving. */
  shape(W, H, quick = false) {
    this.settle(W, H);
    const S = this.scale(W, H);
    const { items, refresh } = this.eq;
    const shapes = [];
    items.forEach((it, i) => {
      const r = this.p.rows[i];
      const d = this.data[i];
      if (r.hidden || this.hues[i] == null) {
        return;
      }
      if (r.data) {
        d?.X && shapes.push({ i, kind: "data", dots: d.X.map((x, k) => [S.X(x), S.Y(d.Y[k]), k]).filter(q => q[0] > -9 && q[0] < W + 9 && q[1] > -9 && q[1] < H + 9) });
        return;
      }
      if (!it.f || it.error) {
        return;
      }
      for (let k = 0, n = it.many(); k < n; k++) {
        it.lists?.length && refresh(k);
        const o = { i, k, kind: it.kind, it };
        // Slow ones get fewer steps, so dragging stays smooth.
        const cost = f => {
          const t = performance.now();
          let q = 0;
          while (q < 6 && performance.now() - t < 10) {
            f(((q + 0.4) / 6) * W, ((q + 0.6) / 6) * H);
            q++;
          }
          return Math.max(1e-5, (performance.now() - t) / q);
        };
        const budget = (quick ? 9 : 60) / n;
        let [calls, end, done] = [0, performance.now() + budget * 2, false];
        const late = () => done || (++calls % 24 == 0 && (done = performance.now() > end));
        if (it.kind == "curve") {
          const at = it.along == "x" ? u => S.Y(it.f(S.ix(u))) : u => S.X(it.f(S.iy(u)));
          const [len, most] = it.along == "x" ? [W, H] : [H, W];
          const step = Math.min(quick ? 24 : 8, Math.max(0.5, (len * cost(at)) / budget));
          o.lines = follow1(at, len, most, step, late);
          it.along == "y" && (o.lines = o.lines.map(l => l.map(([a, b]) => [b, a])));
        } else if (it.kind == "path") {
          const [lo, hi] = [it.lo(), it.hi()];
          const at = t => {
            const [x, y] = it.f(t);
            return [S.X(x), S.Y(y)];
          };
          const steps = Math.max(60, Math.min(500, Math.ceil(budget / 3 / cost(u => at(lo + (u / W) * (hi - lo))))));
          o.lines = Number.isFinite(lo) && Number.isFinite(hi) ? follow2(at, lo, hi, W, H, steps, late) : [];
        } else if (it.kind == "implicit" || it.kind == "region") {
          const at = (px, py) => it.f(S.ix(px), S.iy(py));
          const size = [quick ? 5 : 4, 6, 8, 12, 16, 24].find(q => (W * H * cost(at)) / (q * q) < budget * 1.5) ?? 32;
          Object.assign(o, contour(at, W, H, size, it.kind == "region"));
        } else if (it.kind == "point") {
          const [x, y] = it.f();
          Object.assign(o, { at: [S.X(x), S.Y(y)], x, y });
        }
        shapes.push(o);
      }
      it.lists?.length && refresh(0);
    });
    return { S, shapes };
  }

  /** Draws it on paper: a Canvas or a Svg. */
  draw(paper, { S, shapes }, c, { on = null } = {}) {
    const { W, H, X, Y } = S;
    const { log, view, p } = this;
    const [gx, gy] = [grid(...view.x, W, 84, log.x), grid(...view.y, H, 52, log.y)];
    const crisp = v => Math.round(v) + 0.5;
    const up = v => [[crisp(X(v)), 0], [crisp(X(v)), H]];
    const across = v => [[0, crisp(Y(v))], [W, crisp(Y(v))]];
    paper.line([...gx.minor.map(up), ...gy.minor.map(across)], c.faint, 1);
    paper.line([...gx.main.map(([v]) => up(v)), ...gy.main.map(([v]) => across(v))], c.grid, 1);
    const zero = { x: !log.x && view.x[0] <= 0 && view.x[1] >= 0, y: !log.y && view.y[0] <= 0 && view.y[1] >= 0 };
    paper.line([...(zero.x ? [up(0)] : []), ...(zero.y ? [across(0)] : [])], c.zero, 1.5);
    const hue = i => (this.hues[i] < 0 ? c.other : c.hues[this.hues[i]]);
    for (const s of shapes) {
      s.areas && paper.area(s.areas, hue(s.i), 0.17);
    }
    for (const s of shapes) {
      const dash = p.rows[s.i].dashed || (s.it?.kind == "region" && s.it.strict) ? [7, 5] : null;
      s.lines && paper.line(s.lines, hue(s.i), s.i === on ? 3.2 : 2.2, dash);
    }
    for (const s of shapes) {
      if (s.kind == "data") {
        const r = s.dots.length > 400 ? 2.2 : s.dots.length > 120 ? 3 : 4;
        r > 2.5 ? s.dots.forEach(([x, y]) => paper.dot(x, y, r, hue(s.i), c.sheet, 1.2)) : paper.many(s.dots, r, hue(s.i));
      } else if (s.at && s.at.every(Number.isFinite)) {
        s.it.drag && paper.dot(...s.at, 11, `${hue(s.i)}33`);
        paper.dot(...s.at, 5.5, hue(s.i), c.sheet, 1.8);
        s.it.name && paper.text(s.it.name, s.at[0] + 10, s.at[1] - 9, { align: "left", color: c.text, halo: c.sheet, size: 12.5, weight: 600 });
      }
    }
    // The numbers stay in sight when the axes don't.
    const low = zero.y ? Math.max(4, Math.min(H - 20, Y(0))) : H - 20;
    const label = { color: c.soft, halo: c.sheet };
    for (const [v, s] of gx.main) {
      const x = X(v);
      (v || !zero.x) && x > wide(s) / 2 + 2 && x < W - wide(s) / 2 - 2 && paper.text(s, x, low + 14.5, label);
    }
    const most = Math.max(0, ...gy.main.map(([, s]) => wide(s)));
    const left = zero.x ? X(0) : 0;
    const side = left - 6 - most > 0 ? "right" : "left";
    const at = side == "right" ? Math.min(W - 6, left - 6) : Math.max(6, left + 6);
    for (const [v, s] of gy.main) {
      const y = Y(v);
      if (v == 0 && zero.x && zero.y) {
        paper.text("0", X(0) - 7, low + 14.5, { ...label, align: "right" });
      } else {
        y > 10 && y < H - (Math.abs(y - low) < 24 ? 26 : 6) && paper.text(s, at, y + 4, { ...label, align: side });
      }
    }
    p["x label"] && paper.text(p["x label"], W - 10, low - 8 < 16 ? low + 32 : low - 8, { align: "right", color: c.text, halo: c.sheet, size: 12.5, weight: 600 });
    p["y label"] && paper.text(p["y label"], zero.x ? Math.max(10, Math.min(W - 80, X(0) + 10)) : 10 + (side == "left" ? most + 4 : 0), 18, { align: "left", color: c.text, halo: c.sheet, size: 12.5, weight: 600 });
  }

  /**
   * The places worth knowing on the curves in view: where they cross 0, turn,
   * and cross each other. [{x, y, i, what}]
   */
  special(S) {
    const { items } = this.eq;
    const curves = items.map((it, i) => ({ it, i })).filter(({ it, i }) => it.kind == "curve" && it.along == "x" && !it.error && !this.p.rows[i].hidden && !it.lists.length).slice(0, 8);
    let n = Math.min(600, Math.ceil(S.W));
    const t1 = performance.now();
    for (const { it } of curves) {
      for (const u of [0.31, 0.52, 0.77]) {
        it.f(S.ix(u * S.W));
        it.slope(S.ix(u * S.W));
      }
    }
    const each = (performance.now() - t1) / 3; // slow curves get a coarser look, or none
    n = Math.min(n, Math.floor(60 / Math.max(each, 1e-4)));
    if (n < 80) {
      return [];
    }
    const U = Array.from({ length: n + 1 }, (_, k) => S.ix((k / n) * S.W));
    const out = [];
    const t0 = performance.now();
    const tall = Math.abs(this.view.y[1] - this.view.y[0]);
    const put = (x, y, i, what) => {
      const [px, py] = [S.X(x), S.Y(y)];
      if (!(px >= 0 && px <= S.W && py >= -1 && py <= S.H + 1)) {
        return;
      }
      const near = out.find(o => o.i == i && Math.hypot(S.X(o.x) - px, S.Y(o.y) - py) < 1.5);
      near ? near.what.includes(what) || near.what.push(what) : out.push({ x, y, i, what: [what] });
    };
    /** Finds where g is 0 between neighbors. */
    const roots = (g, v, each) => {
      let turns = 0;
      for (let k = 0; k < n; k++) {
        turns += v[k] * v[k + 1] < 0;
      }
      if (turns > 80) {
        return; // too close together to mean anything here
      }
      for (let k = 0; k < n; k++) {
        const [a, b] = [v[k], v[k + 1]];
        if (a === 0) {
          each(U[k]);
        } else if (a * b < 0) {
          const [lo, hi] = halve(U[k], U[k + 1], x => g(x) * a > 0, 60);
          const [ga, gb] = [Math.abs(g(lo)), Math.abs(g(hi))];
          if (Math.min(ga, gb) <= Math.min(Math.abs(a), Math.abs(b)) * 0.5 + 1e-300 && Math.max(ga, gb) < Math.max(Math.abs(a), Math.abs(b))) {
            each(Math.abs(lo) < Math.abs(hi - lo) + 1e-15 * Math.abs(U[n] - U[0]) ? 0 : ga < gb ? lo : hi);
          }
        }
      }
    };
    const values = curves.map(({ it }) => U.map(it.f));
    curves.forEach(({ it, i }, c) => {
      if (performance.now() - t0 > 60) {
        return;
      }
      if (values[c].every(v => v === values[c][0])) {
        return; // a flat line has nothing to say
      }
      roots(it.f, values[c], x => put(x, 0, i, "crosses zero"));
      const s = U.map(it.slope);
      roots(it.slope, s, x => {
        const y = it.f(x);
        const d = (U[n] - U[0]) / n / 4;
        const [l, r] = [it.f(x - d), it.f(x + d)];
        const e = 1e-13 * tall;
        const what = l < y + e && r < y + e && (l < y || r < y) ? "maximum" : l > y - e && r > y - e && (l > y || r > y) ? "minimum" : null;
        if (what) {
          put(x, Math.abs(y) < 1e-12 * tall ? 0 : y, i, what);
          Math.abs(y) < 1e-12 * tall && put(x, 0, i, "touches zero");
        }
      });
      if (!this.log.x && this.view.x[0] < 0 && this.view.x[1] > 0) {
        const y = it.f(0);
        Number.isFinite(y) && put(0, y, i, "at x = 0");
      }
      for (let o = 0; o < c; o++) {
        const g = curves[o].it.f;
        const gap = values[c].map((v, k) => v - values[o][k]);
        const same = gap.filter(v => Math.abs(v) < 1e-12 * tall).length;
        same > n / 20 || roots(x => it.f(x) - g(x), gap, x => put(x, it.f(x), i, "they cross"));
      }
    });
    return out;
  }

  /** Changes a number or a slider that a point hangs on. Returns the rows that changed. */
  move(i, x, y) {
    const it = this.eq.items[i];
    const changed = [];
    const m = /^\s*([A-Za-z\u0370-\u03FF]\w*\s*=\s*)?\(/.exec(this.p.rows[i].text);
    const now = it.f();
    [x, y].forEach((v, k) => {
      const d = it.drag[k];
      if (d?.slider != null) {
        const s = this.eq.items[d.slider].slider;
        const e = s.lo !== null || s.hi !== null ? ends(s) : null;
        const w = e ? Math.max(e.lo, Math.min(e.hi, v)) : v;
        this.eq.set(s.name, w);
        this.p.rows[d.slider].text = E.sliderText(s);
        changed.push(d.slider);
      } else if (d) {
        now[k] = v;
      }
    });
    if (it.drag.some(d => d?.number)) {
      const parts = it.drag.map((d, k) => (d?.number ? E.tidy(now[k]) : d ? this.eq.items[d.slider].slider.name : /^[^(]*\(([^,]*),(.*)\)\s*$/.exec(this.p.rows[i].text)[k + 1].trim()));
      this.p.rows[i].text = `${m?.[1] ?? ""}(${parts.join(", ")})`;
      changed.push(i);
      this.rebuild();
    } else {
      this.eq.refresh();
    }
    return changed;
  }

  slide(i, v) {
    const s = this.eq.items[i].slider;
    this.eq.set(s.name, v);
    this.p.rows[i].text = E.sliderText(s);
    this.eq.refresh();
  }
}

const colors = d => {
  const c = look(d);
  return { ...c, faint: d ? "#16282b" : "#edf4f4", grid: d ? "#23383c" : "#d9e6e6", zero: d ? "#5d7a7a" : "#8ea5a7", soft: d ? "#8fa9ac" : "#566d73" };
};

/** A plot as a picture file: {svg: text, png: blob}. */
export async function picture(plot, { W = 900, H = 600 } = {}) {
  const c = { ...colors(false), sheet: "#ffffff" };
  const paper = new Svg();
  const keep = structuredClone(plot.view);
  const drawn = plot.shape(W, H);
  plot.draw(paper, drawn, c);
  plot.view = keep;
  // What's what, underneath.
  const rows = plot.p.rows.map((r, i) => ({ r, i })).filter(({ r, i }) => !r.hidden && plot.hues[i] != null && !plot.eq.items[i].error);
  const key = new Svg();
  let [x, y] = [14, H + 26];
  for (const { r, i } of rows) {
    const s = (r.data ? `${r.data.y} by ${r.data.x}` : r.text).slice(0, 90);
    const w = 34 + wide(s, 13);
    if (x > 14 && x + w > W - 14) {
      [x, y] = [14, y + 22];
    }
    const hue = plot.hues[i] < 0 ? c.other : c.hues[plot.hues[i]];
    r.data || plot.eq.items[i].kind == "point" ? key.dot(x + 11, y - 4, 4.5, hue) : key.line([[[x, y - 4], [x + 22, y - 4]]], hue, 3, r.dashed ? [7, 5] : null);
    key.text(s, x + 28, y, { align: "left", color: c.text, size: 13 });
    x += w + 18;
  }
  const top = plot.p.title ? 36 : 0;
  const tall = (rows.length ? y + 14 : H) + top;
  const font = getComputedStyle(document.body).fontFamily.replace(/"/g, "'");
  const head = new Svg();
  top && head.text(plot.p.title, W / 2, 24, { color: c.text, size: 16, weight: 600 });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${tall}" viewBox="0 0 ${W} ${tall}" font-family="${font}"><rect width="100%" height="100%" fill="#ffffff"/>${head.out.join("")}<g transform="translate(0 ${top})"><clipPath id="k"><rect width="${W}" height="${H}"/></clipPath><g clip-path="url(#k)">${paper.out.join("")}</g><rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" fill="none" stroke="${c.grid}"/>${key.out.join("")}</g></svg>`;
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();
  const canvas = new OffscreenCanvas(W * 2, tall * 2);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  return { svg, png: await canvas.convertToBlob({ type: "image/png" }) };
}

// ---- On the screen ----

const show = v => {
  const s = E.number(v, 6);
  return s == "−0" ? "0" : s;
};

const stages = new Set();
dark.addEventListener("change", () => {
  for (const r of stages) {
    const s = r.deref();
    s ? s.el.isConnected && s.redraw() : stages.delete(r);
  }
});

/**
 * A plot to touch. on.view(): it was moved. on.rows(list): a point was dragged,
 * so those lines changed. on.pick(row): a curve was clicked. on.menu(e, row).
 * calm: the wheel scrolls the page unless the plot was clicked first.
 */
export class Stage {
  constructor(plot, on = {}, { calm = false } = {}) {
    this.plot = plot;
    this.on = on;
    this.calm = calm;
    this.canvas = h("canvas", { "aria-hidden": "true" });
    this.tip = h("div", { class: "kd-tip", hidden: true });
    this.el = h("div", { class: "stage plotted", tabindex: "0", role: "application", "aria-label": "Plot. Arrow keys move it, plus and minus zoom, 0 goes back." }, this.canvas, this.tip,
      h("div", { class: "zoom" }, button("plus", "Zoom in (+)", () => this.zoom(0.6)), button("minus", "Zoom out (−)", () => this.zoom(1 / 0.6)), button("home", "Back to the start (0)", () => this.home())));
    const { el } = this;
    el.addEventListener("pointerdown", e => this.#down(e));
    el.addEventListener("pointermove", e => this.#move(e));
    el.addEventListener("pointerup", e => this.#up(e));
    el.addEventListener("pointercancel", e => this.#up(e));
    el.addEventListener("pointerleave", () => this.held || this.point(null));
    el.addEventListener("wheel", e => this.#wheel(e), { passive: false });
    el.addEventListener("dblclick", e => e.target == this.canvas && this.home());
    el.addEventListener("keydown", e => this.#key(e));
    el.addEventListener("contextmenu", e => {
      if (on.menu) {
        e.preventDefault();
        on.menu(e, this.now?.i ?? null);
      }
    });
    new ResizeObserver(() => this.redraw()).observe(el);
    stages.add(new WeakRef(this));
  }

  /** Draws on the next frame, and once more in detail when things are still. */
  redraw(quick = false) {
    this.quick = quick;
    this.frame ??= requestAnimationFrame(() => {
      this.frame = null;
      this.paint();
    });
  }

  paint() {
    const { canvas, el, plot, quick } = this;
    const [W, H] = [el.clientWidth, el.clientHeight];
    if (!W || !H || !el.isConnected) {
      return;
    }
    const k = devicePixelRatio || 1;
    if (canvas.width != Math.round(W * k) || canvas.height != Math.round(H * k)) {
      [canvas.width, canvas.height] = [Math.round(W * k), Math.round(H * k)];
    }
    const g = canvas.getContext("2d");
    const c = (this.c = colors(dark.matches));
    g.setTransform(k, 0, 0, k, 0, 0);
    g.fillStyle = c.sheet;
    g.fillRect(0, 0, W, H);
    const paper = new Canvas(g);
    paper.font = getComputedStyle(el).fontFamily;
    this.drawn = plot.shape(W, H, quick);
    plot.draw(paper, this.drawn, c, { on: this.on.chosen?.() ?? null });
    this.spots = null;
    if (!quick) {
      this.spots = plot.special(this.drawn.S);
      const i = this.now?.i ?? this.on.chosen?.();
      for (const s of this.spots) {
        s.i === i && paper.dot(this.drawn.S.X(s.x), this.drawn.S.Y(s.y), 3.6, c.soft, c.sheet, 1.5);
      }
    }
    if (this.now) {
      this.#mark(paper);
    }
    clearTimeout(this.later);
    if (quick) {
      this.later = setTimeout(() => this.redraw(), 140);
    }
  }

  #mark(paper) {
    const { now, c, plot } = this;
    const n = plot.hues[now.i];
    paper.dot(now.px, now.py, 5.5, n < 0 ? c.other : c.hues[n], c.text, 1.8);
  }

  // ---- Reading values off ----

  /** The nearest thing to a place on the screen. */
  near(px, py) {
    if (!this.drawn) {
      return null;
    }
    const { S, shapes } = this.drawn;
    let best = null;
    const offer = (d, s) => {
      if (!best || d < best.d) {
        best = { d, ...s };
      }
    };
    for (const s of shapes) {
      if (s.at) {
        const d = Math.hypot(s.at[0] - px, s.at[1] - py);
        d < 16 && offer(d - 20, { i: s.i, px: s.at[0], py: s.at[1], x: s.x, y: s.y, what: [], drag: s.it.drag });
      } else if (s.dots) {
        for (const [x, y, k] of s.dots) {
          const d = Math.hypot(x - px, y - py);
          d < 13 && offer(d - 12, { i: s.i, px: x, py: y, x: this.plot.data[s.i].X[k], y: this.plot.data[s.i].Y[k], what: ["measured"], row: this.plot.data[s.i].ids?.[k] });
        }
      }
    }
    for (const s of this.spots ?? []) {
      const [x, y] = [S.X(s.x), S.Y(s.y)];
      const d = Math.hypot(x - px, y - py);
      d < 12 && offer(d - 12, { ...s, px: x, py: y });
    }
    if (best) {
      return best;
    }
    for (const s of shapes) {
      for (const l of s.lines ?? []) {
        for (let k = 1; k < l.length; k++) {
          const [[x0, y0], [x1, y1]] = [l[k - 1], l[k]];
          if (Math.min(x0, x1) > px + 22 || Math.max(x0, x1) < px - 22 || Math.min(y0, y1) > py + 22 || Math.max(y0, y1) < py - 22) {
            continue;
          }
          const q = (x1 - x0) ** 2 + (y1 - y0) ** 2;
          const u = q ? Math.max(0, Math.min(1, ((px - x0) * (x1 - x0) + (py - y0) * (y1 - y0)) / q)) : 0;
          const [x, y] = [x0 + u * (x1 - x0), y0 + u * (y1 - y0)];
          const d = Math.hypot(x - px, y - py);
          d < 22 && offer(d, { i: s.i, k: s.k, px: x, py: y, s });
        }
      }
    }
    if (!best) {
      return null;
    }
    // Exactly on the curve, not on the line that was drawn for it.
    const { it } = best.s;
    [best.x, best.y] = [S.ix(best.px), S.iy(best.py)];
    if (it.kind == "curve") {
      it.lists.length && this.plot.eq.refresh(best.k);
      const along = it.along == "x";
      const v = it.f(along ? best.x : best.y);
      if (Number.isFinite(v)) {
        along ? ([best.y, best.py] = [v, S.Y(v)]) : ([best.x, best.px] = [v, S.X(v)]);
      }
      it.lists.length && ((best.list = it.lists.map(d => `${d.name} = ${show(d.value)}`)), this.plot.eq.refresh(0));
    }
    best.what = [];
    return best;
  }

  /** Shows what's there, or nothing. */
  point(now) {
    const { tip, plot } = this;
    if (now?.i === this.now?.i && now?.px === this.now?.px && now?.py === this.now?.py) {
      return;
    }
    this.now = now;
    tip.hidden = !now;
    this.el.classList.toggle("grab", !!now?.drag);
    this.redraw();
    if (!now) {
      return;
    }
    const r = plot.p.rows[now.i];
    const n = plot.hues[now.i];
    const key = h("i");
    key.style.background = n < 0 ? this.c.other : this.c.hues[n];
    // Only as many digits as the screen can tell apart, except where it's exact.
    const { S } = this.drawn;
    const exact = now.row !== undefined || now.what.length || plot.eq.items[now.i].kind != "curve";
    const round = (v, per) => (exact ? show(v) : show(Number(v.toFixed(Math.max(0, Math.min(12, Math.ceil(-Math.log10(Math.abs(per)))))))));
    const alongX = plot.eq.items[now.i].along != "y";
    tip.replaceChildren(
      h("div", { class: "l" }, key, h("b", {}, `${alongX ? round(now.x, S.ix(now.px + 1) - S.ix(now.px)) : show(now.x)}, ${alongX ? show(now.y) : round(now.y, S.iy(now.py + 1) - S.iy(now.py))}`)),
      ...now.what.map(w => h("div", { class: "x" }, w[0].toUpperCase() + w.slice(1))),
      ...(now.list ?? []).map(w => h("div", { class: "x" }, w)),
      h("div", { class: "x name" }, r.data ? `${r.data.y} by ${r.data.x}` : r.text));
    const [w, t] = [tip.offsetWidth, tip.offsetHeight];
    tip.style.left = `${Math.max(2, now.px + 16 + w < this.el.clientWidth ? now.px + 16 : now.px - w - 16)}px`;
    tip.style.top = `${Math.max(2, Math.min(now.py - t - 8 < 2 ? now.py + 14 : now.py - t - 8, this.el.clientHeight - t - 2))}px`;
  }

  // ---- Moving around ----

  /** Changes the view: f works on both ends of an axis, in what the screen is even in. */
  #change(k, f) {
    const on = this.plot.log[k];
    const [a, b] = this.plot.view[k];
    const [lo, hi] = f(...(on ? [Math.log10(a), Math.log10(b)] : [a, b]));
    const size = hi - lo;
    const big = Math.max(Math.abs(lo), Math.abs(hi));
    if (!(size > (on ? 1e-6 : 1e-12 * Math.max(big, 1e-250))) || !(big < (on ? 290 : 1e250)) || !(size > 1e-250)) {
      return false;
    }
    this.plot.view[k] = on ? [10 ** lo, 10 ** hi] : [lo, hi];
    return true;
  }

  changed() {
    this.redraw(true);
    this.on.view?.();
  }

  pan(dx, dy) {
    const { clientWidth: W, clientHeight: H } = this.el;
    this.#change("x", (a, b) => [a - (dx * (b - a)) / W, b - (dx * (b - a)) / W]);
    this.#change("y", (a, b) => [a + (dy * (b - a)) / H, b + (dy * (b - a)) / H]);
    this.changed();
  }

  /** k < 1 comes closer. Around a place on the screen, or the middle. axis: "x" or "y" alone. */
  zoom(k, px = this.el.clientWidth / 2, py = this.el.clientHeight / 2, axis = null) {
    const { clientWidth: W, clientHeight: H } = this.el;
    const before = structuredClone(this.plot.view);
    const near = u => (a, b) => {
      const m = a + u * (b - a);
      return [m - (m - a) * k, m + (b - m) * k];
    };
    const ok = (axis == "y" || this.#change("x", near(px / W))) && (axis == "x" || this.#change("y", near(1 - py / H)));
    if (!ok) {
      this.plot.view = before;
      return;
    }
    axis && (this.plot.even = false);
    this.point(null);
    this.changed();
  }

  home() {
    this.plot.view = this.plot.p.view && this.on.fixed ? structuredClone(this.plot.p.view) : null;
    this.point(null);
    this.redraw();
    this.on.home?.();
  }

  #at(e) {
    const r = this.el.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  /** Is it on the numbers at the edge? Dragging there stretches one axis. */
  #edge(px, py) {
    return py > this.el.clientHeight - 20 ? "x" : px < 30 && px >= 0 ? "y" : null;
  }

  #wheel(e) {
    if (this.calm && !e.ctrlKey && !this.el.matches(":focus-within")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const d = e.deltaY * (e.deltaMode == 1 ? 20 : e.deltaMode == 2 ? 300 : 1) || (e.shiftKey ? e.deltaX : 0);
    const k = Math.exp(Math.max(-250, Math.min(250, d)) * (e.ctrlKey && Math.abs(d) < 40 ? 0.01 : 0.0016));
    this.zoom(k, ...this.#at(e), e.shiftKey ? "x" : e.altKey ? "y" : null);
  }

  #down(e) {
    if (e.button || e.target != this.canvas) {
      return;
    }
    const [px, py] = this.#at(e);
    this.fingers ??= new Map();
    this.fingers.set(e.pointerId, [px, py]);
    this.el.setPointerCapture(e.pointerId);
    const now = this.near(px, py);
    this.held = { px, py, moved: false, point: now?.drag ? now : null, edge: now ? null : this.#edge(px, py), now };
  }

  #move(e) {
    const [px, py] = this.#at(e);
    const { held, fingers } = this;
    if (!held) {
      e.target == this.canvas ? this.point(this.near(px, py)) : this.point(null);
      return;
    }
    if (fingers.size > 1 && fingers.has(e.pointerId)) {
      const [a, b] = [...fingers.values()];
      const gap = Math.hypot(a[0] - b[0], a[1] - b[1]);
      fingers.set(e.pointerId, [px, py]);
      const [c, d] = [...fingers.values()];
      held.moved = true;
      this.zoom(Math.max(0.2, Math.min(5, gap / Math.max(1, Math.hypot(c[0] - d[0], c[1] - d[1])))), (c[0] + d[0]) / 2, (c[1] + d[1]) / 2);
      return;
    }
    if (!held.moved && Math.hypot(px - held.px, py - held.py) < 4) {
      return;
    }
    held.moved = true;
    fingers.set(e.pointerId, [px, py]);
    if (held.point) {
      const { S } = this.drawn;
      // To a round number that a pixel can tell apart, and onto grid lines nearby.
      const snap = (v, per, lines, to) => {
        const g = lines.find(q => Math.abs(to(q) - to(v)) < 5);
        const n = 10 ** Math.floor(Math.log10(Math.abs(per)));
        return g ?? Number((Math.round(v / n) * n).toPrecision(12));
      };
      const { view, log } = this.plot;
      const lines = k => {
        const q = grid(...view[k], k == "x" ? S.W : S.H, k == "x" ? 84 : 52, log[k]);
        return [...q.main.map(m => m[0]), ...q.minor];
      };
      const [cx, cy] = [Math.max(0, Math.min(S.W, px)), Math.max(0, Math.min(S.H, py))];
      const rows = this.plot.move(held.point.i, snap(S.ix(cx), S.ix(cx + 1) - S.ix(cx), lines("x"), S.X), snap(S.iy(cy), S.iy(cy + 1) - S.iy(cy), lines("y"), S.Y));
      const [x, y] = this.plot.eq.items[held.point.i].f();
      this.point({ ...held.point, x, y, px: S.X(x), py: S.Y(y) });
      this.redraw(true);
      this.on.rows?.(rows);
      return;
    }
    const [dx, dy] = [px - held.px, py - held.py];
    [held.px, held.py] = [px, py];
    if (held.edge) {
      this.zoom(Math.exp(held.edge == "x" ? -dx / 180 : dy / 180), undefined, undefined, held.edge);
      return;
    }
    this.point(null);
    this.el.classList.add("moving");
    this.pan(dx, dy);
  }

  #up(e) {
    const { held } = this;
    this.fingers?.delete(e.pointerId);
    if (this.fingers?.size) {
      [this.held.px, this.held.py] = this.fingers.values().next().value;
      return;
    }
    this.held = null;
    this.el.classList.remove("moving");
    if (held && !held.moved && e.type == "pointerup") {
      this.el.focus({ preventScroll: true });
      this.on.pick?.(held.now?.i ?? null, held.now, e);
    }
    this.redraw();
  }

  #key(e) {
    if (e.ctrlKey || e.altKey || e.metaKey || e.target != this.el) {
      return;
    }
    const go = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] }[e.key];
    if (go) {
      this.pan(...go);
    } else if (e.key == "+" || e.key == "=") {
      this.zoom(0.8);
    } else if (e.key == "-") {
      this.zoom(1.25);
    } else if (e.key == "0" || e.key == "Home") {
      this.home();
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }
}

/**
 * A slider: {el, set()}. change(v) while it moves, done() when it's let go.
 * It can run by itself, back and forth.
 */
export function slide(get, change, done = null) {
  let run = null;
  const s = get();
  const e = ends(s);
  const at = h("input", { type: "range", min: e.lo, max: e.hi, step: "any", value: s.value, "aria-label": s.name });
  const step = v => {
    const { lo, hi, step: d } = ends(get());
    const q = Number((Math.round((v - lo) / d) * d + lo).toPrecision(10));
    return Math.max(lo, Math.min(hi, Math.abs(q) < d / 1e6 ? 0 : q));
  };
  const stop = () => {
    if (run) {
      cancelAnimationFrame(run.id);
      run = null;
      play.classList.remove("on");
      done?.();
    }
  };
  at.addEventListener("input", () => {
    stop();
    change(step(Number(at.value)));
  });
  at.addEventListener("change", () => done?.());
  const play = button("play", `Let ${s.name} run`, () => {
    if (run) {
      stop();
      return;
    }
    const { lo, hi } = ends(get());
    let way = 1;
    let v = get().value >= hi ? lo : get().value;
    let last = performance.now();
    run = {};
    play.classList.add("on");
    const tick = now => {
      if (!el.isConnected) {
        stop();
        return;
      }
      v += (way * (hi - lo) * Math.min(100, now - last)) / 5000;
      last = now;
      if (v >= hi || v <= lo) {
        v = Math.max(lo, Math.min(hi, v));
        way = v >= hi ? -1 : 1;
      }
      at.value = v;
      change(step(v));
      run && (run.id = requestAnimationFrame(tick));
    };
    run.id = requestAnimationFrame(tick);
  });
  const el = h("div", { class: "slide" }, play, at);
  return { el, stop, set: () => {
    const q = ends(get());
    [at.min, at.max] = [q.lo, q.hi];
    at.value = get().value;
  } };
}
