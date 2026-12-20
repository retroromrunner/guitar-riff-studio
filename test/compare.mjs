// Objective old-vs-new audio comparison for Guitar Riff Studio.
//
// Renders the same riffs through the frozen v1 engine (test/legacy/synth-v1.js)
// and the current engine (public/js/synth.js) in headless Chromium with real
// Web Audio/OfflineAudioContext, measures pitch, envelope, brightness, repeated
// note variation, string dependence, velocity, articulations and preset
// separation, writes old/new WAV samples per preset, and exits non-zero if the
// expected improvements are not observed.
//
// Usage:
//   PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs npm run compare
//   npm run compare -- --out /some/dir          (WAV + metrics output directory)
//
// Defaults: output goes to /tmp/grs-artifacts/compare (override with
// GRS_COMPARE_OUT or --out). Playwright is test tooling only, not an app
// dependency.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRiffServer } from '../server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}
const OUT_DIR = argValue('--out') || process.env.GRS_COMPARE_OUT || '/tmp/grs-artifacts/compare';

const moduleCandidates = [
  process.env.PLAYWRIGHT_MODULE,
  '/tmp/grs-test/node_modules/playwright/index.mjs',
  'playwright',
].filter(Boolean);
let chromium = null;
for (const candidate of moduleCandidates) {
  try { ({ chromium } = await import(candidate)); break; } catch { /* try next */ }
}
if (!chromium) {
  console.error('Playwright not found. Install it outside the app (it is test tooling only) and set PLAYWRIGHT_MODULE, e.g.:');
  console.error('  PLAYWRIGHT_MODULE=/tmp/grs-test/node_modules/playwright/index.mjs npm run compare');
  process.exit(2);
}

const KNOBS = {
  clean: { gain: 0.78, distortion: 0.12, tone: 0.68, reverb: 0.22, delay: 0.12, sustain: 0.55 },
  overdrive: { gain: 0.78, distortion: 0.55, tone: 0.6, reverb: 0.18, delay: 0.12, sustain: 0.6 },
  distortion: { gain: 0.82, distortion: 0.78, tone: 0.58, reverb: 0.12, delay: 0.08, sustain: 0.62 },
  bass: { gain: 0.82, distortion: 0.2, tone: 0.55, reverb: 0.04, delay: 0, sustain: 0.65 },
};
const DRY = Object.fromEntries(Object.entries(KNOBS).map(([p, k]) => [p, { ...k, reverb: 0, delay: 0 }]));

function makeRiff(preset, steps, tempo, dry = false, tail = undefined) {
  return {
    riff: { name: 'compare', tempo, timeSignature: '4/4', swing: 0, steps, sound: { preset, ...(dry ? DRY[preset] : KNOBS[preset]) } },
    options: tail === undefined ? {} : { tail },
  };
}

// Reusable expressive riff used for the listening samples (old ignores the feel fields).
const SAMPLE_STEPS = [
  { duration: 0.5, notes: [{ string: 6, fret: 0, velocity: 0.92 }] },
  { duration: 0.5, notes: [{ string: 6, fret: 3, articulation: 'palmMute', velocity: 0.88 }] },
  { duration: 0.5, notes: [{ string: 6, fret: 5, articulation: 'palmMute', velocity: 0.88 }] },
  { duration: 0.5, notes: [{ string: 6, fret: 3, velocity: 0.8 }] },
  { duration: 1, notes: [{ string: 5, fret: 2, velocity: 0.82 }] },
  { duration: 0.5, notes: [{ string: 2, fret: 3, velocity: 0.7 }] },
  { duration: 0.5, notes: [{ string: 2, fret: 5, articulation: 'hammerOn', velocity: 0.78 }] },
  { duration: 0.5, notes: [{ string: 2, fret: 3, articulation: 'pullOff', velocity: 0.75 }] },
  { duration: 0.5, notes: [{ string: 2, fret: 7, articulation: 'slide', velocity: 0.85 }] },
];

const PITCH_NOTES = [
  ['E2  s6 f0', { string: 6, fret: 0 }, 82.4069],
  ['E3  s4 f2', { string: 4, fret: 2 }, 164.8138],
  ['D4  s2 f3', { string: 2, fret: 3 }, 293.6648],
  ['E5  s1 f12', { string: 1, fret: 12 }, 659.2551],
  ['E6  s1 f24', { string: 1, fret: 24 }, 1318.5102],
];

