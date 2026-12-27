/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Web pages of your own that run inside a note: ![[Viewer.html|420]], where
 * the number is how tall it is.
 *
 * Every one gets a process of its own kind, like a file you open in a tab. It
 * can't see the note it's in, your other notes or your files. One that wasn't
 * put here by you waits until you press Run.
 *
 * The note only holds an empty spot. The page itself sits in a layer that
 * scrolls along on top, because the editor makes its blocks anew all the time
 * and a page that's moved in the document starts over.
 */

const { KomodoVault: Vault, safeName } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
const { Komodo } = ChromeUtils.importESModule("chrome://browser/content/komodo/Komodo.sys.mjs");
import { button, fail, h, icon, menu, toast, topWindow } from "./ui.mjs";

const RUN = "komodo.viewers.run";
const MOST = 4; // running at once, before ones you can't see are stopped
const HEAD = 28;
export const TALL = 420;
export const isPage = name => /\.html?$/i.test(name);
export const tallOf = label => Math.min(3000, Math.max(80, Number(/(?:^|\|)(?:\d+x)?(\d+)$/.exec(label ?? "")?.[1]) || TALL));

/** The empty spot in the note. */
export function spot(rel, tall, target = "") {
  const e = h("span", { class: "kd-viewer", data: { rel, target } });
  resize(e, tall);
  return e;
}

export function resize(e, tall) {
  e.dataset.tall = tall;
  e.style.height = `${tall + HEAD}px`;
}

