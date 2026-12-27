/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Spreadsheet formulas: reading them, and working them out. No eval: a formula
 * becomes a tree of small functions.
 *
 * People write =SUM(B2:B9) or =Price*Qty. What's kept is the same text with
 * each reference replaced by the names of its columns and the identity of its
 * rows, so it goes on meaning the same cells whatever happens to the table.
 */

// ---- Values: numbers, text, true and false, null for empty, dates, errors ----

export class Dt {
  constructor(n) {
    this.n = n; // days, counted the way spreadsheets do
  }
}

const SAY = {
  "#DIV/0!": "This divides by zero, or by an empty cell.",
  "#VALUE!": "There's text where a number should be.",
  "#REF!": "This points to a cell, column or table that's gone.",
  "#NAME?": "There's a name here that isn't a column or a function.",
  "#N/A": "What it looks for isn't there.",
  "#NUM!": "There's no answer to this with these numbers.",
  "#CIRC!": "This depends on itself, so it can't be worked out.",
};
export class Err {
  constructor(code, why = SAY[code]) {
    this.code = code;
    this.why = why;
  }
}
/** Cells that have to be worked out first. */
export class Need {
  constructor(cells) {
    this.cells = cells; // [[column, row], ...]
  }
}
/** Something wrong with how it's written. at: where. */
export class Wrong extends Error {
  constructor(message, at = -1) {
    super(message);
    this.at = at;
  }
}
const bad = (code, why) => {
  throw new Err(code, why);
};

const DAY = 86400000;
const EPOCH = 25569;
const dateOf = d => new Date(Math.round((d.n - EPOCH) * DAY));
export const serial = (y, m, d, h = 0, i = 0, s = 0) => {
  const t = new Date(0);
  t.setUTCFullYear(y, m - 1, d);
  t.setUTCHours(h, i, s);
  return t.getTime() / DAY + EPOCH;
};
const ISO = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?)?$/;
function asDate(s) {
  const m = ISO.exec(s);
  if (!m || m[2] < 1 || m[2] > 12 || m[3] < 1 || m[3] > 31) {
    return null;
  }
  return new Dt(serial(+m[1], +m[2], +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)));
}
const two = n => String(n).padStart(2, "0");
export function iso(d) {
  const t = dateOf(d);
  if (Number.isNaN(t.getTime()) || t.getUTCFullYear() < 0 || t.getUTCFullYear() > 9999) {
    return bad("#NUM!");
  }
  const day = `${String(t.getUTCFullYear()).padStart(4, "0")}-${two(t.getUTCMonth() + 1)}-${two(t.getUTCDate())}`;
  const s = t.getUTCSeconds();
  return Math.abs(d.n - Math.round(d.n)) < 1e-7 ? day : `${day} ${two(t.getUTCHours())}:${two(t.getUTCMinutes())}${s ? `:${two(s)}` : ""}`;
}

const PLAIN = /^([-+]?)\s*([$€£]?)\s*(\d{1,3}(?:,\d{3})+(?:\.\d*)?|\d+\.?\d*(?:e[-+]?\d+)?|\.\d+(?:e[-+]?\d+)?)\s*(%?)$/i;
/** Text that's plainly a number, like "1,200" or "$5" or "3%". Null if it isn't. */
export function numeric(s) {
  const m = PLAIN.exec(s.trim());
  if (!m) {
    return null;
  }
  const n = Number(m[3].replaceAll(",", "")) * (m[1] == "-" ? -1 : 1);
  return m[4] ? n / 100 : n;
}

/** What a cell in the file means. */
export function norm(v) {
  if (typeof v == "string") {
    return v === "" ? null : v.length < 26 && v[4] == "-" ? asDate(v) ?? v : v;
  }
  return v == null || typeof v == "number" || typeof v == "boolean" ? v ?? null : "[data]";
}

function num(v) {
  if (typeof v == "number") {
    return v;
  }
  if (v == null) {
    return 0;
  }
  if (typeof v == "boolean") {
    return v ? 1 : 0;
  }
  if (v instanceof Dt) {
    return v.n;
  }
  if (v instanceof Err) {
    throw v;
  }
  if (v instanceof Block) {
    return num(v.one());
  }
  return numeric(v) ?? asDate(v.trim())?.n ?? bad("#VALUE!", `“${v.length > 40 ? `${v.slice(0, 40)}…` : v}” isn't a number.`);
}
export const plain = n => String(Number.isInteger(n) && Math.abs(n) < 1e15 ? n : Number(n.toPrecision(15))).replace("e", "E");
function str(v) {
  if (typeof v == "string") {
    return v;
  }
  if (v instanceof Err) {
    throw v;
  }
  return v == null ? "" : typeof v == "number" ? plain(v) : typeof v == "boolean" ? (v ? "TRUE" : "FALSE") : v instanceof Dt ? iso(v) : str(v.one());
}
function truth(v) {
  if (typeof v == "string") {
    const s = v.trim().toLowerCase();
    return s == "true" ? true : s == "false" ? false : num(v) != 0;
  }
  return num(v) != 0;
}
const near = (a, b) => a === b || (Math.abs(a - b) <= Math.abs(a) * 1e-15 * 4 && Number(a.toPrecision(15)) === Number(b.toPrecision(15)));
/** Takes off what's only rounding: 1.1-1-0.1 is 0. */
const tidy = (r, a) => (r !== 0 && Math.abs(r) < Math.abs(a) * 3.6e-15 ? 0 : r);

/** Less, same or more. Text doesn't care about capitals. */
function compare(a, b) {
  if (a instanceof Err || b instanceof Err) {
    throw a instanceof Err ? a : b;
  }
  if (a instanceof Dt && typeof b == "string") {
    b = asDate(b.trim()) ?? b;
  } else if (b instanceof Dt && typeof a == "string") {
    a = asDate(a.trim()) ?? a;
  }
  if (a == null) {
    a = typeof b == "string" ? "" : 0;
  }
  if (b == null) {
    b = typeof a == "string" ? "" : 0;
  }
  const [s, t] = [typeof a == "string", typeof b == "string"];
  if (s && t) {
    const [x, y] = [a.toLowerCase(), b.toLowerCase()];
    return x == y ? 0 : x.localeCompare(y) || (x < y ? -1 : 1);
  }
  if (s != t) {
    // A number that sits in a text column is still a number.
    const n = numeric(s ? a : b);
    if (n === null) {
      return s ? 1 : -1;
    }
    return s ? compare(n, b) : compare(a, n);
  }
  const [x, y] = [num(a), num(b)];
  return near(x, y) ? 0 : x < y ? -1 : 1;
}

// ---- Blocks of values ----

/** Anything with rows and columns. at(i, j) may be an Err. */
class Block {
  constructor(h, w, at) {
    Object.assign(this, { h, w, at });
  }
  one() {
    return this.h && this.w ? this.at(0, 0) : null;
  }
  *[Symbol.iterator]() {
    for (let i = 0; i < this.h; i++) {
      for (let j = 0; j < this.w; j++) {
        yield this.at(i, j);
      }
    }
  }
}
/** Cells of a table. cols: its columns, from row r1 up to and with r2. */
export class Range extends Block {
  constructor(sheet, c1, c2, r1, r2) {
    super(Math.max(0, r2 - r1 + 1), c2 - c1 + 1, null);
    // Only after ready(), when everything in it is known.
    this.at = (i, j) => sheet.cols[c1 + j].val[r1 + i] ?? null;
    Object.assign(this, { sheet, c1, c2, r1, r2 });
  }
  /** All that's missing at once, or a long column would be asked for one by one. */
  ready() {
    const need = [];
    for (let c = this.c1; c <= this.c2; c++) {
      this.sheet.missing(c, this.r1, this.r2, need);
    }
    if (need.length) {
      throw new Need(need);
    }
    return this;
  }
}
const isBlock = v => v instanceof Block;
const block = rows => new Block(rows.length, rows[0]?.length ?? 0, (i, j) => rows[i][j] ?? null);

/** Every number in the arguments. Text and empty cells in a range don't count, like in any spreadsheet. */
function* numbers(args) {
  for (const a of args) {
    if (isBlock(a)) {
      for (const v of a) {
        if (typeof v == "number") {
          yield v;
        } else if (v instanceof Err) {
          throw v;
        } else if (v instanceof Dt) {
          yield v.n;
        } else if (typeof v == "string") {
          const n = /^\s*0\d/.test(v) ? null : numeric(v);
          if (n !== null) {
            yield n;
          }
        }
      }
    } else if (a != null) {
      yield num(a);
    }
  }
}
/** Did all of it come from dates? Then the answer is one as well. */
function dated(args) {
  let some = false;
  for (const a of args) {
    for (const v of isBlock(a) ? a : [a]) {
      if (v instanceof Dt) {
        some = true;
      } else if (typeof v == "number") {
        return false;
      }
      if (some && isBlock(a) && a.h > 50) {
        return true;
      }
    }
  }
  return some;
}
const all = args => [...numbers(args)];
function* values(args) {
  for (const a of args) {
    isBlock(a) ? yield* a : yield a;
  }
}

function sum(args) {
  // Keeps what's lost to rounding, so 0.1 ten times is 1.
  let [s, c] = [0, 0];
  const add = n => {
    const t = s + n;
    c += Math.abs(s) >= Math.abs(n) ? s - t + n : n - t + s;
    s = t;
  };
  for (const a of args) {
    if (a instanceof Range) {
      // Running totals look at the same cells over and over, so this has to be quick.
      for (let k = a.c1; k <= a.c2; k++) {
        const { val } = a.sheet.cols[k];
        for (let i = a.r1; i <= a.r2; i++) {
          const v = val[i];
          if (typeof v == "number") {
            add(v);
          } else if (v != null && typeof v != "boolean") {
            for (const n of numbers([block([[v]])])) {
              add(n);
            }
          }
        }
      }
    } else {
      for (const n of numbers([a])) {
        add(n);
      }
    }
  }
  return Number.isFinite(s) ? s + c : bad("#NUM!");
}

// ---- Conditions like ">5" or "tan*" ----

