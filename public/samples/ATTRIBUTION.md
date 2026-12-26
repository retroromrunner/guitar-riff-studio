# Sample bank attribution and provenance

The optional **Samples** engine in Guitar Riff Studio plays a compact bank of
direct (unprocessed) instrument recordings through the same amp, cabinet and FX
chain as the procedural synthesizer. Every recording below is released under
**CC0 1.0 Universal (public domain dedication)**; the full upstream license and
readme files are committed next to the samples:

| Bank | Recordings | Used for | Upstream | License files |
| --- | --- | --- | --- | --- |
| `guitar` | FreePats **Electric Guitar FSBS (direct)**, version 2022-09-11, bridge-pickup direct recordings of a Fender-style electric guitar (48 kHz / 24-bit mono WAV) | Clean, Overdrive and Distortion presets | <https://github.com/freepats/electric-guitar-FSBS-direct> | [`guitar/LICENSE.txt`](guitar/LICENSE.txt), [`guitar/README.txt`](guitar/README.txt) |
| `bass` | Karoryfer **Growlybass**, Squier Jazz Bass played finger-style with both pickups, direct (44.1 kHz / 24-bit mono WAV, `f` velocity layer) | Bass preset | <https://github.com/sfzinstruments/karoryfer.growlybass> | [`bass/LICENSE.txt`](bass/LICENSE.txt), [`bass/README.txt`](bass/README.txt) |

No other recordings, sample libraries or paid services are used. All other
audio in the app (synth engine, reverb/cabinet impulse responses, metronome)
remains procedurally generated at runtime.

## Files and modifications

The files under `public/samples/guitar/` and `public/samples/bass/` are
**modified** excerpts of the upstream CC0 recordings, rebuilt by
`scripts/build-samples.mjs` from the raw files cached outside the repository:

- Two hard/full round-robin takes (`rr1`, `rr2`) per selected root note.
- Leading silence trimmed; the tail is kept to a fixed length and given a
  raised-cosine fade-out (guitar 2.0 s total / 0.35 s fade, bass 1.8 s total /
  0.3 s fade).
- Converted to mono, DC offset removed, resampled to 44.1 kHz using a
  windowed-sinc resampler (guitar only; the bass recordings are already
  44.1 kHz), peak-normalised to 0.9 and encoded as 16-bit PCM WAV.
- Renamed to `g<MIDI>_rr<n>.wav` / `b<MIDI>_rr<n>.wav` and documented in
  [`manifest.json`](manifest.json) with duration, level and measured tuning.

### Guitar mapping

FreePats bridge-pickup roots used (sounding MIDI note): E2 (40), A2 (45),
C3 (48), D3 (50), E3 (52), G3 (55), B3 (59), C#4 (61), E4 (64), G4 (67),
B4 (71), D5 (74), F5 (77), G#5 (80), C#6 (85). Notes between roots are
pitch-shifted by the nearest root (at most 3 semitones across the app's
E2–E6 range). The clean, overdrive and distortion presets share this bank.

### Bass mapping

The upstream Growlybass file names and SFZ mappings count octaves one higher
than scientific pitch (for example `e2_f_rr1.wav` is the bass's open low E
sounding E1, 41 Hz; `c4_f_rr1.wav` sounds C3, 131 Hz). The build measures every
take's actual fundamental and maps the files to their **sounding** MIDI roots:
C#1 (25), E1 (28), F#1 (30), A1 (33), C2 (36), D#2 (39), F#2 (42), A2 (45),
C3 (48), D#3 (51), F#3 (54), A3 (57), C4 (60), D#4 (63).

## Tuning and fallback

Each sample's measured tuning offset (in cents, at most ±30 cents) is stored in
the manifest and compensated automatically during playback. Notes more than
7 semitones away from the nearest sampled root — in practice the bass fretboard
above A#4 (MIDI 70) — or any note whose bank failed to load fall back to the
procedural physical-model pluck, so sample mode never goes silent or out of
tune.