const allowed = () => {
  try {
    const list = JSON.parse(Services.prefs.getStringPref(RUN, "[]"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};
function allow(path, on) {
  const rest = allowed().filter(p => p != path);
  Services.prefs.setStringPref(RUN, JSON.stringify(on ? [...rest, path].slice(-400) : rest));
}

const all = new Set(); // every page that's running, in any note

class Frame {
  #browser = null;
  #timer = 0;
  #scrolled = 0;
  seen = 0;
  inView = false;
  held = null; // how tall, while its edge is dragged

  constructor(rel, owner) {
    this.rel = rel;
    this.owner = owner;
    this.stage = h("div", { class: "stage" });
    this.guard = h("div", { class: "guard",
      onpointermove: e => !e.buttons && Date.now() - this.#scrolled > 350 && this.touch(true),
      onpointerdown: () => this.touch(true) });
    this.grip = h("div", { class: "grip", title: "Drag to make it taller or shorter", onpointerdown: e => this.#drag(e), ondblclick: () => this.owner.size(this, TALL) });
    this.el = h("div", { class: "kd-frame", role: "group", "aria-label": this.name, onpointerleave: () => this.touch(false) },
      h("div", { class: "head" }, icon("viewer"), h("b", {}, this.name),
        button("repeat", "Start over", () => this.reload()),
        button("expand", "Open in a full tab", () => this.tab()),
        button("more", "More", e => this.#menu(e.currentTarget))),
      this.stage, this.guard, this.grip);
  }

  get name() {
    return this.rel.slice(this.rel.lastIndexOf("/") + 1).replace(/\.html?$/i, "");
  }

  get path() {
    return Vault.path(this.rel);
  }

  get running() {
    return !!this.#browser;
  }

  /** Scrolling past shouldn't get stuck in it, so it takes the mouse once that rests on it. */
  touch(on) {
    this.el.classList.toggle("touched", on && this.running);
  }

  scrolled() {
    this.#scrolled = Date.now();
    this.touch(false);
  }

  view(on) {
    this.inView = on;
    if (on) {
      this.seen = Date.now();
      this.running || this.#start();
    }
    this.wake();
  }

  /** One you can't see draws nothing. */
  wake() {
    if (this.#browser?.browsingContext) {
      this.#browser.docShellIsActive = this.inView && !document.hidden;
    }
  }

  #start() {
    if (this.asking) {
      return;
    }
    if (!allowed().includes(this.path)) {
      this.asking = true;
      this.stage.replaceChildren(h("div", { class: "ask" },
        h("p", {}, "This is a web page that runs its own code. It can go online, but it can't see your notes or files."),
        h("button", { type: "button", class: "solid", onclick: () => {
          allow(this.path, true);
          this.asking = false;
          this.#start();
        } }, "Run it")));
      this.el.classList.add("asks");
      return;
    }
    this.#run();
  }

  #run() {
    this.el.classList.remove("asks");
    const url = this.url;
    const b = document.createXULElement("browser");
    for (const [k, v] of Object.entries({
      type: "content",
      remote: "true",
      remoteType: ChromeUtils.predictRemoteTypeForURI(url, { window: topWindow() }) ?? "file",
      maychangeremoteness: "true",
      disableglobalhistory: "true",
      disablecontextmenu: "true",
      tooltip: "aHTMLTooltip",
    })) {
      b.setAttribute(k, v);
    }
    this.mtime = Vault.info(this.rel)?.mtime;
    this.#browser = b;
    all.add(this);
    b.addEventListener("oop-browser-crashed", e => {
      e.stopPropagation(); // it isn't a tab, so the tabs needn't know
      this.stop(e.childID ? "This page crashed." : "Pages can't run here, only in the sidebar.");
    });
    this.stage.replaceChildren(b);
    if (this.#browser != b) {
      return; // it didn't start
    }
    b.addProgressListener(this, Ci.nsIWebProgress.NOTIFY_LOCATION);
    b.fixupAndLoadURIString(this.url, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
    this.wake();
    const extra = [...all].filter(f => !f.inView).sort((x, y) => x.seen - y.seen);
    while (all.size > MOST && extra.length) {
      extra.shift().stop();
    }
  }

  get url() {
    return PathUtils.toFileURI(this.path);
  }

  QueryInterface = ChromeUtils.generateQI(["nsIWebProgressListener", "nsISupportsWeakReference"]);

  /** Links in it lead to a tab, not away from the note. */
  onLocationChange(progress, _request, uri) {
    if (!progress.isTopLevel || !this.#browser || uri.specIgnoringRef == this.url || uri.schemeIs("about") || uri.schemeIs("blob") || uri.schemeIs("data")) {
      return;
    }
    const { spec } = uri;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      if (this.el.classList.contains("touched") && (uri.schemeIs("https") || uri.schemeIs("http"))) {
        topWindow().openWebLinkIn(spec, "tab", {});
      }
      this.reload();
    });
  }

  reload() {
    if (this.running) {
      this.stop();
      this.#run();
    } else if (!this.asking) {
      this.#start();
    }
  }

  /** why: something to show in its place. */
  stop(why = "") {
    clearTimeout(this.#timer);
    all.delete(this);
    const b = this.#browser;
    this.#browser = null;
    try {
      b?.removeProgressListener(this);
    } catch {} // already gone with its element
    b?.remove();
    this.touch(false);
    if (why) {
      this.asking = true;
      this.stage.replaceChildren(h("div", { class: "ask" }, h("p", {}, why), h("button", { type: "button", onclick: () => {
        this.asking = false;
        this.#run();
      } }, "Start it again")));
      this.el.classList.add("asks");
    }
  }

  tab() {
    Komodo.go(topWindow(), this.url, "tab");
  }

  #menu(anchor) {
    menu(anchor, [
      { label: "Show file", run: async () => (await IOUtils.getFile(this.path)).reveal() },
      allowed().includes(this.path) && { label: "Don't run it by itself any more", run: () => {
        allow(this.path, false);
        this.stop();
        this.asking = false;
        this.#start();
      } },
      this.owner.remove && !this.nested && { label: "Take out of the note", danger: true, run: () => this.owner.remove(this) },
    ].filter(Boolean));
  }

  #drag(e) {
    if (e.button) {
      return;
    }
    e.preventDefault();
    const { grip } = this;
    const from = e.clientY;
    const { tall } = this;
    this.touch(false);
    grip.setPointerCapture(e.pointerId);
    const move = ev => this.owner.stretch(this, Math.round(Math.min(3000, Math.max(80, tall + ev.clientY - from))));
    const done = ev => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", done);
      grip.removeEventListener("pointercancel", done);
      const now = this.held ?? tall;
      this.held = null;
      ev.type == "pointerup" && now != tall ? this.owner.size(this, now) : this.owner.stretch(this, tall);
      this.held = null;
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", done);
    grip.addEventListener("pointercancel", done);
  }
}

/** The layer over one note. */
export class Viewers {
  #frames = new Map();
  #later = 0;

  /**
   * scroller: what the note scrolls in.
   * spots() -> [{rel, el, top, tall, nested}], in the order of the note. el is
   *   the spot, or null if the editor hasn't made it; then top says where it is.
   *   hidden: its text is being edited.
   * resize(rel, nth, tall), remove(rel, nth): change the note.
   * moved(): the heights changed by dragging.
   */
  constructor({ scroller, spots, resize, remove, moved }) {
    Object.assign(this, { scroller, spots, moved });
    this.size = (f, tall) => resize(f.rel, f.nth, tall);
    this.remove = remove && (f => remove(f.rel, f.nth));
    this.el = h("div", { class: "kd-viewers" });
    this.watch = new IntersectionObserver(list => {
      for (const { target, isIntersecting } of list) {
        [...this.#frames.values()].find(f => f.el == target)?.view(isIntersecting && !target.hidden);
      }
    }, { root: scroller, rootMargin: "160px 0px" });
    scroller.addEventListener("scroll", () => this.#frames.forEach(f => f.scrolled()), { passive: true });
    new ResizeObserver(() => this.place()).observe(scroller);
    document.addEventListener("visibilitychange", () => this.#frames.forEach(f => f.wake()));
  }

  /** Puts every page over its spot. Cheap when there are none. */
  place() {
    const list = this.scroller.isConnected && this.scroller.getClientRects().length ? this.spots() : [];
    if (!list.length) {
      this.#frames.size && this.clear();
      return;
    }
    this.el.parentNode == this.scroller || this.scroller.append(this.el);
    const count = new Map();
    const kept = new Set();
    const box = this.scroller.getBoundingClientRect();
    const dx = this.scroller.scrollLeft - box.left - this.scroller.clientLeft;
    const dy = this.scroller.scrollTop - box.top - this.scroller.clientTop;
    let side = null;
    const rects = list.map(s => s.el?.getBoundingClientRect() ?? null);
    side = rects.find(r => r?.width) ?? null;
    list.forEach((s, i) => {
      const nth = count.get(s.rel) ?? 0;
      count.set(s.rel, nth + 1);
      const key = `${nth} ${s.rel}`;
      kept.add(key);
      let f = this.#frames.get(key);
      if (!f) {
        f = new Frame(s.rel, this);
        this.#frames.set(key, f);
        this.el.append(f.el);
      }
      f.nth = nth;
      f.nested = !!s.nested;
      f.grip.hidden = f.nested;
      const r = rects[i];
      const st = f.el.style;
      if (r) {
        const set = (k, v) => st[k] != v && (st[k] = v);
        set("left", `${r.left + dx}px`);
        set("top", `${r.top + dy}px`);
        set("width", `${r.width}px`);
        this.#tall(f, s.tall);
      } else if (!s.hidden) {
        st.top = `${s.top}px`;
        side && (st.left = `${side.left + dx}px`, st.width = `${side.width}px`);
        this.#tall(f, s.tall);
      }
      const hidden = !!s.hidden || (!r && !st.width);
      if (f.el.hidden != hidden) {
        f.el.hidden = hidden;
      }
      const now = Vault.info(s.rel)?.mtime;
      if (f.running && now && f.mtime != now) {
        f.reload(); // saved again by another program
      }
      if (!f.watched) {
        f.watched = true;
        this.watch.observe(f.el);
      }
    });
    for (const [key, f] of [...this.#frames]) {
      kept.has(key) || this.#drop(key, f);
    }
  }

  /** Once more after the page has settled. */
  soon() {
    cancelAnimationFrame(this.#later);
    this.#later = requestAnimationFrame(() => this.place());
  }

  #tall(f, tall) {
    tall = f.held ?? tall;
    f.tall = tall;
    const v = `${tall + HEAD}px`;
    if (f.el.style.height != v) {
      f.el.style.height = v;
    }
  }

  /** While its edge is dragged. */
  stretch(f, tall) {
    const s = this.spots().filter(x => x.rel == f.rel)[f.nth];
    f.held = tall; // until it's in the note
    s?.el && resize(s.el, tall);
    this.moved?.();
    this.place();
  }

  #drop(key, f) {
    this.watch.unobserve(f.el);
    f.stop();
    f.el.remove();
    this.#frames.delete(key);
  }

  clear() {
    for (const [key, f] of [...this.#frames]) {
      this.#drop(key, f);
    }
  }
}

// ---- Putting one in ----

const WITH = /["'`(]((?:\.\/)?[^"'`()<>?#:*|\\\n]{1,200}\.(?:m?js|css|json|stl|obj|mtl|ply|gltf|glb|bin|wasm|png|jpe?g|gif|svg|webp|avif|hdr|csv|tsv|txt|woff2?|mp4|webm|mp3|ogg))["'`)]/gi;

/** Is this text a whole web page? */
export const isWholePage = text => /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype html|<html[\s>])/i.test(text) && /<\/(?:html|body|script)>/i.test(text);

/**
 * Copies a page into the notes folder, with the files it uses if they're next
 * to it. what: {path} or {text}. Resolves to what goes into the note.
 */
export async function addPage({ path, text }, from) {
  let name;
  let bytes;
  const others = [];
  if (path) {
    name = PathUtils.filename(path).replace(/\.html?$/i, "");
    bytes = await IOUtils.read(path);
    text = new TextDecoder().decode(bytes);
    const dir = PathUtils.parent(path);
    for (const rel of new Set([...text.matchAll(WITH)].map(m => m[1].replace(/^\.\//, "")))) {
      const parts = rel.split("/");
      if (others.length < 80 && !rel.startsWith("/") && !parts.some(p => !p || /^\.+$/.test(p) || p != p.trim())) {
        const file = PathUtils.join(dir, ...parts);
        (await IOUtils.stat(file).catch(() => null))?.type == "regular" && others.push([rel, file]);
      }
    }
  } else {
    name = new DOMParser().parseFromString(text, "text/html").title.trim();
    bytes = new TextEncoder().encode(text);
  }
  const { rel, insert } = await Vault.addPage(safeName(name).slice(0, 80), bytes, from, others);
  allow(Vault.path(rel), true);
  return `![[${insert}|${TALL}]]`;
}

/** Files dropped on a note: pictures and web pages. Returns whether there was anything to do. */
export function dropped(e, ed, from) {
  const files = [...(e.dataTransfer?.files ?? [])].filter(f => isPage(f.name) || /^image\/(?:png|jpeg|gif|webp|avif|bmp|svg\+xml)$/.test(f.type));
  if (!files.length || ed.readOnly) {
    return false;
  }
  e.preventDefault();
  // Where they are on disk, to find the files a page needs. Only the browser's own pages get told.
  const paths = new Map();
  for (let i = 0; i < (e.dataTransfer.mozItemCount ?? 0); i++) {
    const file = e.dataTransfer.mozGetDataAt("application/x-moz-file", i);
    file instanceof Ci.nsIFile && paths.set(file.leafName, file.path);
  }
  const at = ed.view.posAtCoords({ x: e.clientX, y: e.clientY });
  at != null && ed.view.dispatch({ selection: { anchor: at } });
  (async () => {
    for (const f of files) {
      if (isPage(f.name)) {
        const path = f.mozFullPath || paths.get(f.name);
        ed.block(await addPage(path ? { path } : { text: await f.text() }, from));
      } else {
        const ext = { "image/jpeg": "jpg", "image/svg+xml": "svg" }[f.type] ?? f.type.slice(6);
        ed.block(`![[${await Vault.addPicture(new Uint8Array(await f.arrayBuffer()), ext, from, "Dropped")}]]`);
      }
      ed.refresh();
    }
  })().catch(fail);
  return true;
}

/** A whole web page that was pasted as text. Returns whether it was one. */
export function pastedPage(text, ed, from) {
  if (!isWholePage(text) || ed.readOnly) {
    return false;
  }
  addPage({ text }, from).then(insert => {
    const before = ed.value;
    ed.block(insert);
    ed.refresh();
    const after = ed.value;
    toast("Pasted as a page that runs here", { label: "Paste the text instead", run: () => {
      if (ed.value == after) {
        ed.history("Undo");
      }
      ed.value == before || ed.value == after ? ed.insert(text) : toast("The note has changed since, so paste it again.");
    } });
  }).catch(fail);
  return true;
}
