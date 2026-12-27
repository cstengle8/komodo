/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Looks for a video or sound on a page and works its controls for notes.
 * A page only gets this while the sidebar is showing a video's controls, or
 * when one of the keys for it is pressed.
 */

const HTML = "http://www.w3.org/1999/xhtml";
const WIDEST = 1600;

export class KomodoVideoChild extends JSWindowActorChild {
  #ids = new WeakMap();
  #known = new Map(); // id -> weak reference
  #next = 1;
  #deep = 0; // when it last looked inside the page's own elements

  receiveMessage({ name, data }) {
    switch (name) {
      case "look":
        return this.#look();
      case "do":
        return this.#do(data);
      case "still":
        return this.#still(data);
    }
    return undefined;
  }

  *#in(root, deep) {
    yield* root.querySelectorAll("video, audio");
    for (const f of root.querySelectorAll("iframe")) {
      // Frames a page fills in by itself have no address, so they don't get their own copy of this.
      const doc = f.contentDocument;
      if (doc && /^about:/.test(doc.documentURI)) {
        yield* this.#in(doc, deep);
      }
    }
    if (deep) {
      for (const e of root.querySelectorAll("*")) {
        const shadow = e.localName.includes("-") && e.openOrClosedShadowRoot;
        if (shadow) {
          yield* this.#in(shadow, deep);
        }
      }
    }
  }

  #look() {
    const doc = this.document;
    if (!doc) {
      return [];
    }
    let all = [...this.#in(doc, false)].map(m => this.#about(m)).filter(Boolean);
    const now = Date.now();
    if (!all.length && now - this.#deep > 2500) {
      this.#deep = now;
      all = [...this.#in(doc, true)].map(m => this.#about(m)).filter(Boolean);
    } else if (!all.length) {
      all = [...this.#known.values()].map(r => r.get()).filter(m => m?.isConnected).map(m => this.#about(m)).filter(Boolean);
    }
    return all;
  }

  /** What there is to know about one, or null if it's only decoration. */
  #about(m) {
    const empty = m.networkState == m.NETWORK_EMPTY || m.networkState == m.NETWORK_NO_SOURCE;
    if (empty && m.readyState == 0) {
      return null;
    }
    const video = m.localName == "video";
    const { width, height } = m.getBoundingClientRect();
    const on = !m.paused && !m.ended;
    if (video && ((m.muted && m.loop && !m.controls) || (width * height < 9000 && !(on && !m.muted)))) {
      return null;
    }
    // YouTube plays little previews in its lists.
    if (m.closest("#inline-preview-player, ytd-video-preview")) {
      return null;
    }
    let id = this.#ids.get(m);
    if (!id) {
      id = this.#next++;
      this.#ids.set(m, id);
      this.#known.set(id, Cu.getWeakReference(m));
    }
    return {
      id,
      time: m.currentTime,
      duration: m.duration,
      on,
      rate: m.playbackRate,
      video: video && m.videoWidth > 0,
      ready: m.readyState > 0,
      ad: !!m.closest(".ad-showing, .ad-interrupting"),
      score: (on ? (m.muted ? 4e6 : 8e6) : 0) + (m.currentTime > 0 ? 1e6 : 0) + (video ? 1e5 + Math.min(8e5, width * height) : 0),
    };
  }

  #get(id) {
    const m = this.#known.get(id)?.get();
    if (!m) {
      throw new Error("The video is gone from the page.");
    }
    return m;
  }

  async #do({ id, what, value }) {
    const m = this.#get(id);
    const go = s => {
      const end = Number.isFinite(m.duration) ? Math.max(0, m.duration - 0.05) : Infinity;
      m.currentTime = Math.min(end, Math.max(0, s));
    };
    const play = async () => {
      // You pressed something for this, just not on the page itself.
      this.document.notifyUserGestureActivation();
      await m.play().catch(() => {});
    };
    switch (what) {
      case "toggle":
        await (m.paused || m.ended ? play() : m.pause());
        break;
      case "play":
        await play();
        break;
      case "pause":
        m.pause();
        break;
      case "skip":
        go(m.currentTime + value);
        break;
      case "seek":
        go(value);
        break;
      case "rate":
        m.playbackRate = value;
        break;
    }
    return this.#about(m);
  }

  /** The picture that's showing, without the player's buttons over it. */
  async #still(id) {
    const m = this.#get(id);
    if (!m.videoWidth || m.readyState < 2) {
      return null;
    }
    const scale = Math.min(1, WIDEST / m.videoWidth);
    const c = m.ownerDocument.createElementNS(HTML, "canvas");
    c.width = Math.round(m.videoWidth * scale);
    c.height = Math.round(m.videoHeight * scale);
    const ctx = c.getContext("2d");
    ctx.drawImage(m, 0, 0, c.width, c.height);
    // Some shops and film sites only let the screen see the picture. Then this is all one black.
    const small = ctx.getImageData(0, 0, c.width, c.height).data;
    let seen = false;
    for (let i = 0; i < small.length && !seen; i += 4 * 97) {
      seen = small[i] + small[i + 1] + small[i + 2] > 24;
    }
    const blob = await new Promise(done => c.toBlob(done, "image/jpeg", 0.9));
    return { blob, black: !seen, locked: !!m.mediaKeys };
  }
}
