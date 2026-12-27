/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The arithmetic behind charts: curve fits, control limits and distributions. Nothing here draws. */

// ---- Formulas people type ----

const FN = {
  exp: Math.exp, ln: Math.log, log: Math.log10, log10: Math.log10, log2: Math.log2, sqrt: Math.sqrt, abs: Math.abs,
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
  erf,
};
const CONST = { pi: Math.PI, e: Math.E };

/** erf to about 1e-15: its series near zero, a continued fraction further out. */
export function erf(x) {
  const a = Math.abs(x);
  if (a > 6) {
    return Math.sign(x);
  }
  if (a < 2.5) {
    let term = a;
    let sum = a;
    for (let n = 1; n < 100 && Math.abs(term) > 1e-17 * Math.abs(sum); n++) {
      term *= (-a * a) / n;
      sum += term / (2 * n + 1);
    }
    return (Math.sign(x) * 2 * sum) / Math.sqrt(Math.PI);
  }
  let f = 0;
  for (let n = 60; n > 0; n--) {
    f = n / 2 / (a + f);
  }
  return Math.sign(x) * (1 - Math.exp(-a * a) / (a + f) / Math.sqrt(Math.PI));
}

/**
 * Reads a formula in x, like a*exp(-x/tau) + c. Any other name is something to
 * find. "2x", "a x" and "a(x+1)" multiply. Returns {names, value(x, p), tree}.
 */
export function formula(text) {
  const src = text.replace(/^\s*(?:y|f\s*\(\s*x\s*\))\s*=/i, "").replace(/\*\*/g, "^").replace(/[·×]/g, "*").replace(/−/g, "-");
  const toks = [];
  const re = /\s*(?:(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)|([A-Za-z\u0370-\u03FF][A-Za-z0-9_\u0370-\u03FF]*)|([-+*/^()]))/giy;
  while (re.lastIndex < src.trimEnd().length) {
    const at = re.lastIndex;
    const m = re.exec(src);
    if (!m) {
      throw new Error(`I can't read “${src.slice(at).trim()[0]}” in that equation.`);
    }
    toks.push(m[1] ? { n: Number(m[1]) } : m[2] ? { id: m[2] } : { op: m[3] });
  }
  if (!toks.length) {
    throw new Error("Type an equation, like a*exp(-x/b) + c");
  }
  const names = [];
  let i = 0;
  const is = op => toks[i]?.op == op;
  const sum = () => {
    let a = product();
    while (is("+") || is("-")) {
      a = { op: toks[i++].op, a, b: product() };
    }
    return a;
  };
  const product = () => {
    let a = sign();
    for (;;) {
      if (is("*") || is("/")) {
        a = { op: toks[i++].op, a, b: sign() };
      } else if (toks[i] && (toks[i].id || toks[i].n !== undefined || is("("))) {
        a = { op: "*", a, b: power() }; // 2x
      } else {
        return a;
      }
    }
  };
  const sign = () => {
    if (is("-")) {
      i++;
      return { op: "neg", a: sign() };
    }
    is("+") && i++;
    return power();
  };
  const power = () => {
    const a = atom();
    if (is("^")) {
      i++;
      return { op: "^", a, b: sign() };
    }
    return a;
  };
  const atom = () => {
    const t = toks[i++];
    if (!t) {
      throw new Error("That equation stops too early.");
    }
    if (t.n !== undefined) {
      return { num: t.n };
    }
    if (t.op == "(") {
      const a = sum();
      if (!is(")")) {
        throw new Error("A bracket isn't closed in that equation.");
      }
      i++;
      return a;
    }
    if (!t.id) {
      throw new Error(`“${t.op}” is in an odd place in that equation.`);
    }
    if (FN[t.id.toLowerCase()] && is("(")) {
      i++;
      const a = sum();
      if (!is(")")) {
        throw new Error("A bracket isn't closed in that equation.");
      }
      i++;
      return { fn: t.id.toLowerCase(), a };
    }
    if (t.id == "x" || t.id == "X") {
      return { x: true };
    }
    if (t.id in CONST) {
      return { num: CONST[t.id], name: t.id };
    }
    if (is("(") && t.id.length > 2 && !/_|\d/.test(t.id) && !/^(alpha|beta|gamma|delta|epsilon|zeta|eta|theta|kappa|lambda|rho|sigma|tau|phi|chi|psi|omega)$/i.test(t.id)) {
      throw new Error(`I don't know “${t.id}(…)”. What works: ${Object.keys(FN).join(", ")}.`);
    }
    names.includes(t.id) || names.push(t.id);
    return { p: names.indexOf(t.id), name: t.id };
  };
  const tree = sum();
  if (i < toks.length) {
    throw new Error(`“${toks[i].op ?? toks[i].id ?? toks[i].n}” is in an odd place in that equation.`);
  }
  if (!uses(tree)) {
    throw new Error("The equation needs an x in it.");
  }
  if (!names.length) {
    throw new Error("There's nothing to find in that equation. Use letters for the unknowns, like a*x + b");
  }
  if (names.length > 10) {
    throw new Error("That's more than 10 unknowns, too many to find reliably.");
  }
  return { names, tree, value: compile(tree) };
}