function wild(s) {
  let re = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c == "~" && "*?~".includes(s[i + 1] ?? "-")) {
      re += `\\${s[++i]}`;
    } else {
      re += c == "*" ? "[\\s\\S]*" : c == "?" ? "[\\s\\S]" : c.replace(/[.+^${}()|[\]\\/]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`, "i");
}
function test(want) {
  if (isBlock(want)) {
    want = want.one();
  }
  if (want instanceof Err) {
    throw want;
  }
  if (typeof want != "string") {
    want = want ?? 0;
    return v => v != null && !(v instanceof Err) && (typeof v != "string" || numeric(v) !== null) && compare(v, want) == 0;
  }
  const [, op = "", rest] = /^(<>|<=|>=|<|>|=)?([\s\S]*)$/.exec(want);
  const x = numeric(rest) ?? asDate(rest.trim()) ?? (/^true$/i.test(rest) ? true : /^false$/i.test(rest) ? false : rest);
  if (op == "" || op == "=" || op == "<>") {
    let is;
    if (rest === "") {
      is = op == "" ? v => v == null || v === "" : v => v == null;
    } else if (typeof x == "string") {
      const re = wild(rest);
      is = v => typeof v == "string" && re.test(v);
    } else {
      is = v => v != null && !(v instanceof Err) && (typeof v != "string" || numeric(v) !== null || asDate(v)) && compare(v, x) == 0;
    }
    return op == "<>" ? v => !is(v) : is;
  }
  return v => {
    if (v == null || v instanceof Err || (typeof v == "string" && numeric(v) === null) != (typeof x == "string")) {
      return false;
    }
    const c = compare(v, x);
    return op == "<" ? c < 0 : op == ">" ? c > 0 : op == "<=" ? c <= 0 : c >= 0;
  };
}
/** Goes through the places where all conditions hold: pairs of range, condition. */
function* where(pairs) {
  const [first] = pairs;
  if (!pairs.length || pairs.length % 2 || !isBlock(first)) {
    bad("#VALUE!", "It needs a range and a condition for each.");
  }
  const tests = [];
  for (let i = 0; i < pairs.length; i += 2) {
    const r = pairs[i];
    if (!isBlock(r) || r.h != first.h || r.w != first.w) {
      bad("#VALUE!", "The ranges should be the same size.");
    }
    tests.push([r, test(pairs[i + 1])]);
  }
  for (let i = 0; i < first.h; i++) {
    for (let j = 0; j < first.w; j++) {
      if (tests.every(([r, t]) => t(r.at(i, j)))) {
        yield [i, j];
      }
    }
  }
}
function* picked(from, pairs) {
  for (const [i, j] of where(pairs)) {
    if (i < from.h && j < from.w) {
      yield* numbers([block([[from.at(i, j)]])]);
    }
  }
}

// ---- Text and dates the way TEXT() shows them ----

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function shown(v, f) {
  if (typeof v == "string") {
    const d = asDate(v) ?? numeric(v);
    if (d === null) {
      return v;
    }
    v = d;
  }
  if (/^general$/i.test(f) || f === "") {
    return f === "" ? "" : str(v);
  }
  const bare = f.replace(/"[^"]*"|\\./g, "");
  if (/[ymdhs]/i.test(bare) && !/[0#]/.test(bare)) {
    const t = dateOf(new Dt(num(v) + 1e-9));
    const noon = /am\/pm|a\/p/i.test(bare);
    let hours = false;
    return f.replace(/"([^"]*)"|\\(.)|am\/pm|a\/p|y+|m+|d+|h+|s+/gi, (all, q, esc, at) => {
      if (q !== undefined || esc !== undefined) {
        return q ?? esc;
      }
      const n = all.length;
      const k = all[0].toLowerCase();
      if (/^a/i.test(all)) {
        return t.getUTCHours() < 12 ? (n > 3 ? "AM" : "A") : n > 3 ? "PM" : "P";
      }
      const pad = x => (n > 1 ? two(x) : String(x));
      if (k == "y") {
        return n > 2 ? String(t.getUTCFullYear()) : two(t.getUTCFullYear() % 100);
      }
      if (k == "d") {
        return n > 3 ? DAYS[t.getUTCDay()] : n == 3 ? DAYS[t.getUTCDay()].slice(0, 3) : pad(t.getUTCDate());
      }
      if (k == "h") {
        hours = true;
        return pad(noon ? t.getUTCHours() % 12 || 12 : t.getUTCHours());
      }
      if (k == "s") {
        return pad(t.getUTCSeconds());
      }
      // An m next to hours or seconds is minutes.
      if (n < 3 && ((hours && /h+[^a-z]*$/i.test(f.slice(0, at))) || /^[^a-z]*s/i.test(f.slice(at + n)))) {
        return pad(t.getUTCMinutes());
      }
      return n > 4 ? MONTHS[t.getUTCMonth()][0] : n > 3 ? MONTHS[t.getUTCMonth()] : n == 3 ? MONTHS[t.getUTCMonth()].slice(0, 3) : pad(t.getUTCMonth() + 1);
    });
  }
  let n = num(v);
  const parts = f.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  let part = parts[0];
  let minus = n < 0 ? "-" : "";
  if (n < 0 && parts[1] != null) {
    [part, minus] = [parts[1], ""];
  } else if (n === 0 && parts[2] != null) {
    part = parts[2];
  }
  n = Math.abs(n);
  const m = /^((?:"[^"]*"|\\.|[^"\\0#?.])*)([0#?][0#?,]*)?(?:(\.)([0#?]*))?(e[+-]0+)?((?:"[^"]*"|\\.|[^"\\])*)$/i.exec(part);
  if (!m) {
    return minus + str(n);
  }
  const lit = s => (s ?? "").replace(/"([^"]*)"|\\(.)|_./g, (_, q, e) => q ?? e ?? " ");
  let [, pre, int, point, frac = "", exp, post] = m;
  if (int == null && !point) {
    return lit(pre + post);
  }
  int ??= "";
  const pct = (pre + post).replace(/"[^"]*"/g, "").split("%").length - 1;
  n *= 100 ** pct;
  const thousands = /,+$/.exec(int)?.[0].length ?? 0;
  n /= 1000 ** thousands;
  const comma = /,[0#?]/.test(int);
  const least = (int.match(/0/g) ?? []).length;
  let e = 0;
  if (exp && n) {
    e = Math.floor(Math.log10(n));
    n /= 10 ** e;
    if (Number(n.toFixed(frac.length)) >= 10) {
      n /= 10;
      e++;
    }
  }
  let [a, b = ""] = fixed(n, frac.length).split(".");
  a = a.replace(/^0+(?=\d)/, "").padStart(least, "0");
  if (!least && a == "0") {
    a = "";
  }
  if (comma) {
    a = a.replace(/\B(?=(\d{3})+$)/g, ",");
  }
  const keep = frac.lastIndexOf("0") + 1;
  while (b.length > keep && b.endsWith("0")) {
    b = b.slice(0, -1);
  }
  if (minus && !/[1-9]/.test(a + b)) {
    minus = "";
  }
  const x = exp ? `${exp[0]}${e < 0 ? "-" : exp[1] == "+" ? "+" : ""}${String(Math.abs(e)).padStart(exp.length - 2, "0")}` : "";
  return `${minus}${lit(pre)}${a}${point && (b || keep) ? `.${b}` : point && frac === "" ? "." : ""}${x}${lit(post)}`;
}
/** Rounds the way people do: 2.675 to two places is 2.68. */
function round(x, d, how = Math.round) {
  d = Math.trunc(d);
  if (!Number.isFinite(x) || d > 15) {
    return x;
  }
  const s = Math.sign(x);
  const p = 10 ** Math.abs(d);
  const big = d >= 0 ? Math.abs(x) * p : Math.abs(x) / p;
  const r = how(Number(big.toPrecision(15)));
  const out = d >= 0 ? r / p : r * p;
  return s * (Number.isFinite(out) ? out : 0) || 0;
}
const fixed = (n, d) => (n < 1e15 ? round(n, d).toFixed(Math.min(30, d)) : n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 0 }));

const day = v => (v instanceof Dt ? v : typeof v == "string" ? asDate(v.trim()) ?? new Dt(num(v)) : new Dt(num(v)));
const ymd = v => {
  const t = dateOf(new Dt(Math.floor(day(v).n + 1e-9)));
  return Number.isNaN(t.getTime()) ? bad("#NUM!") : [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), t.getUTCDay()];
};
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
function months(v, n, end = false) {
  const [y, m, d] = ymd(v);
  const t = y * 12 + m - 1 + Math.trunc(n);
  const [y2, m2] = [Math.floor(t / 12), (((t % 12) + 12) % 12) + 1];
  return new Dt(serial(y2, m2, end ? lastDay(y2, m2) : Math.min(d, lastDay(y2, m2))));
}
const offDays = a => new Set(a == null ? [] : [...values([a])].filter(v => v != null).map(v => Math.floor(day(v).n)));
const works = (n, off) => ![0, 6].includes((((n - 1) % 7) + 7) % 7) && !off.has(n);

// ---- Statistics and money ----

const mean = a => (a.length ? sum([block([a])]) / a.length : bad("#DIV/0!", "There are no numbers here to take the average of."));
function spread(a, less) {
  if (a.length <= less) {
    bad("#DIV/0!", less ? "It needs at least two numbers." : "There are no numbers here.");
  }
  const m = mean(a);
  return a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - less);
}
function percentile(a, p) {
  a = a.sort((x, y) => x - y);
  if (!a.length || p < 0 || p > 1) {
    bad("#NUM!");
  }
  const k = (a.length - 1) * p;
  const i = Math.floor(k + 1e-12);
  return a[i] + (k - i) * ((a[i + 1] ?? a[i]) - a[i]);
}
function pairs(y, x) {
  if (!isBlock(y) || !isBlock(x) || y.h * y.w != x.h * x.w) {
    bad("#N/A", "The two ranges should be the same size.");
  }
  const [a, b, ok] = [[...y], [...x], v => typeof v == "number" || v instanceof Dt || (typeof v == "string" && numeric(v) !== null)];
  const both = a.map((v, i) => [v, b[i]]).filter(p => p.every(ok)).map(p => p.map(num));
  if (both.length < 2) {
    bad("#DIV/0!", "It needs at least two pairs of numbers.");
  }
  const [my, mx] = [mean(both.map(p => p[0])), mean(both.map(p => p[1]))];
  let [xy, xx, yy] = [0, 0, 0];
  for (const [v, w] of both) {
    xy += (v - my) * (w - mx);
    xx += (w - mx) ** 2;
    yy += (v - my) ** 2;
  }
  return { my, mx, xy, xx, yy, n: both.length };
}
const over = (a, b) => (b === 0 ? bad("#DIV/0!") : a / b);

const fv = (r, n, p, v, t) => (r === 0 ? -(v + p * n) : -(v * (1 + r) ** n + (p * (1 + r * t) * ((1 + r) ** n - 1)) / r));
const pmt = (r, n, v, f, t) => (n === 0 ? bad("#NUM!") : r === 0 ? -(v + f) / n : (-(v * (1 + r) ** n + f) * r) / ((1 + r * t) * ((1 + r) ** n - 1)));
/** Where f crosses zero, near a guess. */
function solve(f, guess) {
  let x = guess;
  for (let i = 0; i < 80; i++) {
    const y = f(x);
    const d = (f(x + 1e-6) - f(x - 1e-6)) / 2e-6;
    const next = x - y / d;
    if (!Number.isFinite(next) || next <= -1) {
      break;
    }
    if (Math.abs(next - x) < 1e-12) {
      return next;
    }
    x = next;
  }
  let [a, b] = [-0.9999, 0.1];
  while (f(a) * f(b) > 0 && b < 1e6) {
    b *= 2;
  }
  if (!(f(a) * f(b) <= 0)) {
    bad("#NUM!");
  }
  for (let i = 0; i < 200; i++) {
    const m = (a + b) / 2;
    f(a) * f(m) <= 0 ? (b = m) : (a = m);
  }
  return (a + b) / 2;
}

function gcd(a, b) {
  while (b) {
    [a, b] = [b, a % b];
  }
  return a;
}
const whole = n => {
  const k = Math.trunc(num(n));
  return k < 0 ? bad("#NUM!") : k;
};
function choose(n, k) {
  if (k > n || k < 0) {
    return bad("#NUM!");
  }
  let r = 1;
  for (let i = 1; i <= Math.min(k, n - k); i++) {
    r = (r * (n - Math.min(k, n - k) + i)) / i;
  }
  return Math.round(r);
}
const real = n => (Number.isFinite(n) ? n : bad("#NUM!"));

// ---- Looking things up ----

const line = b => (!isBlock(b) ? bad("#VALUE!", "It needs a range here.") : b.w == 1 ? [b.h, i => b.at(i, 0)] : b.h == 1 ? [b.w, i => b.at(0, i)] : bad("#N/A", "Pick one row or one column to look in."));
/** kind: 0 the same, 1 the last that's not more (sorted), -1 the last that's not less. */
function find(want, [n, at], kind) {
  if (want instanceof Err) {
    throw want;
  }
  const re = kind == 0 && typeof want == "string" && /[*?~]/.test(want) ? wild(want) : null;
  const like = v => v != null && !(v instanceof Err) && (typeof v == "string") == (typeof want == "string");
  if (kind == 0) {
    for (let i = 0; i < n; i++) {
      const v = at(i);
      if (v != null && !(v instanceof Err) && (re ? typeof v == "string" && re.test(v) : (like(v) || typeof v != typeof want) && compare(v, want) == 0)) {
        return i;
      }
    }
    return -1;
  }
  let hit = -1;
  for (let i = 0; i < n; i++) {
    const v = at(i);
    if (like(v)) {
      const c = compare(v, want) * kind;
      if (c > 0) {
        break;
      }
      hit = i;
    }
  }
  return hit;
}
const gone = want => bad("#N/A", `“${str(want)}” isn't there.`);

// ---- Every function ----

// S: works on single values, and on every cell of a range where one is asked for.
// A: takes ranges. L: decides itself what to work out.
const S = (min, max, fn, how = {}) => ({ kind: "S", min, max, fn, ...how });
const A = (min, max, fn) => ({ kind: "A", min, max, fn });
const L = (min, max, fn) => ({ kind: "L", min, max, fn });
const maths = f => S(1, 1, v => real(f(num(v))));
const kept = (v, n) => (v instanceof Dt ? new Dt(n) : n);
const MANY = 254;

export const FUNCTIONS = {
  __proto__: null,
  SUM: A(1, MANY, a => sum(a)),
  AVERAGE: A(1, MANY, a => (n => (dated(a) ? new Dt(n) : n))(mean(all(a)))),
  MIN: A(1, MANY, a => { let m = Infinity; for (const n of numbers(a)) { m = Math.min(m, n); } return m == Infinity ? 0 : dated(a) ? new Dt(m) : m; }),
  MAX: A(1, MANY, a => { let m = -Infinity; for (const n of numbers(a)) { m = Math.max(m, n); } return m == -Infinity ? 0 : dated(a) ? new Dt(m) : m; }),
  COUNT: A(1, MANY, a => { let n = 0; for (const x of a) { if (isBlock(x)) { for (const v of x) { n += typeof v == "number" || v instanceof Dt || (typeof v == "string" && !/^\s*0\d/.test(v) && numeric(v) !== null); } } else { n += x != null && !(typeof x == "string" && numeric(x) === null); } } return n; }),
  COUNTA: A(1, MANY, a => { let n = 0; for (const v of values(a)) { n += v != null; } return n; }),
  COUNTBLANK: A(1, 1, a => { let n = 0; for (const v of values(a)) { n += v == null || v === ""; } return n; }),
  PRODUCT: A(1, MANY, a => real(all(a).reduce((x, y) => x * y, 1))),
  SUMPRODUCT: A(1, MANY, a => {
    const b = a.map(x => (isBlock(x) ? x : block([[x]])));
    b.some(x => x.h != b[0].h || x.w != b[0].w) && bad("#VALUE!", "The ranges should be the same size.");
    let s = 0;
    for (let i = 0; i < b[0].h; i++) {
      for (let j = 0; j < b[0].w; j++) {
        s += b.reduce((p, x) => { const v = x.at(i, j); if (v instanceof Err) { throw v; } return p * (typeof v == "string" ? numeric(v) ?? 0 : num(v)); }, 1);
      }
    }
    return s;
  }),
  SUMSQ: A(1, MANY, a => all(a).reduce((s, x) => s + x * x, 0)),
  COUNTIF: A(2, 2, a => { let n = 0; for (const _ of where(a)) { n++; } return n; }),
  COUNTIFS: A(2, MANY, a => { let n = 0; for (const _ of where(a)) { n++; } return n; }),
  SUMIF: A(2, 3, ([r, w, s]) => sum([block([[...picked(isBlock(s) ? s : r, [r, w])]])])),
  SUMIFS: A(3, MANY, ([s, ...w]) => (!isBlock(s) ? bad("#VALUE!") : sum([block([[...picked(s, w)]])]))),
  AVERAGEIF: A(2, 3, ([r, w, s]) => mean([...picked(isBlock(s) ? s : r, [r, w])])),
  AVERAGEIFS: A(3, MANY, ([s, ...w]) => mean([...picked(s, w)])),
  MINIFS: A(3, MANY, ([s, ...w]) => { const v = [...picked(s, w)]; return v.length ? v.reduce((x, y) => Math.min(x, y)) : 0; }),
  MAXIFS: A(3, MANY, ([s, ...w]) => { const v = [...picked(s, w)]; return v.length ? v.reduce((x, y) => Math.max(x, y)) : 0; }),
  MEDIAN: A(1, MANY, a => percentile(all(a), 0.5)),
  MODE: A(1, MANY, a => { const m = new Map(); all(a).forEach(x => m.set(x, (m.get(x) ?? 0) + 1)); const top = Math.max(0, ...m.values()); return top < 2 ? bad("#N/A", "No number comes up more than once.") : [...m].find(([, n]) => n == top)[0]; }),
  STDEV: A(1, MANY, a => Math.sqrt(spread(all(a), 1))),
  "STDEV.P": A(1, MANY, a => Math.sqrt(spread(all(a), 0))),
  VAR: A(1, MANY, a => spread(all(a), 1)),
  "VAR.P": A(1, MANY, a => spread(all(a), 0)),
  AVEDEV: A(1, MANY, a => { const v = all(a); const m = mean(v); return mean(v.map(x => Math.abs(x - m))); }),
  GEOMEAN: A(1, MANY, a => { const v = all(a); return v.some(x => x <= 0) || !v.length ? bad("#NUM!") : Math.exp(mean(v.map(Math.log))); }),
  LARGE: A(2, 2, ([r, k]) => all([r]).sort((x, y) => y - x)[Math.trunc(num(k)) - 1] ?? bad("#NUM!")),
  SMALL: A(2, 2, ([r, k]) => all([r]).sort((x, y) => x - y)[Math.trunc(num(k)) - 1] ?? bad("#NUM!")),
  RANK: A(2, 3, ([x, r, up]) => { const v = all([r]); const n = num(x); return v.some(y => near(y, n)) ? 1 + v.filter(y => !near(y, n) && (num(up) ? y < n : y > n)).length : gone(x); }),
  PERCENTILE: A(2, 2, ([r, p]) => percentile(all([r]), num(p))),
  QUARTILE: A(2, 2, ([r, q]) => percentile(all([r]), Math.trunc(num(q)) / 4)),
  CORREL: A(2, 2, ([y, x]) => { const p = pairs(y, x); return over(p.xy, Math.sqrt(p.xx * p.yy)); }),
  SLOPE: A(2, 2, ([y, x]) => { const p = pairs(y, x); return over(p.xy, p.xx); }),
  INTERCEPT: A(2, 2, ([y, x]) => { const p = pairs(y, x); return p.my - over(p.xy, p.xx) * p.mx; }),
  RSQ: A(2, 2, ([y, x]) => { const p = pairs(y, x); return over(p.xy ** 2, p.xx * p.yy); }),
  FORECAST: A(3, 3, ([at, y, x]) => { const p = pairs(y, x); return p.my + over(p.xy, p.xx) * (num(at) - p.mx); }),

  IF: L(1, 3, ([c, a, b], x, go) => (truth(c.s(x)) ? (a ? go(a) : true) : b ? go(b) : false)),
  IFS: L(2, MANY, (a, x, go) => { for (let i = 0; i + 1 < a.length; i += 2) { if (truth(a[i].s(x))) { return go(a[i + 1]); } } return bad("#N/A", "None of the conditions holds."); }),
  IFERROR: L(2, 2, ([a, b], x, go) => { try { const v = go(a); if (v instanceof Err) { throw v; } return v; } catch (e) { if (e instanceof Err) { return go(b); } throw e; } }),
  IFNA: L(2, 2, ([a, b], x, go) => { try { return go(a); } catch (e) { if (e instanceof Err && e.code == "#N/A") { return go(b); } throw e; } }),
  SWITCH: L(3, MANY, (a, x, go) => { const v = a[0].s(x); let i = 1; for (; i + 1 < a.length; i += 2) { if (compare(v, a[i].s(x)) == 0) { return go(a[i + 1]); } } return i < a.length ? go(a[i]) : gone(v); }),
  CHOOSE: L(2, MANY, (a, x, go) => { const k = Math.trunc(num(a[0].s(x))); return k > 0 && k < a.length ? go(a[k]) : bad("#VALUE!", "There aren't that many to choose from."); }),
  AND: A(1, MANY, a => { let any = false; for (const v of values(a)) { if (v instanceof Err) { throw v; } if (v != null && !(typeof v == "string" && !/^\s*(true|false)\s*$/i.test(v) && numeric(v) === null)) { any = true; if (!truth(v)) { return false; } } } return any || bad("#VALUE!"); }),
  OR: A(1, MANY, a => { let any = false; for (const v of values(a)) { if (v instanceof Err) { throw v; } if (v != null && !(typeof v == "string" && !/^\s*(true|false)\s*$/i.test(v) && numeric(v) === null)) { any = true; if (truth(v)) { return true; } } } return any ? false : bad("#VALUE!"); }),
  XOR: A(1, MANY, a => [...values(a)].filter(v => v != null && truth(v)).length % 2 == 1),
  NOT: S(1, 1, v => !truth(v)),
  TRUE: S(0, 0, () => true),
  FALSE: S(0, 0, () => false),

  ROUND: S(1, 2, (v, d) => kept(v, round(num(v), num(d)))),
  ROUNDUP: S(1, 2, (v, d) => round(num(v), num(d), Math.ceil)),
  ROUNDDOWN: S(1, 2, (v, d) => round(num(v), num(d), Math.floor)),
  TRUNC: S(1, 2, (v, d) => kept(v, round(num(v), num(d), Math.floor))),
  INT: S(1, 1, v => kept(v, Math.floor(Number(num(v).toPrecision(15))))),
  MROUND: S(2, 2, (v, m) => { const [x, y] = [num(v), num(m)]; return y === 0 ? 0 : x * y < 0 ? bad("#NUM!") : round(round(x / y, 0) * y, 12); }),
  CEILING: S(1, 2, (v, m) => { const [x, y] = [num(v), m == null ? 1 : Math.abs(num(m))]; return y === 0 ? 0 : round(Math.ceil(Number((x / y).toPrecision(15))) * y, 12); }),
  FLOOR: S(1, 2, (v, m) => { const [x, y] = [num(v), m == null ? 1 : Math.abs(num(m))]; return y === 0 ? bad("#DIV/0!") : round(Math.floor(Number((x / y).toPrecision(15))) * y, 12); }),
  EVEN: S(1, 1, v => { const x = num(v); return Math.sign(x) * Math.ceil(Math.abs(x) / 2) * 2 || 0; }),
  ODD: S(1, 1, v => { const x = num(v); return (x < 0 ? -1 : 1) * (Math.ceil((Math.max(1, Math.abs(x)) - 1) / 2) * 2 + 1); }),
  ABS: maths(Math.abs),
  SIGN: maths(Math.sign),
  SQRT: maths(Math.sqrt),
  EXP: maths(Math.exp),
  LN: maths(x => (x > 0 ? Math.log(x) : NaN)),
  LOG10: maths(x => (x > 0 ? Math.log10(x) : NaN)),
  LOG: S(1, 2, (v, b) => { const [x, y] = [num(v), b == null ? 10 : num(b)]; return x <= 0 || y <= 0 ? bad("#NUM!") : y == 10 ? Math.log10(x) : y == 2 ? Math.log2(x) : over(Math.log(x), Math.log(y)); }),
  POWER: S(2, 2, (a, b) => power(num(a), num(b))),
  MOD: S(2, 2, (a, b) => { const [x, y] = [num(a), num(b)]; return y === 0 ? bad("#DIV/0!") : tidy(x - y * Math.floor(Number((x / y).toPrecision(15))), x); }),
  QUOTIENT: S(2, 2, (a, b) => Math.trunc(over(num(a), num(b)))),
  PI: S(0, 0, () => Math.PI),
  SIN: maths(Math.sin), COS: maths(Math.cos), TAN: maths(Math.tan), ASIN: maths(Math.asin), ACOS: maths(Math.acos), ATAN: maths(Math.atan),
  SINH: maths(Math.sinh), COSH: maths(Math.cosh), TANH: maths(Math.tanh), ASINH: maths(Math.asinh), ACOSH: maths(Math.acosh), ATANH: maths(Math.atanh),
  ATAN2: S(2, 2, (x, y) => (num(x) === 0 && num(y) === 0 ? bad("#DIV/0!") : Math.atan2(num(y), num(x)))),
  RADIANS: maths(x => (x * Math.PI) / 180),
  DEGREES: maths(x => (x * 180) / Math.PI),
  FACT: S(1, 1, v => { let r = 1; for (let i = 2, n = whole(v); i <= n; i++) { r *= i; if (r == Infinity) { return bad("#NUM!"); } } return r; }),
  COMBIN: S(2, 2, (n, k) => choose(whole(n), whole(k))),
  PERMUT: S(2, 2, (n, k) => { let [a, b, r] = [whole(n), whole(k), 1]; if (b > a) { return bad("#NUM!"); } for (; b > 0; b--) { r *= a--; } return r; }),
  GCD: A(1, MANY, a => all(a).map(whole).reduce(gcd, 0)),
  LCM: A(1, MANY, a => all(a).map(whole).reduce((x, y) => (x && y ? (x / gcd(x, y)) * y : 0), 1)),

  LEN: S(1, 1, v => str(v).length),
  LEFT: S(1, 2, (v, n) => str(v).slice(0, n == null ? 1 : whole(n))),
  RIGHT: S(1, 2, (v, n) => { const k = n == null ? 1 : whole(n); return k ? str(v).slice(-k) : ""; }),
  MID: S(3, 3, (v, a, n) => { const i = whole(a); return i < 1 ? bad("#VALUE!", "It starts counting at 1.") : str(v).slice(i - 1, i - 1 + whole(n)); }),
  UPPER: S(1, 1, v => str(v).toUpperCase()),
  LOWER: S(1, 1, v => str(v).toLowerCase()),
  PROPER: S(1, 1, v => str(v).toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_, a, b) => a + b.toUpperCase())),
  TRIM: S(1, 1, v => str(v).replace(/ +/g, " ").replace(/^ | $/g, "")),
  CONCAT: A(1, MANY, a => [...values(a)].map(str).join("")),
  TEXTJOIN: A(3, MANY, ([d, skip, ...a]) => [...values(a)].map(str).filter(s => s || !truth(skip)).join(str(d))),
  SUBSTITUTE: S(3, 4, (v, a, b, k) => {
    const [s, from, to] = [str(v), str(a), str(b)];
    if (!from) {
      return s;
    }
    if (k == null) {
      return s.replaceAll(from, () => to);
    }
    const parts = s.split(from);
    const n = whole(k);
    return n < 1 ? bad("#VALUE!") : n >= parts.length ? s : parts.slice(0, n).join(from) + to + parts.slice(n).join(from);
  }),
  REPLACE: S(4, 4, (v, a, n, b) => { const [s, i] = [str(v), whole(a) - 1]; return i < 0 ? bad("#VALUE!") : s.slice(0, i) + str(b) + s.slice(i + whole(n)); }),
  FIND: S(2, 3, (a, v, from) => { const i = str(v).indexOf(str(a), from == null ? 0 : whole(from) - 1); return i < 0 ? bad("#VALUE!", `“${str(a)}” isn't in there.`) : i + 1; }),
  SEARCH: S(2, 3, (a, v, from) => {
    const k = from == null ? 0 : whole(from) - 1;
    const re = new RegExp(wild(str(a)).source.slice(1, -1).replaceAll("[\\s\\S]*", "[\\s\\S]*?"), "i");
    const m = re.exec(str(v).slice(k));
    return m ? m.index + k + 1 : bad("#VALUE!", `“${str(a)}” isn't in there.`);
  }),
  REPT: S(2, 2, (v, n) => { const [s, k] = [str(v), whole(n)]; return s.length * k > 32767 ? bad("#VALUE!") : s.repeat(k); }),
  EXACT: S(2, 2, (a, b) => str(a) === str(b)),
  TEXT: S(2, 2, (v, f) => shown(v ?? 0, str(f))),
  VALUE: S(1, 1, v => (v instanceof Dt ? v.n : num(v))),
  CHAR: S(1, 1, v => { const n = whole(v); return n > 0 && n < 65536 ? String.fromCharCode(n) : bad("#VALUE!"); }),
  CODE: S(1, 1, v => str(v).charCodeAt(0) || bad("#VALUE!")),

  TODAY: S(0, 0, (...a) => new Dt(Math.floor(now(a)))),
  NOW: S(0, 0, (...a) => new Dt(now(a))),
  DATE: S(3, 3, (y, m, d) => { const k = Math.trunc(num(y)); return new Dt(serial(k < 1900 ? k + 1900 : k, Math.trunc(num(m)), Math.trunc(num(d)))); }),
  DATEVALUE: S(1, 1, v => (v instanceof Dt ? new Dt(Math.floor(v.n)) : asDate(str(v).trim()) ?? bad("#VALUE!", "Write dates like 2027-01-31."))),
  TIME: S(3, 3, (h, m, s) => ((((num(h) * 3600 + num(m) * 60 + num(s)) / 86400) % 1) + 1) % 1),
  YEAR: S(1, 1, v => ymd(v)[0]),
  MONTH: S(1, 1, v => ymd(v)[1]),
  DAY: S(1, 1, v => ymd(v)[2]),
  HOUR: S(1, 1, v => dateOf(new Dt(day(v).n + 1e-9)).getUTCHours()),
  MINUTE: S(1, 1, v => dateOf(new Dt(day(v).n + 1e-9)).getUTCMinutes()),
  SECOND: S(1, 1, v => dateOf(new Dt(day(v).n + 1e-9)).getUTCSeconds()),
  WEEKDAY: S(1, 2, (v, k) => { const d = ymd(v)[3]; const t = k == null ? 1 : num(k); return t == 1 ? d + 1 : t == 2 ? ((d + 6) % 7) + 1 : t == 3 ? (d + 6) % 7 : bad("#NUM!"); }),
  ISOWEEKNUM: S(1, 1, v => { const n = Math.floor(day(v).n); const thu = n - ((((n - 2) % 7) + 7) % 7) + 3; const [y] = ymd(new Dt(thu)); return Math.floor((thu - serial(y, 1, 1)) / 7) + 1; }),
  EDATE: S(2, 2, (v, n) => months(v, num(n))),
  EOMONTH: S(2, 2, (v, n) => months(v, num(n), true)),
  DAYS: S(2, 2, (b, a) => Math.floor(day(b).n) - Math.floor(day(a).n)),
  DATEDIF: S(3, 3, (a, b, u) => {
    const [[y1, m1, d1], [y2, m2, d2]] = [ymd(a), ymd(b)];
    const n = Math.floor(day(b).n) - Math.floor(day(a).n);
    const m = (y2 - y1) * 12 + m2 - m1 - (d2 < d1 ? 1 : 0);
    return n < 0 ? bad("#NUM!", "The first date should come first.") : { d: n, m, y: Math.floor(m / 12), ym: ((m % 12) + 12) % 12, md: d2 >= d1 ? d2 - d1 : d2 + lastDay(y2, m2 - 1) - d1, yd: Math.round(serial(y1 + (m2 < m1 || (m2 == m1 && d2 < d1) ? 1 : 0), m2, d2) - serial(y1, m1, d1)) }[str(u).toLowerCase()] ?? bad("#NUM!", "The unit is \"d\", \"m\" or \"y\".");
  }),
  NETWORKDAYS: A(2, 3, ([a, b, h]) => { let [x, y] = [Math.floor(day(one(a)).n), Math.floor(day(one(b)).n)]; const s = x <= y ? 1 : -1; [x, y] = s > 0 ? [x, y] : [y, x]; if (y - x > 200000) { return bad("#NUM!"); } const off = offDays(h); let n = 0; for (; x <= y; x++) { n += works(x, off); } return n * s; }),
  WORKDAY: A(2, 3, ([a, k, h]) => { let [x, n] = [Math.floor(day(one(a)).n), Math.trunc(num(one(k)))]; if (Math.abs(n) > 100000) { return bad("#NUM!"); } const off = offDays(h); const s = Math.sign(n); while (n) { x += s; n -= works(x, off) ? s : 0; } return new Dt(x); }),
  YEARFRAC: S(2, 2, (a, b) => { const [p, q] = [ymd(a), ymd(b)]; return Math.abs((q[0] - p[0]) * 360 + (q[1] - p[1]) * 30 + (Math.min(30, q[2]) - Math.min(30, p[2]))) / 360; }),

  VLOOKUP: A(3, 4, ([w, t, c, near_]) => lookup(one(w), t, whole(one(c)), near_ === undefined || truth(one(near_)), false)),
  HLOOKUP: A(3, 4, ([w, t, c, near_]) => lookup(one(w), t, whole(one(c)), near_ === undefined || truth(one(near_)), true)),
  XLOOKUP: A(3, 5, ([w, r, out, miss, kind]) => {
    const want = one(w);
    const k = kind == null ? 0 : num(one(kind));
    const at = line(r);
    let i = find(want, at, 0);
    if (i < 0 && (k == 1 || k == -1)) {
      let best = null;
      for (let j = 0; j < at[0]; j++) {
        const v = at[1](j);
        const c = v == null || v instanceof Err ? 0 : compare(v, want);
        if (c * k > 0 && (best === null || compare(v, best) * k < 0)) {
          [best, i] = [v, j];
        }
      }
    }
    return i < 0 ? (miss === undefined ? gone(want) : one(miss)) : isBlock(out) ? checked(r.w == 1 && r.h >= 1 ? out.at(i, 0) : out.at(0, i)) : out;
  }),
  LOOKUP: A(2, 3, ([w, r, out]) => { const i = find(one(w), line(r), 1); return i < 0 ? gone(one(w)) : checked(line(out ?? r)[1](i)); }),
  MATCH: A(2, 3, ([w, r, k]) => { const i = find(one(w), line(r), k === undefined ? 1 : Math.sign(num(one(k)))); return i < 0 ? gone(one(w)) : i + 1; }),
  INDEX: A(2, 3, ([r, i, j]) => {
    if (!isBlock(r)) {
      return r;
    }
    let [a, b] = [whole(one(i)), j === undefined ? null : whole(one(j))];
    if (b === null) {
      [a, b] = r.h == 1 && r.w > 1 ? [1, a] : [a, 1];
    }
    if (a > r.h || b > r.w) {
      return bad("#REF!", "That's outside the range.");
    }
    if (a === 0 || b === 0) {
      const [y, x] = [a || null, b || null];
      return new Block(y ? 1 : r.h, x ? 1 : r.w, (p, q) => r.at(y ? y - 1 : p, x ? x - 1 : q));
    }
    return checked(r.at(a - 1, b - 1));
  }),
  ROW: L(0, 1, ([a], x) => (a ? (a.ref ? a.ref(x).r1 + 1 : bad("#VALUE!")) : x.row + 1)),
  COLUMN: L(0, 1, ([a], x) => (a ? (a.ref ? a.ref(x).c1 + 1 : bad("#VALUE!")) : x.col + 1)),
  ROWS: L(1, 1, ([a], x) => (a.ref ? a.ref(x).h : 1)),
  COLUMNS: L(1, 1, ([a], x) => (a.ref ? a.ref(x).w : 1)),

  ISBLANK: S(1, 1, v => v == null, { errors: true }),
  ISNUMBER: S(1, 1, v => typeof v == "number" || v instanceof Dt, { errors: true }),
  ISTEXT: S(1, 1, v => typeof v == "string", { errors: true }),
  ISLOGICAL: S(1, 1, v => typeof v == "boolean", { errors: true }),
  ISERROR: S(1, 1, v => v instanceof Err, { errors: true }),
  ISNA: S(1, 1, v => v instanceof Err && v.code == "#N/A", { errors: true }),
  ISEVEN: S(1, 1, v => Math.abs(Math.trunc(num(v))) % 2 == 0),
  ISODD: S(1, 1, v => Math.abs(Math.trunc(num(v))) % 2 == 1),
  N: S(1, 1, v => (typeof v == "string" ? 0 : num(v))),
  NA: S(0, 0, () => bad("#N/A", "Marked as not available.")),

  PMT: S(3, 5, (r, n, v, f, t) => real(pmt(num(r), num(n), num(v), num(f), num(t)))),
  FV: S(3, 5, (r, n, p, v, t) => real(fv(num(r), num(n), num(p), num(v), num(t)))),
  PV: S(3, 5, (r, n, p, f, t) => { const [i, k, m, e, w] = [r, n, p, f, t].map(num); return real(i === 0 ? -(e + m * k) : -(e + (m * (1 + i * w) * ((1 + i) ** k - 1)) / i) / (1 + i) ** k); }),
  NPER: S(3, 5, (r, p, v, f, t) => { const [i, m, a, e, w] = [r, p, v, f, t].map(num); return real(i === 0 ? over(-(a + e), m) : Math.log((m * (1 + i * w) - e * i) / (a * i + m * (1 + i * w))) / Math.log(1 + i)); }),
  RATE: S(3, 6, (n, p, v, f, t, g) => { const [k, m, a, e, w] = [n, p, v, f, t].map(num); return solve(r => (Math.abs(r) < 1e-10 ? a + m * k + e : -fv(r, k, m, a, w) + e), g == null ? 0.05 : num(g)); }),
  NPV: A(2, MANY, ([r, ...a]) => all(a).reduce((s, v, i) => s + v / (1 + num(one(r))) ** (i + 1), 0)),
  IRR: A(1, 2, ([a, g]) => { const v = all([a]); return v.some(x => x > 0) && v.some(x => x < 0) ? solve(r => v.reduce((s, x, i) => s + x / (1 + r) ** i, 0), g == null ? 0.1 : num(one(g))) : bad("#NUM!", "It needs money going out and coming in."); }),
};
for (const [a, b] of Object.entries({ AVG: "AVERAGE", "STDEV.S": "STDEV", STDEVP: "STDEV.P", "VAR.S": "VAR", VARP: "VAR.P", "RANK.EQ": "RANK", "PERCENTILE.INC": "PERCENTILE", "QUARTILE.INC": "QUARTILE", "MODE.SNGL": "MODE", CONCATENATE: "CONCAT", "CEILING.MATH": "CEILING", "FLOOR.MATH": "FLOOR", "FORECAST.LINEAR": "FORECAST" })) {
  FUNCTIONS[a] = { ...FUNCTIONS[b], same: b };
}
const one = v => (isBlock(v) ? v.one() : v);
const checked = v => {
  if (v instanceof Err) {
    throw v;
  }
  return v;
};
let clock = null;
const now = () => clock ?? (Date.now() - new Date().getTimezoneOffset() * 60000) / DAY + EPOCH;
/** For tests: what time it is. */
export const setClock = n => (clock = n);
function power(a, b) {
  return a === 0 && b < 0 ? bad("#DIV/0!") : a === 0 && b === 0 ? bad("#NUM!") : real(a ** b);
}
function lookup(want, t, k, close, flat) {
  if (!isBlock(t)) {
    bad("#VALUE!", "It needs a range to look in.");
  }
  if (k < 1 || k > (flat ? t.h : t.w)) {
    bad("#REF!", `The range has only ${flat ? t.h : t.w} ${flat ? "rows" : "columns"}.`);
  }
  const i = find(want, flat ? [t.w, j => t.at(0, j)] : [t.h, j => t.at(j, 0)], close ? 1 : 0);
  return i < 0 ? gone(want) : checked(flat ? t.at(k - 1, i) : t.at(i, k - 1));
}

