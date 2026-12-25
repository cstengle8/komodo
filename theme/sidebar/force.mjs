/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Lays out a graph: everything pushes everything else away, links pull
 * together, and the whole thing cools down until it lies still. Far-away groups
 * are treated as one (Barnes-Hut), which keeps thousands of notes smooth.
 */

const THETA2 = 0.81;

export class Force {
  heat = 1;

  /** nodes: [{x, y, r, fixed}], links: [[from, to], ...] as positions in nodes */
  constructor(nodes, links) {
    this.nodes = nodes;
    this.links = links;
    const n = nodes.length;
    this.vx = new Float64Array(n);
    this.vy = new Float64Array(n);
    this.degree = new Uint32Array(n);
    for (const [a, b] of links) {
      this.degree[a]++;
      this.degree[b]++;
    }
    const size = Math.max(64, n * 4);
    this.child = new Int32Array(size * 4);
    this.mass = new Float64Array(size);
    this.cx = new Float64Array(size);
    this.cy = new Float64Array(size);
    this.body = new Int32Array(size);
    this.next = new Int32Array(n);
  }

  #grow() {
    const more = (a, k = 2) => {
      const b = new a.constructor(a.length * k);
      b.set(a);
      return b;
    };
    for (const k of ["child", "mass", "cx", "cy", "body"]) {
      this[k] = more(this[k]);
    }
  }

  /** The quadtree: each cell knows its weight and center. */
  #tree() {
    const { nodes } = this;
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const { x, y } of nodes) {
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
    const width = Math.max(x1 - x0, y1 - y0, 1) + 1;
    let used = 1;
    const cell = i => {
      if (i >= this.mass.length) {
        this.#grow();
      }
      this.child.fill(-1, i * 4, i * 4 + 4);
      this.mass[i] = 0;
      this.cx[i] = this.cy[i] = 0;
      this.body[i] = -1;
    };
    cell(0);
    for (let n = 0; n < nodes.length; n++) {
      const { x, y } = nodes[n];
      let [i, ox, oy, w] = [0, x0, y0, width];
      this.next[n] = -1;
      for (;;) {
        this.mass[i]++;
        this.cx[i] += x;
        this.cy[i] += y;
        const kids = i * 4;
        const leaf = this.child[kids] < 0 && this.child[kids + 1] < 0 && this.child[kids + 2] < 0 && this.child[kids + 3] < 0;
        if (leaf && this.body[i] < 0 && this.mass[i] == 1) {
          this.body[i] = n;
          break;
        }
        if (leaf && w < 0.01) {
          this.next[n] = this.body[i]; // on top of each other
          this.body[i] = n;
          break;
        }
        const half = w / 2;
        if (leaf) {
          // Push the one that was here a level down.
          const m = this.body[i];
          this.body[i] = -1;
          const q = (nodes[m].x >= ox + half ? 1 : 0) + (nodes[m].y >= oy + half ? 2 : 0);
          cell(used);
          this.child[i * 4 + q] = used;
          this.mass[used] = 1;
          this.cx[used] = nodes[m].x;
          this.cy[used] = nodes[m].y;
          this.body[used] = m;
          used++;
        }
        const q = (x >= ox + half ? 1 : 0) + (y >= oy + half ? 2 : 0);
        if (this.child[i * 4 + q] < 0) {
          cell(used);
          this.child[i * 4 + q] = used++;
        }
        ox += q & 1 ? half : 0;
        oy += q & 2 ? half : 0;
        w = half;
        i = this.child[i * 4 + q];
      }
    }
    for (let i = 0; i < used; i++) {
      this.cx[i] /= this.mass[i];
      this.cy[i] /= this.mass[i];
    }
    return width;
  }

  step() {
    const { nodes, vx, vy, heat, degree } = this;
    const n = nodes.length;
    if (!n) {
      this.heat = 0;
      return;
    }
    const width = this.#tree();
    const stack = [];
    for (let i = 0; i < n; i++) {
      const a = nodes[i];
      let [fx, fy] = [0, 0];
      stack.length = 0;
      stack.push(0, width);
      while (stack.length) {
        const w = stack.pop();
        const c = stack.pop();
        let dx = a.x - this.cx[c];
        let dy = a.y - this.cy[c];
        let d2 = dx * dx + dy * dy;
        const b = this.body[c];
        if (b < 0 && (w * w) / THETA2 > d2) {
          for (let q = 0; q < 4; q++) {
            const k = this.child[c * 4 + q];
            k >= 0 && stack.push(k, w / 2);
          }
          continue;
        }
        if (b == i && this.mass[c] == 1) {
          continue;
        }
        if (d2 < 1) {
          // Same spot: nudge apart in a direction of its own.
          dx = Math.cos(i * 2.4) * 0.5;
          dy = Math.sin(i * 2.4) * 0.5;
          d2 = 1;
        }
        const push = (620 * this.mass[c]) / Math.max(d2, 30);
        fx += dx * push;
        fy += dy * push;
        if (b >= 0) {
          // Neighbors don't overlap.
          const room = a.r + nodes[b].r + 7;
          const d = Math.sqrt(d2);
          if (d < room) {
            fx += (dx / d) * (room - d) * 3;
            fy += (dy / d) * (room - d) * 3;
          }
        }
      }
      // A light pull to the middle; loose ones are held a little closer.
      const pull = degree[i] ? 0.035 : 0.055;
      vx[i] += (fx - a.x * pull * 10) * heat * 0.1;
      vy[i] += (fy - a.y * pull * 10) * heat * 0.1;
    }
    for (const [i, j] of this.links) {
      const a = nodes[i];
      const b = nodes[j];
      const dx = b.x + vx[j] - a.x - vx[i];
      const dy = b.y + vy[j] - a.y - vy[i];
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const least = Math.min(degree[i], degree[j]);
      const k = ((d - 58 - a.r - b.r) / d) * heat * (0.9 / Math.max(1, least));
      const share = degree[i] / (degree[i] + degree[j]);
      vx[j] -= dx * k * share;
      vy[j] -= dy * k * share;
      vx[i] += dx * k * (1 - share);
      vy[i] += dy * k * (1 - share);
    }
    for (let i = 0; i < n; i++) {
      const a = nodes[i];
      if (a.fixed) {
        vx[i] = vy[i] = 0;
        continue;
      }
      vx[i] *= 0.6;
      vy[i] *= 0.6;
      const speed = Math.hypot(vx[i], vy[i]);
      const most = 60;
      const k = speed > most ? most / speed : 1;
      a.x += vx[i] * k;
      a.y += vy[i] * k;
    }
    this.heat += (0 - this.heat) * 0.0228;
    if (this.heat < 0.004) {
      this.heat = 0;
    }
  }
}
