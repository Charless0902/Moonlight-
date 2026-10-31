# Moonlight Practice

A practice companion for the first movement of Beethoven's *Moonlight* Sonata
(Op. 27 No. 2, I. Adagio sostenuto). It runs in the browser and can be added
to the iPhone or iPad Home Screen as an app.

You put your phone or tablet on the music stand and play. The app listens
through the microphone and follows you through the score:

- **Score following.** The engraved score highlights the note you just played
  and the next one, and scrolls along with you. A keyboard under the score
  shows the next notes (gold = right hand, blue = left hand) and glows on the
  keys it hears.
- **What comes next.** Note names for the next chord/arpeggio note, always
  one step ahead of you.
- **Wrong notes and hesitations.** A clear wrong note is flagged in red, with
  what was heard and what was expected. Long pauses before a note count as
  hesitations.
- **Recording.** Every take is recorded (audio stays on the device). You can
  play a take back with the score following the recording.
- **Feedback after each take.** You get an overall score, note accuracy,
  tempo (and how much it drifted), how even the triplets were, a bar-by-bar
  strip, and concrete suggestions such as "bars 32–35: loop slowly at
  half = 38".
- **Section practice.** You can pick a passage (presets for the opening,
  first theme, middle section, return of the theme and coda, or any bars you
  like) and loop it. Tapping a bar on the score starts from there.
- **Listen.** A real grand-piano recording plays the passage at a tempo you
  choose, with the score following along.
- **Progress.** Practice time, day streak, a colour map of all 69 bars from
  your recent takes, score/tempo trend, and what to focus on next.
- **Works offline** once it has been opened once. Recognition, recordings
  and statistics never leave the device.

## Put it on your iPhone or iPad

The app needs to be served over **https** (microphone access requires it).
The easiest way is GitHub Pages:

1. On GitHub, open the repository **Settings → Pages**.
2. Under *Build and deployment*, choose **Deploy from a branch**, select the
   branch that has these files (e.g. `main`) and the **/ (root)** folder, and
   click **Save**.
3. After a minute the site is live at
   `https://<your-user>.github.io/<repo-name>/`.
4. Open that address in **Safari** on the iPhone or iPad, tap **Share** and
   then **Add to Home Screen**.
5. Start it from the Home Screen icon, tap **Start**, allow the microphone,
   and play.

### Tips for good recognition

- Put the device on the music stand or the piano, roughly 0.5–1.5 m from
  the strings, with nothing covering the microphone.
- A quiet room helps. If notes are missed, raise **Settings → Microphone
  sensitivity**. If it reacts to noise, lower it.
- If the app loses its place, keep playing: after a few notes it finds you
  again on its own (*Find my place automatically*). You can also tap the bar
  you are in.
- The app gives you the benefit of the doubt. A note it cannot hear clearly
  (common when the same note is still ringing under the pedal) counts as
  played. Only clearly different pitches are reported as wrong.

## How the recognition works

All of it is in [`js/engine.js`](js/engine.js), in plain JavaScript with no
dependencies:

1. **Onsets.** An 85 ms FFT every ~11 ms gives a log-compressed spectrum.
   Positive spectral flux (SuperFlux-style, with a noise floor and an
   adaptive threshold) marks the moments when keys are struck.
2. **What got louder.** A 170 ms FFT, which is fine enough to separate
   neighbouring semitones down to about C3, is reduced to its spectral peaks
   and mapped onto the 88 keys. For each onset the engine compares the spectrum
   just after it with the one just before. That gives a "which keys just
   got louder" vector.
3. **Score following.** The app knows what the score says comes next, so it
   doesn't need to transcribe arbitrary music. It compares each onset with
   harmonic templates of the next few events. It considers merged and skipped
   notes, uses the current tempo to rule out implausible jumps, and finds wrong
   notes by looking at what is left after removing the expected chord. When the
   player is lost or jumps, it searches the whole movement for the place that
   best explains the last few onsets.

The score data (every note with its time, pitch, hand and bar) and the
engraved SVGs are generated from a scholarly digital edition by
[`tools/build_score.py`](tools/build_score.py).

## Development

It's a static site with no build step. Serve the folder and open it:

```bash
python3 -m http.server 8000      # then http://localhost:8000
```

Microphone access works on `localhost` and on https.

```bash
npm test                         # fast engine tests (synthesised audio)

# regenerate the score data / engravings (needs: pip install verovio)
python3 tools/build_score.py

# realistic evaluation: render performances with the piano samples
# (needs numpy, scipy, ffmpeg), then measure tracking accuracy
python3 tests/render_performance.py clean /tmp/perf/clean   # also: slow, mistakes, start32, restart
node tests/eval.mjs /tmp/perf
```

On simulated recordings (real piano samples, room reverb, phone-mic
coloration) the follower tracks about 98% of the notes in a clean
run-through. It recovers within a couple of seconds when the player starts
mid-piece or jumps back, and it rarely flags a correct note as wrong. Real
pianos, rooms and microphones vary; the sensitivity setting is there for that.

## Credits

- Music: Ludwig van Beethoven, Piano Sonata No. 14 in C♯ minor, Op. 27 No. 2
  (1801), public domain.
- Digital score: Craig Stuart Sapp,
  [beethoven-piano-sonatas](https://github.com/craigsapp/beethoven-piano-sonatas)
  (Humdrum encoding after the Durand 1915 edition, ed. Paul Dukas).
- Engraving: [Verovio](https://www.verovio.org).
- Piano sound: [Salamander Grand Piano](https://archive.org/details/SalamanderGrandPianoV3)
  by Alexander Holm, CC BY 3.0 (MP3s from the Tone.js audio repository).
