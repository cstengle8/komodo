/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The arithmetic behind the plotter. build() takes lines the way people type
 * them and works out what each one is:
 *
 *   y = a*sin(x) + 1        x^2 + y^2 = 9         y < x + 2
 *   a = 2 [0..5]            f(x) = x^2 {x > 0}    r = 1 + cos(theta)
 *   (cos(t), sin(2t))       P = (1, a)            b = [1, 2, 5]
 *
 * Typed text is never run as code: it's read into a tree, and the tree is put
 * together from small functions. Nothing here draws.
 */

import { digits, erf, number } from "./fits.mjs";

// ---- Functions ----

const G = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
function gamma(x) {
  if (Number.isInteger(x)) {
    if (x <= 0) {
      return NaN;
    }
    if (x < 171) {
      let f = 1;
      for (let i = 2; i < x; i++) {
        f *= i;
      }
      return f;
    }
  }
  if (x < 0.5) {
    return Math.PI / (Math.sin(Math.PI * x) * gamma(1 - x));
  }
  x -= 1;
  let a = G[0];
  for (let i = 1; i < 9; i++) {
    a += G[i] / (x + i);
  }
  const t = x + 7.5;
  return Math.sqrt(2 * Math.PI) * t ** (x / 2 + 0.25) * Math.exp(-t) * t ** (x / 2 + 0.25) * a;
}

/** Roots of negative numbers exist when the root is odd: (-8)^(1/3) is -2. */
function pow(a, b) {
  if (a >= 0 || Number.isInteger(b)) {
    return a ** b;
  }
  const n = Math.round(1 / b);
  if (Math.abs(n) % 2 == 1 && Math.abs(1 / b - n) < 1e-9) {
    return -((-a) ** b);
  }
  // m/3, m/5 and so on
  for (const q of [3, 5, 7, 9]) {
    const m = Math.round(b * q);
    if (Math.abs(b * q - m) < 1e-9) {
      return (m % 2 ? -1 : 1) * (-a) ** b;
    }
  }
  return NaN;
}

/** Without what every object has by itself, so “constructor” is just a name. */
const bare = o => Object.assign(Object.create(null), o);
const F1 = bare({
  sin: Math.sin, cos: Math.cos, tan: Math.tan, sec: x => 1 / Math.cos(x), csc: x => 1 / Math.sin(x), cot: x => 1 / Math.tan(x),
  asin: Math.asin, acos: Math.acos, atan: Math.atan, sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, asinh: Math.asinh, acosh: Math.acosh, atanh: Math.atanh,
  exp: Math.exp, ln: Math.log, log: Math.log10, log2: Math.log2, sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs,
  floor: Math.floor, ceil: Math.ceil, round: Math.round, sign: Math.sign, gamma, erf, erfc: x => (x > 2 ? 1 - erf(x) || Math.exp(-x * x) / (x * Math.sqrt(Math.PI)) : 1 - erf(x)),
  factorial: x => gamma(x + 1),
});
const FN = bare({
  min: Math.min, max: Math.max, mod: (a, b) => a - b * Math.floor(a / b), atan2: Math.atan2, hypot: Math.hypot, root: (x, n) => pow(x, 1 / n),
});
const ALIAS = bare({ arcsin: "asin", arccos: "acos", arctan: "atan", arsinh: "asinh", arcosh: "acosh", artanh: "atanh", arcsinh: "asinh", arccosh: "acosh", arctanh: "atanh", log10: "log", loge: "ln", sgn: "sign", ceiling: "ceil", integral: "int", integrate: "int", product: "prod" });
const TRIG = new Set(["sin", "cos", "tan", "sec", "csc", "cot"]);
const ARC = new Set(["asin", "acos", "atan"]);
const GREEK = { α: "alpha", β: "beta", γ: "gamma", δ: "delta", ε: "epsilon", ζ: "zeta", η: "eta", θ: "theta", κ: "kappa", λ: "lambda", μ: "mu", ν: "nu", ξ: "xi", π: "pi", ρ: "rho", σ: "sigma", τ: "tau", φ: "phi", χ: "chi", ψ: "psi", ω: "omega", Γ: "Gamma", Δ: "Delta", Θ: "Theta", Λ: "Lambda", Ξ: "Xi", Σ: "Sigma", Φ: "Phi", Ψ: "Psi", Ω: "Omega" };
const GREEKS = new Set(Object.values(GREEK));
const CONST = bare({ pi: Math.PI, e: Math.E, inf: Infinity, infinity: Infinity });
const VARS = bare({ x: 0, y: 1, t: 2, theta: 3 });
export const KNOWN = [...Object.keys(F1).filter(f => f != "factorial"), ...Object.keys(FN), "int", "sum", "prod"];
/** Names that can't be given to something of your own. */
const taken = n => n in CONST || n == "x" || n == "y" || F1[n] || FN[n] || ALIAS[n] || /^(int|sum|prod|d)$/.test(n);

// ---- LaTeX, as it's pasted from notes ----

/** Turns LaTeX into the way it's typed here. Plain text comes back as it was. */
export function fromTeX(s) {
  if (!/\\|[_^]\{/.test(s)) {
    return s;
  }
  let t = s.replace(/^\s*\$+|\$+\s*$/g, "").replace(/\\(?:left|right|big|Big|bigg|Bigg|displaystyle|tfrac(?=\d)|limits|nolimits)(?![a-zA-Z])\.?/g, "").replace(/\\[,;:! ]|\\q?quad|~|&/g, " ").replace(/\\\\/g, " ");
  const group = i => { // from an open brace to after its close: [inside, next]
    while (t[i] == " ") {
      i++;
    }
    if (t[i] == "\\") {
      const m = /^\\[a-zA-Z]+/.exec(t.slice(i));
      return m ? [m[0], i + m[0].length] : ["", i + 1];
    }
    if (t[i] != "{") {
      return [t[i] ?? "", i + 1];
    }
    let deep = 0;
    for (let j = i; j < t.length; j++) {
      deep += t[j] == "{" ? 1 : t[j] == "}" ? -1 : 0;
      if (!deep) {
        return [t.slice(i + 1, j), j + 1];
      }
    }
    throw new Error("A { isn't closed in that LaTeX.");
  };
  for (let m, n = 0; (m = /\\([dtc]?frac|sqrt|(?:mathrm|mathit|mathbf|operatorname|text|textrm|mathsf)\*?|log_)(?![a-zA-Z])/.exec(t)) && n < 200; n++) {
    let i = m.index + m[0].length;
    if (/frac/.test(m[1])) {
      const [a, j] = group(i);
      const [b, k] = group(j);
      t = `${t.slice(0, m.index)}((${a})/(${b}))${t.slice(k)}`;
    } else if (m[1] == "sqrt") {
      const r = /^\s*\[([^\]]*)\]/.exec(t.slice(i));
      const [a, j] = group(i + (r?.[0].length ?? 0));
      t = `${t.slice(0, m.index)}${r ? `root(${a}, ${r[1]})` : `sqrt(${a})`}${t.slice(j)}`;
    } else {
      const [a, j] = group(i);
      t = `${t.slice(0, m.index)} ${a.replace(/\s+/g, "")} ${t.slice(j)}`;
    }
  }
  t = t.replace(/_\{([^{}]*)\}/g, (_, a) => `_${a.replace(/[^\p{L}\p{N}]/gu, "")}`).replace(/\\(?:lvert|rvert|vert|mid)(?![a-zA-Z])/g, "|").replace(/\\(?:cdot|times|ast)(?![a-zA-Z])/g, "*").replace(/\\div(?![a-zA-Z])/g, "/").replace(/\\leq?(?![a-zA-Z])/g, "<=").replace(/\\geq?(?![a-zA-Z])/g, ">=").replace(/\\lt(?![a-zA-Z])/g, "<").replace(/\\gt(?![a-zA-Z])/g, ">").replace(/\\infty/g, "inf").replace(/\\[{}]/g, m => (m == "\\{" ? "\u0001" : "\u0002"));
  t = t.replace(/\\var(?=[a-z])/g, "\\").replace(/\\([a-zA-Z]+)/g, " $1 ").replace(/[{]/g, "(").replace(/[}]/g, ")").replace(/\u0001/g, "{").replace(/\u0002/g, "}");
  return t.replace(/(\p{L})\s+(_)/gu, "$1$2").replace(/\s+/g, " ").trim();
}

