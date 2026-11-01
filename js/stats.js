// Turn a take's follower log into practice feedback.
//
// Log entries (compact arrays, stored with each take):
//   ['a', t, pos, from, unsure]   advanced to event `pos` (events from..pos heard)
//   ['w', t, expected, heard]     a wrong note was heard where `expected` was due
//   ['r', t, pos, prevPos]        the follower relocated (player jumped)

// 100% speed = the edition's marking, quarter note = 54 per minute (half
// note = 27): about 5 minutes for the whole movement, like most recordings.
export const REF_HALF = 27;
const pct = (half) => Math.round((half / REF_HALF) * 100);

const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function computeReport(score, log, duration) {
  const ev = score.events;
  const reached = new Map();      // event -> time first heard
  const wrong = new Map();        // event -> count
  const hes = new Set();          // events preceded by a hesitation
  const steps = [];               // {i, dt, dq, spq}
  let prev = null;                // last confident single-step advance
  const recent = [];
  let relocations = 0;

  for (const e of log) {
    if (e[0] === 'w') {
      wrong.set(e[2], (wrong.get(e[2]) || 0) + 1);
      continue;
    }
    if (e[0] === 'r') {
      relocations++;
      if (!reached.has(e[2])) reached.set(e[2], e[1]);
      prev = { pos: e[2], t: e[1] };
      continue;
    }
    if (e[0] !== 'a') continue;
    const [, t, pos, from] = e;
    for (let i = from; i <= pos; i++) if (!reached.has(i)) reached.set(i, t);
    if (prev && pos > prev.pos && pos - prev.pos <= 2) {
      const dq = ev[pos].q - ev[prev.pos].q;
      const dt = t - prev.t;
      if (dq > 0 && dt > 0) {
        const spq = dt / dq;
        const ref = median(recent);
        if (ref && spq > 2.1 * ref && dt > 0.6) hes.add(pos);
        else {
          steps.push({ i: pos, dt, dq, spq });
          recent.push(spq);
          if (recent.length > 12) recent.shift();
        }
      }
    }
    prev = { pos, t };
  }

  // per measure
  const measures = [];
  for (const m of score.measures) {
    const idx = [];
    ev.forEach((e, i) => { if (e.m === m.n) idx.push(i); });
    const heard = idx.filter((i) => reached.has(i)).length;
    if (!idx.length || heard / idx.length < 0.5) { measures.push(null); continue; }
    const w = idx.reduce((s, i) => s + (wrong.get(i) || 0), 0);
    const h = idx.filter((i) => hes.has(i)).length;
    const st = steps.filter((s) => ev[s.i].m === m.n);
    const spqs = st.map((s) => s.spq);
    const spq = median(spqs);
    // evenness: spread of the triplet pulse inside the bar
    const trip = st.filter((s) => Math.abs(s.dq - 1 / 3) < 0.01).map((s) => s.spq);
    let uneven = null;
    if (trip.length >= 5) {
      const mean = trip.reduce((a, b) => a + b, 0) / trip.length;
      const sd = Math.sqrt(trip.reduce((a, b) => a + (b - mean) ** 2, 0) / trip.length);
      uneven = sd / mean;
    }
    // (timing measured from audio has ~2-4% jitter of its own, hence the allowance)
    const score100 = Math.max(0, Math.round(100 - (w * 12 + h * 10 + (uneven ? Math.max(0, uneven - 0.12) * 150 : 0))));
    measures.push({
      n: m.n, notes: idx.length, heard, wrong: w, hesitations: h,
      halfBpm: spq ? 30 / spq : null, uneven, score: score100,
    });
  }

  const played = measures.filter(Boolean);
  const totalWrong = played.reduce((s, m) => s + m.wrong, 0);
  const totalHes = played.reduce((s, m) => s + m.hesitations, 0);
  const tempos = played.map((m) => m.halfBpm).filter(Boolean);
  const unevens = played.map((m) => m.uneven).filter((u) => u !== null);
  const notes = played.reduce((s, m) => s + m.notes, 0);
  const accuracy = notes ? Math.max(0, Math.round(100 * (1 - (totalWrong + 0.5 * totalHes) / notes))) : 0;
  const tempo = median(tempos);
  const lo = tempos.length ? Math.min(...tempos) : null;
  const hi = tempos.length ? Math.max(...tempos) : null;
  const evenness = unevens.length ? Math.max(0, Math.min(100, Math.round(100 * (1 - Math.max(0, median(unevens) - 0.04) * 3)))) : null;
  const overall = played.length
    ? Math.round(played.reduce((s, m) => s + m.score, 0) / played.length) : 0;

  const first = played.length ? played[0].n : null;
  const last = played.length ? played[played.length - 1].n : null;

  // weakest stretches: rank measures, merge neighbours into ranges
  const weak = played
    .filter((m) => m.score < 90)
    .sort((a, b) => a.score - b.score)
    .slice(0, 6)
    .map((m) => m.n)
    .sort((a, b) => a - b);
  const ranges = [];
  for (const n of weak) {
    const r = ranges[ranges.length - 1];
    if (r && n - r[1] <= 1) r[1] = n; else ranges.push([n, n]);
  }

  return {
    duration, first, last, measuresPlayed: played.length, notes,
    wrong: totalWrong, hesitations: totalHes, relocations,
    accuracy, overall, tempo, tempoLo: lo, tempoHi: hi, evenness,
    measures, focus: ranges.slice(0, 3),
    tips: tips({ played, tempo, lo, hi, evenness, ranges, totalWrong, totalHes }),
  };
}