// ---------------------------------------------------------------------------
// Browser-side analysis helpers (installed into the page)
// ---------------------------------------------------------------------------
function installComparator() {
  function fft(re, im) {
    const N = re.length;
    for (let i = 1, j = 0; i < N; i++) {
      let bit = N >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= N; len <<= 1) {
      const ang = -2 * Math.PI / len; const wr = Math.cos(ang); const wi = Math.sin(ang);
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
  }
  function spectrum(x, sr, startSec, N = 16384, f0 = 0) {
    const re = new Float64Array(N); const im = new Float64Array(N);
    const a = Math.max(0, Math.round(startSec * sr));
    for (let i = 0; i < N; i++) {
      const v = a + i < x.length ? x[a + i] : 0;
      re[i] = v * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
    }
    fft(re, im);
    let total = 0; let cent = 0; let hi = 0; let vhi = 0; let sub = 0;
    for (let k = 1; k < N / 2; k++) {
      const f = k * sr / N; const p = re[k] * re[k] + im[k] * im[k];
      if (f < 40 || f > 12000) continue;
      total += p; cent += f * p;
      if (f > 1500) hi += p;
      if (f > 5000) vhi += p;
      if (f0 && Math.abs(f - f0 / 2) <= 7) sub += p;
    }
    return {
      centroid: cent / (total || 1), hiRatio: hi / (total || 1), vhiRatio: vhi / (total || 1),
      subRatio: f0 ? sub / (total || 1) : 0,
    };
  }
  function seg(x, sr, t0, t1) {
    const a = Math.max(0, Math.round(t0 * sr)); const b = Math.min(x.length, Math.round(t1 * sr));
    let sum = 0; let peak = 0; let n = 0; let dsum = 0; let dtot = 0;
    for (let i = a; i < b; i++) {
      const v = x[i]; sum += v * v; n++;
      if (Math.abs(v) > peak) peak = Math.abs(v);
      if (i > a) { const d = v - x[i - 1]; dsum += d * d; dtot += v * v; }
    }
    return { rms: Math.sqrt(sum / Math.max(1, n)), peak, hf: dsum / (dtot || 1), n };
  }
  function detectPitchAt(x, sr, startSec, len, f0) {
    const begin = Math.round(startSec * sr);
    const lagMin = Math.max(2, Math.floor(sr / (f0 * 1.35)));
    const lagMax = Math.ceil(sr / (f0 * 0.72));
    const useLen = Math.min(len, x.length - begin - lagMax - 2);
    const score = (lag) => {
      let s = 0; let e1 = 0; let e2 = 0; const n = useLen - lag;
      for (let i = 0; i < n; i++) {
        const a = x[begin + i]; const b = x[begin + i + lag];
        s += a * b; e1 += a * a; e2 += b * b;
      }
      return s / Math.sqrt((e1 * e2) || 1);
    };
    let best = lagMin; let bs = -Infinity;
    for (let lag = lagMin; lag <= lagMax; lag++) { const sc = score(lag); if (sc > bs) { bs = sc; best = lag; } }
    // Prefer the first strong local peak to avoid octave-down errors on rich signals.
    for (let lag = lagMin + 1; lag < best; lag++) {
      const sc = score(lag);
      if (sc >= 0.85 * bs && sc >= score(lag - 1) && sc >= score(lag + 1)) { best = lag; bs = sc; break; }
    }
    const y0 = score(best - 1); const y1 = score(best); const y2 = score(best + 1);
    const denom = y0 - 2 * y1 + y2;
    const refined = best + (Math.abs(denom) > 1e-12 ? 0.5 * (y0 - y2) / denom : 0);
    return { freq: sr / refined, score: bs };
  }
  function analyzeFull(channels, sr, f0) {
    const x = channels[0];
    let peak = 0; let sum = 0;
    for (let i = 0; i < x.length; i++) { const a = x[i]; sum += a * a; if (Math.abs(a) > peak) peak = Math.abs(a); }
    const finite = channels.every((ch) => { for (let i = 0; i < ch.length; i += 97) if (!Number.isFinite(ch[i])) return false; return true; });
    let lateSum = 0; let lateN = 0;
    for (let i = Math.round((0.06 + 0.44) * sr); i < Math.round((0.06 + 0.56) * sr) && i < x.length; i++) { lateSum += x[i] * x[i]; lateN++; }
    let tailSum = 0; let tailN = 0;
    for (let i = Math.max(0, x.length - Math.round(0.7 * sr)); i < x.length; i++) { tailSum += x[i] * x[i]; tailN++; }
    const spec = spectrum(x, sr, 0.06 + 0.08, 16384, f0);
    const pitch = f0 ? detectPitchAt(x, sr, 0.09, 12288, f0) : null;
    return {
      peak, rms: Math.sqrt(sum / x.length), crest: peak / (Math.sqrt(sum / x.length) || 1), finite,
      ...spec, lateRms: Math.sqrt(lateSum / Math.max(1, lateN)), tailRms: Math.sqrt(tailSum / Math.max(1, tailN)),
      pitch,
    };
  }
  function diffRms(a, b, sr, seconds = 0.6) {
    const n = Math.min(a.length, b.length, Math.round(seconds * sr));
    let d = 0; let e = 0;
    for (let i = 0; i < n; i++) { const diff = a[i] - b[i]; d += diff * diff; e += a[i] * a[i] + b[i] * b[i]; }
    return Math.sqrt(d / n) / Math.sqrt(e / (2 * n) || 1);
  }
  function cv(values) {
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
    return { mean, sd: Math.sqrt(variance), cv: Math.sqrt(variance) / (Math.abs(mean) || 1) };
  }
  function envelopeRise(x, sr) {
    const win = Math.max(1, Math.round(sr * 0.001));
    const start = Math.round(0.06 * sr);
    const blocks = [];
    for (let b = 0; b < 80; b++) {
      let s = 0; const a = start + b * win;
      for (let i = 0; i < win; i++) { const v = x[a + i] || 0; s += v * v; }
      blocks.push(Math.sqrt(s / win));
    }
    const peak = Math.max(...blocks); const pi = blocks.indexOf(peak);
    const i10 = blocks.findIndex((v) => v >= peak * 0.1);
    const i90 = blocks.findIndex((v) => v >= peak * 0.9);
    return { riseMs: i10 >= 0 && i90 >= i10 ? (i90 - i10) : null, peakMs: pi, peakEnv: peak };
  }
  async function getMod(engineId) {
    if (engineId === 'old') {
      if (!window.__LEGACY__) throw new Error('legacy engine not loaded');
      return window.__LEGACY__;
    }
    return import('/js/synth.js');
  }
  async function render(engineId, riff, options = {}) {
    const mod = await getMod(engineId);
    return mod.renderRiffOffline(riff, options);
  }
  window.__CMP__ = {
    analyzeFull, seg, spectrum, detectPitchAt, diffRms, cv, envelopeRise, render,
    async wavBase64(engineId, riff, options) {
      const mod = await getMod(engineId);
      const wavMod = await import('/js/wav.js');
      const r = await mod.renderRiffOffline(riff, options);
      const bytes = wavMod.encodeWav(r.channels, r.sampleRate);
      let bin = ''; const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      return { b64: btoa(bin), durationSec: r.durationSec, sampleRate: r.sampleRate };
    },
  };
}

// ---------------------------------------------------------------------------
// Metric batches run in the page for one engine
// ---------------------------------------------------------------------------
async function measureEngine(page, engineId) {
  return page.evaluate(async ({ engineId, KNOBS, DRY, PITCH_NOTES, SAMPLE_STEPS }) => {
    const C = window.__CMP__;
    const sr = 44100;
    const riff = (preset, steps, tempo, dry = false, tail = 0.6) => ({
      name: 'compare', tempo, timeSignature: '4/4', swing: 0, steps,
      sound: { preset, ...(dry ? DRY[preset] : KNOBS[preset]) },
    });
    const out = {};

    // 1. Preset tone table (default knobs, D4 held for one beat at 100 BPM).
    out.presets = {};
    for (const preset of Object.keys(KNOBS)) {
      const r = await C.render(engineId, riff(preset, [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], 100, false), { tail: 2.4 });
      out.presets[preset] = C.analyzeFull(r.channels, r.sampleRate, 293.6648);
      delete out.presets[preset].pitch;
    }

    // 2. Pitch accuracy across the fretboard (clean, dry).
    out.pitch = {};
    for (const [label, note, f0] of PITCH_NOTES) {
      const r = await C.render(engineId, riff('clean', [{ duration: 1, notes: [note] }], 100, true), { tail: 0.7 });
      out.pitch[label] = { f0, ...C.analyzeFull(r.channels, r.sampleRate, f0) };
    }

    // 3. Clean note envelope + natural high-frequency decay (D4, 2 s hold at 60 BPM).
    {
      const r = await C.render(engineId, riff('clean', [{ duration: 2, notes: [{ string: 2, fret: 3 }] }], 60, true), { tail: 0.3 });
      const x = r.channels[0];
      const early = C.seg(x, sr, 0.065, 0.22);
      const mid = C.seg(x, sr, 0.5, 0.65);
      const late = C.seg(x, sr, 1.0, 1.15);
      const earlySpec = C.spectrum(x, sr, 0.065);
      const midSpec = C.spectrum(x, sr, 0.5);
      const lateSpec = C.spectrum(x, sr, 1.0);
      out.sustain = {
        early, mid, late, earlySpec, midSpec, lateSpec,
        rmsDecay: late.rms / (early.rms || 1),
        hfDecay: late.hf / (early.hf || 1),
        centroidDecay: lateSpec.centroid / (earlySpec.centroid || 1),
        hiRatioDecay: lateSpec.hiRatio / (earlySpec.hiRatio || 1),
        rise: C.envelopeRise(x, sr),
      };
    }

    // 4. Repeated identical notes: 8 notes separated by rests (overdrive, dry).
    {
      const steps = [];
      for (let i = 0; i < 8; i++) {
        steps.push({ duration: 0.5, notes: [{ string: 2, fret: 3 }] });
        steps.push({ duration: 0.5, notes: [] });
      }
      const r = await C.render(engineId, riff('overdrive', steps, 120, true), { tail: 0.1 });
      const x = r.channels[0];
      const notes = [];
      for (let i = 0; i < 8; i++) {
        const onset = 0.06 + i * 0.5;
        const s = C.seg(x, sr, onset + 0.008, onset + 0.12);
        const sp = C.spectrum(x, sr, onset + 0.008, 4096);
        notes.push({ rms: s.rms, hf: s.hf, centroid: sp.centroid, hiRatio: sp.hiRatio });
      }
      const cRms = C.cv(notes.map((n) => n.rms));
      const cHf = C.cv(notes.map((n) => n.hf));
      const cCent = C.cv(notes.map((n) => n.centroid));
      const cHi = C.cv(notes.map((n) => n.hiRatio));
      out.repeats = {
        notes: notes.map((n) => ({ rms: +n.rms.toFixed(5), hf: +n.hf.toFixed(5), centroid: +n.centroid.toFixed(1) })),
        cvRms: cRms.cv, cvHf: cHf.cv, cvCentroid: cCent.cv, cvHiRatio: cHi.cv,
        maxMinHf: Math.max(...notes.map((n) => n.hf)) / (Math.min(...notes.map((n) => n.hf)) || 1e-9),
      };
    }

    // 5. String-dependent timbre: the same pitch (E3 = MIDI 52) on two strings.
    {
      const a = await C.render(engineId, riff('clean', [{ duration: 1, notes: [{ string: 6, fret: 12 }] }], 100, true), { tail: 0.4 });
      const b = await C.render(engineId, riff('clean', [{ duration: 1, notes: [{ string: 4, fret: 2 }] }], 100, true), { tail: 0.4 });
      const sa = C.spectrum(a.channels[0], sr, 0.07);
      const sb = C.spectrum(b.channels[0], sr, 0.07);
      out.strings = {
        diffRms: C.diffRms(a.channels[0], b.channels[0], sr, 0.6),
        centroidA: sa.centroid, centroidB: sb.centroid,
        hiRatioA: sa.hiRatio, hiRatioB: sb.hiRatio,
        centroidDelta: Math.abs(sa.centroid - sb.centroid),
      };
    }

    // 6. Soft vs hard picking velocity (D4, overdrive, dry).
    {
      const soft = await C.render(engineId, riff('overdrive', [{ duration: 1, notes: [{ string: 2, fret: 3, velocity: 0.2 }] }], 100, true), { tail: 0.4 });
      const hard = await C.render(engineId, riff('overdrive', [{ duration: 1, notes: [{ string: 2, fret: 3, velocity: 0.95 }] }], 100, true), { tail: 0.4 });
      const se = C.seg(soft.channels[0], sr, 0.07, 0.26);
      const he = C.seg(hard.channels[0], sr, 0.07, 0.26);
      out.velocity = {
        softRms: se.rms, hardRms: he.rms, softHf: se.hf, hardHf: he.hf,
        softPeak: C.analyzeFull(soft.channels, sr).peak, hardPeak: C.analyzeFull(hard.channels, sr).peak,
        diffRms: C.diffRms(soft.channels[0], hard.channels[0], sr, 0.6),
        hfRatio: he.hf / (se.hf || 1), rmsRatio: he.rms / (se.rms || 1),
      };
    }

    // 7. Palm mute vs normal (E2, overdrive, dry).
    {
      const normal = await C.render(engineId, riff('overdrive', [{ duration: 1, notes: [{ string: 6, fret: 0 }] }], 100, true), { tail: 0.2 });
      const palm = await C.render(engineId, riff('overdrive', [{ duration: 1, notes: [{ string: 6, fret: 0, articulation: 'palmMute' }] }], 100, true), { tail: 0.2 });
      const ne = C.seg(normal.channels[0], sr, 0.07, 0.26);
      const pe = C.seg(palm.channels[0], sr, 0.07, 0.26);
      const nl = C.seg(normal.channels[0], sr, 0.48, 0.64);
      const pl = C.seg(palm.channels[0], sr, 0.48, 0.64);
      out.palmMute = {
        normalEarlyRms: ne.rms, palmEarlyRms: pe.rms,
        normalLateRms: nl.rms, palmLateRms: pl.rms,
        lateRatio: pl.rms / (nl.rms || 1),
        diffRms: C.diffRms(normal.channels[0], palm.channels[0], sr, 0.65),
      };
    }

    // 8. Hammer-on / pull-off / slide legato run vs all-picked run (overdrive, dry).
    {
      const frets = [3, 5, 3, 7];
      const pickedSteps = frets.map((fret) => ({ duration: 0.5, notes: [{ string: 2, fret }] }));
      const legatoSteps = frets.map((fret, i) => ({ duration: 0.5, notes: [{ string: 2, fret, articulation: ['normal', 'hammerOn', 'pullOff', 'slide'][i] }] }));
      const picked = await C.render(engineId, riff('overdrive', pickedSteps, 180, true), { tail: 0.3 });
      const legato = await C.render(engineId, riff('overdrive', legatoSteps, 180, true), { tail: 0.3 });
      const pk = C.seg(picked.channels[0], sr, 0.26, 0.46);
      const lg = C.seg(legato.channels[0], sr, 0.26, 0.46);
      out.legato = {
        pickedRms: pk.rms, legatoRms: lg.rms,
        pickedHf: pk.hf, legatoHf: lg.hf,
        hfRatio: lg.hf / (pk.hf || 1),
        diffRms: C.diffRms(picked.channels[0], legato.channels[0], sr, 0.7),
      };
    }

    // 9. Slide pitch glide: D4 -> F#4 with the second note marked as a slide.
    {
      const normalSteps = [{ duration: 0.5, notes: [{ string: 2, fret: 3 }] }, { duration: 0.5, notes: [{ string: 2, fret: 7 }] }];
      const slideSteps = [{ duration: 0.5, notes: [{ string: 2, fret: 3 }] }, { duration: 0.5, notes: [{ string: 2, fret: 7, articulation: 'slide' }] }];
      const normal = await C.render(engineId, riff('clean', normalSteps, 120, true), { tail: 0.3 });
      const slide = await C.render(engineId, riff('clean', slideSteps, 120, true), { tail: 0.3 });
      const onset2 = 0.06 + 0.25;
      const startPitch = C.detectPitchAt(slide.channels[0], sr, onset2 + 0.008, Math.round(0.055 * sr), 369.9944);
      const settledPitch = C.detectPitchAt(slide.channels[0], sr, onset2 + 0.14, Math.round(0.18 * sr), 369.9944);
      out.slide = {
        fromHz: 293.6648, targetHz: 369.9944,
        startHz: startPitch.freq, startScore: startPitch.score,
        settledHz: settledPitch.freq, settledScore: settledPitch.score,
        diffRms: C.diffRms(normal.channels[0], slide.channels[0], sr, 0.6),
      };
    }

    // 10. Tone knob still works (clean, dry).
    {
      const darkKnobs = { ...DRY.clean, tone: 0.1 };
      const brightKnobs = { ...DRY.clean, tone: 0.95 };
      const darkR = await C.render(engineId, { name: 'compare', tempo: 100, timeSignature: '4/4', swing: 0, steps: [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], sound: { preset: 'clean', ...darkKnobs } }, { tail: 0.7 });
      const brightR = await C.render(engineId, { name: 'compare', tempo: 100, timeSignature: '4/4', swing: 0, steps: [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], sound: { preset: 'clean', ...brightKnobs } }, { tail: 0.7 });
      const sd = C.spectrum(darkR.channels[0], sr, 0.06 + 0.08);
      const sb = C.spectrum(brightR.channels[0], sr, 0.06 + 0.08);
      out.tone = { darkCentroid: sd.centroid, brightCentroid: sb.centroid, darkHi: sd.hiRatio, brightHi: sb.hiRatio, centroidRatio: sb.centroid / (sd.centroid || 1), hiRatio: sb.hiRatio / (sd.hiRatio || 1) };
    }

    return out;
  }, { engineId, KNOBS, DRY, PITCH_NOTES, SAMPLE_STEPS });
}

// ---------------------------------------------------------------------------
// Small reporting helpers
// ---------------------------------------------------------------------------
const n = (v, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : String(v));
const cents = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(1)}¢` : 'n/a');
const checks = [];
function check(ok, label, detail) {
  checks.push({ ok: Boolean(ok), label, detail });
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? ` — ${detail}` : ''}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
await fs.mkdir(OUT_DIR, { recursive: true });
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'grs-compare-'));
const server = createRiffServer({ dataFile: path.join(tmp, 'riffs.json'), publicDir: path.join(ROOT, 'public') });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));

let exitCode = 0;
try {
  await page.goto(base + '/', { waitUntil: 'load' });
  await page.waitForFunction(() => Boolean(window.__GRS__ && window.__GRS__.riff), null, { timeout: 15000 });
  await page.evaluate(installComparator);

  // Load the frozen v1 engine as an ES module through a blob URL.
  const legacySrc = (await fs.readFile(path.join(__dirname, 'legacy', 'synth-v1.js'), 'utf8'))
    .replace("from '../../public/js/theory.js'", `from '${base}/js/theory.js'`)
    .replace("from '../../public/js/timeline.js'", `from '${base}/js/timeline.js'`);
  await page.evaluate(async (src) => {
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    window.__LEGACY__ = await import(url);
  }, legacySrc);

  console.log('Guitar Riff Studio — old (v1) vs new (v2) engine comparison');
  console.log(`Browser: headless Chromium · sample rate 44.1 kHz · samples + metrics -> ${OUT_DIR}\n`);

  const oldM = await measureEngine(page, 'old');
  const newM = await measureEngine(page, 'new');

  // --- 1. Pitch -------------------------------------------------------------
  console.log('1. Pitch accuracy across the fretboard (clean, dry) — error vs equal temperament');
  console.log('   note         old          new');
  let oldMaxCents = 0; let newMaxCents = 0;
  for (const [label] of PITCH_NOTES) {
    const o = oldM.pitch[label]; const ne = newM.pitch[label];
    const oc = 1200 * Math.log2(o.pitch.freq / o.f0);
    const nc = 1200 * Math.log2(ne.pitch.freq / ne.f0);
    oldMaxCents = Math.max(oldMaxCents, Math.abs(oc));
    newMaxCents = Math.max(newMaxCents, Math.abs(nc));
    console.log(`   ${label.padEnd(11)} ${cents(oc).padStart(8)} (score ${n(o.pitch.score, 2)})  ${cents(nc).padStart(8)} (score ${n(ne.pitch.score, 2)})`);
  }
  check(newMaxCents < 15, 'new engine stays within 15 cents across the tested fretboard', `max ${n(newMaxCents, 1)}¢`);
  check(oldMaxCents < 15, 'v1 baseline also tracks equal temperament within 15 cents', `max ${n(oldMaxCents, 1)}¢`);

  // --- 2. Clean envelope / HF decay ----------------------------------------
  console.log('\n2. Clean note envelope + high-frequency decay (D4, 2 s hold, dry)');
  const so = oldM.sustain; const sn = newM.sustain;
  const envRows = [
    ['early RMS (0.07–0.22 s)', n(so.early.rms, 4), n(sn.early.rms, 4)],
    ['late RMS (1.0–1.15 s)', n(so.late.rms, 4), n(sn.late.rms, 4)],
    ['RMS decay late/early', n(so.rmsDecay, 3), n(sn.rmsDecay, 3)],
    ['attack rise 10→90% (ms)', n(so.rise.riseMs, 1), n(sn.rise.riseMs, 1)],
    ['early centroid (Hz)', n(so.earlySpec.centroid, 0), n(sn.earlySpec.centroid, 0)],
    ['late centroid (Hz)', n(so.lateSpec.centroid, 0), n(sn.lateSpec.centroid, 0)],
    ['centroid decay late/early', n(so.centroidDecay, 3), n(sn.centroidDecay, 3)],
    ['high-band (>1.5 kHz) decay', n(so.hiRatioDecay, 3), n(sn.hiRatioDecay, 3)],
    ['HF derivative ratio decay', n(so.hfDecay, 3), n(sn.hfDecay, 3)],
  ];
  console.log('   metric                       old        new');
  for (const [label, a, b] of envRows) console.log(`   ${label.padEnd(28)} ${a.padStart(8)}  ${b.padStart(8)}`);
  check(sn.early.rms > 0.02 && sn.late.rms > 0.005, 'new clean note has healthy attack and sustain', `early ${n(sn.early.rms, 3)} late ${n(sn.late.rms, 3)}`);
  check(sn.centroidDecay < 1 && sn.hiRatioDecay < 1, 'new clean note loses treble faster than fundamental over time (natural HF decay)', `centroid ×${n(sn.centroidDecay, 2)}, high-band ×${n(sn.hiRatioDecay, 2)}`);
  check(sn.earlySpec.centroid < so.earlySpec.centroid, 'new clean voice is warmer/fuller than v1 noise-excited pluck', `${n(so.earlySpec.centroid, 0)} → ${n(sn.earlySpec.centroid, 0)} Hz`);

  // --- 3. Presets -----------------------------------------------------------
  console.log('\n3. Preset tone & dynamics (default knobs, D4 one beat at 100 BPM)');
  console.log('   preset       engine   rms     peak    crest   centroid  hi>1.5k  vhi>5k   lateRMS  subRatio');
  for (const preset of Object.keys(KNOBS)) {
    for (const [tag, m] of [['v1', oldM.presets[preset]], ['v2', newM.presets[preset]]]) {
      console.log(`   ${preset.padEnd(12)} ${tag}       ${n(m.rms, 3)}   ${n(m.peak, 3)}   ${n(m.crest, 2)}    ${n(m.centroid, 0).padStart(5)}     ${n(m.hiRatio, 3)}    ${n(m.vhiRatio, 4)}   ${n(m.lateRms, 3)}    ${n(m.subRatio, 4)}`);
    }
  }
  for (const preset of Object.keys(KNOBS)) {
    const m = newM.presets[preset];
    check(m.finite && m.rms > 0.03 && m.peak > 0.08 && m.peak <= 0.995, `${preset}: finite, audible, no clipping`, `rms ${n(m.rms, 3)} peak ${n(m.peak, 3)}`);
  }
  const nP = newM.presets; const oP = oldM.presets;
  check(nP.distortion.centroid > nP.overdrive.centroid && nP.overdrive.centroid > nP.clean.centroid, 'new preset brightness ordering distortion > overdrive > clean', `${n(nP.clean.centroid, 0)} / ${n(nP.overdrive.centroid, 0)} / ${n(nP.distortion.centroid, 0)} Hz`);
  check(nP.distortion.vhiRatio < oP.distortion.vhiRatio && nP.distortion.centroid < oP.distortion.centroid, 'new distortion has less icy top-end fizz than v1', `>5 kHz ${n(oP.distortion.vhiRatio, 4)} → ${n(nP.distortion.vhiRatio, 4)}, centroid ${n(oP.distortion.centroid, 0)} → ${n(nP.distortion.centroid, 0)} Hz`);
  check(nP.distortion.crest > oP.distortion.crest, 'new distortion retains more pick dynamics (higher crest) than v1', `${n(oP.distortion.crest, 2)} → ${n(nP.distortion.crest, 2)}`);
  check(nP.bass.centroid < nP.overdrive.centroid && nP.bass.centroid < nP.distortion.centroid && nP.bass.subRatio > 0.005, 'new bass stays dark with controlled sub-octave', `centroid ${n(nP.bass.centroid, 0)} Hz, sub ${n(nP.bass.subRatio, 4)}`);
  check(nP.distortion.hiRatio > nP.overdrive.hiRatio && nP.overdrive.hiRatio > nP.clean.hiRatio, 'new high-band ordering distortion > overdrive > clean', `${n(nP.clean.hiRatio, 3)} / ${n(nP.overdrive.hiRatio, 3)} / ${n(nP.distortion.hiRatio, 3)}`);
  check(newM.tone.centroidRatio > 1.2 && newM.tone.brightHi > 0.02 && newM.tone.hiRatio > 2, 'new tone knob still brightens the clean tone', `centroid ×${n(newM.tone.centroidRatio, 2)}, high-band ${n(newM.tone.darkHi, 4)} → ${n(newM.tone.brightHi, 3)} (×${n(newM.tone.hiRatio, 1)})`);

  // --- 4. Repeated note variation ------------------------------------------
  console.log('\n4. Repeated identical notes (8 × D4, overdrive, dry) — variation between repeats');
  const ro = oldM.repeats; const rn = newM.repeats;
  console.log('   metric                 old        new');
  const repRows = [
    ['attack RMS CV', n(ro.cvRms, 4), n(rn.cvRms, 4)],
    ['attack HF CV', n(ro.cvHf, 4), n(rn.cvHf, 4)],
    ['spectral centroid CV', n(ro.cvCentroid, 4), n(rn.cvCentroid, 4)],
    ['high-band ratio CV', n(ro.cvHiRatio, 4), n(rn.cvHiRatio, 4)],
    ['HF max/min ratio', n(ro.maxMinHf, 2), n(rn.maxMinHf, 2)],
  ];
  for (const [label, a, b] of repRows) console.log(`   ${label.padEnd(22)} ${a.padStart(8)}  ${b.padStart(8)}`);
  check(ro.cvHf < 0.005 && ro.cvCentroid < 0.005, 'v1 repeats are mechanically almost identical (sanity baseline)', `HF CV ${n(ro.cvHf, 4)}, centroid CV ${n(ro.cvCentroid, 4)}`);
  check(rn.cvHf > 0.01 && rn.cvHf > ro.cvHf * 5 && rn.cvCentroid > ro.cvCentroid * 5, 'new engine varies repeated notes organically', `HF CV ${n(ro.cvHf, 4)} → ${n(rn.cvHf, 4)}, centroid CV ${n(ro.cvCentroid, 4)} → ${n(rn.cvCentroid, 4)}`);

  // --- 5. String-dependent timbre ------------------------------------------
  console.log('\n5. String-dependent timbre (same E3 pitch on string 6 fret 12 vs string 4 fret 2, clean dry)');
  console.log(`   relative waveform difference: old ${n(oldM.strings.diffRms, 4)} → new ${n(newM.strings.diffRms, 4)}`);
  console.log(`   centroid: old ${n(oldM.strings.centroidA, 1)} vs ${n(oldM.strings.centroidB, 1)} Hz → new ${n(newM.strings.centroidA, 1)} vs ${n(newM.strings.centroidB, 1)} Hz`);
  check(oldM.strings.diffRms < 1e-6, 'v1 ignores the string (same MIDI pitch renders identically)', `diff ${oldM.strings.diffRms.toExponential(2)}`);
  check(newM.strings.diffRms > 0.02, 'new engine gives wound vs plain strings distinct character at the same pitch', `diff ${n(newM.strings.diffRms, 4)}`);

  // --- 6. Velocity ----------------------------------------------------------
  console.log('\n6. Pick velocity (soft 0.20 vs hard 0.95, D4, overdrive dry)');
  const vo = oldM.velocity; const vn = newM.velocity;
  console.log(`   early RMS:  old ${n(vo.softRms, 4)} → ${n(vo.hardRms, 4)} (×${n(vo.rmsRatio, 2)})   new ${n(vn.softRms, 4)} → ${n(vn.hardRms, 4)} (×${n(vn.rmsRatio, 2)})`);
  console.log(`   attack HF:  old ${n(vo.softHf, 4)} → ${n(vo.hardHf, 4)} (×${n(vo.hfRatio, 2)})   new ${n(vn.softHf, 4)} → ${n(vn.hardHf, 4)} (×${n(vn.hfRatio, 2)})`);
  console.log(`   rendered waveform difference: old ${n(vo.diffRms, 4)} → new ${n(vn.diffRms, 4)}`);
  check(vo.diffRms < 1e-6, 'v1 ignores note velocity', `diff ${vo.diffRms.toExponential(2)}`);
  check(vn.hfRatio > 1.3 && vn.rmsRatio > 1.2 && vn.diffRms > 0.15, 'new engine makes hard picking louder and brighter', `RMS ×${n(vn.rmsRatio, 2)}, HF ×${n(vn.hfRatio, 2)}, diff ${n(vn.diffRms, 3)}`);

  // --- 7. Palm mute ---------------------------------------------------------
  console.log('\n7. Palm mute (E2, overdrive dry) — late energy 0.48–0.64 s after onset');
  const po = oldM.palmMute; const pn = newM.palmMute;
  console.log(`   late RMS normal/palm: old ${n(po.normalLateRms, 4)} / ${n(po.palmLateRms, 4)} (ratio ${n(po.lateRatio, 2)}) → new ${n(pn.normalLateRms, 4)} / ${n(pn.palmLateRms, 4)} (ratio ${n(pn.lateRatio, 3)})`);
  console.log(`   early attack RMS: old ${n(po.palmEarlyRms, 4)} → new ${n(pn.palmEarlyRms, 4)} · waveform difference old ${n(po.diffRms, 4)} → new ${n(pn.diffRms, 4)}`);
  check(po.diffRms < 1e-6, 'v1 ignores palm mute', `diff ${po.diffRms.toExponential(2)}`);
  check(pn.lateRatio < 0.1 && pn.palmEarlyRms > 0.02 && pn.diffRms > 0.1, 'new palm mute is short and tight but still has a defined attack', `late ratio ${n(pn.lateRatio, 3)}, attack RMS ${n(pn.palmEarlyRms, 3)}`);

  // --- 8. Legato run --------------------------------------------------------
  console.log('\n8. Hammer-on / pull-off / slide run vs all-picked run (overdrive dry, 180 BPM)');
  const lo = oldM.legato; const ln = newM.legato;
  console.log(`   mid-run HF ratio (legato / picked): old ${n(lo.hfRatio, 3)} → new ${n(ln.hfRatio, 3)}`);
  console.log(`   rendered difference over the run: old ${n(lo.diffRms, 4)} → new ${n(ln.diffRms, 4)}`);
  check(lo.diffRms < 1e-6, 'v1 ignores articulations', `diff ${lo.diffRms.toExponential(2)}`);
  check(ln.hfRatio < 0.85 && ln.diffRms > 0.05, 'new legato run is softer/darker than picked notes', `HF ×${n(ln.hfRatio, 2)}, diff ${n(ln.diffRms, 3)}`);

  // --- 9. Slide pitch glide -------------------------------------------------
  console.log('\n9. Slide articulation (D4 → F#4, clean dry) — pitch right after the second note starts');
  const slo = oldM.slide; const sln = newM.slide;
  console.log(`   onset pitch (target 370.0 Hz, previous note 293.7 Hz): old ${n(slo.startHz, 1)} Hz → new ${n(sln.startHz, 1)} Hz`);
  console.log(`   settled pitch (0.14 s later): old ${n(slo.settledHz, 1)} Hz → new ${n(sln.settledHz, 1)} Hz`);
  console.log(`   rendered difference vs picked note: old ${n(slo.diffRms, 4)} → new ${n(sln.diffRms, 4)}`);
  check(slo.diffRms < 1e-6, 'v1 ignores slide articulation', `diff ${slo.diffRms.toExponential(2)}`);
  check(sln.startHz < 369.9944 * 0.95 && Math.abs(sln.settledHz - 369.9944) / 369.9944 < 0.05 && sln.diffRms > 0.02, 'new slide glides in from the previous pitch and settles in tune', `starts ${n(sln.startHz, 1)} Hz, settles ${n(sln.settledHz, 1)} Hz`);

  // --- 10. WAV samples ------------------------------------------------------
  console.log('\n10. Old/new WAV samples per preset (expressive riff, full default FX)');
  const sampleFiles = [];
  for (const preset of Object.keys(KNOBS)) {
    const r = makeRiff(preset, SAMPLE_STEPS, 116, false, 1.0);
    for (const engineId of ['old', 'new']) {
      const { b64, durationSec } = await page.evaluate(async ({ engineId, riff, options }) => window.__CMP__.wavBase64(engineId, riff, options), { engineId, riff: r.riff, options: r.options });
      const file = `${preset}-${engineId}.wav`;
      await fs.writeFile(path.join(OUT_DIR, file), Buffer.from(b64, 'base64'));
      sampleFiles.push({ file, preset, engine: engineId, durationSec });
      console.log(`   wrote ${file.padEnd(20)} ${n(durationSec, 2)} s`);
    }
  }
  // Write the raw metrics for reference.
  await fs.writeFile(path.join(OUT_DIR, 'metrics.json'), JSON.stringify({ generatedAt: new Date().toISOString(), old: oldM, new: newM, samples: sampleFiles }, null, 2));

  // --- Summary --------------------------------------------------------------
  const failed = checks.filter((c) => !c.ok);
  console.log(`\nComparison checks: ${checks.length - failed.length}/${checks.length} passed · ${sampleFiles.length} WAV samples in ${OUT_DIR}`);
  if (failed.length) {
    console.log('Failed:');
    for (const f of failed) console.log(` - ${f.label}: ${f.detail}`);
    exitCode = 1;
  }
  if (consoleErrors.length) {
    console.log(`Page console errors: ${consoleErrors.join(' | ')}`);
    exitCode = 1;
  }
} catch (err) {
  console.error('Comparison failed:', err);
  exitCode = 1;
} finally {
  try { await browser.close(); } catch { /* ignore */ }
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
}
process.exit(exitCode);