// ---- Reading ----

const TOKEN = /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\d+\.(?!\.)|\.\d+(?:[eE][+-]?\d+)?)|(d(?:\^(\d))?\s*\/\s*d\s*([A-Za-z\u0370-\u03FF]+)(?:\^\d)?)(?![A-Za-z_])|([A-Za-z\u0370-\u03FF]+(?:_[A-Za-z0-9\u0370-\u03FF]+|\d+)?)|(<=|>=|\.\.\.?|[-+*/^()[\]{},=<>:'|!]))/y;

function tokens(text) {
  const s = text.replace(/\*\*/g, "^").replace(/[·×∙⋅]/g, "*").replace(/÷/g, "/").replace(/[−–]/g, "-").replace(/≤/g, "<=").replace(/≥/g, ">=").replace(/…/g, "...").replace(/∞/g, " inf ").replace(/[′’]/g, "'").replace(/√/g, " sqrt ").replace(/([\u2070\u00b9\u00b2\u00b3\u2074-\u2079\u207b]+)/g, m => `^(${[...m].map(c => "⁰¹²³⁴⁵⁶⁷⁸⁹⁻".indexOf(c)).map(i => (i == 10 ? "-" : i)).join("")})`);
  const out = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < s.trimEnd().length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(s);
    if (!m) {
      throw new Error(`I can't read “${s.slice(at).trim()[0]}”.`);
    }
    out.push(m[1] ? { n: Number(m[1]) } : m[2] ? { diff: greek(m[4]), times: Number(m[3] ?? 1) } : m[5] ? { id: greek(m[5]) } : { op: m[6] });
  }
  return out;
}
const greek = s => s.replace(/[\u0370-\u03FF]/g, c => GREEK[c] ?? c);

const num = (v, name) => ({ k: "num", v, ...(name ? { name } : {}) });
const op = (o, a, b) => ({ k: "op", o, a, b });
const fn = (f, ...args) => ({ k: "fn", f, args });
const neg = a => ({ k: "neg", a });

class Reader {
  /** defs: Map(name -> definition). */
  constructor(toks, defs, slots) {
    this.t = toks;
    this.i = 0;
    this.defs = defs;
    this.slots = slots; // {n}: how many places for values there are so far
    this.scope = new Map();
    this.bars = 0;
    this.lost = new Set(); // names that nobody has set
    this.ends = false; // leave {conditions} at the very end for later
  }

  /** Is all that's left conditions, like {0 < x < 5}? */
  tail() {
    let deep = 0;
    for (let j = this.i; j < this.t.length; j++) {
      const o = this.t[j].op;
      if (!deep && o != "{") {
        return false;
      }
      deep += o == "{" ? 1 : o == "}" ? -1 : 0;
      if (o == ":") {
        return false;
      }
    }
    return !deep;
  }

  /** A list, a point, or whatever else there is. */
  first() {
    this.ends = true;
    if (this.is("[")) {
      return this.atom();
    }
    const at = this.i;
    const a = this.atom();
    if (a.k != "point") {
      [this.i, this.ends] = [at, false];
      return this.sum();
    }
    return a;
  }

  is(o, ahead = 0) {
    return this.t[this.i + ahead]?.op == o;
  }

  need(o, why) {
    if (!this.is(o)) {
      throw new Error(why ?? (o == ")" ? "A bracket isn't closed." : `There should be a “${o}” ${this.t[this.i] ? `before “${this.word()}”` : "at the end"}.`));
    }
    this.i++;
  }

  word(t = this.t[this.i]) {
    return t.op ?? t.id ?? (t.diff ? `d/d${t.diff}` : t.n);
  }

  end() {
    if (this.i < this.t.length) {
      throw new Error(this.is(")") || this.is("}") || this.is("]") ? `There's a “${this.word()}” too many.` : `“${this.word()}” is in an odd place.`);
    }
  }

  /** a, or a < b <= c: {k: "cond", parts: [[op, a, b], ...]} */
  relation() {
    const a = this.sum();
    const parts = [];
    let left = a;
    while (["<", ">", "<=", ">=", "="].some(o => this.is(o))) {
      const o = this.t[this.i++].op;
      const right = this.sum();
      parts.push([o, left, right]);
      left = right;
    }
    return parts.length ? { k: "cond", parts } : a;
  }

  sum() {
    let a = this.product();
    while (this.is("+") || this.is("-")) {
      const o = this.t[this.i++].op;
      a = op(o, a, this.product());
    }
    return a;
  }

  product() {
    let a = this.signed();
    for (;;) {
      if (this.is("*") || this.is("/")) {
        const o = this.t[this.i++].op;
        a = op(o, a, this.signed());
      } else if (this.starts()) {
        a = op("*", a, this.power()); // 2x
      } else {
        return a;
      }
    }
  }

  starts() {
    const t = this.t[this.i];
    return !!t && !(this.ends && t.op == "{" && this.tail()) && (t.id !== undefined || t.n !== undefined || !!t.diff || t.op == "(" || t.op == "{" || (t.op == "|" && !this.bars));
  }

  signed() {
    if (this.is("-")) {
      this.i++;
      return neg(this.signed());
    }
    this.is("+") && this.i++;
    return this.power();
  }

  power() {
    let a = this.atom();
    while (this.is("!")) {
      this.i++;
      a = fn("factorial", a);
    }
    if (this.is("^")) {
      this.i++;
      return op("^", a, this.signed());
    }
    return a;
  }

  /** What's behind a function without brackets: sin 2x, ln x. */
  loose() {
    let a = this.is("-") ? this.signed() : this.power();
    while (this.starts() && !(this.t[this.i].id && this.func(this.t[this.i].id)) && !this.t[this.i].diff && !this.is("{")) {
      a = op("*", a, this.power());
    }
    return a;
  }

  func(id) {
    const f = ALIAS[id] ?? id;
    return this.scope.has(id) || (this.defs.has(id) && !F1[f] && !FN[f]) ? null : F1[f] || FN[f] || /^(int|sum|prod|log_\w+)$/.test(f) ? f : null;
  }

  args() {
    this.need("(");
    const out = [];
    const { bars } = this;
    this.bars = 0;
    if (!this.is(")")) {
      do {
        out.push(this.sum());
      } while (this.is(",") && ++this.i);
    }
    this.need(")");
    this.bars = bars;
    return out;
  }

  atom() {
    const t = this.t[this.i++];
    if (!t) {
      throw new Error("It stops too early.");
    }
    if (t.n !== undefined) {
      return num(t.n);
    }
    if (t.diff) {
      const v = this.variable(t.diff);
      const body = this.product();
      return { k: "diff", v, name: t.diff, times: t.times, a: body };
    }
    if (t.op == "(") {
      const { bars } = this;
      this.bars = 0;
      const a = this.sum();
      if (this.is(",")) {
        this.i++;
        const b = this.sum();
        this.need(")");
        this.bars = bars;
        return { k: "point", a, b };
      }
      this.need(")");
      this.bars = bars;
      return a;
    }
    if (t.op == "|") {
      this.bars++;
      const a = this.sum();
      this.need("|", "A | isn't closed.");
      this.bars--;
      return fn("abs", a);
    }
    if (t.op == "{") {
      return this.cases();
    }
    if (t.op == "[") {
      return this.list();
    }
    if (t.id === undefined) {
      throw new Error(this.i == 1 && !this.t[1] ? "It's only a sign." : `“${t.op}” is in an odd place.`);
    }
    return this.named(t.id);
  }

  /** {x < 0: -x, x >= 0: x^2, 5} or just {0 < x < 5} */
  cases() {
    const when = [];
    let other = null;
    const { bars } = this;
    this.bars = 0;
    do {
      const c = this.relation();
      if (c.k == "cond") {
        let v = num(1);
        if (this.is(":")) {
          this.i++;
          v = this.sum();
        }
        when.push([c, v]);
      } else {
        other = c;
        break;
      }
    } while (this.is(",") && ++this.i);
    this.need("}", "A { isn't closed.");
    this.bars = bars;
    if (!when.length) {
      throw new Error("Curly brackets are for conditions, like {x > 0}.");
    }
    return { k: "case", when, other };
  }

  list() {
    const items = [];
    do {
      const a = this.sum();
      if (this.is("...") || this.is("..")) {
        this.i++;
        const b = this.sum();
        items.push({ from: a, to: b, next: items.length && !items.at(-1).from ? items.at(-1).one : null });
      } else {
        items.push({ one: a });
      }
    } while (this.is(",") && (++this.i, !this.is("...") && !this.is("..")) || (this.is("...") && this.dots(items)));
    this.need("]", "A [ isn't closed.");
    return { k: "list", items };
  }

  /** 1, 2, ..., 10 */
  dots(items) {
    this.i++;
    this.need(",");
    const last = items.pop();
    items.push({ from: last.one, to: this.sum(), step: items.length && items.at(-1).one ? op("-", last.one, items.at(-1).one) : null });
    return false;
  }

  /** Where the value of a name is while something is worked out. */
  variable(id) {
    if (this.scope.has(id)) {
      return this.scope.get(id);
    }
    if (id in VARS && !this.defs.has(id)) {
      return VARS[id];
    }
    throw new Error(`“${id}” isn't something that changes, so there's no d/d${id}.`);
  }

  named(id) {
    if (this.scope.has(id)) {
      return { k: "var", i: this.scope.get(id), name: id };
    }
    let f = this.func(id);
    if (f && (!this.defs.has(id) || this.is("("))) {
      return this.builtin(f, id);
    }
    const def = this.defs.get(id);
    if (def?.params) {
      let times = 0;
      while (this.is("'")) {
        this.i++;
        times++;
      }
      if (!this.is("(")) {
        throw new Error(`“${id}” is a function, so it needs brackets: ${id}(${def.params.join(", ")}).`);
      }
      const args = this.args();
      if (args.length != def.params.length) {
        throw new Error(`${id} takes ${def.params.length == 1 ? "1 value" : `${def.params.length} values`}, but there ${args.length == 1 ? "is" : "are"} ${args.length}.`);
      }
      if (times && args.length > 1) {
        throw new Error(`${id}' only works for functions of one value.`);
      }
      return { k: "call", def, args, times };
    }
    if (def) {
      return { k: "name", name: id, def };
    }
    if (id in VARS) {
      return { k: "var", i: VARS[id], name: id };
    }
    if (id in CONST) {
      return num(CONST[id], id);
    }
    const parts = this.split(id);
    if (parts) {
      return parts.map(p => this.named(p)).reduce((a, b) => op("*", a, b));
    }
    if (this.is("(") && (id.length > 2 || /^[fgh]\d*$/.test(id)) && !GREEKS.has(id.replace(/[_\d].*$/, "")) && !/[_\d]/.test(id)) {
      throw new Error(/^[fgh]$/.test(id) ? `${id} isn't set yet. Add a line like ${id}(x) = x^2.` : `I don't know “${id}(…)”.`);
    }
    this.lost.add(id);
    return { k: "name", name: id, def: null };
  }

  /** "ax" as a times x, if that's the only way it makes sense. */
  split(id) {
    if (/[_\d]/.test(id) || id.length < 2 || GREEKS.has(id)) {
      return null;
    }
    const known = n => this.scope.has(n) || this.defs.has(n) || n in VARS || n == "pi" || n == "e";
    const go = s => {
      if (!s) {
        return [];
      }
      for (let n = s.length; n > 0; n--) {
        if (known(s.slice(0, n))) {
          const rest = go(s.slice(n));
          if (rest) {
            return [s.slice(0, n), ...rest];
          }
        }
      }
      return null;
    };
    const all = go(id);
    return all?.length > 1 ? all : /^[a-zA-Z]{1,2}[xy]$|^[xy][a-zA-Z]$/.test(id) && !/^(?:max|tax)$/.test(id) ? [...id] : null;
  }

  builtin(f, id) {
    if (f == "int" || f == "sum" || f == "prod") {
      return this.over(f);
    }
    let power = null;
    let times = 0;
    while (this.is("'")) {
      this.i++;
      times++;
    }
    if (times) {
      throw new Error(`Write d/dx ${id}(x) instead of ${id}'.`);
    }
    if (this.is("^") && !FN[f]) { // sin^2 x
      this.i++;
      power = this.signed();
      if (power.k == "neg" && power.a.v === 1 && (TRIG.has(f) || /h$/.test(f))) {
        power = null;
        f = `a${f}`;
        if (!F1[f]) {
          throw new Error(`I don't know ${id}^-1. Use arctan, arcsin or arccos.`);
        }
      }
    }
    const base = /^log_(.+)$/.exec(f)?.[1];
    let args;
    if (FN[f]) {
      args = this.args();
      if (args.length < 2) {
        throw new Error(`${id} needs two values, like ${id}(x, 2).`);
      }
    } else if (this.is("(")) {
      args = this.args();
      if (args.length != 1) {
        throw new Error(`${id} takes one value.`);
      }
    } else if (this.starts() || this.is("-")) {
      args = [this.loose()];
    } else {
      throw new Error(`${id} needs something in brackets, like ${id}(x).`);
    }
    const value = base ? op("/", fn("ln", args[0]), fn("ln", /^\d+$/.test(base) ? num(Number(base)) : this.named(base))) : fn(f, ...args);
    base && (value.base = base);
    return power ? op("^", value, power) : value;
  }

  /** int(expr, t, 0, x), sum(expr, n, 1, 20) */
  over(f) {
    const usage = `Write it like ${f == "int" ? "int(t^2, t, 0, x)" : `${f}(x^n/n!, n, 0, 10)`}.`;
    if (!this.is("(")) {
      throw new Error(usage);
    }
    // The name comes after the part that uses it, so look ahead for it.
    let deep = 0;
    let j = this.i;
    for (; j < this.t.length; j++) {
      const o = this.t[j].op;
      deep += o == "(" || o == "{" || o == "[" ? 1 : o == ")" || o == "}" || o == "]" ? -1 : 0;
      if (!deep || (deep == 1 && o == ",")) {
        break;
      }
    }
    const id = this.t[j + 1]?.id;
    if (!id || this.t[j + 2]?.op != ",") {
      throw new Error(usage);
    }
    const slot = this.slots.n++;
    const old = this.scope;
    this.i++;
    this.scope = new Map(old).set(id, slot);
    const body = this.sum();
    this.scope = old;
    this.need(",");
    this.i++;
    this.need(",");
    const a = this.sum();
    this.need(",", usage);
    const b = this.sum();
    this.need(")");
    return { k: f == "int" ? "int" : "over", f, body, i: slot, name: id, a, b };
  }
}

// ---- Working things out ----

/** Calls each(child) for everything directly inside. */
function inside(t, each) {
  switch (t.k) {
    case "op": each(t.a); each(t.b); break;
    case "neg": case "diff": each(t.a); break;
    case "fn": case "call": t.args.forEach(each); break;
    case "point": each(t.a); each(t.b); break;
    case "cond": t.parts.forEach(p => { each(p[1]); each(p[2]); }); break;
    case "case": t.when.forEach(([c, v]) => { each(c); each(v); }); t.other && each(t.other); break;
    case "int": case "over": each(t.body); each(t.a); each(t.b); break;
    case "list": t.items.forEach(i => ["one", "from", "to", "step", "next"].forEach(k => i[k] && each(i[k]))); break;
  }
}

/** Which of x, y, t and theta it depends on, also through other lines. */
function free(t, out = new Set(), seen = new Set()) {
  if (t.k == "var") {
    t.i < 4 && out.add(t.i);
  } else if (t.def && !seen.has(t.def)) {
    seen.add(t.def);
    const own = free(t.def.tree, new Set(), seen);
    own.forEach(i => out.add(i));
  }
  inside(t, c => free(c, out, seen));
  if (t.k == "int" || t.k == "over") {
    // bound names have places of their own, so nothing to take out
  }
  return out;
}

/** Every definition it uses, also through others. */
function uses(t, out = new Set()) {
  if (t.def && !out.has(t.def)) {
    out.add(t.def);
    uses(t.def.tree, out);
  }
  inside(t, c => uses(c, out));
  return out;
}

const NODES = [0.991455371120812639206854697526329, 0.949107912342758524526189684047851, 0.864864423359769072789712788640926, 0.741531185599394439863864773280788, 0.58608723546769113029414169125834, 0.405845151377397166906606412076961, 0.207784955007898467600689403773245, 0];
const WK = [0.022935322010529224963732008058970, 0.063092092629978553290700663189204, 0.104790010322250183839876322541518, 0.140653259715525918745189590510238, 0.16900472663926790282829543647359, 0.190350578064785409913256402421014, 0.204432940075298892414161999234649, 0.209482141084727828012999174891714];
const WG = [0.129484966168869693270611432679082, 0.27970539148927666790146777142378, 0.381830050505118944950369775488975, 0.417959183673469387755102040816327];

let level = 0; // integrals inside integrals
let nested = false;

/**
 * An integral. Whatever part is the least certain is halved, until it's all
 * good. If it never gets there, it's NaN: no number is better than a wrong one.
 */
export function integrate(f, a, b) {
  if (a == b) {
    return 0;
  }
  if (a > b) {
    return -integrate(f, b, a);
  }
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    if (Number.isNaN(a) || Number.isNaN(b)) {
      return NaN;
    }
    // Squeezed into -1..1
    const g = u => {
      const d = 1 - u * u;
      const v = f(u / d);
      return v == 0 ? 0 : (v * (1 + u * u)) / (d * d);
    };
    const to = v => (v == Infinity ? 1 : v == -Infinity ? -1 : (Math.sqrt(1 + 4 * v * v) - 1) / (2 * v || 1e-300));
    return integrate(g, to(a), to(b));
  }
  const part = (lo, hi) => {
    const c = (lo + hi) / 2;
    const h = (hi - lo) / 2;
    let k = 0;
    let g = 0;
    for (let i = 0; i < 8; i++) {
      const d = h * NODES[i];
      const v = i == 7 ? f(c) : f(c - d) + f(c + d);
      k += WK[i] * v;
      i % 2 && (g += WG[(i - 1) / 2] * v);
    }
    return { lo, hi, v: k * h, err: Math.abs(k - g) * h };
  };
  nested = level > 0;
  level++;
  try {
    // A few pieces to begin with, so a narrow peak or a wave isn't missed.
    const all = [];
    for (let i = 0; i < 3; i++) {
      all.push(part(a + ((b - a) * i) / 3, a + ((b - a) * (i + 1)) / 3));
    }
    const fine = level > 1 ? 1e-9 : nested ? 1e-7 : 1e-10;
    let sum = all.reduce((s, p) => s + p.v, 0);
    let err = all.reduce((s, p) => s + p.err, 0);
    const most = level > 1 ? 250 : 500;
    const size = () => all.reduce((s, p) => s + Math.abs(p.v), 0);
    let big = size();
    while (err > fine * Math.max(Math.abs(sum), big * 1e-3) + 1e-300 && all.length < most) {
      let w = 0;
      for (let i = 1; i < all.length; i++) {
        all[i].err > all[w].err && (w = i);
      }
      const p = all[w];
      const m = (p.lo + p.hi) / 2;
      if (m <= p.lo || m >= p.hi || !(p.err >= 0)) {
        break;
      }
      const [l, r] = [part(p.lo, m), part(m, p.hi)];
      all[w] = l;
      all.push(r);
      sum += l.v + r.v - p.v;
      err += l.err + r.err - p.err;
      big += Math.abs(l.v) + Math.abs(r.v) - Math.abs(p.v);
    }
    // Added up once more, without what rounding left behind.
    [sum, err] = [all.reduce((s, p) => s + p.v, 0), all.reduce((s, p) => s + p.err, 0)];
    return err <= 1e-3 * Math.max(Math.abs(sum), size() * 1e-2) + 1e-300 ? sum : NaN;
  } finally {
    level--;
  }
}

