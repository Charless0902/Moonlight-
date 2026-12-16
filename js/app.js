import { Analyzer, Follower, midiName } from './engine.js';
import { Mic, unlockAudio } from './audio.js';
import { Piano, ScorePlayer } from './piano.js';
import { FallingNotes } from './roll.js';
import * as store from './store.js';
import { computeReport, aggregate, REF_HALF } from './stats.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const PRESETS = [
  { label: 'Whole piece', from: 1, to: 69 },
  { label: 'Opening', from: 1, to: 4 },
  { label: 'First theme', from: 5, to: 22 },
  { label: 'Middle section', from: 23, to: 41 },
  { label: 'Return of the theme', from: 42, to: 59 },
  { label: 'Ending', from: 60, to: 69 },
];
const LEAD_SECONDS = 2.2;    // how far above the line the first notes start

const app = {
  score: null,
  settings: { ...store.defaultSettings, speed: 70, wait: true, lookahead: 3.2, ...store.loadSettings() },
  section: { from: 1, to: 69, loop: false },
  mode: 'idle',          // idle | starting | running | stopping | listening | replay
  view: 'practice',
  firstEv: [], lastEv: [],
  qv: 0,                 // score position (quarter notes) at the line
  wrong: new Set(),      // events flagged wrong in the current take
  dirty: true,
};

// ------------------------------------------------------------------ theme
// Morning (light) from 7:00 to 19:00, evening (dark) the rest of the day,
// unless the player picks one in Settings.
const DAY_START = 7, DAY_END = 19;
const THEME_BAR = { light: '#0A3939', dark: '#062a2a' };
function currentTheme() {
  const pref = app.settings.theme;
  if (pref === 'light' || pref === 'dark') return pref;
  const h = new Date().getHours();
  return h >= DAY_START && h < DAY_END ? 'light' : 'dark';
}
function applyTheme() {
  const t = currentTheme();
  if (document.documentElement.dataset.theme !== t) document.documentElement.dataset.theme = t;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = THEME_BAR[t];
  if (app.roll && app.roll.themeName !== t) { app.roll.setTheme(t); app.roll.themeName = t; app.dirty = true; }
}

const spq = () => 30 / ((REF_HALF * app.settings.speed) / 100);   // seconds per quarter note
const pctOf = (half) => Math.round((half / REF_HALF) * 100);

// ------------------------------------------------------------------ boot
async function boot() {
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
      .then((r) => r.update())
      .catch((e) => console.warn('SW', e));
  }
  const res = await fetch(new URL('../data/score.json', import.meta.url));
  app.score = await res.json();
  app.score.events.forEach((e, i) => {
    if (app.firstEv[e.m] === undefined) app.firstEv[e.m] = i;
    app.lastEv[e.m] = i;
  });
  app.section.to = app.score.measures.length;

  app.roll = new FallingNotes($('#roll'), app.score);
  app.roll.lookahead = app.settings.lookahead;
  app.roll.showNames = app.settings.noteNames;
  applyTheme();
  // in Auto, switch over when morning or evening arrives
  setInterval(applyTheme, 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) applyTheme(); });
  new ResizeObserver(() => { app.roll.resize(); app.dirty = true; }).observe($('#stage'));

  wireUi();
  updateSectionUi();
  updateSpeedUi();
  showIdle();
  maybeRotateHint();
  maybeInstallHint();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      unlockAudio();
      if (app.mode === 'running' || app.mode === 'listening') wake(true);
    }
  });
  app.lastFrame = performance.now();
  requestAnimationFrame(frame);
}

