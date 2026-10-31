import { Analyzer, Follower, LO, midiName } from './engine.js';
import { Mic, unlockAudio } from './audio.js';
import { Piano, ScorePlayer } from './piano.js';
import { ScoreView } from './score-view.js';
import { Keyboard } from './keyboard.js';
import * as store from './store.js';
import { computeReport, aggregate, positionAt } from './stats.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const PRESETS = [
  { label: 'Whole piece', from: 1, to: 69 },
  { label: 'Opening', from: 1, to: 4 },
  { label: 'First theme', from: 5, to: 22 },
  { label: 'Middle section', from: 23, to: 41 },
  { label: 'Return of the theme', from: 42, to: 59 },
  { label: 'Coda', from: 60, to: 69 },
];

const app = {
  score: null,
  settings: store.loadSettings(),
  section: { from: 1, to: 69, loop: false },
  mode: 'idle',          // idle | starting | running | stopping | listening | replay
  view: 'practice',
  firstEv: [], lastEv: [],
};

// ------------------------------------------------------------------ boot
async function boot() {
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
  }
  applyPaper();
  const res = await fetch(new URL('../data/score.json', import.meta.url));
  app.score = await res.json();
  const nM = app.score.measures.length;
  app.score.events.forEach((e, i) => {
    if (app.firstEv[e.m] === undefined) app.firstEv[e.m] = i;
    app.lastEv[e.m] = i;
  });
  app.section.to = nM;

  app.view_ = new ScoreView($('#score-scroll'), $('#score'), app.score);
  app.view_.onMeasureTap = onMeasureTap;
  app.kb = new Keyboard($('#keyboard'));
  await relayout();
  window.addEventListener('resize', debounce(relayout, 250));

  wireUi();
  updateSectionUi();
  showIdle();
  maybeInstallHint();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      unlockAudio();
      if (app.mode === 'running' || app.mode === 'listening') wake(true);
    }
  });
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

async function relayout() {
  const w = $('#score-scroll').clientWidth;
  const per = ScoreView.layoutFor(w, app.settings.perLine);
  await app.view_.load(per);
}

function applyPaper() {
  $('#score').classList.toggle('night', app.settings.paper === 'night');
}

// ------------------------------------------------------------------ UI wiring
function wireUi() {
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  $('#btn-go').addEventListener('click', () => {
    if (app.mode === 'running') stopPractice();
    else if (app.mode === 'idle' || app.mode === 'listening') startPractice();
  });
  $('#btn-listen').addEventListener('click', toggleListen);
  $('#btn-section').addEventListener('click', () => openSheet('#sheet-section'));
  $('#btn-settings').addEventListener('click', () => { fillSettings(); openSheet('#sheet-settings'); });
  $('#backdrop').addEventListener('click', closeSheets);
  $$('[data-close]').forEach((b) => b.addEventListener('click', closeSheets));

  // section sheet
  const pre = $('#presets');
  pre.innerHTML = PRESETS.map((p, i) =>
    `<button data-i="${i}">${esc(p.label)}<small>bars ${p.from}–${p.to}</small></button>`).join('');
  pre.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const p = PRESETS[+b.dataset.i];
    setSection(p.from, p.to);
  });
  $$('[data-step]').forEach((b) => b.addEventListener('click', () => {
    const [which, d] = b.dataset.step.split(':');
    const s = { ...app.section };
    s[which] = Math.max(1, Math.min(app.score.measures.length, s[which] + Number(d)));
    if (which === 'from' && s.from > s.to) s.to = s.from;
    if (which === 'to' && s.to < s.from) s.from = s.to;
    setSection(s.from, s.to);
  }));
  $('#sec-loop').addEventListener('change', (e) => { app.section.loop = e.target.checked; updateSectionUi(); });

  // tempo for listening
  const ts = $('#tempo-slider');
  ts.value = app.settings.halfBpm;
  $('#tempo-val').textContent = app.settings.halfBpm;
  ts.addEventListener('input', () => {
    app.settings.halfBpm = Number(ts.value);
    $('#tempo-val').textContent = ts.value;
    if (app.player) app.player.setTempo(30 / app.settings.halfBpm);
    store.saveSettings(app.settings);
  });

  // settings
  const bindToggle = (id, key, after) => $(id).addEventListener('change', (e) => {
    app.settings[key] = e.target.checked; store.saveSettings(app.settings); if (after) after();
  });
  bindToggle('#set-record', 'record');
  bindToggle('#set-autolocate', 'autoLocate');
  bindToggle('#set-wake', 'wakeLock');
  bindToggle('#set-names', 'noteNames', () => showPosition(app.lastShown ?? -1, false));
  $('#set-sens').addEventListener('input', (e) => {
    app.settings.sensitivity = Number(e.target.value); store.saveSettings(app.settings);
    if (app.analyzer) app.analyzer.sensitivity = app.settings.sensitivity;
  });
  const bindSeg = (id, key, after) => $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    app.settings[key] = b.dataset.v; store.saveSettings(app.settings);
    fillSettings(); after();
  });
  bindSeg('#set-perline', 'perLine', relayout);
  bindSeg('#set-paper', 'paper', applyPaper);
  $('#set-clear').addEventListener('click', async () => {
    if (!confirm('Delete all takes and recordings on this device?')) return;
    await store.clearAll();
    toast('All takes deleted');
    renderTakes(); renderProgress();
  });

  // replay
  $('#rp-play').addEventListener('click', () => {
    const a = app.replay && app.replay.audio;
    if (!a) return;
    if (a.paused) a.play(); else a.pause();
  });
  $('#rp-seek').addEventListener('input', (e) => {
    const a = app.replay && app.replay.audio;
    if (a && a.duration) a.currentTime = (e.target.value / 1000) * a.duration;
  });
  $('#rp-close').addEventListener('click', exitReplay);
}