const compare = { "<": (a, b) => a < b, ">": (a, b) => a > b, "<=": (a, b) => a <= b, ">=": (a, b) => a >= b, "=": (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)) };

/** Puts a function together from a tree. V holds x, y, t, theta and the bound names while it runs. */
function make(t, V, deg) {
  const go = s => make(s, V, deg);
  switch (t.k) {
    case "num": {
      const { v } = t;
      return () => v;
    }
    case "var": {
      const { i } = t;
      return () => V[i];
    }
    case "name": {
      const { def } = t;
      if (def.moves) {
        def.run ??= go(def.tree);
        return () => def.run();
      }
      return () => def.value;
    }
    case "neg": {
      const a = go(t.a);
      return () => -a();
    }
    case "op": {
      const a = go(t.a);
      if (t.o == "^" && t.b.k == "num" && t.b.v == 2) {
        return () => {
          const v = a();
          return v * v;
        };
      }
      if (t.o == "^" && t.a.k == "num" && t.a.v == Math.E) {
        const b = go(t.b);
        return () => Math.exp(b());
      }
      const b = go(t.b);
      switch (t.o) {
        case "+": return () => a() + b();
        case "-": return () => a() - b();
        case "*": return () => a() * b();
        case "/": return () => a() / b();
        default: return () => pow(a(), b());
      }
    }
    case "fn": {
      const args = t.args.map(go);
      const [a, b] = args;
      if (FN[t.f]) {
        const f = FN[t.f];
        return args.length == 2 ? () => f(a(), b()) : () => f(...args.map(g => g()));
      }
      const f = F1[t.f];
      const k = Math.PI / 180;
      return deg && TRIG.has(t.f) ? () => f(a() * k) : deg && ARC.has(t.f) ? () => f(a()) / k : () => f(a());
    }
    case "call": {
      const args = t.args.map(go);
      const { def } = t;
      const body = go(derived(def, t.times, deg));
      const { places } = def;
      if (args.length == 1) {
        const [a] = args;
        const [p] = places;
        return () => {
          V[p] = a();
          return body();
        };
      }
      return () => {
        const v = args.map(g => g());
        v.forEach((w, i) => (V[places[i]] = w));
        return body();
      };
    }
    case "diff": {
      let d = t.a;
      for (let i = 0; i < t.times; i++) {
        d = short(diff(d, t.v, deg));
      }
      return go(d);
    }
    case "slope": {
      // For the few functions without a derivative that can be written down.
      const f = go(t.a);
      const { i } = t;
      return () => {
        const at = V[i];
        const e = 1e-4 * Math.max(1, Math.abs(at));
        const v = d => {
          V[i] = at + d * e;
          return f();
        };
        const s = (8 * (v(1) - v(-1)) - (v(2) - v(-2))) / (12 * e);
        V[i] = at;
        return s;
      };
    }
    case "cond": {
      const parts = t.parts.map(([o, a, b]) => [compare[o], go(a), go(b)]);
      return () => parts.every(([f, a, b]) => f(a(), b()));
    }
    case "case": {
      const when = t.when.map(([c, v]) => [go(c), go(v)]);
      const other = t.other ? go(t.other) : () => NaN;
      if (when.length == 1) {
        const [[c, v]] = when;
        return () => (c() ? v() : other());
      }
      return () => {
        for (const [c, v] of when) {
          if (c()) {
            return v();
          }
        }
        return other();
      };
    }
    case "int": {
      const [f, a, b] = [go(t.body), go(t.a), go(t.b)];
      const { i } = t;
      return () => integrate(u => {
        V[i] = u;
        return f();
      }, a(), b());
    }
    case "over": {
      const [f, a, b] = [go(t.body), go(t.a), go(t.b)];
      const { i } = t;
      const add = t.f == "sum";
      return () => {
        const [lo, hi] = [Math.round(a()), Math.round(b())];
        if (!(hi - lo < 1e5)) {
          return NaN;
        }
        let s = add ? 0 : 1;
        for (let n = lo; n <= hi; n++) {
          V[i] = n;
          add ? (s += f()) : (s *= f());
        }
        return s;
      };
    }
    default:
      throw new Error(t.k == "list" ? "A list goes on a line of its own, like a = [1, 2, 5]." : "A point goes on a line of its own, like (1, 2).");
  }
}

