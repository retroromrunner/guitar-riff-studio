// Guitar / bass synthesis engine built on the Web Audio API (v2).
//
// Sound sources are extended Karplus–Strong plucked strings: a deterministic
// harmonic excitation shaped by fractional pick position (with a little shaped
// friction noise), an allpass-corrected fractional delay loop for accurate
// tuning, an adaptive frequency-dependent loop damping filter for natural
// high-frequency decay, and per-string / per-fret / velocity / articulation /
// repeated-note variations. The amplifier is a multi-stage design: pickup +
// body + cable filtering, pre-emphasis, two biased oversampled nonlinear
// stages with inter-stage filtering, tone stack, procedural speaker-cabinet
// convolution + speaker resonance shaping, parallel delay / reverb sends,
// preset-tuned dynamics compression and master output.
import { midiToFreq, STRING_OPEN } from './theory.js';
import { buildTimeline } from './timeline.js';
import { normalizeEngine, getSampleForNote, preloadSamplesForPreset } from './samples.js';

const clamp01 = (v) => Math.min(1, Math.max(0, Number(v) || 0));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** Default note velocity: MIDI velocity 96 out of 127 (also used by MIDI export). */
export const DEFAULT_VELOCITY = 96 / 127;

/** Supported note articulations. `normal` is the implicit default. */
export const ARTICULATIONS = ['normal', 'palmMute', 'hammerOn', 'pullOff', 'slide'];

export function normalizeArticulation(value) {
  const v = String(value || 'normal');
  return ARTICULATIONS.includes(v) ? v : 'normal';
}

// ---------------------------------------------------------------------------
// Preset definitions
// ---------------------------------------------------------------------------

/** Amplifier / pickup voicings for the four instruments. */
export const PRESET_CONFIG = {
  clean: {
    label: 'Clean Electric',
    blurb: 'Sparkling single-coil clean with a springy top end.',
    defaults: { gain: 0.78, distortion: 0.12, tone: 0.68, reverb: 0.22, delay: 0.12, sustain: 0.55 },
    gmProgram: 27, // GM Electric Guitar (clean)
    preGain: (d) => 0.5 + 1.45 * d,
    curveK: (d) => 0.38 + 1.7 * d,
    stage2Gain: (d) => 0.3 + 0.45 * d,
    stage2K: (d) => 0.25 + 1.1 * d,
    bias: (d) => 0.015 + 0.025 * d,
    postGain: 0.95,
    master: 5.6,
    inputTrim: 0.5,
    inputHp: 58,
    bodyFreq: 195, bodyGain: 2.4, bodyQ: 0.9,
    pickupFreq: 3350, pickupGain: 3.2, pickupQ: 1.0,
    cableLp: 10800,
    interHp: 55, interLp: 9200,
    lowShelfGain: 2.4, lowShelfFreq: 108,
    mid1Gain: 0.7, mid1Freq: 900, midQ: 0.78,
    mid2Gain: 1.5, mid2Freq: 2600, mid2Q: 1.15,
    cabFactor: 1.04, cabQ: 0.7, maxCutoff: 11000,
    highShelfRange: 9, highShelfFreq: 3200,
    cabHp: 72, cabResFreq: 108, cabResGain: 3.0, cabResQ: 1.2,
    cabBoxFreq: 240, cabBoxGain: 0.9, cabPresFreq: 3000, cabPresGain: 1.8, cabPresQ: 1.1,
    cabIr: 'clean',
    comp: { threshold: -18, knee: 24, ratio: 2.0, attack: 0.008, release: 0.16 },
    reverbWet: 0.62, reverbSec: 2.2, reverbDecay: 3.0,
    delayWet: 0.5, delayFeedback: 0.3,
    release: 0.06, subOctave: 0,
    pluck: { exciteCutoff: 4600, pickPos: 0.2, pickNoise: 0.13, damp: 0.16, t60Min: 0.55, t60Max: 7.8 },
  },
  overdrive: {
    label: 'Overdrive',
    blurb: 'Warm tube-style breakup with a singing midrange.',
    defaults: { gain: 0.78, distortion: 0.55, tone: 0.6, reverb: 0.18, delay: 0.12, sustain: 0.6 },
    gmProgram: 29, // GM Electric Guitar (overdriven)
    preGain: (d) => 0.85 + 4.4 * Math.pow(d, 1.25),
    curveK: (d) => 0.95 + 3.1 * d,
    stage2Gain: (d) => 0.7 + 1.5 * d,
    stage2K: (d) => 0.75 + 1.7 * d,
    bias: (d) => 0.03 + 0.05 * d,
    postGain: 0.62,
    master: 1.55,
    inputTrim: 0.5,
    inputHp: 82,
    bodyFreq: 172, bodyGain: 1.6, bodyQ: 0.9,
    pickupFreq: 2200, pickupGain: 2.1, pickupQ: 1.0,
    cableLp: 7600,
    interHp: 95, interLp: 5200,
    lowShelfGain: 1.6, lowShelfFreq: 112,
    mid1Gain: 3.6, mid1Freq: 780, midQ: 0.75,
    mid2Gain: 1.8, mid2Freq: 2500, mid2Q: 1.1,
    cabFactor: 0.8, cabQ: 0.75, maxCutoff: 8500,
    highShelfRange: 8, highShelfFreq: 3000,
    cabHp: 82, cabResFreq: 102, cabResGain: 3.7, cabResQ: 1.2,
    cabBoxFreq: 220, cabBoxGain: 1.3, cabPresFreq: 2500, cabPresGain: 2.5, cabPresQ: 1.2,
    cabIr: 'overdrive',
    comp: { threshold: -20, knee: 18, ratio: 3.0, attack: 0.004, release: 0.15 },
    reverbWet: 0.58, reverbSec: 1.9, reverbDecay: 3.2,
    delayWet: 0.5, delayFeedback: 0.36,
    release: 0.05, subOctave: 0,
    pluck: { exciteCutoff: 5100, pickPos: 0.17, pickNoise: 0.19, damp: 0.1, t60Min: 0.5, t60Max: 6.8 },
  },
  distortion: {
    label: 'Distortion',
    blurb: 'Saturated high-gain stack with a tight, scooped cabinet.',
    defaults: { gain: 0.82, distortion: 0.78, tone: 0.58, reverb: 0.12, delay: 0.08, sustain: 0.62 },
    gmProgram: 30, // GM Electric Guitar (distortion)
    preGain: (d) => 0.95 + 5.6 * Math.pow(d, 1.4),
    curveK: (d) => 1.5 + 3.9 * d,
    stage2Gain: (d) => 0.85 + 1.75 * d,
    stage2K: (d) => 1.05 + 2.1 * d,
    bias: (d) => 0.045 + 0.065 * d,
    postGain: 0.5,
    master: 1.3,
    inputTrim: 0.5,
    inputHp: 104,
    bodyFreq: 152, bodyGain: -0.4, bodyQ: 0.85,
    pickupFreq: 2050, pickupGain: 2.0, pickupQ: 1.0,
    cableLp: 6200,
    interHp: 110, interLp: 4200,
    lowShelfGain: -1.5, lowShelfFreq: 118,
    mid1Gain: -2.2, mid1Freq: 620, midQ: 0.8,
    mid2Gain: 3.0, mid2Freq: 2450, mid2Q: 1.2,
    cabFactor: 0.66, cabQ: 0.8, maxCutoff: 7200,
    highShelfRange: 8.5, highShelfFreq: 3200,
    cabHp: 88, cabResFreq: 100, cabResGain: 4.0, cabResQ: 1.3,
    cabBoxFreq: 210, cabBoxGain: 0.7, cabPresFreq: 2350, cabPresGain: 3.4, cabPresQ: 1.4,
    cabIr: 'distortion',
    comp: { threshold: -22, knee: 14, ratio: 4.0, attack: 0.002, release: 0.12 },
    reverbWet: 0.5, reverbSec: 1.7, reverbDecay: 3.4,
    delayWet: 0.45, delayFeedback: 0.4,
    release: 0.038, subOctave: 0,
    pluck: { exciteCutoff: 5900, pickPos: 0.14, pickNoise: 0.25, damp: 0.07, t60Min: 0.45, t60Max: 5.8 },
  },
  bass: {
    label: 'Bass Guitar',
    blurb: 'Round electric bass with a warm sub-octave weight.',
    defaults: { gain: 0.82, distortion: 0.2, tone: 0.55, reverb: 0.04, delay: 0.0, sustain: 0.65 },
    gmProgram: 33, // GM Electric Bass (finger)
    preGain: (d) => 0.8 + 2.5 * d,
    curveK: (d) => 0.55 + 2.3 * d,
    stage2Gain: (d) => 0.5 + 0.65 * d,
    stage2K: (d) => 0.45 + 1.15 * d,
    bias: (d) => 0.02 + 0.02 * d,
    postGain: 0.9,
    master: 1.75,
    inputTrim: 0.5,
    inputHp: 28,
    bodyFreq: 160, bodyGain: 2.2, bodyQ: 0.9,
    pickupFreq: 900, pickupGain: 1.9, pickupQ: 0.9,
    cableLp: 4200,
    interHp: 32, interLp: 4500,
    lowShelfGain: 4.5, lowShelfFreq: 95,
    mid1Gain: -1.0, mid1Freq: 520, midQ: 0.7,
    mid2Gain: 1.6, mid2Freq: 1300, mid2Q: 0.9,
    cabFactor: 0.62, cabQ: 0.65, maxCutoff: 5000,
    highShelfRange: 7, highShelfFreq: 2400,
    cabHp: 30, cabResFreq: 72, cabResGain: 3.2, cabResQ: 1.1,
    cabBoxFreq: 190, cabBoxGain: 1.5, cabPresFreq: 1100, cabPresGain: 1.2, cabPresQ: 1.0,
    cabIr: 'bass',
    comp: { threshold: -16, knee: 20, ratio: 3.2, attack: 0.006, release: 0.18 },
    reverbWet: 0.3, reverbSec: 1.4, reverbDecay: 3.6,
    delayWet: 0.4, delayFeedback: 0.28,
    release: 0.07, subOctave: 0.3,
    pluck: { exciteCutoff: 1700, pickPos: 0.24, pickNoise: 0.075, damp: 0.2, t60Min: 0.65, t60Max: 8.6 },
  },
};