// ------------------------------------------------------------------ the animation loop
function frame(now) {
  const dt = Math.min(0.1, (now - app.lastFrame) / 1000);
  app.lastFrame = now;
  const ev = app.score.events;
  const sec = sectionEvents();
  let pos = -1, next = -1, waiting = false, heard = null;

  if (app.mode === 'running' || app.mode === 'stopping') {
    const fo = app.follower;
    const started = fo.started;
    pos = started ? fo.pos : -1;
    next = started ? fo.pos + 1 : sec.from;
    if (next > sec.to) next = -1;
    app.qv += dt / spq();
    // Notes stop at the line until played (always for the very first note).
    // Pitch recognition takes ~0.15 s, so as soon as the microphone hears a key
    // being struck we let the notes keep flowing instead of stuttering; a small
    // grace margin hides the remaining audio latency.
    if ((app.settings.wait || !started) && next >= 0) {
      const struck = app.analyzer.pending.length > 0 && next + 1 <= sec.to;
      const limitIdx = struck ? next + 1 : next;
      const qLimit = ev[limitIdx].q + 0.08 / spq();
      if (app.qv >= qLimit) { app.qv = qLimit; waiting = !struck; }
    }
    if (started && pos >= 0) {
      const qp = ev[pos].q;
      if (qp - app.qv > 6 || app.qv - qp > 10) app.qv = qp;              // the player jumped
      else if (qp > app.qv) app.qv += (qp - app.qv) * Math.min(1, dt * 10); // player is ahead: catch up
    }
    heard = app.analyzer.spectrum;
    meter(app.analyzer.level);
    updateRunHud();
  } else if (app.mode === 'listening' && app.player && app.player.playing) {
    app.qv = app.player.positionAt(app.piano.ctx.currentTime);
  } else if (app.mode === 'replay' && app.replay) {
    const a = app.replay.audio;
    app.qv = qvFromLog(app.replay.take, a.currentTime);
    pos = posFromLog(app.replay.take.log, a.currentTime);
    next = pos + 1;
    replayHud();
  } else if (app.mode === 'idle') {
    next = sec.from;
    if (!app.dirty && !app.scrubbing) { requestAnimationFrame(frame); return; }
  }
  app.dirty = false;
  app.roll.render({
    qv: app.qv, spq: spq(), pos, next, waiting,
    from: sec.from, to: sec.to, fromBar: app.section.from, toBar: app.section.to,
    wrong: app.wrong, heard,
  });
  setBar(barAt(app.qv));
  requestAnimationFrame(frame);
}

function sectionEvents() {
  return { from: app.firstEv[app.section.from], to: app.lastEv[app.section.to] };
}

function barAt(q) {
  const ms = app.score.measures;
  let n = ms[0].n;
  for (const m of ms) { if (m.q <= q + 1e-6) n = m.n; else break; }
  return n;
}

function setBar(n) {
  if (app.shownBar === n) return;
  app.shownBar = n;
  $('#st-measure').textContent = n;
}

function meter(level) {
  const w = `${Math.min(100, Math.round(Math.sqrt(level) * 100))}%`;
  if (app.meterW !== w) { app.meterW = w; $('#meter-bar').style.width = w; }
}