/** High derivatives can grow without end. */
function short(t) {
  let n = 0;
  const count = s => ++n < 6000 && inside(s, count);
  count(t);
  if (n >= 6000) {
    throw new Error("That derivative gets too long to work out.");
  }
  return t;
}

/** The body of f, f' or f''. */
function derived(def, times, deg) {
  def.derived ??= [def.tree];
  while (def.derived.length <= times) {
    def.derived.push(short(diff(def.derived.at(-1), def.places[0], deg)));
  }
  return def.derived[times];
}

// ---- Derivatives ----

const isNum = (t, v) => t.k == "num" && t.v === v;
const add = (a, b) => (isNum(a, 0) ? b : isNum(b, 0) ? a : op("+", a, b));
const sub = (a, b) => (isNum(b, 0) ? a : isNum(a, 0) ? neg(b) : op("-", a, b));
const mul = (a, b) => (isNum(a, 0) || isNum(b, 0) ? num(0) : isNum(a, 1) ? b : isNum(b, 1) ? a : a.k == "num" && b.k == "num" ? num(a.v * b.v) : op("*", a, b));
const div = (a, b) => (isNum(a, 0) ? num(0) : isNum(b, 1) ? a : op("/", a, b));
const raise = (a, n) => (n == 1 ? a : op("^", a, num(n)));

