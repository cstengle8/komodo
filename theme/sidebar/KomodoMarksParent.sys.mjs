/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The trusted half of drawing on web pages: it knows which page it's for by
 * asking the browser, never the page, and it's the only one that saves.
 */

import { KomodoSites, pageKey } from "chrome://browser/content/komodo/KomodoSites.sys.mjs";
import { packMarks } from "chrome://browser/content/komodo/KomodoInk.sys.mjs";

const PREF = "komodo.ink";

export class KomodoMarksParent extends JSWindowActorParent {
  #key = null;
  #keys = new Set(); // addresses this page has been shown at
  lost = [];
  penOn = false;
  hidden = false;

  get #private() {
    return this.browsingContext?.usePrivateBrowsing ?? true;
  }

  /** What the address bar says, so a page that changes its address keeps up. */
  get #address() {
    const uri = this.browsingContext?.top?.currentURI;
    return uri ? pageKey(uri) : null;
  }

  get key() {
    return this.#key;
  }

  async load(extra = {}) {
    const key = this.#address;
    if (!key || this.#private) {
      return;
    }
    const page = await KomodoSites.get(key, this.browsingContext?.top.embedderElement?.contentTitle);
    if (key != this.#address) {
      return; // gone on to another page meanwhile
    }
    if (key != this.#key) {
      this.lost = [];
      this.hidden = false;
    }
    this.#key = key;
    this.#keys.add(key);
    this.sendAsyncMessage("load", { key, marks: packMarks(page.marks), ...extra });
  }

  async receiveMessage({ name, data }) {
    if (this.#private) {
      return;
    }
    switch (name) {
      case "save":
        if (this.#keys.has(data.key)) {
          const page = await KomodoSites.get(data.key, data.key == this.#address ? this.browsingContext?.top.embedderElement?.contentTitle : "");
          KomodoSites.setMarks(page, data.marks, this);
        }
        break;
      case "lost":
        if (data.key == this.#key) {
          this.lost = Array.isArray(data.lost) ? data.lost.filter(Number.isInteger) : [];
          Services.obs.notifyObservers(null, "komodo-page");
        }
        break;
      case "tools": {
        const { tool, pen, hi, size } = data;
        Services.prefs.setStringPref(PREF, JSON.stringify({ tool, pen, hi, size }));
        break;
      }
      case "pen":
        this.penOn = !!data;
        Services.obs.notifyObservers(null, "komodo-page");
        break;
      case "note":
        Services.obs.notifyObservers(this.browsingContext?.topChromeWindow, "komodo-page-note");
        break;
    }
  }

  /** Alt+P. The pen's color and size are the same as in notes. */
  pen(on = null) {
    const tools = JSON.parse(Services.prefs.getStringPref(PREF, "{}"));
    if (this.#key != this.#address) {
      return this.load({ pen: { on: on ?? true, tools } });
    }
    return this.sendAsyncMessage("pen", { on, tools });
  }

  find(i) {
    this.hidden = false;
    if (this.#key == this.#address) {
      this.sendAsyncMessage("find", i);
    } else {
      this.load({ find: i });
    }
  }

  size() {
    return this.sendQuery("size");
  }

  hide(on) {
    this.hidden = on;
    this.sendAsyncMessage("hide", on);
    Services.obs.notifyObservers(null, "komodo-page");
  }
}
