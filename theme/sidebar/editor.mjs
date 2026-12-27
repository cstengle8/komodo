/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The live note editor. The text stays plain Markdown; this only changes how it
 * looks. Equations, pictures, tables and ticks are drawn in place, and turn back
 * into their source when the cursor is inside them. Clicking an equation edits
 * it visually (MathLive).
 *
 * Built on CodeMirror 6, which Firefox already carries for its developer tools,
 * so it adds nothing to the download. MathLive is loaded on first use.
 */

import { drawMath, render } from "./markdown.mjs";
import { h, toast } from "./ui.mjs";
import { isPage, spot, tallOf, Viewers } from "./viewers.mjs";
const { momentOf } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVideo.sys.mjs");

const CM = await import("resource://devtools/client/shared/sourceeditor/codemirror6/codemirror6.bundle.mjs");
const { EditorView, Decoration, WidgetType, keymap, showTooltip, placeholder, drawSelection } = CM.codemirrorView;
const { EditorState, StateField, StateEffect, Transaction, Annotation, Compartment, EditorSelection, Prec } = CM.codemirrorState;
const { autocompletion, completionKeymap, snippetCompletion } = CM.codemirrorAutocomplete;
const { search, searchKeymap } = CM.codemirrorSearch;
const { history, historyKeymap } = findHistory();

/** The bundle keeps its history commands inside "minimalSetup". */
function findHistory() {
  return { history: () => CM.codemirror.minimalSetup, historyKeymap: [] };
}

// ---- Finding things in the text ---------------------------------------------

const blank = s => s.replace(/[^\n]/g, "\0");

