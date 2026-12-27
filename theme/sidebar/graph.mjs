/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The graph: notes, and the tags, reminders and tables that tie them together.
 * Nothing runs while it lies still, so leaving it open costs nothing.
 */

const { KomodoVault: Vault } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
const { KomodoSites: Sites, pageKey } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoSites.sys.mjs");
const { KomodoProjects: Projects } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoProjects.sys.mjs");
const { KomodoTables: DB } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
const { KomodoReminders: Reminders, when } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoReminders.sys.mjs");
import { button, debounce, fail, h, icon, menu } from "./ui.mjs";
import { Force } from "./force.mjs";

const PREF = "komodo.graph";
const KINDS = { note: "Notes", tag: "Tags", page: "Web pages", reminder: "Reminders", table: "Tables", project: "Projects", missing: "Notes that don't exist yet" };
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const dark = matchMedia("(prefers-color-scheme: dark)");
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export class GraphView {
  all = { nodes: [], links: [] }; // everything there is
  nodes = []; // what's shown
  links = [];
  spots = new Map(); // id -> {x, y}, so things stay where they were
  cam = { x: 0, y: 0, k: 1 };
  around = null; // {id, depth}: only what's near this
  hover = null;
  dim = 0; // 0..1, how far the rest is faded
  frame = 0;

  constructor() {
    this.set = { tag: true, page: true, project: true, reminder: true, table: true, missing: false, loose: true, folders: false, ...JSON.parse(Services.prefs.getStringPref(PREF, "{}")) };
    this.query = h("input", { type: "search", placeholder: "Find in graph", "aria-label": "Find in graph", spellcheck: false,
      oninput: () => this.find(),
      onkeydown: e => {
        if (e.key == "Enter" && this.hits?.size) {
          const n = this.nodes.find(x => this.hits.has(x));
          this.glide(n.x, n.y, Math.max(this.cam.k, 1.3));
        }
      } });
    this.chip = h("div", { class: "graph-around", hidden: true });
    this.canvas = h("canvas", { tabindex: "0", role: "img", "aria-label": "Graph of your notes" });
    this.tip = h("div", { class: "graph-tip", hidden: true });
    this.status = h("div", { class: "status" });
    this.box = h("div", { class: "graph-box" }, this.canvas, this.chip, this.tip);
    this.el = h("div", { class: "single graph" },
      h("div", { class: "tools" },
        h("div", { class: "field" }, icon("search"), this.query),
        button("fit", "Show all of it (0)", () => this.fit(true)),
        button("more", "What to show", e => this.options(e.currentTarget))),
      this.box, this.status);
    this.ctx = this.canvas.getContext("2d");
    this.wire();
    new ResizeObserver(() => this.size()).observe(this.box);
    const again = debounce(() => (this.el.isConnected ? this.load() : (this.stale = true)), 900);
    Vault.listen(e => ["list", "text", "moved", "root"].includes(e.type) && again());
    Sites.listen(() => again());
    DB.listen(w => w != "queries" && w != "notified" && again());
    dark.addEventListener("change", () => this.colors());
    this.stale = true;
  }

  shown() {
    this.colors();
    if (this.stale) {
      this.load();
    }
    this.canvas.focus({ preventScroll: true });
  }

  hidden() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  /** around: a note's file, or the id of anything in the graph */
  async go({ around }) {
    if (around) {
      this.around = { id: /^(note|tag|page|project|reminder|table|missing):/.test(around) ? around : `note:${around}`, depth: 1 };
      this.stale = false;
      await this.load();
      this.fit();
    }
  }

  // ---- What's in it ----

  async load() {
    const turn = (this.turn = {});
    this.stale = false;
    const nodes = new Map();
    const links = [];
    const add = (id, kind, name, more = {}) => {
      if (!nodes.has(id)) {
        nodes.set(id, { id, kind, name, ...more });
      }
      return id;
    };
    try {
      Vault.notes().length || (await Vault.scan());
      const notes = await Vault.parsed();
      for (const [rel, n] of notes) {
        add(`note:${rel}`, "note", n.title, { rel, dir: n.dir });
      }
      const pages = await Sites.parsed();
      for (const { page } of pages) {
        add(`page:${page.key}`, "page", page.title, { key: page.key, site: page.site });
      }
      const web = u => {
        const id = pages.length ? `page:${Sites.known(pageKey(u))}` : "";
        return nodes.has(id) ? id : null;
      };
      const tables = (await DB.exists()) ? await DB.list() : [];
      for (const [rel, n] of notes) {
        const me = `note:${rel}`;
        const seen = new Set([me]);
        const tie = id => seen.has(id) || (seen.add(id), links.push([me, id]));
        for (const l of n.links) {
          const name = l.split(/[|#^]/)[0].trim();
          const to = name && Vault.resolve(name, rel);
          if (to && notes.has(to)) {
            tie(`note:${to}`);
          } else if (name && !to && !/\.\w{2,4}$/.test(name)) {
            tie(add(`missing:${name.toLowerCase()}`, "missing", name));
          }
        }
        for (const t of n.tags) {
          tie(add(`tag:${t.toLowerCase()}`, "tag", `#${t}`, { tag: t }));
        }
        for (const id of pages.length ? n.urls.map(web).filter(Boolean) : []) {
          tie(id);
        }
        for (const t of n.live.length ? tables : []) {
          const name = t.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (n.live.some(sql => new RegExp(`(?<!\\w)${name}(?!\\w)`, "i").test(sql))) {
            tie(add(`table:${t.name}`, "table", t.name));
          }
        }
      }
      for (const { page, tags, links: to } of pages) {
        const me = `page:${page.key}`;
        const ids = new Set(tags.map(t => add(`tag:${t.toLowerCase()}`, "tag", `#${t}`, { tag: t })));
        to.map(l => Vault.resolve(l)).filter(r => notes.has(r)).forEach(r => ids.add(`note:${r}`));
        ids.forEach(id => links.push([me, id]));
      }
      if (tables.length || (await DB.exists())) {
        for (const r of (await Reminders.list()).filter(x => !x.done_at)) {
          const names = [r.link, r.title].join(" ").matchAll(/\[\[([^\]|#\n]+)/g);
          const to = [...names].map(m => Vault.resolve(m[1])).filter(x => notes.has(x));
          const ids = new Set(to.map(rel => `note:${rel}`));
          const page = /^https?:/.test(r.link ?? "") && web(r.link);
          page && ids.add(page);
          for (const id of ids) {
            links.push([add(`reminder:${r.id}`, "reminder", r.title.replace(/\[\[|\]\]/g, ""), { due: r.due }), id]);
          }
        }
        for (const [id, name, to] of await Projects.mentions()) {
          const me = add(`project:${id}`, "project", name, { project: id });
          new Set(to.map(l => Vault.resolve(l)).filter(x => notes.has(x))).forEach(rel => links.push([me, `note:${rel}`]));
        }
        for (const [table, name] of await DB.mentions()) {
          const to = Vault.resolve(name);
          notes.has(to) && links.push([add(`table:${table}`, "table", table), `note:${to}`]);
        }
      }
    } catch (e) {
      fail(e);
    }
    if (turn == this.turn) {
      this.all = { nodes: [...nodes.values()], links };
      this.pick();
    }
  }

  /** Applies the choices, and lets it settle. */
  pick() {
    const { set, around } = this;
    let keep = new Set(this.all.nodes.filter(n => n.kind == "note" || set[n.kind] || n.id == around?.id).map(n => n.id));
    let links = this.all.links.filter(([a, b]) => keep.has(a) && keep.has(b));
    if (around && this.all.nodes.some(n => n.id == around.id)) {
      const next = new Map();
      const join = (a, b) => (next.has(a) ? next.get(a).push(b) : next.set(a, [b]));
      this.all.links.filter(([a, b]) => (keep.has(a) || a == around.id) && (keep.has(b) || b == around.id)).forEach(([a, b]) => { join(a, b); join(b, a); });
      let edge = [around.id];
      keep = new Set(edge);
      for (let d = 0; d < around.depth; d++) {
        edge = edge.flatMap(a => next.get(a) ?? []).filter(b => !keep.has(b) && keep.add(b));
      }
      links = this.all.links.filter(([a, b]) => keep.has(a) && keep.has(b));
    } else {
      this.around = null;
      if (!set.loose) {
        keep = new Set(links.flat());
      }
    }
    const had = this.nodes.length;
    const degree = new Map();
    links.flat().forEach(id => degree.set(id, (degree.get(id) ?? 0) + 1));
    const byId = new Map();
    this.nodes = this.all.nodes.filter(n => keep.has(n.id)).map((n, i) => {
      const deg = degree.get(n.id) ?? 0;
      const node = { ...n, deg, r: (n.kind == "note" ? 3.6 : 3.2) + Math.min(13, Math.sqrt(deg) * 1.55), near: new Set() };
      byId.set(n.id, node);
      node.i = i;
      return node;
    });
    this.links = links.map(([a, b]) => [byId.get(a), byId.get(b)]);
    for (const [a, b] of this.links) {
      a.near.add(b);
      b.near.add(a);
    }
    // New ones start next to something they're tied to, the rest where they were.
    let fresh = 0;
    for (const n of this.nodes) {
      const at = this.spots.get(n.id);
      const by = !at && [...n.near].map(m => this.spots.get(m.id)).find(Boolean);
      const [t, r] = [n.i * 2.39996, 12 * Math.sqrt(n.i + 0.5)];
      n.x = at?.x ?? (by ? by.x + Math.cos(t) * 30 : Math.cos(t) * r);
      n.y = at?.y ?? (by ? by.y + Math.sin(t) * 30 : Math.sin(t) * r);
      fresh += !at;
    }
    this.force = new Force(this.nodes, this.links.map(([a, b]) => [a.i, b.i]));
    this.force.heat = fresh > this.nodes.length / 2 ? 1 : fresh || had != this.nodes.length ? 0.35 : 0;
    this.hover = null;
    this.drag = null;
    this.colorize();
    this.head();
    // A head start, so it doesn't explode onto the screen.
    const until = performance.now() + (calm.matches ? 2500 : fresh > 20 ? 220 : 0);
    while (this.force.heat && performance.now() < until) {
      this.force.step();
    }
    if (calm.matches) {
      this.force.heat = 0;
    }
    if (!had || !this.touched) {
      this.fit();
      this.follow = true; // keep it all in view until somebody takes over
    }
    this.find();
    this.wake();
  }

  head() {
    const count = kind => this.nodes.filter(n => n.kind == kind).length;
    const words = { note: ["note", "notes"], tag: ["tag", "tags"], page: ["page", "pages"], reminder: ["reminder", "reminders"], table: ["table", "tables"], project: ["project", "projects"], missing: ["missing", "missing"] };
    const parts = Object.entries(words).map(([k, [one, many]]) => [count(k), one, many, k]).filter(x => x[0]).map(([n, one, many, kind]) => h("span", { class: `key is-${kind}` }, `${n.toLocaleString()} ${n == 1 ? one : many}`));
    this.status.replaceChildren(...(parts.length ? [...parts, h("span", {}, `${this.links.length.toLocaleString()} ${this.links.length == 1 ? "link" : "links"}`)] : ["No notes yet. Write a few and link them with [[ ]] or #tags."]));
    const { around } = this;
    this.chip.hidden = !around;
    if (around) {
      const n = this.all.nodes.find(x => x.id == around.id);
      const deeper = by => () => { around.depth = clamp(around.depth + by, 1, 5); this.pick(); this.fit(true); };
      this.chip.replaceChildren(h("span", {}, "Around ", h("b", {}, n.name)),
        h("button", { type: "button", title: "Closer", "aria-label": "Show fewer steps", disabled: around.depth < 2, onclick: deeper(-1) }, "−"),
        h("span", { title: "How many links away" }, String(around.depth)),
        h("button", { type: "button", title: "Further", "aria-label": "Show more steps", disabled: around.depth > 4, onclick: deeper(1) }, "+"),
        button("close", "Show everything", () => this.leave()));
    }
  }

  leave() {
    this.around = null;
    this.pick();
    this.fit(true);
  }

  options(anchor, at = null) {
    const flip = (label, key) => ({ label, checked: this.set[key], run: () => {
      this.set[key] = !this.set[key];
      Services.prefs.setStringPref(PREF, JSON.stringify(this.set));
      key == "folders" ? (this.colorize(), this.wake()) : this.pick();
    } });
    menu(anchor, [flip("Tags", "tag"), flip("Web pages", "page"), flip("Reminders", "reminder"), flip("Tables", "table"), flip("Projects", "project"), flip(KINDS.missing, "missing"), flip("Notes without links", "loose"), null, flip("Color by folder", "folders")], at);
  }

  // ---- Colors ----

  colors() {
    const s = getComputedStyle(this.el);
    const v = name => s.getPropertyValue(name).trim();
    this.paints = { note: v("--g-note"), tag: v("--g-tag"), page: v("--g-page"), reminder: v("--g-reminder"), table: v("--g-table"), project: v("--g-project"), missing: v("--g-line"), line: v("--g-line"), text: v("--kd-text"), shine: v("--g-shine"), halo: v("--g-halo") };
    this.colorize();
    this.wake();
  }

  colorize() {
    if (!this.paints) {
      return;
    }
    const dirs = [...new Set(this.all.nodes.filter(n => n.dir).map(n => n.dir.split("/")[0]))].sort();
    for (const n of this.nodes) {
      const at = this.set.folders && n.kind == "note" && n.dir ? dirs.indexOf(n.dir.split("/")[0]) : -1;
      n.color = at < 0 ? this.paints[n.kind] : `oklch(${dark.matches ? 0.78 : 0.55} 0.12 ${(at * 137.5 + 20) % 360})`;
    }
  }

  // ---- Drawing ----

  size() {
    const { width, height } = this.box.getBoundingClientRect();
    if (!width || !height) {
      return;
    }
    const d = devicePixelRatio;
    this.w = width;
    this.t = height;
    this.canvas.width = Math.round(width * d);
    this.canvas.height = Math.round(height * d);
    this.follow || !this.touched ? this.fit() : this.wake();
    this.draw();
  }

  wake() {
    if (!this.frame && this.el.isConnected) {
      this.frame = requestAnimationFrame(t => this.tick(t));
    }
  }

  tick() {
    this.frame = 0;
    if (!this.el.isConnected || !this.w) {
      return;
    }
    let busy = false;
    if (this.force?.heat) {
      const until = performance.now() + 7;
      do {
        this.force.step();
      } while (this.force.heat && performance.now() < until && this.nodes.length < 400 && this.force.heat > 0.3);
      if (this.follow) {
        this.fit();
      }
      busy = this.force.heat > 0;
    }
    if (this.to) {
      const { cam, to } = this;
      const e = calm.matches ? 1 : 0.2;
      cam.x += (to.x - cam.x) * e;
      cam.y += (to.y - cam.y) * e;
      cam.k *= (to.k / cam.k) ** e;
      if (Math.hypot(to.x - cam.x, to.y - cam.y) * cam.k < 0.3 && Math.abs(to.k / cam.k - 1) < 0.002) {
        Object.assign(cam, to);
        this.to = null;
      }
      busy = true;
    }
    const goal = this.hover || this.hits ? 1 : 0;
    if (Math.abs(goal - this.dim) > 0.01) {
      this.dim += (goal - this.dim) * (calm.matches ? 1 : 0.25);
      busy = true;
    } else {
      this.dim = goal;
      this.lit = goal ? this.lit : null;
    }
    this.draw();
    if (busy) {
      this.wake();
    } else {
      for (const n of this.nodes) {
        this.spots.set(n.id, { x: n.x, y: n.y });
      }
    }
  }

  draw() {
    const { ctx, cam, nodes, links, paints } = this;
    if (!paints || !this.w) {
      return;
    }
    const d = devicePixelRatio;
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.clearRect(0, 0, this.w, this.t);
    const X = x => (x - cam.x) * cam.k + this.w / 2;
    const Y = y => (y - cam.y) * cam.k + this.t / 2;
    const size = Math.max(0.22, cam.k ** 0.85);
    const lit = this.lit;
    const faded = 1 - this.dim * 0.82;
    const seen = n => {
      n.sx = X(n.x);
      n.sy = Y(n.y);
      n.sr = n.r * size;
      n.on = n.sx > -40 && n.sx < this.w + 40 && n.sy > -40 && n.sy < this.t + 40;
    };
    nodes.forEach(seen);

    // Links: all the quiet ones in one go, then the lit ones.
    const line = (test, alpha, color, width) => {
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      for (const [a, b] of links) {
        if (test(a, b) && !(Math.max(a.sx, b.sx) < 0 || Math.min(a.sx, b.sx) > this.w || Math.max(a.sy, b.sy) < 0 || Math.min(a.sy, b.sy) > this.t)) {
          ctx.moveTo(a.sx, a.sy);
          ctx.lineTo(b.sx, b.sy);
        }
      }
      ctx.stroke();
    };
    const thin = clamp(cam.k * 1.1, 0.5, 1.5);
    const bright = (a, b) => this.hover && (a == this.hover || b == this.hover);
    line((a, b) => !bright(a, b), 0.5 * faded, paints.line, thin);
    if (this.hover) {
      line(bright, 0.35 + 0.6 * this.dim, this.hover.color, thin * 1.5);
    }

    // Beads of glass.
    for (const n of nodes) {
      if (!n.on) {
        continue;
      }
      const a = lit && !lit.has(n) ? faded : 1;
      const r = n.sr;
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, r, 0, 7);
      if (n.kind == "missing") {
        ctx.setLineDash([3, 2.5]);
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = n.color;
        ctx.stroke();
        ctx.setLineDash([]);
        continue;
      }
      ctx.fillStyle = n.color;
      ctx.fill();
      if (r > 3.5) {
        const g = ctx.createRadialGradient(n.sx - r * 0.35, n.sy - r * 0.45, r * 0.05, n.sx, n.sy, r);
        g.addColorStop(0, paints.shine);
        g.addColorStop(0.55, "transparent");
        ctx.fillStyle = g;
        ctx.fill();
      }
      if (n == this.hover || n.id == this.around?.id) {
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = paints.text;
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r + 3, 0, 7);
        ctx.stroke();
      }
    }

    // Names: the important ones first, and none on top of another.
    ctx.font = `12px "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.lineJoin = "round";
    const taken = [];
    const must = n => n == this.hover || (lit && this.dim > 0.5 && lit.has(n) && lit.size < 60) || n.id == this.around?.id;
    const order = nodes.filter(n => n.on && (must(n) || n.sr > 5.2 || cam.k > 1.15 || nodes.length < 26)).sort((a, b) => must(b) - must(a) || (b == this.hover) - (a == this.hover) || b.deg - a.deg).slice(0, 260);
    for (const n of order) {
      const name = n.name.length > 34 ? `${n.name.slice(0, 32)}…` : n.name;
      const half = (n.tw ??= ctx.measureText(name).width) / 2 + 3;
      const y = n.sy + n.sr + 4;
      const box = [n.sx - half, y, n.sx + half, y + 14];
      if (n != this.hover && taken.some(t => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) {
        continue;
      }
      taken.push(box);
      const weight = must(n) ? 1 : clamp((n.sr - 4) / 3 + (cam.k - 1), 0.55, 0.95);
      ctx.globalAlpha = (lit && !lit.has(n) ? faded * 0.6 : 1) * weight;
      ctx.strokeStyle = paints.halo;
      ctx.lineWidth = 3;
      ctx.strokeText(name, n.sx, y);
      ctx.fillStyle = paints.text;
      ctx.fillText(name, n.sx, y);
    }
    ctx.globalAlpha = 1;
  }

  // ---- Looking around ----

  bounds() {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const n of this.nodes) {
      b[0] = Math.min(b[0], n.x - n.r);
      b[1] = Math.min(b[1], n.y - n.r);
      b[2] = Math.max(b[2], n.x + n.r);
      b[3] = Math.max(b[3], n.y + n.r);
    }
    return b;
  }

  fit(smooth = false) {
    if (!this.nodes.length || !this.w) {
      return;
    }
    const [x0, y0, x1, y1] = this.bounds();
    const k = clamp(Math.min((this.w - 90) / Math.max(1, x1 - x0), (this.t - 100) / Math.max(1, y1 - y0)), 0.04, 2.1);
    this.glide((x0 + x1) / 2, (y0 + y1) / 2, k, smooth);
    if (smooth) {
      this.touched = false;
    }
  }

  glide(x, y, k, smooth = true) {
    if (smooth) {
      this.to = { x, y, k };
    } else {
      this.to = null;
      Object.assign(this.cam, { x, y, k });
    }
    this.wake();
  }

  spot(e) {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  world(x, y) {
    return [(x - this.w / 2) / this.cam.k + this.cam.x, (y - this.t / 2) / this.cam.k + this.cam.y];
  }

  at(x, y) {
    let best = null;
    let near = 9;
    for (const n of this.nodes) {
      const d = Math.hypot(n.sx - x, n.sy - y) - n.sr;
      if (d < near) {
        near = d;
        best = n;
      }
    }
    return best;
  }

  point(n) {
    if (this.hover == n) {
      return;
    }
    this.hover = n;
    this.canvas.style.cursor = n ? "pointer" : "";
    if (n) {
      this.lit = new Set([n, ...n.near]);
    } else if (this.hits) {
      this.lit = this.hits;
    }
    const more = n && { reminder: n.due ? when(n.due) : "No date", missing: "Doesn't exist yet. Click to make it.", note: n.dir, page: n.site }[n.kind];
    this.tip.hidden = !more;
    this.tip.textContent = more || "";
    this.wake();
  }

  find() {
    const q = this.query.value.trim().toLowerCase();
    this.hits = q ? new Set(this.nodes.filter(n => n.name.toLowerCase().includes(q))) : null;
    this.lit = this.hits ?? this.lit;
    this.wake();
  }

  open(n, e) {
    const go = {
      note: { view: "notes", note: n.rel },
      tag: { view: "notes", tag: n.tag },
      page: { view: "page", key: n.key },
      reminder: { view: "reminders" },
      table: { view: "tables", table: n.name },
      project: { view: "projects", project: n.project },
      missing: { view: "notes", make: n.name },
    }[n.kind];
    window.komodo.go(go);
  }

  wire() {
    const c = this.canvas;
    const mine = () => {
      this.touched = true;
      this.follow = false;
      this.to = null;
    };
    let down = null;
    c.addEventListener("pointerdown", e => {
      if (e.button) {
        return;
      }
      const [x, y] = this.spot(e);
      const n = this.at(x, y);
      down = { x, y, n, cam: { ...this.cam }, moved: false };
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener("pointermove", e => {
      const [x, y] = this.spot(e);
      if (!down) {
        this.point(this.at(x, y));
        return;
      }
      if (!down.moved && Math.hypot(x - down.x, y - down.y) < 4) {
        return;
      }
      if (!down.moved) {
        down.moved = true;
        mine();
      }
      if (down.n) {
        const { n } = down;
        n.fixed = true;
        [n.x, n.y] = this.world(x, y);
        if (!calm.matches) {
          this.force.heat = Math.max(this.force.heat, 0.25);
        }
      } else {
        this.cam.x = down.cam.x - (x - down.x) / this.cam.k;
        this.cam.y = down.cam.y - (y - down.y) / this.cam.k;
        c.style.cursor = "grabbing";
      }
      this.wake();
    });
    const up = e => {
      const was = down;
      down = null;
      if (!was) {
        return;
      }
      if (was.n) {
        was.n.fixed = false;
        was.moved || (e.type == "pointerup" && this.open(was.n, e));
      }
      c.style.cursor = "";
      this.wake();
    };
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", up);
    c.addEventListener("pointerleave", () => down || this.point(null));
    c.addEventListener("wheel", e => {
      e.preventDefault();
      const [x, y] = this.spot(e);
      const by = Math.exp(-clamp(e.deltaY * (e.deltaMode ? 18 : 1), -240, 240) * (e.ctrlKey ? 0.008 : 0.0016));
      mine();
      this.zoom(by, x, y);
    }, { passive: false });
    c.addEventListener("contextmenu", e => {
      e.preventDefault();
      const n = this.at(...this.spot(e));
      if (!n) {
        this.options(null, { x: e.clientX, y: e.clientY });
        return;
      }
      menu(null, [
        { label: { note: "Open", tag: "List its notes", page: "Open", reminder: "Open reminders", table: "Open table", project: "Open project", missing: "Make this note" }[n.kind], run: () => this.open(n) },
        { label: "Show what's around this", run: () => { this.around = { id: n.id, depth: 1 }; this.pick(); this.fit(true); } },
        n.kind == "note" && { label: "Remind me about this…", run: () => window.komodo.go({ view: "reminders", remind: { title: n.name, link: `[[${Vault.nameFor(n.rel)}]]` } }) },
      ].filter(Boolean), { x: e.clientX, y: e.clientY });
    });
    c.addEventListener("keydown", e => {
      const step = 60 / this.cam.k;
      const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (e.ctrlKey || e.altKey) {
        return;
      }
      if (move) {
        mine();
        this.cam.x += move[0];
        this.cam.y += move[1];
        this.wake();
      } else if (e.key == "+" || e.key == "=" || e.key == "-") {
        mine();
        this.zoom(e.key == "-" ? 0.8 : 1.25, this.w / 2, this.t / 2);
      } else if (e.key == "0") {
        this.fit(true);
      } else if (e.key == "Escape" && this.around) {
        this.leave();
      } else {
        return;
      }
      e.preventDefault();
    });
  }

  zoom(by, x, y) {
    const [wx, wy] = this.world(x, y);
    const { cam } = this;
    cam.k = clamp(cam.k * by, 0.04, 6);
    cam.x = wx - (x - this.w / 2) / cam.k;
    cam.y = wy - (y - this.t / 2) / cam.k;
    this.wake();
  }
}