// ------------------------------------------------------------------ UI wiring
function wireUi() {
  $$('.rail button[data-view]').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  $('#btn-go').addEventListener('click', () => {
    if (app.mode === 'running') stopPractice();
    else if (app.mode === 'idle' || app.mode === 'listening') startPractice();
  });
  $('#btn-listen').addEventListener('click', toggleListen);
  $('#btn-section').addEventListener('click', () => openSheet('#sheet-section'));
  $('#btn-settings').addEventListener('click', () => { fillSettings(); openSheet('#sheet-settings'); });
  $('#backdrop').addEventListener('click', closeSheets);
  $$('[data-close]').forEach((b) => b.addEventListener('click', closeSheets));

  // speed and wait
  const step = (d) => {
    app.settings.speed = Math.max(20, Math.min(150, app.settings.speed + d));
    store.saveSettings(app.settings);
    updateSpeedUi();
    if (app.player && app.mode === 'listening') app.player.setTempo(spq());
    if (app.mode === 'idle') { app.qv = startQ(); app.dirty = true; }
  };
  $('#sp-down').addEventListener('click', () => step(-5));
  $('#sp-up').addEventListener('click', () => step(5));
  $('#btn-wait').addEventListener('click', () => {
    app.settings.wait = !app.settings.wait;
    store.saveSettings(app.settings);
    updateSpeedUi();
    toast(app.settings.wait ? 'Notes will wait at the line until you play them' : 'Notes fall at a steady speed: keep up with them');
  });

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

  // settings
  const bindToggle = (id, key, after) => $(id).addEventListener('change', (e) => {
    app.settings[key] = e.target.checked; store.saveSettings(app.settings); if (after) after();
  });
  bindToggle('#set-record', 'record');
  bindToggle('#set-autolocate', 'autoLocate');
  bindToggle('#set-wake', 'wakeLock');
  bindToggle('#set-wait', 'wait', updateSpeedUi);
  bindToggle('#set-names', 'noteNames', () => { app.roll.showNames = app.settings.noteNames; app.dirty = true; });
  $('#set-sens').addEventListener('input', (e) => {
    app.settings.sensitivity = Number(e.target.value); store.saveSettings(app.settings);
    if (app.analyzer) app.analyzer.sensitivity = app.settings.sensitivity;
  });
  $('#set-theme').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    app.settings.theme = b.dataset.v;
    store.saveSettings(app.settings);
    applyTheme();
    fillSettings();
  });
  $('#set-ahead').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    app.settings.lookahead = Number(b.dataset.v);
    store.saveSettings(app.settings);
    app.roll.lookahead = app.settings.lookahead;
    if (app.mode === 'idle') app.qv = startQ();
    app.dirty = true;
    fillSettings();
  });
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
    const d = app.replay && (isFinite(a.duration) ? a.duration : app.replay.take.duration);
    if (a && d) a.currentTime = (e.target.value / 1000) * d;
  });
  $('#rp-close').addEventListener('click', exitReplay);

  // drag the notes to choose where to start
  const canvas = $('#roll');
  canvas.addEventListener('pointerdown', (e) => {
    if (app.mode !== 'idle') return;
    app.scrubbing = { y: e.clientY, q: app.qv, moved: false };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    const s = app.scrubbing;
    if (!s) return;
    const dy = e.clientY - s.y;
    if (Math.abs(dy) > 6) s.moved = true;
    const total = app.score.totalQ;
    app.qv = Math.max(-2, Math.min(total, s.q + dy / app.roll.pxPerQ(spq())));
    app.dirty = true;
  });
  const endScrub = () => {
    const s = app.scrubbing;
    app.scrubbing = null;
    if (!s || !s.moved) return;
    // start from the bar whose beginning is nearest the line
    let best = app.score.measures[0];
    for (const m of app.score.measures) if (Math.abs(m.q - app.qv) < Math.abs(best.q - app.qv)) best = m;
    const n = best.n;
    const to = app.section.to >= n && !isWhole() ? app.section.to : app.score.measures.length;
    setSection(n, to);
    toast(n === 1 ? 'Starting from the beginning' : `Starting from bar ${n}`);
  };
  canvas.addEventListener('pointerup', endScrub);
  canvas.addEventListener('pointercancel', endScrub);

  $('#rotate-ok').addEventListener('click', () => {
    $('#rotate').hidden = true;
    try { sessionStorage.setItem('moonlight-portrait-ok', '1'); } catch { /* */ }
  });
  matchMedia('(orientation: portrait)').addEventListener('change', maybeRotateHint);
}

function updateSpeedUi() {
  $('#sp-val').textContent = `${app.settings.speed}%`;
  const w = $('#btn-wait');
  w.classList.toggle('on', app.settings.wait);
  w.setAttribute('aria-pressed', String(app.settings.wait));
  app.dirty = true;
}

function fillSettings() {
  const s = app.settings;
  $('#set-record').checked = s.record;
  $('#set-autolocate').checked = s.autoLocate;
  $('#set-wake').checked = s.wakeLock;
  $('#set-names').checked = s.noteNames;
  $('#set-wait').checked = s.wait;
  $('#set-sens').value = s.sensitivity;
  $$('#set-ahead button').forEach((b) => b.classList.toggle('on', Number(b.dataset.v) === Number(s.lookahead)));
  $$('#set-theme button').forEach((b) => b.classList.toggle('on', b.dataset.v === (s.theme || 'auto')));
}

