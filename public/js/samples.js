// Optional sample-based instrument source for Guitar Riff Studio.
//
// The sample engine replaces only the plucked-string excitation: decoded CC0
// recordings (see public/samples/ATTRIBUTION.md) are fed into the same amp /
// cabinet / FX chain as the procedural synthesizer. Playback chooses the
// nearest sampled root, alternates round-robin takes by variation index, and
// compensates the per-sample measured tuning offset. Notes farther than
// `maxShiftSemitones` from every sampled root (or every note when a bank is
// unavailable) transparently fall back to the procedural synth.
import { midiToFreq } from './theory.js';

export const ENGINES = ['procedural', 'sample'];
export const DEFAULT_ENGINE = 'procedural';
const MAX_SHIFT_FALLBACK = 7;

/** Normalise a sound.engine value ('sample' or 'procedural'). */
export function normalizeEngine(value) {
  return value === 'sample' ? 'sample' : 'procedural';
}

/** Which recorded bank backs a preset. Guitars share the direct guitar bank. */
export function bankForPreset(preset) {
  return preset === 'bass' ? 'bass' : 'guitar';
}

const MANIFEST_URL = new URL('../samples/manifest.json', import.meta.url).href;
const SAMPLE_BASE_URL = new URL('../samples/', import.meta.url).href;

let manifestPromise = null;

/**
 * Fetch the sample manifest once. Pass { forceReload, fetch, manifestUrl }
 * to override behaviour (mainly useful for tests).
 */
export function loadSampleManifest(options = {}) {
  if (manifestPromise && !options.forceReload) return manifestPromise;
  const fetchImpl = options.fetch || globalThis.fetch;
  const url = options.manifestUrl || MANIFEST_URL;
  const p = (async () => {
    const res = await fetchImpl(url);
    if (!res || !res.ok) throw new Error(`Sample manifest HTTP ${res ? res.status : 'error'}`);
    const json = await res.json();
    if (!json || typeof json !== 'object' || !json.banks) throw new Error('Sample manifest is missing banks');
    return json;
  })();
  manifestPromise = p;
  p.catch(() => { if (manifestPromise === p) manifestPromise = null; });
  return p;
}

/** Deterministic small level / tuning jitter so repeated notes stay alive. */
function variationJitter(midi, variation) {
  let h = (Math.imul(Math.round(midi) + 17, 2654435761) ^ Math.imul(variation + 1, 0x9e3779b1)) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 0x85ebca6b) >>> 0; h ^= h >>> 13;
  const u = (h >>> 8) / 0xffffff;
  return { gain: 0.975 + 0.05 * u, detuneCents: (u - 0.5) * 4 };
}

/**
 * Choose a sample take for a MIDI note from a manifest or decoded bank.
 * Returns null when the note is out of sampled coverage (nearest root is more
 * than maxShiftSemitones away), which tells the engine to use the synth fallback.
 */
export function chooseSample(bank, midi, options = {}) {
  if (!bank || !Array.isArray(bank.notes) || !bank.notes.length) return null;
  const target = Number(midi);
  if (!Number.isFinite(target)) return null;
  const maxShift = Number.isFinite(Number(bank.maxShiftSemitones))
    ? Number(bank.maxShiftSemitones) : MAX_SHIFT_FALLBACK;
  let best = null;
  for (const note of bank.notes) {
    if (!note || !Number.isFinite(Number(note.midi)) || !Array.isArray(note.samples) || !note.samples.length) continue;
    const dist = Math.abs(target - note.midi);
    if (dist > maxShift + 1e-9) continue;
    // Nearest root wins; on a tie prefer the lower root (a small upward shift).
    if (!best || dist < best.dist - 1e-9 || (Math.abs(dist - best.dist) <= 1e-9 && note.midi < best.note.midi)) {
      best = { note, dist };
    }
  }
  if (!best) return null;
  const samples = best.note.samples;
  const variation = Math.abs(Math.floor(Number(options.variation) || 0));
  const rrIndex = Number.isInteger(options.roundRobin)
    ? ((options.roundRobin % samples.length) + samples.length) % samples.length
    : variation % samples.length;
  const sample = samples[rrIndex] || samples[0];
  const rootMidi = Number(best.note.midi);
  const semitones = target - rootMidi;
  // A positive tuningCents means the recording is sharp, so lower its rate.
  const tuningCents = Number(sample.tuningCents) || 0;
  const jitter = variationJitter(target, variation);
  const totalCents = semitones * 100 - tuningCents + jitter.detuneCents;
  return {
    rootMidi,
    rootName: best.note.name,
    semitones,
    sample,
    sampleIndex: rrIndex,
    roundRobin: sample.roundRobin ?? rrIndex + 1,
    tuningCents,
    detuneCents: jitter.detuneCents,
    playbackRate: 2 ** (totalCents / 1200),
    gain: jitter.gain,
    freq: midiToFreq(target),
    rootFreq: midiToFreq(rootMidi),
  };
}

// Decoded AudioBuffers are per-BaseAudioContext (live AudioContext or each
// OfflineAudioContext), so cache the decoded bank in a WeakMap keyed by context.
const DECODED_BANKS = new WeakMap(); // ctx -> Map(bankId -> { status, promise, bank })

