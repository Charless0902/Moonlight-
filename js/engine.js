// Recognition engine: microphone audio -> note onsets -> position in the score.
// Pure JavaScript with no DOM access, so it runs the same in the browser and
// in Node (see tests/).
//
// How it works
//  1. Analyzer: a short-time Fourier transform turns the audio into a
//     "semitone spectrum" (one value per piano key, log-compressed). When the
//     spectrum suddenly gains energy (spectral flux peak) we report an onset,
//     together with the vector of keys that just got louder.
//  2. Follower: we know what the score says should come next, so instead of
//     transcribing arbitrary polyphony we only ask "does this onset look like
//     the next event(s) in the score?" by comparing it to harmonic templates.
//     If it matches we advance; if not we count a wrong note; after a few
//     misses we search the whole movement to find where the player is.

export const LO = 21; // A0
export const HI = 108; // C8
const NB = HI - LO + 1;

export const midiToFreq = (m) => 440 * Math.pow(2, (m - 69) / 12);
const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export const midiName = (m) => NAMES[m % 12] + (Math.floor(m / 12) - 1);

// ---------------------------------------------------------------- FFT
class FFT {
  constructor(n) {
    this.n = n;
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = -Math.sin((2 * Math.PI * i) / n);
    }
  }
  // in-place complex FFT
  transform(re, im) {
    const n = this.n, rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j, b = a + half;
          const tr = re[b] * this.cos[k] - im[b] * this.sin[k];
          const ti = re[b] * this.sin[k] + im[b] * this.cos[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }
}

// ---------------------------------------------------------------- templates
// Expected semitone-spectrum "fingerprint" of a piano note: energy at the
// harmonics (slightly stretched, as real piano strings are), mapped to keys.
const templateCache = new Map();
export function noteTemplate(midi) {
  if (templateCache.has(midi)) return templateCache.get(midi);
  const t = new Float32Array(NB);
  const f0 = midiToFreq(midi);
  const B = midi < 48 ? 0.00015 : midi < 72 ? 0.0004 : 0.001; // inharmonicity
  for (let h = 1; h <= 12; h++) {
    const f = h * f0 * Math.sqrt(1 + B * h * h);
    if (f > 4200) break;
    const p = 69 + 12 * Math.log2(f / 440) - LO; // fractional key index
    const i = Math.floor(p), frac = p - i;
    // phone mics barely capture the fundamental of the lowest notes
    let w = 1 / (1 + 0.25 * (h - 1));
    if (h === 1 && f < 110) w *= 0.35;
    if (i >= 0 && i < NB) t[i] += w * (1 - frac);
    if (i + 1 >= 0 && i + 1 < NB) t[i + 1] += w * frac;
  }
  blurBass(t);
  templateCache.set(midi, t);
  return t;
}

// Below ~E3 an 85 ms window cannot separate neighbouring semitones reliably,
// so both templates and observations get a ±1 key tolerance there.
const BASS_TOP = 52 - LO;
export function blurBass(v) {
  let prev = v[0];
  for (let i = 0; i < BASS_TOP; i++) {
    const cur = v[i];
    const next = v[i + 1];
    v[i] = Math.max(cur, 0.6 * prev, 0.6 * next);
    prev = cur;
  }
  return v;
}

export function chordTemplate(midis, out = new Float32Array(NB)) {
  out.fill(0);
  for (const m of midis) {
    const t = noteTemplate(m);
    for (let i = 0; i < NB; i++) out[i] += t[i];
  }
  return out;
}

export function cosine(a, b) {
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}

// Most likely single note behind an onset vector (for "you played X" hints).
export function guessPitch(vec, lo = 28, hi = 96) {
  let best = -1, bestS = 0;
  for (let m = lo; m <= hi; m++) {
    const t = noteTemplate(m);
    let s = 0;
    for (let i = 0; i < NB; i++) s += t[i] * vec[i];
    // discourage sub-octave guesses: they explain the same harmonics
    s *= 1 + 0.002 * (m - lo);
    if (s > bestS) { bestS = s; best = m; }
  }
  return best;
}