function tips({ played, tempo, lo, hi, evenness, ranges, totalWrong, totalHes }) {
  const out = [];
  if (!played.length) {
    out.push('Not enough of the piece was recognised to give feedback. Check the microphone level and play a little louder or closer.');
    return out;
  }
  for (const [a, b] of ranges.slice(0, 2)) {
    const ms = played.filter((m) => m.n >= a && m.n <= b);
    const w = ms.reduce((s, m) => s + m.wrong, 0);
    const h = ms.reduce((s, m) => s + m.hesitations, 0);
    const what = [w ? `${w} wrong note${w > 1 ? 's' : ''}` : '', h ? `${h} hesitation${h > 1 ? 's' : ''}` : '']
      .filter(Boolean).join(' and ') || 'uneven triplets';
    const label = a === b ? `m. ${a}` : `mm. ${a}–${b}`;
    out.push(`${label}: ${what}. Loop this spot at a slower speed (try ${Math.max(20, Math.round(pct(tempo || REF_HALF * 0.6) * 0.75 / 5) * 5)}%) with “Wait for me” on, until it feels easy. Then speed up.`);
  }
  if (lo && hi && hi - lo > 10) {
    out.push(`Your speed went up and down (between ${pct(lo)}% and ${pct(hi)}%). This piece wants a calm, steady pulse: turn “Wait for me” off so the notes fall at an even speed, and play along with them.`);
  }
  if (evenness !== null && evenness < 75) {
    out.push('The flowing three-note groups (right hand) are a bit uneven. Play the right hand alone and aim for three equal notes per beat, all equally soft.');
  }
  if (tempo && pct(tempo) > 125) {
    out.push(`At ${pct(tempo)}% you are on the fast side. Beethoven asks for a slow, sustained tempo (Adagio sostenuto); most pianists play it around 85–110%.`);
  }
  if (!totalWrong && !totalHes && played.length >= 8) {
    out.push('Clean run. Next goal: shape the melody: let the top notes sing a little louder than the quiet flowing notes underneath.');
  }
  if (!out.length) {
    out.push('No problems found in these bars. Raise the speed by 5–10%, or try a longer section.');
  }
  return out;
}

/** Merge reports from many takes into a per-measure picture. */
export function aggregate(score, takes) {
  const per = score.measures.map((m) => ({ n: m.n, plays: 0, scoreSum: 0, recent: [] }));
  for (const t of takes) {
    if (!t.report) continue;
    t.report.measures.forEach((m, i) => {
      if (!m) return;
      per[i].plays++;
      per[i].scoreSum += m.score;
      if (per[i].recent.length < 5) per[i].recent.push(m.score);
    });
  }
  return per.map((p) => ({
    n: p.n, plays: p.plays,
    avg: p.plays ? p.scoreSum / p.plays : null,
    recent: p.recent.length ? p.recent.reduce((a, b) => a + b, 0) / p.recent.length : null,
  }));
}

/** Event index for a playback time in a take (for score sync). */
export function positionAt(log, t) {
  let pos = -1;
  for (const e of log) {
    if (e[1] > t) break;
    if (e[0] === 'a' || e[0] === 'r') pos = e[2];
  }
  return pos;
}
