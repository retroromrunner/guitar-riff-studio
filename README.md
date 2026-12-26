# Guitar Riff Studio

[![Netlify Status](https://api.netlify.com/api/v1/badges/f010053d-bdf8-4e30-adec-3984472fa7bb/deploy-status)](https://app.netlify.com/projects/guitar-riff-studio/deploys)

A complete, offline-capable guitar riff workshop that runs entirely in the browser with **zero runtime dependencies**: a tiny Node.js HTTP server stores your riffs as JSON, and a vanilla HTML/CSS/JS single-page app synthesises every sound live with the Web Audio API (no audio files, samples, CDNs, frameworks or build step).

Write riffs on a six-string fretboard (frets 0–24) or edit the tab directly, audition clean / overdrive / distortion / bass tones with a six-knob amp, practise with a swing-capable metronome and count-in, check your notes against a scale/chord helper, load original riffs in six styles, and export MIDI or WAV — all from one dark studio screen.

![Screenshot Guitar Riff Studio](guitar-riff-studio.png)
---

## Quick start

Requirements: **Node.js 18+** (developed and tested on Node 26) and a modern browser with Web Audio.

```bash
cd guitar-riff-studio
npm start                 # serves http://localhost:3000
```

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address (use `127.0.0.1` to keep it local) |
| `RIFFS_FILE` | `./data/riffs.json` | Where saved riffs are persisted |

There is nothing to install (`npm install` is not needed) and no build step. Open <http://localhost:3000>, press **Play**, and start editing.

After the first load, a service worker caches the app shell so it keeps opening even when the server is stopped; saved riffs remain available from the browser's local mirror and any new saves sync automatically once the server is reachable again.

---

## Feature tour

### Transport & rhythm
- **Play / Pause / Resume / Stop** with a 25 ms look-ahead, absolute-time scheduler (no `setInterval` jitter) that stays drift-free across tempo changes and loops.
- **Loop** (on by default) repeats the riff indefinitely; turn it off and playback stops cleanly at the end.
- **Tempo 40–240 BPM** via number box, ± buttons or slider — changes apply immediately while playing (and restart the current step).
- **Time signatures** 4/4, 3/4 and 6/8 (BPM counts quarter notes; a 6/8 bar is 3 quarter beats / 6 eighth-note clicks with accents on 1 and 4).
- **Playback speed** 100%, 75%, 50% — changes apply live without leaving the loop.
- **Swing 0–100%** delays off-beat eighths from straight up to dotted (more than triplet) feel; used by playback, WAV rendering and MIDI export.
- **Count-in**: one full bar of clicks at the current meter before bar 1 (position readout shows the count-in beat).
- **Metronome**: accented downbeat clicks while playing, rescheduled cleanly on timing changes.
- Live position readout ("Playing · step 3 of 12", pass number), progress bar and step highlighting in the tab.

### Amp rack — four synthesised instruments
Built from scratch in `public/js/synth.js` using Web Audio only:
- Plucked strings are **extended Karplus–Strong** physical models. Each note is synthesised from a harmonic excitation shaped by fractional pick position and velocity (plus a little shaped pick/friction noise), fed into a delay loop with an **allpass fractional-delay correction** and adaptive one-pole damping so pitch is accurate and natural high-frequency decay does not collapse sustain at high frets. Wound vs plain strings, fret position, pick strength, articulation and a 4-step repeated-note variation all change the generated waveform.
- The amplifier chain is a **two-stage nonlinear amp**: `input trim → pickup/body/cable filters → pre-emphasis → stage 1 biased oversampled waveshaper → inter-stage high/low-pass shaping → stage 2 biased oversampled waveshaper → DC blocker → tone stack (low shelf, two peaking EQs, tone low-pass, high shelf) → procedural speaker-cabinet convolution + resonances → parallel dry / tempo-synced delay / generated convolution reverb → preset-tuned compressor → master`. Each preset has its own voicing, cabinet impulse, compression curve and drive structure; **Bass** adds a filtered sub-octave string layer and a darker cabinet.
- **Note feel** (per selected note in the tab): pick strength 20–100% (soft/hard velocity) and articulations **Normal / PM (palm mute) / H.O. (hammer-on) / P.O. (pull-off) / Slide**, marked in the tab as subtle velocity styling and small `PM`, `H`, `P`, `/` badges. Hammer-ons/pull-offs only become legato when the previous note on the same string is adjacent and in the right direction; slides glide in from the adjacent note (or a nearby fret when standalone).

| Preset | Character | GM program (MIDI export) |
| --- | --- | --- |
| Clean Electric | Sparkling single-coil clean | 27 |
| Overdrive | Warm tube breakup with singing mids | 29 |
| Distortion | Saturated high-gain scooped stack | 30 |
| Bass Guitar | Round electric bass with sub-octave weight | 33 |

- Six knobs per preset: **Gain, Distortion, Tone, Reverb, Delay, Sustain** (preset defaults are restored when switching presets).
- **Audition tone** button plays a short three-note chord through the current amp so you can dial in a sound without loading a riff.
- Notes preview immediately when you click a fret or a tab number.

### Fretboard
- Six strings × frets 0–24 (open + 24), standard tuning E A D G B E (displayed low-to-high as strings 6→1), with fret markers, inlays, note names and octave labels where space allows.
- Hover, focus or tap a fret to read its **note name + octave, frequency (Hz) and MIDI number**.
- Dynamic highlights coming from the Music Theory panel: root notes, in-scale frets, chord tones, selected-step notes, selected/used notes.
- **Scale lock** blocks out-of-scale frets (with an explanatory toast) when enabled.
- Click a fret to write it into the next step; hold **Shift** while clicking to stack notes into a chord in the same step. Click the same fret again (Shift) to remove it.
- On touch devices (no Shift key), untick **Auto-advance** to keep stacking notes in the current step.

### Riff / tab editor
- Readable six-line ASCII tab with bar numbers, beat sub-labels, per-step duration, bar separators, a sticky right-hand "add step" cell, click-to-select and playing/selected/range highlights.
- Note lengths: **16th, 8th, quarter, half** — choose the length for new steps or change the duration of the selected step.
- **Rests**, **+ New step**, **Insert step**, **Delete step**, **Remove note**, **Copy** / **Paste** of a step or a multi-step range.
- **Undo / Redo** (up to 100 editor snapshots) for notes, durations, rests, insertion/deletion and paste.
- Select notes by clicking their tab number; **Delete/Backspace**, the Remove note button, or a **double-click** removes a note.
- Auto-advance option (on by default): after writing a note at the end of the riff, the cursor moves to a fresh step; turn it off to build chords by tapping frets.
- Working copy auto-saves to `localStorage`, so an accidental refresh (even offline) restores your unsaved riff.

### Music theory helper
- **Root** selector (12 pitch classes) and **scale**: Major (Ionian), Natural Minor (Aeolian), Harmonic Minor, Major Pentatonic, Minor Pentatonic, Blues, Dorian, Mixolydian.
- **Chord overlay**: no chord, Major, Minor, Power chord (5), Dominant 7, Minor 7 — chord tones are highlighted in the fretboard and listed separately.
- Scale-degree chips, automatic scale classification of the current riff (best fit + confident match), in-scale counts out of 150 fret positions, and an optional **Lock notes to scale** toggle.
- Toggle **Highlight scale** off for an uncluttered fretboard.

### Original riff library (6 styles)
Every example is an original 16-beat phrase (four 4/4 bars) stored as editable data — no copyright material or audio files — and loads with one click, applying its key, scale, tempo, time signature, swing, preset and knob settings:

| Riff | Style | Tempo / meter | Notes |
| --- | --- | --- | --- |
| Midnight Freeway | Classic Rock | 108 BPM, 4/4 | Open-road power-chord stomp, E minor pentatonic |
| Blue Lamp Shuffle | Blues | 96 BPM, 4/4, 67% swing | 12-bar E blues shuffle with a V–IV turnaround |
| Iron Tempest | Heavy Metal | 168 BPM, 4/4 | E natural-minor palm-muted gallop and ascending run |
| Neon Basement | Punk Rock | 184 BPM, 4/4 | Three-chord downstroke energy with a major-pentatonic lead |
| Velvet Pocket | Funk | 104 BPM, 4/4 | 16th-note single-coil groove over Em7 / Am7 / D9 |
| Rain on Satellite | Alternative Rock | 122 BPM, 4/4 | Dreamy eighth-note arpeggios in B minor with delay/reverb |

### Saving, persistence & offline use
- **Save** (or `Ctrl/Cmd+S`) writes the riff to the server as JSON, then refreshes the library. New riffs get a UUID; subsequent saves `PUT` updates.
- **Save As** opens a small dialog to fork the current riff under a new name/id.
- **My riffs** tab lists saved riffs (tempo, meter, key, preset, step count, "Open" and "Sync pending" badges, relative timestamp) with **Load** and **Delete** (with confirmation).
- If the server is unreachable, saving still succeeds locally: the riff is stored in the browser's local mirror (`localStorage`) with a "Sync pending" badge and flushed automatically when the browser reports `online` (or on refresh). Deletes made offline queue and sync the same way. Sync passes are serialised so two reconnects can never double-create a riff.
- **Service worker** (`public/sw.js`): network-first for static shell assets with cache fallback; `/api/` responses are never cached. Opening the app with the server down restores the UI, the working copy and the locally mirrored library, and all audio/MIDI/WAV features still work.

### Exports
- **MIDI (.mid)**: Standard MIDI File format 0, 480 PPQ, one track, tempo and time-signature meta events, GM program for the active preset, swing-adjusted note on/off events with matching gaps, and End-of-Track at the end of the riff. Per-note velocity is exported (`round(velocity × 127)`, clamped 1–127; default 96), and palm-muted notes get a shortened note-off (55% of the step, minimum 1 tick). Hammer-ons, pull-offs and slides keep the written duration; they are not encoded as MIDI legato/bend data. Downloads directly from the browser.
- **WAV (.wav)**: the riff is re-rendered note-for-note through the same performance plan and amp chain in an `OfflineAudioContext` (44.1 kHz, 16-bit stereo PCM, peak-guarded below full scale) and downloaded as a `.wav` (0.06 s lead-in, one pass of the riff, 2.4 s reverb/delay tail). Velocity, palm mute, hammer-on/pull-off, slide glide and repeated-note variation are included, identical to live playback. Playback speed, count-in and metronome are intentionally not included.

---

## Controls & shortcuts

| Action | How |
| --- | --- |
| Play / Pause / Resume | `Space` (when not typing) or Play button |
| Stop | Stop button (or pause then load/edit) |
| Undo / Redo | `Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`, `Ctrl/Cmd+Y`, or toolbar |
| Save | `Ctrl/Cmd+S` or Save button |
| Write note | Click a fret on the fretboard |
| Add note to same step (chord) | `Shift` + click fret (or disable Auto-advance) |
| Remove note | Select in tab then `Delete`/`Backspace`, double-click it, or Remove note |
| Add rest | `R` or Rest button |
| New step at end | `N`, `+ New step`, or the trailing `+` tab cell |
| Insert step after selection | `I` or Insert step button |
| Delete selected step / section | `Shift+Delete` or Delete step button |
| Copy / paste step or section | `Ctrl/Cmd+C` / `Ctrl/Cmd+V` or toolbar buttons |
| Toggle loop | `L` or Loop button |
| Select a step / range | Click a tab header or beat label / `Shift`+click another header |
| Select a note | Click its number in the tab |
| Change selected note pick strength | Note feel slider in the editor toolbar (20–100%) |
| Set selected note articulation | Normal / PM / H.O. / P.O. / Slide buttons next to the slider |
| Clear selection / range | `Esc` |
| Hide/show theory helper | "Hide" in the panel or "Theory" in the top bar |
| Tempo | Number input (40–240), − / + buttons, slider |

(Shortcuts are ignored while typing in an input or select.)

---

## HTTP API & data format

`server.js` exposes a small JSON API backed by an atomically-written file (`data/riffs.json` by default). Writes go to a temporary file and are renamed into place; unreadable/corrupt files are backed up before being reset; request bodies are limited to 1 MB and riffs are validated/sanitised.

| Method & path | Behaviour |
| --- | --- |
| `GET /api/health` | `{ ok: true, name, riffs, storage }` |
| `GET /api/riffs` | `{ riffs: [riff, …] }` newest first |
| `GET /api/riffs/:id` | One riff or 404 |
| `POST /api/riffs` | Create a riff (accepts a client UUID `id`; 409 if duplicate). Returns 201 + record |
| `PUT /api/riffs/:id` | Update/replace a riff; 404 if unknown |
| `DELETE /api/riffs/:id` | Delete; 204 or 404 |

Stored file:

```json
{
  "version": 1,
  "riffs": [
    {
      "id": "uuid",
      "name": "My Riff",
      "style": "Classic Rock",
      "tempo": 120,
      "timeSignature": "4/4",
      "swing": 0,
      "defaultDuration": 0.5,
      "key": { "root": "E", "scale": "minorPentatonic", "chord": "none", "restrict": false, "highlight": true },
      "sound": { "preset": "overdrive", "gain": 0.78, "distortion": 0.55, "tone": 0.6, "reverb": 0.18, "delay": 0.12, "sustain": 0.6 },
      "steps": [
        { "duration": 0.5, "notes": [{ "string": 6, "fret": 0 }] },
        { "duration": 0.5, "notes": [{ "string": 6, "fret": 3, "velocity": 0.85, "articulation": "palmMute" }] },
        { "duration": 0.5, "notes": [{ "string": 2, "fret": 5, "articulation": "hammerOn" }] },
        { "duration": 0.5, "notes": [] }
      ],
      "createdAt": "2026-…",
      "updatedAt": "2026-…"
    }
  ]
}
```

`duration` is in quarter-note beats (`0.25`, `0.5`, `1`, `2`); `string` is 1 (high e) to 6 (low E); `fret` is 0–24. Notes inside a step are stored sorted by string. Notes also accept two optional, backwards-compatible fields: `velocity` (pick strength `0.05`–`1`, rounded to 2 decimals; omitted means the default `96/127` ≈ 0.76) and `articulation` (`palmMute`, `hammerOn`, `pullOff`, `slide`; `normal` is omitted). Legacy `{ "string", "fret" }` riffs load and play unchanged; the server clamps velocity, strips invalid/unknown articulations and keeps old files valid. Static files are served from `public/` with path-traversal protection; extension-less paths fall back to the SPA shell.

---

## Project structure

```
server.js                 Node HTTP server, static files, JSON API, RiffStore, sanitizeRiff
package.json              start / test / test:e2e / compare scripts (no dependencies)
public/
  index.html              App shell markup
  styles.css              Dark studio theme, responsive layout (1440 → 390 px)
  sw.js                   Offline app-shell service worker
  manifest.webmanifest    PWA metadata
  icon.svg                App icon / favicon
  js/
    app.js                UI controller, state, editor actions, undo/redo, library, exports, keyboard
    theory.js             Tuning, MIDI/note helpers, scales, chords, classification
    timeline.js           Tempo/speed/swing timeline, metronome & count-in clicks, bar layout
    synth.js              Extended Karplus-Strong plucks, two-stage amp + cab IR, performance plan, offline render
    transport.js          Look-ahead PlaybackEngine (play/pause/resume/stop/live timing)
    storage.js            RiffStoreClient: server sync + localStorage mirror + pending queue
    library.js            Six original example riffs
    midi.js               Format-0 MIDI writer
    wav.js                PCM WAV encoder + decoder (used by tests)
test/
  unit.test.mjs           21 Node tests (theory, timeline, synth, feel dynamics, WAV, MIDI, server, storage)
  e2e.mjs                 Playwright browser end-to-end suite (22 checks)
  compare.mjs             Old-vs-new engine comparison + WAV sample generator
  legacy/synth-v1.js      Frozen v1 engine used only by the comparison harness
data/riffs.json           Created on first save (override with RIFFS_FILE)
```

---

## Tests

### Unit / integration tests (no dependencies)

```bash
npm test
```

Runs `node --test test/unit.test.mjs` (21 tests, ~1 s):

- **Theory**: every scale's pitch classes and note names, chord tones, classification of each example riff.
- **Timeline**: tempo/speed/beat lengths, swing offsets (straight → dotted limits), metronome click placement and accents, count-in length for 4/4, 3/4 and 6/8, invalid/out-of-range tempo handling.
- **Library**: six valid examples, original names/styles, 16-beat 4/4 phrases, valid string/fret/duration/sound data.
- **Synthesis**: every pluck is audible and decays; detected pitch within 15 cents for MIDI notes 40–96 across all four presets; each preset produces a distinct waveform signature and `ampSettings`; bass adds sub-octave energy; hard vs soft velocity changes brightness; repeated notes vary deterministically across a 4-step cycle; wound vs plain strings differ at the same pitch.
- **Articulations & performance plan**: palm mute is tightly damped; hammer-ons/pull-offs are darker; legato articulations stay in tune; hammer-on/pull-off/slide resolution, fallback rules, legato overlap, velocity clamping and variation cycling are verified; timeline forwards optional note fields.
- **MIDI dynamics**: per-note velocity scaling/clamping and shortened palm-mute note-offs are parsed from exported bytes.
- **WAV**: encode/decode round-trip of 16-bit stereo PCM.
- **MIDI**: parser validation — header, division, tempo/time-signature meta, GM programs, note count and ticks, swing-adjusted timing, per-note velocity and palm-mute lengths, all six examples.
- **Server**: static assets, traversal protection, API CRUD, sanitisation (including velocity clamping and articulation stripping), 409 duplicates, persistence across store instances, corrupt-file backup, restart survival.
- **Client store**: offline queue, sync on reconnect, 409 fallback, delete queue, working copy.

### Browser end-to-end tests (Playwright, external tooling only)

Playwright is **not** an app dependency. It is used only by `test/e2e.mjs` to drive real headless Chromium against a real server process. To run it, install Playwright somewhere outside the project and point `PLAYWRIGHT_MODULE` at it:

```bash
mkdir -p /tmp/grs-test && cd /tmp/grs-test
npm init -y && npm i playwright && npx playwright install chromium
# On minimal Linux images Chromium may also need system libs (libnss3, libnspr4, libasound2 …).

cd /path/to/guitar-riff-studio
PLAYWRIGHT_MODULE=/tmp/grs-test/node_modules/playwright/index.mjs npm run test:e2e
```

Screenshots and exported files are written to `/tmp/grs-artifacts` (override with `GRS_ARTIFACTS`). The suite starts its own server on a random port with a temporary `RIFFS_FILE`, then runs 22 checks covering:

1. Homepage load, rendered fretboard (6 × 25 frets), tab, transport, amp, library and controls.
2. Scale/root/chord highlighting counts against independently computed values, chip lists, highlight toggle, hover note name/octave/Hz/MIDI readout.
3. Fretboard writing, scale-lock rejection with toast, auto-advance, note preview voice, undo/redo, note selection highlighting.
4. Editor: durations, Shift-click chords and note toggling, rests, insert/delete step, range copy/paste, remove note (button, keyboard, double-click), keyboard shortcuts, auto-advance off.
5. Note feel controls: disabled without selection, 76% default, slider preview/commit, soft/hard classes, PM/H/O/P/O/Slide markers and aria state, undo/redo, server save + reload round-trip, cleanup, and offline audio checks (hard picking louder/brighter, palm mute damped, legato run darker).
6. Offline renders: finite stereo 44.1 kHz audio, non-silent for all four presets, distinct loudness/crest/brightness/sub-octave signatures, pitch within 12 cents at five fretboard positions, and measurable effects of every amp knob (tone, gain, drive, reverb, delay, sustain).
7. Tempo timing measured from rendered audio onsets at 90 / 180 / 240 BPM (ratio 2:1, onset gaps), plus speed multiplier.
8. Live playback through an `AnalyserNode` tap: non-silent audio throughout, loop passes ≥ 2, pause freezes position and suspends context, resume, live tempo and speed changes, stop releases voices, non-loop auto-stop.
9. Count-in (4/4 and 6/8, one bar of clicks before bar 1) and metronome click scheduling.
10. Live-vs-WAV consistency: instruments `ref.triggerNote` during real playback and verifies every note's pitch, velocity, articulation, from-pitch, variation, legato overlap, onset and duration matches the performance plan used by offline rendering, including legato fallbacks.
11. Library example load (tempo/preset/knobs/theory/style UI), edits, Save to JSON file, card metadata, reload restoring working copy.
12. Fresh browser profile loading the saved riff from the server, Save As copy, delete confirmation, semantics of delete.
13. Real server process restart: riff still on disk and served/reloaded afterwards.
14. Offline save via `context.setOffline(true)`: local queue + pending badge, further offline edit, reconnect sync of the latest state, server + disk verification.
15. MIDI download parsed independently: header, program, tempo, meter, pitch set, note count, ordering, EOT tick.
16. WAV download parsed independently: RIFF/fmt/data chunks, stereo 44.1 kHz 16-bit, duration, RMS/peak, stereo width, lead-in silence.
17. Service worker offline reload: cached shell, local library mirror, audio rendering still available, online recovery.
18. Keyboard shortcuts (Space play/pause, typing spaces in inputs, Ctrl+S), tempo clamping/buttons/slider, 3/4, 6/8 & 4/4 timelines, swing label/state, preset switching, knob UI, audition chord.
19. Responsive layout at 1440, 1100, 820 and 390 px: no document or element overflow outside intentional fretboard/tab scrollers.
20. Console hygiene: zero unexpected console errors, HTTP error responses or uncaught exceptions during the whole run.

All 22 e2e checks and all 21 unit tests pass.

### Old-vs-new engine comparison + WAV samples

```bash
PLAYWRIGHT_MODULE=/tmp/grs-test/node_modules/playwright/index.mjs npm run compare
# optional: npm run compare -- --out /path/to/output
```

`test/compare.mjs` renders the same riffs through the frozen v1 engine (`test/legacy/synth-v1.js`) and the current v2 engine in headless Chromium (real `OfflineAudioContext`), checks 27 objective assertions, writes `metrics.json` plus 8 short WAV samples (`{clean,overdrive,distortion,bass}-{old,new}.wav`, 3.65 s expressive riff) and exits non-zero if an improvement regresses. Default output directory: `/tmp/grs-artifacts/compare` (override with `GRS_COMPARE_OUT` or `--out`). It measures:

- pitch error across the fretboard (E2 → E6), clean envelope, attack rise, spectral centroid and HF decay;
- per-preset loudness/peak/crest/centroid/high-band/top-end (>5 kHz)/sub-octave signatures and tone-knob response;
- repeated-note variation (CV of attack HF/centroid), string-dependent timbre at the same pitch, velocity response, palm-mute damping, legato-run darkness and slide pitch glide. v1 renders each of these "feel" variants identically (0 waveform difference) while v2 measurably changes the audio.

---

## Known limitations & non-goals

- **Synthesised instruments, not samples.** Guitars/bass are extended Karplus–Strong plucks with a deterministic harmonic excitation through a procedural two-stage amp chain; they are stylised and not indistinguishable from real recordings. The reverb, speaker cabinets and pickup/body filters are approximations via biquads/convolution, not measured impulse responses or circuit models.
- **Remaining artificialities in the guitar model**: there is no true 3D body/neck model, string stiffness/inharmonicity, fret buzz/dead notes, sympathetic resonance, pickup position switching, microphone placement or feedback; two-stage waveshaping is static tanh curves + filters rather than a stateful tube circuit; the cabinet IR is a short synthetic direct impulse + reflections + diffuse noise; palm mute is a damped/filtered envelope with a thump rather than a separate palm/string interaction; hammer-ons/pull-offs are represented by a softer, darker excitation and overlapping envelope rather than finger mechanics; slide is a short `playbackRate` glide plus band-limited noise, not a continuous re-fretting model; and repeated-note variation is a deterministic 4-step cycle, so very long runs of one pitch can reveal the pattern. It sounds much more natural than raw noise-excited Karplus–Strong, but trained ears will still hear a simulation.
- **Browser support tested in Chromium only.** The app relies on standard Web Audio (`OfflineAudioContext`, `ConvolverNode`, `DynamicsCompressorNode`, `AudioContext.suspend/resume`), `structuredClone`/`crypto.randomUUID` fallbacks, CSS `conic-gradient` and service workers; recent Firefox/Safari should work but were not part of the automated run. Audio needs a user gesture on most browsers (the first Play/preview click provides it).
- **MIDI export is single-track format 0** with one GM program, per-note velocities and shortened palm-mute note-offs, but no sustain pedal, bends, legato/hammer-on meta, articulation markers or multi-part arrangement. Slide glides, hammer-on/pull-off feel and repeated-note variation are therefore approximated only in the built-in synth and WAV render, not in MIDI playback on other instruments. Swing is baked into absolute ticks. Tempo is exported as the riff's written BPM (playback-speed and loop/count-in settings are not applied).
- **WAV export renders one pass** of the riff (ignoring loop, count-in, metronome and playback speed), always 44.1 kHz 16-bit stereo with a fixed 0.06 s lead-in and 2.4 s tail, using the same performance plan as live playback (so velocity, articulations and variation match). Peak-guarding scales the whole render down if it would exceed 0.985 rather than limiting individual peaks, which can make very hot multi-voice riffs slightly quieter overall. Long, low-tempo riffs at high sustain are memory-hungry during rendering (a few hundred MB transiently in the browser).
- **The local server is single-user and unauthenticated.** Riffs are stored in one JSON file on the machine running `node server.js`; anyone who can reach the port can read/overwrite them. Atomic writes protect against corruption, not against concurrent editors overwriting each other's changes (last write wins).
- **Offline sync is per-browser profile.** The local mirror/pending queue lives in `localStorage` for that origin; syncing across devices/profiles happens only through the same server, and there is no conflict UI — pending local saves overwrite the server copy by id on reconnect.
- **Theory helper is a visual guide, not a full DAW.** Scales are pitch-class sets based on C-based note names; there is no key signature spelling (e.g. D# vs Eb is always shown as a sharp), no chord inversions/voicings, no tempo automation, and the scale classifier is a heuristic returning the lowest "outside notes" count.
- **Undo/redo covers editor operations** (notes, durations, rests, steps, paste, note velocity/articulation), not amp knobs, riff name/style, tempo/swing, time signature or theory overlay changes.
- **Note feel controls apply to one selected note at a time**; there is no multi-note selection or section-wide velocity/articulation paint tool, and no articulation-specific keyboard shortcut (the toolbar buttons are the way to set them).
- **Touch chord entry**: phones/tablets have no Shift-click, so chords are built by turning Auto-advance off and tapping additional frets in the same step (documented in the toolbar tooltip); drag-and-drop note moving and multi-select of notes are not implemented.
- **No audio recording/input, no microphone, no AudioWorklet, no VST/plugin support, no user accounts or cloud sync, no sample import, and no PDF/image export** of the tab.
- **Playwright e2e suite is optional tooling**, not shipped as a dependency. On minimal Linux it needs extra system libraries for Chromium (the suite prints a clear message if Playwright is missing).
