#!/usr/bin/env python3
"""Render a simulated performance of the movement with real piano samples.

Used to test the recognition engine offline. Produces a mono 48 kHz WAV plus
a ground-truth JSON describing what was "played" (including deliberate
mistakes) so tests can check what the follower reports.

usage: python3 tests/render_performance.py SCENARIO OUT_PREFIX
scenarios: clean, slow, mistakes, start32, restart, learner
"""
import json
import os
import random
import subprocess
import sys

import numpy as np
from scipy.signal import fftconvolve, lfilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SR = 48000
SAMPLES = {"Fs": 6, "A": 9, "C": 0, "Ds": 3}

_cache = {}


def sample_for(midi):
    """Nearest Salamander sample (every minor third) and its MIDI number."""
    best = None
    for f in os.listdir(os.path.join(ROOT, "audio", "piano")):
        name = f[:-4]
        pc = SAMPLES[name[:-1]]
        octave = int(name[-1])
        m = 12 * (octave + 1) + pc
        if best is None or abs(m - midi) < abs(best[1] - midi):
            best = (f, m)
    f, m = best
    if f not in _cache:
        raw = subprocess.run(
            ["ffmpeg", "-v", "quiet", "-i", os.path.join(ROOT, "audio", "piano", f),
             "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
            check=True, capture_output=True).stdout
        _cache[f] = np.frombuffer(raw, dtype=np.float32).copy()
    return _cache[f], m


def note_audio(midi, dur, vel):
    data, m = sample_for(midi)
    rate = 2 ** ((midi - m) / 12)
    n_out = int(min(len(data) / rate, (dur + 0.25) * SR))
    idx = np.arange(n_out) * rate
    out = np.interp(idx, np.arange(len(data)), data).astype(np.float32)
    rel = int(0.25 * SR)
    if n_out > rel:
        out[-rel:] *= np.linspace(1, 0, rel) ** 2
    return out * vel


def perform(score, scenario, seed=1):
    rng = random.Random(seed)
    events = score["events"]
    measures = {m["n"]: m for m in score["measures"]}
    q_bpm = {"clean": 100, "slow": 60, "mistakes": 84, "start32": 96, "restart": 90, "learner": 38}[scenario]
    jitter = {"clean": 0.012, "slow": 0.03, "mistakes": 0.02, "start32": 0.015, "restart": 0.02, "learner": 0.06}[scenario]

    # which events are played, in order (list of event indices)
    if scenario == "start32":
        first = next(i for i, e in enumerate(events) if e["m"] == 32)
        last = next(i for i, e in enumerate(events) if e["m"] == 40)
        order = list(range(first, last))
    elif scenario == "restart":
        a = next(i for i, e in enumerate(events) if e["m"] == 1)
        b = next(i for i, e in enumerate(events) if e["m"] == 9)
        c = next(i for i, e in enumerate(events) if e["m"] == 7)
        d = next(i for i, e in enumerate(events) if e["m"] == 14)
        order = list(range(a, b)) + list(range(c, d))
    elif scenario == "learner":
        last = next(i for i, e in enumerate(events) if e["m"] == 17)
        order = list(range(0, last))
    elif scenario in ("mistakes",):
        last = next(i for i, e in enumerate(events) if e["m"] == 17)
        order = list(range(0, last))
    else:
        order = list(range(len(events)))

    notes = []   # (time, midi, dur, vel)
    truth = []   # per performed onset: {event, t, kind}
    t = 0.5
    sec_per_q = 60.0 / q_bpm
    prev_q = None
    mistakes_at = set()
    if scenario == "mistakes":
        cand = [k for k in range(20, len(order) - 5)]
        rng.shuffle(cand)
        mistakes_at = set(cand[:18])
    for k, ei in enumerate(order):
        e = events[ei]
        if prev_q is not None:
            dq = e["q"] - prev_q
            if dq <= 0 or dq > 8:      # jump (restart) -> a breath
                dq = 2.0
            t += dq * sec_per_q
        prev_q = e["q"]
        if scenario == "slow":
            # gentle rubato: slow down at the end of every 4 bars
            pass
        onset = t + rng.gauss(0, jitter)
        kind = "ok"
        played = [list(n) for n in e["n"]]
        if k in mistakes_at:
            r = k % 3
            # only alter the upper (triplet / melody) notes, the most common slips
            if r == 0:
                kind = "wrong"
                top = max(played, key=lambda n: n[0] if n[1] == 1 else -1)
                top[0] += rng.choice([-1, 1, 2])
            elif r == 1:
                kind = "missed"
                played = [n for n in played if n[1] == 2]  # drop right-hand notes
            else:
                kind = "extra"
        for n in played:
            midi, staff, _layer, dur_q = n[0], n[1], n[2], n[3]
            # pedal: notes ring until the next bass change
            ring = max(dur_q * sec_per_q, 2 * sec_per_q if staff == 1 else dur_q * sec_per_q)
            vel = (0.9 if staff == 2 else 0.55) * (1 + rng.gauss(0, 0.08))
            if n[2] == 1 and staff == 1 and dur_q > 0.4:
                vel = 0.95  # melody sings
            notes.append((onset + (rng.gauss(0, 0.006) if staff == 2 else 0), midi, ring, vel))
        if kind == "extra":
            notes.append((onset + 0.09, played[0][0] + 7, 0.4, 0.5))
        truth.append({"event": ei, "t": round(onset, 4), "kind": kind,
                      "m": e["m"], "played": [n[0] for n in played]})
    return notes, truth, q_bpm


def render(notes, length):
    out = np.zeros(int((length + 3) * SR), dtype=np.float32)
    for t, midi, dur, vel in notes:
        a = note_audio(midi, dur, vel)
        i = int(t * SR)
        out[i:i + len(a)] += a[: len(out) - i]
    # room: short exponential reverb
    rng = np.random.default_rng(3)
    ir_len = int(0.6 * SR)
    ir = rng.standard_normal(ir_len) * np.exp(-np.arange(ir_len) / (0.12 * SR))
    ir[0] = 25
    out = fftconvolve(out, ir.astype(np.float32))[: len(out)] / 25
    # phone microphone: lose the deep bass, add hiss
    out = lfilter([1, -1], [1, -0.99], out)
    out += rng.standard_normal(len(out)) * 0.002
    out /= max(1e-9, np.max(np.abs(out))) / 0.5
    return out.astype(np.float32)


def write_wav(path, data):
    pcm = (np.clip(data, -1, 1) * 32767).astype("<i2")
    import wave
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())


def main():
    scenario, prefix = sys.argv[1], sys.argv[2]
    score = json.load(open(os.path.join(ROOT, "data", "score.json")))
    notes, truth, bpm = perform(score, scenario)
    length = max(t + d for t, _, d, _ in notes)
    audio = render(notes, length)
    write_wav(prefix + ".wav", audio)
    with open(prefix + ".json", "w") as f:
        json.dump({"scenario": scenario, "qBpm": bpm, "sr": SR, "truth": truth}, f)
    print(f"{scenario}: {len(truth)} onsets, {len(audio) / SR:.1f}s -> {prefix}.wav")


if __name__ == "__main__":
    main()