// ---------------------------------------------------------------- analyzer
// One ~85 ms FFT every ~11 ms. From each frame we compute
//  * spectral flux (how much the spectrum just grew) -> onset times
//  * a semitone spectrum (one value per piano key)   -> which keys got louder
export class Analyzer {
  constructor(sampleRate, opts = {}) {
    this.sr = sampleRate;
    const pow2 = (x) => Math.pow(2, Math.round(Math.log2(x)));
    this.N = opts.fftSize || pow2(sampleRate * 0.085);   // 4096 @ 44.1/48 kHz: onsets
    this.Np = opts.pitchSize || pow2(sampleRate * 0.17); // 8192: pitch (semitones resolved down to ~C3)
    this.hop = opts.hop || this.N / 8;                    // 512
    this.lag = opts.lag ?? 4;                             // flux compares with 4 hops ago
    this.gamma = opts.gamma ?? 1000;                      // log compression vs. loudest recent partial
    this.threshA = opts.threshA ?? 0.8;                   // adaptive threshold: a * mean + d
    this.threshD = opts.threshD ?? 6;
    this.sensitivity = opts.sensitivity ?? 1;             // > 1 = more onsets
    this.vecMode = opts.vecMode || 'pow';                 // onset vector compression
    this.pw = opts.pw ?? 0.7;
    this.g2 = opts.g2 ?? 100;
    this.nbw = opts.nbw ?? 0.5;                           // neighbour weight in the baseline
    this.minGap = opts.minGap ?? 0.05;                    // seconds between onsets
    this.offset = opts.offset ?? -0.03;                   // onset time calibration (s)
    this.refDecay = Math.pow(0.5, this.hop / sampleRate / 4); // loudness reference halves in 4 s
    const hann = (n) => {
      const w = new Float64Array(n);
      let ws = 0;
      for (let i = 0; i < n; i++) { w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n); ws += w[i]; }
      for (let i = 0; i < n; i++) w[i] /= ws / 2; // sinusoid of amplitude a -> |X| = a
      return w;
    };
    this.fft = new FFT(this.N);
    this.re = new Float64Array(this.N);
    this.im = new Float64Array(this.N);
    this.win = hann(this.N);
    this.fftP = this.Np === this.N ? this.fft : new FFT(this.Np);
    this.reP = new Float64Array(this.Np);
    this.imP = new Float64Array(this.Np);
    this.winP = hann(this.Np);
    this.magP = new Float32Array(this.Np / 2);
    this.BL = Math.max(this.N, this.Np);
    this.buf = new Float32Array(this.BL);
    this.sinceHop = 0;
    this.pos = 0;            // samples consumed
    this.frames = 0;
    const df = sampleRate / this.N;
    this.kMax = Math.min(this.N / 2 - 2, Math.round(6000 / df));
    this.mag = new Float32Array(this.kMax + 2);
    // per-frame history (ring buffer)
    this.R = 48;
    this.ring = Array.from({ length: this.R }, () => ({
      c: -1e12, cp: -1e12, L: new Float32Array(this.kMax + 2), A: new Float32Array(NB), odf: 0,
    }));
    this.odfMean = 0;
    this.pending = [];
    this.lastOnset = -1e12;
    this.refS = 1e-5;
    this.noiseRef = Infinity;
    this.noiseRise = Math.pow(2, this.hop / sampleRate / 5); // doubles in 5 s of quiet
    this.level = 0;                         // input meter, ~0..1
    this.spectrum = new Float32Array(NB);   // latest semitone spectrum (log), for display
  }

  /** Feed mono samples. Returns completed onsets:
   *  {t (s), sample, strength, vec (Float32Array: increase per key)} */
  push(samples) {
    const out = [];
    let i = 0;
    const H = this.hop, N = this.N, BL = this.BL;
    while (i < samples.length) {
      const take = Math.min(samples.length - i, H - this.sinceHop);
      this.buf.copyWithin(0, take);
      this.buf.set(samples.subarray(i, i + take), BL - take);
      i += take; this.sinceHop += take; this.pos += take;
      if (this.sinceHop === H) {
        this.sinceHop = 0;
        if (this.pos >= BL) this._frame(out); // wait until the windows are full
      }
    }
    return out;
  }

  _slot(k) { return this.ring[((k % this.R) + this.R) % this.R]; }

  _frame(out) {
    const { N, re, im, win, buf, mag, BL } = this;
    const off = BL - N;
    let e = 0;
    for (let i = 0; i < N; i++) { const x = buf[off + i]; re[i] = x * win[i]; im[i] = 0; }
    for (let i = BL - this.hop; i < BL; i++) e += buf[i] * buf[i];
    this.level = Math.max(Math.sqrt(e / this.hop) * 5, this.level * 0.93);
    this.fft.transform(re, im);

    const f = this.frames;
    const slot = this._slot(f);
    slot.c = this.pos - N / 2;          // sample at the onset window's centre
    slot.cp = this.pos - this.Np / 2;   // ... and at the pitch window's centre

    let mx = 0;
    for (let k = 1; k <= this.kMax + 1; k++) {
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      mag[k] = m; if (m > mx) mx = m;
    }
    // noise floor: follows quiet frames down at once; creeps up only while
    // the room is quiet relative to the music (never during playing)
    if (mx < this.noiseRef) this.noiseRef = mx;
    else if (mx < this.refS * 0.01) this.noiseRef *= this.noiseRise;
    // loudness reference: the loudest recent partial, but at least 40 dB above the noise
    this.refS = Math.max(mx, this.refS * this.refDecay, this.noiseRef * 100, 1e-7);
    slot.loud = mx > this.noiseRef * 4;
    // compression gain: relative to the loudest recent partial, but never so
    // high that background noise turns into big (and jittery) log values
    const g = Math.min(this.gamma / this.refS, 1 / (this.noiseRef + 1e-9));
    const L = slot.L;
    const floor = this.noiseRef * 0.6;   // noise subtraction: hiss contributes (almost) nothing
    for (let k = 1; k <= this.kMax + 1; k++) L[k] = Math.log1p(g * Math.max(0, mag[k] - floor));

    // semitone spectrum from the long window, spectral peaks only (each
    // partial lands on one key; window leakage into neighbouring keys is
    // ignored). Raw amplitude; compressed later with one common gain.
    const A = slot.A;
    A.fill(0);
    {
      const Np = this.Np, rp = this.reP, ip = this.imP, wp = this.winP, mp = this.magP;
      const o2 = BL - Np;
      for (let i = 0; i < Np; i++) { rp[i] = buf[o2 + i] * wp[i]; ip[i] = 0; }
      this.fftP.transform(rp, ip);
      const df = this.sr / Np;
      const kTop = Math.min(Np / 2 - 2, Math.round(4300 / df));
      for (let k = 1; k <= kTop + 1; k++) mp[k] = Math.sqrt(rp[k] * rp[k] + ip[k] * ip[k]);
      const nf = this.noiseRef * 2;
      for (let k = 2; k <= kTop; k++) {
        const m = mp[k];
        if (m <= mp[k - 1] || m < mp[k + 1] || m < nf) continue;
        // parabolic interpolation on log magnitude for the true frequency
        const a = Math.log(mp[k - 1] + 1e-12), b = Math.log(m + 1e-12), c = Math.log(mp[k + 1] + 1e-12);
        const den = a - 2 * b + c;
        const delta = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
        const freq = (k + delta) * df;
        const p = Math.round(69 + 12 * Math.log2(freq / 440)) - LO;
        if (p >= 0 && p < NB && m > A[p]) A[p] = m;
      }
    }
    for (let p = 0; p < NB; p++) this.spectrum[p] = Math.log1p(g * A[p]);

    // spectral flux vs. `lag` frames ago, max-filtered over neighbouring bins
    let sf = 0;
    if (f >= this.lag) {
      const P = this._slot(f - this.lag).L;
      for (let k = 2; k <= this.kMax; k++) {
        const d = L[k] - Math.max(P[k - 1], P[k], P[k + 1]);
        if (d > 0) sf += d;
      }
    }
    slot.odf = sf;

    // peak picking with one frame of look-ahead: is frame f-1 an onset?
    if (f >= this.lag + 4) {
      const v = this._slot(f - 1).odf;
      const isPeak = v >= sf && v > this._slot(f - 2).odf && v >= this._slot(f - 3).odf && v >= this._slot(f - 4).odf;
      // the fixed part of the threshold scales with the usable dynamic range
      const range = Math.min(1, Math.log1p(g * this.refS) / Math.log1p(this.gamma));
      const thr = (this.threshA * this.odfMean + this.threshD * range) / this.sensitivity;
      // parabolic interpolation of the peak for sub-hop timing
      const a = this._slot(f - 2).odf, c = sf;
      const den = a - 2 * v + c;
      const frac = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
      const sample = this._slot(f - 1).c + frac * this.hop + this.offset * this.sr;
      if (isPeak && v > thr && this._slot(f - 1).loud && sample - this.lastOnset >= this.minGap * this.sr) {
        this.lastOnset = sample;
        this.pending.push({ sample, strength: v / thr });
      }
      // running mean of the flux over ~0.45 s (excluding the current frame)
      this.odfMean += (v - this.odfMean) * (this.hop / this.sr / 0.45);
    }

    // finish pending onsets once a window lies fully after them
    while (this.pending.length) {
      const o = this.pending[0];
      if (slot.cp < o.sample + this.Np / 2 - 2 * this.hop) break;
      this.pending.shift();
      out.push(this._finish(o));
    }
    this.frames++;
  }

  _finish(o) {
    const Np = this.Np;
    // 'after': the earliest frame whose window starts at (about) the onset
    let after = null;
    const before = [];
    for (let j = 0; j < this.R; j++) {
      const fr = this._slot(this.frames - j);
      if (fr.cp < -1e11) break;
      if (fr.cp >= o.sample + Np / 2 - 2 * this.hop) after = fr;
      else if (fr.cp <= o.sample - Np / 2 + 2 * this.hop && before.length < 2) before.push(fr);
    }
    if (!after) after = this._slot(this.frames);
    return { t: o.sample / this.sr, sample: o.sample, strength: o.strength, vec: this.onsetVector(after, before) };
  }

  // Per-key "what just got louder" vector between frames.
  onsetVector(after, before) {
    const vec = new Float32Array(NB);
    const mode = this.vecMode || 'pow';
    const ref = this.refS;
    for (let p = 0; p < NB; p++) {
      // baseline: loudest of the key and its neighbours before the onset
      let base = 0;
      for (const fr of before) {
        const b = Math.max(fr.A[p], p > 0 ? fr.A[p - 1] * this.nbw : 0, p < NB - 1 ? fr.A[p + 1] * this.nbw : 0);
        if (b > base) base = b;
      }
      const a = after.A[p];
      let d;
      if (mode === 'log') d = Math.log1p(this.g2 * a / ref) - Math.log1p(this.g2 * base / ref);
      else if (mode === 'pow') d = Math.pow(a / ref, this.pw) - Math.pow(base / ref, this.pw);
      else d = (a - base) / ref;
      vec[p] = d > 0 ? d : 0;
    }
    return blurBass(vec);
  }
}