/** Everything worth drawing, as [{type, from, to, ...}] in document order. */
export function scan(text) {
  let items = [];
  let m;
  let rest = text;
  let holes = [];
  const hide = (from, to) => holes.push([from, to]);
  /** Blanks out what's been dealt with. Every offset stays the same. */
  const settle = () => {
    if (holes.length) {
      const out = [];
      let at = 0;
      for (const [from, to] of holes.sort((a, b) => a[0] - b[0])) {
        out.push(rest.slice(at, Math.max(at, from)), blank(rest.slice(Math.max(at, from), Math.max(at, to))));
        at = Math.max(at, to);
      }
      out.push(rest.slice(at));
      rest = out.join("");
      holes = [];
    }
  };
  /** What's drawn as a whole doesn't have its insides drawn as well. */
  const swallow = (from, to) => {
    items = items.filter(i => i.from < from || i.to > to);
  };
  const lineStart = i => text.lastIndexOf("\n", i - 1) + 1;
  const lineEnd = i => {
    const e = text.indexOf("\n", i);
    return e < 0 ? text.length : e;
  };
  const each = (re, fn) => {
    settle();
    for (const x of rest.matchAll(re)) {
      fn(x, x.index, x.index + x[0].length);
    }
  };

  if ((m = /^---\n(?:[\s\S]*?\n)?---[ \t]*(?=\n|$)/.exec(text))) {
    items.push({ type: "props", from: 0, to: m[0].length });
    hide(0, m[0].length);
  }
  each(/^([ \t]*)(```+|~~~+)([^\n]*)\n(?:([\s\S]*?)\n)??[ \t]*\2[ \t]*(?=\n|$)/gm, (x, from, to) => {
    const sql = /^[ \t]*sql[ \t]+live\b/i.test(x[3]) && !x[1] ? (x[4] ?? "") : null;
    const chart = /^[ \t]*(?:chart|plot)\b/i.test(x[3]) && !x[1];
    items.push({ type: "fence", from, to, ...(chart ? { live: true, chart, sql: (/^[ \t]*plot/i.test(x[3]) ? "type: plot\n" : "") + (x[4] ?? "") } : sql == null ? {} : { live: true, sql }) });
    hide(from, to);
  });
  each(/(?<![\\$])\$\$(?!\$)((?:\\[\s\S]|[^$\\])+?)\$\$/g, (x, from, to) => {
    if (!x[1].trim() || /\n\s*\n/.test(x[1])) {
      return;
    }
    const alone = !text.slice(lineStart(from), from).trim() && !text.slice(to, lineEnd(to)).trim();
    if (!alone && x[0].includes("\n")) {
      return;
    }
    items.push({ type: "math", big: true, block: alone, tex: x[1], from, to, lineFrom: lineStart(from), lineTo: lineEnd(to) });
    hide(from, to);
  });
  each(/(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g, (x, from, to) => {
    items.push({ type: "code", from, to, mark: x[1].length });
    hide(from, to);
  });
  each(/(?<![\\$])\$(?![\s$])((?:\\.|[^$\n\\])*?(?:\\.|[^\s$\\]))\$(?!\d)/g, (x, from, to) => {
    items.push({ type: "math", big: false, tex: x[1], from, to });
    hide(from, to);
  });
  each(/(?:^[ \t]*\|[^\n]*(?:\n|$)){2,}/gm, (x, from) => {
    const to = from + x[0].replace(/\n$/, "").length;
    const second = x[0].split("\n")[1] ?? "";
    if (/^\s*\|?(\s*:?-+:?\s*\|)+\s*(:?-+:?\s*)?$/.test(second)) {
      swallow(from, to);
      items.push({ type: "table", from, to, text: text.slice(from, to) });
      hide(from, to);
    }
  });
  each(/%%[\s\S]+?%%/g, (x, from, to) => {
    swallow(from, to);
    items.push({ type: "comment", from, to });
    hide(from, to);
  });
  each(/(!?)\[\[([^[\]\n]+)\]\]/g, (x, from, to) => {
    const bar = x[2].indexOf("|");
    const target = bar < 0 ? x[2] : x[2].slice(0, bar);
    const label = bar < 0 ? "" : x[2].slice(bar + 1);
    const ink = x[1] && /\.(?:ink\.svg|html?)$/i.test(target) && !text.slice(lineStart(from), from).trim() && !text.slice(to, lineEnd(to)).trim();
    items.push(x[1] ? { type: "picture", target, label, from, to, ...(ink ? { [isPage(target) ? "page" : "ink"]: true, lineFrom: lineStart(from), lineTo: lineEnd(to) } : {}) } : { type: "wiki", target, from, to, inner: bar < 0 ? [from + 2, to - 2] : [from + 3 + bar, to - 2] });
    hide(from, to);
  });
  each(/(!?)\[([^\]\n]*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:\s+"[^"\n]*")?\)/g, (x, from, to) => {
    items.push(x[1] ? { type: "picture", target: x[3], label: x[2], from, to } : { type: "link", url: x[3], from, to, inner: [from + 1, from + 1 + x[2].length] });
    if (x[1]) {
      hide(from, to);
    } else {
      hide(from, from + 1);
      hide(from + 1 + x[2].length, to);
    }
  });
  each(/\bhttps?:\/\/[^\s<>\0"')\]]+/g, (x, from, to) => {
    items.push({ type: "url", url: x[0], from, to });
    hide(from, to);
  });
  each(/^[^\n]*$/gm, (x, from, to) => {
    const line = x[0];
    let y;
    if ((y = /^(#{1,6})[ \t]+/.exec(line))) {
      items.push({ type: "heading", level: y[1].length, from, to, mark: from + y[0].length });
    } else if (/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) {
      items.push({ type: "rule", from, to });
      hide(from, to);
    } else {
      let at = 0;
      if ((y = /^[ \t]*(?:>[ \t]?)+/.exec(line))) {
        at = y[0].length;
        const call = /^\[!([\w-]+)\][+-]?[ \t]*/.exec(line.slice(at));
        items.push({ type: "quote", from, to, mark: from + at, call: call && { name: call[1], from: from + at, to: from + at + call[0].length } });
        call && hide(from + at, from + at + call[0].length);
      }
      if ((y = /^([ \t]*)([-*+]|\d+[.)])([ \t]+)(?:\[([ xX])\](?=[ \t]))?/.exec(line.slice(at)))) {
        const b = from + at + y[1].length;
        items.push({ type: "bullet", from: b, to: b + y[2].length, dot: y[2].length == 1 && "-*+".includes(y[2]), after: b + y[2].length + y[3].length, task: y[4] !== undefined, line: from, hang: (y[1].replace(/\t/g, "    ").length + at) * 0.27 + (y[4] === undefined ? y[2].length * 0.5 + 0.35 : 1.45) });
        hide(b, b + y[2].length);
        if (y[4] !== undefined) {
          const t = b + y[2].length + y[3].length;
          items.push({ type: "tick", from: t, to: t + 3, on: y[4] != " ", lineFrom: from, lineTo: to });
          hide(t, t + 3);
        }
      }
    }
  });
  const pair = (type, re, n) =>
    each(re, (x, from, to) => {
      items.push({ type, from, to, mark: n });
      hide(from, from + n);
      hide(to - n, to);
    });
  pair("strong", /(\*\*|__)(?=[^\s*_])([^\n]*?[^\s\n])\1/g, 2);
  pair("strike", /~~(?=\S)([^\n~]*?\S)~~/g, 2);
  pair("mark", /==(?=\S)([^\n=]*?\S)==/g, 2);
  pair("em", /(?<![\w*\\])\*(?![\s*])([^*\n]*?[^\s*])\*(?!\*)|(?<![\w\\])_(?![\s_])([^_\n]*?[^\s_])_(?!\w)/g, 1);
  each(/(?<![^\s(])#([\p{L}_][\p{L}\p{N}_/-]*)/gu, (x, from, to) => {
    items.push({ type: "tag", tag: x[1], from, to });
  });
  return items.sort((a, b) => a.from - b.from || b.to - a.to);
}

// ---- Drawing them -----------------------------------------------------------

class MathWidget extends WidgetType {
  constructor(tex, big, block) {
    super();
    Object.assign(this, { tex, big, block });
  }
  eq(o) {
    return o.tex == this.tex && o.big == this.big && o.block == this.block;
  }
  toDOM() {
    const e = h(this.block ? "div" : "span", { class: `math kd-math${this.big ? " big" : ""}`, title: "Click to edit" });
    e.dataset.tex = this.tex;
    drawMath(e);
    return e;
  }
  get estimatedHeight() {
    return this.block ? 58 : -1;
  }
  ignoreEvent() {
    return false;
  }
}

/** A plain element that depends only on `key`. */
class Drawn extends WidgetType {
  constructor(key, make, { inert = false, tall = -1 } = {}) {
    super();
    Object.assign(this, { key, make, inert, tall });
  }
  eq(o) {
    return o.key == this.key;
  }
  toDOM(view) {
    return this.make(view);
  }
  get estimatedHeight() {
    return this.tall;
  }
  ignoreEvent() {
    return this.inert;
  }
}

/** Room for a drawing. ink.mjs fills it in. */
class InkWidget extends WidgetType {
  constructor(target, width, tall) {
    super();
    Object.assign(this, { target, width, tall });
  }
  eq(o) {
    return o.target == this.target && o.width == this.width;
  }
  toDOM() {
    return h("div", { class: "kd-ink", title: "Click to draw", data: { target: this.target, width: this.width } });
  }
  get estimatedHeight() {
    return this.tall;
  }
  ignoreEvent() {
    return false;
  }
}

/** Room for a page that runs. viewers.mjs puts it there. */
class PageWidget extends WidgetType {
  constructor(rel, tall) {
    super();
    Object.assign(this, { rel, tall });
  }
  eq(o) {
    return o.rel == this.rel && o.tall == this.tall;
  }
  toDOM() {
    return h("div", { class: "kd-viewer-line" }, spot(this.rel, this.tall));
  }
  get estimatedHeight() {
    return this.tall + 40;
  }
  ignoreEvent() {
    return true;
  }
}

const openField = StateEffect.define();
const closeField = StateEffect.define();
const setFocus = StateEffect.define();
const refresh = StateEffect.define();
const byField = Annotation.define();
const External = Annotation.define();
let serial = 0;
let mathlive = null;

/**
 * Firefox strips HTML that scripts add to its own pages, down to the parts
 * MathLive needs to work. Our copy of MathLive calls kdHTML instead: the same
 * idea, but it lets through what a math field is made of and nothing that could
 * run or load anything. (This page's CSP blocks inline script as well.)
 */
const BANNED = "script, iframe, object, embed, link, meta, base, form, img, video, audio, image, use, foreignObject, animate, set";
function setHTML(html) {
  const body = new DOMParser().parseFromString(String(html), "text/html").body;
  body.querySelectorAll(BANNED).forEach(e => e.remove());
  for (const e of body.querySelectorAll("*")) {
    for (const { name } of [...e.attributes]) {
      if (/^on|^(xlink:)?href$|^src|^action$|^formaction$/i.test(name)) {
        e.removeAttribute(name);
      }
    }
  }
  (this instanceof HTMLTemplateElement ? this.content : this).replaceChildren(...document.adoptNode(body).childNodes);
}

function loadMathLive() {
  if (!mathlive) {
    for (const type of [Element, ShadowRoot]) {
      Object.defineProperty(type.prototype, "kdHTML", { set: setHTML });
    }
  }
  mathlive ??= import("./vendor/mathlive/mathlive.mjs").then(m => {
    m.MathfieldElement.fontsDirectory = "chrome://browser/content/komodo/vendor/mathlive/fonts";
    m.MathfieldElement.soundsDirectory = null;
    m.MathfieldElement.computeEngine = null;
    return m;
  });
  return mathlive;
}

/** The visual editor, sitting where the equation was. */
class FieldWidget extends WidgetType {
  constructor(field, tex) {
    super();
    Object.assign(this, { id: field.id, field, tex });
  }
  eq(o) {
    return o.id == this.id;
  }
  ignoreEvent() {
    return true;
  }
  destroy(dom) {
    dom.gone = true;
  }
  toDOM(view) {
    const { id, big, at } = this.field;
    const box = h(big ? "div" : "span", { class: `kd-field${big ? " big" : ""}` });
    const now = () => view.state.field(live).field;
    const leave = (where, focus = true) => {
      const f = now();
      if (box.gone || f?.id != id) {
        return;
      }
      const pos = where == "before" ? f.from : f.to;
      const empty = !box.field?.value.trim();
      view.dispatch({
        effects: closeField.of(null),
        ...(empty ? { changes: { from: f.from, to: f.to }, selection: { anchor: f.from } } : focus ? { selection: { anchor: pos } } : {}),
      });
      focus && view.focus();
    };
    box.leave = leave;
    loadMathLive().then(({ MathfieldElement }) => {
      if (box.gone) {
        return;
      }
      const mf = new MathfieldElement();
      box.field = mf;
      mf.mathVirtualKeyboardPolicy = "manual";
      mf.defaultMode = big ? "math" : "inline-math";
      mf.smartFence = true;
      const source = () => {
        const f = now();
        view.dispatch({ effects: closeField.of(null), selection: { anchor: f.from + f.open } });
        view.focus();
      };
      box.append(mf, h("button", { type: "button", title: "Edit as LaTeX", onmousedown: e => e.preventDefault(), onclick: source }, "LaTeX"));
      mf.menuItems = [];
      mf.setValue(this.tex.trim(), { silenceNotifications: true });
      // Anything it doesn't fully understand would be damaged on the way back.
      if (mf.errors?.length || risky(this.tex)) {
        toast("This one has LaTeX the visual editor can't handle, so here's the source.");
        source();
        return;
      }
      mf.addEventListener("input", () => {
        const f = now();
        if (box.gone || f?.id != id) {
          return;
        }
        const old = view.state.sliceDoc(f.from, f.to);
        const pad = /^\$\$?(\s*)/.exec(old)[1];
        const end = /(\s*)\$\$?$/.exec(old)[1];
        const d = big ? "$$" : "$";
        const tex = mf.getValue("latex").replace(/\n+/g, " ").trim();
        view.dispatch({ changes: { from: f.from + d.length + pad.length, to: Math.max(f.from + d.length + pad.length, f.to - d.length - end.length), insert: tex }, annotations: byField.of(id), userEvent: "input.type" });
      });
      mf.addEventListener("move-out", e => { e.preventDefault(); leave(/back|up/.test(e.detail.direction) ? "before" : "after"); });
      mf.addEventListener("keydown", e => {
        if (e.key == "Escape" || (e.key == "Enter" && mf.mode != "latex" && !e.shiftKey)) {
          e.preventDefault();
          e.stopPropagation();
          leave("after");
        } else if (e.key == "Backspace" && !mf.value) {
          e.preventDefault();
          leave("after");
        } else if (e.ctrlKey && "sne".includes(e.key)) {
          leave("after");
        }
      }, true);
      box.addEventListener("keydown", e => {
        e.stopPropagation(); // the note has keys of its own
        if (e.ctrlKey && e.key.toLowerCase() == "m") {
          e.preventDefault(); // already here, so don't mute the tab or open the phone view
        }
      });
      mf.addEventListener("focusout", () => setTimeout(() => !box.gone && !mf.hasFocus() && document.hasFocus() && leave("after", false), 60));
      requestAnimationFrame(() => {
        mf.focus();
        at == "start" ? (mf.position = 0) : at == "all" ? mf.select() : (mf.position = mf.lastOffset);
      });
    }, e => {
      console.error(e);
      toast("The visual editor couldn't start. You can still edit the LaTeX.", null, { error: true });
      leave("after");
    });
    return box;
  }
}

const risky = tex => /(^|[^\\])%|\\(label|ref|eqref|tag|def|newcommand|ce|pu|require|class|cssId|style|html\w*|href|url|includegraphics)\b/.test(tex);

function openVisual(view, item, at = "end") {
  const text = view.state.sliceDoc(item.from, item.to);
  const open = /^\$\$?\s*/.exec(text)[0].length;
  view.dispatch({ effects: openField.of({ id: ++serial, from: item.from, to: item.to, big: !!item.big, block: !!item.block, open, at }) });
}

function insertMath(view, big) {
  const { from, to } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  const tex = view.state.sliceDoc(from, to).replace(/\n+/g, " ").trim();
  if (view.state.field(live).items.some(i => i.type == "math" && i.from < from && i.to > from)) {
    return true;
  }
  const alone = big && !view.state.sliceDoc(line.from, from).trim() && !view.state.sliceDoc(to, view.state.doc.lineAt(to).to).trim();
  const before = big && !alone ? "\n" : "";
  const after = big && !alone ? "\n" : "";
  const d = big ? "$$" : "$";
  view.dispatch({
    changes: { from, to, insert: `${before}${d}${tex}${d}${after}` },
    effects: openField.of({ id: ++serial, from: from + before.length, to: from + before.length + d.length * 2 + tex.length, big, block: big, open: d.length, at: "end", mapped: true }),
  });
  return true;
}

/** items + cursor -> decorations */
function build(state, items, focus, field, host) {
  const out = [];
  const doc = state.doc;
  const sel = state.selection.ranges;
  const touch = (a, b) => focus && sel.some(r => r.from <= b && r.to >= a);
  const inside = i => focus && sel.some(r => (r.head > i.from && r.head < i.to) || (r.anchor > i.from && r.anchor < i.to));
  const onLine = i => touch(doc.lineAt(i.from).from, doc.lineAt(Math.min(i.to, doc.length)).to);
  const hideMark = (a, b) => a < b && out.push(Decoration.replace({}).range(a, b));
  const cls = (a, b, c, attributes) => a < b && out.push(Decoration.mark({ class: c, attributes }).range(a, b));
  const lines = (a, b, c) => {
    for (let l = doc.lineAt(a); ; l = doc.line(l.number + 1)) {
      out.push(Decoration.line({ class: typeof c == "function" ? c(l) : c }).range(l.from));
      if (l.to >= b || l.number == doc.lines) {
        break;
      }
    }
  };
  if (field) {
    const w = new FieldWidget(field, state.sliceDoc(field.from, field.to).replace(/^\$\$?|\$\$?$/g, ""));
    const a = field.block ? doc.lineAt(field.from).from : field.from;
    const b = field.block ? doc.lineAt(field.to).to : field.to;
    out.push(Decoration.replace({ widget: w, block: field.block }).range(a, b));
  }
  for (const i of items) {
    if (field && i.from < field.to && i.to > field.from) {
      if (i.type == "math") {
        continue;
      }
    }
    switch (i.type) {
      case "math":
        if (inside(i)) {
          cls(i.from, i.to, "kd-src");
        } else {
          out.push(Decoration.replace({ widget: new MathWidget(i.tex, i.big, i.block), block: !!i.block }).range(i.block ? i.lineFrom : i.from, i.block ? i.lineTo : i.to));
        }
        break;
      case "props":
        lines(i.from, i.to, "kd-propline");
        break;
      case "fence":
        if (i.live && !inside(i)) {
          out.push(Decoration.replace({ widget: new Drawn(`${i.chart ? "c" : "l"}${i.sql}`, view => {
            const e = h("div", { class: "page kd-live", ...(i.chart ? { data: { chart: i.sql } } : { title: "Click to change what it shows", data: { sql: i.sql } }) });
            const inside = () => {
              const at = view.state.doc.lineAt(view.posAtDOM(e));
              view.dispatch({ selection: { anchor: Math.min(at.to + 1, view.state.doc.length) } });
              view.focus();
            };
            e.addEventListener("komodo-text", inside);
            e.addEventListener("mousedown", ev => {
              if (!i.chart && !ev.target.closest("a, input")) {
                ev.preventDefault();
                inside();
              }
            });
            return host.live(e);
          }, { inert: true, tall: host.liveHeight(i.sql, i.chart) }), block: true }).range(i.from, i.to));
          break;
        }
        lines(i.from, i.to, l => `kd-codeline${l.from <= i.from ? " first" : ""}${l.to >= i.to ? " last" : ""}`);
        break;
      case "code":
        cls(i.from, i.to, "kd-code");
        if (!touch(i.from, i.to)) {
          hideMark(i.from, i.from + i.mark);
          hideMark(i.to - i.mark, i.to);
        }
        break;
      case "table":
        if (touch(i.from, i.to)) {
          lines(i.from, i.to, "kd-tableline");
        } else {
          out.push(Decoration.replace({ widget: new Drawn(`t${i.text}`, view => {
            const e = h("div", { class: "page kd-table", title: "Click to edit" }, render(i.text, host));
            e.addEventListener("mousedown", ev => {
              if (!ev.target.closest("a")) {
                ev.preventDefault();
                view.dispatch({ selection: { anchor: view.posAtDOM(e) } });
                view.focus();
              }
            });
            return e;
          }, { inert: true, tall: 30 * i.text.split("\n").length }), block: true }).range(i.from, i.to));
        }
        break;
      case "picture": {
        if (i.ink && host.ink(i.target)) {
          if (inside(i)) {
            cls(i.from, i.to, "kd-src");
          } else {
            const w = /(?:^|\|)(\d+)(?:x\d+)?$/.exec(i.label)?.[1] ?? "";
            out.push(Decoration.replace({ widget: new InkWidget(i.target, w, host.inkHeight(i.target)), block: true }).range(i.lineFrom, i.lineTo));
          }
          break;
        }
        const run = i.page && host.viewer?.(decode(i.target));
        if (run) {
          if (inside(i)) {
            cls(i.from, i.to, "kd-src");
          } else {
            out.push(Decoration.replace({ widget: new PageWidget(run, tallOf(i.label)), block: true }).range(i.lineFrom, i.lineTo));
          }
          break;
        }
        const url = host.picture(decode(i.target));
        if (touch(i.from, i.to) || !url) {
          cls(i.from, i.to, url ? "kd-src" : "kd-link", url ? null : { "data-note": i.target });
        } else {
          const w = /(?:^|\|)(\d+)(?:x\d+)?$/.exec(i.label)?.[1];
          out.push(Decoration.replace({ widget: new Drawn(`p${url} ${w}`, () => h("span", { class: "kd-pic" }, h("img", { src: url, width: w, alt: w ? "" : i.label }))) }).range(i.from, i.to));
        }
        break;
      }
      case "wiki":
      case "link": {
        const [a, b] = i.inner;
        const data = i.type == "wiki" ? { "data-note": i.target } : { "data-url": i.url };
        const lost = i.type == "wiki" && !host.exists(i.target);
        const open = touch(i.from, i.to);
        cls(open ? i.from : a, open ? i.to : b, `kd-link${lost ? " missing" : ""}${open ? " open" : i.url && momentOf(i.url) ? " kd-time" : ""}`, data);
        if (!open && a < b) {
          hideMark(i.from, a);
          hideMark(b, i.to);
        }
        break;
      }
      case "url":
        cls(i.from, i.to, touch(i.from, i.to) ? "kd-link open" : "kd-link", { "data-url": i.url });
        break;
      case "tag":
        cls(i.from, i.to, touch(i.from, i.to) ? "kd-tag open" : "kd-tag", { "data-tag": i.tag });
        break;
      case "comment":
        cls(i.from, i.to, "kd-dim");
        break;
      case "heading":
        lines(i.from, i.from, `kd-h kd-h${i.level}`);
        onLine(i) ? cls(i.from, i.mark, "kd-dim") : hideMark(i.from, i.mark);
        break;
      case "rule":
        onLine(i) || out.push(Decoration.replace({ widget: new Drawn("hr", () => h("span", { class: "kd-rule" })) }).range(i.from, i.to));
        break;
      case "quote":
        lines(i.from, i.from, `kd-quote${i.call ? " kd-call" : ""}`);
        if (onLine(i)) {
          cls(i.from, i.mark, "kd-dim");
        } else {
          hideMark(i.from, i.mark);
          if (i.call) {
            const plain = i.to <= i.call.to;
            out.push(Decoration.replace(plain ? { widget: new Drawn(`c${i.call.name}`, () => h("span", {}, i.call.name[0].toUpperCase() + i.call.name.slice(1).toLowerCase())) } : {}).range(i.call.from, i.call.to));
          }
        }
        break;
      case "bullet":
        cls(i.from, i.to, "kd-bullet");
        out.push(Decoration.line({ class: "kd-item", attributes: { style: `--hang: ${i.hang.toFixed(2)}em` } }).range(i.line));
        if (i.task) {
          touch(i.from, i.to) || hideMark(i.from, i.after); // the box stands in for the dot
        } else if (i.dot && !touch(i.from, i.to)) {
          out.push(Decoration.replace({ widget: new Drawn("dot", () => h("span", { class: "kd-dot" }, "•")) }).range(i.from, i.to));
        }
        break;
      case "tick":
        if (i.on) {
          lines(i.from, i.from, "kd-done");
        }
        if (!inside(i)) {
          out.push(Decoration.replace({ widget: new Drawn(`x${i.on}`, view => {
            const box = h("input", { type: "checkbox", checked: i.on, tabindex: "-1" });
            box.addEventListener("mousedown", e => {
              e.preventDefault();
              const at = view.posAtDOM(box);
              view.dispatch({ changes: { from: at + 1, to: at + 2, insert: view.state.sliceDoc(at + 1, at + 2) == " " ? "x" : " " }, userEvent: "input" });
            });
            box.addEventListener("click", e => e.preventDefault());
            return box;
          }, { inert: true }) }).range(i.from, i.to));
        }
        break;
      default: {
        // strong, em, strike, mark
        cls(i.from, i.to, `kd-${i.type}`);
        if (!touch(i.from, i.to)) {
          hideMark(i.from, i.from + i.mark);
          hideMark(i.to - i.mark, i.to);
        } else {
          cls(i.from, i.from + i.mark, "kd-dim");
          cls(i.to - i.mark, i.to, "kd-dim");
        }
      }
    }
  }
  return Decoration.set(out, true);
}

const decode = s => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

let live; // the StateField, made once per page
const Host = CM.codemirrorState.Facet.define({ combine: v => v[0] });

live = StateField.define({
  create(state) {
    const items = scan(state.doc.toString());
    return { items, focus: false, field: null, deco: build(state, items, false, null, state.facet(Host)) };
  },
  update(v, tr) {
    let { items, focus, field } = v;
    let stale = tr.docChanged || !!tr.selection;
    if (tr.docChanged) {
      items = scan(tr.newDoc.toString());
      if (field) {
        // Its own edits stay inside; anything else that cuts into it closes it.
        const from = tr.changes.mapPos(field.from, -1);
        const to = tr.changes.mapPos(field.to, 1);
        field = { ...field, from, to };
        const s = tr.newDoc.sliceString(from, to);
        if (!/^\$\$?[\s\S]*\$$/.test(s) || (tr.annotation(byField) != field.id && tr.changes.touchesRange(v.field.from, v.field.to) === "cover")) {
          field = null;
        }
      }
    }
    for (const e of tr.effects) {
      if (e.is(openField)) {
        field = e.value;
      } else if (e.is(closeField)) {
        field = null;
      } else if (e.is(setFocus)) {
        focus = e.value;
      } else if (!e.is(refresh)) {
        continue;
      }
      stale = true;
    }
    return stale ? { items, focus, field, deco: build(tr.state, items, focus, field, tr.state.facet(Host)) } : v;
  },
  provide: f => EditorView.decorations.from(f, v => v.deco),
});

/** A picture of the equation being typed, just below it. */
const makePeek = () => {
  const dom = h("div", { class: "kd-peek" });
  const inner = h("div", { class: "math big" });
  dom.append(inner);
  const draw = state => {
    const i = peeked(state);
    if (i && inner.dataset.tex != i.tex) {
      inner.dataset.tex = i.tex;
      drawMath(inner);
    }
  };
  return { dom, update: u => draw(u.state), mount: view => draw(view.state) };
};
const peeked = state => {
  const v = state.field(live, false);
  const { head } = state.selection.main;
  return v?.focus && !v.field ? v.items.find(i => i.type == "math" && i.from < head && i.to > head) : null;
};
const peek = StateField.define({
  create: () => null,
  update(t, tr) {
    const i = peeked(tr.state);
    if (!i) {
      return null;
    }
    const pos = i.block ? i.lineTo : i.from;
    return t?.pos == pos ? t : { pos, above: false, strictSide: false, create: makePeek };
  },
  provide: f => showTooltip.from(f),
});

// ---- Typing -----------------------------------------------------------------

const wrap = (mark, end = mark) => view => {
  view.dispatch(view.state.changeByRange(r => {
    const s = view.state.sliceDoc(r.from, r.to);
    if (s.length >= mark.length + end.length && s.startsWith(mark) && s.endsWith(end)) {
      return { changes: { from: r.from, to: r.to, insert: s.slice(mark.length, s.length - end.length) }, range: EditorSelection.range(r.from, r.to - mark.length - end.length) };
    }
    return { changes: [{ from: r.from, insert: mark }, { from: r.to, insert: end }], range: EditorSelection.range(r.from + mark.length, r.to + mark.length) };
  }), { userEvent: "input", scrollIntoView: true });
  return true;
};

const BULLET = /^([ \t]*(?:>[ \t]?)*[ \t]*)([-*+]|(\d+)([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/;

function newline(view) {
  const { state } = view;
  const { from, to } = state.selection.main;
  const line = state.doc.lineAt(from);
  const m = BULLET.exec(line.text);
  if (from != to || !m || from < line.from + m[0].length) {
    const quote = /^[ \t]*(?:>[ \t]?)+/.exec(line.text);
    if (from == to && quote && from >= line.from + quote[0].length && line.text.trim() != quote[0].trim()) {
      view.dispatch({ ...state.replaceSelection(`\n${quote[0]}`), scrollIntoView: true, userEvent: "input" });
      return true;
    }
    return false;
  }
  if (line.text == m[0]) {
    view.dispatch({ changes: { from: line.from, to: line.to }, userEvent: "input" }); // an empty bullet ends the list
    return true;
  }
  view.dispatch({ ...state.replaceSelection(`\n${m[1]}${m[3] ? Number(m[3]) + 1 + m[4] : m[2]}${m[5]}${m[6] ? "[ ] " : ""}`), scrollIntoView: true, userEvent: "input" });
  return true;
}

const indent = less => view => {
  const { state } = view;
  const { from, to, empty } = state.selection.main;
  const a = state.doc.lineAt(from);
  const b = state.doc.lineAt(to);
  if (empty && !BULLET.test(a.text)) {
    if (!less) {
      view.dispatch(state.replaceSelection("\t"), { userEvent: "input", scrollIntoView: true });
    }
    return true;
  }
  const changes = [];
  for (let n = a.number; n <= b.number; n++) {
    const l = state.doc.line(n);
    const cut = /^(\t| {1,4})/.exec(l.text);
    if (!less) {
      changes.push({ from: l.from, insert: "\t" });
    } else if (cut) {
      changes.push({ from: l.from, to: l.from + cut[0].length });
    }
  }
  view.dispatch({ changes, userEvent: "input" });
  return true;
};

/** Stepping sideways into an equation opens it visually. */
const step = (dir, back = false) => view => {
  const { main } = view.state.selection;
  const { items, field } = view.state.field(live);
  if (!main.empty || field) {
    return false;
  }
  const i = items.find(x => x.type == "math" && (dir < 0 ? x.to : x.from) == main.head);
  if (!i) {
    return false;
  }
  openVisual(view, i, dir < 0 ? "end" : "start");
  return true;
};

const GREEK = "alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi rho sigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega";
const SIGNS = "partial nabla infty cdot times pm mp approx sim simeq equiv neq leq geq ll gg propto to rightarrow leftarrow leftrightarrow Rightarrow Leftrightarrow mapsto in notin subset supset cup cap forall exists int iint oint sum prod lim ln log exp sin cos tan sinh cosh tanh max min det tr Re Im hbar ell dagger circ degree angle perp parallel cdots ldots vdots quad qquad left right langle rangle rightleftharpoons";
const SHAPES = [
  ["\\frac{#{a}}{#{b}}", "\\frac"], ["\\dfrac{#{a}}{#{b}}", "\\dfrac"], ["\\sqrt{#{x}}", "\\sqrt"], ["\\sqrt[#{n}]{#{x}}", "\\sqrt[n]"],
  ["\\vec{#{x}}", "\\vec"], ["\\hat{#{x}}", "\\hat"], ["\\bar{#{x}}", "\\bar"], ["\\dot{#{x}}", "\\dot"], ["\\ddot{#{x}}", "\\ddot"], ["\\tilde{#{x}}", "\\tilde"],
  ["\\mathbf{#{x}}", "\\mathbf"], ["\\mathrm{#{x}}", "\\mathrm"], ["\\mathcal{#{x}}", "\\mathcal"], ["\\mathbb{#{x}}", "\\mathbb"], ["\\text{#{x}}", "\\text"], ["\\boxed{#{x}}", "\\boxed"], ["\\overline{#{x}}", "\\overline"], ["\\underbrace{#{x}}_{#{y}}", "\\underbrace"], ["\\ce{#{H2O}}", "\\ce"],
  ["\\int_{#{a}}^{#{b}} #{f}\\,d#{x}", "\\int_a^b"], ["\\sum_{#{n=1}}^{#{N}}", "\\sum_n^N"], ["\\frac{\\partial #{f}}{\\partial #{x}}", "\\pd"], ["\\frac{d#{f}}{d#{x}}", "\\dd"],
  ["\\begin{aligned}\n#{a} &= #{b} \\\\\n\\end{aligned}", "\\aligned"], ["\\begin{bmatrix} #{a} & #{b} \\\\ #{c} & #{d} \\end{bmatrix}", "\\bmatrix"], ["\\begin{pmatrix} #{a} & #{b} \\\\ #{c} & #{d} \\end{pmatrix}", "\\pmatrix"], ["\\begin{cases} #{a} & #{x>0} \\\\ #{b} & #{x<0} \\end{cases}", "\\cases"],
];

function complete(host) {
  const commands = [
    ...SHAPES.map(([t, label]) => snippetCompletion(t, { label, boost: 2 })),
    ...`${GREEK} ${SIGNS}`.split(" ").map(c => ({ label: `\\${c}` })),
  ].map(c => ({ ...c, tex: true }));
  return ctx => {
    const link = ctx.matchBefore(/\[\[[^[\]\n|#]*$/);
    if (link) {
      const names = host.names();
      return {
        from: link.from + 2,
        validFor: /^[^[\]\n|#]*$/,
        options: names.map(n => ({
          label: n.title,
          detail: n.dir,
          apply: (view, c, from, to) => {
            const end = view.state.sliceDoc(to, to + 2) == "]]" ? to + 2 : to;
            view.dispatch({ changes: { from, to: end, insert: `${n.insert}]]` }, selection: { anchor: from + n.insert.length + 2 }, userEvent: "input.complete" });
          },
        })),
      };
    }
    const cmd = ctx.matchBefore(/\\[a-zA-Z]*$/);
    if (cmd && ctx.state.field(live).items.some(i => i.type == "math" && i.from < ctx.pos && i.to > ctx.pos)) {
      return { from: cmd.from, options: commands, validFor: /^\\[a-zA-Z]*$/ };
    }
    return null;
  };
}

/** A tiny drawing next to each LaTeX suggestion. */
const glyph = {
  position: 80,
  render(c) {
    if (!c.tex) {
      return null;
    }
    const e = h("span", { class: "kd-glyph math" });
    const plain = { "\\pd": "\\frac{\\partial f}{\\partial x}", "\\dd": "\\frac{df}{dx}", "\\aligned": "a=b", "\\bmatrix": "\\begin{bmatrix}a&b\\\\c&d\\end{bmatrix}", "\\pmatrix": "\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}", "\\cases": "\\{", "\\left": "\\Big(", "\\right": "\\Big)", "\\quad": "", "\\qquad": "", "\\frac": "\\frac ab", "\\dfrac": "\\frac ab", "\\underbrace": "\\underbrace{x}", "\\ce": "\\ce{H2O}", "\\sqrt[n]": "\\sqrt[n]{x}", "\\int_a^b": "\\int_a^b", "\\sum_n^N": "\\sum_n^N" };
    e.dataset.tex = plain[c.label] ?? (SHAPES.some(s => s[1] == c.label) ? `${c.label}{x}` : c.label);
    drawMath(e);
    return e;
  },
};

// Typing $ around things: "$" then "$" steps over, and a selection gets wrapped.
const dollars = EditorView.inputHandler.of((view, from, to, text) => {
  const { doc } = view.state;
  if (/^\d$/.test(text) && from == to && /^(?:|[^$\\])\$\$$/.test(doc.sliceString(Math.max(0, from - 2), from + 1)) && doc.sliceString(from + 1, from + 2) != "$") {
    // "$5" is a price until proven otherwise, so take back the closing one.
    view.dispatch({ changes: { from, to: from + 1, insert: text }, selection: { anchor: from + 1 }, userEvent: "input.type" });
    return true;
  }
  if (text != "$" || view.state.readOnly) {
    return false;
  }
  if (from != to) {
    return wrap("$")(view);
  }
  const before = doc.sliceString(Math.max(0, from - 1), from);
  const after = doc.sliceString(from, from + 1);
  if (before == "$" && after == "$" && doc.sliceString(from + 1, from + 2) != "$") {
    // "$|$" and another $: make it a display equation
    view.dispatch({ changes: { from, insert: "$$" }, selection: { anchor: from + 1 }, userEvent: "input.type" });
    return true;
  }
  if (after == "$") {
    const n = doc.sliceString(from, from + 2) == "$$" ? 2 : 1;
    view.dispatch({ selection: { anchor: from + n }, userEvent: "select" });
    return true;
  }
  // Not for prices: only pair up when nothing follows on this word.
  if (/^\S/.test(after) || /[\w\\]/.test(before)) {
    return false;
  }
  view.dispatch({ changes: { from, insert: "$$" }, selection: { anchor: from + 1 }, userEvent: "input.type" });
  return true;
});

const inkLine = (state, line) => /^\s*!\[\[[^\]\n]+\.(?:ink\.svg|html?)(\|[^\]\n]*)?\]\]\s*$/i.test(line.text) && state.field(live, false)?.items.some(i => (i.ink || i.page) && i.lineFrom == line.from);

/** A live table right before or after this spot. */
const liveAt = (state, pos) => state.field(live, false)?.items.find(i => i.live && (i.from == pos || i.to == pos));

/** Words typed at the edge of a drawing or live table go on a line of their own. */
const besideInk = EditorView.inputHandler.of((view, from, to, text) => {
  const line = view.state.doc.lineAt(from);
  if (from != to || (from != line.from && from != line.to)) {
    return false;
  }
  const block = liveAt(view.state, from);
  if (!block && !inkLine(view.state, line)) {
    return false;
  }
  const before = block ? from == block.from : from == line.from;
  view.dispatch({ changes: { from, insert: before ? `${text}\n` : `\n${text}` }, selection: { anchor: from + text.length + (before ? 0 : 1) }, userEvent: "input.type", scrollIntoView: true });
  return true;
});

/** Backspace just after a drawing takes the drawing, not a letter of its file name. */
function eraseInk(view) {
  const { from, to } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  if (from != to) {
    return false;
  }
  const block = liveAt(view.state, from);
  if (block?.to == from) {
    view.dispatch({ selection: { anchor: from - line.length } }); // open it up instead of breaking it
    return true;
  }
  if (from == line.to && from > line.from && inkLine(view.state, line)) {
    view.dispatch({ changes: { from: line.from, to: Math.min(line.to + 1, view.state.doc.length) }, userEvent: "delete" });
    return true;
  }
  if (from == line.from && line.number > 1 && line.text && inkLine(view.state, view.state.doc.line(line.number - 1))) {
    view.dispatch({ selection: { anchor: from - 1 } });
    return true;
  }
  return false;
}

// ---- The editor -------------------------------------------------------------

/**
 * host: {picture, exists, embed (as for render), names() -> [{title, dir, insert}],
 *        follow(dataset, event), changed(text), paste(event) -> bool, menu(event)}
 */
export class LiveEditor {
  #plain = new Compartment();
  #ro = new Compartment();
  #spell = new Compartment();

  constructor(host, { spellcheck = false, source = false, hint = "Write here. $ for math, [[ to link a note, - [ ] for a task." } = {}) {
    this.hint = hint;
    this.host = host;
    this.spellcheck = spellcheck;
    this.source = source;
    this.view = new EditorView({ state: this.#state("", false) });
    this.dom = this.view.dom;
    this.viewers = new Viewers({
      scroller: this.view.scrollDOM,
      spots: () => this.#spots(),
      resize: (rel, nth, tall) => this.sizePage(rel, nth, tall),
      remove: (rel, nth) => this.sizePage(rel, nth, null),
      moved: () => this.resized(true),
    });
  }

  #state(doc, readOnly) {
    const { host } = this;
    return EditorState.create({
      doc,
      extensions: [
        Host.of(host),
        this.#plain.of(this.source ? [] : [live, peek]),
        this.#ro.of(EditorState.readOnly.of(readOnly)),
        this.#spell.of(EditorView.contentAttributes.of({ spellcheck: String(this.spellcheck), "aria-label": "Note" })),
        Prec.highest(keymap.of([
          { key: "Mod-b", run: wrap("**") },
          { key: "Mod-i", run: wrap("*") },
          { key: "Mod-k", run: wrap("[", "]()") },
          { key: "Mod-m", run: v => !this.source && !v.state.readOnly && insertMath(v, false), preventDefault: true },
          { key: "Mod-Shift-m", run: v => !this.source && !v.state.readOnly && insertMath(v, true), preventDefault: true },
        ])),
        Prec.high(keymap.of([
          { key: "Backspace", run: v => !this.source && !v.state.readOnly && eraseInk(v) },
          { key: "ArrowLeft", run: v => !this.source && !v.state.readOnly && step(-1)(v) },
          { key: "ArrowRight", run: v => !this.source && !v.state.readOnly && step(1)(v) },
          { key: "Backspace", run: v => !this.source && !v.state.readOnly && step(-1)(v) },
        ])),
        autocompletion({ override: [this.source ? () => null : complete(host)], icons: false, addToOptions: [glyph], maxRenderedOptions: 60 }),
        keymap.of([...completionKeymap, { key: "Enter", run: newline }, { key: "Tab", run: indent(false), shift: indent(true) }, ...searchKeymap]),
        history(),
        search({ top: true }),
        dollars,
        besideInk,
        placeholder(this.hint),
        EditorView.lineWrapping,
        EditorState.tabSize.of(4),
        EditorView.focusChangeEffect.of((_s, on) => setFocus.of(on)),
        EditorView.updateListener.of(u => {
          if (u.docChanged && !u.transactions.some(t => t.annotation(External))) {
            host.changed(u.state.doc.toString());
          }
          host.drawn(u);
          if (this.viewers && (u.docChanged || u.geometryChanged || u.viewportChanged || u.transactions.length)) {
            this.viewers.place();
            this.viewers.soon();
          }
        }),
        EditorView.domEventHandlers({
          mousedown: (e, view) => this.#mouse(e, view),
          paste: e => host.paste(e),
          drop: e => host.drop?.(e) ?? false,
          contextmenu: e => host.menu(e),
        }),
      ],
    });
  }

  #mouse(e, view) {
    if (e.button > 1) {
      return false;
    }
    if (e.button == 0 && e.target.closest?.(".kd-ink") && !view.state.readOnly) {
      e.preventDefault();
      this.host.pen();
      return true;
    }
    const math = e.target.closest?.(".kd-math");
    if (math && e.button == 0) {
      const pos = view.posAtDOM(math);
      const i = view.state.field(live).items.find(x => x.type == "math" && x.tex == math.dataset.tex && (x.from == pos || x.lineFrom == pos));
      if (i) {
        if (view.state.readOnly) {
          return true;
        }
        e.preventDefault();
        openVisual(view, i);
        return true;
      }
    }
    const a = e.target.closest?.("[data-note], [data-url], [data-tag]");
    if (a && !a.closest(".kd-table") && (!a.classList.contains("open") || e.ctrlKey || e.button == 1)) {
      e.preventDefault();
      this.host.follow(a.dataset, e);
      return true;
    }
    return false;
  }

  get value() {
    return this.view.state.doc.toString();
  }

  /** Everything scan() found in the note as it is now. */
  get items() {
    return this.view.state.field(live, false)?.items ?? scan(this.value);
  }

  /** Pages that run in this note, with their place in it. */
  #pages() {
    return this.source ? [] : this.items.filter(i => i.page).map(i => ({ i, rel: this.host.viewer?.(decode(i.target)) })).filter(p => p.rel);
  }

  #spots() {
    const pages = this.#pages();
    if (!pages.length) {
      return [];
    }
    const { view } = this;
    const made = new Map([...view.contentDOM.querySelectorAll(".kd-viewer-line")].map(e => [view.posAtDOM(e), e.firstChild]));
    const top = view.documentTop - view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.scrollTop;
    return pages.map(({ i, rel }) => {
      const el = made.get(i.lineFrom) ?? null;
      const { from, to } = view.viewport;
      return { rel, el, tall: tallOf(i.label), top: el ? 0 : top + view.lineBlockAt(i.lineFrom).top + 6, hidden: !el && i.lineFrom >= from && i.lineTo <= to };
    });
  }

  /** Writes how tall a page is into the note, or takes it out if tall is null. */
  sizePage(rel, nth, tall) {
    const i = this.#pages().filter(p => p.rel == rel)[nth]?.i;
    if (!i || this.readOnly) {
      return;
    }
    const { doc } = this.view.state;
    this.view.dispatch({ changes: tall == null ? { from: i.lineFrom, to: Math.min(i.lineTo + 1, doc.length) } : { from: i.from, to: i.to, insert: `![[${i.target}|${tall}]]` }, userEvent: tall == null ? "delete" : "input" });
  }

  /** Puts something on a line of its own, with the cursor on the one after it. */
  block(text) {
    const { view } = this;
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    const empty = !line.text.trim();
    const from = empty ? line.from : line.to;
    const insert = `${empty ? "" : "\n"}${text}\n`;
    view.dispatch({ changes: { from, to: line.to, insert }, selection: { anchor: from + insert.length }, userEvent: "input", scrollIntoView: true });
    view.focus();
  }

  /** A change that ink.mjs takes back by itself, so typing's undo skips it. */
  splice(from, to, insert) {
    this.view.dispatch({ changes: { from, to, insert }, annotations: Transaction.addToHistory.of(false), userEvent: "input.ink" });
  }

  get readOnly() {
    return this.view.state.readOnly;
  }

  /** A different note: fresh undo history, cursor at the top. */
  load(text, readOnly) {
    this.viewers.clear();
    this.#fresh(text, readOnly);
    this.view.scrollDOM.scrollTop = 0;
  }

  #fresh(doc, readOnly) {
    this.view.setState(this.#state(doc, readOnly));
    // A new state starts out thinking nobody's here.
    this.view.dispatch({ effects: setFocus.of(this.view.hasFocus) });
  }

  /** The same note, changed from outside. The cursor stays with its text. */
  update(text) {
    const old = this.value;
    if (old == text) {
      return;
    }
    let a = 0;
    while (a < old.length && a < text.length && old[a] == text[a]) {
      a++;
    }
    let b = 0;
    while (b < old.length - a && b < text.length - a && old[old.length - 1 - b] == text[text.length - 1 - b]) {
      b++;
    }
    this.view.dispatch({ changes: { from: a, to: old.length - b, insert: text.slice(a, text.length - b) }, annotations: External.of(true) });
  }

  /** Links may exist now that didn't before. */
  refresh() {
    if (!this.source) {
      this.view.dispatch({ effects: refresh.of(null) });
    }
  }

  insert(text) {
    this.view.dispatch(this.view.state.replaceSelection(text), { userEvent: "input", scrollIntoView: true });
    this.view.focus();
  }

  /**
   * A time in a video, as an item in a list: in the line you're on if that's
   * empty, or else on a new one below it. A note that was only opened gets it at the end.
   */
  moment(text, picture = "") {
    const { state } = this.view;
    const { doc } = state;
    const at = state.selection.main.head;
    let line = doc.lineAt(at || doc.length);
    // Not in the middle of an equation, a table or a block of code.
    const block = this.items.find(i => i.from <= line.from && i.to >= line.to && i.from < i.to && doc.lineAt(i.from).number < doc.lineAt(i.to).number);
    line = block ? doc.lineAt(block.to) : line;
    const [, indent, mark] = /^(\s*)((?:[-*+]\s+)?)/.exec(line.text);
    const empty = !block && !line.text.slice(indent.length + mark.length).trim();
    const insert = `${empty ? "" : "\n"}${block ? "\n" : ""}${indent}${mark || "- "}${text} ${picture ? `\n![[${picture}|420]]\n` : ""}`;
    const from = empty ? line.from : line.to;
    this.view.dispatch({ changes: { from, to: line.to, insert }, selection: { anchor: from + insert.length }, userEvent: "input", scrollIntoView: true });
    this.view.focus();
  }

  selected() {
    const { from, to } = this.view.state.selection.main;
    return this.view.state.sliceDoc(from, to);
  }

  equation(big) {
    if (this.readOnly) {
      return;
    }
    if (this.source) {
      wrap(big ? "$$" : "$")(this.view);
      this.view.focus();
    } else {
      insertMath(this.view, big);
    }
  }

  /**
   * Something in the note changed height by itself. The editor only looks when
   * its whole box changes size, which a short note's doesn't.
   */
  resized(now = false) {
    const { view } = this;
    if (view.viewState) {
      view.viewState.mustMeasureContent = true;
    }
    now ? view.measure?.() : view.requestMeasure();
  }

  /** The bundle doesn't hand out its undo command, but it does listen for this. */
  history(what) {
    this.view.contentDOM.dispatchEvent(new InputEvent("beforeinput", { inputType: `history${what}`, cancelable: true, bubbles: true }));
  }

  /** Scrolls to a heading by its words. */
  jump(heading) {
    const want = heading.trim().toLowerCase();
    const { doc } = this.view.state;
    for (let n = 1; n <= doc.lines; n++) {
      const l = doc.line(n);
      if (/^#{1,6}\s/.test(l.text) && l.text.replace(/^#+\s+/, "").trim().toLowerCase() == want) {
        this.view.dispatch({ effects: EditorView.scrollIntoView(l.from, { y: "start" }) });
        return;
      }
    }
  }

  set(what, on) {
    this[what] = on;
    const { doc, readOnly } = this.view.state;
    const top = this.view.scrollDOM.scrollTop;
    if (what == "spellcheck") {
      this.view.dispatch({ effects: this.#spell.reconfigure(EditorView.contentAttributes.of({ spellcheck: String(on), "aria-label": "Note" })) });
    } else {
      this.#fresh(doc, readOnly);
      this.view.scrollDOM.scrollTop = top;
    }
  }

  focus() {
    this.view.focus();
  }
}