function fillSettings() {
  const s = app.settings;
  $('#set-record').checked = s.record;
  $('#set-autolocate').checked = s.autoLocate;
  $('#set-wake').checked = s.wakeLock;
  $('#set-names').checked = s.noteNames;
  $('#set-sens').value = s.sensitivity;
  $$('#set-perline button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(s.perLine)));
  $$('#set-paper button').forEach((b) => b.classList.toggle('on', b.dataset.v === s.paper));
}

function showView(v) {
  if (app.mode === 'running' && v !== 'practice') { toast('Stop the take first'); return; }
  app.view = v;
  $$('.view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + v));
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'takes') renderTakes();
  if (v === 'progress') renderProgress();
  if (v === 'practice') requestAnimationFrame(() => relayout());
}

function openSheet(sel) {
  closeSheets();
  $('#backdrop').hidden = false;
  $(sel).hidden = false;
  if (sel === '#sheet-section') updateSectionUi();
}

function closeSheets() {
  $$('.sheet').forEach((s) => { s.hidden = true; });
  $('#backdrop').hidden = true;
  if (app.reportAudio) { app.reportAudio.pause(); }
}

let toastTimer;
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ------------------------------------------------------------------ section
function setSection(from, to) {
  app.section.from = from;
  app.section.to = to;
  updateSectionUi();
  if (app.mode === 'idle') showIdle();
}

function isWhole() { return app.section.from === 1 && app.section.to === app.score.measures.length; }

function updateSectionUi() {
  const { from, to, loop } = app.section;
  $('#sec-from').textContent = from;
  $('#sec-to').textContent = to;
  $('#sec-loop').checked = loop;
  $$('#presets button').forEach((b) => {
    const p = PRESETS[+b.dataset.i];
    b.classList.toggle('on', p.from === from && p.to === to);
  });
  let label = isWhole() ? 'Whole piece' : from === to ? `Bar ${from}` : `Bars ${from}–${to}`;
  if (loop) label += ' ⟲';
  $('#section-label').textContent = label;
  $('#btn-section').classList.toggle('on', !isWhole() || loop);
  app.view_.setSection(from, to);
}

function onMeasureTap(n) {
  if (app.mode === 'running') {
    // manual re-sync: "I'm here"
    app.follower.jumpTo(app.firstEv[n]);
    showPosition(app.firstEv[n] - 1);
    toast(`Following from bar ${n}`);
    return;
  }
  if (app.mode !== 'idle') return;
  const to = app.section.to >= n && !isWhole() ? app.section.to : app.score.measures.length;
  setSection(n, to);
  toast(`Start from bar ${n}`);
}

// ------------------------------------------------------------------ position display
function showIdle() {
  const fe = app.firstEv[app.section.from];
  app.view_.clearMarks();
  app.view_.setUpcoming(fe);
  showNext(fe, true);
  $('#st-measure').textContent = app.section.from;
  $('#st-tempo').textContent = '–';
  app.lastShown = fe - 1;
}

function showPosition(pos, scroll = true) {
  app.lastShown = pos;
  const ev = app.score.events;
  if (pos >= 0) {
    app.view_.setNow(pos, scroll);
    $('#st-measure').textContent = ev[pos].m;
  }
  showNext(pos + 1, pos < 0);
}

function showNext(i, first) {
  const ev = app.score.events;
  const box = $('#st-next');
  $('#st-next-label').textContent = first ? 'First' : 'Next';
  if (i >= ev.length || i < 0) {
    box.innerHTML = '<span class="more">End of the movement</span>';
    app.kb.setNext([], []);
    return;
  }
  const notes = ev[i].n;
  app.kb.setNext(notes.map((n) => [n[0], n[1]]), (ev[i + 1] ? ev[i + 1].n : []).map((n) => [n[0], n[1]]));
  if (!app.settings.noteNames) { box.innerHTML = '<span class="more">see the keyboard</span>'; return; }
  const lh = notes.filter((n) => n[1] === 2).map((n) => n[0]);
  const rh = notes.filter((n) => n[1] !== 2).map((n) => n[0]);
  const chip = (ms, cls, h) => ms.length
    ? `<span class="note-chip ${cls}"><span class="h">${h}</span>${ms.map((m) => midiName(m)).join(' ')}</span>` : '';
  box.innerHTML = chip(rh, 'rh', 'RH') + chip(lh, 'lh', 'LH');
}

// ------------------------------------------------------------------ practice
async function startPractice() {
  if (app.mode === 'listening') stopListen();
  if (app.mode !== 'idle') return;
  setMode('starting');
  const mic = new Mic();
  try {
    await mic.start({ record: app.settings.record });
  } catch (err) {
    setMode('idle');
    console.error(err);
    const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
    showBanner(denied
      ? 'Microphone access is blocked. On iPhone open Settings → Safari → Microphone (or tap “aA” → Website Settings) and allow it, then try again.'
      : `Could not start the microphone: ${esc(err.message || err)}`);
    return;
  }
  hideBanner();
  app.mic = mic;
  const ev = app.score.events;
  const from = app.firstEv[app.section.from];
  const to = app.lastEv[app.section.to];
  app.analyzer = new Analyzer(mic.sampleRate, { sensitivity: app.settings.sensitivity });
  app.follower = new Follower(app.score, { from, to, autoLocate: app.settings.autoLocate });
  app.run = { log: [], t0: performance.now(), heard: 0, wrong: 0, passes: 0, lastWrongAt: 0, endTimer: null };
  app.view_.clearMarks();
  app.view_.setUpcoming(from);
  showNext(from, true);
  mic.onSamples = (buf) => {
    for (const o of app.analyzer.push(buf)) onOnset(o);
  };
  wake(true);
  setMode('running');
  $('#st-live').textContent = 'Listening… start playing whenever you are ready.';
  loop();
  void ev;
}

function onOnset(o) {
  const r = app.follower.onset(o);
  const run = app.run;
  const t = Math.round(o.t * 1000) / 1000;
  if (r.type === 'advance') {
    if (r.relocated) {
      run.log.push(['r', t, r.pos, r.prevPos]);
      run.heard++;
    } else {
      run.log.push(['a', t, r.pos, r.from, r.unsure ? 1 : 0]);
      run.heard += r.pos - r.from + 1;
    }
    if (r.wrong) onWrong(r.wrong, t);
    run.pending = r.pos;
    if (r.pos >= app.follower.to) onSectionEnd();
  } else if (r.type === 'wrong') {
    onWrong(r, t);
  }
}

function onWrong(w, t) {
  const run = app.run;
  run.log.push(['w', t, w.expected, w.heard]);
  run.wrong++;
  run.lastWrongAt = performance.now();
  run.wrongMsg = `Heard ${midiName(w.heard)} — expected ${app.score.events[w.expected].n.map((n) => midiName(n[0])).join(' ')}`;
  app.view_.markWrong(w.expected);
  app.kb.flash(w.heard);
}

function onSectionEnd() {
  const run = app.run;
  if (app.section.loop) {
    run.passes++;
    toast(`Pass ${run.passes} done — again from bar ${app.section.from}`);
    setTimeout(() => {
      if (app.mode !== 'running') return;
      app.follower.reset();
      app.view_.clearMarks();
      app.view_.setUpcoming(app.firstEv[app.section.from]);
      showNext(app.firstEv[app.section.from], true);
    }, 900);
    return;
  }
  clearTimeout(run.endTimer);
  run.endTimer = setTimeout(() => { if (app.mode === 'running') stopPractice(); }, 3500);
  toast(isWhole() ? 'Bravo — that is the whole movement!' : 'End of the section');
}

function loop() {
  if (app.mode !== 'running') {
    $('#meter-bar').style.width = '0%';
    app.kb.clearHeard();
    return;
  }
  const run = app.run;
  const an = app.analyzer;
  $('#meter-bar').style.width = `${Math.min(100, Math.round(Math.sqrt(an.level) * 100))}%`;
  run.frame = (run.frame || 0) + 1;
  if (run.frame % 2 === 0) app.kb.setHeard(an.spectrum, LO);
  if (run.pending !== undefined && run.pending !== app.lastShown) showPosition(run.pending);
  const spq = app.follower.tempo();
  $('#st-tempo').textContent = spq ? Math.round(30 / spq) : '–';
  if (run.frame % 10 === 0) {
    const el = $('#st-live');
    if (performance.now() - run.lastWrongAt < 2200 && run.wrongMsg) {
      el.innerHTML = `<span class="wrongmsg">${esc(run.wrongMsg)}</span>`;
    } else {
      const secs = Math.floor((performance.now() - run.t0) / 1000);
      const started = app.follower.started;
      el.textContent = started
        ? `${fmtTime(secs)} · ${run.heard} notes · ${run.wrong} wrong${run.passes ? ` · pass ${run.passes + 1}` : ''}`
        : `${fmtTime(secs)} · waiting for the first notes…`;
    }
  }
  requestAnimationFrame(loop);
}

async function stopPractice() {
  if (app.mode !== 'running') return;
  setMode('stopping');
  clearTimeout(app.run.endTimer);
  const rec = await app.mic.stop();
  wake(false);
  const run = app.run;
  const duration = (performance.now() - run.t0) / 1000;
  const report = computeReport(app.score, run.log, duration);
  setMode('idle');
  $('#st-live').textContent = 'Tap Start, then play. The score follows you.';
  if (!report.measuresPlayed && duration < 4) {
    showIdle();
    toast('Nothing recorded');
    return;
  }
  const take = {
    id: Date.now().toString(36),
    date: Date.now(),
    duration,
    section: { ...app.section },
    log: run.log,
    report,
    hasAudio: !!rec,
  };
  try {
    await store.saveTake(take, rec);
  } catch (err) {
    console.error(err);
    toast('Could not save the take (storage full?)');
  }
  openReport(take);
}

function setMode(m) {
  app.mode = m;
  const go = $('#btn-go');
  go.classList.toggle('running', m === 'running' || m === 'stopping');
  go.querySelector('.txt').textContent = m === 'running' ? 'Stop' : m === 'starting' ? 'Starting…' : m === 'stopping' ? 'Saving…' : 'Start';
  go.disabled = m === 'starting' || m === 'stopping';
  $('#btn-listen').classList.toggle('on', m === 'listening');
  $('#btn-listen').disabled = m === 'running' || m === 'starting' || m === 'stopping';
  $('#btn-section').disabled = m === 'running' || m === 'starting' || m === 'stopping';
  $('#tempo-row').hidden = m !== 'listening';
}

// ------------------------------------------------------------------ listening (reference playback)
async function toggleListen() {
  if (app.mode === 'listening') { stopListen(); return; }
  if (app.mode !== 'idle') return;
  await unlockAudio();
  if (!app.piano) app.piano = new Piano();
  if (!app.piano.ready) {
    $('#st-live').textContent = 'Loading the piano…';
    try {
      await app.piano.load((p) => { $('#st-live').textContent = `Loading the piano… ${Math.round(p * 100)}%`; });
    } catch (err) {
      console.error(err);
      $('#st-live').textContent = 'Could not load the piano sound (are you offline?)';
      return;
    }
  }
  if (!app.player) {
    app.player = new ScorePlayer(app.piano, app.score);
    app.player.onEvent = (i) => showPosition(i);
    app.player.onEnd = () => stopListen();
  }
  const from = app.firstEv[app.section.from];
  const to = app.lastEv[app.section.to];
  app.view_.clearMarks();
  setMode('listening');
  wake(true);
  $('#st-live').textContent = app.section.loop ? 'Playing the section on a loop' : 'Listen and follow the score';
  $('#st-tempo').textContent = app.settings.halfBpm;
  app.player.start(from, to, 30 / app.settings.halfBpm, app.section.loop);
}

function stopListen() {
  if (app.player) app.player.stop();
  if (app.mode === 'listening') {
    setMode('idle');
    wake(false);
    $('#st-live').textContent = 'Tap Start, then play. The score follows you.';
    showIdle();
  }
}

// ------------------------------------------------------------------ replay a take on the score
async function enterReplay(take) {
  closeSheets();
  showView('practice');
  stopListen();
  const blob = await store.getAudio(take.id);
  if (!blob) { toast('No recording for this take'); return; }
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  audio.preload = 'auto';
  app.replay = { take, audio, url };
  setMode('replay');
  $('#controls').hidden = true;
  $('#replay').hidden = false;
  app.view_.clearMarks();
  for (const e of take.log) if (e[0] === 'w') app.view_.markWrong(e[2]);
  $('#st-live').textContent = `Take from ${fmtDate(take.date)}`;
  $('#st-tempo').textContent = take.report && take.report.tempo ? Math.round(take.report.tempo) : '–';
  audio.addEventListener('play', () => { $('#rp-play').classList.add('playing'); replayLoop(); });
  audio.addEventListener('pause', () => $('#rp-play').classList.remove('playing'));
  audio.addEventListener('ended', () => $('#rp-play').classList.remove('playing'));
  audio.play().catch(() => { /* needs another tap */ });
}

function replayLoop() {
  const r = app.replay;
  if (!r || r.audio.paused) return;
  const a = r.audio;
  const pos = positionAt(r.take.log, a.currentTime);
  if (pos !== app.lastShown && pos >= 0) showPosition(pos);
  const d = isFinite(a.duration) ? a.duration : r.take.duration;
  $('#rp-seek').value = d ? Math.round((a.currentTime / d) * 1000) : 0;
  $('#rp-time').textContent = fmtTime(Math.floor(a.currentTime));
  requestAnimationFrame(replayLoop);
}

function exitReplay() {
  const r = app.replay;
  if (r) { r.audio.pause(); URL.revokeObjectURL(r.url); }
  app.replay = null;
  $('#replay').hidden = true;
  $('#controls').hidden = false;
  $('#rp-play').classList.remove('playing');
  setMode('idle');
  $('#st-live').textContent = 'Tap Start, then play. The score follows you.';
  showIdle();
}

// ------------------------------------------------------------------ report
function scoreClass(s) { return s === null || s === undefined ? 's-none' : s >= 85 ? 's-good' : s >= 60 ? 's-mid' : 's-bad'; }
function scoreColor(s) { return s >= 85 ? 'var(--good)' : s >= 60 ? 'var(--mid)' : 'var(--bad)'; }

function ring(v, big = false) {
  const r = 22, c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(100, v || 0));
  return `<div class="ring${big ? ' big' : ''}"><svg viewBox="0 0 52 52"><circle class="trk" cx="26" cy="26" r="${r}"/><circle cx="26" cy="26" r="${r}" stroke="${scoreColor(pct)}" stroke-linecap="round" stroke-dasharray="${(c * pct) / 100} ${c}"/></svg><b>${Math.round(pct)}</b></div>`;
}

