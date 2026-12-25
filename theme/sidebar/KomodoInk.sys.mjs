/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Ink, with nothing in here that knows about the browser or the editor: what a
 * stroke is, what it looks like, how it's written to a file, and which equation
 * a set of marks belongs to. An iPad web app could use this file as it is.
 *
 * A stroke is {id, t: "pen" | "hi", c: color number, w: width,
 *              p: [x, y, x, y, ...], f?: [pressure, ...]}.
 */

import { getStroke } from "./vendor/perfect-freehand.sys.mjs";

export const COLORS = [
  { name: "Ink", light: "#17262b", dark: "#e9f3f2" },
  { name: "Teal", light: "#0b7a72", dark: "#5ce0cf" },
  { name: "Orange", light: "#c04a06", dark: "#ff9f5a" },
  { name: "Blue", light: "#2259bd", dark: "#7db2ff" },
  { name: "Yellow", light: "#c79400", dark: "#ffd94a" },
];

let serial = 0;
export const newId = () => ++serial;
const r1 = n => Math.round(n * 10) / 10;

/** The shape of a stroke as an SVG path. Nothing is straightened or tidied. */
export function pathOf({ t, w, p, f }) {
  const pts = [];
  for (let i = 0; i < p.length; i += 2) {
    pts.push([p[i], p[i + 1], f ? f[i / 2] : 0.5]);
  }
  const edge = getStroke(pts, {
    size: w,
    thinning: f && t != "hi" ? 0.62 : 0,
    smoothing: 0.5,
    streamline: 0.12,
    simulatePressure: false,
    last: true,
  });
  if (!edge.length) {
    return "";
  }
  const mid = (a, b) => `${r1((a[0] + b[0]) / 2)} ${r1((a[1] + b[1]) / 2)}`;
  let d = `M${mid(edge.at(-1), edge[0])}`;
  edge.forEach((a, i) => {
    d += `Q${r1(a[0])} ${r1(a[1])} ${mid(a, edge[(i + 1) % edge.length])}`;
  });
  return `${d}Z`;
}

export function bounds(strokes) {
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const { w, p } of strokes) {
    for (let i = 0; i < p.length; i += 2) {
      b.x0 = Math.min(b.x0, p[i] - w / 2);
      b.x1 = Math.max(b.x1, p[i] + w / 2);
      b.y0 = Math.min(b.y0, p[i + 1] - w / 2);
      b.y1 = Math.max(b.y1, p[i + 1] + w / 2);
    }
  }
  return b;
}

/** Does a dab of the eraser at (x, y) touch this stroke? */
export function hits({ w, p }, x, y, r) {
  const far = (r + w / 2) ** 2;
  for (let i = 0; i < p.length; i += 2) {
    const ax = p[i], ay = p[i + 1];
    const bx = p[i + 2] ?? ax, by = p[i + 3] ?? ay;
    const dx = bx - ax, dy = by - ay;
    const u = dx || dy ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))) : 0;
    if ((x - ax - u * dx) ** 2 + (y - ay - u * dy) ** 2 <= far) {
      return true;
    }
  }
  return false;
}

const plain = s => ({ t: s.t, c: s.c, w: r1(s.w), p: s.p.map(r1), ...(s.f ? { f: s.f.map(n => Math.round(n * 100) / 100) } : {}) });

/** Takes strokes from a file, dropping anything that isn't one. */
export function cleanStrokes(list) {
  const num = a => Array.isArray(a) && a.every(Number.isFinite);
  return (Array.isArray(list) ? list : [])
    .filter(s => s && num(s.p) && s.p.length >= 2 && s.p.length % 2 == 0 && Number.isFinite(s.w))
    .map(s => ({
      id: newId(),
      t: s.t == "hi" ? "hi" : "pen",
      c: COLORS[s.c] ? s.c : 0,
      w: Math.max(0.3, Math.min(80, s.w)),
      p: s.p.slice(),
      ...(num(s.f) && s.f.length == s.p.length / 2 ? { f: s.f.slice() } : {}),
    }));
}

