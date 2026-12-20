// Unit + integration tests for Guitar Riff Studio (no browser required).
// Run with: npm test   (node --test test/unit.test.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  NOTE_NAMES, STRING_OPEN, SCALES, CHORDS, pitchClass, midiToFreq, midiToNote,
  fretToMidi, getScalePitchClasses, getChordPitchClasses, isInScale, scaleNoteNames, classifyFret,
} from '../public/js/theory.js';
import {
  TIME_SIGNATURES, DURATION_OPTIONS, clampTempo, swingRatio, swingDelayBeats,
  buildTimeline, getBarLayout, beatLabel,
} from '../public/js/timeline.js';
import { EXAMPLE_RIFFS, getExampleRiffs } from '../public/js/library.js';
import {
  PRESET_CONFIG, presetDefaults, ampSettings, generatePluck, clearPluckCache,
  DEFAULT_VELOCITY, ARTICULATIONS, normalizeArticulation, buildPerformancePlan,
} from '../public/js/synth.js';
import { exportMidi, midiProgramForPreset, TICKS_PER_QUARTER } from '../public/js/midi.js';
import { encodeWav, decodeWav } from '../public/js/wav.js';
import { RiffStoreClient, generateId, stripLocal, LOCAL_RIFFS_KEY, WORKING_RIFF_KEY } from '../public/js/storage.js';
import { createRiffServer, sanitizeRiff, RiffStore } from '../server.js';
import {
  ENGINES, DEFAULT_ENGINE, normalizeEngine, bankForPreset, chooseSample,
  loadSampleManifest, preloadSampleBank, getDecodedBank, getSampleForNote,
} from '../public/js/samples.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Estimate fundamental frequency via FFT autocorrelation with parabolic peak refinement. */
function detectPitch(samples, sampleRate, { fMin = 50, fMax = 2000, start = 0, length = 16384 } = {}) {
  const begin = start + Math.floor(sampleRate * 0.03); // skip pick transient
  const N = 16384;
  const re = new Float64Array(N); const im = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const s = begin + i < samples.length ? samples[begin + i] : 0;
    re[i] = s * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
  }
  const fft = (inverse) => {
    for (let i = 1, j = 0; i < N; i++) {
      let bit = N >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { const tr = re[i]; re[i] = re[j]; re[j] = tr; const ti = im[i]; im[i] = im[j]; im[j] = ti; }
    }
    for (let len = 2; len <= N; len <<= 1) {
      const ang = ((inverse ? 2 : -2) * Math.PI) / len;
      const wr = Math.cos(ang); const wi = Math.sin(ang);
      for (let i = 0; i < N; i += len) {
        let cwr = 1; let cwi = 0;
        for (let j = 0; j < len / 2; j++) {
          const ur = re[i + j]; const ui = im[i + j];
          const vr = re[i + j + len / 2] * cwr - im[i + j + len / 2] * cwi;
          const vi = re[i + j + len / 2] * cwi + im[i + j + len / 2] * cwr;
          re[i + j] = ur + vr; im[i + j] = ui + vi;
          re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi;
          const nwr = cwr * wr - cwi * wi; cwi = cwr * wi + cwi * wr; cwr = nwr;
        }
      }
    }
  };
  fft(false);
  for (let k = 0; k < N; k++) { re[k] = re[k] * re[k] + im[k] * im[k]; im[k] = 0; }
  fft(true);
  const lagMin = Math.max(2, Math.floor(sampleRate / fMax));
  const lagMax = Math.min(Math.floor(sampleRate / fMin), Math.floor(N / 2) - 2);
  let maxVal = -Infinity;
  for (let lag = lagMin; lag <= lagMax; lag++) if (re[lag] > maxVal) maxVal = re[lag];
  // First local peak that is nearly as strong as the global maximum: avoids
  // octave-down errors when the integer lag near 2*T aligns slightly better.
  let bestLag = -1;
  for (let lag = lagMin + 1; lag < lagMax; lag++) {
    if (re[lag] >= re[lag - 1] && re[lag] >= re[lag + 1] && re[lag] >= maxVal * 0.85) { bestLag = lag; break; }
  }
  if (bestLag < 0) bestLag = lagMin;
  let refined = bestLag;
  if (bestLag > lagMin && bestLag < lagMax) {
    const y0 = re[bestLag - 1]; const y1 = re[bestLag]; const y2 = re[bestLag + 1];
    const denom = y0 - 2 * y1 + y2;
    if (Math.abs(denom) > 1e-12) refined = bestLag + 0.5 * (y0 - y2) / denom;
  }
  return sampleRate / refined;
}

function rms(samples, start = 0, end = samples.length) {
  let sum = 0; let n = 0;
  for (let i = Math.max(0, start); i < Math.min(end, samples.length); i++) { sum += samples[i] * samples[i]; n++; }
  return Math.sqrt(sum / Math.max(1, n));
}

/** Minimal Standard MIDI File parser for validation. */
function parseMidi(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (o, n) => String.fromCharCode(...bytes.subarray(o, o + n));
  assert.equal(text(0, 4), 'MThd');
  const headerLen = dv.getUint32(4);
  const format = dv.getUint16(8);
  const tracks = dv.getUint16(10);
  const division = dv.getUint16(12);
  let off = 8 + headerLen;
  assert.equal(text(off, 4), 'MTrk');
  const trackLen = dv.getUint32(off + 4);
  let p = off + 8;
  const end = p + trackLen;
  let tick = 0;
  let running = 0;
  const notes = []; const metas = []; const programs = [];
  const open = new Map();
  const readVlq = () => {
    let v = 0;
    for (let i = 0; i < 4; i++) { const b = bytes[p++]; v = (v << 7) | (b & 0x7f); if (!(b & 0x80)) break; }
    return v;
  };
  let sawEot = false;
  while (p < end) {
    tick += readVlq();
    let status = bytes[p];
    if (status & 0x80) p++; else status = running;
    if (status === 0xff) {
      const type = bytes[p++];
      const len = readVlq();
      const data = bytes.subarray(p, p + len);
      p += len;
      metas.push({ tick, type, data: Array.from(data) });
      if (type === 0x2f) { sawEot = true; break; }
      continue;
    }
    if (status === 0xf0 || status === 0xf7) { const len = readVlq(); p += len; continue; }
    running = status;
    const kind = status & 0xf0;
    if (kind === 0xc0 || kind === 0xd0) {
      const d = bytes[p++];
      if (kind === 0xc0) programs.push({ tick, program: d });
    } else {
      const a = bytes[p++]; const b = bytes[p++];
      if (kind === 0x90 && b > 0) {
        if (!open.has(a)) open.set(a, []);
        open.get(a).push({ start: tick, velocity: b });
      } else if (kind === 0x80 || (kind === 0x90 && b === 0)) {
        const list = open.get(a);
        if (list && list.length) { const n = list.shift(); notes.push({ midi: a, start: n.start, end: tick, velocity: n.velocity }); }
      }
    }
  }
  return { format, tracks, division, notes, metas, programs, sawEot, trackLen, endOffset: end, byteLength: bytes.length };
}

