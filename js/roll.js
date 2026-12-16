// Falling notes ("piano roll") above a keyboard, drawn on one canvas so the
// note lanes always line up with the keys. A note's bottom edge reaches the
// glowing line at the moment it should be played.

import { LO } from './engine.js';

const BLACK = new Set([1, 3, 6, 8, 10]);
const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
// small offsets so black keys sit like on a real piano
const BLACK_SHIFT = { 1: -0.14, 3: 0.14, 6: -0.18, 8: 0, 10: 0.18 };

// Right hand = accent (amber), left hand = main (teal). Each theme has its own
// set so the notes read well on both the evening and the morning background.
const THEMES = {
  dark: {
    notes: {
      R: { fill: '#F2B52A', edge: '#b98306', text: '#2b1f00', key: '#F2B52A', keyDark: '#c48c0a' },
      L: { fill: '#8DCFCD', edge: '#1A9694', text: '#0A3939', key: '#8DCFCD', keyDark: '#1A9694' },
      done: { fill: '#57c98a', edge: '#2f9a5f', text: '#06210f' },
      bad: { fill: '#ef6a5f', edge: '#b43a30', text: '#2b0603' },
    },
    lanes: '#052626',
    blackLane: 'rgba(255,255,255,0.025)',
    cLine: 'rgba(255,255,255,0.09)',
    fLine: 'rgba(255,255,255,0.04)',
    bar: [141, 207, 205],          // rgb of bar lines and their numbers
    barA: [0.16, 0.07, 0.55, 0.25], // line in / out of section, label in / out
    marker: 'rgba(141,207,205,0.75)',
    markerText: 'rgba(190,232,230,0.95)',
    nextEdge: '#ffffff',
    line: [242, 181, 42],
    whiteKey: '#eef3f3',
    blackKey: '#123434',
    keyLabel: '#7f9a99',
    kbBack: '#021515',
    heard: '#57c98a',
    flash: '#ef6a5f',
  },
  light: {
    notes: {
      R: { fill: '#F2B52A', edge: '#a36f00', text: '#2b1f00', key: '#F2B52A', keyDark: '#c48c0a' },
      L: { fill: '#1A9694', edge: '#0A3939', text: '#ffffff', key: '#8DCFCD', keyDark: '#1A9694' },
      done: { fill: '#46b878', edge: '#257a4a', text: '#06210f' },
      bad: { fill: '#e5574b', edge: '#a3291f', text: '#ffffff' },
    },
    lanes: '#e4f2f1',
    blackLane: 'rgba(10,57,57,0.035)',
    cLine: 'rgba(10,57,57,0.16)',
    fLine: 'rgba(10,57,57,0.07)',
    bar: [10, 57, 57],
    barA: [0.14, 0.06, 0.6, 0.3],
    marker: 'rgba(26,150,148,0.85)',
    markerText: 'rgba(10,57,57,0.95)',
    nextEdge: '#0A3939',
    line: [217, 155, 18],
    whiteKey: '#ffffff',
    blackKey: '#173c3c',
    keyLabel: '#7c9393',
    kbBack: '#0A3939',
    heard: '#2e9e5f',
    flash: '#e5574b',
  },
};

export class FallingNotes {
  constructor(canvas, score, { lo = 28, hi = 88 } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.score = score;
    this.events = score.events;
    this.lo = lo;
    this.hi = hi;
    this.lookahead = 3.2;        // seconds of music visible above the line
    this.showNames = true;
    this.flashes = new Map();    // midi -> {until, color}
    this.setTheme('dark');
    // flatten notes: one entry per struck note
    this.notes = [];
    this.events.forEach((e, i) => {
      for (const n of e.n) {
        this.notes.push({ i, q: e.q, d: Math.max(0.2, n[3]), midi: n[0], hand: n[1] === 2 ? 'L' : 'R', black: BLACK.has(n[0] % 12) });
      }
    });
    // draw white-key notes first so black-key notes sit on top
    this.notes.sort((a, b) => (a.black - b.black) || (a.q - b.q));
    this.resize();
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    this.dpr = dpr;
    this.W = Math.max(1, r.width);
    this.H = Math.max(1, r.height);
    this.canvas.width = Math.round(this.W * dpr);
    this.canvas.height = Math.round(this.H * dpr);
    // key geometry
    const whites = [];
    for (let m = this.lo; m <= this.hi; m++) if (!BLACK.has(m % 12)) whites.push(m);
    const ww = this.W / whites.length;
    const bw = ww * 0.62;
    this.ww = ww;
    this.keys = new Map();
    whites.forEach((m, i) => this.keys.set(m, { x: i * ww, w: ww, black: false }));
    for (let m = this.lo; m <= this.hi; m++) {
      if (!BLACK.has(m % 12)) continue;
      const left = this.keys.get(m - 1);
      const x = (left ? left.x + ww : 0) - bw / 2 + BLACK_SHIFT[m % 12] * bw;
      this.keys.set(m, { x, w: bw, black: true });
    }
    this.kbH = Math.round(Math.max(54, Math.min(130, this.H * 0.26)));
    this.hitY = this.H - this.kbH;
  }