// ---- Reading a formula ----

export function letters(i) {
  let s = "";
  for (let n = i + 1; n; n = Math.floor((n - 1) / 26)) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  }
  return s;
}
const index = s => [...s.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
const MARK = "\u0001";
const CELL = /^(\$?)([a-z]{1,3})(\$?)([1-9]\d{0,7})(?![\w.(\p{L}])/iu;
const COLS = /^(\$?)([a-z]{1,3}):(\$?)([a-z]{1,3})(?![\w.(\p{L}])/iu;
const WORD = /^[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}\p{N}_]+)*/u;

/**
 * Cuts a formula into pieces. book: {home, find(name)} with tables as
 * {name, cols: [names]}. Also reads the kind that's kept.
 */
export function pieces(text, book) {
  const out = [];
  let i = text[0] == "=" ? 1 : 0;
  const put = (t, n, more = {}) => {
    out.push({ t, from: i, to: i + n, ...more });
    i += n;
  };
  const col = (table, name) => table.cols.findIndex(c => c.toLowerCase() == name.trim().toLowerCase());
  while (i < text.length) {
    const rest = text.slice(i);
    let m;
    if (rest[0] == MARK) {
      const end = text.indexOf(MARK, i + 1);
      const [k, table, ...more] = JSON.parse(text.slice(i + 1, end));
      put("ref", end + 1 - i, { kept: true, k, table, more });
    } else if ((m = /^\s+/.exec(rest))) {
      i += m[0].length;
    } else if ((m = /^"((?:[^"]|"")*)"/.exec(rest))) {
      put("str", m[0].length, { v: m[1].replaceAll('""', '"') });
    } else if (rest[0] == '"') {
      throw new Wrong("There's a quote (\") that isn't closed.", i);
    } else if ((m = /^#(?:DIV\/0!|VALUE!|REF!|NAME\?|N\/A|NUM!|CIRC!)/i.exec(rest))) {
      put("err", m[0].length, { v: m[0].toUpperCase() });
    } else if ((m = /^(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?![\w\p{L}])/iu.exec(rest))) {
      put("num", m[0].length, { v: Number(m[0]) });
    } else {
      // Which table, if it says so: Parts!B2, 'My parts'!Price, Parts[Price]
      let table = null;
      let n = 0;
      if ((m = /^'((?:[^']|'')+)'!/.exec(rest)) || (m = /^([\p{L}_][\p{L}\p{N}_]*)!/u.exec(rest))) {
        const name = m[1].replaceAll("''", "'");
        table = book.find(name);
        if (!table) {
          throw new Wrong(`There's no table called “${name}”.`, i);
        }
        n = m[0].length;
      } else if ((m = /^([\p{L}_][\p{L}\p{N}_]*)\[/u.exec(rest)) && book.find(m[1])) {
        table = book.find(m[1]);
        n = m[1].length;
      }
      const here = table ?? book.home;
      const s = rest.slice(n);
      const has = (c, at) => (c < here.cols.length ? c : (() => { throw new Wrong(`There's no column ${letters(c)}. The last one is ${letters(here.cols.length - 1)}.`, at); })());
      const named = (name, size, style) => put("ref", n + size, { k: "n", table: table?.name ?? null, c: col(here, name), style });
      if ((m = /^\[(@?)\[?([^[\]]+)\]?\]/.exec(s))) {
        if (col(here, m[2]) < 0) {
          throw new Wrong(`There's no column called “${m[2].trim()}”${table ? ` in ${table.name}` : ""}.`, i);
        }
        named(m[2], m[0].length, m[1] ? 2 : 1);
      } else if ((m = CELL.exec(s)) && (index(m[2]) < here.cols.length || col(here, m[0]) < 0) && !(index(m[2]) >= here.cols.length && col(here, m[0]) >= 0)) {
        const a = { c: has(index(m[2]), i), r: Number(m[4]), abs: (m[1] ? 1 : 0) + (m[3] ? 2 : 0) };
        const z = /^\s*:\s*/.exec(s.slice(m[0].length));
        const m2 = z && CELL.exec(s.slice(m[0].length + z[0].length));
        if (m2) {
          put("ref", n + m[0].length + z[0].length + m2[0].length, { k: "r", table: table?.name ?? null, a, b: { c: has(index(m2[2]), i), r: Number(m2[4]), abs: (m2[1] ? 1 : 0) + (m2[3] ? 2 : 0) } });
        } else {
          put("ref", n + m[0].length, { k: "c", table: table?.name ?? null, a });
        }
      } else if ((m = COLS.exec(s))) {
        put("ref", n + m[0].length, { k: "C", table: table?.name ?? null, c: has(index(m[2]), i), c2: has(index(m[4]), i), abs: (m[1] ? 1 : 0) + (m[3] ? 2 : 0) });
      } else if ((m = WORD.exec(s))) {
        if (!table && /^\s*\(/.test(s.slice(m[0].length))) {
          put("fn", m[0].length, { v: m[0].toUpperCase() });
        } else if (col(here, m[0]) >= 0) {
          named(m[0], m[0].length, 0);
        } else if (!table && /^(true|false)$/i.test(m[0])) {
          put("bool", m[0].length, { v: /^t/i.test(m[0]) });
        } else {
          const fn = Object.hasOwn(FUNCTIONS, m[0].toUpperCase());
          const many = here.cols.find(c => c.toLowerCase().startsWith(m[0].toLowerCase()) && /\W/.test(c));
          throw new Wrong(fn ? `${m[0].toUpperCase()} needs brackets after it, like ${m[0].toUpperCase()}(…).` : many ? `There's no column called “${m[0]}”. For “${many}”, write [${many}].` : `There's no column or function called “${m[0]}”${table ? ` in ${table.name}` : ""}.`, i);
        }
      } else if (table) {
        throw new Wrong(`Say which cells of ${table.name}, like ${table.name}!A1.`, i);
      } else if ((m = /^(?:<>|<=|>=|[-+*/^&=<>%(),;{}])/.exec(rest))) {
        put("op", m[0].length, { v: m[0] });
      } else if (/^[“”„]/.test(rest)) {
        throw new Wrong("Use straight quotes (\") around text.", i);
      } else {
        throw new Wrong(`I don't know what “${[...rest][0]}” means here.`, i);
      }
    }
  }
  return out;
}