const uses = t => !!t && (t.x || uses(t.a) || uses(t.b));

function compile(t) {
  if (t.x) {
    return x => x;
  }
  if (t.num !== undefined) {
    return () => t.num;
  }
  if (t.p !== undefined) {
    return (_, p) => p[t.p];
  }
  const a = compile(t.a);
  if (t.fn) {
    const f = FN[t.fn];
    return (x, p) => f(a(x, p));
  }
  if (t.op == "neg") {
    return (x, p) => -a(x, p);
  }
  const b = compile(t.b);
  switch (t.op) {
    case "+": return (x, p) => a(x, p) + b(x, p);
    case "-": return (x, p) => a(x, p) - b(x, p);
    case "*": return (x, p) => a(x, p) * b(x, p);
    case "/": return (x, p) => a(x, p) / b(x, p);
    default: return (x, p) => Math.pow(a(x, p), b(x, p));
  }
}

/** A number with so many digits: 0.0312, 41.2, 1.3e-9 as [1.3, -9]. */
export function digits(v, n = 4) {
  if (!Number.isFinite(v) || v == 0) {
    return [String(v), 0];
  }
  const e = Math.floor(Math.log10(Math.abs(Number(v.toPrecision(n)))));
  if (e >= 6 || e < -3) {
    return [String(Number((v / 10 ** e).toPrecision(n))), e];
  }
  return [String(Number(v.toPrecision(n))), 0];
}
const UP = { "-": "⁻", 0: "⁰", 1: "¹", 2: "²", 3: "³", 4: "⁴", 5: "⁵", 6: "⁶", 7: "⁷", 8: "⁸", 9: "⁹" };
const up = s => [...String(s)].map(c => UP[c] ?? c).join("");
export const number = (v, n = 4) => {
  const [m, e] = digits(v, n);
  return (e ? `${m}×10${up(e)}` : m).replace(/^-/, "−");
};
const texNumber = (v, n) => {
  const [m, e] = digits(v, n);
  return e ? `${m} \\times 10^{${e}}` : m;
};