// ---------------------------------------------------------------- follower
// Decision rules, in order, for each onset:
//  1. it clearly matches one of the next few events     -> advance there
//  2. it matches the event we are already on             -> ignore (re-trigger)
//  3. it clearly is a different pitch                    -> wrong note
//  4. otherwise (weak evidence, e.g. a note re-struck while still ringing
//     under the pedal)                                    -> assume it was right
// After several wrong/uncertain onsets in a row we search the whole movement.
export class Follower {
  /**
   * @param {object} score  parsed data/score.json
   * @param {object} opts   {from, to (event indexes, inclusive), autoLocate}
   */
  constructor(score, opts = {}) {
    this.score = score;
    this.events = score.events;
    this.n = this.events.length;
    this.templates = this.events.map((e) => chordTemplate(e.n.map((x) => x[0])));
    this.pitchSets = this.events.map((e) => e.n.map((x) => x[0]));
    this.from = opts.from ?? 0;
    this.to = opts.to ?? this.n - 1;
    this.autoLocate = opts.autoLocate ?? true;
    this.match = opts.matchThreshold ?? 0.35;
    this.lookahead = opts.lookahead ?? 5;
    this.skipPenalty = opts.skipPenalty ?? 0.1;
    this.tempoWeight = opts.tempoWeight ?? 0.15;
    this.listeners = {};
    this.reset();
  }

