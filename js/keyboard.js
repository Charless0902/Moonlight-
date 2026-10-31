// A compact piano keyboard showing what to play next and what the mic hears.

import { midiName } from './engine.js';

const BLACK = new Set([1, 3, 6, 8, 10]);
const NS = 'http://www.w3.org/2000/svg';

export class Keyboard {
  constructor(host, lo = 28, hi = 88) {
    this.host = host;
    this.lo = lo; this.hi = hi;
    this.keys = new Map();
    this.glow = new Map();
    this._build();
  }

  _build() {
    const whites = [];
    for (let m = this.lo; m <= this.hi; m++) if (!BLACK.has(m % 12)) whites.push(m);
    const W = 10, H = 52, BW = 6.4, BH = 32;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${whites.length * W} ${H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('class', 'kb');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Keyboard showing the next notes');
    const xOf = new Map();
    whites.forEach((m, i) => xOf.set(m, i * W));
    const mk = (m, x, w, h, black) => {
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', black ? 'k black' : 'k white');
      const r = document.createElementNS(NS, 'rect');
      r.setAttribute('x', x + (black ? 0 : 0.35));
      r.setAttribute('y', 0);
      r.setAttribute('width', w - (black ? 0 : 0.7));
      r.setAttribute('height', h);
      r.setAttribute('rx', black ? 1.2 : 1.6);
      g.appendChild(r);
      const glow = document.createElementNS(NS, 'rect');
      glow.setAttribute('class', 'glow');
      glow.setAttribute('x', x + (black ? 0.8 : 1.4));
      glow.setAttribute('y', h - (black ? 8 : 10));
      glow.setAttribute('width', w - (black ? 1.6 : 2.8));
      glow.setAttribute('height', black ? 5 : 6);
      glow.setAttribute('rx', 1.5);
      glow.style.opacity = 0;
      g.appendChild(glow);
      if (!black && m % 12 === 0) {
        const t = document.createElementNS(NS, 'text');
        t.setAttribute('x', x + W / 2);
        t.setAttribute('y', H - 2.5);
        t.setAttribute('class', 'cl');
        t.textContent = 'C' + (Math.floor(m / 12) - 1);
        g.appendChild(t);
      }
      this.keys.set(m, g);
      this.glow.set(m, glow);
      return g;
    };
    for (const m of whites) svg.appendChild(mk(m, xOf.get(m), W, H, false));
    for (let m = this.lo; m <= this.hi; m++) {
      if (!BLACK.has(m % 12)) continue;
      const x = (xOf.get(m - 1) ?? 0) + W - BW / 2;
      svg.appendChild(mk(m, x, BW, BH, true));
    }
    this.host.innerHTML = '';
    this.host.appendChild(svg);
  }

  /** notes: [[midi, staff], ...] of the next event; after: the one after. */
  setNext(notes, after = []) {
    for (const g of this.keys.values()) g.classList.remove('next', 'lh', 'rh', 'after');
    for (const [m, staff] of after) {
      const g = this.keys.get(m);
      if (g) g.classList.add('after');
    }
    for (const [m, staff] of notes) {
      const g = this.keys.get(m);
      if (g) { g.classList.remove('after'); g.classList.add('next', staff === 2 ? 'lh' : 'rh'); }
    }
  }

  flash(midi, cls = 'bad') {
    const g = this.keys.get(midi);
    if (!g) return;
    g.classList.remove(cls);
    void g.getBoundingClientRect();
    g.classList.add(cls);
    setTimeout(() => g.classList.remove(cls), 700);
  }

  /** Live "what the microphone hears" glow from a semitone spectrum. */
  setHeard(spectrum, LO) {
    let mx = 0;
    for (let m = this.lo; m <= this.hi; m++) mx = Math.max(mx, spectrum[m - LO] || 0);
    const floor = mx * 0.55;
    for (let m = this.lo; m <= this.hi; m++) {
      const v = spectrum[m - LO] || 0;
      const o = mx > 1 ? Math.max(0, (v - floor) / (mx - floor + 1e-6)) : 0;
      const el = this.glow.get(m);
      const q = Math.round(o * 10) / 10;
      if (el._o !== q) { el._o = q; el.style.opacity = q; }
    }
  }

  clearHeard() {
    for (const el of this.glow.values()) { el._o = 0; el.style.opacity = 0; }
  }
}

export function describeNotes(notes) {
  const lh = notes.filter((n) => n[1] === 2).map((n) => midiName(n[0]));
  const rh = notes.filter((n) => n[1] !== 2).map((n) => midiName(n[0]));
  return { lh, rh };
}
