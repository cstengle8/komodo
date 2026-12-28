/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Plugs Komodo's own features into the browser: the toolbar button, the F8
 * key, about:komodo, two right-click items, reminders and the logo picker.
 */

import { AppConstants } from "resource://gre/modules/AppConstants.sys.mjs";
import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const BASE = "chrome://browser/content/komodo/";
const SKIN = "chrome://browser/skin/komodo/";
const SIDEBAR = "viewKomodoSidebar";
/** Keys for the video you're watching, the letters YouTube uses too. */
const VIDEO_KEYS = {
  time: ["key_komodoTime", "N"],
  back: ["key_komodoBack", "J"],
  toggle: ["key_komodoPlay", "K"],
  forward: ["key_komodoForward", "L"],
};
const LOGOS = ["smoke", "teal", "amber"];

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  ShortcutUtils: "resource://gre/modules/ShortcutUtils.sys.mjs",
  CustomizableUI: "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs",
  KomodoParts: `${BASE}KomodoParts.sys.mjs`,
  KomodoReminders: `${BASE}KomodoReminders.sys.mjs`,
  KomodoSites: `${BASE}KomodoSites.sys.mjs`,
  KomodoVault: `${BASE}KomodoVault.sys.mjs`,
  KomodoVideo: `${BASE}KomodoVideo.sys.mjs`,
  pageKey: `${BASE}KomodoSites.sys.mjs`,
  stamp: `${BASE}KomodoVault.sys.mjs`,
});
ChromeUtils.defineLazyGetter(lazy, "l10n", () => new Localization(["browser/sidebar.ftl"], true));

class AboutKomodo {
  uri = Services.io.newURI(`${BASE}komodo.html`);
  classID = Components.ID("6a5b1a52-0c5e-4c7e-9d0a-6f6b0d2f1c11");
  QueryInterface = ChromeUtils.generateQI(["nsIAboutModule"]);
  newChannel(_uri, loadInfo) {
    const chan = Services.io.newChannelFromURIWithLoadInfo(this.uri, loadInfo);
    chan.owner = Services.scriptSecurityManager.getSystemPrincipal();
    return chan;
  }
  getURIFlags() {
    return Ci.nsIAboutModule.ALLOW_SCRIPT | Ci.nsIAboutModule.IS_SECURE_CHROME_UI;
  }
  getChromeURI() {
    return this.uri;
  }
}

