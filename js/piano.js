// Reference playback with real grand-piano samples (Salamander Grand Piano,
// CC-BY 3.0, Alexander Holm), one sample every minor third, re-pitched.

import { audioContext } from './audio.js';

const FILES = ['Fs1', 'A1', 'C2', 'Ds2', 'Fs2', 'A2', 'C3', 'Ds3', 'Fs3', 'A3', 'C4', 'Ds4', 'Fs4', 'A4', 'C5', 'Ds5', 'Fs5', 'A5', 'C6', 'Ds6'];
const PC = { C: 0, Ds: 3, Fs: 6, A: 9 };
const fileMidi = (f) => 12 * (Number(f.slice(-1)) + 1) + PC[f.slice(0, -1)];

export class Piano {
  constructor() {
    this.ctx = audioContext();
    this.buffers = new Map(); // midi -> AudioBuffer
    this.loading = null;
    this.voices = new Set();
    this.out = this.ctx.createGain();
    this.out.gain.value = 0.9;
    // a touch of room
    const conv = this.ctx.createConvolver();
    conv.buffer = this._impulse(2.2);
    const wet = this.ctx.createGain();
    wet.gain.value = 0.22;
    this.out.connect(this.ctx.destination);
    this.out.connect(conv);
    conv.connect(wet);
    wet.connect(this.ctx.destination);
  }

  _impulse(seconds) {
    const sr = this.ctx.sampleRate, n = Math.floor(sr * seconds);
    const buf = this.ctx.createBuffer(2, n, sr);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 3.2);
    }
    return buf;
  }

  load(onProgress) {
    if (this.loading) return this.loading;
    let done = 0;
    this.loading = Promise.all(FILES.map(async (f) => {
      const res = await fetch(new URL(`../audio/piano/${f}.mp3`, import.meta.url));
      const data = await res.arrayBuffer();
      const buf = await new Promise((resolve, reject) => this.ctx.decodeAudioData(data, resolve, reject));
      this.buffers.set(fileMidi(f), buf);
      done++;
      if (onProgress) onProgress(done / FILES.length);
    })).catch((err) => { this.loading = null; throw err; });
    return this.loading;
  }

  get ready() { return this.buffers.size === FILES.length; }

  /** Schedule one note. Returns a handle with stop(when). */
  play(midi, when, duration, velocity = 0.6) {
    let best = null;
    for (const m of this.buffers.keys()) if (best === null || Math.abs(m - midi) < Math.abs(best - midi)) best = m;
    if (best === null) return null;
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffers.get(best);
    src.playbackRate.value = Math.pow(2, (midi - best) / 12);
    const g = this.ctx.createGain();
    const v = Math.max(0.02, Math.min(1, velocity));
    g.gain.setValueAtTime(v * v, when);
    const end = when + duration;
    g.gain.setValueAtTime(v * v, end);
    g.gain.exponentialRampToValueAtTime(0.0005, end + 0.35);
    src.connect(g);
    g.connect(this.out);
    src.start(when);
    src.stop(end + 0.4);
    const voice = { src, g };
    this.voices.add(voice);
    src.onended = () => { this.voices.delete(voice); try { g.disconnect(); } catch { /* */ } };
    return voice;
  }

  stopAll() {
    const t = this.ctx.currentTime;
    for (const v of this.voices) {
      try {
        v.g.gain.cancelScheduledValues(t);
        v.g.gain.setValueAtTime(v.g.gain.value, t);
        v.g.gain.exponentialRampToValueAtTime(0.0005, t + 0.12);
        v.src.stop(t + 0.15);
      } catch { /* already stopped */ }
    }
  }
}

/** Plays a range of score events, reporting which event is sounding. */
export class ScorePlayer {
  constructor(piano, score) {
    this.piano = piano;
    this.score = score;
    this.events = score.events;
    this.timer = null;
    this.queue = []; // [{i, time}] scheduled, not yet reported
    this.onEvent = null;
    this.onEnd = null;
    this.playing = false;
    // when does the pedal change after each event? (next bass onset)
    this.pedalUntil = this.events.map((e, i) => {
      for (let j = i + 1; j < this.events.length; j++) {
        if (this.events[j].n.some((n) => n[1] === 2)) return this.events[j].q;
      }
      return e.q + 4;
    });
  }

  /** spq = seconds per quarter note */
  start(from, to, spq, loop = false) {
    this.stop();
    const ctx = this.piano.ctx;
    this.from = from; this.to = to; this.spq = spq; this.loop = loop;
    this.next = from;
    this.t0 = ctx.currentTime + 0.6 - this.events[from].q * spq;
    this.segments = [{ at: -Infinity, t0: this.t0, spq }];
    this.playing = true;
    this._schedule();
    this.timer = setInterval(() => this._schedule(), 50);
    const tick = () => {
      if (!this.playing) return;
      const now = ctx.currentTime;
      while (this.queue.length && this.queue[0].time <= now + 0.01) {
        const ev = this.queue.shift();
        if (this.onEvent) this.onEvent(ev.i);
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  setTempo(spq) {
    if (!this.playing) { this.spq = spq; return; }
    // keep the current musical position while changing speed
    const ctx = this.piano.ctx;
    const q = (ctx.currentTime - this.t0) / this.spq;
    this.spq = spq;
    this.t0 = ctx.currentTime - q * spq;
    this.segments.push({ at: ctx.currentTime, t0: this.t0, spq });
  }

  /** Score position (quarter notes) sounding at audio time `time`. */
  positionAt(time) {
    let seg = this.segments[0];
    for (const s of this.segments) if (s.at <= time) seg = s;
    return (time - seg.t0) / seg.spq;
  }

  _schedule() {
    const ctx = this.piano.ctx;
    const horizon = ctx.currentTime + 0.3;
    while (this.playing) {
      if (this.next > this.to) {
        if (!this.loop) {
          const endAt = this.t0 + (this.events[this.to].q + 1) * this.spq;
          if (ctx.currentTime > endAt) { this.stop(); if (this.onEnd) this.onEnd(); }
          return;
        }
        // loop: restart one beat after the end
        const endQ = this.events[this.to].q + 1;
        this.t0 = this.t0 + (endQ - this.events[this.from].q) * this.spq;
        this.segments.push({ at: this.t0 + this.events[this.from].q * this.spq - 0.5 * this.spq, t0: this.t0, spq: this.spq });
        if (this.segments.length > 50) this.segments.splice(1, 1);
        this.next = this.from;
      }
      const e = this.events[this.next];
      const when = this.t0 + e.q * this.spq;
      if (when > horizon) return;
      for (const [midi, staff, layer, durQ] of e.n) {
        const holdQ = Math.max(durQ, this.pedalUntil[this.next] - e.q);
        const melody = staff === 1 && layer === 1 && durQ > 0.4 && e.n.length > 1;
        const vel = staff === 2 ? 0.5 : melody ? 0.62 : 0.36;
        this.piano.play(midi, Math.max(when, ctx.currentTime), holdQ * this.spq, vel);
      }
      this.queue.push({ i: this.next, time: when });
      this.next++;
    }
  }

  stop() {
    this.playing = false;
    clearInterval(this.timer);
    cancelAnimationFrame(this.raf);
    this.queue = [];
    this.piano.stopAll();
  }
}