/** A drawing as an ordinary SVG that any program can show, strokes included. */
export function toSVG(strokes) {
  const b = bounds(strokes);
  const x = Math.floor(Math.min(0, b.x0 - 4));
  const y = Math.floor(Math.min(0, b.y0 - 4));
  const w = Math.ceil(Math.max(40, b.x1 + 8)) - x;
  const h = Math.ceil(Math.max(24, b.y1 + 8)) - y;
  const css = k => COLORS.map((c, i) => `.c${i}{fill:${c[k]}}`).join("");
  const draw = s => `<path class="c${s.c}"${s.t == "hi" ? ' opacity=".35"' : ""} d="${pathOf(s)}"/>`;
  const data = JSON.stringify({ v: 1, strokes: strokes.map(plain) });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${x} ${y} ${w} ${h}">
<style>${css("light")}@media(prefers-color-scheme:dark){${css("dark")}}</style>
<metadata id="komodo-ink">${data}</metadata>
${[...strokes.filter(s => s.t == "hi"), ...strokes.filter(s => s.t != "hi")].map(draw).join("\n")}
</svg>
`;
}

/** The strokes in one of our SVGs, or null if it's somebody else's picture. */
export function fromSVG(text) {
  const m = /<metadata id="komodo-ink">([\s\S]*?)<\/metadata>/.exec(text);
  try {
    return m ? cleanStrokes(JSON.parse(m[1]).strokes) : null;
  } catch {
    return null;
  }
}

/** Marks on things: [{kind, key, n, was?, stale?, w, h, strokes}]. */
export const toJSON = marks =>
  `${JSON.stringify({ v: 1, about: "Ink drawn over equations, pictures and tables in the note next to this file", marks: marks.map(m => ({ ...m, strokes: m.strokes.map(plain) })) })}\n`;

export function fromJSON(text) {
  const { marks } = JSON.parse(text);
  return (Array.isArray(marks) ? marks : [])
    .filter(m => m && ["math", "picture", "table"].includes(m.kind) && typeof m.key == "string")
    .map(m => ({
      kind: m.kind,
      key: m.key,
      n: Number.isInteger(m.n) ? m.n : 0,
      ...(typeof m.was == "string" ? { was: m.was } : {}),
      stale: !!m.stale,
      gone: !!m.gone,
      w: Number(m.w) || 1,
      h: Number(m.h) || 1,
      strokes: cleanStrokes(m.strokes),
    }))
    .filter(m => m.strokes.length);
}

/** What in a note can carry marks. items come from the editor's scan(). */
export function anchorsOf(items) {
  const seen = new Map();
  const out = [];
  for (const item of items) {
    const key = item.type == "math" ? item.tex.trim() : item.type == "table" ? item.text.trim() : item.type == "picture" && !item.ink ? item.target : null;
    if (key !== null) {
      const id = `${item.type} ${key}`;
      const n = seen.get(id) ?? 0;
      seen.set(id, n + 1);
      out.push({ kind: item.type, key, n, item });
    }
  }
  return out;
}

function alike(a, b) {
  let i = 0;
  while (i < a.length && a[i] == b[i]) {
    i++;
  }
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] == b[b.length - 1 - j]) {
    j++;
  }
  return (i + j) / Math.max(1, a.length, b.length);
}

/**
 * Works out which mark goes with which anchor, as {map: Map(anchor -> mark), changed}.
 *
 * known: Map(mark -> anchor) for things the editor watched change, so ink stays
 * with its equation however much of it is rewritten, and is flagged stale.
 * loose: also guess by likeness, for a note that changed while it wasn't open.
 * Ink whose equation was deleted waits for it to come back (undo, cut and paste)
 * and is never handed to a neighbor that happens to look similar.
 */
export function match(anchors, marks, known = null, loose = false) {
  const map = new Map();
  const left = new Set(marks);
  let changed = false;
  const take = (a, m) => {
    map.set(a, m);
    left.delete(m);
    if (m.key != a.key) {
      m.was ??= m.key;
      m.key = a.key;
      m.stale = true;
      changed = true;
    }
    if (m.was !== undefined && m.was == m.key) {
      delete m.was; // changed back: the ink fits again
      m.stale = false;
      changed = true;
    }
    if (m.gone || m.n != a.n) {
      m.gone = false;
      m.n = a.n;
      changed = true;
    }
  };
  for (const [m, a] of known ?? []) {
    left.has(m) && !map.has(a) && take(a, m);
  }
  for (const same of [(a, m) => a.n == m.n, () => true]) {
    for (const a of anchors) {
      const m = left.size && !map.has(a) && [...left].find(x => x.kind == a.kind && x.key == a.key && same(a, x));
      if (m) {
        take(a, m);
      }
    }
  }
  for (const m of [...left]) {
    let best = null;
    let score = 0.5;
    for (const a of loose && !m.gone && m.kind != "picture" ? anchors : []) {
      const s = !map.has(a) && a.kind == m.kind ? alike(a.key, m.key) : 0;
      if (s >= score) {
        best = a;
        score = s;
      }
    }
    if (best) {
      take(best, m);
    } else if (!m.gone) {
      m.gone = true;
      changed = true;
    }
  }
  return { map, changed };
}