const LEVEL = { "=": 1, "<>": 1, "<": 1, ">": 1, "<=": 1, ">=": 1, "&": 2, "+": 3, "-": 3, "*": 4, "/": 4, "^": 5 };

/** Pieces to a tree. */
function tree(list, text) {
  let i = 0;
  const peek = v => list[i]?.t == "op" && list[i].v == v;
  const end = () => list[i]?.from ?? text.length;
  const eat = (v, what) => {
    if (!peek(v)) {
      throw new Wrong(list[i] ? what : v == ")" ? "There's a bracket that isn't closed." : what, end());
    }
    i++;
  };
  let deep = 0;
  const expr = level => {
    if (++deep > 200) {
      throw new Wrong("There are too many brackets inside each other.", end());
    }
    let a = first();
    for (;;) {
      const p = list[i];
      if (p?.t != "op") {
        if (p) {
          throw new Wrong("Something is missing between these two, like + or a comma.", p.from);
        }
        break;
      }
      if (p.v == "%") {
        i++;
        a = { t: "un", op: "%", a };
        continue;
      }
      const l = LEVEL[p.v];
      if (!l || l <= level) {
        break;
      }
      i++;
      a = { t: "bin", op: p.v, a, b: expr(l) };
    }
    deep--;
    return a;
  };
  const first = () => {
    const p = list[i++];
    if (!p) {
      throw new Wrong("It isn't finished yet.", text.length);
    }
    if (p.t == "op") {
      if (p.v == "-" || p.v == "+") {
        // Tighter than ^, like in every spreadsheet: -2^2 is 4.
        let a = first();
        while (peek("%")) {
          i++;
          a = { t: "un", op: "%", a };
        }
        return { t: "un", op: p.v, a };
      }
      if (p.v == "(") {
        const a = expr(0);
        eat(")", "There's a bracket that isn't closed.");
        return a;
      }
      if (p.v == "{") {
        const rows = [[]];
        for (;;) {
          const sign = peek("-") ? (i++, -1) : 1;
          const q = list[i++];
          if (!["num", "str", "bool"].includes(q?.t)) {
            throw new Wrong("Only plain values go between { and }.", q?.from ?? text.length);
          }
          rows.at(-1).push(q.t == "num" ? sign * q.v : q.v);
          if (peek(",")) {
            i++;
          } else if (peek(";")) {
            i++;
            rows.push([]);
          } else {
            break;
          }
        }
        eat("}", "There's a { that isn't closed.");
        return { t: "arr", rows };
      }
      throw new Wrong(p.v == ")" ? "There's a bracket too many, or something missing before it." : `Something is missing before “${p.v}”.`, p.from);
    }
    if (p.t == "fn") {
      const def = Object.hasOwn(FUNCTIONS, p.v) ? FUNCTIONS[p.v] : null;
      if (!def) {
        const like = Object.keys(FUNCTIONS).find(k => k.startsWith(p.v)) ?? Object.keys(FUNCTIONS).find(k => k.length > 2 && p.v.length <= k.length + 2 && p.v.startsWith(k));
        throw new Wrong(`There's no function called ${p.v}.${like ? ` Do you mean ${like}?` : ""}`, p.from);
      }
      i++; // (
      const args = [];
      if (!peek(")")) {
        for (;;) {
          // SUM(1,,2): one that's left out
          args.push(peek(",") || peek(";") || peek(")") ? { t: "nil" } : expr(0));
          if (peek(",") || peek(";")) {
            i++;
          } else {
            break;
          }
        }
      }
      eat(")", "There should be a comma or a closing bracket here.");
      if (args.length < def.min || args.length > def.max) {
        throw new Wrong(`${p.v} ${args.length < def.min ? `needs ${def.min == def.max ? "" : "at least "}${def.min} ${def.min == 1 ? "thing" : "things"} between the brackets` : def.max ? `takes ${def.max == 1 ? "only one thing" : `at most ${def.max} things`} between the brackets` : "takes nothing between the brackets"}${HELP[def.same ?? p.v] ? `: ${p.v}(${HELP[def.same ?? p.v][0]})` : ""}.`, p.from);
      }
      return { t: "call", name: p.v, def, args };
    }
    return p;
  };
  if (!list.length) {
    throw new Wrong("There's nothing after the =.", 1);
  }
  const a = expr(0);
  if (i < list.length) {
    throw new Wrong(peek(")") ? "There's a closing bracket too many." : "Something here doesn't fit.", list[i].from);
  }
  return a;
}