export const PRESET_KEYS = Object.keys(PRESET_CONFIG);

export function presetDefaults(preset) {
  return { ...(PRESET_CONFIG[preset] || PRESET_CONFIG.clean).defaults };
}

/** Compute concrete node parameters from a preset and the six user knobs. */
export function ampSettings(preset, params = {}) {
  const key = PRESET_CONFIG[preset] ? preset : 'clean';
  const cfg = PRESET_CONFIG[key];
  const p = { ...cfg.defaults, ...params };
  const tone = clamp01(p.tone);
  const dist = clamp01(p.distortion);
  const gain = clamp01(p.gain);
  const reverb = clamp01(p.reverb);
  const delay = clamp01(p.delay);
  // The tone knob sweeps the cabinet/speaker low-pass from dark to open.
  const cutoff = Math.min(cfg.maxCutoff, (420 + 10400 * Math.pow(tone, 1.65)) * cfg.cabFactor);
  const drive = 0.45 + 0.85 * gain;
  return {
    preset: key,
    curveK: cfg.curveK(dist),
    bias: cfg.bias(dist),
    stage2Gain: cfg.stage2Gain(dist) * (0.7 + 0.4 * gain),
    stage2K: cfg.stage2K(dist),
    postGain: cfg.postGain,
    inputTrim: cfg.inputTrim,
    inputHp: cfg.inputHp,
    preGain: cfg.preGain(dist) * drive,
    bodyFreq: cfg.bodyFreq, bodyGain: cfg.bodyGain, bodyQ: cfg.bodyQ,
    pickupFreq: cfg.pickupFreq, pickupGain: cfg.pickupGain, pickupQ: cfg.pickupQ,
    cableLp: cfg.cableLp,
    interHp: cfg.interHp, interLp: cfg.interLp,
    lowShelfGain: cfg.lowShelfGain,
    lowShelfFreq: cfg.lowShelfFreq,
    mid1Gain: cfg.mid1Gain, mid1Freq: cfg.mid1Freq, midQ: cfg.midQ,
    mid2Gain: cfg.mid2Gain, mid2Freq: cfg.mid2Freq, mid2Q: cfg.mid2Q,
    cabCutoff: cutoff, cabQ: cfg.cabQ,
    highShelfGain: (tone - 0.5) * cfg.highShelfRange, highShelfFreq: cfg.highShelfFreq,
    cabHp: cfg.cabHp,
    cabResFreq: cfg.cabResFreq, cabResGain: cfg.cabResGain, cabResQ: cfg.cabResQ,
    cabBoxFreq: cfg.cabBoxFreq, cabBoxGain: cfg.cabBoxGain,
    cabPresFreq: cfg.cabPresFreq, cabPresGain: cfg.cabPresGain, cabPresQ: cfg.cabPresQ,
    reverbWet: reverb * cfg.reverbWet,
    delayWet: delay * cfg.delayWet,
    delayFeedback: cfg.delayFeedback + delay * 0.12,
    compThreshold: cfg.comp.threshold,
    compKnee: cfg.comp.knee,
    compRatio: cfg.comp.ratio + dist * 0.6,
    compAttack: cfg.comp.attack,
    compRelease: cfg.comp.release,
    master: cfg.master * Math.pow(gain, 1.35),
  };
}

// ---------------------------------------------------------------------------
// Plucked string (extended Karplus-Strong) rendered into mono sample buffers
// ---------------------------------------------------------------------------

const PLUCK_CACHE = new Map();
const PLUCK_CACHE_LIMIT = 192;

/** Per-string tonal character (strings 6..1 = low E to high e). */
const STRING_CHAR = {
  6: { bright: 0.84, t60: 1.08, pick: 0.92, wound: 1 },
  5: { bright: 0.9, t60: 1.04, pick: 0.94, wound: 1 },
  4: { bright: 0.95, t60: 1.0, pick: 0.97, wound: 1 },
  3: { bright: 1.01, t60: 0.96, pick: 1.02, wound: 0 },
  2: { bright: 1.06, t60: 0.92, pick: 1.04, wound: 0 },
  1: { bright: 1.1, t60: 0.89, pick: 1.06, wound: 0 },
};

function characterForString(string) {
  if (STRING_CHAR[string]) return STRING_CHAR[string];
  return { bright: 1, t60: 1, pick: 1, wound: 0 };
}

function estimateString(midi) {
  if (midi <= 43) return 6;
  if (midi <= 48) return 5;
  if (midi <= 55) return 4;
  if (midi <= 62) return 3;
  if (midi <= 66) return 2;
  return 1;
}

/**
 * Generate one plucked string note. Returns
 * { samples, playbackRate, durationSec, freq, requestedFreq, sampleRate, t60, ... }.
 *
 * options: preset, sustain, velocity (0..1), string (1..6), fret (0..24),
 *          articulation, variation (integer, cycled 0..3).
 */