/** A formula as LaTeX or plain text, with letters or with the numbers found. */
export function write(tree, { p = null, tex = true, n = 4 } = {}) {
  const GREEK = /^(alpha|beta|gamma|delta|epsilon|zeta|eta|theta|kappa|lambda|mu|nu|xi|rho|sigma|tau|phi|chi|psi|omega)(?=_|\d|$)/i;
  const name = s => {
    if (!tex) {
      return s;
    }
    const m = /^([^_\d]+)_?(.*)$/.exec(s);
    const head = GREEK.test(m[1]) ? `\\${m[1]}` : m[1].length > 1 ? `\\mathrm{${m[1]}}` : m[1];
    return m[2] ? `${head}_{${m[2]}}` : head;
  };
  const wrap = s => (tex ? `\\left(${s}\\right)` : `(${s})`);
  // Returns [text, how tightly it holds together, starts with a minus]
  let slim = 0; // up in an exponent, a slash reads better than a tiny fraction
  const go = t => {
    if (t.x) {
      return ["x", 9];
    }
    if (t.num !== undefined || (t.p !== undefined && p)) {
      const v = t.p !== undefined ? p[t.p] : t.num;
      if (t.name && t.p === undefined) {
        return [t.name == "pi" ? (tex ? "\\pi" : "π") : "e", 9];
      }
      const s = tex ? texNumber(v, n) : number(v, n);
      return [s, digits(v, n)[1] ? 2 : 9, v < 0];
    }
    if (t.p !== undefined) {
      return [name(t.name), 9];
    }
    if (t.fn == "exp") {
      slim++;
      const [a] = go(t.a);
      slim--;
      return [tex ? `e^{${a}}` : `e^(${a})`, 3];
    }
    if (t.fn) {
      const [a] = go(t.a);
      return [tex ? (t.fn == "sqrt" ? `\\sqrt{${a}}` : t.fn == "abs" ? `\\left|${a}\\right|` : `${/^(log10|log2|erf|asin|acos|atan)$/.test(t.fn) ? `\\operatorname{${t.fn}}` : `\\${t.fn}`}${wrap(a)}`) : `${t.fn}(${a})`, 4];
    }
    const [a, ka, ma] = go(t.a);
    if (t.op == "neg") {
      if (ma) {
        return [a.replace(/^[-−]/, ""), ka];
      }
      return [`${tex ? "-" : "−"}${ka < 2 ? wrap(a) : a}`, 1.5, true];
    }
    const [b, kb, mb] = go(t.b);
    if (t.op == "+" || t.op == "-") {
      // Adding a negative number reads better as taking it away.
      const flip = mb;
      const bb = flip ? b.replace(/^[-−]/, "") : b;
      const minus = (t.op == "-") != !!flip;
      return [`${a} ${minus ? (tex ? "-" : "−") : "+"} ${t.op == "-" && !flip && kb < 2 ? wrap(bb) : bb}`, 1, ma];
    }
    if (t.op == "*") {
      const l = ka < 1.5 ? wrap(a) : a;
      const r = kb < 2 || mb ? wrap(b) : b;
      return [`${l}${tex ? (/\d$/.test(l) && /^\d/.test(r) ? " \\cdot " : " \\, ") : "·"}${r}`, 2, ma];
    }
    if (t.op == "/") {
      return tex && !slim ? [`\\frac{${a}}{${b}}`, 3] : [`${ka < 1.5 ? wrap(a) : a}/${kb < 3 || mb ? wrap(b) : b}`, 2, ma];
    }
    const base = ka < 9 || ma ? wrap(a) : a;
    return tex ? [`${base}^{${b}}`, 4] : [/^[-−]?\d+$/.test(b) ? `${base}${up(b.replace("−", "-"))}` : `${base}^${kb < 9 || mb ? wrap(b) : b}`, 4];
  };
  return go(tree)[0];
}

// ---- Least squares ----

/** Solves the normal way, by orthogonal steps, so columns of very different size do no harm. Returns {p, inv}. */
function solve(A, y) {
  const m = A.length;
  const n = A[0].length;
  const size = Array.from({ length: n }, (_, j) => Math.sqrt(A.reduce((s, r) => s + r[j] * r[j], 0)) || 1);
  const R = A.map(r => r.map((v, j) => v / size[j]));
  const b = y.slice();
  for (let k = 0; k < n; k++) {
    let len = 0;
    for (let i = k; i < m; i++) {
      len = Math.hypot(len, R[i][k]);
    }
    if (len < 1e-12) {
      return null;
    }
    const s = R[k][k] > 0 ? -len : len;
    const v0 = R[k][k] - s;
    const v = [v0];
    for (let i = k + 1; i < m; i++) {
      v.push(R[i][k]);
    }
    const vv = v.reduce((q, u) => q + u * u, 0);
    for (let j = k; j < n; j++) {
      let d = 0;
      for (let i = k; i < m; i++) {
        d += v[i - k] * R[i][j];
      }
      d = (2 * d) / vv;
      for (let i = k; i < m; i++) {
        R[i][j] -= d * v[i - k];
      }
    }
    let d = 0;
    for (let i = k; i < m; i++) {
      d += v[i - k] * b[i];
    }
    d = (2 * d) / vv;
    for (let i = k; i < m; i++) {
      b[i] -= d * v[i - k];
    }
    if (Math.abs(R[k][k]) < 1e-11) {
      return null;
    }
  }
  const back = c => {
    const p = Array(n).fill(0);
    for (let i = n - 1; i >= 0; i--) {
      let s = c[i];
      for (let j = i + 1; j < n; j++) {
        s -= R[i][j] * p[j];
      }
      p[i] = s / R[i][i];
    }
    return p;
  };
  const Ri = Array.from({ length: n }, (_, j) => back(Array.from({ length: n }, (__, i) => (i == j ? 1 : 0)))); // Ri[j] is column j
  const inv = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => Ri.reduce((s, c) => s + c[i] * c[j], 0) / size[i] / size[j]));
  return { p: back(b).map((v, j) => v / size[j]), inv };
}