  on(type, fn) { (this.listeners[type] ||= []).push(fn); return this; }
  emit(type, data) { for (const fn of this.listeners[type] || []) fn(data); }

  reset(pos = this.from - 1) {
    this.pos = pos;            // index of the last event heard (from-1 = waiting)
    this.misses = 0;           // consecutive wrong onsets
    this.unsure = 0;           // consecutive low-confidence advances
    this.history = [];         // recent onsets
    this.times = [];           // [{i, t}] confidently matched event times (tempo)
    this.lastT = null;         // time of the last advance
    this.started = false;
    this.streak = 0;
  }

  /** Manually place the follower just before event i (the player tapped a bar). */
  jumpTo(i) {
    this.pos = Math.max(this.from, i) - 1;
    this.started = true;
    this.misses = 0; this.unsure = 0;
    this.times = []; this.lastT = null;
  }

  setRange(from, to) {
    this.from = from; this.to = to;
    this.reset(from - 1);
  }

  /** Seconds per quarter note from recent confident matches (null if unknown). */
  tempo() {
    const pts = this.times.slice(-12);
    if (pts.length < 5) return null;
    let sq = 0, st = 0;
    for (const p of pts) { sq += this.events[p.i].q; st += p.t; }
    const mq = sq / pts.length, mt = st / pts.length;
    let num = 0, den = 0;
    for (const p of pts) {
      const dq = this.events[p.i].q - mq;
      num += dq * (p.t - mt); den += dq * dq;
    }
    if (den <= 0) return null;
    const spq = num / den;
    return spq > 0.15 && spq < 4 ? spq : null;
  }