  setTheme(name) {
    this.theme = THEMES[name] || THEMES.dark;
  }

  /** px per quarter note at a given tempo (seconds per quarter) */
  pxPerQ(spq) { return (this.hitY / this.lookahead) * spq; }

  flash(midi, color, ms = 650) {
    this.flashes.set(midi, { until: performance.now() + ms, color: color || this.theme.flash });
  }

  /**
   * s: {qv, spq, pos, next, waiting, from, to, wrong:Set, heard, idle}
   *   qv   - score position (in quarter notes) currently at the line
   *   pos  - last event the player has played (-1 = none)
   *   next - event the player should play next
   */
  render(s) {
    const { ctx, dpr, W, H, hitY } = this;
    const T = this.theme, COLORS = T.notes;
    const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
    const now = performance.now();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const ppq = this.pxPerQ(s.spq);
    const yOf = (q) => hitY - (q - s.qv) * ppq;

    // ---- lanes
    ctx.fillStyle = T.lanes;
    ctx.fillRect(0, 0, W, hitY);
    for (const [m, k] of this.keys) {
      if (k.black) {
        ctx.fillStyle = T.blackLane;
        ctx.fillRect(k.x, 0, k.w, hitY);
      } else if (m % 12 === 0 || m % 12 === 5) {
        ctx.fillStyle = m % 12 === 0 ? T.cLine : T.fLine;
        ctx.fillRect(Math.round(k.x), 0, 1, hitY);
      }
    }

    // ---- bar lines with numbers
    ctx.font = '600 11px -apple-system, system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    const ends = s.fromBar !== undefined ? [this.score.measures[s.fromBar - 1], this.score.measures[s.toBar]] : [];
    for (const m of this.score.measures) {
      const y = Math.round(yOf(m.q));
      if (y < -20 || y > hitY + 2) continue;
      const inSec = s.fromBar !== undefined ? m.n >= s.fromBar && m.n <= s.toBar : true;
      ctx.fillStyle = rgba(T.bar, inSec ? T.barA[0] : T.barA[1]);
      ctx.fillRect(0, y, W, 1);
      ctx.fillStyle = rgba(T.bar, inSec ? T.barA[2] : T.barA[3]);
      ctx.fillText(`bar ${m.n}`, W - 8, y - 2);
    }
    // start / end of the chosen section: dashed markers
    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 1.5;
    for (const [k, m] of ends.entries()) {
      const q = m ? m.q : this.score.totalQ;
      const y = Math.round(yOf(q));
      if (y < -20 || y > hitY) continue;
      ctx.strokeStyle = T.marker;
      ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); ctx.stroke();
      ctx.fillStyle = T.markerText;
      ctx.textAlign = 'left';
      ctx.fillText(k === 0 ? 'start ▾' : 'end', 8, y - 3);
    }
    ctx.setLineDash([]);