const parts = (f, x, p) => p.map((v, j) => {
  const h = 6e-6 * Math.max(Math.abs(v), 1e-8);
  const [a, b] = [p.slice(), p.slice()];
  a[j] += h;
  b[j] -= h;
  return (f(x, a) - f(x, b)) / (a[j] - b[j]);
});

/** Levenberg-Marquardt from one starting point. */
function climb(f, X, Y, W, start, rounds = 200) {
  const cost = p => {
    let s = 0;
    for (let i = 0; i < X.length; i++) {
      s += (W[i] * (Y[i] - f(X[i], p))) ** 2;
    }
    return Number.isFinite(s) ? s : Infinity;
  };
  let p = start.slice();
  let c = cost(p);
  if (c == Infinity) {
    return null;
  }
  let damp = 1e-3;
  for (let k = 0; k < rounds; k++) {
    const J = X.map((x, i) => parts(f, x, p).map(v => v * W[i]));
    if (J.some(r => r.some(v => !Number.isFinite(v)))) {
      return null;
    }
    const r = X.map((x, i) => W[i] * (Y[i] - f(x, p)));
    const n = p.length;
    const D = Array.from({ length: n }, (_, j) => Math.sqrt(J.reduce((s, q) => s + q[j] * q[j], 0)) || 1e-8);
    let better = false;
    for (let t = 0; t < 12 && !better; t++) {
      const A = [...J, ...D.map((d, j) => D.map((_, i) => (i == j ? d * Math.sqrt(damp) : 0)))];
      const s = solve(A, [...r, ...Array(n).fill(0)]);
      const q = s && p.map((v, j) => v + s.p[j]);
      const cq = q ? cost(q) : Infinity;
      if (cq < c) {
        better = true;
        const done = c - cq <= 1e-14 * c && s.p.every((d, j) => Math.abs(d) <= 1e-9 * (Math.abs(p[j]) + 1e-12));
        [p, c] = [q, cq];
        damp = Math.max(damp / 9, 1e-14);
        if (done) {
          return { p, c };
        }
      } else {
        damp *= 7;
      }
    }
    if (!better) {
      break;
    }
  }
  return { p, c };
}

const min = a => a.reduce((m, v) => (v < m ? v : m), Infinity);
const max = a => a.reduce((m, v) => (v > m ? v : m), -Infinity);
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const sorted = a => Float64Array.from(a).sort();

/** The curves to pick from. start: good guesses from the data. */
export const MODELS = {
  line: { label: "Straight line", text: "a*x + b", power: 1 },
  zero: { label: "Line through zero", text: "a*x", power: 1, zero: true },
  quadratic: { label: "Quadratic", text: "a*x^2 + b*x + c", power: 2 },
  cubic: { label: "Cubic", text: "a*x^3 + b*x^2 + c*x + d", power: 3 },
  exponential: { label: "Exponential", text: "a*exp(b*x)", start: (X, Y) => grow(X, Y, 0) },
  decay: { label: "Exponential, leveling off", text: "a*exp(-x/tau) + c", start: (X, Y) => {
    const [lo, hi] = [min(Y), max(Y)];
    const w = max(X) - min(X) || 1;
    const falling = Y[X.indexOf(min(X))] > Y[X.indexOf(max(X))];
    return [3, 1, 10, -3].flatMap(k => [[falling ? hi - lo : lo - hi, w / k, falling ? lo : hi], [falling ? hi - lo : hi - lo, w / k, lo]]);
  } },
  power: { label: "Power law", text: "a*x^b", positive: "x", start: (X, Y) => {
    const ok = X.map((x, i) => [Math.log(x), Math.log(Math.abs(Y[i]))]).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
    const s = ok.length > 1 && solve(ok.map(([a]) => [a, 1]), ok.map(q => q[1]));
    return [...(s ? [[Math.sign(mean(Y)) * Math.exp(s.p[1]), s.p[0]]] : []), [mean(Y), 1], [mean(Y), 0.5]];
  } },
  logarithm: { label: "Logarithm", text: "a*ln(x) + b", positive: "x", basis: x => [Math.log(x), 1] },
  logistic: { label: "S-curve", text: "c + a/(1 + exp(-k*(x - m)))", order: ["c", "a", "k", "m"], start: (X, Y) => {
    const [lo, hi] = [min(Y), max(Y)];
    const w = max(X) - min(X) || 1;
    const m = X.reduce((a, x, i) => (Math.abs(Y[i] - (lo + hi) / 2) < Math.abs(Y[a] - (lo + hi) / 2) ? i : a), 0);
    return [4, 10, 30, -4, -10, -30].map(k => [lo, hi - lo, k / w, X[m]]);
  } },
  gaussian: { label: "Peak (Gaussian)", text: "a*exp(-(x - m)^2/(2*s^2)) + c", start: (X, Y) => {
    const s = sorted(Y);
    const base = s[Math.floor(s.length * 0.2)];
    const w = max(X) - min(X) || 1;
    const top = Y.indexOf(max(Y));
    const low = Y.indexOf(min(Y));
    return [4, 10, 30].flatMap(k => [[Y[top] - base, X[top], w / k, base], [Y[low] - s[Math.floor(s.length * 0.8)], X[low], w / k, s[Math.floor(s.length * 0.8)]]]);
  } },
};