/** Does it change with this one? */
function depends(t, i) {
  if (t.k == "var") {
    return t.i == i;
  }
  if (t.def && i < 4 && t.k == "name") {
    return !!t.def.moves && depends(t.def.tree, i);
  }
  let yes = t.k == "call" && i < 4 && depends(t.def.tree, i);
  inside(t, c => (yes ||= depends(c, i)));
  return yes;
}

/** The derivative of a tree with respect to one place. */
export function diff(t, i, deg = false) {
  if (!depends(t, i)) {
    return num(0);
  }
  const d = s => diff(s, i, deg);
  switch (t.k) {
    case "var": return num(1);
    case "name": return d(t.def.tree);
    case "neg": return neg(d(t.a));
    case "op": {
      const [a, b] = [t.a, t.b];
      switch (t.o) {
        case "+": return add(d(a), d(b));
        case "-": return sub(d(a), d(b));
        case "*": return add(mul(d(a), b), mul(a, d(b)));
        case "/": return depends(b, i) ? div(sub(mul(d(a), b), mul(a, d(b))), raise(b, 2)) : div(d(a), b);
      }
      if (!depends(b, i)) {
        return mul(mul(b, b.k == "num" ? raise(a, b.v - 1) : op("^", a, sub(b, num(1)))), d(a));
      }
      if (!depends(a, i)) {
        return mul(mul(t, a.k == "num" && a.v == Math.E ? num(1) : fn("ln", a)), d(b));
      }
      return mul(t, add(mul(d(b), fn("ln", a)), div(mul(b, d(a)), a)));
    }
    case "fn": {
      const [a, b] = t.args;
      const k = num(deg ? Math.PI / 180 : 1);
      const u = t.args.length == 1 ? d(a) : null;
      const one = num(1);
      switch (t.f) {
        case "sin": return mul(mul(k, fn("cos", a)), u);
        case "cos": return neg(mul(mul(k, fn("sin", a)), u));
        case "tan": return mul(mul(k, raise(fn("sec", a), 2)), u);
        case "sec": return mul(mul(k, mul(fn("sec", a), fn("tan", a))), u);
        case "csc": return neg(mul(mul(k, mul(fn("csc", a), fn("cot", a))), u));
        case "cot": return neg(mul(mul(k, raise(fn("csc", a), 2)), u));
        case "asin": return div(u, mul(k, fn("sqrt", sub(one, raise(a, 2)))));
        case "acos": return neg(div(u, mul(k, fn("sqrt", sub(one, raise(a, 2))))));
        case "atan": return div(u, mul(k, add(one, raise(a, 2))));
        case "sinh": return mul(fn("cosh", a), u);
        case "cosh": return mul(fn("sinh", a), u);
        case "tanh": return div(u, raise(fn("cosh", a), 2));
        case "asinh": return div(u, fn("sqrt", add(raise(a, 2), one)));
        case "acosh": return div(u, fn("sqrt", sub(raise(a, 2), one)));
        case "atanh": return div(u, sub(one, raise(a, 2)));
        case "exp": return mul(t, u);
        case "ln": return div(u, a);
        case "log": return div(u, mul(a, num(Math.LN10)));
        case "log2": return div(u, mul(a, num(Math.LN2)));
        case "sqrt": return div(u, mul(num(2), t));
        case "cbrt": return div(u, mul(num(3), raise(t, 2)));
        case "abs": return mul(fn("sign", a), u);
        case "floor": case "ceil": case "round": case "sign": return num(0);
        case "erf": case "erfc": return mul(mul(num((t.f == "erf" ? 2 : -2) / Math.sqrt(Math.PI)), fn("exp", neg(raise(a, 2)))), u);
        case "root": return d(op("^", a, div(one, b)));
        case "hypot": return div(t.args.map(s => mul(s, d(s))).reduce(add), t);
        case "atan2": return div(sub(mul(b, d(a)), mul(a, d(b))), add(raise(a, 2), raise(b, 2)));
        case "mod": return sub(d(a), mul(d(b), fn("floor", div(a, b))));
        case "min": case "max": return t.args.slice(1).reduce(([m, dm], s) => [fn(t.f, m, s), { k: "case", when: [[{ k: "cond", parts: [[t.f == "min" ? "<=" : ">=", m, s]] }, dm]], other: d(s) }], [a, d(a)])[1];
      }
      return { k: "slope", a: t, i };
    }
    case "call": {
      const own = t.def.derived ? derived(t.def, t.times, deg) : t.times ? derived(t.def, t.times, deg) : t.def.tree;
      const parts = t.args.map((a, n) => mul(t.args.length == 1 ? { ...t, times: t.times + 1 } : { k: "call", def: partial(t.def, n, deg), args: t.args, times: 0 }, d(a)));
      // A function can use x besides what it's given.
      i < 4 && depends(own, i) && parts.push({ k: "call", def: { ...t.def, tree: diff(own, i, deg), derived: null }, args: t.args, times: 0 });
      return parts.reduce(add);
    }
    case "diff": {
      let s = t.a;
      for (let n = 0; n < t.times; n++) {
        s = diff(s, t.v, deg);
      }
      return d(s);
    }
    case "case": return { k: "case", when: t.when.map(([c, v]) => [c, d(v)]), other: t.other ? d(t.other) : null };
    case "int": {
      const at = s => ({ k: "at", body: t.body, i: t.i, a: s });
      const ends = sub(mul(place(at(t.b)), d(t.b)), mul(place(at(t.a)), d(t.a)));
      return depends(t.body, i) ? add(ends, { ...t, body: d(t.body) }) : ends;
    }
    case "over": return t.f == "sum" ? { ...t, body: d(t.body) } : { k: "slope", a: t, i };
    case "slope": return { k: "slope", a: t, i };
  }
  throw new Error("There's no derivative of that.");
}

/** The inside of an integral at one of its ends, as a function of one value. */
const place = ({ body, i, a }) => ({ k: "call", def: { tree: body, places: [i], params: ["t"] }, args: [a], times: 0 });

function partial(def, n, deg) {
  def.partial ??= [];
  return (def.partial[n] ??= { ...def, tree: diff(def.tree, def.places[n], deg), derived: null, partial: null });
}

// ---- Lines ----