  _span(a, b) {
    const out = new Float32Array(NB);
    for (let i = a; i <= b; i++) {
      const t = this.templates[i];
      for (let k = 0; k < NB; k++) out[k] += t[k];
    }
    return out;
  }

  /** Process one onset from the Analyzer. Returns a result object. */
  onset(o) {
    this.history.push(o);
    if (this.history.length > 10) this.history.shift();
    if (!this.started) return this._waitStart(o);
    const res = this._local(o);
    if (res.type === 'advance') {
      if (res.unsure) this.unsure++; else this.unsure = 0;
      this.misses = 0;
    } else if (res.type === 'wrong' || res.type === 'unclear') {
      this.misses++;
    }
    if (this.autoLocate && (this.misses >= 3 || this.unsure >= 5)) {
      const found = this._relocate(true);
      if (found) return found;
    }
    return res;
  }

  _waitStart(o) {
    // expecting the first event of the range (allow a missed first onset)
    const first = this.from;
    for (let k = first; k <= Math.min(this.to, first + 2); k++) {
      const sim = Math.max(cosine(o.vec, this.templates[k]), cosine(o.vec, this._span(first, k)));
      // when we may also be starting anywhere else, demand a convincing match
      const need = this.match + (this.autoLocate ? 0.2 : 0.05) + (k === first ? 0 : 0.05);
      if (sim >= need) return this._advance(k, o, sim, false);
    }
    if (this.autoLocate && this.history.length >= 5) {
      const found = this._relocate(false);
      if (found) return found;
    }
    return { type: 'waiting', t: o.t };
  }