function grow(X, Y) {
  const side = Math.sign(mean(Y)) || 1;
  const ok = X.map((x, i) => [x, Math.log(side * Y[i]), Math.abs(Y[i])]).filter(q => Number.isFinite(q[1]));
  const s = ok.length > 1 && solve(ok.map(([a, , w]) => [w, a * w]), ok.map(q => q[1] * q[2]));
  const w = max(X) - min(X) || 1;
  return [...(s ? [[side * Math.exp(s.p[0]), s.p[1]]] : []), [mean(Y), 1 / w], [mean(Y), -1 / w]];
}

/** Starting points for an equation nobody has seen before. */
function guesses(names, X, Y, given) {
  const span = max(X) - min(X) || 1;
  const tall = max(Y) - min(Y) || Math.abs(Y[0]) || 1;
  const pool = [1, tall, mean(Y), span, 1 / span, mean(X), min(Y), max(Y), tall / span, 0.5, 2, 3 / span, span / 3, 0.1, 10].filter(v => Number.isFinite(v) && v);
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const out = [names.map(() => 1), names.map((_, i) => pool[(i + 1) % pool.length])];
  for (let k = 0; k < 120; k++) {
    out.push(names.map(() => pool[Math.floor(rnd() * pool.length)] * (rnd() < 0.25 ? -1 : 1) * 10 ** ((rnd() - 0.5) * (k > 60 ? 3 : 1))));
  }
  return out.map(p => p.map((v, i) => given[names[i]] ?? v));
}

/**
 * Fits a curve. X, Y: numbers. sd: how unsure each Y is, or null.
 * what: a name from MODELS, an equation, or {names, value(x, p)}. start: {name: value}.
 * Returns {names, p, show (digits), se, low, high, r2, rmse, n, df, tree, at(x), band(x)}.
 */