const NAME = "[A-Za-z\\u0370-\\u03FF]+(?:_[A-Za-z0-9\\u0370-\\u03FF]+|\\d+)?";
const HEAD = new RegExp(`^\\s*(${NAME})\\s*(?:\\(\\s*(${NAME}(?:\\s*,\\s*${NAME})*)\\s*\\))?\\s*=(?!=)\\s*`);
const NUMBER = /^\s*([-−+]?\s*(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(?:\[\s*(.+?)\s*\.\.\.?\s*(.+?)\s*(?:(?:,|step|by)\s*(.+?)\s*)?\])?\s*$/;

/** "a = 2 [0..5, 0.1]" as {name, value, lo, hi, step}, or null if it isn't one. */
export function slider(text) {
  const m = HEAD.exec(text);
  if (!m || m[2]) {
    return null;
  }
  const n = NUMBER.exec(text.slice(m[0].length));
  const value = n && Number(n[1].replace(/\s/g, "").replace("−", "-"));
  const name = m[1] && greek(m[1]);
  if (!n || !Number.isFinite(value) || taken(name)) {
    return null;
  }
  const at = s => {
    const v = s && Number(s.replace(/\s/g, "").replace("−", "-").replace(/^(-?)(\d*\.?\d*)\*?(?:pi|π)$/i, (_, g, k) => `${g}${(k ? Number(k) : 1) * Math.PI}`));
    return s && Number.isFinite(v) ? v : null;
  };
  return { name, value, lo: at(n[2]), hi: at(n[3]), step: at(n[4]) };
}

export const sliderText = s => `${s.name} = ${tidy(s.value)}${s.lo !== null || s.hi !== null ? ` [${tidy(s.lo ?? -10)}..${tidy(s.hi ?? 10)}${s.step ? `, ${tidy(s.step)}` : ""}]` : ""}`;
export const tidy = v => String(Number(Number(v).toPrecision(8)));

const REL = { "<": 1, "<=": 1, ">": -1, ">=": -1 };

/**
 * Works out what each line is. Returns {items, defs, refresh}. An item is one of
 *   {kind: "curve", along: "x" | "y", f(v)}   y = f(x) or x = f(y)
 *   {kind: "implicit", f(x, y)}               0 on the curve
 *   {kind: "region", f(x, y), strict}         above 0 inside
 *   {kind: "path", f(t) -> [x, y], lo, hi}    parametric and polar
 *   {kind: "point", f() -> [x, y], drag}
 *   {kind: "value", value()}  {kind: "slider"}  {kind: "list"}  {kind: "empty"}
 * or it has an error, and maybe `lost`: the names that aren't set yet.
 */
export function build(lines, { deg = false } = {}) {
  const V = new Float64Array(256);
  const slots = { n: 4 };
  const defs = new Map();
  const items = lines.map(text => ({ text, kind: "empty" }));
  const wrong = (item, e) => {
    item.error = String(e.message ?? e);
    item.kind = "wrong";
  };
  const heads = lines.map((line, i) => {
    let text = line;
    try {
      text = fromTeX(line);
    } catch (e) {
      wrong(items[i], e); // half typed
    }
    items[i].source = text;
    if (items[i].error) {
      return null;
    }
    const m = HEAD.exec(text);
    if (!m) {
      return null;
    }
    const name = greek(m[1]);
    if (m[2] ? taken(name) && !/^[A-Z]/.test(m[1]) && name != "y" : taken(name)) {
      return null;
    }
    // r = 1 + cos(theta) is a curve, r = 2 a number.
    if (name == "r" && !m[2] && /theta|θ/.test(text)) {
      return null;
    }
    if (m[2] && name == "y") {
      return null; // y(x) = ... is just y = ...
    }
    const def = { name, i, rest: text.slice(m[0].length), ...(m[2] ? { params: m[2].split(",").map(p => greek(p.trim())) } : {}) };
    if (defs.has(name)) {
      items[i].error = `“${m[1]}” is set twice.`;
      return null;
    }
    defs.set(name, def);
    return def;
  });

  const read = (text, scope = null) => {
    const r = new Reader(tokens(text), defs, slots);
    scope && (r.scope = scope);
    return r;
  };
  // What the names stand for.
  for (const def of defs.values()) {
    const item = items[def.i];
    try {
      const s = def.params ? null : slider(item.source);
      if (s) {
        Object.assign(def, { tree: num(s.value), value: s.value });
        Object.assign(item, { kind: "slider", slider: s });
        continue;
      }
      if (!def.rest.trim()) {
        throw new Error("It stops too early.");
      }
      if (def.params && (new Set(def.params).size < def.params.length || def.params.some(p => p in CONST || F1[p]))) {
        throw new Error("Those names can't be used in the brackets.");
      }
      def.places = def.params?.map(() => slots.n++);
      const r = read(def.rest, def.params ? new Map(def.params.map((p, n) => [p, def.places[n]])) : null);
      def.tree = r.is("[") || (r.is("(") && !def.params) ? r.first() : r.sum();
      def.tree.k == "point" ? (r.i = r.t.length) : r.end();
      def.lost = r.lost;
    } catch (e) {
      wrong(item, e);
      def.tree = num(NaN);
      def.broken = true;
    }
  }
  // Nothing may need itself.
  const state = new Map();
  const visit = def => {
    if (state.get(def) == 2 || state.get(def) == 3) {
      return state.get(def) == 3;
    }
    if (state.get(def) == 1) {
      return true;
    }
    state.set(def, 1);
    let loop = false;
    const walk = t => {
      t.def && defs.get(t.def.name) == t.def && visit(t.def) && (loop = true);
      inside(t, walk);
    };
    walk(def.tree);
    if (loop && !def.broken) {
      wrong(items[def.i], new Error(`“${def.name}” needs itself to be worked out.`));
      def.tree = num(NaN);
      def.broken = true;
    }
    state.set(def, 2);
    return loop;
  };
  defs.forEach(visit);
  for (const def of defs.values()) {
    def.moves = !def.params && def.tree.k != "list" && def.tree.k != "point" && free(def.tree).size > 0;
  }

  const lostIn = tree => {
    const out = new Set();
    const go = t => {
      t.k == "name" && !t.def && out.add(t.name);
      inside(t, go);
    };
    go(tree);
    uses(tree).forEach(d => go(d.tree));
    return [...out];
  };
  const brokenIn = tree => [...uses(tree)].find(d => d.broken);
  const compile = tree => make(tree, V, deg);
  const check = (item, ...trees) => {
    const lost = [...new Set(trees.flatMap(lostIn))];
    if (lost.length) {
      item.lost = lost;
      throw new Error(lost.length == 1 ? `“${lost[0]}” isn't set yet.` : `${lost.slice(0, -1).map(n => `“${n}”`).join(", ")} and “${lost.at(-1)}” aren't set yet.`);
    }
    const bad = trees.map(brokenIn).find(Boolean);
    if (bad) {
      throw new Error(`“${bad.name}” has a problem.`);
    }
    item.uses = new Set(trees.flatMap(t => [...uses(t)]));
    return trees.map(compile);
  };
  const vary = t => free(t);

  const curve = (item, tree, along = "x", i = along == "x" ? 0 : 1) => {
    const [g] = check(item, tree);
    let slope = null;
    Object.assign(item, {
      kind: "curve", along, tree,
      f: v => {
        V[i] = v;
        return g();
      },
      slope: v => {
        if (!slope) {
          try {
            slope = compile(short(diff(tree, i, deg)));
          } catch {
            slope = () => NaN;
          }
        }
        V[i] = v;
        return slope();
      },
    });
  };
  /** x and y at a time parameter, with {0 < t < 5} at the end if there is one. */
  const path = (item, a, b, i, limits) => {
    const [fa, fb] = check(item, a, b);
    Object.assign(item, { kind: "path", ...limits, f: v => {
      V[i] = v;
      return [fa(), fb()];
    } });
  };
  const number_ = t => {
    check({}, t);
    return compile(t)();
  };
  /** Takes "{0 < t < 5}" off a tree. */
  const limitsOf = (r, i) => {
    let [lo, hi] = i == 3 ? [0, deg ? 360 : 2 * Math.PI] : [0, 2 * Math.PI];
    let given = false;
    const read1 = c => c.parts.forEach(([o, a, b]) => {
      const [va, vb] = [a, b].map(s => s.k == "var" && s.i == i);
      if (va == vb || o == "=") {
        throw new Error(`After the point only a range for ${i == 3 ? "theta" : "t"} can come, like {0 < t < 5}.`);
      }
      const v = va ? b : a;
      const up = va == (REL[o] == 1);
      given = true;
      up ? (hi = v) : (lo = v);
    });
    while (r.is("{")) {
      r.i++;
      const c = r.cases();
      c.when.forEach(([w]) => read1(w));
    }
    return { given, ends: [lo, hi] };
  };
  const isPlain = t => (t.k == "num" && !t.name) || (t.k == "neg" && t.a.k == "num" && !t.a.name);

  const point = (item, p, r) => {
    const moving = new Set([...vary(p.a), ...vary(p.b)]);
    if (moving.has(0) || moving.has(1)) {
      throw new Error("A point can't use x or y. For a curve, use t: (cos(t), sin(t)).");
    }
    if (moving.size > 1) {
      throw new Error("A curve can use t or theta, not both.");
    }
    if (moving.size) {
      const [i] = moving;
      const { ends } = limitsOf(r, i);
      r.end();
      const e = ends.map(v => (typeof v == "number" ? () => v : check(item, v)[0]));
      path(item, p.a, p.b, i, { lo: e[0], hi: e[1] });
      return;
    }
    r.end();
    const [fa, fb] = check(item, p.a, p.b);
    // It can be dragged if both parts are a number, or a slider.
    const hold = t => (isPlain(t) ? { number: true } : t.k == "name" && items[t.def?.i]?.kind == "slider" ? { slider: t.def.i } : null);
    const [a, b] = [hold(p.a), hold(p.b)];
    Object.assign(item, { kind: "point", f: () => [fa(), fb()], drag: a || b ? [a, b] : null });
  };

  const relation = (item, r) => {
    r.ends = true;
    const rel = r.relation();
    if (rel.k == "point") {
      point(item, rel, r);
      return;
    }
    const extra = []; // {x > 0} at the end
    while (r.is("{")) {
      r.i++;
      extra.push(...r.cases().when.map(([c]) => c));
    }
    const within = t => extra.reduce((a, c) => op("*", a, { k: "case", when: [[c, num(1)]], other: null }), t);
    r.end();
    if (rel.k != "cond") {
      const v = vary(rel);
      if (v.has(2) || v.has(3)) {
        throw new Error("With t, write a point: (t, t^2).");
      }
      if (v.has(1) && v.has(0)) {
        throw new Error("Is something missing? With x and y it needs an =, < or >.");
      }
      if (v.has(1)) {
        throw new Error("Write x = in front of it.");
      }
      if (v.has(0)) {
        curve(item, within(rel));
        return;
      }
      const [g] = check(item, within(rel));
      Object.assign(item, { kind: "value", value: g });
      return;
    }
    const equal = rel.parts.length == 1 && rel.parts[0][0] == "=";
    const parts = equal ? rel.parts : [...rel.parts, ...extra.flatMap(c => c.parts)];
    const all = parts.map(([, a, b]) => op("-", a, b));
    const v = new Set(all.flatMap(t => [...vary(t)]));
    if (equal) {
      const [, a, b] = parts[0];
      const [va, vb] = [vary(a), vary(b)];
      const only = (t, i) => t.k == "var" && t.i == i;
      if (only(a, 1) && !vb.has(1) && !vb.has(2) && !vb.has(3)) {
        curve(item, within(b));
        return;
      }
      if (only(a, 0) && !vb.has(0) && !vb.has(2) && !vb.has(3)) {
        curve(item, within(b), "y");
        return;
      }
      if (only(b, 1) && !va.has(1) && !va.has(2) && !va.has(3)) {
        curve(item, within(a));
        return;
      }
      if (v.has(2) || v.has(3)) {
        throw new Error("With t, write a point: (t, t^2). With theta, write r = in front of it.");
      }
      if (!v.has(0) && !v.has(1)) {
        throw new Error("There's no x or y in it.");
      }
      const [f] = check(item, within(all[0]));
      Object.assign(item, { kind: "implicit", f: (x, y) => {
        V[0] = x;
        V[1] = y;
        return f();
      } });
      return;
    }
    if (parts.some(([o]) => o == "=")) {
      throw new Error("Use either = or < and >, not both.");
    }
    if (v.has(2) || v.has(3) || !v.size) {
      throw new Error(v.size ? "Areas use x and y." : "There's no x or y in it.");
    }
    const gs = check(item, ...all);
    const signs = parts.map(([o]) => -REL[o]);
    Object.assign(item, { kind: "region", strict: parts.slice(0, rel.parts.length).every(([o]) => o.length == 1), f: (x, y) => {
      let m = Infinity;
      for (let n = 0; n < gs.length; n++) {
        V[0] = x;
        V[1] = y;
        const g = signs[n] * gs[n]();
        if (!(g >= m)) {
          m = g; // also when it isn't a number
        }
      }
      return m;
    } });
  };

  items.forEach((item, i) => {
    if (item.error || item.kind == "slider") {
      return;
    }
    const def = heads[i];
    try {
      if (!item.source.trim() || /^\s*[#"]/.test(item.source)) {
        item.kind = item.source.trim() ? "words" : "empty";
        return;
      }
      if (def?.params) {
        if (def.params.length > 1) {
          check(item, def.tree);
          item.kind = "function";
          return;
        }
        const v = vary(def.tree);
        if (v.size) {
          throw new Error(`${def.name} is given ${def.params[0]}, so it can't use ${["x", "y", "t", "theta"][[...v][0]]} as well.`);
        }
        curve(item, def.tree, "x", def.places[0]);
        item.name = `${def.name}(${def.params[0]})`;
        return;
      }
      if (def?.tree.k == "list") {
        const all = [];
        inside(def.tree, t => all.push(t));
        check(item, ...all);
        item.kind = "list";
        return;
      }
      if (def?.tree.k == "point") {
        const r = read(def.rest);
        r.ends = true;
        const p = r.sum();
        point(item, p, r);
        item.name = def.name;
        return;
      }
      if (def) {
        const v = vary(def.tree);
        if (v.has(1) || v.has(2) || v.has(3)) {
          throw new Error(v.has(1) ? "It can't use y." : "With t, write a point: (t, t^2).");
        }
        if (v.has(0)) {
          curve(item, def.tree);
          item.name = def.name;
          return;
        }
        check(item, def.tree);
        Object.assign(item, { kind: "value", value: () => def.value });
        return;
      }
      const polar = /^\s*r\s*=/.test(item.source) && !defs.has("r") ? item.source.replace(/^\s*r\s*=/, "") : null;
      if (polar !== null) {
        const r = read(polar);
        r.ends = true;
        const t = r.sum();
        const v = vary(t);
        if (v.size > 1 || !v.has(3)) {
          throw new Error("After r = it needs theta, like r = 1 + cos(theta).");
        }
        const { ends } = limitsOf(r, 3);
        r.end();
        const e = ends.map(q => (typeof q == "number" ? () => q : check(item, q)[0]));
        const th = { k: "var", i: 3, name: "theta" };
        path(item, op("*", t, fn("cos", th)), op("*", t, fn("sin", th)), 3, { lo: e[0], hi: e[1], polar: true });
        return;
      }
      relation(item, read(item.source.replace(/^\s*y\s*\(\s*x\s*\)\s*=/, "y =")));
    } catch (e) {
      wrong(item, e);
    }
  });

  // Numbers that follow from other numbers, in an order that works.
  const order = [];
  const done = new Set();
  const sort = def => {
    if (done.has(def)) {
      return;
    }
    done.add(def);
    uses(def.tree).forEach(sort);
    order.push(def);
  };
  defs.forEach(sort);
  const fixed = order.filter(d => !d.params && !d.moves && !d.broken && d.tree.k != "point" && items[d.i].kind != "slider" && !lostIn(d.tree).length);
  const run = new Map(fixed.map(d => [d, d.tree.k == "list" ? null : compile(d.tree)]));

  const unroll = def => {
    const out = [];
    const v = t => compile(t)();
    for (const it of def.tree.items) {
      if (it.one) {
        out.push(v(it.one));
        continue;
      }
      const [a, b] = [v(it.from), v(it.to)];
      let step = it.step ? v(it.step) : it.next ? a - v(it.next) : b < a ? -1 : 1;
      if (!(step * (b - a) >= 0) || !step) {
        step = b < a ? -1 : 1;
      }
      for (let n = 0; n <= Math.min(200, (b - a) / step + 1e-9); n++) {
        out.push(a + n * step);
      }
    }
    return out.slice(0, 200);
  };
  /** Sets every number that isn't a slider. k: which one out of each list. */
  const refresh = (k = 0) => {
    for (const d of fixed) {
      if (d.tree.k == "list") {
        d.list = k && d.list ? d.list : unroll(d);
        d.value = d.list[Math.min(k, d.list.length - 1)];
      } else {
        d.value = run.get(d)();
      }
    }
  };
  refresh();
  /** How many curves a line makes: one for every value of a list it uses. */
  for (const item of items) {
    const lists = [...(item.uses ?? [])].filter(d => d.tree.k == "list");
    item.many = lists.length ? () => Math.max(1, Math.min(60, ...lists.map(d => d.list.length))) : () => 1;
    item.lists = lists;
  }
  return { items, defs, refresh, set: (name, v) => {
    const d = defs.get(name);
    d.value = v;
    d.tree.v = v;
    items[d.i].slider.value = v;
  } };
}

// ---- As LaTeX ----

const texName = s => {
  const m = /^([^_\d]+)_?(.*)$/.exec(s);
  const head = GREEKS.has(m[1]) ? `\\${m[1]}` : m[1].length > 1 ? `\\mathrm{${m[1]}}` : m[1];
  return m[2] ? `${head}_{${m[2]}}` : head;
};
const texNum = v => {
  const [m, e] = digits(v, 8);
  return v == Infinity ? "\\infty" : e ? `${m} \\times 10^{${e}}` : m;
};
const FTEX = { asin: "arcsin", acos: "arccos", atan: "arctan", sin: "sin", cos: "cos", tan: "tan", sec: "sec", csc: "csc", cot: "cot", sinh: "sinh", cosh: "cosh", tanh: "tanh", ln: "ln", log: "log", exp: "exp", min: "min", max: "max" };
const wrap = s => `\\left(${s}\\right)`;

/** A tree as LaTeX: [text, how tightly it holds together]. */
function tex(t, slim = false) {
  const go = s => tex(s, slim);
  const tight = (s, n) => {
    const [a, k] = go(s);
    return k < n ? wrap(a) : a;
  };
  switch (t.k) {
    case "num": return t.name ? [t.v == Infinity ? "\\infty" : t.name == "pi" ? "\\pi" : "e", 9] : [texNum(t.v), digits(t.v, 8)[1] ? 2 : 9];
    case "var": case "name": return [texName(t.name), 9];
    case "neg": return [`-${tight(t.a, 2)}`, 1.5];
    case "op": {
      if (t.o == "+" || t.o == "-") {
        const [b, k] = go(t.b);
        return [`${go(t.a)[0]} ${t.o} ${k < (t.o == "-" ? 1.6 : 1) || b[0] == "-" ? wrap(b) : b}`, 1];
      }
      if (t.o == "*") {
        const [a, b] = [tight(t.a, 1.5), tight(t.b, 2)];
        return [`${a}${/[\d}]$/.test(a) && /^\d/.test(b) ? " \\cdot " : /[a-zA-Z}\d]$/.test(a) && /^(?:\\left|\()/.test(b) ? "" : " \\, "}${b}`, 2];
      }
      if (t.o == "/") {
        return slim ? [`${tight(t.a, 1.5)}/${tight(t.b, 3)}`, 2] : [`\\frac{${go(t.a)[0]}}{${go(t.b)[0]}}`, 3];
      }
      const up = tex(t.b, true)[0];
      if (t.a.k == "fn" && TRIG.has(t.a.f) && t.b.k == "num") {
        return [`\\${t.a.f}^{${up}}${wrap(go(t.a.args[0])[0])}`, 4];
      }
      return [`${tight(t.a, 9)}^{${up}}`, 4];
    }
    case "fn": {
      const a = t.args.map(s => go(s)[0]);
      if (t.f == "sqrt") {
        return [`\\sqrt{${a[0]}}`, 9];
      }
      if (t.f == "cbrt" || t.f == "root") {
        return [`\\sqrt[${a[1] ?? 3}]{${a[0]}}`, 9];
      }
      if (t.f == "abs") {
        return [`\\left|${a[0]}\\right|`, 9];
      }
      if (t.f == "exp") {
        return [`e^{${tex(t.args[0], true)[0]}}`, 4];
      }
      if (t.f == "factorial") {
        return [`${tight(t.args[0], 9)}!`, 5];
      }
      if (t.f == "floor" || t.f == "ceil") {
        return [`\\left\\l${t.f} ${a[0]} \\right\\r${t.f}`, 9];
      }
      return [`${FTEX[t.f] ? `\\${FTEX[t.f]}` : `\\operatorname{${t.f}}`}${wrap(a.join(", "))}`, 4];
    }
    case "call": return [`${texName(t.def.name)}${"'".repeat(t.times)}${wrap(t.args.map(s => go(s)[0]).join(", "))}`, 5];
    case "diff": return [`\\frac{d${t.times > 1 ? `^{${t.times}}` : ""}}{d${texName(t.name)}${t.times > 1 ? `^{${t.times}}` : ""}} ${tight(t.a, 2)}`, 2];
    case "int": return [`\\int_{${go(t.a)[0]}}^{${go(t.b)[0]}} ${tight(t.body, 1.5)} \\, d${texName(t.name)}`, 1.5];
    case "over": return [`\\${t.f}_{${texName(t.name)}=${go(t.a)[0]}}^{${go(t.b)[0]}} ${tight(t.body, 1.5)}`, 1.5];
    case "cond": return [t.parts.map(([o, a, b], i) => `${i ? "" : go(a)[0]} ${{ "<=": "\\le", ">=": "\\ge", "<": "\\lt", ">": "\\gt" }[o] ?? o} ${go(b)[0]}`).join("").trim(), 0];
    case "case": {
      if (t.when.length == 1 && !t.other && isNum(t.when[0][1], 1)) {
        return [`\\left\\{${go(t.when[0][0])[0]}\\right\\}`, 9];
      }
      return [`\\begin{cases} ${[...t.when.map(([c, v]) => `${go(v)[0]} & ${go(c)[0]}`), ...(t.other ? [`${go(t.other)[0]} & \\text{otherwise}`] : [])].join(" \\\\ ")} \\end{cases}`, 9];
    }
    case "point": return [`\\left(${go(t.a)[0]}, \\, ${go(t.b)[0]}\\right)`, 9];
    case "list": return [`\\left[${t.items.map(i => (i.one ? go(i.one)[0] : `${go(i.from)[0]}, \\ldots, ${go(i.to)[0]}`)).join(", ")}\\right]`, 9];
  }
  return ["?", 9];
}

/** One line as LaTeX, or null if it can't be read. defs: from build(). */
export function lineTeX(source, defs) {
  try {
    const s = slider(source);
    if (s) {
      return `${texName(s.name)} = ${texNum(s.value)}`;
    }
    const m = HEAD.exec(source);
    const name = m && greek(m[1]);
    const params = m?.[2]?.split(",").map(p => greek(p.trim()));
    const own = m && (params ? name != "y" : name != "x" && name != "y");
    const r = new Reader(tokens(own ? source.slice(m[0].length) : source), defs, { n: 100 });
    params && (r.scope = new Map(params.map((p, i) => [p, 50 + i])));
    let out = own ? `${texName(name)}${params ? wrap(params.map(texName).join(", ")) : ""} = ` : "";
    r.ends = true;
    const t = r.is("[") ? r.atom() : r.relation();
    out += tex(t)[0];
    while (r.is("{")) {
      r.i++;
      out += ` \\, ${tex(r.cases())[0]}`;
    }
    r.end();
    return out;
  } catch {
    return null;
  }
}

export { number };
