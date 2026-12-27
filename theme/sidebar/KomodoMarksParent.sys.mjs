/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The trusted half of drawing on web pages: it knows which page it's for by
 * asking the browser, never the page, and it's the only one that saves.
 */

import { KomodoSites, pageKey } from "chrome://browser/content/komodo/KomodoSites.sys.mjs";
import { arxivDoi, arxivIn, doiIn, fromMeta } from "chrome://browser/content/komodo/cite.sys.mjs";
import { packMarks } from "chrome://browser/content/komodo/KomodoInk.sys.mjs";

const PREF = "komodo.ink";

export class KomodoMarksParent extends JSWindowActorParent {
  #key = null;
  #about = null; // what the PDF viewer says it's showing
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
    const page = this.isPdf ? await this.#pdf(key) : await KomodoSites.get(key, this.browsingContext?.top.embedderElement?.contentTitle);
    if (!page || key != this.#address) {
      return; // gone on to another page meanwhile
    }
    if (key != this.#key) {
      this.lost = [];
      this.hidden = false;
    }
    this.#key = key;
    this.#keys.add(key);
    this.sendAsyncMessage("load", { key, marks: packMarks(page.marks), ...extra });
    this.isPdf && Services.obs.notifyObservers(null, "komodo-page");
  }

  /** Is this Firefox's own PDF viewer? */
  get isPdf() {
    return this.manager?.documentPrincipal?.originNoSuffix == "resource://pdf.js";
  }

  async #pdf(key) {
    this.#about ??= this.sendQuery("pdf");
    const about = await this.#about;
    if (!about) {
      return null;
    }
    const marks = about.known ? [] : await KomodoSites.marksOn(about);
    if (marks.length && (await this.sendQuery("copied", packMarks(marks)))) {
      // One of our own copies, with the marks already in the PDF. It starts afresh.
      about.id = `${about.id}|${about.second}`;
    }
    about.known = true;
    return KomodoSites.pdf(key, about, about.title);
  }

  /**
   * What paper this is, as far as the page itself tells: {found, dois, text, pdf}.
   * It's only ever text, and only used when you save it.
   */
  async paper() {
    const url = this.#address;
    const a = await this.sendQuery("paper");
    if (!a || !url || url != this.#address) {
      return null;
    }
    if (!a.pdf) {
      return { url, found: fromMeta(a.meta.map(m => m.map(String)), { url, title: String(a.title) }), dois: [] };
    }
    const text = String(a.text);
    const arxiv = arxivIn(url) ?? arxivIn(text.slice(0, 4000)) ?? (/^https?:/.test(url) ? null : arxivIn(`arxiv:${/(\d{4}\.\d{4,5})(?:v\d+)?\.pdf$/i.exec(url)?.[1] ?? ""}`));
    const own = String(a.about.title ?? "").trim();
    const dois = [arxiv && arxivDoi(arxiv), doiIn(a.about.doi), doiIn(/^https?:/.test(url) ? url : ""), ...[...text.matchAll(/10\.\d{4,9}\/\S+/g)].slice(0, 6).map(m => doiIn(m[0]))].filter(Boolean);
    // Many PDFs carry the name of a Word file as their title.
    const title = own.length > 14 && /\s/.test(own) && !/^(?:microsoft|untitled|pii|doi)|\.(?:docx?|tex|dvi|indd|qxd|pdf)\b/i.test(own) ? own : String(a.big);
    return { url, pdf: true, text, dois: [...new Set(dois.map(d => d.toLowerCase()))].map(k => dois.find(d => d.toLowerCase() == k)), found: { title, authors: "", link: /^https?:/.test(url) ? url : "", sure: false } };
  }

  /** What a store's page says it sells: {url, raw}, see shop.sys.mjs. */
  async product(how = {}) {
    const url = this.browsingContext?.top?.currentURI?.spec;
    const raw = url && !this.isPdf ? await this.sendQuery("product", how) : null;
    return raw && url == this.browsingContext?.top?.currentURI?.spec ? { url, raw } : null;
  }

  /** The PDF itself. */
  bytes() {
    return this.sendQuery("bytes");
  }

  /** A copy of the PDF with the marks in it. */
  copy() {
    return this.sendQuery("copy");
  }

  /** The page of the PDF you're on. n: go there first. */
  page(n = 0) {
    return this.sendQuery("page", n);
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