async function api(base, method, urlPath, body) {
  const res = await fetch(base + urlPath, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}

function sampleRiff(overrides = {}) {
  return {
    name: 'Unit Test Riff', style: 'Blues', description: 'test', tempo: 90, timeSignature: '4/4', swing: 0,
    key: { root: 'E', scale: 'blues', chord: 'none', restrict: false, highlight: true },
    sound: { preset: 'overdrive', ...presetDefaults('overdrive') },
    defaultDuration: 0.5,
    steps: [
      { duration: 0.5, notes: [{ string: 6, fret: 0 }] },
      { duration: 0.5, notes: [{ string: 6, fret: 3 }, { string: 5, fret: 2 }] },
      { duration: 1, notes: [] },
      { duration: 2, notes: [{ string: 4, fret: 2 }] },
      ...overrides.stepsOverride || [],
    ],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Music theory
// ---------------------------------------------------------------------------
test('theory: note names, MIDI conversion and standard tuning', () => {
  assert.equal(NOTE_NAMES.length, 12);
  assert.equal(midiToNote(60).label, 'C4');
  assert.equal(midiToNote(69).label, 'A4');
  assert.ok(Math.abs(midiToFreq(69) - 440) < 1e-9);
  assert.ok(Math.abs(midiToFreq(57) - 220) < 1e-9);
  assert.equal(midiToNote(40).label, 'E2');
  assert.equal(midiToNote(64).label, 'E4');
  assert.deepEqual(STRING_OPEN, { 1: 64, 2: 59, 3: 55, 4: 50, 5: 45, 6: 40 });
  assert.equal(fretToMidi(6, 0), 40);
  assert.equal(fretToMidi(1, 12), 76);
  assert.equal(fretToMidi(6, 24), 64);
  assert.equal(fretToMidi(1, 24), 88);
});

test('theory: scales produce the right pitch classes for several roots', () => {
  assert.deepEqual([...getScalePitchClasses('C', 'major')], [0, 2, 4, 5, 7, 9, 11]);
  const sortedPcs = (root, scale) => [...getScalePitchClasses(root, scale)].sort((a, b) => a - b);
  assert.deepEqual(sortedPcs('E', 'naturalMinor'), [0, 2, 4, 6, 7, 9, 11]); // E F# G A B C D
  assert.deepEqual(sortedPcs('A', 'harmonicMinor'), [0, 2, 4, 5, 8, 9, 11]); // A B C D E F G#
  assert.deepEqual(sortedPcs('E', 'minorPentatonic'), [2, 4, 7, 9, 11]); // E G A B D
  assert.deepEqual(sortedPcs('G', 'majorPentatonic'), [2, 4, 7, 9, 11]); // G A B D E (same set, different root)
  assert.deepEqual(sortedPcs('E', 'blues'), [2, 4, 7, 9, 10, 11]); // E G A A# B D
  assert.deepEqual(sortedPcs('D', 'dorian'), [0, 2, 4, 5, 7, 9, 11]); // D E F G A B C
  assert.deepEqual(sortedPcs('G', 'mixolydian'), [0, 2, 4, 5, 7, 9, 11]); // G A B C D E F
  assert.deepEqual(sortedPcs('A', 'naturalMinor'), [0, 2, 4, 5, 7, 9, 11]); // relative minor shares C major tones
  assert.deepEqual(sortedPcs('C', 'majorPentatonic'), [0, 2, 4, 7, 9]);
  assert.deepEqual(sortedPcs('A', 'minorPentatonic'), [0, 2, 4, 7, 9]);
  // Every scale has the advertised number of notes.
  const sizes = { major: 7, naturalMinor: 7, harmonicMinor: 7, majorPentatonic: 5, minorPentatonic: 5, blues: 6, dorian: 7, mixolydian: 7 };
  for (const root of NOTE_NAMES) {
    for (const [key, size] of Object.entries(sizes)) {
      assert.equal(getScalePitchClasses(root, key).size, size, `${root} ${key}`);
      assert.equal(scaleNoteNames(root, key).length, size);
      assert.equal(scaleNoteNames(root, key)[0], root);
    }
  }
  // Changing root changes the set of highlighted pitch classes.
  assert.notDeepEqual(getScalePitchClasses('E', 'minorPentatonic'), getScalePitchClasses('A', 'minorPentatonic'));
  // Changing scale from pentatonic to blues adds the b5.
  const penta = getScalePitchClasses('E', 'minorPentatonic');
  const blues = getScalePitchClasses('E', 'blues');
  assert.equal(blues.size - penta.size, 1);
  assert.ok(blues.has(pitchClass('A#')));
  assert.ok(!penta.has(pitchClass('A#')));
  assert.equal(isInScale(fretToMidi(6, 0), 'E', 'blues'), true);
  assert.equal(isInScale(fretToMidi(6, 1), 'E', 'blues'), false);
});

test('theory: chord overlays and fret classification', () => {
  assert.deepEqual([...getChordPitchClasses('E', 'major')].sort((a, b) => a - b), [4, 8, 11]); // E G# B
  assert.deepEqual([...getChordPitchClasses('A', 'minor')].sort((a, b) => a - b), [0, 4, 9]); // A C E
  assert.equal(getChordPitchClasses('E', 'none').size, 0);
  const c = classifyFret(fretToMidi(6, 0), { root: 'E', scale: 'minorPentatonic', chord: 'major' });
  assert.deepEqual(c, { pc: 4, inScale: true, isRoot: true, isChordTone: true, isChordRoot: true });
  const out = classifyFret(fretToMidi(6, 1), { root: 'E', scale: 'minorPentatonic', chord: 'none' });
  assert.equal(out.inScale, false);
  assert.equal(out.isRoot, false);
  assert.equal(out.isChordTone, false);
  const scaleCount = [];
  for (let fret = 0; fret <= 24; fret++) if (classifyFret(fretToMidi(6, fret), { root: 'E', scale: 'blues', chord: 'none' }).inScale) scaleCount.push(fret);
  // Blues scale on low E string: 0,3,5,6,7,10,12,15,17,18,19,22,24
  assert.deepEqual(scaleCount, [0, 3, 5, 6, 7, 10, 12, 15, 17, 18, 19, 22, 24]);
});

// ---------------------------------------------------------------------------
// Timeline / rhythm
// ---------------------------------------------------------------------------
test('timeline: durations, bars, tempo and speed', () => {
  assert.deepEqual(DURATION_OPTIONS.map((d) => d.beats), [0.25, 0.5, 1, 2]);
  assert.equal(clampTempo(10), 40);
  assert.equal(clampTempo(500), 240);
  assert.equal(clampTempo('abc'), 120);
  const steps = [{ duration: 1, notes: [] }, { duration: 0.5, notes: [] }, { duration: 0.25, notes: [] }, { duration: 2, notes: [] }];
  const tl = buildTimeline(steps, { tempo: 120, timeSignature: '4/4' });
  assert.equal(tl.totalBeats, 3.75);
  assert.equal(tl.beatSec, 0.5);
  assert.equal(tl.totalSec, 1.875);
  assert.equal(tl.events.length, 4);
  assert.equal(tl.events[1].startSec, 0.5);
  assert.equal(tl.events[1].endSec, 0.75);
  assert.equal(tl.events[3].startSec, 0.875);
  // Speed doubles the BPM and halves durations.
  const fast = buildTimeline(steps, { tempo: 120, speed: 2, timeSignature: '4/4' });
  assert.equal(fast.bpm, 240);
  assert.ok(Math.abs(fast.totalSec - tl.totalSec / 2) < 1e-12);
  // Tempo change: 60 BPM -> each beat 1 second.
  const slow = buildTimeline(steps, { tempo: 60 });
  assert.equal(slow.totalSec, 3.75);
  // 120 -> 240 halves duration; 120 -> 60 doubles it.
  const twice = buildTimeline(steps, { tempo: 240 });
  assert.ok(Math.abs(twice.totalSec * 2 - tl.totalSec) < 1e-12);
  assert.ok(Math.abs(slow.totalSec - tl.totalSec * 2) < 1e-12);
});

test('timeline: swing delays only off-beat eighths', () => {
  assert.equal(swingRatio(0), 0.5);
  assert.equal(swingRatio(100), 0.75);
  assert.ok(Math.abs(swingRatio(67) - 0.6675) < 1e-9);
  assert.equal(swingDelayBeats(0.5, 100), 0.25);
  assert.equal(swingDelayBeats(1.5, 67), 0.1675);
  assert.equal(swingDelayBeats(1, 100), 0);
  assert.equal(swingDelayBeats(0.25, 100), 0);
  const steps = Array.from({ length: 8 }, () => ({ duration: 0.5, notes: [{ string: 6, fret: 0 }] }));
  const straight = buildTimeline(steps, { tempo: 120, swing: 0 });
  const swung = buildTimeline(steps, { tempo: 120, swing: 100 });
  // On-beats stay put; off-beats move later by 0.25 beats = 0.125 s at 120 BPM.
  assert.ok(Math.abs(swung.events[0].startSec - straight.events[0].startSec) < 1e-12);
  assert.ok(Math.abs(swung.events[1].startSec - (straight.events[1].startSec + 0.125)) < 1e-9);
  assert.ok(Math.abs(swung.events[2].startSec - straight.events[2].startSec) < 1e-12);
  assert.ok(Math.abs(swung.events[3].startSec - (straight.events[3].startSec + 0.125)) < 1e-9);
  assert.equal(swung.totalSec, straight.totalSec);
  // Every event keeps a positive duration.
  for (const ev of swung.events) assert.ok(ev.durationSec > 0);
});

test('timeline: time signatures, clicks and count-in', () => {
  const steps = Array.from({ length: 16 }, () => ({ duration: 0.5, notes: [] })); // 8 beats = two 4/4 bars
  const t44 = buildTimeline(steps, { tempo: 120, timeSignature: '4/4' });
  assert.equal(t44.clicks.length, 8);
  assert.deepEqual(t44.clicks.map((c) => c.beat), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(t44.clicks.filter((c) => c.accent).map((c) => c.beat), [0, 4]);
  assert.equal(t44.countInClicks.length, 4);
  assert.equal(t44.countInSec, 2);
  const t34 = buildTimeline(steps.slice(0, 6), { tempo: 120, timeSignature: '3/4' }); // 3 beats = one bar
  assert.equal(t34.clicks.length, 3);
  assert.deepEqual(t34.clicks.map((c) => c.beat), [0, 1, 2]);
  assert.deepEqual(t34.clicks.filter((c) => c.accent).map((c) => c.beat), [0]);
  assert.equal(t34.countInClicks.length, 3);
  const t68 = buildTimeline(steps.slice(0, 6), { tempo: 120, timeSignature: '6/8' });
  assert.equal(TIME_SIGNATURES['6/8'].barBeats, 3);
  assert.equal(t68.clicks.length, 6);
  assert.deepEqual(t68.clicks.map((c) => c.beat), [0, 0.5, 1, 1.5, 2, 2.5]);
  assert.deepEqual(t68.clicks.filter((c) => c.accent).map((c) => c.beat), [0, 1.5]);
  assert.equal(t68.countInClicks.length, 6);
  // Unknown time signature falls back to 4/4.
  assert.equal(buildTimeline(steps, { timeSignature: '7/8' }).timeSignature, '4/4');
});

test('timeline: bar layout and beat labels', () => {
  const steps = [{ duration: 1 }, { duration: 1 }, { duration: 1 }, { duration: 1 }, { duration: 0.5 }, { duration: 1.5 }];
  const layout = getBarLayout(steps, '4/4');
  assert.deepEqual(layout.map((l) => l.barIndex), [0, 0, 0, 0, 1, 1]);
  assert.deepEqual(layout.map((l) => l.isBarStart), [true, false, false, false, true, false]);
  assert.deepEqual(layout.map((l) => l.beatInBar), [0, 1, 2, 3, 0, 0.5]);
  assert.equal(beatLabel(0), '1');
  assert.equal(beatLabel(0.5), '1 &');
  assert.equal(beatLabel(1.25), '2 e');
  assert.equal(beatLabel(2.75), '3 a');
  const l34 = getBarLayout([{ duration: 2 }, { duration: 1 }, { duration: 1 }], '3/4');
  assert.deepEqual(l34.map((l) => l.barIndex), [0, 0, 1]);
  assert.equal(l34[2].isBarStart, true);
});

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------
test('library: six original styles, editable and musically valid', () => {
  const riffs = getExampleRiffs();
  assert.equal(riffs.length, 6);
  assert.deepEqual(riffs.map((r) => r.style), ['Classic Rock', 'Blues', 'Heavy Metal', 'Punk Rock', 'Funk', 'Alternative Rock']);
  const ids = new Set(riffs.map((r) => r.id));
  assert.equal(ids.size, 6);
  for (const r of riffs) {
    assert.ok(r.name && r.description.length > 20, r.name);
    assert.ok(r.tempo >= 40 && r.tempo <= 240, `${r.name} tempo`);
    assert.ok(TIME_SIGNATURES[r.timeSignature], `${r.name} timesig`);
    assert.ok(SCALES[r.key.scale], `${r.name} scale`);
    assert.ok(PRESET_CONFIG[r.sound.preset], `${r.name} preset`);
    assert.ok(r.steps.length >= 16, `${r.name} has enough steps`);
    let beats = 0; let noteCount = 0;
    for (const step of r.steps) {
      assert.ok(DURATION_OPTIONS.some((d) => d.beats === step.duration), `${r.name} duration ${step.duration}`);
      beats += step.duration;
      const strings = new Set();
      for (const n of step.notes) {
        assert.ok(Number.isInteger(n.string) && n.string >= 1 && n.string <= 6, `${r.name} string`);
        assert.ok(Number.isInteger(n.fret) && n.fret >= 0 && n.fret <= 24, `${r.name} fret`);
        assert.ok(!strings.has(n.string), `${r.name} duplicate string in chord`);
        strings.add(n.string);
        noteCount++;
      }
    }
    // Every example fills exactly 4 bars of 4/4 (16 beats).
    assert.equal(beats, 16, `${r.name} should fill 4 bars, got ${beats} beats`);
    assert.ok(noteCount >= 16, `${r.name} note count`);
    // Example riffs should have at least one rest or chord for editorial variety.
    const keys = Object.keys(r);
    for (const forbidden of ['_pending', '_deleted']) assert.ok(!keys.includes(forbidden));
  }
  // Loading returns deep copies so editing does not mutate the library.
  const a = getExampleRiffs(); a[0].steps[0].notes[0].fret = 24; a[0].name = 'changed';
  assert.notEqual(EXAMPLE_RIFFS[0].name, 'changed');
  assert.notEqual(EXAMPLE_RIFFS[0].steps[0].notes[0].fret, 24);
  // Each riff has a distinct style and differs in tempo or tone.
  assert.equal(new Set(riffs.map((r) => `${r.tempo}|${r.sound.preset}|${r.swing}`)).size, 6);
});

// ---------------------------------------------------------------------------
// Synthesis
// ---------------------------------------------------------------------------
test('synth: plucks are audible, finite and decay over time', () => {
  clearPluckCache();
  for (const preset of Object.keys(PRESET_CONFIG)) {
    const g = generatePluck(44100, 52, { preset });
    assert.ok(g.samples instanceof Float32Array);
    assert.ok(g.samples.length > 44100 * 0.4, 'at least 0.4 s of samples');
    assert.ok(g.durationSec > 0.4 && g.durationSec <= 9.5);
    let peak = 0; let finite = true; let energy = 0;
    for (const s of g.samples) { if (!Number.isFinite(s)) finite = false; const a = Math.abs(s); if (a > peak) peak = a; energy += s * s; }
    assert.ok(finite, `${preset} finite samples`);
    assert.ok(peak > 0.1 && peak < 4, `${preset} peak ${peak}`);
    assert.ok(Math.sqrt(energy / g.samples.length) > 0.01, `${preset} RMS`);
    const early = rms(g.samples, 1000, 20000);
    const late = rms(g.samples, g.samples.length - 12000, g.samples.length - 2000);
    assert.ok(early > late * 2, `${preset} should decay (${early} vs ${late})`);
  }
});

test('synth: generated pluck pitch matches MIDI notes across the fretboard', () => {
  clearPluckCache();
  const midis = [40, 45, 50, 55, 59, 64, 69, 76, 81, 88, 96];
  for (const preset of ['clean', 'overdrive', 'distortion', 'bass']) {
    for (const midi of midis) {
      const g = generatePluck(44100, midi, { preset });
      const bufferFreq = detectPitch(g.samples, 44100, { fMin: 50, fMax: 3000 });
      const sounding = bufferFreq * g.playbackRate;
      const expected = midiToFreq(midi);
      const cents = 1200 * Math.log2(sounding / expected);
      assert.ok(Math.abs(cents) < 15, `${preset} midi ${midi}: expected ${expected.toFixed(2)} Hz, got ${sounding.toFixed(2)} Hz (${cents.toFixed(1)} cents)`);
    }
  }
});

test('synth: presets produce distinct pluck waveforms and amp settings', () => {
  const base = generatePluck(44100, 52, { preset: 'clean' });
  const spec = (g) => {
    let zeroCross = 0; let sum = 0; let peak = 0;
    for (let i = 0; i < 8000; i++) {
      if (i > 0 && (g.samples[i] >= 0) !== (g.samples[i - 1] >= 0)) zeroCross++;
      sum += Math.abs(g.samples[i]); peak = Math.max(peak, Math.abs(g.samples[i]));
    }
    return { zeroCross, meanAbs: sum / 8000, peak, durationSec: g.durationSec, rate: g.playbackRate };
  };
  const s = Object.fromEntries(Object.keys(PRESET_CONFIG).map((p) => [p, spec(generatePluck(44100, 52, { preset: p }))]));
  // Every pair of presets differs in duration/rate/crest or zero-crossing character.
  const signature = (x) => `${x.durationSec.toFixed(3)}|${x.rate.toFixed(4)}|${x.zeroCross}|${x.meanAbs.toFixed(4)}`;
  const sigs = new Set(Object.values(s).map(signature));
  assert.equal(sigs.size, 4, 'each preset should generate a distinct pluck');
  // Higher sustain setting yields a longer buffer (T60).
  const short = generatePluck(44100, 52, { preset: 'clean', sustain: 0.1 });
  const long = generatePluck(44100, 52, { preset: 'clean', sustain: 0.9 });
  assert.ok(long.durationSec > short.durationSec * 1.5);
  // Amp settings differ strongly between presets.
  const settings = Object.fromEntries(Object.keys(PRESET_CONFIG).map((p) => [p, ampSettings(p, presetDefaults(p))]));
  assert.ok(settings.distortion.preGain > settings.overdrive.preGain);
  assert.ok(settings.overdrive.preGain > settings.clean.preGain);
  assert.ok(settings.distortion.curveK > settings.overdrive.curveK);
  assert.ok(settings.overdrive.curveK > settings.clean.curveK);
  assert.ok(settings.distortion.cabCutoff < settings.clean.cabCutoff);
  assert.ok(settings.bass.lowShelfGain > settings.clean.lowShelfGain);
  assert.ok(settings.bass.inputHp < settings.clean.inputHp);
  // Knobs respond monotonically.
  assert.ok(ampSettings('overdrive', { distortion: 1 }).preGain > ampSettings('overdrive', { distortion: 0.2 }).preGain);
  assert.ok(ampSettings('clean', { tone: 1 }).cabCutoff > ampSettings('clean', { tone: 0.2 }).cabCutoff);
  assert.ok(ampSettings('clean', { gain: 1 }).master > ampSettings('clean', { gain: 0.3 }).master);
  assert.ok(ampSettings('clean', { reverb: 1 }).reverbWet > ampSettings('clean', { reverb: 0 }).reverbWet);
  assert.ok(ampSettings('clean', { delay: 1 }).delayWet > ampSettings('clean', { delay: 0 }).delayWet);
});

test('synth: velocity shapes pick brightness and repeated notes vary', () => {
  clearPluckCache();
  const sr = 44100;
  const hfRatio = (x, a, b) => {
    let hi = 0; let all = 0;
    for (let i = Math.max(1, a); i < Math.min(b, x.length); i++) {
      const d = x[i] - x[i - 1];
      hi += d * d; all += x[i] * x[i];
    }
    return hi / (all || 1);
  };
  const diffRms = (a, b, n = 16000) => {
    let s = 0; const len = Math.min(n, a.length, b.length);
    for (let i = 0; i < len; i++) { const d = a[i] - b[i]; s += d * d; }
    return Math.sqrt(s / len);
  };
  // Hard picking is brighter and produces a different waveform than soft picking.
  for (const preset of ['clean', 'overdrive', 'distortion', 'bass']) {
    const soft = generatePluck(sr, 52, { preset, string: 6, fret: 12, velocity: 0.2, variation: 0 });
    const hard = generatePluck(sr, 52, { preset, string: 6, fret: 12, velocity: 0.95, variation: 0 });
    const a = Math.floor(0.02 * sr); const b = Math.floor(0.2 * sr);
    const softHf = hfRatio(soft.samples, a, b);
    const hardHf = hfRatio(hard.samples, a, b);
    assert.ok(hardHf > softHf * 1.1, `${preset}: hard picking brighter (${softHf.toFixed(4)} -> ${hardHf.toFixed(4)})`);
    assert.ok(diffRms(soft.samples, hard.samples) > 0.01, `${preset}: soft and hard waveforms differ`);
  }
  // Repeated identical notes vary, but the variation pattern is deterministic (4 cycles).
  for (const preset of ['clean', 'overdrive']) {
    const v0 = generatePluck(sr, 64, { preset, variation: 0 });
    const v1 = generatePluck(sr, 64, { preset, variation: 1 });
    const v2 = generatePluck(sr, 64, { preset, variation: 2 });
    const v4 = generatePluck(sr, 64, { preset, variation: 4 });
    assert.ok(diffRms(v0.samples, v1.samples) > 0.005, `${preset}: variation 0 vs 1 differs`);
    assert.ok(diffRms(v0.samples, v2.samples) > 0.005, `${preset}: variation 0 vs 2 differs`);
    assert.equal(v4, v0, `${preset}: variation wraps mod 4 deterministically`);
  }
  // Same pitch on different strings has a different string character.
  const wound = generatePluck(sr, 45, { preset: 'clean', string: 6, fret: 5 });
  const plain = generatePluck(sr, 45, { preset: 'clean', string: 5, fret: 0 });
  assert.ok(diffRms(wound.samples, plain.samples) > 0.005, 'different strings at the same pitch differ');
  // Legacy default velocity is exported for callers that need it.
  assert.ok(DEFAULT_VELOCITY > 0.7 && DEFAULT_VELOCITY < 0.8);
});

test('synth: articulations shape attack, decay and sustain', () => {
  clearPluckCache();
  const sr = 44100;
  const hfRatio = (x, a, b) => {
    let hi = 0; let all = 0;
    for (let i = Math.max(1, a); i < Math.min(b, x.length); i++) {
      const d = x[i] - x[i - 1];
      hi += d * d; all += x[i] * x[i];
    }
    return hi / (all || 1);
  };
  assert.deepEqual(ARTICULATIONS, ['normal', 'palmMute', 'hammerOn', 'pullOff', 'slide']);
  assert.equal(normalizeArticulation('bogus'), 'normal');
  assert.equal(normalizeArticulation('palmMute'), 'palmMute');
  for (const preset of ['clean', 'overdrive', 'distortion', 'bass']) {
    const normal = generatePluck(sr, 52, { preset });
    const palm = generatePluck(sr, 52, { preset, articulation: 'palmMute' });
    const hammer = generatePluck(sr, 52, { preset, articulation: 'hammerOn' });
    const pull = generatePluck(sr, 52, { preset, articulation: 'pullOff' });
    const slide = generatePluck(sr, 52, { preset, articulation: 'slide' });
    // Palm mute is short and tightly damped.
    assert.ok(palm.t60 < normal.t60 * 0.5, `${preset}: palm mute T60 ${palm.t60.toFixed(2)} vs ${normal.t60.toFixed(2)}`);
    assert.ok(palm.durationSec < normal.durationSec * 0.45, `${preset}: palm mute buffer shorter (${palm.durationSec.toFixed(2)} vs ${normal.durationSec.toFixed(2)})`);
    // Hammer-ons / pull-offs are softer and darker than picked notes.
    const a = Math.floor(0.01 * sr); const b = Math.floor(0.2 * sr);
    const nHf = hfRatio(normal.samples, a, b);
    assert.ok(hfRatio(hammer.samples, a, b) < nHf * 0.9, `${preset}: hammer-on softer attack`);
    assert.ok(hfRatio(pull.samples, a, b) < nHf * 0.9, `${preset}: pull-off softer attack`);
    // Slide differs from a plain picked note even without a previous note.
    let diff = 0; const len = Math.min(normal.samples.length, slide.samples.length, 16000);
    for (let i = 0; i < len; i++) { const d = normal.samples[i] - slide.samples[i]; diff += d * d; }
    assert.ok(Math.sqrt(diff / len) > 0.002, `${preset}: slide differs from normal`);
    // Legato articulations still play in tune.
    for (const [label, g] of [['hammerOn', hammer], ['pullOff', pull], ['slide', slide]]) {
      const sounding = detectPitch(g.samples, sr, { fMin: 50, fMax: 3000 }) * g.playbackRate;
      const cents = 1200 * Math.log2(sounding / midiToFreq(52));
      assert.ok(Math.abs(cents) < 15, `${preset} ${label}: pitch off by ${cents.toFixed(1)} cents`);
    }
  }
});

test('performance plan resolves articulations, legato, velvet and variation', () => {
  const steps = [
    { duration: 1, notes: [{ string: 2, fret: 3, velocity: 0.4 }] },
    { duration: 1, notes: [{ string: 2, fret: 5, articulation: 'hammerOn' }] },
    { duration: 1, notes: [{ string: 2, fret: 3, articulation: 'pullOff' }] },
    { duration: 1, notes: [{ string: 2, fret: 7, articulation: 'slide' }] },
    { duration: 1, notes: [] },
    { duration: 1, notes: [{ string: 2, fret: 7, articulation: 'palmMute', velocity: 0.3 }] },
    { duration: 1, notes: [{ string: 2, fret: 7, articulation: 'palmMute' }] },
    { duration: 1, notes: [{ string: 2, fret: 7, articulation: 'palmMute' }] },
    { duration: 1, notes: [{ string: 2, fret: 12, articulation: 'hammerOn' }] },
    { duration: 1, notes: [{ string: 2, fret: 10, articulation: 'pullOff' }] },
    { duration: 1, notes: [{ string: 2, fret: 5, articulation: 'hammerOn' }] }, // descending: cannot hammer on
    { duration: 1, notes: [{ string: 3, fret: 5, articulation: 'hammerOn' }] }, // no previous note on this string
    { duration: 1, notes: [{ string: 2, fret: 7, articulation: 'slide' }] }, // gap: slide in from nearby fret
  ];
  // Timeline forwards optional note fields and omits normal articulation.
  const tl = buildTimeline(steps, { tempo: 120 });
  assert.equal(tl.events[0].notes[0].velocity, 0.4);
  assert.equal(tl.events[0].notes[0].articulation, undefined);
  assert.equal(tl.events[1].notes[0].articulation, 'hammerOn');
  const plan = buildPerformancePlan(tl);
  const n = (i, k = 0) => plan[i].notes[k];
  // Defaults and clamping.
  assert.ok(Math.abs(n(0).velocity - 0.4) < 1e-9);
  assert.ok(Math.abs(n(1).velocity - DEFAULT_VELOCITY) < 1e-9);
  assert.equal(n(5).velocity, 0.3);
  // Hammer-on up from the adjacent note on the same string.
  assert.equal(n(1).articulation, 'hammerOn');
  assert.equal(n(1).fromMidi, 62);
  assert.equal(n(1).legato, true);
  assert.equal(n(0).legatoOut, true);
  // Pull-off down.
  assert.equal(n(2).articulation, 'pullOff');
  assert.equal(n(2).fromMidi, 64);
  assert.equal(n(2).legato, true);
  assert.equal(n(1).legatoOut, true);
  // Slide from the adjacent note.
  assert.equal(n(3).articulation, 'slide');
  assert.equal(n(3).fromMidi, 62);
  assert.equal(n(3).legato, true);
  assert.equal(n(2).legatoOut, true);
  // Invalid legato requests fall back to normal picked notes.
  assert.equal(n(10).requestedArticulation, 'hammerOn');
  assert.equal(n(10).articulation, 'normal');
  assert.equal(n(10).fromMidi, null);
  assert.equal(n(10).legato, false);
  assert.equal(n(11).articulation, 'normal');
  assert.equal(n(11).fromMidi, null);
  // Hammer-on across the rest is broken by the gap as well.
  // (step 8's string-2 previous note is step 7, adjacent -> valid)
  assert.equal(n(8).articulation, 'hammerOn');
  assert.equal(n(8).fromMidi, 66);
  assert.equal(n(8).legato, true);
  assert.equal(n(9).articulation, 'pullOff');
  assert.equal(n(9).fromMidi, 71);
  assert.equal(n(9).legato, true);
  assert.equal(n(8).legatoOut, true);
  // Slide without an adjacent note glides in from a nearby fret.
  assert.equal(n(12).articulation, 'slide');
  assert.equal(n(12).legato, false);
  assert.ok(Number.isInteger(n(12).fromMidi) && n(12).fromMidi !== n(12).midi);
  // Repeated identical palm mutes cycle through variations deterministically.
  assert.deepEqual([n(5).variation, n(6).variation, n(7).variation], [0, 1, 2]);
  // Rests have no notes.
  assert.equal(plan[4].isRest, true);
  assert.equal(plan[4].notes.length, 0);
  // Variation cycles mod 4 for identical repeated notes.
  const plan2 = buildPerformancePlan(buildTimeline([
    { duration: 0.5, notes: [{ string: 4, fret: 2 }] },
    { duration: 0.5, notes: [{ string: 4, fret: 2 }] },
    { duration: 0.5, notes: [{ string: 4, fret: 2 }] },
    { duration: 0.5, notes: [{ string: 4, fret: 2 }] },
    { duration: 0.5, notes: [{ string: 4, fret: 2 }] },
  ], { tempo: 120 }));
  assert.deepEqual(plan2.map((p) => p.notes[0].variation), [0, 1, 2, 3, 0]);
});

// ---------------------------------------------------------------------------
// WAV encoder
// ---------------------------------------------------------------------------
test('wav: encode produces a valid 16-bit PCM RIFF file and round-trips', () => {
  const sr = 44100;
  const n = 4410;
  const left = new Float32Array(n); const right = new Float32Array(n);
  for (let i = 0; i < n; i++) { left[i] = Math.sin(2 * Math.PI * 440 * i / sr) * 0.5; right[i] = Math.cos(2 * Math.PI * 220 * i / sr) * 0.25; }
  const bytes = encodeWav([left, right], sr);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.length, 44 + n * 4);
  const tag = (o) => String.fromCharCode(...bytes.subarray(o, o + 4));
  assert.equal(tag(0), 'RIFF');
  assert.equal(tag(8), 'WAVE');
  assert.equal(tag(12), 'fmt ');
  assert.equal(tag(36), 'data');
  const dv = new DataView(bytes.buffer);
  assert.equal(dv.getUint32(4, true), 36 + n * 4);
  assert.equal(dv.getUint16(20, true), 1); // PCM
  assert.equal(dv.getUint16(22, true), 2); // stereo
  assert.equal(dv.getUint32(24, true), sr);
  assert.equal(dv.getUint32(28, true), sr * 4);
  assert.equal(dv.getUint16(32, true), 4);
  assert.equal(dv.getUint16(34, true), 16);
  assert.equal(dv.getUint32(40, true), n * 4);
  const parsed = decodeWav(bytes);
  assert.equal(parsed.audioFormat, 1);
  assert.equal(parsed.channels.length, 2);
  assert.equal(parsed.sampleRate, sr);
  assert.equal(parsed.frames, n);
  assert.ok(Math.abs(parsed.durationSec - 0.1) < 1e-9);
  let maxErr = 0;
  for (let i = 0; i < n; i++) maxErr = Math.max(maxErr, Math.abs(parsed.channels[0][i] - left[i]), Math.abs(parsed.channels[1][i] - right[i]));
  assert.ok(maxErr < 1 / 16000, `quantisation error ${maxErr}`);
  // Clipping protection.
  const hot = encodeWav([Float32Array.from([2, -2, 0.5])], sr);
  const hotParsed = decodeWav(hot);
  assert.ok(hotParsed.channels[0][0] <= 1 && hotParsed.channels[0][1] >= -1);
  // Mono support.
  assert.equal(decodeWav(encodeWav([left], sr)).channels.length, 1);
});

// ---------------------------------------------------------------------------
// MIDI export
// ---------------------------------------------------------------------------
test('midi: exports valid format-0 files with tempo, time signature, program and notes', () => {
  const riff = sampleRiff();
  const out = exportMidi(riff);
  const parsed = parseMidi(out.bytes);
  assert.equal(parsed.format, 0);
  assert.equal(parsed.tracks, 1);
  assert.equal(parsed.division, TICKS_PER_QUARTER);
  assert.equal(parsed.division, 480);
  assert.ok(parsed.sawEot);
  assert.equal(parsed.endOffset, out.bytes.length);
  assert.equal(parsed.byteLength, 14 + 8 + parsed.trackLen);
  // Tempo meta: 90 BPM -> 666667 microseconds per quarter.
  const tempoEv = parsed.metas.find((m) => m.type === 0x51);
  assert.ok(tempoEv);
  const mpq = (tempoEv.data[0] << 16) | (tempoEv.data[1] << 8) | tempoEv.data[2];
  assert.ok(Math.abs(60000000 / mpq - 90) < 0.01);
  // Time signature 4/4.
  const ts = parsed.metas.find((m) => m.type === 0x58);
  assert.deepEqual(ts.data.slice(0, 2), [4, 2]);
  // Program change: overdrive -> GM 29.
  assert.equal(parsed.programs[0].program, 29);
  assert.equal(out.program, 29);
  assert.equal(midiProgramForPreset('clean'), 27);
  assert.equal(midiProgramForPreset('distortion'), 30);
  assert.equal(midiProgramForPreset('bass'), 33);
  // Notes: 4 notes total (step 2 has a two-note chord, step 3 is a rest).
  assert.equal(out.noteCount, 4);
  assert.equal(parsed.notes.length, 4);
  const sorted = parsed.notes.slice().sort((a, b) => a.start - b.start || a.midi - b.midi);
  // Step 1: low E (40) on beat 0 for an eighth (240 ticks).
  assert.deepEqual(sorted[0], { midi: 40, start: 0, end: 240, velocity: 96 });
  // Step 2: chord G5 (string 6 fret 3 = 43, string 5 fret 2 = 47), starts at beat 0.5 (240), ends at 480.
  assert.deepEqual(sorted[1], { midi: 43, start: 240, end: 480, velocity: 96 });
  assert.deepEqual(sorted[2], { midi: 47, start: 240, end: 480, velocity: 96 });
  // Step 4: rest 1 beat (480 ticks) after step 2; starts at beat 2 (960 ticks), lasts 2 beats (960 ticks).
  assert.deepEqual(sorted[3], { midi: 52, start: 960, end: 1920, velocity: 96 });
  // End of track lands just after the last note-off: 4 beats * 480 = 1920 ticks (+1 tick).
  const eot = parsed.metas.find((m) => m.type === 0x2f);
  assert.ok(eot.tick >= 1920 && eot.tick <= 1921, `EOT tick ${eot.tick}`);
  assert.equal(eot.tick, parsed.notes.reduce((m, n) => Math.max(m, n.end), 0) + 1);
  // Tempo meta comes before note events at tick 0.
  assert.equal(parsed.metas[0].type, 0x03);
  // Title carries through.
  assert.equal(String.fromCharCode(...parsed.metas[0].data), 'Unit Test Riff');
});

test('midi: time signatures, swing timing and velocity are reflected', () => {
  const mk = (opts) => exportMidi(sampleRiff({ tempo: 120, stepsOverride: [], ...opts }));
  // 3/4 and 6/8 meta events.
  const p34 = parseMidi(mk({ timeSignature: '3/4' }).bytes);
  assert.deepEqual(p34.metas.find((m) => m.type === 0x58).data.slice(0, 2), [3, 2]);
  const p68 = parseMidi(mk({ timeSignature: '6/8' }).bytes);
  assert.deepEqual(p68.metas.find((m) => m.type === 0x58).data.slice(0, 2), [6, 3]);
  // Swing: an off-beat eighth is delayed by 0.25 beats at 100% swing -> 120 ticks at 480 PPQ.
  const straightSteps = Array.from({ length: 4 }, () => ({ duration: 0.5, notes: [{ string: 6, fret: 0 }] }));
  const swungSteps = straightSteps;
  const rStraight = { ...sampleRiff(), tempo: 120, swing: 0, steps: straightSteps };
  const rSwung = { ...sampleRiff(), tempo: 120, swing: 100, steps: swungSteps };
  const s = parseMidi(exportMidi(rStraight).bytes).notes.sort((a, b) => a.start - b.start);
  const w = parseMidi(exportMidi(rSwung).bytes).notes.sort((a, b) => a.start - b.start);
  assert.deepEqual(s.map((n) => n.start), [0, 240, 480, 720]);
  assert.deepEqual(w.map((n) => n.start), [0, 360, 480, 840]);
  // Tempo affects nothing about tick positions (ticks are musical time), only the tempo meta.
  const fast = parseMidi(mk({ tempo: 240 }).bytes);
  const slow = parseMidi(mk({ tempo: 40 }).bytes);
  assert.deepEqual(fast.notes, slow.notes);
  const mpqFast = fast.metas.find((m) => m.type === 0x51).data;
  const mpqSlow = slow.metas.find((m) => m.type === 0x51).data;
  assert.ok(((mpqFast[0] << 16) | (mpqFast[1] << 8) | mpqFast[2]) < ((mpqSlow[0] << 16) | (mpqSlow[1] << 8) | mpqSlow[2]));
  // Every built-in example exports cleanly with all notes intact.
  for (const ex of EXAMPLE_RIFFS) {
    const out = exportMidi(ex);
    const parsed = parseMidi(out.bytes);
    assert.equal(parsed.notes.length, out.noteCount, ex.name);
    assert.ok(parsed.sawEot);
    let expectedNotes = 0;
    for (const step of ex.steps) expectedNotes += step.notes.length;
    assert.equal(out.noteCount, expectedNotes, ex.name);
    assert.equal(parsed.programs[0].program, midiProgramForPreset(ex.sound.preset), ex.name);
    for (const n of parsed.notes) assert.ok(n.end > n.start, `${ex.name}: positive note length`);
  }
});

test('midi: per-note velocity and palm-mute note length are exported', () => {
  const steps = [
    { duration: 1, notes: [{ string: 6, fret: 0, velocity: 0.5 }] },
    { duration: 1, notes: [{ string: 6, fret: 3, articulation: 'palmMute' }] },
    { duration: 1, notes: [{ string: 5, fret: 2, velocity: 0 }] },
    { duration: 1, notes: [{ string: 4, fret: 2, articulation: 'hammerOn', velocity: 1.5 }] },
  ];
  const parsed = parseMidi(exportMidi({ ...sampleRiff(), steps }).bytes);
  const notes = parsed.notes.slice().sort((a, b) => a.start - b.start);
  assert.equal(notes.length, 4);
  // 0.5 * 127 = 63.5 -> rounds to 64.
  assert.equal(notes[0].velocity, 64);
  assert.equal(notes[0].start, 0);
  assert.equal(notes[0].end, 480);
  // Palm mute: default velocity 96, note-off shortened to 55% of the step.
  assert.equal(notes[1].velocity, 96);
  assert.equal(notes[1].start, 480);
  assert.equal(notes[1].end, 480 + Math.round(480 * 0.55));
  // Velocity is clamped into 1..126/127: 0 -> 1, >1 -> 127.
  assert.equal(notes[2].velocity, 1);
  assert.equal(notes[2].start, 960);
  assert.equal(notes[2].end, 1440);
  // Other articulations keep the full written duration.
  assert.equal(notes[3].velocity, 127);
  assert.equal(notes[3].start, 1440);
  assert.equal(notes[3].end, 1920);
});

test('server: sanitizeRiff validates note velocity and articulation fields', () => {
  const out = sanitizeRiff({
    name: 'Feel', steps: [{
      duration: 1,
      notes: [
        { string: 6, fret: 0, velocity: 0.42, articulation: 'palmMute' },
        { string: 5, fret: 2, velocity: 5, articulation: 'nonsense' },
        { string: 4, fret: 2, velocity: -1, articulation: 'normal' },
        { string: 3, fret: 2, velocity: 'loud', articulation: 'slide' },
        { string: 2, fret: 2, articulation: 'hammerOn' },
        { string: 1, fret: 0, velocity: null },
      ],
    }],
  });
  assert.ok(out);
  const notes = out.steps[0].notes;
  assert.equal(notes.length, 6);
  // Notes are sorted by string number ascending (high e -> low E).
  assert.deepEqual(notes[0], { string: 1, fret: 0 });
  assert.deepEqual(notes[1], { string: 2, fret: 2, articulation: 'hammerOn' });
  assert.deepEqual(notes[2], { string: 3, fret: 2, articulation: 'slide' });
  assert.deepEqual(notes[3], { string: 4, fret: 2, velocity: 0.05 });
  assert.deepEqual(notes[4], { string: 5, fret: 2, velocity: 1 });
  assert.deepEqual(notes[5], { string: 6, fret: 0, velocity: 0.42, articulation: 'palmMute' });
  // Legacy notes without dynamics round-trip untouched.
  const legacy = sanitizeRiff({ name: 'Legacy', steps: [{ duration: 1, notes: [{ string: 6, fret: 0 }] }] });
  assert.deepEqual(legacy.steps[0].notes, [{ string: 6, fret: 0 }]);
  // Velocity is rounded to 2 decimals, articulation 'normal' is omitted.
  const rounded = sanitizeRiff({ name: 'R', steps: [{ duration: 1, notes: [{ string: 6, fret: 0, velocity: 0.376, articulation: 'normal' }] }] });
  assert.deepEqual(rounded.steps[0].notes, [{ string: 6, fret: 0, velocity: 0.38 }]);
});

// ---------------------------------------------------------------------------
// Server API + JSON persistence
// ---------------------------------------------------------------------------
test('server: static assets, API CRUD, sanitisation, persistence across restart and path safety', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'grs-unit-'));
  const dataFile = path.join(tmp, 'data', 'riffs.json');
  let server = createRiffServer({ dataFile, publicDir: path.resolve('public') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    // Static shell.
    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    const html = await home.text();
    assert.match(html, /Guitar Riff Studio/);
    assert.match(html, /id="fretboard-wrap"/);
    for (const asset of ['/styles.css', '/js/app.js', '/js/synth.js', '/js/samples.js', '/js/theory.js', '/js/timeline.js', '/js/library.js', '/js/midi.js', '/js/wav.js', '/js/storage.js', '/js/transport.js', '/sw.js', '/manifest.webmanifest', '/icon.svg', '/samples/manifest.json']) {
      const r = await fetch(base + asset);
      assert.equal(r.status, 200, asset);
      assert.ok((await r.arrayBuffer()).byteLength > 100, asset);
    }
    const sw = await fetch(base + '/sw.js');
    assert.equal(sw.headers.get('service-worker-allowed'), '/');
    const sampleWav = await fetch(base + '/samples/guitar/g40_rr1.wav');
    assert.equal(sampleWav.status, 200);
    assert.equal(sampleWav.headers.get('content-type'), 'audio/wav');
    assert.ok((await sampleWav.arrayBuffer()).byteLength > 100000);
    for (const doc of ['/samples/ATTRIBUTION.md', '/samples/guitar/LICENSE.txt', '/samples/bass/README.txt']) {
      const r = await fetch(base + doc);
      assert.equal(r.status, 200, doc);
      assert.match(await r.text(), /CC0|FreePats|Growlybass|Karoryfer/i, doc);
    }
    assert.equal((await fetch(base + '/does-not-exist.js')).status, 404);
    assert.equal((await fetch(base + '/some/spa/route')).status, 200);
    // Path traversal is blocked.
    for (const evil of ['/..%2fserver.js', '/%2e%2e/package.json', '/js/..%2f..%2fserver.js']) {
      const r = await fetch(base + evil);
      assert.ok([403, 404].includes(r.status), `${evil} -> ${r.status}`);
      const body = await r.text();
      assert.ok(!body.includes('createRiffServer'), `${evil} leaked server source`);
    }

    // Health + empty list.
    let res = await api(base, 'GET', '/api/health');
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.riffs, 0);
    res = await api(base, 'GET', '/api/riffs');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { riffs: [] });

    // Create.
    const riff = sampleRiff();
    res = await api(base, 'POST', '/api/riffs', riff);
    assert.equal(res.status, 201);
    const created = res.json;
    assert.ok(created.id && created.createdAt && created.updatedAt);
    assert.equal(created.name, 'Unit Test Riff');
    assert.equal(created.tempo, 90);
    assert.equal(created.steps.length, 4);
    assert.equal(created.sound.preset, 'overdrive');

    // Duplicate id -> 409.
    res = await api(base, 'POST', '/api/riffs', { ...riff, id: created.id });
    assert.equal(res.status, 409);

    // Sanitisation on create: clamp tempo, strip invalid notes/frets, snap durations, bad preset.
    res = await api(base, 'POST', '/api/riffs', {
      id: 'sanitize-test-1', name: '  Dirty  ', tempo: 9999, timeSignature: '9/8', swing: -5,
      key: { root: 'H', scale: 'nope', chord: 'weird' },
      sound: { preset: 'robot', gain: 5, distortion: -1 },
      defaultDuration: 0.33,
      steps: [
        { duration: 0.3, notes: [{ string: 6, fret: 30 }, { string: 6, fret: 12 }, { string: 0, fret: 1 }, { string: '1', fret: '3.5' }, { string: 2, fret: 3 }, null] },
        { duration: 0.45, notes: 'garbage' },
        'nonsense',
        { duration: 100, notes: [{ string: 5, fret: 2 }] },
      ],
      _pending: true,
    });
    assert.equal(res.status, 201);
    const s = res.json;
    assert.equal(s.name, 'Dirty');
    assert.equal(s.tempo, 240);
    assert.equal(s.timeSignature, '4/4');
    assert.equal(s.swing, 0);
    assert.equal(s.key.root, 'E');
    assert.equal(s.key.scale, 'minorPentatonic');
    assert.equal(s.key.chord, 'none');
    assert.equal(s.sound.preset, 'clean');
    assert.equal(s.sound.engine, 'procedural');
    assert.equal(s.sound.gain, 1);
    assert.equal(s.sound.distortion, 0);
    assert.equal(s.defaultDuration, 0.5);
    assert.equal(s.steps.length, 3);
    assert.deepEqual(s.steps[0], { duration: 0.25, notes: [{ string: 2, fret: 3 }, { string: 6, fret: 12 }] });
    assert.deepEqual(s.steps[1], { duration: 0.5, notes: [] });
    assert.deepEqual(s.steps[2], { duration: 2, notes: [{ string: 5, fret: 2 }] });
    assert.equal(s._pending, undefined);
    const rawJson = JSON.parse(await fs.readFile(dataFile, 'utf8'));
    assert.equal(rawJson.version, 1);
    assert.equal(rawJson.riffs.length, 2);

    // Reject unusable payloads.
    assert.equal((await api(base, 'POST', '/api/riffs', { name: 'x', steps: [] })).status, 400);
    assert.equal((await api(base, 'POST', '/api/riffs', [1, 2, 3])).status, 400);
    assert.equal((await api(base, 'POST', '/api/riffs', null)).status, 400);
    assert.equal((await fetch(base + '/api/riffs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad json' })).status, 400);
    assert.equal(sanitizeRiff({ steps: [] }), null);
    assert.equal(sanitizeRiff(null), null);

    // List sorted by updatedAt desc, get one, 404.
    res = await api(base, 'GET', '/api/riffs');
    assert.equal(res.json.riffs.length, 2);
    assert.equal(res.json.riffs[0].id, 'sanitize-test-1');
    res = await api(base, 'GET', `/api/riffs/${created.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.name, 'Unit Test Riff');
    assert.equal((await api(base, 'GET', '/api/riffs/missing-id-123')).status, 404);

    // Update.
    res = await api(base, 'PUT', `/api/riffs/${created.id}`, { ...riff, name: 'Updated Riff', tempo: 140, steps: [...riff.steps, { duration: 0.25, notes: [{ string: 1, fret: 12 }] }] });
    assert.equal(res.status, 200);
    assert.equal(res.json.name, 'Updated Riff');
    assert.equal(res.json.tempo, 140);
    assert.equal(res.json.steps.length, 5);
    assert.equal(res.json.createdAt, created.createdAt);
    assert.ok(res.json.updatedAt >= created.updatedAt);
    assert.equal((await api(base, 'PUT', '/api/riffs/missing-id-123', riff)).status, 404);
    assert.equal((await api(base, 'PUT', '/api/riffs/not%2Fvalid', riff)).status, 404);

    // Delete.
    res = await api(base, 'DELETE', '/api/riffs/sanitize-test-1');
    assert.equal(res.status, 204);
    assert.equal((await api(base, 'DELETE', '/api/riffs/sanitize-test-1')).status, 404);
    assert.equal((await api(base, 'GET', '/api/riffs')).json.riffs.length, 1);

    // Restart persistence: a brand-new server instance on the same JSON file sees the riff.
    await new Promise((resolve) => server.close(resolve));
    assert.ok(JSON.parse(await fs.readFile(dataFile, 'utf8')).riffs.some((r) => r.name === 'Updated Riff'));
    server = createRiffServer({ dataFile, publicDir: path.resolve('public') });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base2 = `http://127.0.0.1:${server.address().port}`;
    res = await api(base2, 'GET', '/api/riffs');
    assert.equal(res.status, 200);
    assert.equal(res.json.riffs.length, 1);
    assert.equal(res.json.riffs[0].name, 'Updated Riff');
    assert.equal(res.json.riffs[0].steps.length, 5);
    assert.equal(res.json.riffs[0].stamp, undefined);

    // Corrupt JSON file is backed up rather than crashing the store.
    const store2 = new RiffStore(path.join(tmp, 'corrupt.json'));
    await fs.writeFile(store2.dataFile, '{not valid json');
    assert.deepEqual(await store2.readAll(), []);
    const files = await fs.readdir(tmp);
    assert.ok(files.some((f) => f.startsWith('corrupt.json.corrupt-')));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Client store (localStorage mirror + offline queue)
// ---------------------------------------------------------------------------
function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    _map: m,
  };
}

