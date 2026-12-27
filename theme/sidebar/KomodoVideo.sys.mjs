/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Times in videos: links to a moment, finding the video you're watching, and
 * jumping back to where a note was taken. A moment is an ordinary web link.
 * YouTube, Vimeo and Twitch understand theirs in any browser.
 */

import { setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { KomodoSites, pageKey } from "chrome://browser/content/komodo/KomodoSites.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  Komodo: "chrome://browser/content/komodo/Komodo.sys.mjs",
});

const wait = ms => new Promise(done => setTimeout(done, ms));
const MEDIA = /^file:\/\/\/[^?#]+\.(?:mp4|m4v|webm|mkv|mov|ogv|ogg|mp3|m4a|wav|flac|opus)(?:[?#].*)?$/i;

export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];

// ---- Links ----

/** "95", "95s", "1h2m3s", "1:35" or "1:02:03" in seconds. Null if it's none of them. */
export function seconds(text) {
  const s = String(text ?? "").replace(/^npt:/, "");
  if (/^\d+(\.\d+)?s?$/.test(s)) {
    return parseFloat(s);
  }
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(s);
  if (parts && s) {
    return (Number(parts[1]) || 0) * 3600 + (Number(parts[2]) || 0) * 60 + (Number(parts[3]) || 0);
  }
  const clock = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.\d+)?$/.exec(s);
  return clock ? (Number(clock[1]) || 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]) : null;
}

/** 95 as 1:35. */
export function clock(s) {
  const n = Math.max(0, Math.floor(s || 0));
  const two = v => String(v).padStart(2, "0");
  return n >= 3600 ? `${Math.floor(n / 3600)}:${two(Math.floor(n / 60) % 60)}:${two(n % 60)}` : `${Math.floor(n / 60)}:${two(n % 60)}`;
}

const host = u => u.hostname.replace(/^(?:www|m)\./, "");
const isYouTube = u => /^(?:music\.)?youtube\.com$|^youtu\.be$/.test(host(u));