const FLIP = { "=": c => c == 0, "<>": c => c != 0, "<": c => c < 0, ">": c => c > 0, "<=": c => c <= 0, ">=": c => c >= 0 };
function apply(op, a, b) {
  if (FLIP[op]) {
    return FLIP[op](compare(a, b));
  }
  if (op == "&") {
    return str(a) + str(b);
  }
  // Text that is a date counts as one.
  a = typeof a == "string" ? numeric(a) ?? asDate(a.trim()) ?? a : a;
  b = typeof b == "string" ? numeric(b) ?? asDate(b.trim()) ?? b : b;
  const [x, y] = [num(a), num(b)];
  const [d, e] = [a instanceof Dt, b instanceof Dt];
  switch (op) {
    case "+":
      return d != e ? new Dt(x + y) : real(tidy(x + y, x));
    case "-":
      return d && !e ? new Dt(x - y) : real(tidy(x - y, x));
    case "*":
      return real(x * y);
    case "/":
      return y === 0 ? bad("#DIV/0!") : real(x / y);
    default:
      return power(x, y);
  }
}
const safe = f => {
  try {
    return f();
  } catch (e) {
    if (e instanceof Err) {
      return e;
    }
    throw e;
  }
};
/** The same for every cell of the blocks among args. */
function spreadOver(args, fn) {
  const b = args.filter(isBlock);
  const h = Math.max(...b.map(x => x.h));
  const w = Math.max(...b.map(x => x.w));
  if (b.some(x => (x.h != h && x.h != 1) || (x.w != w && x.w != 1))) {
    bad("#VALUE!", "The ranges should be the same size.");
  }
  if (h * w > 2e6) {
    bad("#NUM!", "That's too many cells at once.");
  }
  const at = (a, i, j) => (isBlock(a) ? a.at(a.h == 1 ? 0 : i, a.w == 1 ? 0 : j) : a);
  const rows = Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => safe(() => fn(args.map(a => at(a, i, j))))));
  return new Block(h, w, (i, j) => rows[i][j]);
}