export function generatePluck(sampleRate, midi, options = {}) {
  const presetKey = PRESET_CONFIG[options.preset] ? options.preset : 'clean';
  const cfg = PRESET_CONFIG[presetKey];
  const sustain = clamp01(options.sustain ?? cfg.defaults.sustain);
  const velocity = clamp(Number.isFinite(Number(options.velocity)) ? Number(options.velocity) : 0.8, 0.05, 1);
  const articulation = normalizeArticulation(options.articulation);
  const variation = Math.abs(Math.floor(Number(options.variation) || 0)) % 4;
  const stringInput = Number(options.string);
  const strNum = Number.isInteger(stringInput) && stringInput >= 1 && stringInput <= 6 ? stringInput : null;
  const fretRaw = Number(options.fret);
  const fret = Number.isFinite(fretRaw) ? clamp(Math.round(fretRaw), 0, 24) : null;
  const velBucket = Math.round(velocity * 10) / 10;

  const cacheKey = `${sampleRate}|${midi}|${presetKey}|${sustain.toFixed(2)}|${velBucket.toFixed(1)}|${strNum ?? 'auto'}|${fret ?? 'auto'}|${articulation}|${variation}`;
  const cached = PLUCK_CACHE.get(cacheKey);
  if (cached) {
    PLUCK_CACHE.delete(cacheKey);
    PLUCK_CACHE.set(cacheKey, cached);
    return cached;
  }

  const sr = sampleRate;
  const freq = midiToFreq(midi);
  const p = cfg.pluck;
  const estString = strNum || estimateString(midi);
  const char = characterForString(estString);
  const effFret = fret !== null ? fret : clamp(Math.round(midi - STRING_OPEN[estString]), 0, 24);
  const fretFrac = effFret / 24;

  const palm = articulation === 'palmMute';
  const finger = articulation === 'hammerOn' || articulation === 'pullOff';
  const slideIn = articulation === 'slide';

  const seed = (Math.imul(Math.round(midi) + 17, 2654435761) ^ hashString(`${presetKey}|${strNum ?? estString}|${articulation}`) ^ Math.imul(variation + 1, 0x9e3779b1)) >>> 0;
  const rng = mulberry32(seed);

  // --- Decay time (T60) ------------------------------------------------
  let t60 = p.t60Min + (p.t60Max - p.t60Min) * Math.pow(sustain, 1.35);
  t60 *= char.t60;
  t60 *= 1 - 0.22 * Math.pow(fretFrac, 1.05); // fretted notes have less mass ringing
  t60 *= 1 + (rng() - 0.5) * 0.08;            // note-to-note variation
  if (finger) t60 *= 0.96;
  if (palm) t60 = clamp(t60 * 0.115, 0.09, 0.42) * (estString >= 5 ? 1.12 : 0.94);
  t60 = clamp(t60, 0.08, 9.2);
  const maxSec = 9.5;
  const durSec = Math.min(t60 * 1.12 + 0.06, maxSec);

  // --- Loop damping filter (frequency-dependent decay) -----------------
  let dampNominal = p.damp + (char.wound ? 0.012 : -0.008) + (rng() - 0.5) * 0.04;
  if (palm) dampNominal = 0.52;
  else if (finger) dampNominal += 0.03;
  else if (slideIn) dampNominal += 0.02;
  dampNominal = clamp(dampNominal, 0.05, 0.86);

  // A one-pole filter in the feedback loop attenuates every round trip. At
  // high frets a full-strength filter would kill the fundamental in
  // milliseconds, so cap its loss at the fundamental to a fraction of the
  // note's decay budget; the filter then still drains upper harmonics faster
  // than the fundamental (natural HF decay) without shortcutting sustain.
  const w0 = (2 * Math.PI * freq) / sr;
  const loopBudgetLoss = Math.min(0.9, 3 / Math.max(0.02, t60 * freq));
  const maxLpLoss = Math.max(0, loopBudgetLoss * 0.7);
  const lpMagAt = (a, w) => (1 - a) / Math.hypot(1 - a * Math.cos(w), a * Math.sin(w));
  let dampA = dampNominal;
  if (1 - lpMagAt(dampA, w0) > maxLpLoss && maxLpLoss > 0) {
    const K = 1 / ((1 - maxLpLoss) * (1 - maxLpLoss)) - 1;
    const s = Math.sin(w0 / 2) ** 2;
    const Bc = 2 + (4 * s) / Math.max(K, 1e-14);
    dampA = (Bc - Math.sqrt(Math.max(0, Bc * Bc - 4))) / 2;
    dampA = clamp(dampA, 0.001, dampNominal);
  }

  // --- Allpass fractional-delay loop ------------------------------------
  // Loop delay = N (ring) + phaseDelay(lowpass, f0) + phaseDelay(allpass, f0).
  // A first-order allpass supplies the fractional delay with unity magnitude,
  // so high notes keep their sustain; playbackRate trims any residual tuning.
  const pdLp = Math.atan2(dampA * Math.sin(w0), 1 - dampA * Math.cos(w0)) / w0;
  const targetDelay = Math.max(2.2, sr / freq - pdLp);
  let N = Math.max(2, Math.floor(targetDelay));
  let rem = targetDelay - N;
  let apA = 0;
  let useAllpass = false;
  if (rem < 0.06) rem = 0;
  else if (rem > 0.94) { N += 1; rem = 0; }
  if (rem > 0) {
    useAllpass = true;
    apA = (1 - rem) / (1 + rem);
  }
  const apPhase = (w) => Math.atan2(-Math.sin(w), apA + Math.cos(w))
    - Math.atan2(-apA * Math.sin(w), 1 + apA * Math.cos(w));
  const pdAp = useAllpass ? -apPhase(w0) / w0 : 0;
  const actualPeriod = N + pdAp + pdLp;
  const actualFreq = sr / actualPeriod;
  const playbackRate = freq / actualFreq;

  // --- Excitation: plucked-string harmonic spectrum + light noise --------
  // Synthesise one period of the string's initial motion as a sum of
  // harmonics shaped by pick position (sin(k*pi*beta) / k^p) and a
  // preset / velocity dependent brightness roll-off. A little filtered
  // noise and per-harmonic jitter keeps repeated notes alive without the
  // random harmonic dropouts that a pure noise burst produces at high
  // frets (where one period is only a few dozen samples long).
  const vBright = 0.56 + 0.54 * velocity;
  const fretBright = 0.9 + 0.2 * fretFrac;
  const artBright = palm ? 0.56 : finger ? 0.84 : slideIn ? 0.9 : 1;
  let exciteCutoff = p.exciteCutoff * char.bright * vBright * fretBright * artBright * (1 + (rng() - 0.5) * 0.12);
  exciteCutoff = clamp(exciteCutoff, 450, 9500);
  const pickPos = clamp(p.pickPos * char.pick + (rng() - 0.5) * 0.032 + (palm ? -0.015 : 0), 0.07, 0.36);
  const exc = new Float32Array(N);
  const maxHarm = Math.max(1, Math.min(Math.floor(N / 2) - 1, Math.floor((0.45 * sr) / freq)));
  const K = clamp(maxHarm, 1, 96);
  const tilt = 0.94 + (rng() - 0.5) * 0.08;
  const phaseSpread = finger ? 1.15 : palm ? 0.55 : 0.75;
  const harmAmp = new Float64Array(K + 1);
  const harmPhase = new Float64Array(K + 1);
  for (let k = 1; k <= K; k++) {
    const f = k * freq;
    const pick = Math.abs(Math.sin(Math.PI * k * pickPos));
    const roll = 1 / (1 + Math.pow(f / (exciteCutoff * 1.2), 2.0));
    const jitter = 0.84 + rng() * 0.32;
    harmAmp[k] = (pick / Math.pow(k, tilt)) * roll * jitter;
    // Coherent sine phases with a little drift: leaves a defined attack
    // transient while giving every pluck its own colour.
    harmPhase[k] = -0.5 * Math.PI + (rng() - 0.5) * phaseSpread;
  }
  for (let i = 0; i < N; i++) {
    const x = (2 * Math.PI * i) / N;
    let s = 0;
    for (let k = 1; k <= K; k++) s += harmAmp[k] * Math.sin(k * x + harmPhase[k]);
    exc[i] = s;
  }
  // A whisper of shaped broadband noise for pick / string friction.
  const noiseAmt = (palm ? 0.07 : finger ? 0.05 : 0.13) * (0.72 + 0.55 * velocity);
  const noise = new Float32Array(N);
  const nAlpha = 1 - Math.exp((-2 * Math.PI * Math.min(exciteCutoff * 0.9, 6500)) / sr);
  let lp1 = 0; let lp2 = 0;
  let noisePeak = 1e-9;
  for (let i = 0; i < N; i++) {
    const white = rng() * 2 - 1;
    lp1 += nAlpha * (white - lp1);
    lp2 += nAlpha * (lp1 - lp2);
    noise[i] = lp2;
    const a = Math.abs(lp2);
    if (a > noisePeak) noisePeak = a;
  }
  let excPeak = 1e-9;
  for (let i = 0; i < N; i++) {
    const a = Math.abs(exc[i]);
    if (a > excPeak) excPeak = a;
  }
  const noiseGain = (noiseAmt * excPeak) / noisePeak;
  for (let i = 0; i < N; i++) exc[i] += noise[i] * noiseGain;
  let mean = 0;
  for (let i = 0; i < N; i++) mean += exc[i];
  mean /= N;
  let peak = 0;
  for (let i = 0; i < N; i++) {
    exc[i] -= mean;
    const a = Math.abs(exc[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1e-9) {
    const scale = 0.88 / peak;
    for (let i = 0; i < N; i++) exc[i] *= scale;
  }

  // --- Recirculating delay line ------------------------------------------
  const len = Math.min(Math.ceil(durSec * sr), Math.ceil(maxSec * sr));
  const out = new Float32Array(len);
  const B = N + 1;
  const ring = new Float32Array(B);
  // Slots 1..N hold excitation samples 0..N-1; slot 0 is a lookback slot.
  for (let s = 0; s < N; s++) ring[s + 1] = exc[s];
  const wLoop = (2 * Math.PI) / actualPeriod;
  const loopRate = sr / actualPeriod;
  const lpMag = lpMagAt(dampA, wLoop);
  const targetLoopGain = Math.pow(10, -3 / Math.max(0.02, t60 * loopRate));
  const g = Math.min(0.99995, targetLoopGain / Math.max(0.15, lpMag));
  const om = 1 - dampA;
  let idx = 0;
  let lpState = 0;
  let xPrev = exc[N - 1];
  let apPrev = 0;
  for (let n = 0; n < len; n++) {
    const next = idx + 1 === B ? 0 : idx + 1;
    const x = ring[next];
    out[n] = x;
    let ap = x;
    if (useAllpass) {
      ap = apA * x + xPrev - apA * apPrev;
      xPrev = x;
      apPrev = ap;
    }
    lpState = om * ap + dampA * lpState;
    ring[idx] = g * lpState;
    idx = next;
  }

  // --- Pick / finger attack transient -------------------------------------
  const pickLen = Math.min(len, Math.floor(sr * 0.016));
  const pickAmp = p.pickNoise * char.pick
    * (palm ? 0.55 : finger ? 0.16 : slideIn ? 0.45 : 0.55 + 0.6 * velocity);
  const pickTau = Math.max(1, sr * (palm ? 0.0016 : 0.0022 + 0.0022 * (1 - velocity)));
  const attackSamples = Math.max(1, sr * 0.00035);
  let prevW = 0;
  let lpPick = 0;
  const pickLpAlpha = 1 - Math.exp(-2 * Math.PI * (palm ? 2600 : 5800) / sr);
  for (let i = 0; i < pickLen; i++) {
    const w = rng() * 2 - 1;
    lpPick += pickLpAlpha * (w - lpPick);
    const hp = lpPick - prevW;
    prevW = lpPick;
    const att = 1 - Math.exp(-i / attackSamples);
    out[i] += hp * Math.exp(-i / pickTau) * att * pickAmp;
  }

  // Palm mutes get a small thump so the chug keeps weight even when dark.
  if (palm) {
    const thumpFreq = Math.max(55, Math.min(170, freq * 0.5));
    const thumpLen = Math.min(len, Math.floor(sr * 0.055));
    const thumpAmp = 0.1 + 0.08 * velocity;
    for (let i = 0; i < thumpLen; i++) {
      const t = i / sr;
      out[i] += Math.sin(2 * Math.PI * thumpFreq * t) * Math.exp(-t / 0.014) * thumpAmp * (1 - Math.exp(-t / 0.0008));
    }
  }

  // Keep the pluck buffer safely below full scale (allpass dispersion can
  // raise the peak on high notes even while its energy decays).
  let bufPeak = 0;
  for (let i = 0; i < len; i++) { const a = Math.abs(out[i]); if (a > bufPeak) bufPeak = a; }
  if (bufPeak > 0.9) {
    const s = 0.9 / bufPeak;
    for (let i = 0; i < len; i++) out[i] *= s;
  }

  // Fade the tail to avoid a click at the end of the buffer.
  const fade = Math.min(len, Math.floor(sr * 0.025));
  for (let i = 0; i < fade; i++) out[len - 1 - i] *= i / fade;

  const result = {
    samples: out,
    playbackRate,
    durationSec: len / sr,
    freq,
    requestedFreq: freq,
    sampleRate: sr,
    t60,
    articulation,
    variation,
    string: strNum,
    fret: effFret,
    velocity: velBucket,
  };
  PLUCK_CACHE.set(cacheKey, result);
  if (PLUCK_CACHE.size > PLUCK_CACHE_LIMIT) PLUCK_CACHE.delete(PLUCK_CACHE.keys().next().value);
  return result;
}

export function clearPluckCache() {
  PLUCK_CACHE.clear();
}

// ---------------------------------------------------------------------------
// Performance plan: resolves articulations, velocities and note variations
// from a timeline so live playback and WAV rendering schedule the same notes.
// ---------------------------------------------------------------------------

export function buildPerformancePlan(timeline) {
  const events = timeline?.events || [];
  const plan = [];
  const lastByString = new Map();
  const occurrences = new Map();
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const notesPlan = [];
    const rawNotes = Array.isArray(ev.notes) ? ev.notes : [];
    for (const n of rawNotes) {
      const string = Number(n.string);
      const fret = Number(n.fret);
      if (!STRING_OPEN[string] || !Number.isInteger(fret) || fret < 0 || fret > 24) continue;
      const midi = STRING_OPEN[string] + fret;
      const requested = normalizeArticulation(n.articulation);
      const velRaw = Number(n.velocity);
      const velocity = clamp(Number.isFinite(velRaw) ? velRaw : DEFAULT_VELOCITY, 0.05, 1);
      const prev = lastByString.get(string) || null;
      const adjacent = Boolean(prev && Math.abs(prev.endBeat - ev.straightStartBeat) < 1e-6);
      let articulation = requested;
      let fromMidi = null;
      let legato = false;
      if (requested === 'hammerOn') {
        if (prev && adjacent && prev.midi < midi) { fromMidi = prev.midi; legato = true; }
        else articulation = 'normal';
      } else if (requested === 'pullOff') {
        if (prev && adjacent && prev.midi > midi) { fromMidi = prev.midi; legato = true; }
        else articulation = 'normal';
      } else if (requested === 'slide') {
        if (prev && adjacent && prev.midi !== midi) { fromMidi = prev.midi; legato = true; }
        else {
          // Slide in from a nearby fret when there is no previous note to leave.
          const dir = midi > 55 ? -1 : 1;
          const step = (fret >= 2 || dir > 0) ? 2 : 1;
          fromMidi = midi + dir * step;
        }
      }
      const occKey = `${string}:${midi}:${requested}`;
      const occ = occurrences.get(occKey) || 0;
      occurrences.set(occKey, occ + 1);
      const entry = {
        string, fret, midi, velocity, articulation, requestedArticulation: requested,
        fromMidi, legato, variation: occ % 4, legatoOut: false,
      };
      if (legato && prev) {
        const origin = plan[prev.eventIndex]?.notes[prev.noteIndex];
        if (origin) origin.legatoOut = true;
      }
      notesPlan.push(entry);
      lastByString.set(string, { midi, endBeat: ev.straightEndBeat, eventIndex: i, noteIndex: notesPlan.length - 1 });
    }
    plan.push({ stepIndex: i, isRest: notesPlan.length === 0, notes: notesPlan });
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Procedural impulses: reverb space + speaker cabinets
// ---------------------------------------------------------------------------

export function buildReverbImpulse(sampleRate, seconds = 2.0, decay = 3.2) {
  const sr = sampleRate;
  const preDelay = Math.floor(sr * 0.014);
  const len = Math.floor(sr * seconds);
  const rng = mulberry32(0x51f15e);
  const channels = [];
  for (let ch = 0; ch < 2; ch++) {
    const data = new Float32Array(len);
    // Early reflections give the room some shape and stereo spread.
    const early = [0.011, 0.017, 0.026, 0.038, 0.053, 0.071];
    for (let k = 0; k < early.length; k++) {
      const pos = preDelay + Math.floor((early[k] + ch * 0.0023 + (k % 2 ? 0.0007 : -0.0004)) * sr);
      if (pos < len) data[pos] += (k % 2 === 0 ? 1 : -1) * 0.32 * Math.pow(0.64, k);
    }
    // Diffuse tail with frequency-dependent decay (bright attack, darker tail).
    let lp = 0; let lowState = 0;
    for (let i = preDelay; i < len; i++) {
      const u = (i - preDelay) / Math.max(1, len - preDelay);
      const env = Math.pow(1 - u, decay);
      const white = rng() * 2 - 1;
      const alpha = 0.52 - 0.36 * u;
      lp += alpha * (white - lp);
      lowState += 0.012 * (lp - lowState);
      data[i] += (lp - lowState) * env * 0.55;
    }
    const fade = Math.floor(len * 0.12);
    for (let i = 0; i < fade; i++) data[len - 1 - i] *= i / fade;
    let energy = 0;
    for (let i = 0; i < len; i++) energy += data[i] * data[i];
    const norm = Math.sqrt(energy) || 1;
    for (let i = 0; i < len; i++) data[i] /= norm;
    channels.push(data);
  }
  return channels;
}

const CAB_IR_CONFIG = {
  clean: {
    seconds: 0.045, direct: 0.92, diffuse: 0.055, lp: 4600, hp: 95, tau: 0.006,
    reflections: [[0.0009, 0.075], [0.0019, -0.052], [0.0031, 0.034], [0.0044, -0.02]],
  },
  overdrive: {
    seconds: 0.055, direct: 0.9, diffuse: 0.07, lp: 3800, hp: 88, tau: 0.008,
    reflections: [[0.0008, 0.08], [0.0017, -0.055], [0.0028, 0.036], [0.0041, -0.022]],
  },
  distortion: {
    seconds: 0.06, direct: 0.88, diffuse: 0.085, lp: 3400, hp: 82, tau: 0.009,
    reflections: [[0.0007, 0.085], [0.0016, -0.06], [0.0027, 0.04], [0.0039, -0.025]],
  },
  bass: {
    seconds: 0.07, direct: 0.94, diffuse: 0.045, lp: 2300, hp: 45, tau: 0.009,
    reflections: [[0.0012, 0.06], [0.0025, -0.04], [0.004, 0.025]],
  },
};

/**
 * Build a short procedural speaker-cabinet impulse response (stereo).
 * A direct impulse plus early reflections and a decaying, band-limited diffuse
 * tail; energy-normalised so the convolver keeps predictable gain.
 */
export function buildCabImpulse(sampleRate, preset = 'clean') {
  const spec = CAB_IR_CONFIG[preset] || CAB_IR_CONFIG.clean;
  const sr = sampleRate;
  const len = Math.max(64, Math.floor(sr * spec.seconds));
  const rng = mulberry32(hashString(`cab|${preset}`));
  const alphaLp = 1 - Math.exp((-2 * Math.PI * spec.lp) / sr);
  const alphaHp = 1 - Math.exp((-2 * Math.PI * spec.hp) / sr);
  const channels = [];
  for (let ch = 0; ch < 2; ch++) {
    const data = new Float32Array(len);
    // Slightly smoothed direct impulse.
    data[0] += spec.direct;
    data[1] += spec.direct * (0.34 + ch * 0.03);
    data[2] += spec.direct * 0.1;
    // Early cabinet/cone reflections (tiny L/R differences for width).
    for (const [ms, amp] of spec.reflections) {
      const pos = Math.floor((ms + (ch ? 0.00022 : 0)) * sr);
      if (pos < len) data[pos] += amp * (ch ? 0.92 : 1);
    }
    // Diffuse decaying noise shaped between spec.hp and spec.lp.
    let lp1 = 0; let lp2 = 0; let hpState = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const white = rng() * 2 - 1;
      lp1 += alphaLp * (white - lp1);
      lp2 += alphaLp * (lp1 - lp2);
      hpState += alphaHp * (lp2 - hpState);
      const band = lp2 - hpState;
      const env = Math.exp(-t / spec.tau) * (1 - Math.exp(-t / 0.0006));
      data[i] += band * env * spec.diffuse * 2.2;
    }
    const fade = Math.floor(len * 0.15);
    for (let i = 0; i < fade; i++) data[len - 1 - i] *= i / fade;
    let energy = 0;
    for (let i = 0; i < len; i++) energy += data[i] * data[i];
    const norm = Math.sqrt(energy) || 1;
    for (let i = 0; i < len; i++) data[i] /= norm;
    channels.push(data);
  }
  return channels;
}

const REVERB_BUFFER_CACHE = new WeakMap();
function getReverbBuffer(ctx, seconds, decay) {
  let perCtx = REVERB_BUFFER_CACHE.get(ctx);
  if (!perCtx) { perCtx = new Map(); REVERB_BUFFER_CACHE.set(ctx, perCtx); }
  const key = `${seconds.toFixed(2)}|${decay.toFixed(2)}`;
  if (perCtx.has(key)) return perCtx.get(key);
  const channels = buildReverbImpulse(ctx.sampleRate, seconds, decay);
  const buffer = ctx.createBuffer(2, channels[0].length, ctx.sampleRate);
  buffer.copyToChannel(channels[0], 0);
  buffer.copyToChannel(channels[1], 1);
  perCtx.set(key, buffer);
  return buffer;
}

const CAB_BUFFER_CACHE = new WeakMap();
function getCabBuffer(ctx, presetKey) {
  const key = CAB_IR_CONFIG[presetKey] ? presetKey : 'clean';
  let perCtx = CAB_BUFFER_CACHE.get(ctx);
  if (!perCtx) { perCtx = new Map(); CAB_BUFFER_CACHE.set(ctx, perCtx); }
  if (perCtx.has(key)) return perCtx.get(key);
  const channels = buildCabImpulse(ctx.sampleRate, key);
  const buffer = ctx.createBuffer(2, channels[0].length, ctx.sampleRate);
  buffer.copyToChannel(channels[0], 0);
  buffer.copyToChannel(channels[1], 1);
  perCtx.set(key, buffer);
  return buffer;
}

const AUDIO_BUFFER_CACHE = new WeakMap();
const AUDIO_BUFFER_CACHE_LIMIT = 160;
const AUDIO_BUFFER_CACHE_BYTES = 96 * 1024 * 1024;

function getPluckBuffer(ctx, midi, preset, sustain, opts) {
  let perCtx = AUDIO_BUFFER_CACHE.get(ctx);
  if (!perCtx) { perCtx = new Map(); perCtx._bytes = 0; AUDIO_BUFFER_CACHE.set(ctx, perCtx); }
  const velBucket = Math.round(clamp(Number(opts.velocity) || 0.8, 0.05, 1) * 10) / 10;
  const variation = Math.abs(Math.floor(Number(opts.variation) || 0)) % 4;
  const key = `${midi}|${preset}|${sustain.toFixed(2)}|${opts.string ?? ''}|${opts.fret ?? ''}|${opts.articulation || 'normal'}|${velBucket.toFixed(1)}|${variation}`;
  const hit = perCtx.get(key);
  if (hit) {
    perCtx.delete(key);
    perCtx.set(key, hit);
    return hit;
  }
  const generated = generatePluck(ctx.sampleRate, midi, {
    preset, sustain, velocity: velBucket, string: opts.string, fret: opts.fret,
    articulation: opts.articulation, variation,
  });
  const buffer = ctx.createBuffer(1, generated.samples.length, ctx.sampleRate);
  buffer.copyToChannel(generated.samples, 0);
  const entry = { buffer, playbackRate: generated.playbackRate };
  const bytes = generated.samples.length * 4;
  perCtx.set(key, entry);
  perCtx._bytes += bytes;
  while (perCtx.size > AUDIO_BUFFER_CACHE_LIMIT || (perCtx._bytes > AUDIO_BUFFER_CACHE_BYTES && perCtx.size > 8)) {
    const oldestKey = perCtx.keys().next().value;
    const oldest = perCtx.get(oldestKey);
    perCtx.delete(oldestKey);
    perCtx._bytes -= oldest.buffer.length * 4;
  }
  return entry;
}

const NOISE_BUFFER_CACHE = new WeakMap();
function getNoiseBuffer(ctx) {
  let buffer = NOISE_BUFFER_CACHE.get(ctx);
  if (buffer) return buffer;
  const n = Math.floor(ctx.sampleRate * 0.25);
  buffer = ctx.createBuffer(1, n, ctx.sampleRate);
  const data = new Float32Array(n);
  const rng = mulberry32(0x5a1de);
  for (let i = 0; i < n; i++) data[i] = rng() * 2 - 1;
  buffer.copyToChannel(data, 0);
  NOISE_BUFFER_CACHE.set(ctx, buffer);
  return buffer;
}

// ---------------------------------------------------------------------------
// Amplifier + effects chain
// ---------------------------------------------------------------------------

/** Asymmetric soft-saturation curve with optional bias for even harmonics. */
function makeDriveCurve(k, bias) {
  const n = 4096;
  const curve = new Float32Array(n);
  const b = clamp(bias || 0, -0.3, 0.3);
  const tanhBias = Math.tanh(k * b);
  const norm = (Math.tanh(k * (1 + b)) - tanhBias) || 1;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = (Math.tanh(k * (x + b)) - tanhBias) / norm;
  }
  return curve;
}

function biquad(ctx, type, frequency, q = 0.7) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = frequency;
  if (type !== 'highshelf' && type !== 'lowshelf') f.Q.value = q;
  return f;
}