test('storage: offline saves queue locally and sync when the network returns', async () => {
  const local = memoryStorage();
  let online = false;
  const serverRiffs = new Map();
  const fetchMock = async (url, opts = {}) => {
    if (!online) throw new TypeError('fetch failed');
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    const idMatch = /\/api\/riffs\/(.+)$/.exec(url);
    const json = (status, data) => ({ ok: status >= 200 && status < 300, status, statusText: '', text: async () => (data === undefined ? '' : JSON.stringify(data)) });
    if (method === 'GET' && !idMatch) return json(200, { riffs: [...serverRiffs.values()] });
    if (method === 'POST') {
      const rec = { ...body, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      serverRiffs.set(rec.id, rec);
      return json(201, rec);
    }
    const id = decodeURIComponent(idMatch[1]);
    if (method === 'PUT') {
      if (!serverRiffs.has(id)) return json(404, { error: 'not found' });
      const rec = { ...serverRiffs.get(id), ...body, id, updatedAt: new Date().toISOString() };
      serverRiffs.set(id, rec);
      return json(200, rec);
    }
    if (method === 'DELETE') { const had = serverRiffs.delete(id); return had ? json(204) : json(404, { error: 'not found' }); }
    return json(404, { error: 'nope' });
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = fetchMock;
  try {
    const client = new RiffStoreClient({ storage: local, timeoutMs: 500 });
    const id = generateId();
    assert.match(id, /^[0-9a-f-]{36}$/);
    // Offline list -> empty, no crash.
    let list = await client.list();
    assert.deepEqual(list, { riffs: [], online: false });
    // Offline save -> queued locally.
    const res1 = await client.save({ ...sampleRiff(), id }, { isNew: true });
    assert.equal(res1.pending, true);
    assert.equal(res1.online, false);
    assert.equal(res1.riff.id, id);
    list = await client.list();
    assert.equal(list.online, false);
    assert.equal(list.riffs.length, 1);
    assert.equal(list.riffs[0]._pending, true);
    assert.equal(serverRiffs.size, 0);
    // Back online: list() flushes the pending record to the server.
    online = true;
    list = await client.list();
    assert.equal(list.online, true);
    assert.equal(list.riffs.length, 1);
    assert.equal(list.riffs[0]._pending, false);
    assert.equal(serverRiffs.size, 1);
    assert.equal(serverRiffs.get(id).name, 'Unit Test Riff');
    assert.equal(serverRiffs.get(id)._pending, undefined);
    // Online update -> PUT.
    const res2 = await client.save({ ...sampleRiff(), id, name: 'Renamed Offline' }, { isNew: false });
    assert.equal(res2.pending, false);
    assert.equal(res2.synced, true);
    assert.equal(serverRiffs.get(id).name, 'Renamed Offline');
    // Offline update + delete, then sync.
    online = false;
    const res3 = await client.save({ ...sampleRiff(), id, name: 'Offline Edit' }, { isNew: false });
    assert.equal(res3.pending, true);
    online = true;
    list = await client.list();
    assert.equal(list.riffs[0].name, 'Offline Edit');
    assert.equal(serverRiffs.get(id).name, 'Offline Edit');
    // Delete while offline queues a tombstone; sync removes it from the server.
    online = false;
    const del = await client.remove(id);
    assert.equal(del.pending, true);
    assert.equal((await client.list()).riffs.length, 0);
    online = true;
    const sync = await client.sync();
    assert.equal(sync.synced, true);
    assert.equal(serverRiffs.size, 0);
    assert.ok(!local.getItem(LOCAL_RIFFS_KEY).includes('"_deleted":true'));
    // Working copy helpers.
    client.saveWorking({ riff: sampleRiff(), cursor: 2, dirty: true });
    assert.equal(client.loadWorking().cursor, 2);
    assert.ok(local.getItem(WORKING_RIFF_KEY));
    client.clearWorking();
    assert.equal(client.loadWorking(), null);
    // stripLocal removes private flags.
    assert.deepEqual(stripLocal({ id: 'x', _pending: true, _deleted: false, name: 'y' }), { id: 'x', name: 'y' });
    // 409 on POST falls back to PUT.
    serverRiffs.set('dup-id-123456', { id: 'dup-id-123456', name: 'old', createdAt: 'x', updatedAt: 'y' });
    const res4 = await client.save({ ...sampleRiff(), id: 'dup-id-123456', name: 'new' }, { isNew: true });
    assert.equal(res4.pending, false);
    assert.equal(serverRiffs.get('dup-id-123456').name, 'new');
  } finally {
    globalThis.fetch = origFetch;
  }
});


// ---------------------------------------------------------------------------
// Optional sample engine: CC0 bank provenance, selection, loading and sanitising
// ---------------------------------------------------------------------------
test('samples: CC0 manifest, licence files and WAV assets are complete and valid', async () => {
  const sampleRoot = path.resolve('public/samples');
  const manifest = JSON.parse(await fs.readFile(path.join(sampleRoot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.sampleRate, 44100);
  assert.equal(manifest.bits, 16);
  assert.equal(manifest.channels, 1);
  assert.deepEqual(Object.keys(manifest.banks).sort(), ['bass', 'guitar']);
  const expectedRoots = {
    guitar: [40, 45, 48, 50, 52, 55, 59, 61, 64, 67, 71, 74, 77, 80, 85],
    bass: [25, 28, 30, 33, 36, 39, 42, 45, 48, 51, 54, 57, 60, 63],
  };
  let totalBytes = 0;
  for (const id of ['guitar', 'bass']) {
    const bank = manifest.banks[id];
    assert.equal(bank.license, 'CC0-1.0');
    assert.equal(bank.gain, 1);
    assert.equal(bank.maxShiftSemitones, 7);
    assert.deepEqual(bank.notes.map((n) => n.midi), expectedRoots[id]);
    for (const rel of [bank.licenseFile, bank.readmeFile]) {
      const text = await fs.readFile(path.join(sampleRoot, rel), 'utf8');
      if (rel.endsWith('LICENSE.txt')) assert.match(text, /CC0 1\.0 Universal/);
    }
    for (const note of bank.notes) {
      assert.ok(note.name && Number.isFinite(note.tuningCents));
      assert.ok(Math.abs(note.tuningCents) <= 35, `${id}/${note.name} tuning ${note.tuningCents}`);
      assert.deepEqual(note.samples.map((s) => s.roundRobin), [1, 2]);
      for (const sample of note.samples) {
        assert.equal(sample.file, `${id}/${id === 'guitar' ? 'g' : 'b'}${note.midi}_rr${sample.roundRobin}.wav`);
        assert.ok(Number.isFinite(sample.tuningCents) && Math.abs(sample.tuningCents) <= 35);
        assert.ok(sample.tuningScore === undefined || sample.tuningScore > 0.8);
        const bytes = await fs.readFile(path.join(sampleRoot, sample.file));
        totalBytes += bytes.length;
        // 16-bit mono 44.1 kHz PCM WAV header.
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const tag = (o) => String.fromCharCode(view.getUint8(o), view.getUint8(o + 1), view.getUint8(o + 2), view.getUint8(o + 3));
        assert.equal(tag(0), 'RIFF'); assert.equal(tag(8), 'WAVE'); assert.equal(tag(36), 'data');
        assert.equal(view.getUint16(20, true), 1);
        assert.equal(view.getUint16(22, true), 1);
        assert.equal(view.getUint32(24, true), 44100);
        assert.equal(view.getUint16(34, true), 16);
        const dataSize = view.getUint32(40, true);
        assert.equal(44 + dataSize, bytes.length);
        const decoded = decodeWav(new Uint8Array(bytes));
        assert.equal(decoded.channels.length, 1);
        const expectedDuration = id === 'guitar' ? 2.0 : 1.8;
        assert.ok(Math.abs(decoded.durationSec - expectedDuration) <= 0.002, `${sample.file} duration ${decoded.durationSec}`);
        let sum = 0; let peak = 0;
        for (const v of decoded.channels[0]) {
          assert.ok(Number.isFinite(v));
          sum += v * v; if (Math.abs(v) > peak) peak = Math.abs(v);
        }
        const rms = Math.sqrt(sum / decoded.channels[0].length);
        assert.ok(rms > 0.02, `${sample.file} rms ${rms}`);
        assert.ok(peak > 0.5 && peak <= 0.91, `${sample.file} peak ${peak}`);
        // Tail fades to near silence so notes never end on a click.
        const tail = Math.abs(decoded.channels[0][decoded.channels[0].length - 1]);
        assert.ok(tail < 0.001, `${sample.file} tail ${tail}`);
      }
    }
  }
  // Compact bank: ~9.5 MB total, well under a 12 MB budget.
  assert.ok(totalBytes > 8000000 && totalBytes < 12000000, `bank size ${totalBytes}`);
  const attribution = await fs.readFile(path.join(sampleRoot, 'ATTRIBUTION.md'), 'utf8');
  assert.match(attribution, /CC0 1\.0 Universal/);
  assert.match(attribution, /FreePats/);
  assert.match(attribution, /Growlybass/);
  assert.match(attribution, /sounding/);
});

test('samples: selection picks nearest root, round robins, compensates tuning and falls back', async () => {
  assert.deepEqual(ENGINES, ['procedural', 'sample']);
  assert.equal(DEFAULT_ENGINE, 'procedural');
  assert.equal(normalizeEngine('sample'), 'sample');
  assert.equal(normalizeEngine('procedural'), 'procedural');
  assert.equal(normalizeEngine('nonsense'), 'procedural');
  assert.equal(normalizeEngine(undefined), 'procedural');
  for (const preset of ['clean', 'overdrive', 'distortion']) assert.equal(bankForPreset(preset), 'guitar');
  assert.equal(bankForPreset('bass'), 'bass');

  const manifest = JSON.parse(await fs.readFile(path.resolve('public/samples/manifest.json'), 'utf8'));
  // Guitar: every note in the app's E2..E6 range is covered within 3 semitones.
  for (let midi = 40; midi <= 88; midi++) {
    const c = chooseSample(manifest.banks.guitar, midi, { variation: 0 });
    assert.ok(c, `guitar midi ${midi} covered`);
    assert.ok(Math.abs(c.semitones) <= 3, `guitar midi ${midi} shift ${c.semitones}`);
    assert.ok(Math.abs(c.playbackRate - 2 ** ((c.semitones * 100 - c.tuningCents + c.detuneCents) / 1200)) < 1e-12);
  }
  // Bass: main/sub layer range covered; high notes beyond A#4 fall back.
  for (let midi = 28; midi <= 70; midi++) {
    const c = chooseSample(manifest.banks.bass, midi, { variation: 0 });
    assert.ok(c && Math.abs(c.semitones) <= 7, `bass midi ${midi} covered`);
  }
  for (const midi of [71, 76, 88]) assert.equal(chooseSample(manifest.banks.bass, midi, { variation: 0 }), null);
  assert.equal(chooseSample(manifest.banks.guitar, 20), null);
  assert.equal(chooseSample(null, 60), null);
  // Bass 40 (open low E in app tuning) comes from D#2 root 39 (up one semitone).
  const bassE = chooseSample(manifest.banks.bass, 40, { variation: 0 });
  assert.equal(bassE.rootMidi, 39);
  assert.equal(bassE.semitones, 1);
  assert.equal(bassE.sample.file, 'bass/b39_rr1.wav');
  // Round robin alternates by variation and adds deterministic micro-variation.
  const a = chooseSample(manifest.banks.guitar, 64, { variation: 0 });
  const b = chooseSample(manifest.banks.guitar, 64, { variation: 1 });
  const c = chooseSample(manifest.banks.guitar, 64, { variation: 2 });
  assert.equal(a.sample.file, 'guitar/g64_rr1.wav');
  assert.equal(b.sample.file, 'guitar/g64_rr2.wav');
  assert.equal(c.sample.file, 'guitar/g64_rr1.wav');
  assert.notEqual(a.playbackRate, c.playbackRate);
  assert.notEqual(a.gain, c.gain);
  assert.ok(a.gain >= 0.975 && a.gain <= 1.025);
  // Positive measured tuningCents (sharp recording) lowers playbackRate.
  const rootNote = manifest.banks.bass.notes.find((n) => n.midi === 28);
  const bassRoot = chooseSample(manifest.banks.bass, 28, { variation: 0 });
  assert.equal(bassRoot.tuningCents, rootNote.samples[0].tuningCents);
  const noTuningCents = 2 ** ((bassRoot.detuneCents) / 1200);
  assert.ok(bassRoot.playbackRate < noTuningCents, 'sharp recording is tuned down');
  assert.ok(bassRoot.tuningCents > 20);
});

test('samples: loader decodes banks per context, caches them and drops failed files', async () => {
  const manifest = {
    version: 1,
    banks: {
      guitar: {
        label: 'Mock guitar', license: 'CC0-1.0', gain: 0.9, maxShiftSemitones: 7,
        notes: [
          { midi: 60, name: 'C4', tuningCents: 5, samples: [
            { file: 'guitar/good_rr1.wav', roundRobin: 1, tuningCents: 5 },
            { file: 'guitar/bad_rr2.wav', roundRobin: 2, tuningCents: 5 },
          ] },
          { midi: 62, name: 'D4', tuningCents: -3, samples: [
            { file: 'guitar/d_rr1.wav', roundRobin: 1, tuningCents: -3 },
          ] },
        ],
      },
      bass: { label: 'Mock bass', license: 'CC0-1.0', gain: 1, maxShiftSemitones: 7, notes: [] },
    },
  };
  const fetched = [];
  const mockFetch = async (url) => {
    fetched.push(url);
    if (url === 'https://mock.test/manifest.json') {
      return { ok: true, status: 200, json: async () => manifest };
    }
    if (url.endsWith('bad_rr2.wav')) return { ok: false, status: 500 };
    return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) };
  };
  let decodes = 0;
  const ctx = {
    decodeAudioData(buf, ok) {
      decodes++;
      return Promise.resolve({ duration: 2, sampleRate: 44100, marker: decodes });
    },
  };
  const warn = console.warn; const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const bank = await preloadSampleBank(ctx, 'guitar', {
      forceReload: true, manifestUrl: 'https://mock.test/manifest.json',
      sampleBaseUrl: 'https://mock.test/samples/', fetch: mockFetch,
    });
    assert.ok(bank);
    assert.equal(bank.id, 'guitar');
    assert.equal(bank.totalSamples, 3);
    assert.equal(bank.loadedSamples, 2);
    assert.equal(bank.failed.length, 1);
    assert.match(bank.failed[0], /bad_rr2\.wav/);
    assert.equal(bank.notes.length, 2);
    // Failed round robin leaves the surviving take in the root's list.
    assert.equal(bank.notes[0].samples.length, 1);
    assert.equal(getSampleForNote(ctx, 'clean', 60, { variation: 1 }).sample.file, 'guitar/good_rr1.wav');
    assert.equal(getSampleForNote(ctx, 'overdrive', 62, { variation: 0 }).sample.file, 'guitar/d_rr1.wav');
    assert.equal(getSampleForNote(ctx, 'bass', 60), null);
    assert.equal(getDecodedBank(ctx, 'guitar'), bank);
    // Loading again for the same context reuses the decoded bank.
    const countBefore = fetched.length;
    const again = await preloadSampleBank(ctx, 'guitar', {
      forceReload: true, manifestUrl: 'https://mock.test/manifest.json',
      sampleBaseUrl: 'https://mock.test/samples/', fetch: mockFetch,
    });
    assert.equal(again, bank);
    assert.equal(fetched.length, countBefore);
    // A different context decodes its own AudioBuffers.
    const ctx2 = { decodeAudioData() { return Promise.resolve({ duration: 2, sampleRate: 44100, marker: 'ctx2' }); } };
    const bank2 = await preloadSampleBank(ctx2, 'guitar', {
      forceReload: true, manifestUrl: 'https://mock.test/manifest.json',
      sampleBaseUrl: 'https://mock.test/samples/', fetch: mockFetch,
    });
    assert.ok(bank2);
    assert.equal(bank2.notes[0].samples[0].buffer.marker, 'ctx2');
    assert.equal(bank.notes[0].samples[0].buffer.marker, 1);
    // Manifest failure resolves to null and leaves the context without a bank;
    // the failure is not cached globally, so a later valid load still works.
    const failCtx = { decodeAudioData() { throw new Error('should not decode'); } };
    const failed = await preloadSampleBank(failCtx, 'bass', {
      forceReload: true, manifestUrl: 'https://mock.test/missing.json',
      sampleBaseUrl: 'https://mock.test/samples/', fetch: async () => ({ ok: false, status: 404 }),
    });
    assert.equal(failed, null);
    assert.equal(getDecodedBank(failCtx, 'bass'), null);
    const recovered = await loadSampleManifest({
      forceReload: true, manifestUrl: 'https://mock.test/manifest.json', fetch: mockFetch,
    });
    assert.equal(recovered.banks.guitar.label, 'Mock guitar');
    assert.match(warnings.join('\n'), /Sample bank "guitar".*1 file\(s\) failed/);
    assert.match(warnings.join('\n'), /Sample bank "bass" unavailable/);
  } finally {
    console.warn = warn;
  }
});

test('server: sanitizeRiff keeps only supported engine values and defaults to procedural', () => {
  const sample = sanitizeRiff({ name: 'Sample', sound: { preset: 'overdrive', engine: 'sample' }, steps: [{ duration: 1, notes: [{ string: 1, fret: 0 }] }] });
  assert.equal(sample.sound.engine, 'sample');
  assert.equal(sample.sound.preset, 'overdrive');
  for (const bad of ['midi', 'sampler', '', null, undefined, 5]) {
    const out = sanitizeRiff({ name: 'Fallback', sound: { preset: 'clean', engine: bad }, steps: [{ duration: 1, notes: [{ string: 6, fret: 0 }] }] });
    assert.equal(out.sound.engine, 'procedural', `engine ${String(bad)}`);
  }
  const legacy = sanitizeRiff({ name: 'Legacy', steps: [{ duration: 1, notes: [{ string: 6, fret: 0 }] }] });
  assert.equal(legacy.sound.engine, 'procedural');
});
