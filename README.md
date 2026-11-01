# Moonlight Practice

A practice companion for the first movement of Beethoven's *Moonlight* Sonata
(Op. 27 No. 2, I. Adagio sostenuto). It runs in the browser and can be added
to the iPhone or iPad Home Screen as an app. It is made for holding the phone
**sideways** (landscape), and you don't need to read sheet music.

Put the phone on the music stand and play. Notes fall towards a piano
keyboard, and the app listens through the microphone:

- **Falling notes.** Each note is a block labelled with its name (C♯, E,
  G♯…) that falls down its key's lane. Play it when it reaches the gold
  line; the key lights up at that moment. Gold blocks are the right hand,
  blue blocks the left hand. Notes you've played turn green, wrong ones red.
- **See what's coming.** You always see the next few seconds of music, so
  you can get ready for the next notes before you play the current one.
  You choose how far ahead (2 to 6 seconds).
- **Two ways to play.**
  - *Wait for me* (default): notes fall at your chosen speed, but stop at the
    line until you play them, so you are never left behind.
  - Steady: switch *Wait for me* off and the notes keep falling at an even
    speed, like a metronome. Good for working on rhythm.
- **Speed control.** − / + in steps of 5%, from 20% to 150%. 100% is the
  tempo printed in the edition (quarter note = 54 per minute, about 5 minutes
  for the whole movement, like most recordings). It starts at 70%.
- **Wrong notes and long pauses.** A clear wrong note flashes its key red and
  tells you what was heard and what was expected.
- **Recording.** Every take is recorded (audio stays on the device). You can
  watch a take back with the falling notes moving in time with your
  recording.
- **Feedback after each take.** You get an overall score, right/wrong notes,
  your speed and how much it wandered, how even the rhythm was, a
  bar-by-bar strip, and suggestions such as "bars 32–35: loop this spot at
  55% with Wait for me on".
- **Section practice.** Pick a passage (presets for the opening, first
  theme, middle section, return of the theme and ending, or any bars), loop
  it, or drag the falling notes up and down to choose where to start.
- **Listen.** A real grand-piano recording plays the passage at your speed
  while the notes fall and the keys light up, so you can watch how it goes.
- **Progress.** Practice time, day streak, a colour map of all 69 bars from
  your recent takes, score/speed trend, and what to focus on next.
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
5. Start it from the Home Screen icon and turn the phone sideways. If it
   doesn't rotate, switch off *Portrait Orientation Lock* in Control
   Center. Tap **Start**, allow the microphone, and play.

### Tips for good recognition

- Put the device on the music stand or the piano, roughly 0.5–1.5 m from
  the strings, with nothing covering the microphone.
- A quiet room helps. If notes are missed, raise **Settings → Microphone
  sensitivity**. If it reacts to noise, lower it.
- If the app loses its place, keep playing: after a few notes it finds you
  again on its own (*Find my place automatically*).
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

The note data (every note with its time, pitch, hand and bar) is generated
from a scholarly digital edition by [`tools/build_score.py`](tools/build_score.py).
The falling notes and keyboard are drawn on a canvas by
[`js/roll.js`](js/roll.js).

## Development

It's a static site with no build step. Serve the folder and open it:

```bash
python3 -m http.server 8000      # then http://localhost:8000
```

Microphone access works on `localhost` and on https.

```bash
npm test                         # fast engine tests (synthesised audio)

# regenerate the note data (needs: pip install verovio)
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
- Score conversion: [Verovio](https://www.verovio.org).
- Piano sound: [Salamander Grand Piano](https://archive.org/details/SalamanderGrandPianoV3)
  by Alexander Holm, CC BY 3.0 (MP3s from the Tone.js audio repository).