/**
 * Build the full amp + FX signal chain on any BaseAudioContext (live or offline).
 */
export function createAmpChain(ctx, preset = 'clean', params = {}, options = {}) {
  const destination = options.destination || ctx.destination;
  const initialPreset = PRESET_CONFIG[preset] ? preset : 'clean';
  let currentPreset = initialPreset;
  let currentEngine = normalizeEngine(options.engine ?? params?.engine);
  let currentParams = { ...PRESET_CONFIG[initialPreset].defaults, ...params, engine: currentEngine };

  // Input: pickup + body + cable capacitance.
  const noteBus = ctx.createGain();
  const inputTrim = ctx.createGain();
  inputTrim.gain.value = PRESET_CONFIG[initialPreset].inputTrim || 0.5;
  const inHp = biquad(ctx, 'highpass', 60, 0.7);
  const bodyPeak = biquad(ctx, 'peaking', 190, 0.9);
  const pickupPeak = biquad(ctx, 'peaking', 3000, 1.0);
  const cableLp = biquad(ctx, 'lowpass', 9000, 0.55);

  // Stage 1 drive.
  const preGain = ctx.createGain();
  const shaper1 = ctx.createWaveShaper();
  try { shaper1.oversample = '4x'; } catch { /* ignore */ }
  const interHp = biquad(ctx, 'highpass', 70, 0.7);
  const interLp = biquad(ctx, 'lowpass', 6000, 0.7);
  const stage2Gain = ctx.createGain();
  const shaper2 = ctx.createWaveShaper();
  try { shaper2.oversample = '4x'; } catch { /* ignore */ }
  const postGain = ctx.createGain();
  const dcBlock = biquad(ctx, 'highpass', 26, 0.7);

  // Tone stack.
  const lowShelf = ctx.createBiquadFilter(); lowShelf.type = 'lowshelf';
  const mid1 = biquad(ctx, 'peaking', 850, 0.8);
  const mid2 = biquad(ctx, 'peaking', 2500, 1.1);
  const toneLp = biquad(ctx, 'lowpass', 6000, 0.7); // cabinet / tone low-pass (the "cab" control)
  const highShelf = ctx.createBiquadFilter(); highShelf.type = 'highshelf';

  // Speaker cabinet: procedural impulse response + resonant speaker shaping.
  const cabConvolver = ctx.createConvolver();
  cabConvolver.normalize = false;
  const cabRes = biquad(ctx, 'peaking', 100, 1.2);
  const cabBox = biquad(ctx, 'peaking', 220, 1.0);
  const cabPres = biquad(ctx, 'peaking', 2600, 1.2);
  const cabHp = biquad(ctx, 'highpass', 75, 0.7);

  noteBus.connect(inputTrim);
  inputTrim.connect(inHp);
  inHp.connect(bodyPeak);
  bodyPeak.connect(pickupPeak);
  pickupPeak.connect(cableLp);
  cableLp.connect(preGain);
  preGain.connect(shaper1);
  shaper1.connect(interHp);
  interHp.connect(interLp);
  interLp.connect(stage2Gain);
  stage2Gain.connect(shaper2);
  shaper2.connect(postGain);
  postGain.connect(dcBlock);
  dcBlock.connect(lowShelf);
  lowShelf.connect(mid1);
  mid1.connect(mid2);
  mid2.connect(toneLp);
  toneLp.connect(highShelf);
  highShelf.connect(cabConvolver);
  cabConvolver.connect(cabRes);
  cabRes.connect(cabBox);
  cabBox.connect(cabPres);
  cabPres.connect(cabHp);

  // Parallel FX returns (after the cabinet, like an amp FX loop).
  const mix = ctx.createGain();
  const dryGain = ctx.createGain();
  cabHp.connect(dryGain);
  dryGain.connect(mix);

  const delaySend = ctx.createGain();
  const delayHp = biquad(ctx, 'highpass', 260, 0.6);
  const delay = ctx.createDelay(1.5);
  const delayFeedback = ctx.createGain();
  const delayTone = biquad(ctx, 'lowpass', 3200, 0.5);
  const delayWet = ctx.createGain();
  cabHp.connect(delaySend);
  delaySend.connect(delayHp);
  delayHp.connect(delay);
  delay.connect(delayTone);
  delayTone.connect(delayFeedback);
  delayFeedback.connect(delay);
  delayTone.connect(delayWet);
  delayWet.connect(mix);

  const reverbSend = ctx.createGain();
  const convolver = ctx.createConvolver();
  const reverbWet = ctx.createGain();
  cabHp.connect(reverbSend);
  reverbSend.connect(convolver);
  convolver.connect(reverbWet);
  reverbWet.connect(mix);

  const compressor = ctx.createDynamicsCompressor();
  const compMakeup = ctx.createGain();
  compMakeup.gain.value = 1.0;
  const master = ctx.createGain();
  mix.connect(compressor);
  compressor.connect(compMakeup);
  compMakeup.connect(master);
  master.connect(destination);

  const active = new Set();
  let lastCurve1Key = '';
  let lastCurve2Key = '';
  let disposed = false;
  let lastTrigger = [];
  let sampleVoiceCount = 0;
  let proceduralVoiceCount = 0;

  function set(nodeParam, value, tc = 0.02) {
    const t = ctx.currentTime;
    try {
      nodeParam.cancelScheduledValues(t);
      nodeParam.setTargetAtTime(value, t, tc);
    } catch {
      nodeParam.value = value;
    }
  }

  function applyPresetParams(presetKey, nextParams, immediate = false) {
    const key = PRESET_CONFIG[presetKey] ? presetKey : 'clean';
    const cfg = PRESET_CONFIG[key];
    const nextEngine = nextParams && nextParams.engine !== undefined
      ? normalizeEngine(nextParams.engine) : currentEngine;
    const merged = { ...cfg.defaults, ...(nextParams || {}), engine: nextEngine };
    const s = ampSettings(key, merged);
    const tc = immediate ? 0.0001 : 0.02;

    set(inputTrim.gain, s.inputTrim, tc);
    set(inHp.frequency, s.inputHp, tc);
    set(bodyPeak.frequency, s.bodyFreq, tc);
    set(bodyPeak.gain, s.bodyGain, tc);
    set(bodyPeak.Q, s.bodyQ, tc);
    set(pickupPeak.frequency, s.pickupFreq, tc);
    set(pickupPeak.gain, s.pickupGain, tc);
    set(pickupPeak.Q, s.pickupQ, tc);
    set(cableLp.frequency, s.cableLp, tc);

    set(preGain.gain, s.preGain, tc);
    set(interHp.frequency, s.interHp, tc);
    set(interLp.frequency, s.interLp, tc);
    set(stage2Gain.gain, s.stage2Gain, tc);
    set(postGain.gain, s.postGain, tc);

    set(lowShelf.frequency, s.lowShelfFreq, tc);
    set(lowShelf.gain, s.lowShelfGain, tc);
    set(mid1.frequency, s.mid1Freq, tc);
    set(mid1.Q, s.midQ, tc);
    set(mid1.gain, s.mid1Gain, tc);
    set(mid2.frequency, s.mid2Freq, tc);
    set(mid2.Q, s.mid2Q, tc);
    set(mid2.gain, s.mid2Gain, tc);
    set(toneLp.frequency, s.cabCutoff, tc);
    set(toneLp.Q, s.cabQ, tc);
    set(highShelf.frequency, s.highShelfFreq, tc);
    set(highShelf.gain, s.highShelfGain, tc);

    set(cabRes.frequency, s.cabResFreq, tc);
    set(cabRes.gain, s.cabResGain, tc);
    set(cabRes.Q, s.cabResQ, tc);
    set(cabBox.frequency, s.cabBoxFreq, tc);
    set(cabBox.gain, s.cabBoxGain, tc);
    set(cabBox.Q, 1.0, tc);
    set(cabPres.frequency, s.cabPresFreq, tc);
    set(cabPres.gain, s.cabPresGain, tc);
    set(cabPres.Q, s.cabPresQ, tc);
    set(cabHp.frequency, s.cabHp, tc);

    set(dryGain.gain, 1.0, tc);
    set(delayWet.gain, s.delayWet, tc);
    set(delayFeedback.gain, Math.min(0.72, s.delayFeedback), tc);
    const delayTime = options.delayTime || 0.36;
    set(delay.delayTime, clamp(delayTime, 0.05, 1.4), tc);
    set(reverbWet.gain, s.reverbWet, tc);
    set(master.gain, s.master, tc);

    set(compressor.threshold, s.compThreshold, tc);
    set(compressor.knee, s.compKnee, tc);
    set(compressor.ratio, s.compRatio, tc);
    set(compressor.attack, s.compAttack, tc);
    set(compressor.release, s.compRelease, tc);

    const curve1Key = `${key}|${s.curveK.toFixed(3)}|${s.bias.toFixed(3)}`;
    if (curve1Key !== lastCurve1Key) {
      shaper1.curve = makeDriveCurve(s.curveK, s.bias);
      lastCurve1Key = curve1Key;
    }
    const curve2Key = `${key}|${s.stage2K.toFixed(3)}|${(s.bias * 0.6).toFixed(3)}`;
    if (curve2Key !== lastCurve2Key) {
      shaper2.curve = makeDriveCurve(s.stage2K, -s.bias * 0.6);
      lastCurve2Key = curve2Key;
    }
    if (immediate || !cabConvolver.buffer) {
      cabConvolver.buffer = getCabBuffer(ctx, cfg.cabIr || key);
    }
    if (immediate || !convolver.buffer) {
      convolver.buffer = getReverbBuffer(ctx, cfg.reverbSec, cfg.reverbDecay);
    }
    currentPreset = key;
    currentParams = merged;
    currentEngine = nextEngine;
  }

  function scheduleLayer(midi, when, durationSec, layerGain, velocity, noteOpts = {}) {
    const cfg = PRESET_CONFIG[currentPreset];
    const sustain = clamp01(currentParams.sustain);
    const articulation = normalizeArticulation(noteOpts.articulation);
    const palm = articulation === 'palmMute';
    const legatoIn = articulation === 'hammerOn' || articulation === 'pullOff';
    const slideIn = articulation === 'slide';
    const vel = clamp(Number.isFinite(Number(velocity)) ? Number(velocity) : 1, 0.05, 1);

    // Optional sample engine: only the excitation source changes. Decoded
    // buffers must already be loaded for this context; otherwise (or for notes
    // outside sampled coverage) we use the procedural pluck.
    let selection = null;
    if (currentEngine === 'sample') {
      selection = getSampleForNote(ctx, currentPreset, midi, {
        variation: noteOpts.variation, velocity: vel,
      });
      if (selection) sampleVoiceCount++;
      else proceduralVoiceCount++;
    } else {
      proceduralVoiceCount++;
    }
    let entry;
    if (selection) {
      entry = { buffer: selection.sample.buffer, playbackRate: selection.playbackRate };
    } else {
      const proc = getPluckBuffer(ctx, midi, currentPreset, sustain, {
        string: noteOpts.string, fret: noteOpts.fret, articulation, velocity: vel, variation: noteOpts.variation,
      });
      entry = { buffer: proc.buffer, playbackRate: proc.playbackRate };
    }
    const src = ctx.createBufferSource();
    src.buffer = entry.buffer;
    const baseRate = entry.playbackRate;
    const start = Math.max(0, when);
    const dur = Math.max(0.03, durationSec);
    let release = cfg.release * (palm ? 0.7 : 1);
    if (selection) release *= 0.8 + 0.8 * sustain;
    const level = layerGain * Math.pow(vel, 1.3)
      * (selection ? selection.bank.gain * selection.gain : 1);

    let attack;
    if (legatoIn) attack = 0.007;
    else if (slideIn) attack = 0.0045;
    else if (palm) attack = 0.0018;
    else attack = 0.002 + 0.0028 * (1 - vel);
    let hold = dur;
    if (palm) hold = Math.min(dur, 0.2 + 0.06 * Math.max(0, 1 - vel));
    if (noteOpts.legatoOut) hold += 0.025;

    const env = ctx.createGain();
    let envEnd;
    if (selection && palm) {
      // Sampled notes are full sustains; give palm mutes a tight decay and a
      // darker filter so the chug still behaves like a damped string.
      const endHold = start + Math.max(attack + 0.02, Math.min(hold, 0.17 + 0.05 * Math.max(0, 1 - vel)));
      env.gain.setValueAtTime(0, start);
      env.gain.linearRampToValueAtTime(level, start + attack);
      env.gain.exponentialRampToValueAtTime(Math.max(1e-4, level * 0.12), endHold);
      env.gain.setValueAtTime(Math.max(1e-4, level * 0.12), endHold);
      const end = endHold + release * 0.6;
      env.gain.linearRampToValueAtTime(0, end);
      envEnd = end;
    } else {
      env.gain.setValueAtTime(0, start);
      env.gain.linearRampToValueAtTime(level, start + attack);
      const holdEnd = start + Math.max(attack, hold);
      if (selection && sustain < 0.995 && holdEnd - start > attack + 0.04) {
        // Low sustain damps the held sample; high sustain lets the recorded
        // string ring for the written duration.
        const decayStart = start + Math.min(attack + 0.06, hold - 0.01);
        env.gain.setValueAtTime(level, decayStart);
        const floor = 0.12 + 0.88 * sustain;
        env.gain.exponentialRampToValueAtTime(Math.max(1e-4, level * floor), holdEnd);
      } else {
        env.gain.setValueAtTime(level, holdEnd);
      }
      env.gain.linearRampToValueAtTime(0, holdEnd + release);
      envEnd = holdEnd + release;
    }

    const layers = [{ src, env }];
    const fromMidi = Number(noteOpts.fromMidi);
    if (slideIn && Number.isFinite(fromMidi) && fromMidi !== midi) {
      const semis = Math.abs(midi - fromMidi);
      const glide = clamp(0.045 + semis * 0.009, 0.05, 0.14);
      const ratio = Math.pow(2, (fromMidi - midi) / 12);
      src.playbackRate.setValueAtTime(baseRate * ratio, start);
      src.playbackRate.exponentialRampToValueAtTime(baseRate, start + glide);
      // Finger sliding along the string: a short band-limited noise swell.
      const noiseSrc = ctx.createBufferSource();
      noiseSrc.buffer = getNoiseBuffer(ctx);
      const noiseFilter = biquad(ctx, 'bandpass', clamp(950 + midi * 6, 900, 2400), 1.3);
      const noiseGain = ctx.createGain();
      noiseGain.gain.setValueAtTime(0.0001, start);
      noiseGain.gain.exponentialRampToValueAtTime(Math.max(0.0002, level * 0.085), start + glide * 0.55);
      noiseGain.gain.exponentialRampToValueAtTime(0.0001, start + glide + 0.03);
      noiseSrc.connect(noiseFilter);
      noiseFilter.connect(noiseGain);
      noiseGain.connect(noteBus);
      layers.push({ src: noiseSrc, env: noiseGain });
    } else {
      src.playbackRate.value = baseRate;
    }

    // Sample layers get a gentle per-note lowpass for velocity brightness and
    // palm-mute damping; the shared amp chain still shapes the final tone.
    let sourceOut = src;
    if (selection) {
      let cutoff;
      if (currentPreset === 'bass') {
        cutoff = 320 + 4200 * Math.pow(vel, 1.5);
        if (palm) cutoff = Math.min(cutoff, 380 + 180 * vel);
      } else {
        cutoff = 520 + 13500 * Math.pow(vel, 1.55);
        if (palm) cutoff = Math.min(cutoff, 760 + 420 * vel);
      }
      if (legatoIn) cutoff *= 0.9;
      const tone = biquad(ctx, 'lowpass', clamp(cutoff, 220, 18000), 0.7);
      src.connect(tone);
      sourceOut = tone;
    }

    if (noteOpts.lowpassHz) {
      const lp = biquad(ctx, 'lowpass', noteOpts.lowpassHz, 0.75);
      env.connect(lp);
      lp.connect(noteBus);
    } else {
      env.connect(noteBus);
    }
    sourceOut.connect(env);

    const stopAt = envEnd + 0.04;
    const startOffset = selection ? (legatoIn ? 0.022 : slideIn ? 0.012 : 0) : 0;
    try {
      if (selection && startOffset > 0) src.start(start, startOffset);
      else src.start(start);
      src.stop(stopAt);
    } catch { /* ignore */ }
    for (let li = 1; li < layers.length; li++) {
      const layer = layers[li];
      try { layer.src.start(start); layer.src.stop(stopAt); } catch { /* ignore */ }
    }
    const voice = {
      src, env, layers, stopped: false,
      sourceInfo: {
        midi,
        source: selection ? 'sample' : 'procedural',
        sampleFile: selection ? selection.sample.file : null,
        rootMidi: selection ? selection.rootMidi : null,
        semitones: selection ? selection.semitones : null,
        roundRobin: selection ? selection.roundRobin : null,
        articulation,
      },
    };
    src.onended = () => {
      active.delete(voice);
      for (const layer of voice.layers) { try { layer.env.disconnect(); } catch { /* ignore */ } }
    };
    active.add(voice);
    return voice;
  }

  /**
   * Schedule a fretted note (MIDI pitch) at an absolute context time.
   * options: string, fret, articulation, fromMidi, variation, legatoOut, lowpassHz
   */
  function triggerNote(midi, when, durationSec, velocity = 1, options = {}) {
    if (disposed) return [];
    const cfg = PRESET_CONFIG[currentPreset];
    const vel = clamp(Number.isFinite(Number(velocity)) ? Number(velocity) : 1, 0.05, 1);
    const opts = options || {};
    const layers = [];
    layers.push(scheduleLayer(midi, when, durationSec, 1.0, vel, opts));
    if (cfg.subOctave > 0 && midi - 12 >= 26) {
      const subOpts = { ...opts, lowpassHz: 260 };
      if (Number.isFinite(Number(opts.fromMidi))) subOpts.fromMidi = Number(opts.fromMidi) - 12;
      layers.push(scheduleLayer(midi - 12, when, durationSec, cfg.subOctave, vel, subOpts));
    }
    lastTrigger = layers.map((v) => v.sourceInfo).filter(Boolean);
    return layers;
  }

  function preview(midi, durationSec = 0.55, options = {}) {
    const opts = { ...(options || {}) };
    const vel = Number.isFinite(Number(opts.velocity)) ? Number(opts.velocity) : 0.82;
    return triggerNote(midi, ctx.currentTime + 0.005, durationSec, vel, opts);
  }

  /** Fade out and stop every currently sounding voice (used by Stop / reschedule). */
  function allNotesOff(fade = 0.03) {
    const now = ctx.currentTime;
    for (const voice of Array.from(active)) {
      for (const layer of voice.layers) {
        try {
          if (typeof layer.env.gain.cancelAndHoldAtTime === 'function') {
            layer.env.gain.cancelAndHoldAtTime(now);
          } else {
            layer.env.gain.cancelScheduledValues(now);
          }
          layer.env.gain.linearRampToValueAtTime(0, now + fade);
          layer.src.stop(now + fade + 0.02);
        } catch { /* already stopped */ }
      }
    }
    active.clear();
  }

  function setParams(nextPreset, nextParams, immediate = false) {
    applyPresetParams(nextPreset || currentPreset, nextParams || currentParams, immediate);
  }

  function dispose() {
    disposed = true;
    allNotesOff(0.01);
    try { master.disconnect(); } catch { /* ignore */ }
  }

  applyPresetParams(currentPreset, currentParams, true);

  return {
    ctx, noteBus, preGain, shaper: shaper1, shaper2, cab: toneLp, toneLp, cabConvolver,
    delay, delayWet, reverbWet, master, compressor, compressorMakeup: compMakeup,
    triggerNote, preview, allNotesOff, setParams, dispose,
    get preset() { return currentPreset; },
    get params() { return currentParams; },
    get engine() { return currentEngine; },
    get activeCount() { return active.size; },
    get lastTrigger() { return lastTrigger; },
    get sampleVoiceCount() { return sampleVoiceCount; },
    get proceduralVoiceCount() { return proceduralVoiceCount; },
  };
}

