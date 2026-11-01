// Offline evaluation: run the engine over rendered performances and compare
// with ground truth.  usage: node tests/eval.mjs DIR [scenario ...]
import fs from 'node:fs';
import path from 'node:path';
import { Analyzer, Follower, midiName } from '../js/engine.js';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const score = JSON.parse(fs.readFileSync(path.join(root, 'data/score.json'), 'utf8'));

export function readWav(file) {
  const b = fs.readFileSync(file);
  let p = 12, sr = 0, ch = 1, bits = 16, data = null;
  while (p < b.length) {
    const id = b.toString('ascii', p, p + 4), size = b.readUInt32LE(p + 4);
    if (id === 'fmt ') { ch = b.readUInt16LE(p + 10); sr = b.readUInt32LE(p + 12); bits = b.readUInt16LE(p + 22); }
    if (id === 'data') data = b.subarray(p + 8, p + 8 + size);
    p += 8 + size + (size & 1);
  }
  const n = data.length / 2 / ch, out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = data.readInt16LE(i * 2 * ch) / 32768;
  return { sr, samples: out };
}

export function run(wav, truth, opts = {}) {
  const { sr, samples } = readWav(wav);
  const gain = Number(process.env.GAIN || 1);
  const noise = Number(process.env.NOISE || 0);
  let seed = 12345; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  if (gain !== 1 || noise) for (let i = 0; i < samples.length; i++) samples[i] = samples[i] * gain + noise * (rnd() * 2 - 1) * 1.7;
  const an = new Analyzer(sr, opts.analyzer);
  const fo = new Follower(score, { ...(process.env.FOLLOW ? JSON.parse(process.env.FOLLOW) : {}), ...opts.follower });
  const onsets = [], results = [];
  const block = 128;
  for (let i = 0; i < samples.length; i += block) {
    for (const o of an.push(samples.subarray(i, i + block))) {
      onsets.push(o);
      results.push(fo.onset(o));
    }
  }
  return { onsets, results, fo };
}

function evaluate(name, dir, opts) {
  const truth = JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'));
  const { onsets, results, fo } = run(path.join(dir, name + '.wav'), truth, opts);
  const T = truth.truth;
  // onset detection: unique physical onsets (merge truth onsets < 60ms apart)
  const phys = [];
  for (const x of T) if (!phys.length || x.t - phys[phys.length - 1] > 0.06) phys.push(x.t);
  let hit = 0; const offs = [];
  for (const t of phys) {
    const o = onsets.find((o) => Math.abs(o.t - t) < 0.07);
    if (o) { hit++; offs.push(o.t - t); }
  }
  const meanOff = offs.reduce((a, b) => a + b, 0) / Math.max(1, offs.length);
  // tracking: was each correctly performed event reached close to its time?
  const reached = new Map(); // event -> times at which follower reached it
  for (const r of results) {
    if (r.type !== 'advance') continue;
    for (let i = r.relocated ? r.pos : r.from; i <= r.pos; i++) {
      if (!reached.has(i)) reached.set(i, []);
      reached.get(i).push(r.t);
    }
  }
  let ok = 0, okTotal = 0; const lost = [];
  for (const x of T) {
    if (x.kind !== 'ok') continue;
    okTotal++;
    const ts = reached.get(x.event) || [];
    if (ts.some((t) => t > x.t - 0.12 && t < x.t + 0.5)) ok++;
    else lost.push(x);
  }
  const wrong = results.filter((r) => r.type === 'wrong');
  const mistakes = T.filter((x) => x.kind !== 'ok');
  const caught = mistakes.filter((m) => wrong.some((w) => Math.abs(w.t - m.t) < 0.35) ||
    false);
  const falseAlarms = wrong.filter((w) => !mistakes.some((m) => Math.abs(w.t - m.t) < 0.35));
  const relocs = results.filter((r) => r.relocated).length;
  console.log(`${name.padEnd(9)} onsets ${hit}/${phys.length} (det ${onsets.length}, off ${(meanOff * 1000).toFixed(0)}ms)` +
    `  tracked ${ok}/${okTotal} = ${(100 * ok / okTotal).toFixed(1)}%` +
    `  mistakes caught ${caught.length}/${mistakes.length}  false alarms ${falseAlarms.length}` +
    `  relocations ${relocs}  final pos ${fo.pos}/${score.events.length - 1}`);
  if (opts.verbose) {
    for (const x of lost.slice(0, 25)) console.log('   lost', x.event, 'm' + x.m, x.t.toFixed(2), x.played.map(midiName).join(' '));
    for (const w of falseAlarms.slice(0, 15)) console.log('   false', w.expected, 'm' + score.events[w.expected].m, w.t.toFixed(2), 'sim', w.sim.toFixed(2), 'heard', midiName(w.heard));
  }
  return { ok, okTotal, falseAlarms: falseAlarms.length, caught: caught.length, mistakes: mistakes.length };
}

if (process.argv[1].endsWith('eval.mjs')) {
  const dir = process.argv[2] || process.env.PERF_DIR;
  if (!dir) { console.error('usage: node tests/eval.mjs DIR [scenario...]'); process.exit(2); }
  const names = process.argv.slice(3).filter((a) => !a.startsWith('-'));
  const verbose = process.argv.includes('-v');
  for (const n of names.length ? names : ['clean', 'slow', 'mistakes', 'start32', 'restart', 'learner']) {
    evaluate(n, dir, { verbose });
  }
}