  _local(o) {
    const { pos, to } = this;
    const spq = this.tempo();
    const first = pos + 1;
    if (first > to) return { type: 'stay', pos, sim: 0, t: o.t };
    let best = null;
    for (let k = first; k <= Math.min(to, pos + this.lookahead); k++) {
      const single = cosine(o.vec, this.templates[k]);
      const span = k > first ? cosine(o.vec, this._span(first, k)) : single;
      const sim = Math.max(single, span);
      let score = sim - this.skipPenalty * (k - first);
      if (spq && this.lastT !== null && pos >= 0) {
        // compare elapsed time with what the score expects at this tempo
        const expected = (this.events[k].q - this.events[pos].q) * spq;
        const actual = o.t - this.lastT;
        if (expected > 0) score -= this.tempoWeight * Math.min(2, Math.abs(Math.log((actual + 0.05) / (expected + 0.05))));
      }
      if (!best || score > best.score) best = { k, sim, score };
    }
    let stay = pos >= 0 ? cosine(o.vec, this.templates[pos]) : 0;
    // a re-trigger of the current event only makes sense shortly after it;
    // once the next note is due, prefer moving on
    const ioi = this.lastT === null ? Infinity : o.t - this.lastT;
    const expectedIoi = spq && pos >= 0 ? (this.events[first].q - this.events[pos].q) * spq : 0.2;
    if (ioi > 0.6 * expectedIoi) stay -= 0.15;

    // 1. clear match ahead
    if (best.sim >= this.match && best.score >= stay - 0.02) {
      return this._advance(best.k, o, best.sim, false);
    }
    // 2. the current event again (a chord rolled, or a double trigger)
    if (stay >= this.match) return { type: 'stay', pos, sim: stay, t: o.t };

    // 3. clearly a different note? Remove what the expected event explains
    //    and see whether a strong, unexpected pitch is left over.
    const wrong = this._wrongNote(o.vec, best.sim >= 0.3 ? best.k : first);
    if (wrong && this.streak < 2) {
      // we are not sure where the player is: don't blame them, just count it
      return { type: 'unclear', expected: first, heard: wrong.heard, sim: best.sim, t: o.t };
    }
    if (wrong) {
      const partial = best.k === first && best.sim >= 0.2;  // right chord, one bad note
      const res = { type: 'wrong', expected: first, heard: wrong.heard, sim: best.sim, t: o.t, partial };
      this.emit('wrong', res);
      if (partial) { const adv = this._advance(first, o, best.sim, true); adv.wrong = res; return adv; }
      return res;
    }
    // 4. weak evidence: assume the expected note, unless it came implausibly soon
    if (ioi >= Math.max(0.07, 0.45 * expectedIoi)) return this._advance(first, o, best.sim, true);
    return { type: 'stay', pos, sim: stay, t: o.t };
  }

