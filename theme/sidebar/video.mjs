/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The controls above a note while there's a video in the tab next to it. */

const { KomodoVideo: Video, SPEEDS, clock } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVideo.sys.mjs");
const { KomodoVault: Vault } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVault.sys.mjs");
const { Komodo } = ChromeUtils.importESModule("chrome://browser/content/komodo/Komodo.sys.mjs");
import { button, fail, h, icon, menu, toast, topWindow } from "./ui.mjs";

const inTab = location.href.startsWith("about:");
const PAUSE = "komodo.video.pause";
const tip = (text, name) => {
  const key = Komodo.videoKey(name);
  return key ? `${text} (${key})` : text;
};

export class VideoBar {
  m = null; // the video, as last seen
  #seen = 0; // when that was
  #none = 0; // how often there was nothing
  #timer = 0;
  #busy = null;

  /** wanted: is this a place for the controls right now? */
  constructor(wanted) {
    this.wanted = wanted;
    this.play = button("play", "Play", () => this.tell("toggle"));
    this.back = button("rewind", "Back", () => this.tell("skip", -Video.skip));
    this.ahead = button("ahead", "Forward", () => this.tell("skip", Video.skip));
    this.time = h("span", { class: "time" });
    this.speed = h("button", { type: "button", class: "speed", title: "Speed", onclick: e => this.speeds(e.currentTarget) });
    this.photo = button("camera", "Add the time and a picture of the video", () => this.add(true));
    this.stamp = h("button", { type: "button", class: "solid stamp", onclick: () => this.add() }, icon("stamp"), h("span", {}, "Add time"));
    this.el = h("div", { class: "video", role: "group", "aria-label": "Video", hidden: true },
      h("div", {}, this.play, this.back, this.ahead, this.time, this.speed),
      h("div", { class: "put" }, this.photo, this.stamp, button("more", "More", e => this.more(e.currentTarget))));
    const again = { observe: () => this.look() };
    const tabs = topWindow().gBrowser.tabContainer;
    const change = () => this.look();
    for (const topic of ["komodo-video", "komodo-page"]) {
      Services.obs.addObserver(again, topic);
    }
    tabs.addEventListener("TabSelect", change);
    addEventListener("visibilitychange", change);
    addEventListener("unload", () => {
      clearTimeout(this.#timer);
      tabs.removeEventListener("TabSelect", change);
      for (const topic of ["komodo-video", "komodo-page"]) {
        Services.obs.removeObserver(again, topic);
      }
    });
    setInterval(() => this.m?.on && this.el.isConnected && this.tick(), 250);
  }

  /** Starts looking again from now: something changed, or this just came into view. */
  look() {
    this.#none = 0;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#look(), 40);
  }

  async #look() {
    const turn = (this.#busy = {});
    const on = this.el.isConnected && !document.hidden;
    const ok = on && this.wanted();
    let m = null;
    try {
      m = ok ? await Video.current(topWindow(), !inTab) : null;
    } catch (e) {
      console.warn("Komodo: video", e);
    }
    if (turn != this.#busy) {
      return;
    }
    this.show(m);
    if (on) {
      // Pages without a video are left alone after a while.
      this.#none = m ? 0 : this.#none + 1;
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.#look(), m ? 1000 : this.#none < 10 ? 1200 : 6000);
    }
  }

  show(m) {
    this.m = m;
    this.#seen = Date.now();
    const hidden = !m;
    if (this.el.hidden != hidden) {
      this.el.hidden = hidden;
    }
    if (!m) {
      return;
    }
    const what = m.on ? "pause" : "play";
    if (this.play.dataset.what != what) {
      this.play.dataset.what = what;
      this.play.replaceChildren(icon(what));
    }
    const label = (b, text) => b.title != text && (b.title = text, b.setAttribute("aria-label", text));
    label(this.play, tip(m.on ? "Pause" : "Play", "toggle"));
    label(this.back, tip(`Back ${Video.skip} seconds`, "back"));
    label(this.ahead, tip(`Forward ${Video.skip} seconds`, "forward"));
    label(this.stamp, m.ad ? "An ad is playing" : tip("Write the time into the note, as a link back to here", "time"));
    this.photo.hidden = !m.video;
    this.stamp.disabled = this.photo.disabled = !!m.ad;
    this.speed.textContent = `${Number(m.rate.toFixed(2))}×`;
    this.tick();
  }

  tick() {
    const { m } = this;
    const live = m.duration == null || !Number.isFinite(m.duration);
    const now = m.time + (m.on ? ((Date.now() - this.#seen) / 1000) * m.rate : 0);
    const text = m.ad ? "Ad" : live ? clock(now) : `${clock(Math.min(now, m.duration))} / ${clock(m.duration)}`;
    if (this.time.textContent != text) {
      this.time.textContent = text;
    }
  }

  async tell(what, value) {
    try {
      this.#busy = {}; // an older look would show how it was
      this.show(await Video.tell(this.m, what, value));
      this.look();
    } catch {
      this.look();
    }
  }

  async add(photo = false) {
    try {
      const m = await Video.again(this.m);
      if (!m || m.ad) {
        toast(m ? "An ad is playing. Try again when the video is on." : "The video is gone from the page.");
        return;
      }
      await window.komodo.time(m, photo);
    } catch (e) {
      fail(e);
    }
  }

  speeds(anchor) {
    menu(anchor, SPEEDS.map(v => ({ label: `${v}×`, checked: Math.abs(this.m.rate - v) < 0.01, run: () => this.tell("rate", v) })));
  }

  more(anchor) {
    const pause = Services.prefs.getBoolPref(PAUSE, false);
    menu(anchor, [
      { label: "Pause when I add a time", checked: pause, run: () => Services.prefs.setBoolPref(PAUSE, !pause) },
      ...[5, 10, 30].map(n => ({ label: `Skip ${n} seconds`, checked: Video.skip == n, run: () => { Services.prefs.setIntPref("komodo.video.skip", n); this.look(); } })),
      null,
      { label: "Copy a link to this moment", run: async () => {
        const m = await Video.again(this.m);
        if (m) {
          navigator.clipboard.writeText(Video.moment(m).text);
          toast("Copied. Paste it into any note.");
        }
      } },
    ]);
  }
}

/** What goes into a note for a moment, with the picture on the line below it if there is one. */
export async function written(m, photo, from) {
  const { text } = Video.moment(m);
  // The picture first: the video goes on while you wait.
  let picture = "";
  if (photo) {
    const still = await Video.still(m);
    if (!still?.blob || (still.black && still.locked)) {
      toast("This site doesn't let its video be copied, so there's only the time.");
    } else {
      picture = await Vault.addPicture(new Uint8Array(await still.blob.arrayBuffer()), "jpg", from, "Video");
    }
  }
  if (Services.prefs.getBoolPref(PAUSE, false)) {
    await Video.tell(m, "pause").catch(() => {});
    Services.obs.notifyObservers(null, "komodo-video");
  }
  return { text, picture };
}