// ---------------------------------------------------------------------------
// Metronome click
// ---------------------------------------------------------------------------

export function scheduleClick(ctx, time, accent, destination, volume = 1) {
  const osc = ctx.createOscillator();
  const env = ctx.createGain();
  osc.type = 'triangle';
  const f0 = accent ? 1760 : 1175;
  const f1 = accent ? 1245 : 830;
  osc.frequency.setValueAtTime(f0, time);
  osc.frequency.exponentialRampToValueAtTime(f1, time + 0.03);
  env.gain.setValueAtTime(0.0001, time);
  env.gain.exponentialRampToValueAtTime((accent ? 0.55 : 0.34) * volume, time + 0.002);
  env.gain.exponentialRampToValueAtTime(0.0001, time + 0.06);
  osc.connect(env);
  env.connect(destination);
  osc.start(time);
  osc.stop(time + 0.09);
  return { osc, env };
}

// ---------------------------------------------------------------------------
// Offline render (for WAV export)
// ---------------------------------------------------------------------------

/**
 * Render a riff to stereo PCM channels using an OfflineAudioContext.
 * Returns { channels: [Float32Array, Float32Array], sampleRate, durationSec, timeline }.
 */
export async function renderRiffOffline(riff, options = {}) {
  const OfflineCtor = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!OfflineCtor) throw new Error('OfflineAudioContext is not available in this browser');
  const sampleRate = options.sampleRate || 44100;
  const tempo = Number(riff.tempo) || 120;
  const timeline = buildTimeline(riff.steps, {
    tempo, speed: 1, swing: riff.swing || 0, timeSignature: riff.timeSignature || '4/4',
  });
  const leadIn = 0.06;
  const tail = options.tail ?? 2.4;
  const maxSeconds = 300;
  const durationSec = Math.min(maxSeconds, leadIn + timeline.totalSec + tail);
  const frameCount = Math.ceil(durationSec * sampleRate);
  const octx = new OfflineCtor(2, frameCount, sampleRate);
  const sound = { ...(riff.sound || {}) };
  const engine = normalizeEngine(sound.engine);
  if (engine === 'sample') {
    // Decode the bank before scheduling; if loading fails the amp chain falls
    // back to the procedural pluck note-by-note instead of staying silent.
    await preloadSamplesForPreset(octx, sound.preset || 'clean', options.sampleLoadOptions || {});
  }
  const delayTime = clamp((60 / tempo) * 0.75, 0.1, 0.9);
  const amp = createAmpChain(octx, sound.preset || 'clean', sound, { destination: octx.destination, delayTime, engine });
  const plan = buildPerformancePlan(timeline);
  for (let i = 0; i < timeline.events.length; i++) {
    const ev = timeline.events[i];
    const notesPlan = plan[i]?.notes || [];
    if (ev.isRest || notesPlan.length === 0) continue;
    const when = leadIn + ev.startSec;
    for (const n of notesPlan) {
      amp.triggerNote(n.midi, when, ev.durationSec, n.velocity, {
        string: n.string, fret: n.fret, articulation: n.articulation, fromMidi: n.fromMidi,
        variation: n.variation, legatoOut: n.legatoOut,
      });
    }
  }
  const rendered = await octx.startRendering();
  const channels = [new Float32Array(rendered.length), new Float32Array(rendered.length)];
  rendered.copyFromChannel(channels[0], 0);
  if (rendered.numberOfChannels > 1) rendered.copyFromChannel(channels[1], 1);
  else channels[1].set(channels[0]);

  // Guard against clipping without changing intended dynamics.
  let peak = 0;
  for (const ch of channels) for (let i = 0; i < ch.length; i++) { const a = Math.abs(ch[i]); if (a > peak) peak = a; }
  if (peak > 0.985) {
    const scale = 0.98 / peak;
    for (const ch of channels) for (let i = 0; i < ch.length; i++) ch[i] *= scale;
  }
  return {
    channels, sampleRate, durationSec, timeline, peak, engine,
    sampleVoices: amp.sampleVoiceCount,
    proceduralVoices: amp.proceduralVoiceCount,
  };
}

export function audioBufferToChannels(buffer) {
  const channels = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = new Float32Array(buffer.length);
    buffer.copyFromChannel(data, c);
    channels.push(data);
  }
  return channels;
}