/** The moment a link is about: {key, at, nth, native}, or null for any other link. */
export function momentOf(url) {
  if (!/[?&#]t=/.test(url)) {
    return null;
  }
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const web = /^https?:$/.test(u.protocol);
  if (!web && !MEDIA.test(url)) {
    return null;
  }
  const part = /#(?:.*[#&])?t=([^&,]*)(?:,[^&]*)?(?:&video=(\d+))?$/.exec(u.hash);
  if (part) {
    const at = seconds(part[1]);
    const bare = url.replace(/[#&]t=[^#]*$/, "");
    const key = at === null ? null : pageKey(bare);
    return key && { key, at, nth: Number(part[2]) || 0, native: host(u) == "vimeo.com" || !web };
  }
  const own = web && (isYouTube(u) || (host(u) == "twitch.tv" && /^\/videos\//.test(u.pathname)));
  const at = own ? seconds(u.searchParams.get("t")) : null;
  const key = at === null ? null : pageKey(url);
  return key && { key, at, nth: 0, native: true };
}

/** A link to a moment. nth: which video, on a page with more than one. */
export function momentLink(key, at, nth = 0) {
  const n = Math.max(0, Math.floor(at || 0));
  const u = new URL(key);
  const url = isYouTube(u) && u.searchParams.has("v") ? `${key}&t=${n}s`
    : host(u) == "twitch.tv" ? `${key}${u.search ? "&" : "?"}t=${n}s`
    : `${key}#t=${n}${nth > 1 ? `&video=${nth}` : ""}`;
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
}

/** A file on this computer that a link may open: only video and sound. */
export const isMedia = url => MEDIA.test(url);

// ---- The video you're watching ----

class Video {
  #last = null; // the tab it was last seen in
  #jumping = null;
  told = 0; // how often a video was told to do something

  /** Has there been a video lately? Its keys only take over from a note's own if so. */
  get lately() {
    return !!this.#last?.get()?.isConnected;
  }

  /** Everything that plays on a page, frames included, in page order. */
  async #all(browser) {
    const top = browser?.browsingContext;
    const key = top && pageKey(browser.currentURI);
    if (!key) {
      return [];
    }
    const u = new URL(key);
    if (isYouTube(u) && !/[?&]v=|\/embed\//.test(key)) {
      return []; // a list of videos, not one of them
    }
    const frames = top.getAllBrowsingContextsInSubtree().slice(0, 60);
    const found = await Promise.all(frames.map(async f => {
      try {
        const page = f.currentWindowGlobal;
        const actor = page && !page.isInitialDocument ? page.getActor("KomodoVideo") : null;
        // A frame that hangs shouldn't hold up the rest.
        const list = actor ? await Promise.race([actor.sendQuery("look"), wait(900)]) : null;
        return (Array.isArray(list) ? list : []).map(m => ({ ...m, actor }));
      } catch {
        return []; // not a page this works on, or it just went away
      }
    }));
    return found.flat();
  }

  /** The one that matters on a page: {id, time, duration, on, rate, video, ad, actor, browser, nth}. */
  async on(browser, nth = 0, atLeast = 0) {
    const all = await this.#all(browser);
    const long = all.filter(m => !m.ready || !(m.duration < atLeast));
    const best = all[nth - 1] ?? long.sort((a, b) => b.score - a.score)[0];
    if (!best) {
      return null;
    }
    this.#last = Cu.getWeakReference(browser);
    return { ...best, browser, nth: all.length > 1 ? all.indexOf(best) + 1 : 0 };
  }

  /** In the tab in front, or else in the one you just came from, or one that's making sound. */
  async current(win, only = false) {
    const tabs = win.gBrowser;
    const here = await this.on(tabs.selectedBrowser);
    if (here || only) {
      return here;
    }
    const last = this.#last?.get();
    const more = [last?.isConnected && last.documentGlobal == win ? last : null, ...tabs.tabs.filter(t => t.soundPlaying).map(t => t.linkedBrowser)];
    for (const b of new Set(more.filter(Boolean))) {
      const m = await this.on(b);
      if (m) {
        return m;
      }
    }
    return null;
  }

  /** Takes a fresh look at one that was found before. */
  async again(m) {
    const all = await this.#all(m.browser);
    const now = all.find(x => x.actor == m.actor && x.id == m.id);
    // Something else may have started since.
    return now && (now.on || !all.some(x => x.on)) ? { ...m, ...now } : this.on(m.browser);
  }

  async tell(m, what, value = 0) {
    this.told++;
    return { ...m, ...(await m.actor.sendQuery("do", { id: m.id, what, value })) };
  }

  async still(m) {
    return m.actor.sendQuery("still", m.id);
  }

  /** The address and title of the page a video is on, and a link to where it is now. */
  moment(m) {
    const key = pageKey(m.browser.currentURI);
    const url = momentLink(key, m.time, m.nth);
    return { key, title: m.browser.contentTitle, at: m.time, url, text: `[${clock(m.time)}](${url})` };
  }

  get skip() {
    return Math.min(120, Math.max(1, Services.prefs.getIntPref("komodo.video.skip", 5)));
  }

  /** The keys. Returns false if there's no video anywhere. */
  async key(win, what) {
    const m = await this.current(win);
    if (!m) {
      return false;
    }
    await this.tell(m, what == "toggle" ? "toggle" : "skip", what == "back" ? -this.skip : this.skip);
    Services.obs.notifyObservers(null, "komodo-video");
    return true;
  }

  // ---- Back to a moment ----

  /** Goes to the tab with the video, or opens it, and plays from there. */
  async jump(win, url, where) {
    const to = momentOf(url);
    if (!to) {
      return;
    }
    const turn = (this.#jumping = {});
    await KomodoSites.all().catch(() => {});
    const quiet = where == "tabshifted";
    const { gBrowser } = win;
    let browser = lazy.Komodo.open(win, to.key);
    if (browser) {
      gBrowser.selectedTab = gBrowser.getTabForBrowser(browser);
      const m = await this.on(browser, to.nth, to.at);
      if (m?.ad) {
        lazy.Komodo.hint(win, "komodo-video-ad");
        return;
      }
      if (m) {
        await this.#go(m, to, true, false);
        return;
      }
    } else {
      const had = new Set(gBrowser.browsers);
      lazy.Komodo.go(win, to.native ? momentLink(to.key, to.at) : to.key, where);
      for (let i = 0; i < 40 && !browser; i++) {
        browser = gBrowser.browsers.find(b => !had.has(b));
        browser || (await wait(50));
      }
      browser ??= gBrowser.selectedBrowser;
    }
    // Players take a while to show up, and some only do after an ad.
    const until = Date.now() + 45000;
    let there = false;
    let asked = 0;
    while (Date.now() < until && turn == this.#jumping && browser.isConnected) {
      await wait(350);
      const same = KomodoSites.known(pageKey(browser.currentURI)) == KomodoSites.known(to.key);
      if (there && !same) {
        return; // gone somewhere else meanwhile
      }
      there ||= same;
      const m = same ? await this.on(browser, to.nth, to.at) : null;
      if (m?.ready && !m.ad) {
        await this.#go(m, to, !quiet, true);
        return;
      }
      // Some only load once they're told to play.
      if (m && !m.ready && !quiet && ++asked == 6) {
        await this.tell(m, "play").catch(() => {});
      }
    }
  }

  async #go(m, to, play, fresh) {
    // A site that started at the right place by itself is left alone.
    if (Math.abs(m.time - to.at) > 3 || !to.native || m.time < to.at) {
      m = await this.tell(m, "seek", to.at);
    }
    play && (await this.tell(m, "play"));
    Services.obs.notifyObservers(null, "komodo-video");
    // Players like to pick up where you last stopped, a moment after they start.
    const { told } = this;
    for (let i = 0; fresh && i < 6; i++) {
      await wait(500);
      const now = told == this.told ? await this.again(m).catch(() => null) : null;
      if (!now || now.id != m.id || now.actor != m.actor) {
        return;
      }
      if (!now.ad && Math.abs(now.time - to.at) > 8) {
        await this.tell(now, "seek", to.at).catch(() => {});
        return;
      }
    }
  }
}

export const KomodoVideo = new Video();