export function fit(what, X, Y, { sd = null, start = {} } = {}) {
  const model = MODELS[what];
  const f = what.value ? what : formula(model?.text ?? what);
  const k = f.names.length;
  const ok = X.map((x, i) => i).filter(i => Number.isFinite(X[i]) && Number.isFinite(Y[i]) && (!sd || sd[i] > 0));
  if (model?.positive && ok.some(i => X[i] <= 0)) {
    throw new Error(`${model.label} needs every x above zero.`);
  }
  [X, Y] = [ok.map(i => X[i]), ok.map(i => Y[i])];
  const W = ok.map(i => (sd ? 1 / sd[i] : 1));
  if (new Set(X).size < k) {
    throw new Error(`This curve needs points at ${k} or more different places, and there ${new Set(X).size == 1 ? "is" : "are"} ${new Set(X).size}.`);
  }
  let p;
  let inv;
  if (model?.power) {
    // Worked out around the middle, where the powers of x don't drown each other.
    const m = model.zero ? 0 : mean(X);
    const s = Math.max(...X.map(x => Math.abs(x - m))) || 1;
    const pows = Array.from({ length: k }, (_, j) => model.power - j);
    const q = solve(X.map((x, i) => pows.map(e => W[i] * ((x - m) / s) ** e)), Y.map((y, i) => y * W[i]));
    if (!q) {
      throw new Error("These points don't pin that curve down.");
    }
    const choose = (n, r) => (r ? (choose(n, r - 1) * (n - r + 1)) / r : 1);
    // ((x-m)/s)^e written out in powers of x
    const T = pows.map(to => pows.map(e => (to > e ? 0 : (choose(e, to) * (-m) ** (e - to)) / s ** e)));
    p = T.map(r => r.reduce((a, t, j) => a + t * q.p[j], 0));
    inv = T.map(r => T.map(c => r.reduce((a, t, i) => a + t * q.inv[i].reduce((b, v, j) => b + v * c[j], 0), 0)));
    inv.around = x => pows.map(e => ((x - m) / s) ** e);
    inv.core = q.inv;
  } else if (model?.basis) {
    const q = solve(X.map((x, i) => model.basis(x).map(v => v * W[i])), Y.map((y, i) => y * W[i]));
    [p, inv] = [q.p, q.inv];
  } else {
    const given = Object.fromEntries(Object.entries(start).filter(([n, v]) => f.names.includes(n) && Number.isFinite(v)));
    let from = model ? model.start(X, Y).map(a => (model.order ? f.names.map(n => a[model.order.indexOf(n)]) : a)) : guesses(f.names, X, Y, given);
    if (model && Object.keys(given).length) {
      from = [from[0].map((v, i) => given[f.names[i]] ?? v), ...from];
    }
    // A quick look from everywhere, on some of the points if there are many.
    const step = Math.max(1, Math.floor(X.length / 150));
    const some = X.map((_, i) => i).filter(i => i % step == 0);
    const [x2, y2, w2] = step > 1 && some.length > k + 2 ? [some.map(i => X[i]), some.map(i => Y[i]), some.map(i => W[i])] : [X, Y, W];
    const tried = from.map(a => climb(f.value, x2, y2, w2, a, 25)).filter(Boolean).sort((a, b) => a.c - b.c);
    const close = tried.slice(0, 8).map(t => climb(f.value, x2, y2, w2, t.p, 400)).filter(Boolean).sort((a, b) => a.c - b.c);
    // With even spacing a fast wave can hit every point as well as a slow one. The calmest curve wins.
    const [x0, x1] = [min(X), max(X)];
    const restless = q => {
      let s = 0;
      let last = f.value(x0, q);
      for (let i = 1; i <= 997; i++) {
        const v = f.value(x0 + ((x1 - x0) * i) / 997, q);
        s += Math.abs(v - last);
        last = v;
      }
      return Number.isFinite(s) ? s : Infinity;
    };
    const same = close.filter(q => q.c <= close[0].c * (1 + 1e-6)).map(q => [restless(q.p), q]).sort((a, b) => a[0] - b[0]);
    const best = same.length ? (x2 == X ? same[0][1] : climb(f.value, X, Y, W, same[0][1].p, 400)) : null;
    if (!best) {
      throw new Error(model ? "I couldn't find a curve like that through these points." : "I couldn't make that equation fit. Giving starting values helps, like a=1, b=20");
    }
    p = best.p;
    // The same curve can come out with a minus on a width.
    const wide = what == "gaussian" ? f.names.indexOf("s") : -1;
    wide >= 0 && (p[wide] = Math.abs(p[wide]));
    if (what == "logistic" && p[f.names.indexOf("k")] < 0) {
      const [c, a, k] = ["c", "a", "k"].map(q => f.names.indexOf(q)); // the same curve, seen from the other side
      [p[c], p[a], p[k]] = [p[c] + p[a], -p[a], -p[k]];
    }
    const q = solve(X.map((x, i) => parts(f.value, x, p).map(v => v * W[i])), Y.map(() => 0));
    inv = q?.inv ?? null;
  }
  const at = x => f.value(x, p);
  const df = X.length - k;
  const res = X.map((x, i) => Y[i] - at(x));
  const chi = res.reduce((s, r, i) => s + (r * W[i]) ** 2, 0);
  const ww = W.map(w => w * w);
  const my = Y.reduce((s, y, i) => s + y * ww[i], 0) / ww.reduce((a, b) => a + b, 0);
  const all = model?.zero ? Y.reduce((s, y, i) => s + y * y * ww[i], 0) : Y.reduce((s, y, i) => s + (y - my) ** 2 * ww[i], 0);
  const v = df > 0 && inv ? chi / df : NaN;
  const se = p.map((_, i) => Math.sqrt(v * (inv?.[i][i] ?? NaN)));
  const t = df > 0 ? tFor(0.95, df) : NaN;
  // As many digits as it takes for the written equation to draw the same curve.
  const tall = max(Y) - min(Y);
  let show = 4;
  while (show < 12) {
    const q = p.map(a => Number(a.toPrecision(show)));
    if (X.every(x => Math.abs(f.value(x, q) - at(x)) <= tall * 0.004)) {
      break;
    }
    show++;
  }
  return {
    show, names: f.names, tree: f.tree, p, se, low: p.map((a, i) => a - t * se[i]), high: p.map((a, i) => a + t * se[i]),
    r2: all > 0 ? 1 - chi / all : NaN, rmse: Math.sqrt(res.reduce((s, r) => s + r * r, 0) / Math.max(1, df)), n: X.length, df, at,
    /** How far the 95% band around the curve reaches, up and down. */
    band: x => {
      const g = inv?.core ? inv.around(x) : model?.basis ? model.basis(x) : parts(f.value, x, p);
      const C = inv?.core ?? inv;
      return C ? t * Math.sqrt(Math.max(0, v * g.reduce((s, a, i) => s + a * g.reduce((q, b, j) => q + C[i][j] * b, 0), 0))) : NaN;
    },
  };
}