function decodeAudio(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (buf) => { if (!settled) { settled = true; resolve(buf); } };
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    try {
      const ret = ctx.decodeAudioData(arrayBuffer, ok, fail);
      if (ret && typeof ret.then === 'function') ret.then(ok, fail);
    } catch (err) { fail(err); }
  });
}

/** Synchronously fetch an already-decoded bank for a context (or null). */
export function getDecodedBank(ctx, bankId) {
  const perCtx = DECODED_BANKS.get(ctx);
  const record = perCtx?.get(bankId === 'bass' ? 'bass' : 'guitar');
  return record && record.status === 'ready' ? record.bank : null;
}

/**
 * Fetch + decode every sample of a bank for a context. Resolves to the decoded
 * bank (same shape as the manifest bank, with AudioBuffers attached) or null if
 * the manifest/bank could not be loaded. Individual failed files are dropped so
 * those roots fall back to the synth rather than silencing the instrument.
 */
export async function preloadSampleBank(ctx, bankId, options = {}) {
  if (!ctx || typeof ctx.decodeAudioData !== 'function') return null;
  const id = bankId === 'bass' ? 'bass' : 'guitar';
  let perCtx = DECODED_BANKS.get(ctx);
  if (!perCtx) { perCtx = new Map(); DECODED_BANKS.set(ctx, perCtx); }
  const existing = perCtx.get(id);
  if (existing && existing.status !== 'error') return existing.promise;

  const fetchImpl = options.fetch || globalThis.fetch;
  const sampleBase = options.sampleBaseUrl || SAMPLE_BASE_URL;
  const record = { status: 'loading', promise: null, bank: null, error: null };
  record.promise = (async () => {
    try {
      const manifest = await loadSampleManifest(options);
      const manifestBank = manifest.banks[id];
      if (!manifestBank) throw new Error(`Unknown sample bank "${id}"`);
      const wanted = [];
      for (const note of manifestBank.notes || []) {
        for (const s of note.samples || []) wanted.push({ note, s });
      }
      if (!wanted.length) throw new Error(`Sample bank "${id}" has no samples`);
      const decoded = new Array(wanted.length);
      const failed = [];
      await Promise.all(wanted.map(async ({ note, s }, idx) => {
        try {
          const url = new URL(s.file, sampleBase).href;
          const res = await fetchImpl(url);
          if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 'error'}`);
          const arr = await res.arrayBuffer();
          const buffer = await decodeAudio(ctx, arr);
          decoded[idx] = { note, sample: { ...s, buffer, rootMidi: note.midi, rootName: note.name } };
        } catch (err) {
          failed.push(`${s.file}: ${err?.message || err}`);
        }
      }));
      const noteMap = new Map();
      for (const entry of decoded) {
        if (!entry || !entry.sample.buffer) continue;
        const key = entry.note.midi;
        if (!noteMap.has(key)) {
          noteMap.set(key, { midi: entry.note.midi, name: entry.note.name, tuningCents: entry.note.tuningCents, samples: [] });
        }
        noteMap.get(key).samples.push(entry.sample);
      }
      const notes = Array.from(noteMap.values())
        .map((n) => ({ ...n, samples: n.samples.sort((a, b) => (a.roundRobin || 0) - (b.roundRobin || 0)) }))
        .filter((n) => n.samples.length)
        .sort((a, b) => a.midi - b.midi);
      if (!notes.length) throw new Error(`All samples failed to decode (${failed.slice(0, 3).join('; ')})`);
      const bank = {
        ...manifestBank,
        id,
        notes,
        gain: Number(manifestBank.gain) || 1,
        maxShiftSemitones: Number.isFinite(Number(manifestBank.maxShiftSemitones))
          ? Number(manifestBank.maxShiftSemitones) : MAX_SHIFT_FALLBACK,
        failed,
        totalSamples: wanted.length,
        loadedSamples: notes.reduce((sum, n) => sum + n.samples.length, 0),
      };
      if (failed.length) console.warn(`Sample bank "${id}": ${failed.length} file(s) failed, using synth fallback for those notes`, failed);
      record.bank = bank;
      record.status = 'ready';
      return bank;
    } catch (err) {
      record.bank = null;
      record.status = 'error';
      record.error = err;
      console.warn(`Sample bank "${id}" unavailable — using procedural synth fallback:`, err?.message || err);
      return null;
    }
  })();
  perCtx.set(id, record);
  return record.promise;
}

/** Preload the bank needed by a preset. */
export function preloadSamplesForPreset(ctx, preset, options = {}) {
  return preloadSampleBank(ctx, bankForPreset(preset), options);
}

/**
 * Synchronous lookup used by the audio scheduler for one note.
 * Returns a sample selection with a decoded AudioBuffer, or null.
 */
export function getSampleForNote(ctx, preset, midi, options = {}) {
  const bank = getDecodedBank(ctx, bankForPreset(preset));
  if (!bank) return null;
  const chosen = chooseSample(bank, midi, options);
  if (!chosen || !chosen.sample || !chosen.sample.buffer) return null;
  chosen.bank = bank;
  return chosen;
}
