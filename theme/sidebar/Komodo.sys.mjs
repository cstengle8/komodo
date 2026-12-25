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
const LOGOS = ["smoke", "teal", "amber"];

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  CustomizableUI: "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs",
  KomodoReminders: `${BASE}KomodoReminders.sys.mjs`,
  KomodoVault: `${BASE}KomodoVault.sys.mjs`,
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
      onCommand: event => this.toggle(event.target.ownerGlobal),
    });

    Services.obs.addObserver(win => this._window(win), "browser-delayed-startup-finished");
    Services.obs.addObserver(() => {
      for (const win of Services.wm.getEnumerator("navigator:browser")) {
        this._badge(win.document.getElementById("komodo-button"));
      }
    }, "komodo-reminders-due");
    Services.prefs.addObserver("komodo.logo", () => this.applyLogo(true));
  },

  /** Runs once the first window is up and idle. */
  idle() {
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
    keys.append(key);
    doc.documentElement.append(keys);

    const menu = doc.getElementById("contentAreaContextMenu");
    const line = make("menuseparator", { id: "context-komodo-separator" });
    const clip = make("menuitem", { id: "context-komodo-clip", label: "Save to Notes" });
    const remind = make("menuitem", { id: "context-komodo-remind", label: "Remind Me About This Page…" });
    menu.insertBefore(line, doc.getElementById("inspect-separator"));
    line.after(clip, remind);
    menu.addEventListener("popupshowing", event => {
      if (event.target != menu) {
        return;
      }
      const cm = win.gContextMenu;
      const uri = win.gBrowser.currentURI;
      const show = !!cm && !cm.onEditable && (uri.schemeIs("http") || uri.schemeIs("https"));
      line.hidden = clip.hidden = remind.hidden = !show;
      if (show) {
        clip.label = cm.isContentSelected || cm.isTextSelected ? "Save Selection to Notes" : cm.onLink ? "Save Link to Notes" : "Save Page to Notes";
      }
    });
    clip.addEventListener("command", () => this._clip(win));
    remind.addEventListener("command", () =>
      this.show(win, {
        view: "reminders",
        remind: { title: win.gBrowser.contentTitle || win.gBrowser.currentURI.host, link: win.gBrowser.currentURI.spec },
      })
    );
    if (this.logo != "smoke") {
      this._windowIcon(win);
    }
  },

  async _clip(win) {
    const cm = win.gContextMenu;
    const url = win.gBrowser.currentURI.spec;
    const md = s => s.replace(/\s+/g, " ").trim().replace(/[[\]]/g, "\\$&");
    const web = u => u.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
    const title = md(win.gBrowser.contentTitle || url);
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
    if (AppConstants.platform != "win") {
      return;
    }
    try {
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