    // ---- notes
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, W, hitY);
    ctx.clip();
    const lit = new Map();     // midi -> {hand, strength}
    const nameFont = Math.max(9, Math.min(13, this.ww * 0.5));
    ctx.font = `700 ${nameFont}px -apple-system, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const n of this.notes) {
      const bottom = yOf(n.q);
      const top = yOf(n.q + n.d) + 2;
      if (bottom < -4 || top > hitY) continue;
      const k = this.keys.get(n.midi);
      if (!k) continue;
      const inSec = n.i >= s.from && n.i <= s.to;
      let col = COLORS[n.hand];
      if (s.wrong && s.wrong.has(n.i)) col = COLORS.bad;
      else if (n.i <= s.pos && inSec) col = COLORS.done;
      const isNext = n.i === s.next;
      const pad = k.black ? 0.5 : Math.max(1, k.w * 0.08);
      const x = k.x + pad, w = k.w - pad * 2;
      const y = Math.max(top, -10), h = Math.max(4, bottom - y);
      ctx.globalAlpha = inSec ? 1 : 0.22;
      if (isNext && inSec) {
        ctx.shadowColor = col.fill;
        ctx.shadowBlur = 14;
      }
      roundRect(ctx, x, y, w, h, Math.min(5, w / 3));
      ctx.fillStyle = col.fill;
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.lineWidth = isNext && inSec ? 2 : 1;
      ctx.strokeStyle = isNext && inSec ? T.nextEdge : col.edge;
      ctx.stroke();
      if (this.showNames && h >= nameFont + 3 && w >= nameFont * 0.9) {
        ctx.fillStyle = col.text;
        const name = NAMES[n.midi % 12];
        ctx.fillText(name, x + w / 2, bottom - Math.min(h, nameFont + 6) / 2);
      }
      ctx.globalAlpha = 1;
      // a note touching the line lights its key
      if (n.q <= s.qv + 0.02 && n.q + n.d > s.qv - 0.02 && inSec) {
        lit.set(n.midi, { hand: n.hand, a: isNext ? 1 : 0.9 });
      }
    }
    ctx.restore();

    // ---- the line
    const pulse = s.waiting ? 0.55 + 0.45 * Math.sin(now / 180) : 0.6;
    const g = ctx.createLinearGradient(0, hitY - 10, 0, hitY);
    g.addColorStop(0, rgba(T.line, 0));
    g.addColorStop(1, rgba(T.line, 0.35 * pulse));
    ctx.fillStyle = g;
    ctx.fillRect(0, hitY - 10, W, 10);
    ctx.fillStyle = rgba(T.line, 0.6 + 0.4 * pulse);
    ctx.fillRect(0, hitY - 2, W, 2);

    // ---- keyboard
    const nextSet = new Map();
    if (s.next >= 0 && s.next < this.events.length && s.next <= s.to) {
      for (const n of this.events[s.next].n) nextSet.set(n[0], n[1] === 2 ? 'L' : 'R');
    }
    const kbTop = hitY;
    const kbH = this.kbH;
    const blackH = kbH * 0.62;
    const drawKey = (m, k) => {
      const h = k.black ? blackH : kbH;
      const x = k.x + (k.black ? 0 : 0.5), w = k.w - (k.black ? 0 : 1);
      let fill = k.black ? T.blackKey : T.whiteKey;
      const l = lit.get(m);
      const nx = nextSet.get(m);
      if (l) fill = k.black ? COLORS[l.hand].keyDark : COLORS[l.hand].key;
      else if (nx) fill = k.black ? mix(T.blackKey, COLORS[nx].keyDark, 0.55) : mix(T.whiteKey, COLORS[nx].key, 0.4);
      const f = this.flashes.get(m);
      if (f && f.until > now) fill = f.color;
      ctx.fillStyle = fill;
      roundRect(ctx, x, kbTop, w, h, k.black ? 2 : 3, true);
      ctx.fill();
      if (!k.black) {
        ctx.fillStyle = 'rgba(0,0,0,0.12)';
        ctx.fillRect(x + w - 1, kbTop, 1, h);
      }
      // what the microphone hears: a green strip at the bottom of the key
      if (s.heard) {
        const v = this._heard(m, s.heard);
        if (v > 0.05) {
          ctx.globalAlpha = v;
          ctx.fillStyle = T.heard;
          const sh = Math.max(3, kbH * 0.06);
          ctx.fillRect(x + 2, kbTop + h - sh - 3, w - 4, sh);
          ctx.globalAlpha = 1;
        }
      }
      if (!k.black && m % 12 === 0 && this.ww >= 14) {
        ctx.fillStyle = l ? 'rgba(0,0,0,0.55)' : T.keyLabel;
        ctx.font = `600 ${Math.min(11, this.ww * 0.42)}px -apple-system, system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText('C' + (Math.floor(m / 12) - 1), x + w / 2, kbTop + h - 6);
      }
    };
    ctx.fillStyle = T.kbBack;
    ctx.fillRect(0, kbTop, W, kbH);
    for (const [m, k] of this.keys) if (!k.black) drawKey(m, k);
    for (const [m, k] of this.keys) if (k.black) drawKey(m, k);
    // shadow under the line
    const sg = ctx.createLinearGradient(0, kbTop, 0, kbTop + 6);
    sg.addColorStop(0, 'rgba(0,0,0,0.35)');
    sg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = sg;
    ctx.fillRect(0, kbTop, W, 6);
  }

  _heard(m, spec) {
    if (this._heardFrame !== spec) {
      // normalise once per spectrum
      let mx = 0;
      for (let k = this.lo; k <= this.hi; k++) mx = Math.max(mx, spec[k - LO] || 0);
      this._heardMax = mx;
      this._heardFrame = spec;
    }
    const mx = this._heardMax;
    if (mx < 1) return 0;
    const floor = mx * 0.55;
    return Math.max(0, ((spec[m - LO] || 0) - floor) / (mx - floor + 1e-6));
  }
}

function roundRect(ctx, x, y, w, h, r, topSquare = false) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (topSquare) {
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y);
  } else {
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
  }
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  if (topSquare) ctx.lineTo(x, y);
  else ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function mix(a, b, t) {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const c = (sh) => Math.round(((pa >> sh) & 255) * (1 - t) + ((pb >> sh) & 255) * t);
  return `rgb(${c(16)},${c(8)},${c(0)})`;
}