  // Strong pitch in the onset that the score does not explain, or null.
  // `ref` is the event the onset most likely belongs to.
  _wrongNote(vec, ref) {
    let vv = 0;
    for (let i = 0; i < NB; i++) vv += vec[i] * vec[i];
    const norm = Math.sqrt(vv);
    if (norm < 0.12) return null;                         // too weak to judge
    const T = this.templates[ref];
    let vt = 0, tt = 0;
    for (let i = 0; i < NB; i++) { vt += vec[i] * T[i]; tt += T[i] * T[i]; }
    const a = tt > 0 ? Math.max(0, vt / tt) : 0;
    const r = new Float32Array(NB);
    for (let i = 0; i < NB; i++) r[i] = Math.max(0, vec[i] - a * T[i]);
    const heard = guessPitch(r);
    if (heard < 0) return null;
    const H = noteTemplate(heard);
    let rh = 0, hh = 0, rr = 0;
    for (let i = 0; i < NB; i++) { rh += r[i] * H[i]; hh += H[i] * H[i]; rr += r[i] * r[i]; }
    const fit = rh / Math.sqrt(hh * rr + 1e-12);          // the residual looks like one note
    const share = (rh * rh) / (hh * vv + 1e-12);          // ... carrying this much of the onset
    if (fit < (norm < 0.25 ? 0.62 : 0.55) || share < 0.3) return null;
    // low guesses are unreliable (bass partials, poor resolution): be strict
    if (heard < 48 && (fit < 0.72 || share < 0.45)) return null;
    // that note (or its octave) belongs to the surrounding events -> not wrong.
    // Bass notes often show up as their 3rd/4th harmonic, so allow those too.
    // (a generous window: if we are lagging a little, the note may be due soon)
    for (let k = Math.max(0, Math.min(ref, this.pos) - 1); k <= Math.min(this.to, Math.max(ref, this.pos) + 5); k++) {
      for (const m of this.pitchSets[k]) {
        const d = heard - m;
        if (d === 0 || d === 12 || d === -12) return null;
        if (m < 48 && (d === 19 || d === 24)) return null;
      }
    }
    return { heard, fit, share };
  }

  _advance(k, o, sim, unsure) {
    const from = this.pos + 1;
    const prevT = this.lastT;
    this.pos = k;
    this.started = true;
    this.lastT = o.t;
    this.streak = unsure ? 0 : (this.streak || 0) + 1;   // consecutive confident matches
    if (!unsure) {
      this.times.push({ i: k, t: o.t });
      if (this.times.length > 40) this.times.shift();
    }
    const res = { type: 'advance', from, pos: k, sim, t: o.t, unsure, prevT };
    this.emit('advance', res);
    if (k >= this.to) this.emit('end', res);
    return res;
  }

  // Find the position whose recent events best explain the recent onsets.
  _relocate(started) {
    const H = this.history;
    const m = Math.min(H.length, 6);
    if (m < 4) return null;
    const pathScore = (e) => {
      let s = 0;
      for (let i = 0; i < m; i++) s += cosine(H[H.length - 1 - i].vec, this.templates[e - i]);
      return s / m;
    };
    let best = null;
    const cands = [];
    for (let e = this.from + m - 1; e <= this.to; e++) {
      let s = pathScore(e);
      // prefer positions near where we are (repeated patterns are ambiguous)
      const anchor = started ? this.pos : this.from;
      s -= Math.min(0.06, Math.abs(e - anchor) * 0.001);
      cands.push({ e, s });
      if (!best || s > best.s) best = { e, s };
    }
    if (!best || best.s < this.match + (started ? 0.05 : 0.1)) return null;
    if (!started) {
      // before we have heard anything familiar, insist on an unambiguous place
      if (H.length < 6) return null;
      let second = 0;
      for (const c of cands) if (Math.abs(c.e - best.e) > 6 && c.s > second) second = c.s;
      if (best.s - second < 0.04) return null;
    }
    if (started) {
      const here = this.pos >= this.from + m - 1 ? pathScore(this.pos) : 0;
      if (best.s - here < 0.12 || Math.abs(best.e - this.pos) <= 2) return null;
    }
    const prevPos = this.pos;
    this.misses = 0; this.unsure = 0;
    this.times = [];
    const res = this._advance(best.e, H[H.length - 1], best.s, false);
    res.relocated = true;
    res.prevPos = prevPos;
    this.emit('relocate', res);
    return res;
  }
}