/**
 * A tree to something that runs: {s(x), v(x), ref(x)}. s gives one value, v may
 * give a block. x: {sheet, row, col}, where the formula is.
 */
function build(n) {
  const both = f => ({ s: f, v: f });
  switch (n.t) {
    case "num":
    case "str":
    case "bool":
      return both(() => n.v);
    case "nil":
      return both(() => null);
    case "err":
      return both(() => bad(n.v));
    case "arr": {
      const b = block(n.rows);
      return { s: () => b.one(), v: () => b };
    }
    case "ref": {
      const ref = x => x.sheet.resolve(n, x);
      return {
        ref,
        s: x => {
          const r = ref(x);
          if (r.h == 1 && r.w == 1) {
            return r.sheet.get(r.c1, r.r1);
          }
          // A whole column where one value goes: the one in this row.
          if (r.w == 1 && r.sheet == x.sheet && x.row >= r.r1 && x.row <= r.r2) {
            return r.sheet.get(r.c1, x.row);
          }
          return n.k == "n" && r.sheet != x.sheet ? bad("#VALUE!", "Say which row of the other table, or use something like SUM around it.") : bad("#VALUE!", "This is a range, so it needs something like SUM around it.");
        },
        // One cell stays a block here, so that text in it is passed over like in a longer range.
        v: x => (n.k == "n" && n.style == 2 ? x.sheet.get(ref(x).c1, x.row) : ref(x).ready()),
      };
    }
    case "un": {
      const a = build(n.a);
      const f = v => (n.op == "%" ? num(v) / 100 : n.op == "-" ? -num(v) || 0 : v instanceof Err ? num(v) : v);
      return { s: x => f(a.s(x)), v: x => { const v = a.v(x); return isBlock(v) ? spreadOver([v], ([y]) => f(y)) : f(v); } };
    }
    case "bin": {
      const [a, b] = [build(n.a), build(n.b)];
      return {
        s: x => apply(n.op, a.s(x), b.s(x)),
        v: x => {
          const p = [a.v(x), b.v(x)];
          return p.some(isBlock) ? spreadOver(p, ([y, z]) => apply(n.op, y, z)) : apply(n.op, ...p);
        },
      };
    }
    default: {
      const args = n.args.map(build);
      const { kind, fn, errors } = n.def;
      if (kind == "A") {
        const f = x => fn(args.map((a, i) => (n.args[i].t == "nil" ? null : a.v(x))));
        return { s: x => one(f(x)), v: f };
      }
      if (kind == "L") {
        const s = x => fn(args, x, a => a.s(x));
        const v = x => {
          // Inside SUM and friends, IF goes over the whole range.
          if (n.name == "IF" || n.name == "IFERROR") {
            const c = args[0].v(x);
            if (isBlock(c)) {
              const rest = args.slice(1).map(a => a.v(x));
              return spreadOver([c, ...rest], ([y, a, b]) => (n.name == "IFERROR" ? (y instanceof Err ? a : y) : truth(y) ? a ?? (rest.length ? 0 : true) : rest.length > 1 ? b ?? 0 : false));
            }
          }
          return fn(args, x, a => a.v(x));
        };
        return { s, v };
      }
      const call = vals => {
        const e = !errors && vals.find(v => v instanceof Err);
        if (e) {
          throw e;
        }
        return fn(...vals);
      };
      return {
        s: x => call(args.map(a => (errors ? safe(() => a.s(x)) : a.s(x)))),
        v: x => {
          const vals = args.map(a => (errors ? safe(() => a.v(x)) : a.v(x)));
          return vals.some(isBlock) ? spreadOver(vals, call) : call(vals);
        },
      };
    }
  }
}

