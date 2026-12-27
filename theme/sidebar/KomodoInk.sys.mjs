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
export const SIZES = { pen: [1.6, 2.6, 4.6], hi: [10, 16, 26] };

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
export function cleanStrokes(list, widest = 80) {
  const num = a => Array.isArray(a) && a.every(Number.isFinite);
  return (Array.isArray(list) ? list : [])
    .filter(s => s && num(s.p) && s.p.length >= 2 && s.p.length % 2 == 0 && Number.isFinite(s.w))
    .map(s => ({
      id: newId(),
      t: s.t == "hi" ? "hi" : "pen",
      c: COLORS[s.c] ? s.c : 0,
      w: Math.max(0.3, Math.min(widest, s.w)),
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

/**
 * Marks on things: [{kind, key, n, was?, stale?, w, h, strokes}]
 * and on words: [{kind: "text", mode, col?, parts, strokes}], see below,
 * and on a PDF: [{kind: "pdf", page, mode, said: ["the words", ...], strokes}], see KomodoPdf.
 */
export const packMarks = marks => marks.map(m => ({ ...m, ...(m.parts ? { parts: m.parts.map(p => ({ ...p, boxes: p.boxes.map(b => b.map(r1)) })) } : {}), strokes: m.strokes.map(plain) }));

export const toJSON = marks =>
  `${JSON.stringify({ v: 1, about: "Ink drawn over the words, equations, pictures and tables in the note next to this file", marks: packMarks(marks) })}\n`;

export const fromJSON = text => cleanMarks(JSON.parse(text).marks);

/** Takes marks from a file or a web page's process, dropping anything that isn't one. */
export function cleanMarks(marks) {
  const all = Array.isArray(marks) ? marks : [];
  const words = all.filter(m => m?.kind == "text" && MODES.includes(m.mode) && Array.isArray(m.parts) && m.parts.length == ({ link: 2, page: 0 }[m.mode] ?? 1) &&
    m.parts.every(p => typeof p.key == "string" && Array.isArray(p.boxes) && p.boxes.length && p.boxes.every(b => Array.isArray(b) && b.length == 6 && b.every(Number.isFinite))))
    .map(m => ({
      kind: "text",
      mode: m.mode,
      col: Number(m.col) || 0,
      ...(m.right ? { right: true } : {}),
      parts: m.parts.map(p => ({ key: p.key, pre: String(p.pre ?? ""), post: String(p.post ?? ""), at: Number(p.at) || 0, boxes: p.boxes })),
      strokes: cleanStrokes(m.strokes),
    }));
  return all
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
    .concat(words, all.filter(m => m?.kind == "pdf" && Number.isInteger(m.page) && m.page > 0 && ["words", "block", "link", "pin", "page"].includes(m.mode)).map(m => ({
      kind: "pdf",
      page: m.page,
      mode: m.mode,
      said: (Array.isArray(m.said) ? m.said : []).slice(0, 2).map(t => String(t).slice(0, 2000)),
      strokes: cleanStrokes(m.strokes, 2000),
    })))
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

// ---- Ink on words ----
//
// A mark on words remembers where each word was when it was drawn. To show it
// again, every point goes along with its word. Nothing moved: exactly the same
// stroke. A word was added in between: the line stretches over it. The words
// wrapped: the line breaks where they do.
//
// mode: "words"  underline, circle, strike, highlight on one row
//       "block"  around several rows
//       "link"   from one place to another, both ends stay put (two parts)
//       "pin"    writing that hangs on to the nearest word
//       "side"   writing beside the text: keeps its distance from the column
// part: {key, pre, post, at, boxes}: the text, what's around it, and for each
// word [offset in key (-1: deleted), length, x, middle, width, height].

// "page" is for web pages: nothing to hold on to, so it stays at its height.
const MODES = ["words", "block", "link", "pin", "side", "page"];
const AROUND = 32;

/**
 * The words of a note without its Markdown, in order: [{from, to, norm, thing?}].
 * An equation, picture or table counts as one word.
 */
export function tokens(text, items) {
  const holes = [];
  const out = [];
  const hide = (a, b) => a < b && holes.push([a, b]);
  for (const i of items) {
    switch (i.type) {
      case "math":
      case "table":
      case "picture":
        out.push({ from: i.from, to: i.to, thing: i.ink ? "ink" : i.type, norm: i.type == "math" ? `$${i.tex.trim()}` : i.type == "table" ? "|" : `!${i.target}` });
        hide(i.from, i.to);
        break;
      case "fence":
        i.live && hide(i.from, i.to);
        break;
      case "props":
      case "comment":
      case "bullet":
      case "tick":
      case "rule":
        hide(i.from, i.to);
        break;
      case "wiki":
      case "link":
        hide(i.from, i.inner[0]);
        hide(i.inner[1], i.to);
        break;
      case "quote":
        i.call && hide(i.call.from, i.call.to);
        break;
      case "code":
      case "strong":
      case "em":
      case "strike":
      case "mark":
        hide(i.from, i.from + i.mark);
        hide(i.to - i.mark, i.to);
    }
  }
  let bare = "";
  for (const [a, b] of holes.sort((x, y) => x[0] - y[0])) {
    if (b > bare.length) {
      bare += text.slice(bare.length, Math.max(a, bare.length));
      bare += " ".repeat(b - bare.length);
    }
  }
  bare += text.slice(bare.length);
  for (const m of bare.matchAll(/\S+/g)) {
    const norm = normal(m[0]);
    norm && out.push({ from: m.index, to: m.index + m[0].length, norm });
  }
  return out.sort((a, b) => a.from - b.from);
}

export const normal = s => s.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();

/** Pairs the note's words with the ones on the rendered page: Map(i -> j). */
export function align(source, shown) {
  const map = new Map();
  let j = 0;
  for (let i = 0; i < source.length && j < shown.length; i++) {
    const last = Math.min(shown.length, j + 80);
    for (let k = j; k < last; k++) {
      // Skipping ahead takes two in a row, or "the" would run away with it.
      if (shown[k].norm == source[i].norm && (k == j || source[i].thing || !source[i + 1] || shown[k + 1]?.norm == source[i + 1].norm)) {
        map.set(i, k);
        j = k + 1;
        break;
      }
    }
  }
  return map;
}

/** Where the words of a part are now, from what's known about them. */
export function describe(text, spots, boxes) {
  const alive = spots.filter(Boolean);
  const from = Math.min(...alive.map(s => s[0]));
  const to = Math.max(...alive.map(s => s[1]));
  return {
    key: text.slice(from, to),
    pre: text.slice(Math.max(0, from - AROUND), from),
    post: text.slice(to, to + AROUND),
    at: from,
    boxes: boxes.map((b, i) => (spots[i] ? [spots[i][0] - from, spots[i][1] - spots[i][0], ...b.slice(2)] : [-1, 0, ...b.slice(2)])),
  };
}

/**
 * Finds a part's words in the note: [[from, to] or null, ...], or null if they
 * aren't there. fresh: the note may have been edited somewhere else since.
 */
export function locate({ key, pre, post, at, boxes }, text, fresh) {
  const place = from => boxes.map(b => (b[0] < 0 ? null : [from + b[0], from + b[0] + b[1]]));
  let best = -1;
  let top = -1;
  let count = 0;
  for (let i = text.indexOf(key); i >= 0 && key && count < 500; i = text.indexOf(key, i + 1)) {
    count++;
    let a = 0;
    while (a < pre.length && text[i - 1 - a] === pre[pre.length - 1 - a]) {
      a++;
    }
    let b = 0;
    while (b < post.length && text[i + key.length + b] === post[b]) {
      b++;
    }
    const score = a + b;
    if (score > top || (score == top && Math.abs(i - at) < Math.abs(best - at))) {
      best = i;
      top = score;
    }
  }
  const whole = pre.length + post.length;
  if (best >= 0 && (top >= Math.min(whole, fresh ? 5 : 12) || (count == 1 && key.length >= (fresh ? 4 : 16)))) {
    return place(best);
  }
  if (!fresh) {
    return null;
  }
  // The words themselves changed. What's before and after says where to look.
  const head = pre.slice(-14);
  const tail = post.slice(0, 14);
  const a = head.trim().length < 4 ? -1 : text.indexOf(head);
  const b = tail.trim().length < 4 ? -1 : text.indexOf(tail, Math.max(0, a + head.length));
  if (a < 0 && b < 0) {
    return null;
  }
  const from = a < 0 ? Math.max(0, b - key.length - 40) : a + head.length;
  const to = b < 0 ? Math.min(text.length, from + key.length + 40) : b;
  if (to <= from || to - from > key.length * 2 + 80) {
    return null;
  }
  let i = from;
  const out = boxes.map(box => {
    const word = box[0] < 0 ? "" : key.slice(box[0], box[0] + box[1]);
    const k = word ? text.indexOf(word, i) : -1;
    if (k < 0 || k + word.length > to) {
      return null;
    }
    i = k + word.length;
    return [k, i];
  });
  return out.some(Boolean) ? out : null;
}

/** Which row each box is on, numbered from the top. */
export function rowsOf(list) {
  const rows = [];
  return list.map(b => {
    if (!b) {
      return -1;
    }
    let i = rows.findIndex(r => Math.abs(r.y - b.y) < Math.max(4, Math.min(r.h, b.h) * 0.6));
    if (i < 0) {
      i = rows.push(b) - 1;
    }
    return i;
  });
}

const boxOf = b => ({ x: b[2], y: b[3], w: b[4], h: b[5] });
const union = list => ({
  x0: Math.min(...list.map(b => b.x)), x1: Math.max(...list.map(b => b.x + b.w)),
  y0: Math.min(...list.map(b => b.y - b.h / 2)), y1: Math.max(...list.map(b => b.y + b.h / 2)),
});
const span = (v, a0, a1, b0, b1) => (v <= a0 ? v + b0 - a0 : v >= a1 ? v + b1 - a1 : b0 + ((v - a0) * (b1 - b0)) / (a1 - a0));

/**
 * now: for each part, where its words are, [{x, y (middle), w, h} or null].
 * Returns {dx, dy} when the whole thing just moved, else {bend(stroke) -> strokes}.
 */
export function settle(mark, now, col) {
  if (mark.mode == "page") {
    return { dx: col - mark.col, dy: 0 };
  }
  const was = mark.parts.map(p => p.boxes.map(boxOf));
  const dead = mark.parts[0].boxes.map(b => b[0] < 0);
  const cur = now[0];
  const have = cur.map((b, i) => (b ? i : -1)).filter(i => i >= 0);
  if (!have.length || (mark.mode == "link" && !now[1][0])) {
    return null;
  }
  const at = have.map(i => ({ x: cur[i].x - was[0][i].x, y: cur[i].y - was[0][i].y }));
  if (mark.mode == "pin") {
    return { dx: at[0].x, dy: at[0].y };
  }
  if (mark.mode == "side") {
    return { dx: col - mark.col, dy: at[0].y };
  }
  const same = (a, b) => Math.abs(a.x - b.x) < 0.7 && Math.abs(a.y - b.y) < 0.7;
  if (mark.mode == "link") {
    const end = { x: now[1][0].x - was[1][0].x, y: now[1][0].y - was[1][0].y };
    if (same(at[0], end)) {
      return { dx: end.x, dy: end.y };
    }
    return { bend: s => {
      let len = 0;
      const far = [0];
      for (let i = 2; i < s.p.length; i += 2) {
        far.push((len += Math.hypot(s.p[i] - s.p[i - 2], s.p[i + 1] - s.p[i - 1])));
      }
      return [{ ...s, p: s.p.map((n, i) => {
        const k = len ? far[i >> 1] / len : 0;
        return i % 2 ? n + at[0].y + (end.y - at[0].y) * k : n + at[0].x + (end.x - at[0].x) * k;
      }) }];
    } };
  }
  if (have.length == cur.length && at.every(d => same(d, at[0]))) {
    return { dx: at[0].x, dy: at[0].y };
  }
  if (mark.mode == "block") {
    const a = union(have.map(i => was[0][i]));
    const b = union(have.map(i => cur[i]));
    return { bend: s => [{ ...s, p: s.p.map((n, i) => (i % 2 ? span(n, a.y0, a.y1, b.y0, b.y1) : span(n, a.x0, a.x1, b.x0, b.x1))) }] };
  }
  const row = rowsOf(cur);
  const last = was[0].length - 1;
  return { bend: s => {
    const runs = [];
    let run = null;
    let on = -1;
    for (let i = 0; i < s.p.length; i += 2) {
      const [x, y] = [s.p[i], s.p[i + 1]];
      // The word this point was over, under or next to.
      let k = 0;
      let near = Infinity;
      was[0].forEach((b, n) => {
        const d = Math.max(b.x - x, x - b.x - b.w, 0);
        if (d < near) {
          [near, k] = [d, n];
        }
      });
      if (dead[k] && k > 0 && k < last) {
        continue; // that word is gone, and its bit of ink with it
      }
      if (!cur[k]) {
        k = have.reduce((m, n) => (Math.abs(n - k) < Math.abs(m - k) ? n : m));
      }
      const d = at[have.indexOf(k)];
      if (!run || row[k] != on) {
        runs.push((run = { ...s, p: [], ...(s.f ? { f: [] } : {}) }));
        on = row[k];
      }
      run.p.push(x + d.x, y + d.y);
      run.f?.push(s.f[i / 2]);
    }
    return runs;
  } };
}

/**
 * What a stroke says about the words near it: {mode, parts: [[word, ...], ...]},
 * or null when it isn't about words.
 */
export function meaning(s, b, words) {
  const { p } = s;
  const [w, h] = [b.x1 - b.x0, b.y1 - b.y0];
  const reach = Math.hypot(p.at(-2) - p[0], p.at(-1) - p[1]);
  const loop = reach < (w + h) * 0.35;
  const cut = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
  const text = words.filter(o => !o.thing || o.thing == "math");
  if (s.t == "hi") {
    const hit = text.filter(o => {
      for (let i = 0; i < p.length; i += 2) {
        if (p[i] >= o.x - 1 && p[i] <= o.x + o.w + 1 && Math.abs(p[i + 1] - o.y) < o.h / 2 + 2) {
          return true;
        }
      }
      return false;
    });
    return hit.length ? shape(hit) : null;
  }
  // Under or through the words of one row.
  if (w >= 16 && h <= 16 && h <= Math.max(11, w * 0.08) && !(loop && h > 11)) {
    const y = (b.y0 + b.y1) / 2;
    const row = text.filter(o => y >= o.y - o.h / 2 && y <= o.y + o.h / 2 + 7 && (cut(b.x0, b.x1, o.x, o.x + o.w) > o.w * 0.35 || cut(b.x0, b.x1, o.x, o.x + o.w) > w * 0.35));
    const rows = rowsOf(row);
    const best = row.filter((_, i) => rows[i] == rows[0]);
    if (best.length) {
      return { mode: "words", parts: [best] };
    }
  }
  // An arrow or a line from one place to another.
  // It may start from a circle around the word instead of the word itself.
  const gap = (o, x, y) => Math.hypot(Math.max(o.x - x, x - o.x - o.w, 0), Math.max(Math.abs(y - o.y) - o.h / 2, 0));
  const end = (x, y) => words.filter(o => gap(o, x, y) < 15).sort((m, n) => gap(m, x, y) - gap(n, x, y) || Math.abs(x - m.x - m.w / 2) - Math.abs(x - n.x - n.w / 2))[0];
  const [a, z] = [end(p[0], p[1]), end(p.at(-2), p.at(-1))];
  // Around, or scratched out: it covers whole words.
  const over = words.filter(o => cut(b.x0, b.x1, o.x, o.x + o.w) > o.w * 0.6 && o.y > b.y0 && o.y < b.y1 && h > o.h * 0.55);
  if (a && z && a != z && reach > 45 && !loop && (Math.abs(a.y - z.y) > Math.max(a.h, z.h) * 0.6 || h > 26)) {
    return { mode: "link", parts: [[a], [z]] };
  }
  if (over.length && (loop || rowsOf(over).every(n => !n))) {
    return shape(over);
  }
  return null;
}

function shape(words) {
  return { mode: rowsOf(words).some(Boolean) ? "block" : "words", parts: [words] };
}