function showView(v) {
  if ((app.mode === 'running' || app.mode === 'starting') && v !== 'practice') { toast('Stop first'); return; }
  if (app.mode === 'listening' && v !== 'practice') stopListen();
  app.view = v;
  $$('.view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + v));
  $$('.rail button[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'takes') renderTakes();
  if (v === 'progress') renderProgress();
  if (v === 'practice') requestAnimationFrame(() => { app.roll.resize(); app.dirty = true; });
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
  if (app.reportAudio) app.reportAudio.pause();
}

let toastTimer;
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

let coachTimer;
function coach(html, ms = 0) {
  const c = $('#coach');
  clearTimeout(coachTimer);
  if (!html) { c.classList.remove('show'); return; }
  c.innerHTML = html;
  c.classList.add('show');
  if (ms) coachTimer = setTimeout(() => c.classList.remove('show'), ms);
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
  app.dirty = true;
}

// position so the section's first notes sit a little above the line
function startQ() {
  const q0 = app.score.events[sectionEvents().from].q;
  return q0 - LEAD_SECONDS / spq();
}

function showIdle() {
  app.wrong = new Set();
  app.qv = startQ();
  app.dirty = true;
  $('#st-live').textContent = '';
  $('#hud-right').innerHTML = '';
  coach('<b>Tap Start</b> and play each note when it reaches the line.<br>Drag the notes up or down to choose where to begin.', 0);
}

// ------------------------------------------------------------------ practice
async function startPractice() {
  if (app.mode === 'listening') stopListen();
  if (app.mode !== 'idle') return;
  setMode('starting');
  coach('');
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
  const { from, to } = sectionEvents();
  app.analyzer = new Analyzer(mic.sampleRate, { sensitivity: app.settings.sensitivity });
  app.follower = new Follower(app.score, { from, to, autoLocate: app.settings.autoLocate });
  app.run = { log: [], t0: performance.now(), heard: 0, wrong: 0, passes: 0, lastWrongAt: 0, endTimer: null, frame: 0 };
  app.wrong = new Set();
  app.qv = startQ();
  mic.onSamples = (buf) => {
    for (const o of app.analyzer.push(buf)) onOnset(o);
  };
  wake(true);
  setMode('running');
  coach('Play the lit keys when the notes reach the line', 3500);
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
  const want = app.score.events[w.expected].n.map((n) => midiName(n[0])).join(' + ');
  run.wrongMsg = `Heard ${midiName(w.heard)}: the note was ${want}`;
  app.wrong.add(w.expected);
  app.roll.flash(w.heard);
}

function onSectionEnd() {
  const run = app.run;
  if (app.section.loop) {
    run.passes++;
    toast(`Pass ${run.passes} done. Again from bar ${app.section.from}`);
    setTimeout(() => {
      if (app.mode !== 'running') return;
      app.follower.reset();
      app.wrong = new Set();
      app.qv = startQ();
    }, 900);
    return;
  }
  clearTimeout(run.endTimer);
  run.endTimer = setTimeout(() => { if (app.mode === 'running') stopPractice(); }, 3000);
  toast(isWhole() ? 'Bravo! That is the whole movement!' : 'End of the section');
}

function updateRunHud() {
  const run = app.run;
  run.frame++;
  if (run.frame % 10) return;
  const el = $('#st-live');
  if (performance.now() - run.lastWrongAt < 2400 && run.wrongMsg) {
    el.innerHTML = `<span class="wrongmsg">${esc(run.wrongMsg)}</span>`;
  } else {
    const secs = Math.floor((performance.now() - run.t0) / 1000);
    el.textContent = app.follower.started
      ? `${fmtTime(secs)} · ${run.heard} notes · ${run.wrong} wrong${run.passes ? ` · pass ${run.passes + 1}` : ''}`
      : `${fmtTime(secs)} · listening… play the first notes`;
  }
  const s = app.follower.tempo();
  $('#hud-right').innerHTML = s ? `your speed<b>${pctOf(30 / s)}%</b>` : '';
}

async function stopPractice() {
  if (app.mode !== 'running') return;
  setMode('stopping');
  clearTimeout(app.run.endTimer);
  const rec = await app.mic.stop();
  wake(false);
  meter(0);
  const run = app.run;
  const duration = (performance.now() - run.t0) / 1000;
  const report = computeReport(app.score, run.log, duration);
  setMode('idle');
  showIdle();
  if (!report.measuresPlayed && duration < 4) { toast('Nothing recorded'); return; }
  const take = {
    id: Date.now().toString(36),
    date: Date.now(),
    duration,
    section: { ...app.section },
    speed: app.settings.speed,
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
  const busy = m === 'running' || m === 'starting' || m === 'stopping';
  $('#btn-listen').classList.toggle('on', m === 'listening');
  $('#btn-listen').querySelector('span').textContent = m === 'listening' ? 'Stop' : 'Listen';
  $('#btn-listen').disabled = busy;
  $('#btn-section').disabled = busy;
  app.dirty = true;
}

// ------------------------------------------------------------------ listening (reference playback)
async function toggleListen() {
  if (app.mode === 'listening') { stopListen(); return; }
  if (app.mode !== 'idle') return;
  coach('');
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
    app.player.onEnd = () => stopListen();
  }
  const { from, to } = sectionEvents();
  app.wrong = new Set();
  setMode('listening');
  wake(true);
  $('#st-live').textContent = app.section.loop ? 'Listening on a loop. Watch the keys light up' : 'Listen and watch the keys light up';
  app.player.start(from, to, spq(), app.section.loop);
}

function stopListen() {
  if (app.player) app.player.stop();
  if (app.mode === 'listening') {
    setMode('idle');
    wake(false);
    showIdle();
  }
}

// ------------------------------------------------------------------ replay a take with the falling notes
function posFromLog(log, t) {
  let pos = -1;
  for (const e of log) {
    if (e[1] > t) break;
    if (e[0] === 'a' || e[0] === 'r') pos = e[2];
  }
  return pos;
}

function qvFromLog(take, t) {
  const ev = app.score.events;
  const s = take.report && take.report.tempo ? 30 / take.report.tempo : spq();
  let a = null, b = null;
  for (const e of take.log) {
    if (e[0] !== 'a' && e[0] !== 'r') continue;
    if (e[1] <= t) a = e; else { b = e; break; }
  }
  if (!a && !b) return 0;
  if (!a) return ev[b[2]].q - (b[1] - t) / s;
  if (!b || b[0] === 'r') return ev[a[2]].q + Math.min(1, (t - a[1]) / s);
  const qa = ev[a[2]].q, qb = ev[b[2]].q;
  if (qb <= qa) return qa;
  return qa + ((qb - qa) * (t - a[1])) / Math.max(1e-3, b[1] - a[1]);
}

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
  coach('');
  $('#controls').hidden = true;
  $('#replay').hidden = false;
  app.wrong = new Set(take.log.filter((e) => e[0] === 'w').map((e) => e[2]));
  $('#st-live').textContent = `Take from ${fmtDate(take.date)}`;
  $('#hud-right').innerHTML = take.report && take.report.tempo ? `speed<b>${pctOf(take.report.tempo)}%</b>` : '';
  audio.addEventListener('play', () => $('#rp-play').classList.add('playing'));
  audio.addEventListener('pause', () => $('#rp-play').classList.remove('playing'));
  audio.addEventListener('ended', () => $('#rp-play').classList.remove('playing'));
  audio.play().catch(() => { /* needs another tap */ });
}

function replayHud() {
  const r = app.replay;
  const a = r.audio;
  const d = isFinite(a.duration) ? a.duration : r.take.duration;
  const v = d ? Math.round((a.currentTime / d) * 1000) : 0;
  const seek = $('#rp-seek');
  if (document.activeElement !== seek && Number(seek.value) !== v) seek.value = v;
  const tm = fmtTime(Math.floor(a.currentTime));
  if (app.rpTime !== tm) { app.rpTime = tm; $('#rp-time').textContent = tm; }
}

function exitReplay() {
  const r = app.replay;
  if (r) { r.audio.pause(); URL.revokeObjectURL(r.url); }
  app.replay = null;
  $('#replay').hidden = true;
  $('#controls').hidden = false;
  $('#rp-play').classList.remove('playing');
  setMode('idle');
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
  const speed = r.tempo ? `${pctOf(r.tempo)}%` : '–';
  const range = r.tempoLo && r.tempoHi && pctOf(r.tempoHi) - pctOf(r.tempoLo) >= 5
    ? `between ${pctOf(r.tempoLo)}% and ${pctOf(r.tempoHi)}%` : 'nice and steady';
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
      <div class="tile"><div class="k">Right notes</div><div class="v">${r.accuracy}%</div><div class="s">${r.notes} notes in the bars played</div></div>
      <div class="tile"><div class="k">Wrong notes</div><div class="v">${r.wrong}</div><div class="s">${r.hesitations} long pause${r.hesitations === 1 ? '' : 's'}</div></div>
      <div class="tile"><div class="k">Your speed</div><div class="v">${speed}</div><div class="s">${range}</div></div>
      <div class="tile"><div class="k">Even rhythm</div><div class="v">${r.evenness === null ? '–' : r.evenness + '%'}</div><div class="s">how steady the flow was</div></div>
    </div>
    <div class="rep-cols">
      <div>
        <div class="rh">Bar by bar</div>
        <div class="rep-strip" id="rep-strip">${strip}</div>
        <div class="rep-axis"><span>bar 1</span><span>23</span><span>42</span><span>${nM}</span></div>
        ${take.hasAudio ? `
        <div class="rh">Recording</div>
        <div class="player">
          <button class="round" id="rep-play" aria-label="Play recording">
            <svg viewBox="0 0 24 24" class="i-play"><path d="M8 5v14l11-7z"/></svg>
            <svg viewBox="0 0 24 24" class="i-pause"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>
          </button>
          <input type="range" id="rep-seek" min="0" max="1000" value="0" aria-label="Seek">
          <span class="time" id="rep-time">0:00</span>
        </div>
        <button class="secondary" id="rep-follow">Watch it back with the falling notes</button>` : ''}
      </div>
      <div>
        <div class="rh">What to work on</div>
        <ul class="tips">${r.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
      </div>
    </div>
    <div class="btn-row">
      ${focus ? `<button class="primary" id="rep-focus">Practise ${focus[0] === focus[1] ? `bar ${focus[0]}` : `bars ${focus[0]}–${focus[1]}`}</button>` : '<button class="primary" data-close-r>Done</button>'}
      <button class="danger" id="rep-del">Delete take</button>
    </div>`;
  openSheet('#sheet-report');

  $('#rep-strip').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) practiseRange(+b.dataset.m, +b.dataset.m, true);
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
  toast(`Loop set: ${from === to ? `bar ${from}` : `bars ${from}–${to}`}. Tap Start when ready.`, 2800);
}

// ------------------------------------------------------------------ takes list
async function renderTakes() {
  const list = $('#takes-list');
  let takes = [];
  try { takes = await store.listTakes(); } catch (e) { console.error(e); }
  if (!takes.length) {
    list.innerHTML = '<div class="empty"><b>No takes yet</b>Go to Play, tap Start and play along. Each run appears here with feedback and its recording.</div>';
    return;
  }
  list.innerHTML = takes.map((t) => {
    const r = t.report || {};
    const what = r.first ? (r.first === 1 && r.last === app.score.measures.length ? 'Whole movement' : `Bars ${r.first}–${r.last}`) : 'Not recognised';
    return `<button class="take" data-id="${esc(t.id)}">
      ${ring(r.overall || 0)}
      <div><div class="t1">${what}</div>
      <div class="t2">${fmtDate(t.date)} · ${fmtTime(Math.round(t.duration))}${r.tempo ? ` · speed ${pctOf(r.tempo)}%` : ''}${r.wrong ? ` · ${r.wrong} wrong` : ''}</div></div>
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
    <div class="tile"><div class="k">Whole piece</div><div class="v">${full}</div><div class="s">times played start to finish</div></div>`;

  const agg = aggregate(app.score, takes);
  $('#measure-map').innerHTML = agg.map((m) =>
    `<button class="mcell ${scoreClass(m.recent === null ? null : Math.round(m.recent))}" data-m="${m.n}" aria-label="Bar ${m.n}${m.recent === null ? ' not played' : ` score ${Math.round(m.recent)}`}">${m.n}</button>`).join('');
  $('#measure-map').onclick = (e) => {
    const b = e.target.closest('.mcell');
    if (b) practiseRange(+b.dataset.m, +b.dataset.m, true);
  };

  const recent = takes.filter((t) => t.report && t.report.measuresPlayed).slice(0, 30).reverse();
  if (recent.length < 2) {
    $('#trend').innerHTML = '<div class="sub" style="margin:4px">Your scores and speed will appear here after a couple of takes.</div>';
  } else {
    const W = 320, H = 120, P = 20;
    const x = (i) => P + (i * (W - 2 * P)) / (recent.length - 1);
    const y = (v) => H - P - (v / 100) * (H - 2 * P);
    const sp = recent.map((t) => (t.report.tempo ? pctOf(t.report.tempo) : null));
    const sv = sp.filter(Boolean);
    const sMin = Math.min(...sv, 40) - 5, sMax = Math.max(...sv, 100) + 5;
    const ys = (v) => H - P - ((v - sMin) / (sMax - sMin)) * (H - 2 * P);
    const sPath = recent.map((t, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(t.report.overall).toFixed(1)}`).join('');
    let tPath = '';
    sp.forEach((v, i) => { if (v) tPath += `${tPath ? 'L' : 'M'}${x(i).toFixed(1)},${ys(v).toFixed(1)}`; });
    $('#trend').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Score and speed over your recent takes">
      ${[0, 50, 100].map((v) => `<line class="axis" x1="${P}" x2="${W - P}" y1="${y(v)}" y2="${y(v)}"/><text class="lbl" x="2" y="${y(v) + 3}">${v}</text>`).join('')}
      <path class="l-tempo" d="${tPath}"/><path class="l-score" d="${sPath}"/>
      ${recent.map((t, i) => `<circle class="dot" cx="${x(i)}" cy="${y(t.report.overall)}" r="2.6"/>`).join('')}
      </svg><div class="key"><span><i style="background:var(--accent)"></i>Overall score</span><span><i style="background:var(--main)"></i>Speed (${Math.round(sMin + 5)}–${Math.round(sMax - 5)}%)</span></div>`;
  }

  const weak = agg.filter((m) => m.recent !== null && m.recent < 85).sort((a, b) => a.recent - b.recent).slice(0, 8).map((m) => m.n).sort((a, b) => a - b);
  const ranges = [];
  for (const n of weak) { const r = ranges[ranges.length - 1]; if (r && n - r[1] <= 2) r[1] = n; else ranges.push([n, n]); }
  const unplayed = agg.filter((m) => m.recent === null).map((m) => m.n);
  let html = ranges.slice(0, 4).map(([a, b]) => {
    const ms = agg.filter((m) => m.n >= a && m.n <= b && m.recent !== null);
    const avg = Math.round(ms.reduce((s, m) => s + m.recent, 0) / ms.length);
    return `<div class="focus-item"><div class="fi"><b>${a === b ? `Bar ${a}` : `Bars ${a}–${b}`}</b><span>recent average ${avg}</span></div><button class="chip" data-a="${a}" data-b="${b}">Practise</button></div>`;
  }).join('');
  if (unplayed.length && takes.length) {
    const a = unplayed[0];
    let b = a; while (unplayed.includes(b + 1) && b - a < 7) b++;
    html += `<div class="focus-item"><div class="fi"><b>Bars ${a}–${b}</b><span>not played yet</span></div><button class="chip" data-a="${a}" data-b="${b}">Learn</button></div>`;
  }
  $('#focus').innerHTML = html || `<div class="empty"><b>${takes.length ? 'Everything you played is solid' : 'Nothing yet'}</b>${takes.length ? 'Try the whole piece at a slightly faster speed.' : 'Play a take to get suggestions.'}</div>`;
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

function maybeRotateHint() {
  const portrait = matchMedia('(orientation: portrait)').matches;
  const small = Math.min(screen.width, screen.height) < 600;
  let ok = false;
  try { ok = sessionStorage.getItem('moonlight-portrait-ok') === '1'; } catch { /* */ }
  $('#rotate').hidden = !(portrait && small && !ok);
}

function maybeInstallHint() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  let seen = false;
  try { seen = localStorage.getItem('moonlight-install-hint') === '1'; } catch { /* */ }
  if (ios && !standalone && !seen) {
    showBanner('Put it on your Home Screen: tap <b>Share</b> then <b>Add to Home Screen</b>.');
    $('#banner-x').addEventListener('click', () => { try { localStorage.setItem('moonlight-install-hint', '1'); } catch { /* */ } });
  }
}

boot().catch((err) => {
  console.error(err);
  $('#st-live').textContent = `Could not start: ${err.message || err}`;
});

// for tests / debugging
window.__moonlight = app;