/** Kept text to something that runs. volatile: its answer changes by itself. */
export function compile(kept) {
  try {
    const list = pieces(kept, { home: { cols: [] }, find: () => null }).map(p => (p.kept ? { ...p, ...unfold(p) } : p));
    const f = build(tree(list, kept));
    return { run: x => f.s(x), volatile: list.some(p => p.t == "fn" && /^(?:TODAY|NOW)$/.test(p.v)), refs: list.filter(p => p.t == "ref") };
  } catch (e) {
    if (!(e instanceof Wrong)) {
      throw e;
    }
    const err = new Err("#NAME?", e.message);
    return { run: () => { throw err; }, volatile: false, refs: [] };
  }
}
/** A kept reference with its parts named. */
function unfold({ k, more }) {
  return k == "c" ? { col: more[0], row: more[1], abs: more[2] }
    : k == "r" ? { col: more[0], row: more[1], abs: more[2], col2: more[3], row2: more[4], abs2: more[5] }
    : k == "C" ? { col: more[0], col2: more[1], abs: more[2] }
    : { col: more[0], style: more[1] };
}

// ---- Between what's typed and what's kept ----

const keep = (...parts) => MARK + JSON.stringify(parts) + MARK;
const quoteName = t => (/^[\p{L}_][\p{L}\p{N}_]*$/u.test(t) ? t : `'${t.replaceAll("'", "''")}'`);

function swap(text, list, fn) {
  let out = "";
  let at = 0;
  for (const p of list) {
    if (p.t == "ref") {
      out += text.slice(at, p.from) + fn(p);
      at = p.to;
    }
  }
  return out + text.slice(at);
}

/**
 * What's typed to what's kept. Throws Wrong if it can't be right.
 * rid(table, row number) -> the row's identity. row: for a formula that a whole
 * column shares, the row it was typed in; its references then go along.
 */
export function encode(text, book, rid, row = null) {
  text = text.trim();
  const list = pieces(text, book);
  tree(list, text);
  const name = (t, c) => (t ? book.find(t) : book.home).cols[c];
  const spot = (t, a) => (row !== null && !(a.abs & 2) ? { o: a.r - row } : rid(t ?? book.home.name, a.r));
  // sum(…) becomes SUM(…)
  list.forEach(p => p.t == "fn" && (text = text.slice(0, p.from) + p.v + text.slice(p.to)));
  return swap(text, list, p => {
    const t = p.table && p.table.toLowerCase() != book.home.name.toLowerCase() ? p.table : p.table ? book.home.name : null;
    switch (p.k) {
      case "c":
        return keep("c", t, name(t, p.a.c), spot(t, p.a), p.a.abs);
      case "r":
        return keep("r", t, name(t, p.a.c), spot(t, p.a), p.a.abs, name(t, p.b.c), spot(t, p.b), p.b.abs);
      case "C":
        return keep("C", t, name(t, p.c), name(t, p.c2), p.abs);
      default:
        return keep("n", t, name(t, p.c), p.style);
    }
  });
}

/** What's kept to what's shown. nth(table, identity) -> row number or 0. row: like for encode. */
export function decode(kept, book, nth, row = null) {
  const list = pieces(kept, { home: { cols: [] }, find: () => null });
  return swap(kept, list, p => {
    const table = p.table ? book.find(p.table) : book.home;
    const u = unfold(p);
    const c = n => table?.cols.findIndex(x => x.toLowerCase() == n.toLowerCase()) ?? -1;
    const a = c(u.col);
    const b = u.col2 == null ? 0 : c(u.col2);
    if (a < 0 || b < 0) {
      return "#REF!";
    }
    const pre = p.table ? `${quoteName(table.name)}!` : "";
    const cell = (i, r, abs, deep = false) => {
      const n = typeof r == "object" ? Math.max((row ?? 1) + r.o, deep ? 1 : 0) : nth(table.name, r, deep);
      return n > 0 ? `${abs & 1 ? "$" : ""}${letters(i)}${abs & 2 ? "$" : ""}${n}` : null;
    };
    switch (p.k) {
      case "c": {
        const s = cell(a, u.row, u.abs);
        // The first row has nothing above it, which counts as empty.
        return s ? pre + s : typeof u.row == "object" ? "0" : "#REF!";
      }
      case "r": {
        const [s, e] = [cell(a, u.row, u.abs, 1), cell(b, u.row2, u.abs2, -1)];
        return s && e ? `${pre}${s}:${e}` : "#REF!";
      }
      case "C":
        return `${pre}${u.abs & 1 ? "$" : ""}${letters(a)}:${u.abs & 2 ? "$" : ""}${letters(b)}`;
      default: {
        const n = table.cols[a];
        const simple = /^[\p{L}_][\p{L}\p{N}_]*$/u.test(n) && !CELL.test(n) && !/^(?:true|false)$/i.test(n);
        return u.style == 2 ? `${pre}[@${n}]` : simple && u.style != 1 ? pre + n : /[[\]]/.test(n) ? `${pre}${letters(a)}:${letters(a)}` : `${pre}[${n}]`;
      }
    }
  });
}

/** A formula as it reads after it's copied so many rows down and columns to the right. */
export function shift(text, dr, dc, book) {
  const list = pieces(text, book);
  return swap(text, list, p => {
    const old = text.slice(p.from, p.to);
    if (p.k != "c" && p.k != "r") {
      return old;
    }
    const table = p.table ? book.find(p.table) : book.home;
    const one = a => {
      const [c, r] = [a.abs & 1 ? a.c : a.c + dc, a.abs & 2 ? a.r : a.r + dr];
      return c >= 0 && c < table.cols.length && r > 0 ? `${a.abs & 1 ? "$" : ""}${letters(c)}${a.abs & 2 ? "$" : ""}${r}` : null;
    };
    const s = [p.a, p.b].filter(Boolean).map(one);
    return s.includes(null) ? "#REF!" : `${p.table ? `${quoteName(p.table)}!` : ""}${s.join(":")}`;
  });
}

/** A kept formula after a table or column got another name. to: null when it's gone, which it then says. */
export function rename(kept, home, { table, col = null, to }) {
  const list = pieces(kept, { home: { cols: [] }, find: () => null });
  let any = false;
  const same = (a, b) => a?.toLowerCase() == b.toLowerCase();
  const out = swap(kept, list, p => {
    const mine = same(p.table ?? home, table);
    let [t, more] = [p.table, [...p.more]];
    if (to === null && mine && (col === null ? p.table : (p.k == "r" ? [0, 3] : p.k == "C" ? [0, 1] : [0]).some(i => same(more[i], col)))) {
      any = true;
      return "#REF!";
    }
    if (mine && col === null && p.table) {
      t = to;
      any = true;
    } else if (mine && col !== null) {
      for (const i of p.k == "r" ? [0, 3] : p.k == "C" ? [0, 1] : [0]) {
        if (same(more[i], col)) {
          more[i] = to;
          any = true;
        }
      }
    }
    return keep(p.k, t, ...more);
  });
  return any ? out : kept;
}

/** Points at rows that are gone say so, or a new row could take their place. lost(table, identity) -> bool */
export function forget(kept, home, lost) {
  const list = pieces(kept, { home: { cols: [] }, find: () => null });
  if (!list.some(p => p.k == "c" && typeof p.more[1] == "number" && lost(p.table ?? home, p.more[1]))) {
    return kept;
  }
  return swap(kept, list, p => (p.k == "c" && typeof p.more[1] == "number" && lost(p.table ?? home, p.more[1]) ? "#REF!" : keep(p.k, p.table, ...p.more)));
}