// ---- Distributions ----

function lnGamma(x) {
  const c = [676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  }
  x -= 1;
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(c.reduce((s, v, i) => s + v / (x + i + 1), 0.99999999999980993));
}

/** Regularized incomplete beta. */
function beta(x, a, b) {
  if (x <= 0 || x >= 1) {
    return x <= 0 ? 0 : 1;
  }
  if (x > (a + 1) / (a + b + 2)) {
    return 1 - beta(1 - x, b, a);
  }
  const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x)) / a;
  let [c, d] = [1, 1 / (1 - ((a + b) * x) / (a + 1))];
  let f = d;
  for (let m = 1; m < 300; m++) {
    let n = (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m));
    d = 1 / (1 + n * d);
    c = 1 + n / c;
    f *= c * d;
    n = (-(a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1));
    d = 1 / (1 + n * d);
    c = 1 + n / c;
    f *= c * d;
    if (Math.abs(c * d - 1) < 1e-15) {
      break;
    }
  }
  return front * f;
}

/** Student's t: how many standard errors hold this share, both sides together. */
export function tFor(share, df) {
  const out = t => beta(df / (df + t * t), df / 2, 0.5); // outside of ±t
  let [lo, hi] = [0, 2];
  while (out(hi) > 1 - share && hi < 1e6) {
    hi *= 2;
  }
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    out(mid) > 1 - share ? (lo = mid) : (hi = mid);
  }
  return (lo + hi) / 2;
}

/** n, mean, sd, quartiles and so on. Quartiles the way Excel and most programs do them. */
export function describe(values) {
  const s = sorted(values);
  const n = s.length;
  const q = f => {
    const i = (n - 1) * f;
    const a = Math.floor(i);
    return s[a] + (s[Math.min(n - 1, a + 1)] - s[a]) * (i - a);
  };
  const m = mean(Array.from(s));
  const sd = n > 1 ? Math.sqrt(s.reduce((t, v) => t + (v - m) ** 2, 0) / (n - 1)) : NaN;
  const [q1, median, q3] = [q(0.25), q(0.5), q(0.75)];
  const reach = 1.5 * (q3 - q1);
  return { n, mean: m, sd, se: sd / Math.sqrt(n), sum: m * n, min: s[0], max: s[n - 1], q1, median, q3,
    low: s.find(v => v >= q1 - reach), high: s.findLast(v => v <= q3 + reach) };
}

/** A round number close to v: 1, 2, 2.5 or 5 times a power of ten. */
export function round(v) {
  const e = 10 ** Math.floor(Math.log10(v));
  const f = v / e;
  return (f < 1.5 ? 1 : f < 2.25 ? 2 : f < 3.5 ? 2.5 : f < 7.5 ? 5 : 10) * e;
}

/** Bars of a histogram: {step, from, counts}. groups: arrays that share the same bars. */
export function bins(groups, want = 0) {
  const all = groups.flat();
  const d = describe(all);
  const span = d.max - d.min;
  if (!span) {
    const step = Math.abs(d.min) ? round(Math.abs(d.min) / 10) : 1;
    return { step, from: d.min - step / 2, counts: groups.map(g => [g.length]) };
  }
  const ideal = want > 0 ? span / want : Math.max((2 * (d.q3 - d.q1)) / Math.cbrt(d.n), span / 60) || span / Math.ceil(Math.log2(d.n) + 1);
  const step = want > 0 ? ideal : round(ideal);
  const from = want > 0 ? d.min : Math.floor(d.min / step + 1e-9) * step;
  const n = want > 0 ? want : Math.max(1, Math.floor((d.max - from) / step + 1e-9) + 1);
  return { step, from, counts: groups.map(g => {
    const c = Array(n).fill(0);
    g.forEach(v => c[Math.max(0, Math.min(n - 1, Math.floor((v - from) / step + 1e-9)))]++);
    return c;
  }) };
}