async function openReport(take) {
  const r = take.report;
  const nM = app.score.measures.length;
  const tempo = r.tempo ? `${Math.round(r.tempo)}` : '–';
  const range = r.tempoLo && r.tempoHi && Math.round(r.tempoHi) !== Math.round(r.tempoLo)
    ? `${Math.round(r.tempoLo)}–${Math.round(r.tempoHi)}` : '';
  const strip = r.measures.map((m, i) =>
    `<button class="${scoreClass(m ? m.score : null)}" data-m="${i + 1}" title="Bar ${i + 1}${m ? `: ${m.score}` : ''}" aria-label="Bar ${i + 1}${m ? ` score ${m.score}` : ' not played'}"></button>`).join('');
  const focus = r.focus && r.focus[0];
  $('#report').innerHTML = `
    <div class="rep-head">
      ${ring(r.overall, true)}
      <div>
        <h2 id="rep-title">${r.overall >= 90 ? 'Beautiful' : r.overall >= 75 ? 'Nice work' : r.overall >= 50 ? 'Good practice' : 'Keep going'}</h2>
        <p class="sub">${fmtDate(take.date)} · ${r.first ? `bars ${r.first}–${r.last}` : 'no bars recognised'} · ${fmtTime(Math.round(take.duration))}</p>
      </div>
    </div>
    <div class="tiles">
      <div class="tile"><div class="k">Notes</div><div class="v">${r.accuracy}%</div><div class="s">${r.notes} in the bars played</div></div>
      <div class="tile"><div class="k">Wrong notes</div><div class="v">${r.wrong}</div><div class="s">${r.hesitations} hesitation${r.hesitations === 1 ? '' : 's'}</div></div>
      <div class="tile"><div class="k">Tempo (half)</div><div class="v">${tempo}</div><div class="s">${range ? `range ${range}` : 'steady'}</div></div>
      <div class="tile"><div class="k">Even triplets</div><div class="v">${r.evenness === null ? '–' : r.evenness + '%'}</div><div class="s">pulse steadiness</div></div>
    </div>
    <h3 class="rh">Bar by bar</h3>
    <div class="rep-strip" id="rep-strip">${strip}</div>
    <div class="rep-axis"><span>1</span><span>23</span><span>42</span><span>${nM}</span></div>
    <h3 class="rh">What to work on</h3>
    <ul class="tips">${r.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
    ${take.hasAudio ? `
    <h3 class="rh">Recording</h3>
    <div class="player">
      <button class="round" id="rep-play" aria-label="Play recording">
        <svg viewBox="0 0 24 24" class="i-play"><path d="M8 5v14l11-7z"/></svg>
        <svg viewBox="0 0 24 24" class="i-pause"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>
      </button>
      <input type="range" id="rep-seek" min="0" max="1000" value="0" aria-label="Seek">
      <span class="time" id="rep-time">0:00</span>
    </div>
    <button class="secondary" id="rep-follow">Play it back on the score</button>` : ''}
    <div class="btn-row">
      ${focus ? `<button class="primary" id="rep-focus">Practise ${focus[0] === focus[1] ? `bar ${focus[0]}` : `bars ${focus[0]}–${focus[1]}`}</button>` : '<button class="primary" data-close-r>Done</button>'}
      <button class="danger" id="rep-del">Delete take</button>
    </div>`;
  $$('#report h3.rh').forEach((h) => { h.style.cssText = 'font:600 12px/1.2 -apple-system,sans-serif;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:20px 0 6px'; });
  openSheet('#sheet-report');

  $('#rep-strip').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const n = +b.dataset.m;
    practiseRange(Math.max(1, n), Math.min(nM, n), true);
  });
  const fb = $('#rep-focus');
  if (fb) fb.addEventListener('click', () => practiseRange(focus[0], focus[1], true));
  const dc = $('[data-close-r]');
  if (dc) dc.addEventListener('click', closeSheets);
  $('#rep-del').addEventListener('click', async () => {
    if (!confirm('Delete this take?')) return;
    await store.deleteTake(take.id);
    closeSheets();
    toast('Take deleted');
    if (app.view === 'takes') renderTakes();
    if (app.view === 'progress') renderProgress();
  });
  if (take.hasAudio) {
    const blob = await store.getAudio(take.id);
    if (!blob) return;
    if (app.reportAudio) { app.reportAudio.pause(); URL.revokeObjectURL(app.reportAudio.src); }
    const a = new Audio(URL.createObjectURL(blob));
    app.reportAudio = a;
    const btn = $('#rep-play');
    btn.addEventListener('click', () => (a.paused ? a.play() : a.pause()));
    a.addEventListener('play', () => btn.classList.add('playing'));
    a.addEventListener('pause', () => btn.classList.remove('playing'));
    a.addEventListener('ended', () => btn.classList.remove('playing'));
    a.addEventListener('timeupdate', () => {
      const d = isFinite(a.duration) ? a.duration : take.duration;
      const s = $('#rep-seek');
      if (s) s.value = d ? Math.round((a.currentTime / d) * 1000) : 0;
      const tm = $('#rep-time');
      if (tm) tm.textContent = fmtTime(Math.floor(a.currentTime));
    });
    $('#rep-seek').addEventListener('input', (e) => {
      const d = isFinite(a.duration) ? a.duration : take.duration;
      a.currentTime = (e.target.value / 1000) * d;
    });
    $('#rep-follow').addEventListener('click', () => { a.pause(); enterReplay(take); });
  }
}