export const Komodo = {
  _ready: false,

  init() {
    if (this._ready) {
      return;
    }
    this._ready = true;

    const about = new AboutKomodo();
    Components.manager
      .QueryInterface(Ci.nsIComponentRegistrar)
      .registerFactory(about.classID, "about:komodo", "@mozilla.org/network/protocol/about;1?what=komodo", {
        createInstance: iid => about.QueryInterface(iid),
      });

    lazy.CustomizableUI.createWidget({
      id: "komodo-button",
      type: "button",
      label: "Komodo",
      tooltiptext: "Notes, tables and reminders (F8)",
      defaultArea: lazy.CustomizableUI.AREA_NAVBAR,
      onCreated: node => {
        node.setAttribute("badged", "true");
        node.classList.add("badged-button");
        this._badge(node);
      },
      onCommand: event => this.toggle(event.target.documentGlobal),
    });

    // Nothing of this runs on a page until it has marks or the pen comes out.
    ChromeUtils.registerWindowActor("KomodoMarks", {
      parent: { esModuleURI: `${BASE}KomodoMarksParent.sys.mjs` },
      child: { esModuleURI: `${BASE}KomodoMarksChild.sys.mjs` },
      matches: ["https://*/*", "http://*/*", "file:///*"],
      messageManagerGroups: ["browsers"],
    });

    // Only while you're using a video's controls in the sidebar.
    ChromeUtils.registerWindowActor("KomodoVideo", {
      parent: { esModuleURI: `${BASE}KomodoVideoParent.sys.mjs` },
      child: { esModuleURI: `${BASE}KomodoVideoChild.sys.mjs` },
      matches: ["https://*/*", "http://*/*", "file:///*"],
      messageManagerGroups: ["browsers"],
      allFrames: true,
    });

    Services.obs.addObserver(win => this._window(win), "browser-delayed-startup-finished");
    Services.obs.addObserver(win => this.show(win, { view: "page", write: true }), "komodo-page-note");
    Services.obs.addObserver(() => {
      for (const win of Services.wm.getEnumerator("navigator:browser")) {
        this._badge(win.document.getElementById("komodo-button"));
      }
    }, "komodo-reminders-due");
    Services.prefs.addObserver("komodo.logo", () => this.applyLogo(true));
  },

  /** Runs once the first window is up and idle. */
  idle() {
    // The same page in another tab, or marks taken off in the sidebar.
    lazy.KomodoSites.listen(e => {
      for (const win of e.marks ? Services.wm.getEnumerator("navigator:browser") : []) {
        for (const browser of win.browsingContext.usePrivateBrowsing ? [] : win.gBrowser?.browsers ?? []) {
          const actor = browser.browsingContext && lazy.KomodoSites.same(lazy.pageKey(browser.currentURI), e.page) && this.actor(browser);
          actor && actor != e.source && actor.load();
        }
      }
    });
    lazy.KomodoReminders.start(() => this.show(this._topWindow(), { view: "reminders" }));
    this.applyLogo(false);
  },

  _topWindow() {
    return Services.wm.getMostRecentWindow("navigator:browser");
  },

  _badge(node) {
    const n = lazy.KomodoReminders.overdue;
    if (n) {
      node?.setAttribute("badge", n > 9 ? "9+" : n);
    } else {
      node?.removeAttribute("badge");
    }
  },

  _window(win) {
    const doc = win.document;
    if (!win.toolbar.visible || doc.getElementById("komodo-keyset")) {
      return;
    }
    const make = (tag, attrs) => {
      const e = doc.createXULElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        e.setAttribute(k, v);
      }
      return e;
    };
    // A page that uses F8 itself still gets it first.
    const keys = make("keyset", { id: "komodo-keyset" });
    const key = make("key", { id: "key_komodo", keycode: "VK_F8" });
    key.addEventListener("command", () => this.toggle(win));
    const pen = make("key", { id: "key_komodoPen", key: "P", modifiers: "alt" });
    pen.addEventListener("command", () => this.pen(win));
    keys.append(key, pen);
    for (const [name, [id, letter]] of Object.entries(VIDEO_KEYS)) {
      const k = make("key", { id, key: letter, modifiers: "alt" });
      k.addEventListener("command", () => this.video(win, name));
      keys.append(k);
    }
    doc.body.append(keys); // where Firefox looks for keys that were changed in Settings

    const menu = doc.getElementById("contentAreaContextMenu");
    const line = make("menuseparator", { id: "context-komodo-separator" });
    const clip = make("menuitem", { id: "context-komodo-clip", label: "Save to Notes" });
    const draw = make("menuitem", { id: "context-komodo-pen", label: "Mark Up This Page" });
    const part = make("menuitem", { id: "context-komodo-part", label: "Add to Parts List…" });
    const remind = make("menuitem", { id: "context-komodo-remind", label: "Remind Me About This Page…" });
    menu.insertBefore(line, doc.getElementById("inspect-separator"));
    line.after(clip, draw, part, remind);
    menu.addEventListener("popupshowing", event => {
      if (event.target != menu) {
        return;
      }
      const cm = win.gContextMenu;
      const uri = win.gBrowser.currentURI;
      const show = !!cm && !cm.onEditable && (uri.schemeIs("http") || uri.schemeIs("https") || (uri.schemeIs("file") && this.isPdf(win.gBrowser.selectedBrowser)));
      line.hidden = clip.hidden = remind.hidden = !show;
      draw.hidden = !show || !this._markable(win);
      part.hidden = !show || uri.schemeIs("file") || cm.onLink || !this.actor(win.gBrowser.selectedBrowser) || this.isPdf(win.gBrowser.selectedBrowser);
      if (show) {
        clip.label = cm.isContentSelected || cm.isTextSelected ? "Save Selection to Notes" : cm.onLink ? "Save Link to Notes" : "Save Page to Notes";
      }
    });
    clip.addEventListener("command", () => this._clip(win));
    draw.addEventListener("command", () => this.pen(win, true));
    part.addEventListener("command", async () => {
      const got = await this.actor(win.gBrowser.selectedBrowser)?.product().catch(() => null);
      this.show(win, { savePart: got ?? { url: win.gBrowser.currentURI.spec, raw: null } });
    });
    remind.addEventListener("command", () =>
      this.show(win, {
        view: "reminders",
        remind: { title: win.gBrowser.contentTitle || win.gBrowser.currentURI.displaySpec, link: win.gBrowser.currentURI.spec },
      })
    );
    if (this.logo != "smoke") {
      this._windowIcon(win);
    }
    if (!win.browsingContext.usePrivateBrowsing) {
      win.gBrowser.addTabsProgressListener({
        onLocationChange: (browser, progress, _request, uri) => progress.isTopLevel && this._arrived(browser, uri),
      });
      win.gBrowser.addEventListener("pagetitlechanged", e => {
        const key = lazy.pageKey(e.target.currentURI);
        key && lazy.KomodoSites.retitle(key, e.target.contentTitle);
      });
      win.gBrowser.browsers.forEach(b => b.browsingContext && this._arrived(b, b.currentURI));
    }
  },

  // ---- Marks on web pages ----

  actor(browser) {
    const page = browser.browsingContext?.currentWindowGlobal;
    try {
      return page && !page.isInitialDocument ? page.getActor("KomodoMarks") : null;
    } catch {
      return null; // not a page this works on
    }
  },

  /** Goes to a page, to a certain mark on it if there is one. where: "tab" or "current". */
  visit(win, key, mark, where) {
    const open = this._open(win, key);
    if (open) {
      win.gBrowser.selectedTab = win.gBrowser.getTabForBrowser(open);
      mark === null || this.actor(open)?.find(mark);
      return;
    }
    this._wanted = { key, mark };
    this._go(win, key, where);
  },

  _open(win, key) {
    const id = lazy.KomodoSites.known(key);
    return win.gBrowser.browsers.find(b => b.browsingContext && lazy.KomodoSites.known(lazy.pageKey(b.currentURI)) == id);
  },

  _go(win, url, where) {
    // Websites can't open files of yours, but you can.
    url.startsWith("file:") ? win.openTrustedLinkIn(url, where) : win.openWebLinkIn(url, where, {});
  },

  open(win, key) {
    return this._open(win, key);
  },

  go(win, url, where) {
    this._go(win, url, where);
  },

  hint(win, id) {
    this._hint(win, id);
  },

  /** A link to a PDF in your notes. It's found again if it was moved and opened since. */
  async openPdf(win, url, where) {
    const n = Number(/#(?:.*&)?page=(\d+)/.exec(url)?.[1]) || 0;
    await lazy.KomodoSites.all().catch(() => {});
    const key = lazy.KomodoSites.known(lazy.pageKey(url));
    const open = this._open(win, key);
    if (open) {
      win.gBrowser.selectedTab = win.gBrowser.getTabForBrowser(open);
      n && this.isPdf(open) && this.actor(open)?.page(n);
      return;
    }
    this._go(win, n ? `${key}#page=${n}` : key, where);
  },

  isPdf(browser) {
    return browser.browsingContext?.currentWindowGlobal?.documentPrincipal?.originNoSuffix == "resource://pdf.js";
  },

  /** The whole page with its marks, as a PNG. */
  async picture(browser) {
    const page = browser.browsingContext.currentWindowGlobal;
    const { width, height } = await this.actor(browser).size();
    const scale = Math.min(2, Math.max(1, browser.documentGlobal.devicePixelRatio), 30000 / height);
    const canvas = new OffscreenCanvas(Math.floor(width * scale), Math.floor(height * scale));
    const ctx = canvas.getContext("2d");
    for (let y = 0; y < height; y += 2000) {
      const part = await page.drawSnapshot(new DOMRect(0, y, width, Math.min(2000, height - y)), scale, "white");
      ctx.drawImage(part, 0, Math.round(y * scale));
      part.close();
    }
    return canvas.convertToBlob({ type: "image/png" });
  },

  /** A tab went somewhere. Pages with marks get them back. */
  async _arrived(browser, uri) {
    Services.obs.notifyObservers(null, "komodo-page");
    const key = lazy.pageKey(uri);
    if (!key) {
      return;
    }
    this._priced(browser, uri).catch(e => console.warn("Komodo: price", e));
    await lazy.KomodoSites.start();
    const known = browser.browsingContext?.currentWindowGlobal?.getExistingActor("KomodoMarks");
    // A PDF has to be looked at first: it may have come from somewhere else.
    if ((lazy.KomodoSites.has(key) || known || this.isPdf(browser)) && lazy.pageKey(browser.currentURI) == key) {
      const wanted = this._wanted?.key == key ? this._wanted.mark : null;
      this._wanted = null;
      this.actor(browser)?.load(wanted === null ? {} : { find: wanted });
    }
  },

  /** You opened something that's on the parts list: note what it costs now. */
  async _priced(browser, uri) {
    const { spec } = uri;
    if (/^https?:/.test(spec) && (await lazy.KomodoParts.knows(spec)) && browser.currentURI?.spec == spec) {
      const got = await this.actor(browser)?.product({ settle: true });
      got?.url == spec && (await lazy.KomodoParts.visited(spec, got.raw));
    }
  },

  _markable(win) {
    const browser = win.gBrowser.selectedBrowser;
    return !win.browsingContext.usePrivateBrowsing && !!lazy.pageKey(browser.currentURI) && !!this.actor(browser);
  },

  /** The pen's key as people write it: Alt+P unless it was changed. */
  get penKey() {
    const key = this._topWindow()?.document.getElementById("key_komodoPen");
    return (key && lazy.ShortcutUtils.prettifyShortcut(key)) || "";
  },

  /** The key for something with a video, as people write it. */
  videoKey(name) {
    const key = this._topWindow()?.document.getElementById(VIDEO_KEYS[name][0]);
    return (key && lazy.ShortcutUtils.prettifyShortcut(key)) || "";
  },

  /** Which video key this keypress is, if any. For notes, which hear it first. */
  videoKeyIn(e) {
    return e.altKey || /^F\d/.test(e.key) || e.ctrlKey ? (Object.keys(VIDEO_KEYS).find(name => this._isKey(e, VIDEO_KEYS[name][0])) ?? null) : null;
  },

  /** Is this keypress the pen's? For notes, which hear it first. */
  isPenKey(e) {
    return this._isKey(e, "key_komodoPen");
  },

  _isKey(e, id) {
    const key = this._topWindow()?.document.getElementById(id);
    if (!key || (!key.getAttribute("key") && !key.getAttribute("keycode"))) {
      return false;
    }
    const mods = (key.getAttribute("modifiers") ?? "").split(",");
    const code = key.getAttribute("keycode");
    return e.altKey == mods.includes("alt") && e.ctrlKey == mods.includes("accel") && e.shiftKey == mods.includes("shift") &&
      (code ? e.keyCode == e[`DOM_${code}`] : e.key.toUpperCase() == key.getAttribute("key").toUpperCase());
  },

  /** Alt+P, wherever you are. */
  pen(win, on = null) {
    const browser = win.gBrowser.selectedBrowser;
    if (this._markable(win)) {
      browser.focus();
      this.actor(browser).pen(on);
    } else {
      this._hint(win, win.browsingContext.usePrivateBrowsing ? "komodo-pen-private" : "komodo-pen-nowhere");
    }
  },

  /** A video key: play, skip, or write the time into your notes. */
  async video(win, name) {
    try {
      if (name != "time") {
        (await lazy.KomodoVideo.key(win, name)) || this._hint(win, "komodo-video-none");
        return;
      }
      const m = await lazy.KomodoVideo.current(win);
      if (!m || m.ad) {
        this._hint(win, m ? "komodo-video-ad" : "komodo-video-none");
        return;
      }
      await this.show(win, { time: m });
    } catch (e) {
      console.error("Komodo: video", e);
      this._hint(win, "komodo-video-none");
    }
  },

  async _clip(win) {
    const cm = win.gContextMenu;
    let url = win.gBrowser.currentURI.spec;
    const n = this.isPdf(win.gBrowser.selectedBrowser) && (await this.actor(win.gBrowser.selectedBrowser)?.page().catch(() => 0));
    url = n ? `${url.replace(/#.*/, "")}#page=${n}` : url;
    const md = s => s.replace(/\s+/g, " ").trim().replace(/[[\]]/g, "\\$&");
    const web = u => u.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
    const title = `${md(win.gBrowser.contentTitle || url)}${n ? `, p. ${n}` : ""}`;
    const picked = (cm.selectionInfo?.fullText || cm.selectedText || "").trim();
    const s = lazy.stamp();
    let text = "";
    if ((cm.isContentSelected || cm.isTextSelected) && picked) {
      text = `${picked.split(/\r?\n/).map(l => `> ${l}`).join("\n")}\n\n`;
    } else if (cm.onLink && /^https?:/.test(cm.linkURL)) {
      text = `[${md(cm.linkTextStr || cm.linkURL)}](${web(cm.linkURL)}), found on `;
    }
    text += `[${title}](${web(url)}) (${s.day} ${s.time})\n`;
    try {
      await lazy.KomodoVault.append("Clippings.md", text);
      this._hint(win, "komodo-clip-saved");
    } catch (e) {
      console.error("Komodo: could not save a clipping", e);
      this._hint(win, "komodo-clip-failed");
    }
  },

  _hint(win, id) {
    const button = win.document.getElementById("komodo-button");
    const anchor = button?.getBoundingClientRect().width ? button : win.document.getElementById("PanelUI-menu-button");
    win.ConfirmationHint.show(anchor, id);
  },

  toggle(win) {
    const side = win.SidebarController;
    if (side.isOpen && side.currentID == SIDEBAR) {
      side.hide();
    } else {
      this.show(win);
    }
  },

  /** Opens the sidebar, and optionally a certain spot in it. */
  async show(win, request = null) {
    if (!win) {
      return;
    }
    win.focus();
    // Already open as a full tab in front? Use that.
    let page = win.gBrowser.currentURI.spec == "about:komodo" ? win.gBrowser.selectedBrowser.contentWindow : null;
    if (!page) {
      await win.SidebarController.show(SIDEBAR);
      page = win.document.getElementById("sidebar").contentWindow;
    }
    for (let i = 0; i < 60 && !page.komodo; i++) {
      await new Promise(done => win.setTimeout(done, 50));
      page = win.document.getElementById("sidebar").contentWindow ?? page;
    }
    page.komodo?.go(request);
  },

  // ---- Logo ----

  get logo() {
    const v = Services.prefs.getStringPref("komodo.logo", "smoke");
    return LOGOS.includes(v) ? v : "smoke";
  },

  async applyLogo(live) {
    try {
      if (AppConstants.platform == "linux") {
        await this._menuEntry();
      }
      if (AppConstants.platform != "win") {
        return;
      }
      if (live || this.logo != "smoke") {
        for (const win of Services.wm.getEnumerator("navigator:browser")) {
          await this._windowIcon(win);
        }
      }
      await this._shortcuts();
    } catch (e) {
      console.error("Komodo: logo", e);
    }
  },

  async _windowIcon(win) {
    // Private windows keep their own icon so they stay easy to tell apart.
    if (AppConstants.platform != "win" || win.browsingContext.usePrivateBrowsing) {
      return;
    }
    const load = name => {
      const uri = Services.io.newURI(`${SKIN}${name}`);
      const channel = Services.io.newChannelFromURI(
        uri,
        null,
        Services.scriptSecurityManager.getSystemPrincipal(),
        null,
        Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL,
        Ci.nsIContentPolicy.TYPE_IMAGE
      );
      return ChromeUtils.fetchDecodedImage(uri, channel);
    };
    const icon = await load(`icon-${this.logo}.png`);
    Cc["@mozilla.org/windows-ui-utils;1"].getService(Ci.nsIWindowsUIUtils).setWindowIcon(win, icon, icon);
  },

  /** Linux: the app menu entry that the installer made. It has an icon for each logo. */
  async _menuEntry() {
    const home = Services.dirsvc.get("Home", Ci.nsIFile).path;
    const data = Services.env.get("XDG_DATA_HOME") || PathUtils.join(home, ".local", "share");
    const file = PathUtils.join(data, "applications", `${AppConstants.MOZ_APP_NAME}.desktop`);
    if (!(await IOUtils.exists(file))) {
      return false;
    }
    const old = await IOUtils.readUTF8(file);
    const line = `Icon=${AppConstants.MOZ_APP_NAME}-${this.logo}`;
    const text = old.replace(new RegExp(`^Icon=${AppConstants.MOZ_APP_NAME}-(?:${LOGOS.join("|")})$`, "m"), line);
    if (text == old) {
      return false;
    }
    // Written in place: it stays the same file to the desktop, and stays runnable.
    await IOUtils.writeUTF8(file, text);
    return true;
  },

  /** Points the Start menu and desktop shortcuts at the chosen logo. */
  async _shortcuts(env = null) {
    const want = this.logo;
    if (want == Services.prefs.getStringPref("komodo.logo.shortcuts", "smoke")) {
      return [];
    }
    const { shell, group, folders } = env ?? {
      shell: Cc["@mozilla.org/browser/shell-service;1"].getService(Ci.nsIWindowsShellService),
      group: Cc["@mozilla.org/windows-taskbar;1"].getService(Ci.nsIWinTaskbar).defaultGroupId,
      folders: [["Programs", "Progs"], ["Desktop", "Desk"]].map(([name, key]) => [name, Services.dirsvc.get(key, Ci.nsIFile).path]),
    };
    const exe = Services.dirsvc.get("XREExeF", Ci.nsIFile);
    let icon = exe;
    if (want != "smoke") {
      // Windows needs a real file on disk for this.
      const dir = PathUtils.join(Services.dirsvc.get("UAppData", Ci.nsIFile).path, "logos");
      await IOUtils.makeDirectory(dir, { createAncestors: true });
      const file = PathUtils.join(dir, `komodo-${want}.ico`);
      const bytes = await (await fetch(`${SKIN}komodo-${want}.ico`)).arrayBuffer();
      await IOUtils.write(file, new Uint8Array(bytes));
      icon = await IOUtils.getFile(file);
    }
    const brand = Services.strings.createBundle("chrome://branding/locale/brand.properties").GetStringFromName("brandShortName");
    const done = [];
    for (const [folder, path] of folders) {
      const name = `${brand}.lnk`;
      const file = PathUtils.join(path, name);
      // Only ones that exist: never put back a shortcut somebody deleted.
      if (await IOUtils.exists(file)) {
        await shell.createShortcut(exe, [], "Browse the web", icon, 0, group, folder, name);
        done.push(file);
      }
    }
    Services.prefs.setStringPref("komodo.logo.shortcuts", want);
    return done;
  },
};