/** The rows got other identities, which happens when the file is packed. to(table, identity, inwards) -> identity */
export function moved(kept, home, to) {
  const list = pieces(kept, { home: { cols: [] }, find: () => null });
  return swap(kept, list, p => {
    const more = [...p.more];
    const at = p.table ?? home;
    if (p.k == "c") {
      typeof more[1] == "number" && (more[1] = to(at, more[1]));
    } else if (p.k == "r" && typeof more[1] == "number" && typeof more[4] == "number") {
      // An end whose row was deleted moves inwards to the next row that's left.
      const [a, b] = more[1] <= more[4] ? [1, 4] : [4, 1];
      const [from, till] = [to(at, more[a], 1), to(at, more[b], -1)];
      if (from > till) {
        return "#REF!";
      }
      more[a] = from;
      more[b] = till;
    } else if (p.k == "r") {
      for (const i of [1, 4]) {
        typeof more[i] == "number" && (more[i] = to(at, more[i], 1));
      }
    }
    return keep(p.k, p.table, ...more);
  });
}

/** What a formula gives, as it goes into the file. type: of the column. */
export function store(v, type) {
  if (isBlock(v)) {
    v = v.one();
  }
  if (v instanceof Err) {
    throw v;
  }
  if (v instanceof Dt) {
    return iso(v);
  }
  if (typeof v == "boolean") {
    return /^(?:CHECKBOX|BOOLEAN)$/.test(type) ? (v ? 1 : 0) : v ? "TRUE" : "FALSE";
  }
  if (typeof v == "number") {
    if (!Number.isFinite(v)) {
      bad("#NUM!");
    }
    return /TEXT|CHAR|CLOB/.test(type) ? plain(v) : v;
  }
  return v === "" ? null : v;
}

/** [what goes between the brackets, what it does] */
export const HELP = {
  __proto__: null,
  SUM: ["range, …", "Adds numbers up"], AVERAGE: ["range, …", "The average"], MIN: ["range, …", "The smallest"], MAX: ["range, …", "The largest"], COUNT: ["range, …", "How many numbers"], COUNTA: ["range, …", "How many cells with something in them"], COUNTBLANK: ["range", "How many empty cells"],
  PRODUCT: ["range, …", "Multiplies numbers"], SUMPRODUCT: ["range, range, …", "Multiplies row by row, then adds up"], SUMSQ: ["range, …", "The sum of squares"], COUNTIF: ["range, condition", "How many match, like \">5\""], COUNTIFS: ["range, condition, …", "How many match all conditions"], SUMIF: ["range, condition, [sum range]", "Adds up what matches"], SUMIFS: ["sum range, range, condition, …", "Adds up what matches all conditions"], AVERAGEIF: ["range, condition, [average range]", "The average of what matches"], AVERAGEIFS: ["average range, range, condition, …", "The average of what matches all conditions"], MINIFS: ["min range, range, condition, …", "The smallest that matches"], MAXIFS: ["max range, range, condition, …", "The largest that matches"],
  MEDIAN: ["range, …", "The middle one"], MODE: ["range, …", "The most common number"], STDEV: ["range, …", "Standard deviation of a sample"], "STDEV.P": ["range, …", "Standard deviation of all there is"], VAR: ["range, …", "Variance of a sample"], "VAR.P": ["range, …", "Variance of all there is"], AVEDEV: ["range, …", "Average distance from the average"], GEOMEAN: ["range, …", "Geometric mean"], LARGE: ["range, k", "The k-th largest"], SMALL: ["range, k", "The k-th smallest"], RANK: ["number, range, [1 for smallest first]", "Its place in the ranking"], PERCENTILE: ["range, 0 to 1", "The value below which that share lies"], QUARTILE: ["range, 0 to 4", "A quartile"], CORREL: ["y range, x range", "Correlation"], SLOPE: ["y range, x range", "Slope of the best line"], INTERCEPT: ["y range, x range", "Where the best line starts"], RSQ: ["y range, x range", "R² of the best line"], FORECAST: ["x, y range, x range", "Reads a value off the best line"],
  IF: ["condition, then, [else]", "One thing or the other"], IFS: ["condition, then, …", "The first one that holds"], IFERROR: ["value, if it fails", "Something else if there's an error"], IFNA: ["value, if it's not there", "Something else for #N/A"], SWITCH: ["value, case, result, …, [else]", "Picks by value"], CHOOSE: ["number, first, second, …", "Picks by number"], AND: ["condition, …", "True if all are"], OR: ["condition, …", "True if any is"], XOR: ["condition, …", "True if an odd number are"], NOT: ["condition", "The opposite"],
  ROUND: ["number, [decimals]", "Rounds"], ROUNDUP: ["number, [decimals]", "Rounds away from zero"], ROUNDDOWN: ["number, [decimals]", "Rounds toward zero"], TRUNC: ["number, [decimals]", "Cuts decimals off"], INT: ["number", "Rounds down to a whole number"], MROUND: ["number, multiple", "Rounds to a multiple"], CEILING: ["number, [multiple]", "Rounds up to a multiple"], FLOOR: ["number, [multiple]", "Rounds down to a multiple"], EVEN: ["number", "Up to the next even number"], ODD: ["number", "Up to the next odd number"], ABS: ["number", "Without its sign"], SIGN: ["number", "-1, 0 or 1"], SQRT: ["number", "Square root"], EXP: ["number", "e to a power"], LN: ["number", "Natural logarithm"], LOG10: ["number", "Logarithm, base 10"], LOG: ["number, [base]", "Logarithm, base 10 or another"], POWER: ["number, power", "The same as ^"], MOD: ["number, divisor", "What's left after dividing"], QUOTIENT: ["number, divisor", "Whole part of dividing"], PI: ["", "3.14159…"],
  SIN: ["radians", "Sine"], COS: ["radians", "Cosine"], TAN: ["radians", "Tangent"], ASIN: ["number", "Arcsine, in radians"], ACOS: ["number", "Arccosine, in radians"], ATAN: ["number", "Arctangent, in radians"], ATAN2: ["x, y", "Angle of a point, in radians"], SINH: ["number", "Hyperbolic sine"], COSH: ["number", "Hyperbolic cosine"], TANH: ["number", "Hyperbolic tangent"], ASINH: ["number", "Inverse hyperbolic sine"], ACOSH: ["number", "Inverse hyperbolic cosine"], ATANH: ["number", "Inverse hyperbolic tangent"], RADIANS: ["degrees", "Degrees to radians"], DEGREES: ["radians", "Radians to degrees"], FACT: ["number", "Factorial"], COMBIN: ["n, k", "Ways to pick k of n"], PERMUT: ["n, k", "Ways to arrange k of n"], GCD: ["number, …", "Greatest common divisor"], LCM: ["number, …", "Least common multiple"],
  LEN: ["text", "How many characters"], LEFT: ["text, [how many]", "The first characters"], RIGHT: ["text, [how many]", "The last characters"], MID: ["text, start, how many", "Characters from the middle"], UPPER: ["text", "ALL CAPITALS"], LOWER: ["text", "no capitals"], PROPER: ["text", "Every Word Capitalized"], TRIM: ["text", "Without extra spaces"], CONCAT: ["text, …", "Puts text together, like &"], TEXTJOIN: ["between, skip empty, range, …", "Puts text together with something between"], SUBSTITUTE: ["text, old, new, [which one]", "Replaces words"], REPLACE: ["text, start, how many, new", "Replaces by position"], FIND: ["what, text, [start]", "Where it is, minding capitals"], SEARCH: ["what, text, [start]", "Where it is, * and ? allowed"], REPT: ["text, times", "Repeats"], EXACT: ["text, text", "Same, capitals included"], TEXT: ["value, \"0.00\"", "A number or date in a format"], VALUE: ["text", "Text to a number"], CHAR: ["code", "A character by its code"], CODE: ["text", "The code of a character"],
  TODAY: ["", "Today's date"], NOW: ["", "The date and time"], DATE: ["year, month, day", "Makes a date"], DATEVALUE: ["\"2027-01-31\"", "Text to a date"], TIME: ["hour, minute, second", "Part of a day"], YEAR: ["date", "Its year"], MONTH: ["date", "Its month"], DAY: ["date", "Its day"], HOUR: ["time", "Its hour"], MINUTE: ["time", "Its minutes"], SECOND: ["time", "Its seconds"], WEEKDAY: ["date, [2 for Monday first]", "Day of the week, as a number"], ISOWEEKNUM: ["date", "Week number"], EDATE: ["date, months", "The same day, months later"], EOMONTH: ["date, months", "The last day of a month"], DAYS: ["end, start", "Days between"], DATEDIF: ["start, end, \"d\"", "Whole days, months (\"m\") or years (\"y\") between"], NETWORKDAYS: ["start, end, [days off]", "Workdays between"], WORKDAY: ["start, days, [days off]", "The date that many workdays later"], YEARFRAC: ["start, end", "Years between, with decimals"],
  VLOOKUP: ["what, range, column number, FALSE", "Finds a row by its first column"], HLOOKUP: ["what, range, row number, FALSE", "Finds a column by its first row"], XLOOKUP: ["what, look in, give back, [if not there]", "Finds something in another column"], LOOKUP: ["what, sorted range, [give back]", "Finds the closest in a sorted range"], MATCH: ["what, range, 0", "Its place in a range"], INDEX: ["range, row, [column]", "The cell at a place in a range"], ROW: ["[cell]", "Row number"], COLUMN: ["[cell]", "Column number"], ROWS: ["range", "How many rows"], COLUMNS: ["range", "How many columns"],
  ISBLANK: ["cell", "Is it empty?"], ISNUMBER: ["value", "Is it a number?"], ISTEXT: ["value", "Is it text?"], ISLOGICAL: ["value", "Is it true or false?"], ISERROR: ["value", "Is it an error?"], ISNA: ["value", "Is it #N/A?"], ISEVEN: ["number", "Is it even?"], ISODD: ["number", "Is it odd?"], N: ["value", "As a number"], NA: ["", "#N/A, for not known"],
  PMT: ["rate, periods, loan", "Payment per period"], FV: ["rate, periods, payment, [start]", "What savings grow to"], PV: ["rate, periods, payment", "What payments are worth now"], NPER: ["rate, payment, loan", "How many periods"], RATE: ["periods, payment, loan", "Rate per period"], NPV: ["rate, range, …", "Present value of a row of payments"], IRR: ["range", "Rate of return"],
};
