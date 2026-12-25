/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* The living home page: a komodo dragon wandering around a pond. Click anywhere
 * to call it over, or drag a corner of the pond to resize it. Settings >
 * Appearance decides how it looks: "pond" is colored beads, "ink" is greyscale
 * dots, "still" is the pond with nothing moving. The pond's edge is either
 * living water or a clean pane of glass. It stops completely when the tab is
 * hidden, and holds still for people who turn animations off in Windows. */

(() => {
  "use strict";
  if (window.kdScene) {
    return;
  }
  window.kdScene = true;

  let fps = 30;
  let quality = 1;
  const NAME = "%NAME%";
  const TAU = Math.PI * 2;
  const { sin, cos, abs, hypot, atan2, min, max, floor, exp, random } = Math;
  // The water needs hundreds of thousands of sines a frame, so look them up.
  const SINE = Float32Array.from({ length: 4096 }, (_, i) => sin(i / 4096 * TAU));
  const wavy = x => SINE[(x * 651.8986469044033) & 4095];
  const clamp = (v, a, b) => max(a, min(b, v));
  const mix = (a, b, t) => a + (b - a) * t;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const darkQuery = matchMedia("(prefers-color-scheme: dark)");

  // newtab.css turns the settings into these properties, since pages can't read them.
  const read = (name, usual) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || usual;
  let theme = "pond", mode = "color", paused = still.matches;

  // ---- Page furniture ------------------------------------------------------

  const el = (tag, cls, parent, text) => {
    const e = document.createElement(tag);
    e.className = cls;
    if (text) {
      e.textContent = text;
    }
    parent.append(e);
    return e;
  };
  const root = document.createElement("div");
  root.className = "kd-scene";
  const far = el("canvas", "kd-far", root); // the same water, out of focus
  far.setAttribute("aria-hidden", "true");
  const fg = far.getContext("2d");
  const canvas = el("canvas", "kd-canvas", root);
  canvas.setAttribute("aria-hidden", "true");
  const glass = el("div", "kd-glass", root);
  const grips = ["nw", "ne", "sw", "se"].map(c => {
    const e = el("div", `kd-grip kd-${c}`, glass);
    e.title = "Drag to resize the pond. Double-click for full page.";
    return e;
  });
  const caption = el("div", "kd-caption", root);
  el("span", "kd-name", caption, NAME);
  // The toolbar shows the top of the same backdrop picture, so the page needs to
  // know how tall the toolbar is: 84px, or 111px with the bookmarks bar. Windows
  // counts up to 16px of invisible window border in there too.
  function lineUp() {
    const gap = outerHeight - innerHeight;
    const top = gap < 104 || gap > 400 ? 84 : gap < 130 ? 111 : gap;
    document.documentElement.style.setProperty("--kd-top", `${top}px`);
  }
  function applyTheme() {
    const now = read("--kd-theme", "pond"), rim = read("--kd-edge", "water");
    const hold = still.matches || now === "still";
    if (now === theme && hold === paused && rim === edge) {
      return;
    }
    edge = rim;
    theme = now;
    mode = now === "ink" ? "grey" : "color";
    paused = hold;
    root.dataset.mode = mode;
    if (W) {
      layout();
    }
    draw();
    kick();
  }

  // ---- World ---------------------------------------------------------------

  const out = canvas.getContext("2d");
  const low = document.createElement("canvas"); // one pixel per bead
  const g = low.getContext("2d", { willReadFrequently: true });
  const world = document.createElement("canvas");
  const wg = world.getContext("2d", { willReadFrequently: true });
  let W, H, CELL, k, plate, water, shore, grain, light, beads, dots;
  let dark = darkQuery.matches;
  let t = 0;
  const ripples = [];
  // How much of the page the pond covers, across and down. 1 and 1 is all of it.
  const size = { w: 0.6, h: 0.62 };
  let full = false, beat = 0, farImg;
  // "water": the pond has a living edge. "glass": a clean pane.
  let edge = "water", PAD = 0, mask, skin, sg, skinImg;
  // Random walks that push the rim around: a steady drift plus noise.
  const drift = Array.from({ length: 6 }, () => random() * TAU);
  const wander = dt => {
    for (let i = 0; i < 6; i++) {
      const g1 = Math.sqrt(-2 * Math.log(1 - random())) * cos(TAU * random());
      drift[i] += dt * (i % 2 ? -0.16 : 0.20) + g1 * Math.sqrt(dt) * 0.34;
    }
  };
  const living = () => edge === "water" && mode === "color" && !full;

  const hash = (x, y) => {
    const s = sin(x * 127.1 + y * 311.7) * 43758.5453;
    return s - floor(s);
  };
  const noise = (x, y) => {
    const xi = floor(x), yi = floor(y);
    let fx = x - xi, fy = y - yi;
    fx = fx * fx * (3 - 2 * fx);
    fy = fy * fy * (3 - 2 * fy);
    return mix(
      mix(hash(xi, yi), hash(xi + 1, yi), fx),
      mix(hash(xi, yi + 1), hash(xi + 1, yi + 1), fx),
      fy
    );
  };

  function layout() {
    const w = innerWidth, h = innerHeight;
    if (!w || !h) {
      return;
    }
    CELL = clamp(Math.round(w / 330), 4, 6);
    W = Math.ceil(w / CELL);
    H = Math.ceil(h / CELL);
    // Whole pixels per bead, so it lines up at any Windows display scale, and
    // a ceiling on the total so huge screens stay smooth.
    const fit = floor(Math.sqrt((4.2e6 * quality) / (W * H)));
    const bead = max(3, min(Math.round(CELL * min(devicePixelRatio || 1, 2)), fit));
    k = bead / CELL;
    canvas.width = W * bead;
    canvas.height = H * bead;
    canvas.style.width = W * CELL + "px";
    canvas.style.height = H * CELL + "px";
    low.width = W;
    low.height = H;
    const old = plate;
    full = size.w > 0.94 && size.h > 0.94;
    const pw = full ? W : Math.round(clamp(W * size.w, 60, W - 8));
    const ph = full ? H : Math.round(clamp(H * size.h, 40, H - 14));
    plate = {
      w: pw, h: ph,
      x: Math.round((W - pw) / 2),
      y: Math.round((H - ph) * 0.42),
      r: full ? 0 : Math.round(26 / CELL),
    };
    root.classList.toggle("kd-full", full);
    root.classList.toggle("kd-living", living());
    PAD = living() ? 26 : 0;
    // the far water: coarse on purpose, the browser smooths it when scaling up
    const fh = Math.max(40, Math.round(176 * h / w));
    if (far.width !== 176 || far.height !== fh) {
      far.width = 176;
      far.height = fh;
      farImg = fg.createImageData(176, fh);
    }
    beat = 0;
    if (old && liz.nodes.length) {
      liz.refit(old);
    }
    Object.assign(glass.style, {
      left: plate.x * CELL + "px", top: plate.y * CELL + "px",
      width: pw * CELL + "px", height: ph * CELL + "px",
    });
    caption.style.top = (plate.y + ph) * CELL + 20 + "px";
    caption.hidden = (plate.y + ph) * CELL > h - 110;
    const aw = pw + PAD * 2, ah = ph + PAD * 2;
    world.width = aw;
    world.height = ah;
    water = wg.createImageData(aw, ah);
    shore = new Float32Array(aw * ah);
    grain = new Float32Array(aw * ah);
    light = new Float32Array(aw * ah);
    mask = new Float32Array(aw * ah);
    skin = document.createElement("canvas");
    skin.width = aw;
    skin.height = ah;
    sg = skin.getContext("2d", { willReadFrequently: true });
    skinImg = sg.createImageData(aw, ah);
    for (let j = 0; j < ah; j++) {
      for (let q = 0; q < aw; q++) {
        const i = j * aw + q, x = q - PAD, y = j - PAD;
        const u = x / pw, v = y / ph;
        // sand bank: bottom left, curling up the side
        const line = 0.60 + 0.42 * u + 0.05 * sin(u * 9) + 0.10 * (noise(x / 14, y / 60) - 0.5) + max(0, u - 0.9) * 1.2;
        shore[i] = (v - line) * ph;
        grain[i] = noise(x / 2.2, y / 2.2) * 0.5 + hash(x, y) * 0.5;
        light[i] = exp(-((u - 0.44) ** 2 / 0.075 + (v - 0.30) ** 2 / 0.10));
      }
    }
    makeBeads();
    if (mode === "grey") {
      makeDots();
    }
    if (!liz.nodes.length) {
      liz.init();
    }
  }

  // Round beads: a tile that keeps a soft disc of each cell and drops the rest.
  function makeBeads() {
    const s = Math.round(CELL * k);
    const c = document.createElement("canvas");
    c.width = c.height = s;
    const x = c.getContext("2d");
    const d = x.createImageData(s, s);
    for (let i = 0; i < s; i++) {
      for (let j = 0; j < s; j++) {
        const r = hypot(i + 0.5 - s / 2, j + 0.5 - s / 2) / (s / 2);
        d.data[(i * s + j) * 4 + 3] = 255 * clamp((1.06 - r) * (s / 2) * 0.9, 0, 1);
      }
    }
    x.putImageData(d, 0, 0);
    beads = { s, pattern: out.createPattern(c, "repeat") };
  }

  // Greyscale: a fixed scatter of points, each with its own brightness threshold.
  function makeDots() {
    const step = max(CELL * 0.56, Math.sqrt(plate.w * plate.h * CELL * CELL / 40000));
    const pts = [];
    for (let y = 0, row = 0; y < innerHeight; y += step * 0.87, row++) {
      for (let x = (row % 2) * step * 0.5; x < innerWidth; x += step) {
        const px = x + (random() - 0.5) * step * 0.55;
        const py = y + (random() - 0.5) * step * 0.55;
        const cx = floor(px / CELL), cy = floor(py / CELL);
        if (cx >= 0 && cy >= 0 && cx < W && cy < H) {
          pts.push(px * k, py * k, cy * W + cx, 0.03 + random() * 0.85);
        }
      }
    }
    dots = new Float32Array(pts);
  }

  // Everything outside the pane: soft pools of light drifting on dark water.
  function paintFar() {
    const { width: w, height: h } = far;
    const d = farImg.data, grey = mode === "grey";
    const [base, glow, hot] = grey
      ? dark ? [[11, 12, 12], [44, 46, 46], [92, 95, 94]] : [[226, 227, 227], [244, 245, 245], [255, 255, 255]]
      : dark ? [[5, 13, 17], [13, 58, 61], [58, 138, 128]] : [[166, 210, 216], [203, 232, 233], [250, 255, 255]];
    const sx = W / w, sy = H / h, hw = plate.w / 2, hh = plate.h / 2, mx = plate.x + hw, my = plate.y + hh;
    const [kin, much, reach] = grey ? [base, 0, 1] : dark ? [[10, 48, 52], 0.55, 30] : [[96, 180, 185], 0.90, 50];
    for (let y = 0, i = 0; y < h; y++) {
      const v = (y * sy - plate.y) * 0.040, vy = y / h;
      const s1 = 1.6 * wavy(v * 1.3 - t * 0.30), s2 = v * 1.9 - t * 0.34;
      // the pond's color thins out toward the toolbar
      const top = clamp(y * sy / (plate.y + plate.h * 0.6), 0, 1), thin = much * top * top * (3 - 2 * top);
      for (let x = 0; x < w; x++, i += 4) {
        const u = (x * sx - plate.x) * 0.040, vx = x / w;
        const a = wavy(u * 1.7 + t * 0.40 + s1);
        const b = wavy(s2 + 1.5 * wavy(u * 1.1 + t * 0.34));
        const c = wavy((u + v) * 1.2 + a * 1.3 + t * 0.25);
        let k = 1 - abs(a + b + c) / 3;
        k = k * k * (3 - 2 * k);
        // light pools in the upper middle and falls off to the corners
        const pool = exp(-((vx - 0.46) ** 2 / 0.16 + (vy - 0.34) ** 2 / 0.20));
        const m = clamp(0.10 + 0.62 * pool + k * (0.08 + 0.32 * pool), 0, 1);
        const q = k * k * k * (0.02 + 0.20 * pool);
        const n = hash(x, y) * 1.6 - 0.8;
        // the pond's color bleeds out into the page, a bit unevenly
        const away = hypot(max(0, abs(x * sx - mx) - hw + 6), max(0, abs(y * sy - my) - hh + 6)) * (1 - 0.45 * k);
        const near = thin * exp(-((away / reach) ** 1.5)), f = q * (1 - near * 0.6);
        d[i] = mix(mix(mix(base[0], glow[0], m), kin[0], near), hot[0], f) + n;
        d[i + 1] = mix(mix(mix(base[1], glow[1], m), kin[1], near), hot[1], f) + n;
        d[i + 2] = mix(mix(mix(base[2], glow[2], m), kin[2], near), hot[2], f) + n;
        d[i + 3] = 255;
      }
    }
    fg.putImageData(farImg, 0, 0);
  }

  const palette = () =>
    dark
      ? { deep: [6, 27, 31], mid: [17, 78, 78], hi: [206, 255, 238], sand: [176, 142, 96], wet: [70, 62, 48],
          leaf: ["#1d5a3a", "#2f8a4c", "#7cc45a"], rock: ["#28323a", "#46545c", "#76868c"], petal: "#ff8a62", heart: "#ffd76a" }
      : { deep: [40, 136, 146], mid: [98, 194, 190], hi: [255, 255, 255], sand: [232, 208, 160], wet: [184, 164, 124],
          leaf: ["#2b7d4a", "#44a65a", "#a3d871"], rock: ["#6d7d84", "#93a3a8", "#c3cfd1"], petal: "#ff7a55", heart: "#ffd34d" };

  function splash(x, y, s = 1) {
    ripples.push({ x: x - plate.x, y: y - plate.y, age: 0, s });
    if (ripples.length > 12) {
      ripples.shift();
    }
  }
  const inPlate = (x, y) => x > plate.x && y > plate.y && x < plate.x + plate.w && y < plate.y + plate.h;
  const wet = (x, y) =>
    inPlate(x, y) && shore[(floor(y - plate.y) + PAD) * (plate.w + PAD * 2) + floor(x - plate.x) + PAD] < -1;

  // How far each bead near the rim is from the water's edge (inside is negative).
  // The rim drifts on slow noise, and reaches out to hold on to the lizard.
  function shapeEdge(live) {
    const { w, h } = plate, aw = w + PAD * 2, ah = h + PAD * 2, R = min(w, h) * 0.30;
    const body = [];
    for (let i = 1; i < N - 2; i += 3) {
      const n = liz.nodes[i], x = n.x - plate.x, y = n.y - plate.y;
      // water clings while it's close, and lets go as the lizard walks off
      const gone = max(0, -x, x - w, -y, y - h);
      const cling = widthAt(i / (N - 1)) * liz.len + 6.5 - gone * 0.42;
      if (cling > 0 && x > -PAD - 12 && y > -PAD - 12 && x < w + PAD + 12 && y < h + PAD + 12) {
        body.push(x, y, cling);
      }
    }
    for (let j = 0, i = 0; j < ah; j++) {
      const y = j - PAD, qy = abs(y - h / 2) - h / 2 + R;
      for (let q = 0; q < aw; q++, i++) {
        const x = q - PAD, qx = abs(x - w / 2) - w / 2 + R;
        let d = hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - R;
        if (d < -19) {
          mask[i] = d;
          continue;
        }
        // three scales of drift, so it never repeats the same outline
        d += 3.9 * wavy(x * 0.043 + drift[0] + 1.7 * wavy(y * 0.047 + drift[1]))
          + 2.7 * wavy(y * 0.071 + drift[2] + 1.9 * wavy(x * 0.033 + drift[3]))
          + 1.1 * wavy(x * 0.19 + drift[4] * 2 + 2 * wavy(y * 0.16 + drift[5]));
        for (const r of live) {
          const e = hypot(x - r.x, y - r.y) - r.rad;
          if (e * e < r.wide * 5) {
            d -= wavy(e * 0.7) * exp(-e * e / r.wide) * r.a * 3.4;
          }
        }
        for (let b = 0; b < body.length; b += 3) {
          const e = hypot(x - body[b], y - body[b + 1]) - body[b + 2];
          if (e < d + 9) {
            const u = clamp(0.5 + (d - e) / 18, 0, 1);
            d = mix(d, e, u) - 9 * u * (1 - u);
          }
        }
        mask[i] = d;
      }
    }
  }

  function paintWater(p) {
    const w = plate.w + PAD * 2, h = plate.h + PAD * 2;
    const d = water.data;
    const grey = mode === "grey";
    const wave = ripples.map(r => ({ x: r.x, y: r.y, rad: r.age * 13, a: r.s * exp(-r.age * 0.62), wide: 26 + r.age * 26 }));
    if (PAD && (beat % 2 === 0 || beat < 3 || paused)) {
      shapeEdge(wave);
      trim();
    }
    const live = PAD ? wave.map(r => ({ ...r, x: r.x + PAD, y: r.y + PAD })) : wave;
    // Every other row each frame, taking turns. Water this slow hides it, but a
    // living edge would show it as a comb.
    const skip = !PAD && !paused && beat > 2 ? 2 : 1;
    for (let y = skip > 1 ? beat & 1 : 0; y < h; y += skip) {
      let i = y * w;
      const v = (y - PAD) * 0.062;
      const s1 = 1.6 * wavy(v * 1.3 - t * 0.44), s2 = v * 1.9 - t * 0.5;
      for (let x = 0; x < w; x++, i++) {
        const o = i * 4;
        const rim = PAD ? mask[i] : -99;
        if (rim > 3) {
          d[o + 3] = 0;
          continue;
        }
        const sh = shore[i];
        let ring = 0;
        if (sh < 3) {
          for (const r of live) {
            const q = hypot(x - r.x, y - r.y) - r.rad;
            const k = q * q;
            if (k < r.wide * 5) {
              ring += wavy(q * 0.95) * exp(-k / r.wide) * r.a;
            }
          }
        }
        let R, G, B;
        if (sh > 0 && !grey) {
          const foam = clamp(1 - abs(sh - 1.2 - 1.1 * wavy(t * 0.8 + x * 0.09)) / 1.1, 0, 1);
          const dry = clamp(sh / 7, 0, 1);
          const n = 0.68 + grain[i] * 0.52 + 0.10 * wavy(sh * 0.9 + x * 0.05);
          R = mix(p.wet[0], p.sand[0], dry) * n + foam * 150;
          G = mix(p.wet[1], p.sand[1], dry) * n + foam * 160;
          B = mix(p.wet[2], p.sand[2], dry) * n + foam * 150;
        } else {
          const u = (x - PAD) * 0.062;
          const a = wavy(u * 1.7 + t * 0.6 + s1);
          const b = wavy(s2 + 1.5 * wavy(u * 1.1 + t * 0.5));
          const c = wavy((u + v) * 1.2 + a * 1.3 + t * 0.36);
          let k = 1 - abs(a + b + c) / 3;
          k *= k; k *= k; k = k * k * k;
          // a finer web of light on top of the broad one
          const a2 = wavy(u * 3.9 - t * 0.7 + 1.7 * wavy(v * 3.1 + t * 0.6)), b2 = wavy(v * 4.3 + t * 0.8 + 1.6 * wavy(u * 2.7 - t * 0.5));
          let k2 = 1 - abs(a2 + b2) / 2;
          k2 *= k2; k2 *= k2; k2 *= k2;
          const lit = light[i];
          let glow = k * (0.05 + 0.80 * lit) + k2 * (0.03 + 0.62 * lit * lit) + max(0, ring) * 0.75;
          const body = clamp(0.22 + 0.62 * lit + ring * 0.35 + clamp((sh + 9) / 9, 0, 1) * 0.35, 0, 1.1);
          if (grey) {
            // interference rings carry the greyscale picture
            const w1 = wavy(hypot(x - w * 0.40, y - h * 0.34) * 0.62 - t * 2.1);
            const w2 = wavy(hypot(x - w * 0.80, y - h * 0.30) * 0.62 - t * 2.1);
            const z = clamp(0.5 + 0.27 * (w1 + w2) + ring * 0.5, 0, 1);
            const ex = min(x, w - 1 - x) / (w * 0.07), ey = min(y, h - 1 - y) / (h * 0.11);
            const fade = clamp(min(ex, 1) * min(ey, 1), 0, 1);
            R = G = B = (172 * z * Math.sqrt(z) + 8) * fade * (3 - 2 * fade);
          } else {
            glow = min(glow, 1);
            R = mix(mix(p.deep[0], p.mid[0], body), p.hi[0], glow);
            G = mix(mix(p.deep[1], p.mid[1], body), p.hi[1], glow);
            B = mix(mix(p.deep[2], p.mid[2], body), p.hi[2], glow);
          }
        }
        let A = 255;
        if (rim > -6) {
          // the lip of the water catches the light, then breaks into droplets
          const lip = exp(-((rim + 1.4) ** 2) / 1.5) * (dark ? 0.50 : 0.62);
          R = mix(R, p.hi[0], lip); G = mix(G, p.hi[1], lip); B = mix(B, p.hi[2], lip);
          A = 255 * clamp((0.5 + grain[i] * 0.9 - rim) / 1.8, 0, 1);
        }
        d[o] = R; d[o + 1] = G; d[o + 2] = B; d[o + 3] = A;
      }
    }
    wg.putImageData(water, 0, 0);
  }

  // ---- Plants and rocks ----------------------------------------------------

  function rock(x, y, rx, ry, p) {
    wg.fillStyle = "rgb(0 0 0 / .35)";
    wg.beginPath(); wg.ellipse(x + 1.5, y + 2, rx * 1.05, ry, 0, 0, TAU); wg.fill();
    p.rock.forEach((c, i) => {
      const k = 1 - i * 0.30;
      wg.fillStyle = c;
      wg.beginPath(); wg.ellipse(x - i * rx * 0.13, y - i * ry * 0.20, rx * k, ry * k, -0.15, 0, TAU); wg.fill();
    });
  }
  function frond(x, y, ang, len, bend, p, seed) {
    const sway = sin(t * 0.7 + seed) * 0.05;
    const a = ang + sway;
    const pt = s => {
      const th = a + bend * s;
      return [x + cos(th) * len * s, y + sin(th) * len * s, th + bend * s];
    };
    for (let pass = 0; pass < 2; pass++) {
      wg.lineWidth = pass ? 0.7 : 1.35;
      wg.strokeStyle = pass ? p.leaf[2] : p.leaf[seed % 2 | 0];
      wg.beginPath();
      for (let s = 0.12; s < 1; s += 3.7 / len) {
        const [px, py, th] = pt(s);
        const l = len * 0.36 * sin(Math.PI * clamp(s * 0.92 + 0.08, 0, 1)) + 1;
        for (const side of [-1, 1]) {
          const la = th + side * (0.92 - s * 0.45);
          const k = pass ? 0.45 : 1;
          wg.moveTo(px, py);
          wg.lineTo(px + cos(la) * l * k, py + sin(la) * l * k);
        }
      }
      wg.stroke();
    }
    wg.strokeStyle = p.leaf[2];
    wg.lineWidth = 0.9;
    wg.beginPath();
    for (let s = 0; s <= 1; s += 0.1) {
      const [px, py] = pt(s);
      s ? wg.lineTo(px, py) : wg.moveTo(px, py);
    }
    wg.stroke();
  }
  function broadleaf(x, y, ang, len, p, seed) {
    const a = ang + sin(t * 0.55 + seed) * 0.04;
    wg.save();
    wg.translate(x, y);
    wg.rotate(a);
    wg.fillStyle = "rgb(0 0 0 / .30)";
    leafShape(len, 1.5);
    wg.fillStyle = p.leaf[seed % 2 | 0];
    leafShape(len, 0);
    wg.strokeStyle = p.leaf[2];
    wg.lineWidth = 0.8;
    wg.beginPath();
    wg.moveTo(0, 0); wg.lineTo(len * 0.94, 0);
    for (let s = 0.2; s < 0.9; s += 0.17) {
      for (const k of [-1, 1]) {
        wg.moveTo(len * s, 0);
        wg.lineTo(len * (s + 0.13), k * len * 0.30 * sin(Math.PI * (s + 0.05)));
      }
    }
    wg.stroke();
    wg.restore();
  }
  function leafShape(len, off) {
    wg.beginPath();
    wg.moveTo(off, off);
    wg.bezierCurveTo(len * 0.25, -len * 0.48 + off, len * 0.75, -len * 0.36 + off, len + off, off);
    wg.bezierCurveTo(len * 0.75, len * 0.36 + off, len * 0.25, len * 0.48 + off, off, off);
    wg.fill();
  }
  function flower(x, y, r, p) {
    for (let i = 0; i < 5; i++) {
      const a = i * TAU / 5 + 0.3 + sin(t * 0.5) * 0.05;
      wg.fillStyle = p.petal;
      wg.beginPath(); wg.ellipse(x + cos(a) * r * 0.62, y + sin(a) * r * 0.62, r * 0.62, r * 0.36, a, 0, TAU); wg.fill();
    }
    wg.fillStyle = p.heart;
    wg.beginPath(); wg.arc(x, y, r * 0.30, 0, TAU); wg.fill();
  }

  function underPlants(p) {
    const { w, h } = plate;
    rock(w * 0.76, h * 0.70, w * 0.050, h * 0.055, p);
    rock(w * 0.83, h * 0.76, w * 0.034, h * 0.042, p);
    rock(w * 0.10, h * 0.42, w * 0.028, h * 0.036, p);
  }
  function overPlants(p) {
    const { w, h } = plate;
    const L = min(w * 0.30, h * 0.52);
    frond(w * 1.02, h * -0.04, 2.55, L * 1.15, 0.35, p, 1);
    frond(w * 1.02, h * 0.00, 2.05, L * 1.05, 0.25, p, 2);
    frond(w * 0.94, h * -0.06, 2.95, L * 1.05, -0.35, p, 3);
    frond(w * 1.03, h * 0.14, 2.75, L * 0.85, -0.3, p, 4);
    frond(w * -0.02, h * -0.04, 0.75, L * 0.85, 0.3, p, 5);
    frond(w * -0.03, h * 0.04, 1.15, L * 0.7, 0.2, p, 6);
    broadleaf(w * -0.01, h * 1.02, -0.62, L * 0.62, p, 1);
    broadleaf(w * -0.02, h * 0.90, -0.15, L * 0.46, p, 2);
    broadleaf(w * 0.09, h * 1.05, -1.25, L * 0.46, p, 4);
    broadleaf(w * 1.01, h * 1.03, -2.4, L * 0.56, p, 3);
    broadleaf(w * 1.02, h * 0.90, -2.9, L * 0.40, p, 6);
    flower(w * 0.055, h * 0.86, L * 0.075, p);
    flower(w * 0.945, h * 0.93, L * 0.065, p);
  }

  // ---- The komodo ----------------------------------------------------------

  // Proportions of an adult Varanus komodoensis seen from above, as shares of
  // its full length: heavy trunk, thick folded neck, tail about half of it.
  const N = 42;
  const SKULL = 0.105;
  const SHAPE = [[0, .006], [SKULL, .029], [.135, .032], [.17, .034], [.205, .041], [.25, .050], [.31, .056], [.38, .059],
    [.44, .055], [.49, .045], [.53, .037], [.58, .031], [.66, .024], [.76, .0165], [.87, .0095], [.95, .005], [1, .001]];
  const widthAt = s => {
    for (let i = 1; i < SHAPE.length; i++) {
      if (s <= SHAPE[i][0]) {
        const [a, x] = SHAPE[i - 1], [b, y] = SHAPE[i];
        return mix(x, y, (s - a) / (b - a));
      }
    }
    return 0;
  };
  const liz = {
    nodes: [], legs: [], head: 0, speed: 0, goal: null, rest: 0, tongue: 0, gait: 0, len: 80,
    init() {
      this.len = clamp(plate.w * 0.62, 50, 184);
      const x = plate.x + plate.w * 0.62, y = plate.y + plate.h * 0.40;
      this.head = Math.PI * 0.94;
      this.nodes = Array.from({ length: N }, (_, i) => {
        const s = i / (N - 1) * this.len;
        return { x: x + s * 0.97, y: y + 9 * sin(s / this.len * 4.4) + s * 0.10 };
      });
      this.legs = [[9, 1, 0], [9, -1, 1], [20, 1, 1], [20, -1, 0]].map(([n, side, phase]) =>
        ({ n, side, phase, x: 0, y: 0, fx: 0, fy: 0, tx: 0, ty: 0, k: 1 }));
      for (const l of this.legs) {
        const q = this.place(l, 0.1);
        Object.assign(l, { x: q.x, y: q.y });
      }
      this.pick();
      for (let i = 0; i < 40; i++) {
        this.step(1 / 30);
      }
    },
    dir(n) {
      const a = this.nodes[max(0, n - 1)], b = this.nodes[min(N - 1, n + 1)];
      const d = hypot(a.x - b.x, a.y - b.y) || 1;
      return { x: (a.x - b.x) / d, y: (a.y - b.y) / d };
    },
    place(l, ahead) {
      const p = this.nodes[l.n], d = this.dir(l.n), L = this.len;
      const reach = L * (l.n < 12 ? 0.100 : 0.106);
      return { x: p.x - d.y * l.side * reach + d.x * L * ahead, y: p.y + d.x * l.side * reach + d.y * L * ahead };
    },
    // keep walking when the pond changes size, instead of starting over
    refit(old) {
      const len = clamp(plate.w * 0.62, 50, 184), s = len / this.len;
      const ox = old.x + old.w / 2, oy = old.y + old.h / 2, nx = plate.x + plate.w / 2, ny = plate.y + plate.h / 2;
      const kx = plate.w / old.w, ky = plate.h / old.h, h = this.nodes[13];
      // the shoulders keep their place in the pond, the body scales around them
      const hx = h.x, hy = h.y, tx = nx + (hx - ox) * kx, ty = ny + (hy - oy) * ky;
      const move = p => { p.x = tx + (p.x - hx) * s; p.y = ty + (p.y - hy) * s; };
      this.nodes.map(p => p).forEach(p => p !== h && move(p));
      h.x = tx; h.y = ty;
      for (const l of this.legs) {
        move(l);
        l.fx = tx + (l.fx - hx) * s;
        l.fy = ty + (l.fy - hy) * s;
      }
      this.goal = { x: nx + (this.goal.x - ox) * kx, y: ny + (this.goal.y - oy) * ky };
      this.len = len;
    },
    pick() {
      // mostly around the pond, with walks out over the edge and back
      const out = !full && random() < 0.34;
      const m = 12;
      if (out) {
        const side = random() < 0.5;
        this.goal = {
          x: side ? mix(m, plate.x * 0.7 + m, random()) : mix(W - m, plate.x + plate.w + plate.x * 0.35, random()),
          y: mix(H * 0.18, H * 0.80, random()),
        };
      } else {
        this.goal = { x: plate.x + plate.w * mix(0.16, 0.84, random()), y: plate.y + plate.h * mix(0.20, 0.78, random()) };
      }
      this.age = 0;
    },
    call(x, y) {
      this.goal = { x: clamp(x, 6, W - 6), y: clamp(y, 6, H - 6) };
      this.rest = 0;
      this.age = 0;
    },
    step(dt) {
      const h = this.nodes[0], L = this.len;
      this.age += dt;
      const dx = this.goal.x - h.x, dy = this.goal.y - h.y;
      if (this.rest > 0) {
        this.rest -= dt;
        if (this.rest <= 0) {
          this.pick();
        }
      } else if (hypot(dx, dy) < L * 0.10 || this.age > 34) {
        this.rest = 1.2 + random() * 3.2;
      }
      const want = this.rest > 0 ? 0 : L * 0.125;
      this.speed += (want - this.speed) * min(1, dt * 2.4);
      const move = this.speed / (L * 0.125);
      this.gait += dt * 3.0 * move;
      if (this.rest <= 0) {
        let e = atan2(dy, dx) - this.head;
        e = atan2(sin(e), cos(e));
        this.head += clamp(e, -1, 1) * dt * 0.62;
      }
      const a = this.head + sin(this.gait) * 0.34 * move + sin(t * 0.7) * 0.05;
      h.x += cos(a) * this.speed * dt;
      h.y += sin(a) * this.speed * dt;
      // the body follows, and can't fold tighter than a real spine
      const seg = L / (N - 1);
      let pa = atan2(-sin(a), -cos(a));
      for (let i = 1; i < N; i++) {
        const p = this.nodes[i - 1], q = this.nodes[i];
        let ang = atan2(q.y - p.y, q.x - p.x);
        let d = atan2(sin(ang - pa), cos(ang - pa));
        const lim = i < 5 ? 0.03 : i < 9 ? 0.115 : i < 21 ? 0.075 : 0.15;
        d = clamp(d, -lim, lim);
        ang = pa + d;
        q.x = p.x + cos(ang) * seg;
        q.y = p.y + sin(ang) * seg;
        pa = ang;
      }
      for (const l of this.legs) {
        const r = this.place(l, 0);
        if (l.k < 1) {
          l.k = min(1, l.k + dt / 0.32);
          // aim where the foot belongs now, not where it was when it lifted
          const n = this.place(l, 0.046 * move);
          const e = l.k * l.k * (3 - 2 * l.k);
          l.x = mix(l.fx, n.x, e);
          l.y = mix(l.fy, n.y, e);
          if (l.k === 1 && wet(l.x, l.y)) {
            splash(l.x, l.y, 0.42);
          }
        } else {
          const off = hypot(l.x - r.x, l.y - r.y);
          const busy = this.legs.some(m => m !== l && m.k < 1 && m.phase !== l.phase);
          if (off > L * 0.085 || (off > L * 0.046 && !busy)) {
            Object.assign(l, { fx: l.x, fy: l.y, k: 0 });
          }
        }
        // a leg only reaches so far
        const dx2 = l.x - r.x, dy2 = l.y - r.y, far = hypot(dx2, dy2), most = L * 0.075;
        if (far > most) {
          l.x = r.x + dx2 / far * most;
          l.y = r.y + dy2 / far * most;
        }
      }
      this.tongue -= dt;
      if (this.tongue < -(this.rest > 0 ? 1.1 : 3.6)) {
        this.tongue = 0.9;
      }
    },
    // the trunk and tail, starting inside the back of the skull
    outline(c, grow = 0) {
      const l = [], r = [];
      for (let i = 3; i < N; i++) {
        const p = this.nodes[i], d = this.dir(i), w = max(0, widthAt(i / (N - 1)) * this.len + grow);
        l.push([p.x - d.y * w, p.y + d.x * w]);
        r.push([p.x + d.y * w, p.y - d.x * w]);
      }
      const all = l.concat(r.reverse());
      c.beginPath();
      c.moveTo((all[0][0] + all.at(-1)[0]) / 2, (all[0][1] + all.at(-1)[1]) / 2);
      for (let i = 0; i < all.length - 1; i++) {
        c.quadraticCurveTo(all[i][0], all[i][1], (all[i][0] + all[i + 1][0]) / 2, (all[i][1] + all[i + 1][1]) / 2);
      }
      c.closePath();
    },
    // broad at the jaw, long and blunt at the snout
    skull(c, grow = 0) {
      const L = this.len, g1 = grow / L;
      const side = [[-0.012, .029], [.010, .0355], [.030, .0365], [.050, .0325], [.070, .0255], [.088, .0205], [.101, .0165], [.110, .0095]];
      c.beginPath();
      const pts = side.map(([x, y]) => [(x + (x > 0.09 ? g1 : 0)) * L, (y + g1) * L]);
      const all = pts.concat(pts.map(([x, y]) => [x, -y]).reverse());
      c.moveTo((all[0][0] + all.at(-1)[0]) / 2, (all[0][1] + all.at(-1)[1]) / 2);
      for (let i = 0; i < all.length - 1; i++) {
        c.quadraticCurveTo(all[i][0], all[i][1], (all[i][0] + all[i + 1][0]) / 2, (all[i][1] + all[i + 1][1]) / 2);
      }
      c.closePath();
    },
    inSkull(c, fn) {
      const base = this.nodes[4], nose = this.nodes[0];
      const a = atan2(nose.y - base.y, nose.x - base.x) + (this.rest > 0 ? sin(t * 1.3) * 0.10 : 0);
      c.save();
      c.translate(base.x, base.y);
      c.rotate(a);
      fn(a);
      c.restore();
    },
    limbs(c, colors, grow, claws) {
      const L = this.len;
      c.lineCap = "round";
      c.lineJoin = "round";
      for (const l of this.legs) {
        const p = this.nodes[l.n], d = this.dir(l.n), front = l.n < 12;
        const nx = -d.y * l.side, ny = d.x * l.side;
        const sx = p.x + nx * L * 0.026, sy = p.y + ny * L * 0.026;
        // sprawling gait: elbows point back, knees point forward
        const lift = l.k < 1 ? sin(l.k * Math.PI) * 0.02 : 0;
        const ex = p.x + nx * L * (0.080 + lift) + d.x * L * (front ? -0.030 : 0.034);
        const ey = p.y + ny * L * (0.080 + lift) + d.y * L * (front ? -0.030 : 0.034);
        const foot = atan2(d.y, d.x) + l.side * (front ? 0.30 : 0.55);
        const up = L * (front ? 0.037 : 0.044), lo = L * (front ? 0.029 : 0.032);
        if (claws) {
          for (let k = -2; k <= 2; k++) {
            const a = foot + k * 0.46;
            const x1 = l.x + cos(a) * L * 0.036, y1 = l.y + sin(a) * L * 0.036;
            c.strokeStyle = colors[0];
            c.lineWidth = max(0.9, L * 0.0095 + max(0, grow));
            c.beginPath(); c.moveTo(l.x, l.y); c.lineTo(x1, y1); c.stroke();
            c.strokeStyle = colors[1];
            c.lineWidth = max(0.7, L * 0.006);
            c.beginPath(); c.moveTo(x1, y1); c.lineTo(l.x + cos(a + l.side * 0.1) * L * 0.055, l.y + sin(a + l.side * 0.1) * L * 0.055); c.stroke();
          }
        }
        c.strokeStyle = colors[0];
        c.lineWidth = max(0.6, up + grow);
        c.beginPath(); c.moveTo(sx, sy); c.lineTo(ex, ey); c.stroke();
        c.lineWidth = max(0.6, lo + grow);
        c.beginPath(); c.moveTo(ex, ey); c.lineTo(l.x, l.y); c.stroke();
        c.fillStyle = colors[0];
        c.beginPath(); c.ellipse(l.x, l.y, max(0.5, L * 0.021 + grow / 2), max(0.5, L * 0.0165 + grow / 2), foot, 0, TAU); c.fill();
      }
    },
    draw(c) {
      const L = this.len;
      const grey = mode === "grey";
      // outline, shade, hide, light, shine, face
      const [ink, shade, hide, lit, shine, face] = grey
        ? ["#000000", "#858585", "#d6d6d6", "#f0f0f0", "#ffffff", "#f4f4f4"]
        : dark
          ? ["#0d0f0c", "#453f31", "#81775c", "#ada27f", "#e6dcb6", "#c2b27f"]
          : ["#15170f", "#40392a", "#7b6f52", "#a8997a", "#efe4c0", "#bfac78"];
      const mid = this.nodes[13];

      c.save();
      if (!PAD) {
        c.beginPath();
        c.roundRect(plate.x, plate.y, plate.w, plate.h, plate.r);
        c.clip();
      }
      if (grey) {
        // clear water around it, so it reads against the rings
        c.fillStyle = "#000";
        this.outline(c, 4.5); c.fill();
        this.limbs(c, ["#000", "#000"], 7, false);
        this.inSkull(c, () => { this.skull(c, 4.5); c.fill(); });
      } else if (inPlate(mid.x, mid.y) || inPlate(this.nodes[0].x, this.nodes[0].y) || inPlate(this.nodes[30].x, this.nodes[30].y)) {
        c.translate(L * 0.018, L * 0.028);
        c.fillStyle = "rgb(0 0 0 / .46)";
        this.outline(c, 0.5); c.fill();
        this.limbs(c, ["rgb(0 0 0 / .30)", "transparent"], 0.5, false);
        this.inSkull(c, () => { this.skull(c, 0.4); c.fill(); });
      }
      c.restore();

      // light falls from the upper left
      const lx = -0.55, ly = -0.83;

      this.limbs(c, [ink, ink], 1.5, true);
      this.limbs(c, [shade, grey ? "#ffffff" : ink], 0, true);
      c.save();
      c.translate(lx * L * 0.005, ly * L * 0.005);
      this.limbs(c, [hide, grey ? shine : dark ? shine : ink], -L * 0.012, true);
      c.translate(lx * L * 0.004, ly * L * 0.004);
      c.globalAlpha = 0.8;
      this.limbs(c, [lit, lit], -L * 0.024, false);
      c.restore();

      // trunk and tail, rounded with layered light
      this.outline(c, 1.1);
      c.fillStyle = ink;
      c.fill();
      this.outline(c, -0.1);
      c.fillStyle = shade;
      c.fill();
      c.save();
      this.outline(c, -0.1);
      c.clip();
      c.lineCap = "round";
      for (const [k, off, col, alpha] of [[0.84, 0.10, hide, 1], [0.58, 0.20, lit, 0.55], [0.34, 0.30, lit, 0.75], [0.15, 0.36, shine, 0.6]]) {
        c.strokeStyle = col;
        c.globalAlpha = alpha;
        for (let i = 3; i < N - 1; i++) {
          const p = this.nodes[i], q = this.nodes[i + 1], w = widthAt((i + 0.5) / (N - 1)) * L;
          c.lineWidth = max(0.4, w * 2 * k);
          c.beginPath();
          c.moveTo(p.x + lx * w * off, p.y + ly * w * off);
          c.lineTo(q.x + lx * w * off, q.y + ly * w * off);
          c.stroke();
        }
      }
      // pebbled hide: staggered rows that stay fixed to the skin
      for (let i = 9, row = 0; i < N - 5; i += 0.72, row++) {
        const n = floor(i), u = i - n, a = this.nodes[n], b = this.nodes[n + 1], d = this.dir(n);
        const x = mix(a.x, b.x, u), y = mix(a.y, b.y, u), w = widthAt(i / (N - 1)) * L;
        const count = w > 4 ? 3 : w > 2 ? 2 : 1;
        for (let k = -count; k <= count; k++) {
          const o = (k + (row % 2) * 0.5) / (count + 0.5) * w * 0.94;
          const h = hash(row, k + 9);
          c.fillStyle = h > 0.5 ? shade : shine;
          c.globalAlpha = grey ? 0.32 : 0.16 + h * 0.20;
          c.beginPath();
          c.arc(x - d.y * o, y + d.x * o, max(0.45, L * 0.0058), 0, TAU);
          c.fill();
        }
      }
      // loose folds: around the neck, then behind the shoulders and before the hips
      const fold = (s, bow, alpha, from, to) => {
        const f = s * (N - 1), n = floor(f), a = this.nodes[n], b = this.nodes[n + 1], d = this.dir(n), u = f - n;
        const x = mix(a.x, b.x, u), y = mix(a.y, b.y, u), w = widthAt(s) * L * 1.04;
        const at = (o, e) => [x - d.y * o * w + d.x * e * L, y + d.x * o * w + d.y * e * L];
        for (const [col, shift, al] of [[ink, 0, alpha], [shine, -0.0095, alpha * 0.55]]) {
          c.strokeStyle = col;
          c.globalAlpha = al;
          c.lineWidth = max(0.7, L * 0.0065);
          c.beginPath();
          c.moveTo(...at(from, shift));
          c.quadraticCurveTo(...at((from + to) / 2, bow + shift), ...at(to, shift));
          c.stroke();
        }
      };
      for (const [q, bow] of [[.128, -.010], [.149, -.013], [.170, -.015], [.191, -.016]]) {
        fold(q, bow, 0.78, -1, 1);
      }
      for (const side of [-1, 1]) {
        fold(.272, .010, 0.42, side, side * 0.42);
        fold(.302, .010, 0.34, side, side * 0.52);
        fold(.350, .008, 0.26, side, side * 0.60);
        fold(.432, -.010, 0.36, side, side * 0.50);
        fold(.462, -.010, 0.40, side, side * 0.42);
      }
      c.restore();
      c.globalAlpha = 1;

      // the long yellow forked tongue, under the snout
      if (this.tongue > 0) {
        this.inSkull(c, () => {
          const k = sin(this.tongue / 0.9 * Math.PI) * L * 0.115;
          const wag = sin(this.tongue * 19) * 0.20;
          const x0 = L * 0.104, mx = x0 + cos(wag) * k * 0.52, my = sin(wag) * k * 0.52;
          c.strokeStyle = grey ? "#ffffff" : "#ffd257";
          c.lineCap = "round";
          c.lineWidth = max(0.9, L * 0.0085);
          c.beginPath();
          c.moveTo(x0, 0); c.lineTo(mx, my);
          for (const f of [-1, 1]) {
            c.moveTo(mx, my);
            c.quadraticCurveTo(mx + cos(wag + f * 0.25) * k * 0.28, my + sin(wag + f * 0.25) * k * 0.28,
              mx + cos(wag + f * 0.48) * k * 0.52, my + sin(wag + f * 0.48) * k * 0.52);
          }
          c.stroke();
        });
      }

      this.inSkull(c, a => {
        this.skull(c, 1.1); c.fillStyle = ink; c.fill();
        this.skull(c, -0.1); c.fillStyle = shade; c.fill();
        c.save();
        this.skull(c, -0.1); c.clip();
        // light direction in the head's own frame
        const hx = lx * cos(a) + ly * sin(a), hy = -lx * sin(a) + ly * cos(a);
        for (const [grow, off, col, alpha] of [[-0.009, .003, face, 1], [-0.018, .007, lit, .75], [-0.026, .010, shine, .55]]) {
          c.save();
          c.translate(hx * off * L, hy * off * L);
          c.globalAlpha = alpha;
          c.fillStyle = col;
          this.skull(c, grow * L); c.fill();
          c.restore();
        }
        c.strokeStyle = ink;
        c.lineWidth = max(0.7, L * 0.0055);
        for (const f of [-1, 1]) {
          // brow ridge, ear, nostril
          c.globalAlpha = 0.55;
          c.beginPath(); c.moveTo(L * .038, f * L * .0185); c.quadraticCurveTo(L * .060, f * L * .0165, L * .092, f * L * .0095); c.stroke();
          c.fillStyle = ink;
          c.globalAlpha = 0.7;
          c.beginPath(); c.ellipse(L * .010, f * L * .0265, L * .0055, L * .0042, 0, 0, TAU); c.fill();
          c.beginPath(); c.arc(L * .098, f * L * .0095, max(0.45, L * .0036), 0, TAU); c.fill();
        }
        c.restore();
        c.globalAlpha = 1;
        for (const f of [-1, 1]) {
          c.fillStyle = "#050606";
          c.beginPath(); c.ellipse(L * .056, f * L * .0232, max(1.1, L * .0098), max(0.9, L * .0072), f * 0.25, 0, TAU); c.fill();
          c.fillStyle = grey ? "#ffffff" : "#ffe9b0";
          c.beginPath(); c.arc(L * .059, f * L * .0238, max(0.42, L * .0032), 0, TAU); c.fill();
        }
      });
    },
  };

  // ---- Drawing -------------------------------------------------------------

  // Everything in the pond shares one ragged outline.
  function trim() {
    const a = skinImg.data, [r, g2, b] = dark ? [4, 15, 18] : [58, 132, 140];
    for (let i = 0, o = 0; i < mask.length; i++, o += 4) {
      a[o] = r; a[o + 1] = g2; a[o + 2] = b;
      a[o + 3] = 255 * clamp(0.9 - mask[i] * 0.7, 0, 1);
    }
    sg.putImageData(skinImg, 0, 0);
  }

  function draw() {
    if (!W) {
      return;
    }
    const p = palette();
    beat++;
    if (!full && (beat % 3 == 1 || paused || beat < 4)) {
      paintFar();
    }
    paintWater(p);
    if (mode === "color") {
      wg.save();
      wg.translate(PAD, PAD);
      underPlants(p);
      wg.restore();
    }
    g.clearRect(0, 0, W, H);
    const clip = () => {
      g.save();
      if (PAD) {
        return;
      }
      g.beginPath();
      g.roundRect(plate.x, plate.y, plate.w, plate.h, plate.r);
      g.clip();
    };
    clip();
    g.drawImage(world, plate.x - PAD, plate.y - PAD);
    g.restore();
    liz.draw(g);
    if (mode === "color") {
      // leaves hang over the lizard, so they get their own pass
      wg.clearRect(0, 0, world.width, world.height);
      wg.save();
      wg.translate(PAD, PAD);
      overPlants(p);
      wg.restore();
      if (PAD) {
        wg.globalCompositeOperation = "destination-in";
        wg.drawImage(skin, 0, 0);
        wg.globalCompositeOperation = "source-over";
      }
      clip();
      g.drawImage(world, plate.x - PAD, plate.y - PAD);
      g.restore();
    }

    out.setTransform(1, 0, 0, 1, 0, 0);
    out.globalCompositeOperation = "source-over";
    out.clearRect(0, 0, canvas.width, canvas.height);
    if (mode === "color") {
      const s = beads.s;
      out.imageSmoothingEnabled = false;
      out.drawImage(low, 0, 0, W * s, H * s);
      out.globalCompositeOperation = "destination-in";
      out.fillStyle = beads.pattern;
      out.fillRect(0, 0, canvas.width, canvas.height);
      // the grout between the beads
      out.globalCompositeOperation = "destination-over";
      if (PAD) {
        out.imageSmoothingEnabled = true;
        out.globalAlpha = 0.92;
        out.drawImage(skin, (plate.x - PAD) * s, (plate.y - PAD) * s, world.width * s, world.height * s);
        out.globalAlpha = 1;
      } else {
        out.fillStyle = dark ? "#040d0f" : "#2b7078";
        out.beginPath();
        out.roundRect(plate.x * s, plate.y * s, plate.w * s, plate.h * s, full ? 0 : 26 * k);
        out.fill();
      }
    } else {
      const d = g.getImageData(0, 0, W, H).data;
      out.fillStyle = dark ? "#eef0ea" : "#1c2226";
      const r = max(1, CELL * 0.33 * k);
      for (let i = 0; i < dots.length; i += 4) {
        const o = dots[i + 2] * 4;
        if (!d[o + 3]) {
          continue;
        }
        let l = (d[o] * 0.3 + d[o + 1] * 0.59 + d[o + 2] * 0.11) / 255;
        l *= d[o + 3] / 255;
        if (l > dots[i + 3]) {
          const q = l > 0.80 ? r * 1.45 : r; // the lizard gets bolder dots
          out.fillRect(dots[i], dots[i + 1], q, q);
        }
      }
      out.globalCompositeOperation = "destination-over";
      out.fillStyle = dark ? "rgb(7 8 8 / .90)" : "rgb(248 248 246 / .88)";
      const s = beads.s;
      out.beginPath();
      out.roundRect(plate.x * s, plate.y * s, plate.w * s, plate.h * s, full ? 0 : 26 * k);
      out.fill();
    }
  }

  let last = 0, running = false, drip = 1, cost = 0, seen = 0, touched = performance.now();
  // Full speed while someone's here, slower when they've stopped moving the
  // mouse or gone to another window, and asleep after three minutes of that.
  const rate = now => {
    const away = now - touched;
    return away > 180000 ? 0 : away > 20000 || !document.hasFocus() ? min(fps, 12) : fps;
  };
  const wake = () => {
    touched = performance.now();
    kick();
  };
  // A timer between frames, so a 180 Hz screen doesn't wake us 180 times a second.
  const later = () => setTimeout(() => requestAnimationFrame(frame), 1000 / (rate(performance.now()) || 1) - 7);
  function frame(now) {
    if (paused || !root.isConnected || document.hidden || !rate(now)) {
      running = false;
      return;
    }
    later();
    const gap = now - last;
    last = now;
    const before = performance.now();
    tick(min(gap / 1000, 0.08));
    // Too much work for this computer? Draw a bit less.
    cost = mix(cost, performance.now() - before, 0.08);
    if (++seen > 45 && cost > 16 && (quality > 0.3 || fps > 20)) {
      if (quality > 0.3) {
        quality *= 0.55;
        layout();
        draw(); // resizing the canvas wipes it
      } else {
        fps = 20;
      }
      seen = cost = 0;
    }
  }
  function tick(dt) {
    t += dt;
    for (let i = ripples.length - 1; i >= 0; i--) {
      if ((ripples[i].age += dt) > 6) {
        ripples.splice(i, 1);
      }
    }
    if ((drip -= dt) < 0) {
      drip = 2.5 + random() * 4;
      const x = plate.x + plate.w * mix(0.25, 0.8, random()), y = plate.y + plate.h * mix(0.15, 0.6, random());
      if (wet(x, y)) {
        splash(x, y, 0.8);
      }
    }
    liz.step(dt);
    wander(dt);
    draw();
  }
  function kick() {
    if (!running && !paused && !document.hidden) {
      running = true;
      last = performance.now();
      requestAnimationFrame(frame);
    }
  }

  function start() {
    document.body.prepend(root);
    layout();
    applyTheme();
    draw();
    kick();
    // Each theme and edge has its own (empty) animation name in newtab.css, so a
    // change in Settings announces itself here. Nothing has to keep checking.
    document.documentElement.addEventListener("animationstart", e => e.animationName.startsWith("kd-") && applyTheme());
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        applyTheme();
        wake();
      }
    });
    for (const type of ["pointermove", "pointerdown", "keydown", "focus"]) {
      addEventListener(type, wake, { passive: true });
    }
    let wait;
    lineUp();
    addEventListener("resize", () => {
      lineUp();
      clearTimeout(wait);
      wait = setTimeout(() => {
        ripples.length = 0;
        beat = 0;
        layout();
        draw();
      }, 120);
    });
    // Drag any corner. It grows from the middle, and snaps to the whole page.
    let due = 0;
    const resize = (w, h) => {
      size.w = clamp(w, 0.24, 1);
      size.h = clamp(h, 0.26, 1);
      if (size.w > 0.94 && size.h > 0.94) {
        size.w = size.h = 1;
      }
      ripples.length = 0;
      beat = 0;
      if (!due) {
        due = requestAnimationFrame(() => {
          due = 0;
          layout();
          draw();
        });
      }
    };
    // Remembered as a browser setting, so every new tab and the home page agree.
    const keep = () => {
      globalThis.RPMSendAsyncMessage?.("ActivityStream:ContentToMain", {
        type: "SET_PREF",
        data: { name: "komodoSize", value: `${size.w.toFixed(3)},${size.h.toFixed(3)}` },
        meta: { from: "ActivityStream:Content", to: "ActivityStream:Main" },
      });
    };
    const show = () => root.classList.add("kd-ready");
    const recall = text => {
      const [w, h] = String(text).split(",").map(Number);
      if (w > 0.1 && h > 0.1 && !root.classList.contains("kd-sizing") && (abs(w - size.w) > 0.002 || abs(h - size.h) > 0.002)) {
        resize(w, h);
      }
      show();
    };
    const saved = window.__STARTUP_STATE__?.Prefs?.values?.komodoSize;
    if (saved) {
      recall(saved);
    }
    globalThis.RPMAddMessageListener?.("ActivityStream:MainToContent", ({ data }) => {
      if (data.type === "NEW_TAB_INITIAL_STATE" && data.data?.Prefs?.values?.komodoSize) {
        recall(data.data.Prefs.values.komodoSize);
      } else if (data.type === "PREF_CHANGED" && data.data.name === "komodoSize") {
        recall(data.data.value);
      }
    });
    setTimeout(show, 400); // never wait long for the saved size
    for (const grip of grips) {
      grip.addEventListener("pointerdown", e => {
        if (e.button) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        grip.setPointerCapture(e.pointerId);
        root.classList.add("kd-sizing");
        const cx = innerWidth / 2, down = grip.className.includes("kd-s");
        const go = m => {
          // the pane sits a little above the middle: 42% of the spare room on top
          const h = down ? (m.clientY / innerHeight - 0.42) / 0.58 : 1 - m.clientY / innerHeight / 0.42;
          resize(abs(m.clientX - cx) * 2 / innerWidth + 0.004, h);
        };
        const end = () => {
          root.classList.remove("kd-sizing");
          grip.removeEventListener("pointermove", go);
          grip.removeEventListener("pointerup", end);
          grip.removeEventListener("pointercancel", end);
          keep();
        };
        grip.addEventListener("pointermove", go);
        grip.addEventListener("pointerup", end);
        grip.addEventListener("pointercancel", end);
      });
      grip.addEventListener("dblclick", () => {
        const big = !full;
        resize(big ? 1 : 0.6, big ? 1 : 0.62);
        keep();
      });
    }
    darkQuery.addEventListener("change", e => {
      dark = e.matches;
      draw();
    });
    still.addEventListener("change", applyTheme);
    document.addEventListener("pointerdown", e => {
      if (e.button || e.target.closest(".kd-grip, button, a, input, moz-button, dialog, [role=dialog], .top-sites, .search-wrapper")) {
        return;
      }
      const x = e.clientX / CELL, y = e.clientY / CELL;
      if (wet(x, y)) {
        splash(x, y, 1.2);
      }
      liz.call(x, y);
    });
  }
  // for testing: step the scene without waiting for real time
  window.kdStep = (n, dt = 1 / 30) => {
    for (let i = 0; i < n; i++) {
      t += dt;
      ripples.forEach(r => (r.age += dt));
      wander(dt);
      liz.step(dt);
    }
    const a = performance.now();
    tick(dt);
    return performance.now() - a;
  };
  if (document.body) {
    start();
  } else {
    addEventListener("DOMContentLoaded", start);
  }
})();
