// Engraved score (pre-rendered SVG) with live highlighting and auto-scroll.

export class ScoreView {
  constructor(scroller, host, score) {
    this.scroller = scroller;   // scrolling element
    this.host = host;           // element the SVG goes into
    this.score = score;
    this.perLine = null;
    this.cache = new Map();
    this.state = { now: -1, wrong: new Set(), section: null, measure: null };
    this.onMeasureTap = null;
    host.addEventListener('click', (e) => {
      const g = e.target.closest && e.target.closest('g.measure');
      if (!g || !this.onMeasureTap) return;
      const n = this.measureOfId.get(g.id);
      if (n) this.onMeasureTap(n);
    });
  }

  static layoutFor(width, setting) {
    if (setting && setting !== 'auto') return Number(setting);
    return width < 640 ? 2 : width < 1050 ? 3 : 4;
  }

  async load(perLine) {
    if (perLine === this.perLine) return;
    let text = this.cache.get(perLine);
    if (!text) {
      const res = await fetch(new URL(`../data/score-${perLine}.svg`, import.meta.url));
      if (!res.ok) throw new Error('Could not load the score');
      text = await res.text();
      this.cache.set(perLine, text);
    }
    this.perLine = perLine;
    this.host.innerHTML = text;
    this.svg = this.host.querySelector('svg');
    this.svg.removeAttribute('width');
    this.svg.removeAttribute('height');
    this.svg.classList.add('score-svg');
    this._index();
    this._restore();
  }

  _index() {
    const byId = new Map();
    for (const g of this.svg.querySelectorAll('g.note')) byId.set(g.id, g);
    this.eventEls = this.score.events.map((e) => e.n.map((n) => byId.get(n[4])).filter(Boolean));
    this.measureEls = new Map();
    this.measureOfId = new Map();
    for (const m of this.score.measures) {
      const g = this.svg.getElementById ? this.svg.getElementById(m.id) : this.svg.querySelector('#' + CSS.escape(m.id));
      if (!g) continue;
      this.measureEls.set(m.n, g);
      this.measureOfId.set(m.id, m.n);
      // a background band used to show the current measure / the selection
      try {
        const bb = g.getBBox();
        const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        r.setAttribute('class', 'mband');
        r.setAttribute('x', bb.x - 40);
        r.setAttribute('y', bb.y - 60);
        r.setAttribute('width', bb.width + 80);
        r.setAttribute('height', bb.height + 120);
        r.setAttribute('rx', 60);
        g.insertBefore(r, g.firstChild);
      } catch { /* not rendered yet */ }
    }
  }

  _restore() {
    const { now, wrong, section, measure } = this.state;
    this.state.now = -1;
    this.state.measure = null;
    for (const i of wrong) this._cls(i, 'wrong', true);
    if (section) this.setSection(section[0], section[1]);
    if (now >= 0) this.setNow(now, false);
    else if (measure) this.setMeasure(measure);
  }

  _cls(i, c, on) {
    const els = this.eventEls && this.eventEls[i];
    if (!els) return;
    for (const el of els) el.classList.toggle(c, on);
  }

  /** Highlight event i as just played and i+1 as next. */
  setNow(i, scroll = true) {
    const prev = this.state.now;
    if (prev >= 0) { this._cls(prev, 'now', false); this._cls(prev + 1, 'next', false); }
    this.state.now = i;
    if (i >= 0) { this._cls(i, 'now', true); this._cls(i + 1, 'next', true); }
    const ev = this.score.events[Math.max(0, i)];
    if (ev) this.setMeasure(ev.m, scroll);
  }

  /** Show the upcoming event without anything played yet. */
  setUpcoming(i, scroll = true) {
    this.setNow(-1, false);
    this.state.upcoming = i;
    for (const el of this.host.querySelectorAll('g.note.next')) el.classList.remove('next');
    if (i >= 0) {
      this._cls(i, 'next', true);
      this.setMeasure(this.score.events[i].m, scroll);
    }
  }

  setMeasure(n, scroll = true) {
    if (this.state.measure === n && !scroll) return;
    const old = this.measureEls.get(this.state.measure);
    if (old) old.classList.remove('cur');
    this.state.measure = n;
    const g = this.measureEls.get(n);
    if (g) {
      g.classList.add('cur');
      if (scroll) this.scrollToMeasure(n);
    }
  }

  markWrong(i) {
    this.state.wrong.add(i);
    this._cls(i, 'wrong', true);
  }

  clearMarks() {
    for (const i of this.state.wrong) this._cls(i, 'wrong', false);
    this.state.wrong.clear();
    for (const el of this.host.querySelectorAll('g.note.now, g.note.next')) el.classList.remove('now', 'next');
    this.state.now = -1;
  }

  setSection(from, to) {
    this.state.section = from && to ? [from, to] : null;
    for (const [n, g] of this.measureEls) {
      const out = this.state.section ? n < from || n > to : false;
      g.classList.toggle('out', out);
      g.classList.toggle('sel', !!this.state.section && !out && (from !== 1 || to !== this.score.measures.length));
    }
  }

  scrollToMeasure(n, smooth = true) {
    const g = this.measureEls.get(n);
    if (!g) return;
    const sys = g.closest('g.system') || g;
    const r = sys.getBoundingClientRect();
    const c = this.scroller.getBoundingClientRect();
    const top = r.top - c.top;
    // keep the current line in the upper part, with the next line visible
    if (top < c.height * 0.04 || r.bottom - c.top > c.height * 0.72) {
      const target = this.scroller.scrollTop + top - c.height * 0.12;
      this.scroller.scrollTo({ top: Math.max(0, target), behavior: smooth ? 'smooth' : 'auto' });
    }
  }
}
