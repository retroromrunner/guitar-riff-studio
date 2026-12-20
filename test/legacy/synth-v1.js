// Guitar / bass synthesis engine built on the Web Audio API.
// Sound sources are extended Karplus-Strong plucked-string buffers; tone, drive,
// cabinet filtering, delay and convolution reverb are produced with Web Audio nodes.
import { midiToFreq, STRING_OPEN } from '../../public/js/theory.js';
import { buildTimeline } from '../../public/js/timeline.js';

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

/** Amplifier / pickup voicings for the four instruments. */
export const PRESET_CONFIG = {
  clean: {
    label: 'Clean Electric',
    blurb: 'Sparkling single-coil clean with a springy top end.',
    defaults: { gain: 0.78, distortion: 0.12, tone: 0.68, reverb: 0.22, delay: 0.12, sustain: 0.55 },
    gmProgram: 27, // GM Electric Guitar (clean)
    preGain: (d) => 0.9 + 1.6 * d,
    curveK: (d) => 0.45 + 2.4 * d,
    bias: () => 0,
    postGain: 0.9,
    master: 1.7,
    inputHp: 62,
    lowShelfGain: 2.0, lowShelfFreq: 110,
    mid1Gain: 0.5, mid1Freq: 900, midQ: 0.8,
    mid2Gain: 0.0, mid2Freq: 2600, midQ: 1.0,
    cabFactor: 1.05, cabQ: 0.7, maxCutoff: 11500,
    highShelfRange: 10, highShelfFreq: 3200,
    reverbWet: 0.62, reverbSec: 2.2, reverbDecay: 3.0,
    delayWet: 0.5, delayFeedback: 0.3,
    release: 0.07, subOctave: 0,
    pluck: { loopS: 0.3, exciteCutoff: 4200, pickPos: 0.21, t60Min: 0.45, t60Max: 7.5, pickNoise: 0.16 },
  },
  overdrive: {
    label: 'Overdrive',
    blurb: 'Warm tube-style breakup with a singing midrange.',
    defaults: { gain: 0.78, distortion: 0.55, tone: 0.6, reverb: 0.18, delay: 0.12, sustain: 0.6 },
    gmProgram: 29, // GM Electric Guitar (overdriven)
    preGain: (d) => 1.0 + 14 * Math.pow(d, 1.3),
    curveK: (d) => 1.1 + 2.8 * d,
    bias: (d) => 0.04 + 0.05 * d,
    postGain: 0.58,
    master: 0.72,
    inputHp: 88,
    lowShelfGain: 1.5, lowShelfFreq: 110,
    mid1Gain: 4.5, mid1Freq: 850, midQ: 0.9,
    mid2Gain: 1.5, mid2Freq: 2600, midQ: 1.1,
    cabFactor: 0.8, cabQ: 0.75, maxCutoff: 8000,
    highShelfRange: 9, highShelfFreq: 3000,
    reverbWet: 0.58, reverbSec: 1.9, reverbDecay: 3.2,
    delayWet: 0.5, delayFeedback: 0.36,
    release: 0.055, subOctave: 0,
    pluck: { loopS: 0.26, exciteCutoff: 5200, pickPos: 0.18, t60Min: 0.4, t60Max: 6.5, pickNoise: 0.22 },
  },
  distortion: {
    label: 'Distortion',
    blurb: 'Saturated high-gain stack with a tight, scooped cabinet.',
    defaults: { gain: 0.82, distortion: 0.78, tone: 0.58, reverb: 0.12, delay: 0.08, sustain: 0.62 },
    gmProgram: 30, // GM Electric Guitar (distortion)
    preGain: (d) => 1.0 + 30 * Math.pow(d, 1.5),
    curveK: (d) => 2.2 + 3.6 * d,
    bias: (d) => 0.07 + 0.08 * d,
    postGain: 0.6,
    master: 0.72,
    inputHp: 110,
    lowShelfGain: -1.5, lowShelfFreq: 120,
    mid1Gain: -2.5, mid1Freq: 700, midQ: 0.8,
    mid2Gain: 3.0, mid2Freq: 2600, midQ: 1.2,
    cabFactor: 0.66, cabQ: 0.8, maxCutoff: 6800,
    highShelfRange: 8, highShelfFreq: 3200,
    reverbWet: 0.5, reverbSec: 1.7, reverbDecay: 3.4,
    delayWet: 0.45, delayFeedback: 0.4,
    release: 0.04, subOctave: 0,
    pluck: { loopS: 0.22, exciteCutoff: 6200, pickPos: 0.14, t60Min: 0.35, t60Max: 5.5, pickNoise: 0.3 },
  },
  bass: {
    label: 'Bass Guitar',
    blurb: 'Round electric bass with a warm sub-octave weight.',
    defaults: { gain: 0.82, distortion: 0.2, tone: 0.55, reverb: 0.04, delay: 0.0, sustain: 0.65 },
    gmProgram: 33, // GM Electric Bass (finger)
    preGain: (d) => 0.9 + 5.0 * d,
    curveK: (d) => 0.6 + 2.6 * d,
    bias: (d) => 0.03 * d,
    postGain: 0.88,
    master: 0.72,
    inputHp: 30,
    lowShelfGain: 4.5, lowShelfFreq: 95,
    mid1Gain: -1.0, mid1Freq: 520, midQ: 0.7,
    mid2Gain: 1.5, mid2Freq: 1300, midQ: 0.9,
    cabFactor: 0.62, cabQ: 0.65, maxCutoff: 5200,
    highShelfRange: 7, highShelfFreq: 2400,
    reverbWet: 0.3, reverbSec: 1.4, reverbDecay: 3.6,
    delayWet: 0.4, delayFeedback: 0.28,
    release: 0.075, subOctave: 0.4,
    pluck: { loopS: 0.42, exciteCutoff: 1500, pickPos: 0.28, t60Min: 0.55, t60Max: 8.5, pickNoise: 0.1 },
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
  // Tone sweeps the cabinet low-pass from a dark, muffled ~1 kHz up to the cab ceiling.
  const cutoff = Math.min(cfg.maxCutoff, (650 + 9400 * Math.pow(tone, 1.5)) * cfg.cabFactor);
  return {
    preset: key,
    curveK: cfg.curveK(dist),
    bias: cfg.bias(dist),
    postGain: cfg.postGain,
    inputHp: cfg.inputHp,
    preGain: cfg.preGain(dist),
    lowShelfGain: cfg.lowShelfGain + (key === 'clean' ? 0 : 0),
    lowShelfFreq: cfg.lowShelfFreq,
    mid1Gain: cfg.mid1Gain, mid1Freq: cfg.mid1Freq, midQ: cfg.midQ,
    mid2Gain: cfg.mid2Gain, mid2Freq: cfg.mid2Freq,
    cabCutoff: cutoff, cabQ: cfg.cabQ,
    highShelfGain: (tone - 0.5) * cfg.highShelfRange, highShelfFreq: cfg.highShelfFreq,
    reverbWet: reverb * cfg.reverbWet,
    delayWet: delay * cfg.delayWet,
    delayFeedback: cfg.delayFeedback + delay * 0.12,
    master: cfg.master * Math.pow(gain, 1.4),
  };
}

// ---------------------------------------------------------------------------
// Plucked string (extended Karplus-Strong) rendered into mono sample buffers
// ---------------------------------------------------------------------------

const PLUCK_CACHE = new Map();
const PLUCK_CACHE_LIMIT = 96;

/**
 * Generate one plucked string note. Returns { samples, playbackRate, durationSec, freq }.
 * playbackRate corrects the integer delay-line length so the sounding pitch is exact.
 */
export function generatePluck(sampleRate, midi, options = {}) {
  const presetKey = PRESET_CONFIG[options.preset] ? options.preset : 'clean';
  const cfg = PRESET_CONFIG[presetKey];
  const sustain = clamp01(options.sustain ?? cfg.defaults.sustain);
  const cacheKey = `${sampleRate}|${midi}|${presetKey}|${sustain.toFixed(2)}`;
  const cached = PLUCK_CACHE.get(cacheKey);
  if (cached) {
    PLUCK_CACHE.delete(cacheKey);
    PLUCK_CACHE.set(cacheKey, cached);
    return cached;
  }

  const sr = sampleRate;
  const freq = midiToFreq(midi);
  const p = cfg.pluck;
  const rng = mulberry32((Math.round(midi) * 2654435761 + presetKey.length * 97) >>> 0);
  const t60 = p.t60Min + (p.t60Max - p.t60Min) * Math.pow(sustain, 1.35);
  const maxSec = 9.5;
  const durSec = Math.min(t60 * 1.08 + 0.05, maxSec);

  // Delay line length: effective loop delay is N + loopS samples.
  const loopS = p.loopS;
  const N = Math.max(4, Math.floor(sr / freq - loopS));
  const actualFreq = sr / (N + loopS);
  const playbackRate = freq / actualFreq;

  // Excitation: low-passed noise, comb-filtered for pick position, DC removed.
  const noise = new Float32Array(N);
  const alpha = 1 - Math.exp((-2 * Math.PI * p.exciteCutoff) / sr);
  let lp = 0;
  for (let i = 0; i < N; i++) {
    const white = rng() * 2 - 1;
    lp += alpha * (white - lp);
    noise[i] = lp;
  }
  const pickOffset = Math.max(1, Math.round(N * p.pickPos));
  const ring = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    ring[i] = noise[i] - 0.82 * noise[(i - pickOffset + N) % N];
  }
  let mean = 0;
  for (let i = 0; i < N; i++) mean += ring[i];
  mean /= N;
  let peak = 0;
  for (let i = 0; i < N; i++) {
    ring[i] -= mean;
    const a = Math.abs(ring[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1e-9) {
    const scale = 0.88 / peak;
    for (let i = 0; i < N; i++) ring[i] *= scale;
  }

  const len = Math.min(Math.ceil(durSec * sr), Math.ceil(maxSec * sr));
  const out = new Float32Array(len);
  const decayPerLoop = Math.pow(10, (-3 * (N + loopS)) / (t60 * sr));
  let idx = 0;
  let prevCur = 0;
  for (let n = 0; n < len; n++) {
    const cur = ring[idx];
    out[n] = cur;
    const filt = (1 - loopS) * cur + loopS * prevCur;
    prevCur = cur;
    ring[idx] = filt * decayPerLoop;
    idx++;
    if (idx >= N) idx = 0;
  }

  // Short high-passed pick transient for attack definition.
  const pickLen = Math.min(len, Math.floor(sr * 0.012));
  const pickEnv = Math.max(1, sr * 0.0022);
  let prevNoise = 0;
  for (let i = 0; i < pickLen; i++) {
    const w = rng() * 2 - 1;
    const hp = w - prevNoise;
    prevNoise = w;
    out[i] += hp * Math.exp(-i / pickEnv) * p.pickNoise;
  }

  // Fade the tail to avoid a click at the end of the buffer.
  const fade = Math.min(len, Math.floor(sr * 0.02));
  for (let i = 0; i < fade; i++) {
    out[len - 1 - i] *= i / fade;
  }

  const result = { samples: out, playbackRate, durationSec: len / sr, freq, requestedFreq: freq, sampleRate: sr, t60 };
  PLUCK_CACHE.set(cacheKey, result);
  if (PLUCK_CACHE.size > PLUCK_CACHE_LIMIT) {
    PLUCK_CACHE.delete(PLUCK_CACHE.keys().next().value);
  }
  return result;
}

export function clearPluckCache() {
  PLUCK_CACHE.clear();
}

// ---------------------------------------------------------------------------
// Procedural reverb impulse response
// ---------------------------------------------------------------------------

export function buildReverbImpulse(sampleRate, seconds = 2.0, decay = 3.2) {
  const sr = sampleRate;
  const preDelay = Math.floor(sr * 0.012);
  const len = Math.floor(sr * seconds);
  const rng = mulberry32(0x51f15e);
  const channels = [];
  for (let ch = 0; ch < 2; ch++) {
    const data = new Float32Array(len);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const env = Math.pow(1 - t, decay);
      const white = rng() * 2 - 1;
      lp += 0.38 * (white - lp);
      data[i] = (white * 0.25 + lp * 0.75) * env;
    }
    // A few early reflections give the space some shape.
    const early = [0.011, 0.019, 0.031, 0.047, 0.063];
    for (let k = 0; k < early.length; k++) {
      const pos = preDelay + Math.floor((early[k] + ch * 0.0017) * sr);
      if (pos < len) data[pos] += (k % 2 === 0 ? 1 : -1) * 0.35 * Math.pow(0.62, k);
    }
    // Normalise energy so the wet level is predictable.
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

const AUDIO_BUFFER_CACHE = new WeakMap();

function getPluckBuffer(ctx, midi, preset, sustain) {
  let perCtx = AUDIO_BUFFER_CACHE.get(ctx);
  if (!perCtx) { perCtx = new Map(); AUDIO_BUFFER_CACHE.set(ctx, perCtx); }
  const key = `${midi}|${preset}|${sustain.toFixed(2)}`;
  if (perCtx.has(key)) return perCtx.get(key);
  const generated = generatePluck(ctx.sampleRate, midi, { preset, sustain });
  const buffer = ctx.createBuffer(1, generated.samples.length, ctx.sampleRate);
  buffer.copyToChannel(generated.samples, 0);
  const entry = { buffer, playbackRate: generated.playbackRate };
  if (perCtx.size > 160) perCtx.delete(perCtx.keys().next().value);
  perCtx.set(key, entry);
  return entry;
}

// ---------------------------------------------------------------------------
// Amplifier + effects chain
// ---------------------------------------------------------------------------

function makeDistortionCurve(k, bias) {
  const n = 4096;
  const curve = new Float32Array(n);
  const norm = Math.tanh(k * (1 + bias)) - Math.tanh(k * bias) || 1;
  const biasTanh = Math.tanh(k * bias);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = (Math.tanh(k * (x + bias)) - biasTanh) / norm;
  }
  return curve;
}

/**
 * Build the full amp + FX signal chain on any BaseAudioContext (live or offline).
 */
export function createAmpChain(ctx, preset = 'clean', params = {}, options = {}) {
  const destination = options.destination || ctx.destination;
  const initialPreset = PRESET_CONFIG[preset] ? preset : 'clean';
  let currentPreset = initialPreset;
  let currentParams = { ...PRESET_CONFIG[initialPreset].defaults, ...params };

  const noteBus = ctx.createGain();
  const preHP = ctx.createBiquadFilter();
  preHP.type = 'highpass';
  preHP.Q.value = 0.7;
  const preGain = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  try { shaper.oversample = '4x'; } catch { /* ignore */ }
  const postGain = ctx.createGain();
  const dcBlock = ctx.createBiquadFilter();
  dcBlock.type = 'highpass'; dcBlock.frequency.value = 28; dcBlock.Q.value = 0.7;
  const lowShelf = ctx.createBiquadFilter(); lowShelf.type = 'lowshelf';
  const mid1 = ctx.createBiquadFilter(); mid1.type = 'peaking';
  const mid2 = ctx.createBiquadFilter(); mid2.type = 'peaking';
  const cab = ctx.createBiquadFilter(); cab.type = 'lowpass';
  const highShelf = ctx.createBiquadFilter(); highShelf.type = 'highshelf';

  noteBus.connect(preHP);
  preHP.connect(preGain);
  preGain.connect(shaper);
  shaper.connect(postGain);
  postGain.connect(dcBlock);
  dcBlock.connect(lowShelf);
  lowShelf.connect(mid1);
  mid1.connect(mid2);
  mid2.connect(cab);
  cab.connect(highShelf);

  // Parallel FX returns.
  const mix = ctx.createGain();
  const dryGain = ctx.createGain();
  highShelf.connect(dryGain);
  dryGain.connect(mix);

  const delaySend = ctx.createGain();
  const delay = ctx.createDelay(1.5);
  const delayFeedback = ctx.createGain();
  const delayTone = ctx.createBiquadFilter();
  delayTone.type = 'lowpass'; delayTone.frequency.value = 3200; delayTone.Q.value = 0.5;
  const delayWet = ctx.createGain();
  highShelf.connect(delaySend);
  delaySend.connect(delay);
  delay.connect(delayTone);
  delayTone.connect(delayFeedback);
  delayFeedback.connect(delay);
  delayTone.connect(delayWet);
  delayWet.connect(mix);

  const reverbSend = ctx.createGain();
  const convolver = ctx.createConvolver();
  const reverbWet = ctx.createGain();
  highShelf.connect(reverbSend);
  reverbSend.connect(convolver);
  convolver.connect(reverbWet);
  reverbWet.connect(mix);

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -14;
  compressor.knee.value = 20;
  compressor.ratio.value = 4;
  compressor.attack.value = 0.004;
  compressor.release.value = 0.18;
  const master = ctx.createGain();
  mix.connect(compressor);
  compressor.connect(master);
  master.connect(destination);

  const active = new Set();
  let lastCurveKey = '';
  let disposed = false;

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
    const merged = { ...cfg.defaults, ...(nextParams || {}) };
    const s = ampSettings(key, merged);
    const tc = immediate ? 0.0001 : 0.02;
    set(preHP.frequency, s.inputHp, tc);
    set(preGain.gain, s.preGain, tc);
    set(postGain.gain, s.postGain, tc);
    set(lowShelf.frequency, s.lowShelfFreq, tc);
    set(lowShelf.gain, s.lowShelfGain, tc);
    set(mid1.frequency, s.mid1Freq, tc);
    set(mid1.Q, s.midQ, tc);
    set(mid1.gain, s.mid1Gain, tc);
    set(mid2.frequency, s.mid2Freq, tc);
    set(mid2.Q, 1.0, tc);
    set(mid2.gain, s.mid2Gain, tc);
    set(cab.frequency, s.cabCutoff, tc);
    set(cab.Q, s.cabQ, tc);
    set(highShelf.frequency, s.highShelfFreq, tc);
    set(highShelf.gain, s.highShelfGain, tc);
    set(dryGain.gain, 1.0, tc);
    set(delayWet.gain, s.delayWet, tc);
    set(delayFeedback.gain, Math.min(0.72, s.delayFeedback), tc);
    const delayTime = options.delayTime || 0.36;
    set(delay.delayTime, clamp(delayTime, 0.05, 1.4), tc);
    set(reverbWet.gain, s.reverbWet, tc);
    set(master.gain, s.master, tc);
    const curveKey = `${key}|${s.curveK.toFixed(3)}|${s.bias.toFixed(3)}`;
    if (curveKey !== lastCurveKey) {
      shaper.curve = makeDistortionCurve(s.curveK, s.bias);
      lastCurveKey = curveKey;
    }
    if (immediate || !convolver.buffer) {
      convolver.buffer = getReverbBuffer(ctx, cfg.reverbSec, cfg.reverbDecay);
    }
    currentPreset = key;
    currentParams = merged;
  }

  function scheduleLayer(midi, when, durationSec, layerGain, velocity) {
    const cfg = PRESET_CONFIG[currentPreset];
    const sustain = clamp01(currentParams.sustain);
    const entry = getPluckBuffer(ctx, midi, currentPreset, sustain);
    const src = ctx.createBufferSource();
    src.buffer = entry.buffer;
    src.playbackRate.value = entry.playbackRate;
    const env = ctx.createGain();
    const start = Math.max(0, when);
    const dur = Math.max(0.02, durationSec);
    const release = cfg.release;
    const level = layerGain * velocity;
    env.gain.setValueAtTime(0, start);
    env.gain.linearRampToValueAtTime(level, start + 0.003);
    env.gain.setValueAtTime(level, start + Math.max(0.003, dur));
    env.gain.linearRampToValueAtTime(0, start + Math.max(0.003, dur) + release);
    src.connect(env);
    env.connect(noteBus);
    const voice = { src, env, layers: [{ src, env }], stopped: false };
    const stopAt = start + Math.max(0.003, dur) + release + 0.03;
    try { src.start(start); src.stop(stopAt); } catch { /* ignore */ }
    src.onended = () => {
      active.delete(voice);
      try { env.disconnect(); } catch { /* ignore */ }
    };
    active.add(voice);
    return voice;
  }

  /** Schedule a fretted note (MIDI pitch) at an absolute context time. */
  function triggerNote(midi, when, durationSec, velocity = 1) {
    if (disposed) return;
    const layers = [];
    const cfg = PRESET_CONFIG[currentPreset];
    layers.push(scheduleLayer(midi, when, durationSec, 1.0, velocity));
    if (cfg.subOctave > 0 && midi - 12 >= 26) {
      layers.push(scheduleLayer(midi - 12, when, durationSec, cfg.subOctave, velocity));
    }
    return layers;
  }

  function preview(midi, durationSec = 0.55) {
    return triggerNote(midi, ctx.currentTime + 0.005, durationSec, 1.0);
  }

  /** Fade out and stop every currently sounding voice (used by Stop / reschedule). */
  function allNotesOff(fade = 0.03) {
    const now = ctx.currentTime;
    for (const voice of Array.from(active)) {
      for (const layer of voice.layers) {
        try {
          // Hold the current scheduled level, then fade out quickly to avoid a click.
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
    ctx, noteBus, preGain, shaper, cab, delay, delayWet, reverbWet, master, compressor,
    triggerNote, preview, allNotesOff, setParams, dispose,
    get preset() { return currentPreset; },
    get params() { return currentParams; },
    get activeCount() { return active.size; },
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
  const delayTime = clamp((60 / tempo) * 0.75, 0.1, 0.9);
  const amp = createAmpChain(octx, sound.preset || 'clean', sound, { destination: octx.destination, delayTime });
  for (const ev of timeline.events) {
    if (ev.isRest) continue;
    const when = leadIn + ev.startSec;
    for (const n of ev.notes) {
      amp.triggerNote(STRING_OPEN[n.string] + n.fret, when, ev.durationSec, 1);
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
  return { channels, sampleRate, durationSec, timeline, peak };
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