function practiseRange(from, to, loop) {
  closeSheets();
  app.section.loop = loop;
  setSection(from, to);
  showView('practice');
  setTimeout(() => app.view_.scrollToMeasure(from, true), 120);
  toast(`Loop set: ${from === to ? `bar ${from}` : `bars ${from}–${to}`}. Tap Start when ready.`, 2800);
}

// ------------------------------------------------------------------ takes list
async function renderTakes() {
  const list = $('#takes-list');
  let takes = [];
  try { takes = await store.listTakes(); } catch (e) { console.error(e); }
  if (!takes.length) {
    list.innerHTML = '<div class="empty"><b>No takes yet</b>Go to Practice, tap Start and play. Each run appears here with feedback and its recording.</div>';
    return;
  }
  list.innerHTML = takes.map((t) => {
    const r = t.report || {};
    const what = r.first ? (r.first === 1 && r.last === app.score.measures.length ? 'Whole movement' : `Bars ${r.first}–${r.last}`) : 'Not recognised';
    return `<button class="take" data-id="${esc(t.id)}">
      ${ring(r.overall || 0)}
      <div><div class="t1">${what}</div>
      <div class="t2">${fmtDate(t.date)} · ${fmtTime(Math.round(t.duration))}${r.tempo ? ` · half = ${Math.round(r.tempo)}` : ''}${r.wrong ? ` · ${r.wrong} wrong` : ''}</div></div>
      <span class="chev">›</span></button>`;
  }).join('');
  list.onclick = async (e) => {
    const b = e.target.closest('.take');
    if (!b) return;
    const t = await store.getTake(b.dataset.id);
    if (t) openReport(t);
  };
}