// ---- Control charts ----

export const c4 = n => Math.sqrt(2 / (n - 1)) * Math.exp(lnGamma(n / 2) - lnGamma((n - 1) / 2));

/**
 * One point per value: limits from how much neighbors differ (I-MR).
 * Returns {center, sigma, points: [{v, lo, hi, why}], second: {name, center, points}}.
 */
export function individuals(values) {
  if (values.length < 2) {
    throw new Error("A control chart needs at least 2 points.");
  }
  const center = mean(values);
  const moves = values.slice(1).map((v, i) => Math.abs(v - values[i]));
  const mr = mean(moves);
  const sigma = mr / 1.1283791670955126;
  const top = (1 + (3 * 0.8525024664274168) / 1.1283791670955126) * mr;
  return {
    center, sigma,
    points: rules(values.map(v => ({ v, lo: center - 3 * sigma, hi: center + 3 * sigma, s: sigma })), center),
    second: { name: "Moving range", center: mr, points: [null, ...moves.map(v => ({ v, lo: 0, hi: top, why: v > top * (1 + 1e-12) ? "Above the limit" : null }))] },
  };
}

/** One point per group of values: X-bar and S. Groups can differ in size. */
export function averages(groups) {
  const d = groups.map(describe);
  const many = d.filter(g => g.n > 1);
  if (groups.length < 2 || !many.length) {
    throw new Error("Groups need at least 2 groups, with 2 or more values in some of them.");
  }
  const N = d.reduce((s, g) => s + g.n, 0);
  const center = d.reduce((s, g) => s + g.sum, 0) / N;
  const h = g => c4(g.n) ** 2 / (1 - c4(g.n) ** 2);
  const sigma = many.reduce((s, g) => s + (h(g) * g.sd) / c4(g.n), 0) / many.reduce((s, g) => s + h(g), 0);
  const points = rules(d.map(g => ({ v: g.mean, n: g.n, lo: center - (3 * sigma) / Math.sqrt(g.n), hi: center + (3 * sigma) / Math.sqrt(g.n), s: sigma / Math.sqrt(g.n) })), center);
  const second = d.map(g => {
    if (g.n < 2) {
      return null;
    }
    const [c, w] = [c4(g.n) * sigma, 3 * sigma * Math.sqrt(1 - c4(g.n) ** 2)];
    const [lo, hi] = [Math.max(0, c - w), c + w];
    return { v: g.sd, mid: c, lo, hi, why: g.sd > hi ? "Above the limit" : g.sd < lo ? "Below the limit" : null };
  });
  return { center, sigma, points, second: { name: "Standard deviation", center: mean(second.filter(Boolean).map(p => p.mid)), points: second } };
}

/** The Western Electric rules: points that chance alone hardly explains. */
function rules(points, center) {
  const z = points.map(p => (p.s > 0 ? (p.v - center) / p.s : 0));
  points.forEach((p, i) => {
    const run = (n, need, far) => i >= n - 1 && [1, -1].some(side => z[i] * side > far && z.slice(i - n + 1, i + 1).filter(v => v * side > far).length >= need);
    p.why = Math.abs(z[i]) > 3 + 1e-9 ? "Outside the limits" : run(3, 2, 2) ? "2 of 3 points beyond 2 sigma, same side" : run(5, 4, 1) ? "4 of 5 points beyond 1 sigma, same side" : run(8, 8, 0) ? "8 points in a row on one side" : null;
  });
  return points;
}

/** How well a process fits between its limits. within: its short-term sigma. */
export function capability(values, lower, upper, within) {
  const { mean: m, sd } = describe(values);
  const has = v => v != null && Number.isFinite(v);
  const pair = s => {
    const sides = [...(has(upper) ? [(upper - m) / (3 * s)] : []), ...(has(lower) ? [(m - lower) / (3 * s)] : [])];
    return [has(lower) && has(upper) ? (upper - lower) / (6 * s) : null, Math.min(...sides)];
  };
  const [cp, cpk] = pair(within);
  const [pp, ppk] = pair(sd);
  return { cp, cpk, pp, ppk, out: values.filter(v => (has(lower) && v < lower) || (has(upper) && v > upper)).length };
}
