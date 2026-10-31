// Fast self-contained checks for the recognition engine (no audio files
// needed): synthesise piano-like tones for the opening bars and make sure
// the follower keeps up, and that a clearly wrong note is reported.
//   node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Analyzer, Follower, midiToFreq } from '../js/engine.js';

const score = JSON.parse(fs.readFileSync(new URL('../data/score.json', import.meta.url), 'utf8'));
const SR = 48000;

function render(notes, seconds) {
  const out = new Float32Array(Math.ceil(seconds * SR));
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5;
  for (const { t, midi, dur, vel } of notes) {
    const f0 = midiToFreq(midi);
    const start = Math.floor(t * SR);
    const len = Math.min(out.length - start, Math.floor((dur + 0.3) * SR));
    for (let h = 1; h <= 8; h++) {
      const f = h * f0 * Math.sqrt(1 + 0.0004 * h * h);
      if (f > SR / 2.2) break;
      const amp = vel / h ** 1.1 * (midi < 40 && h === 1 ? 0.3 : 1);
      const decay = 1.2 + h * 0.6;
      const w = (2 * Math.PI * f) / SR;
      for (let i = 0; i < len; i++) {
        const tt = i / SR;
        const env = Math.exp(-decay * tt) * Math.min(1, i / 96) * (tt > dur ? Math.exp(-(tt - dur) * 25) : 1);
        out[start + i] += amp * env * Math.sin(w * i);
      }
    }
  }
  for (let i = 0; i < out.length; i++) out[i] = out[i] * 0.1 + rnd() * 0.0005;
  return out;
}

function perform(fromEv, toEv, spq, tweak = () => {}) {
  const notes = [];
  const truth = [];
  const ev = score.events;
  const t0 = 0.5;
  for (let i = fromEv; i <= toEv; i++) {
    const t = t0 + (ev[i].q - ev[fromEv].q) * spq;
    let ns = ev[i].n.map((n) => ({ t, midi: n[0], dur: Math.max(n[3] * spq, 2 * spq), vel: n[1] === 2 ? 0.8 : 0.5 }));
    ns = tweak(i, ns) || ns;
    notes.push(...ns);
    truth.push({ i, t });
  }
  const end = truth[truth.length - 1].t + 2;
  return { audio: render(notes, end), truth };
}

function run(audio, opts = {}) {
  const an = new Analyzer(SR);
  const fo = new Follower(score, opts);
  const results = [];
  for (let i = 0; i < audio.length; i += 1024) {
    for (const o of an.push(audio.subarray(i, i + 1024))) results.push(fo.onset(o));
  }
  return { fo, results };
}

test('follows the opening bars', () => {
  const to = score.events.findIndex((e) => e.m === 7) - 1;
  const { audio, truth } = perform(0, to, 0.6);
  const { fo, results } = run(audio, { autoLocate: false });
  const reached = new Set();
  for (const r of results) if (r.type === 'advance') for (let i = r.from; i <= r.pos; i++) reached.add(i);
  const ratio = truth.filter((x) => reached.has(x.i)).length / truth.length;
  assert.ok(ratio > 0.9, `reached ${(ratio * 100).toFixed(1)}% of events`);
  assert.ok(fo.pos >= to - 1, `ended at ${fo.pos}, expected ~${to}`);
  const wrong = results.filter((r) => r.type === 'wrong').length;
  assert.ok(wrong <= 2, `${wrong} false wrong notes`);
});

test('reports a clearly wrong melody note', () => {
  const from = score.events.findIndex((e) => e.m === 5);
  const to = score.events.findIndex((e) => e.m === 9) - 1;
  // in bar 7 play the triplet note a semitone too high, loudly
  const target = score.events.findIndex((e, i) => i > from && e.m === 7 && e.n.length === 1 && e.q % 1 > 0.2);
  const { audio } = perform(from, to, 0.6, (i, ns) => {
    if (i === target) return ns.map((n) => ({ ...n, midi: n.midi + 1, vel: 0.8 }));
    return null;
  });
  const { results } = run(audio, { from, autoLocate: false });
  const hits = results.filter((r) => r.type === 'wrong' && Math.abs(r.expected - target) <= 1);
  assert.ok(hits.length >= 1, 'the wrong note was not reported');
  assert.equal(hits[0].heard, score.events[target].n[0][0] + 1);
});

test('finds the place when starting mid-piece', () => {
  const from = score.events.findIndex((e) => e.m === 32);
  const to = score.events.findIndex((e) => e.m === 36) - 1;
  const { audio } = perform(from, to, 0.6);
  const { fo } = run(audio, { autoLocate: true });
  assert.ok(Math.abs(fo.pos - to) <= 3, `ended at ${fo.pos}, expected ~${to}`);
});