// ------------------------------------------------------------------ progress
async function renderProgress() {
  let takes = [];
  try { takes = await store.listTakes(); } catch (e) { console.error(e); }
  const nM = app.score.measures.length;
  const total = takes.reduce((s, t) => s + (t.duration || 0), 0);
  const best = takes.reduce((m, t) => Math.max(m, (t.report && t.report.overall) || 0), 0);
  const days = new Set(takes.map((t) => new Date(t.date).toDateString()));
  let streak = 0;
  for (let d = new Date(); days.has(d.toDateString()); d.setDate(d.getDate() - 1)) streak++;
  const full = takes.filter((t) => t.report && t.report.first === 1 && t.report.last === nM).length;
  $('#progress-tiles').innerHTML = `
    <div class="tile"><div class="k">Practice time</div><div class="v">${fmtDuration(total)}</div><div class="s">${takes.length} take${takes.length === 1 ? '' : 's'}</div></div>
    <div class="tile"><div class="k">Day streak</div><div class="v">${streak}</div><div class="s">${days.size} day${days.size === 1 ? '' : 's'} in total</div></div>
    <div class="tile"><div class="k">Best take</div><div class="v">${best || '–'}</div><div class="s">overall score</div></div>
    <div class="tile"><div class="k">Full run-throughs</div><div class="v">${full}</div><div class="s">bars 1–${nM}</div></div>`;

  const agg = aggregate(app.score, takes);
  $('#measure-map').innerHTML = agg.map((m) =>
    `<button class="mcell ${scoreClass(m.recent === null ? null : Math.round(m.recent))}" data-m="${m.n}" aria-label="Bar ${m.n}${m.recent === null ? ' not played' : ` score ${Math.round(m.recent)}`}">${m.n}</button>`).join('');
  $('#measure-map').onclick = (e) => {
    const b = e.target.closest('.mcell');
    if (b) practiseRange(+b.dataset.m, +b.dataset.m, true);
  };

  // trend
  const recent = takes.filter((t) => t.report && t.report.measuresPlayed).slice(0, 30).reverse();
  if (recent.length < 2) {
    $('#trend').innerHTML = '<div class="sub" style="margin:4px">Your scores and tempo will appear here after a couple of takes.</div>';
  } else {
    const W = 320, H = 120, P = 20;
    const x = (i) => P + (i * (W - 2 * P)) / (recent.length - 1);
    const y = (v) => H - P - (v / 100) * (H - 2 * P);
    const tempos = recent.map((t) => t.report.tempo || null);
    const tv = tempos.filter(Boolean);
    const tMin = Math.min(...tv, 40) - 2, tMax = Math.max(...tv, 60) + 2;
    const yt = (v) => H - P - ((v - tMin) / (tMax - tMin)) * (H - 2 * P);
    const sPath = recent.map((t, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(t.report.overall).toFixed(1)}`).join('');
    let tPath = '';
    tempos.forEach((v, i) => { if (v) tPath += `${tPath ? 'L' : 'M'}${x(i).toFixed(1)},${yt(v).toFixed(1)}`; });
    $('#trend').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Score and tempo over your recent takes">
      ${[0, 50, 100].map((v) => `<line class="axis" x1="${P}" x2="${W - P}" y1="${y(v)}" y2="${y(v)}"/><text class="lbl" x="2" y="${y(v) + 3}">${v}</text>`).join('')}
      <path class="l-tempo" d="${tPath}"/><path class="l-score" d="${sPath}"/>
      ${recent.map((t, i) => `<circle class="dot" cx="${x(i)}" cy="${y(t.report.overall)}" r="2.6"/>`).join('')}
      </svg><div class="key"><span><i style="background:var(--gold)"></i>Overall score</span><span><i style="background:var(--blue)"></i>Tempo (half ${Math.round(tMin + 2)}–${Math.round(tMax - 2)})</span></div>`;
  }

  // focus suggestions: weakest recently played bars, grouped
  const weak = agg.filter((m) => m.recent !== null && m.recent < 85).sort((a, b) => a.recent - b.recent).slice(0, 8).map((m) => m.n).sort((a, b) => a - b);
  const ranges = [];
  for (const n of weak) { const r = ranges[ranges.length - 1]; if (r && n - r[1] <= 2) r[1] = n; else ranges.push([n, n]); }
  const unplayed = agg.filter((m) => m.recent === null).map((m) => m.n);
  let html = ranges.slice(0, 4).map(([a, b]) => {
    const ms = agg.filter((m) => m.n >= a && m.n <= b);
    const avg = Math.round(ms.reduce((s, m) => s + m.recent, 0) / ms.length);
    return `<div class="focus-item"><div class="fi"><b>${a === b ? `Bar ${a}` : `Bars ${a}–${b}`}</b><span>recent average ${avg}</span></div><button class="chip small" data-a="${a}" data-b="${b}">Practise</button></div>`;
  }).join('');
  if (unplayed.length && takes.length) {
    const a = unplayed[0];
    let b = a; while (unplayed.includes(b + 1) && b - a < 7) b++;
    html += `<div class="focus-item"><div class="fi"><b>Bars ${a}–${b}</b><span>not played yet</span></div><button class="chip small" data-a="${a}" data-b="${b}">Learn</button></div>`;
  }
  $('#focus').innerHTML = html || `<div class="empty"><b>${takes.length ? 'Everything you played is solid' : 'Nothing yet'}</b>${takes.length ? 'Try a full run-through at a slightly faster tempo.' : 'Record a take to get suggestions.'}</div>`;
  $('#focus').onclick = (e) => {
    const b = e.target.closest('button[data-a]');
    if (b) practiseRange(+b.dataset.a, +b.dataset.b, true);
  };
}

// ------------------------------------------------------------------ helpers
let wakeLock = null;
async function wake(on) {
  try {
    if (on && app.settings.wakeLock && 'wakeLock' in navigator) {
      if (!wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { /* not allowed right now */ }
}

function fmtTime(s) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}
function fmtDuration(s) {
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
function fmtDate(ms) {
  const d = new Date(ms);
  const today = new Date();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === today.toDateString()) return `Today ${time}`;
  const y = new Date(today); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

function showBanner(html) {
  const b = $('#banner');
  b.innerHTML = html + ' <button id="banner-x">OK</button>';
  b.hidden = false;
  $('#banner-x').onclick = hideBanner;
}
function hideBanner() { $('#banner').hidden = true; }

function maybeInstallHint() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  let seen = false;
  try { seen = localStorage.getItem('moonlight-install-hint') === '1'; } catch { /* */ }
  if (ios && !standalone && !seen) {
    showBanner('Put it on your Home Screen: tap <b>Share</b> <span aria-hidden="true">⎋</span> then <b>Add to Home Screen</b>.');
    $('#banner-x').addEventListener('click', () => { try { localStorage.setItem('moonlight-install-hint', '1'); } catch { /* */ } });
  }
}

boot().catch((err) => {
  console.error(err);
  $('#score').innerHTML = `<div class="loading">Could not start: ${esc(err.message || err)}</div>`;
});

// for tests / debugging
window.__moonlight = app;
