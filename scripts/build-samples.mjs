#!/usr/bin/env node
// Build Guitar Riff Studio's compact CC0 sample bank.
//
// Sources (all CC0-1.0 public domain, raw recordings downloaded at build time):
//   Guitar: FreePats "Electric Guitar FSBS (direct)" by Roberto (freepats project)
//           https://github.com/freepats/electric-guitar-FSBS-direct  (raw DI, bridge pickup)
//   Bass:   Karoryfer "Growlybass" by Karoryfer Lecolds
//           https://github.com/sfzinstruments/karoryfer.growlybass  (direct, both pickups, `f` layer)
//
// Pipeline per sample:
//   decode PCM WAV (16/24/32-bit or float) -> mono -> trim leading silence / keep
//   a fixed musical length -> remove DC -> resample to 44.1 kHz (windowed sinc)
//   -> fade tail -> peak-normalise -> measure tuning via autocorrelation
//   -> encode 16-bit mono 44.1 kHz WAV + write public/samples/manifest.json.
//
// Usage:
//   node scripts/build-samples.mjs                 # download raw files into cache, build public/samples
//   node scripts/build-samples.mjs --raw /path     # reuse/download raw WAV/flac cache in /path
//
// The processed assets in public/samples/ are committed, so the app itself
// never needs this script or network access. Raw source files are not committed.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'samples');
const rawArgIdx = process.argv.indexOf('--raw');
const RAW_DIR = rawArgIdx >= 0 && process.argv[rawArgIdx + 1]
  ? path.resolve(process.argv[rawArgIdx + 1])
  : '/tmp/grs-sample-raw';

const OUT_RATE = 44100;
const TARGET_PEAK = 0.9;
const GUITAR_SECONDS = 2.0;
const BASS_SECONDS = 1.8;
const GUITAR_FADE = 0.35;
const BASS_FADE = 0.3;
const MAX_SHIFT = 7; // semitones away from the nearest sampled root before falling back to the synth

const GUITAR_REPO = 'https://raw.githubusercontent.com/freepats/electric-guitar-FSBS-direct/main/';
const BASS_REPO = 'https://raw.githubusercontent.com/sfzinstruments/karoryfer.growlybass/master/';
const GUITAR_BASE = GUITAR_REPO + 'samples/bridge/';
const BASS_BASE = BASS_REPO + 'sustain/';

// Selected guitar roots: 15 of the 18 roots of the source bank, each with
// 2 round robins. Dropping C2 (below the app's E2 fretboard), F2 and A#5 keeps
// adjacent roots at most 5 semitones apart, so every note in the app's E2–E6
// range is at most 3 semitones from a sampled root while keeping the bank small.
// `source` is the file prefix from the upstream SFZ; `midi` is the sounding root.
const GUITAR_ROOTS = [
  { midi: 40, name: 'E2', source: 'E2_s1' },
  { midi: 45, name: 'A2', source: 'A2_s2' },
  { midi: 48, name: 'C3', source: 'C3_s2' },
  { midi: 50, name: 'D3', source: 'D3_s3' },
  { midi: 52, name: 'E3', source: 'E3_s3' },
  { midi: 55, name: 'G3', source: 'G3_s4' },
  { midi: 59, name: 'B3', source: 'B3_s5' },
  { midi: 61, name: 'C#4', source: 'C#4_s5' },
  { midi: 64, name: 'E4', source: 'E4_s6' },
  { midi: 67, name: 'G4', source: 'G4_s6' },
  { midi: 71, name: 'B4', source: 'B4_s6' },
  { midi: 74, name: 'D5', source: 'D5_s6' },
  { midi: 77, name: 'F5', source: 'F5_s6' },
  { midi: 80, name: 'G#5', source: 'G#5_s6' },
  { midi: 85, name: 'C#6', source: 'C#6_s6' },
];

// Growlybass sustain roots. The upstream file names / SFZ labels count the
// octave one higher than scientific pitch (their `e2` recording is the bass's
// open low E sounding E1 = 41 Hz; `c4` sounds C3 = 131 Hz). The MIDI roots
// below are the verified sounding pitches; the build measures and records any
// remaining per-sample tuning offset in cents so playback can compensate.
const BASS_ROOTS = [
  { midi: 25, name: 'C#1', source: 'db2' },
  { midi: 28, name: 'E1', source: 'e2' },
  { midi: 30, name: 'F#1', source: 'gb2' },
  { midi: 33, name: 'A1', source: 'a2' },
  { midi: 36, name: 'C2', source: 'c3' },
  { midi: 39, name: 'D#2', source: 'eb3' },
  { midi: 42, name: 'F#2', source: 'gb3' },
  { midi: 45, name: 'A2', source: 'a3' },
  { midi: 48, name: 'C3', source: 'c4' },
  { midi: 51, name: 'D#3', source: 'eb4' },
  { midi: 54, name: 'F#3', source: 'gb4' },
  { midi: 57, name: 'A3', source: 'a4' },
  { midi: 60, name: 'C4', source: 'c5' },
  { midi: 63, name: 'D#4', source: 'eb5' },
];

const roundRobins = (sourcePrefix, encoded) => encoded
  ? [1, 2].map((rr) => ({ rr, name: `${sourcePrefix}_${String(rr).padStart(2, '0')}.wav` }))
  : [1, 2].map((rr) => ({ rr, name: `${sourcePrefix}_f_rr${rr}.wav` }));

const BANKS = [
  {
    id: 'guitar',
    label: 'Electric guitar — bridge pickup, direct',
    sourceLabel: 'FreePats Electric Guitar FSBS (direct)',
    sourceUrl: 'https://github.com/freepats/electric-guitar-FSBS-direct',
    license: 'CC0-1.0',
    gain: 1.0,
    maxShiftSemitones: MAX_SHIFT,
    maxSeconds: GUITAR_SECONDS,
    fadeSeconds: GUITAR_FADE,
    baseUrl: GUITAR_BASE,
    roots: GUITAR_ROOTS,
    licenseFile: 'LICENSE.txt',
    readmeFile: 'README.txt',
    docs: [
      { sourceUrl: GUITAR_REPO + 'LICENSE.txt', rawName: 'guitar__LICENSE.txt', outName: 'LICENSE.txt' },
      { sourceUrl: GUITAR_REPO + 'README.txt', rawName: 'guitar__README.txt', outName: 'README.txt' },
    ],
    makeFiles: (root) => roundRobins(root.source, true).map(({ rr, name }) => ({
      rr, url: GUITAR_BASE + encodeURIComponent(name), rawName: `guitar__${name}`,
    })),
  },
  {
    id: 'bass',
    label: 'Electric bass — finger, direct',
    sourceLabel: 'Karoryfer Growlybass (Squier Jazz Bass)',
    sourceUrl: 'https://github.com/sfzinstruments/karoryfer.growlybass',
    license: 'CC0-1.0',
    gain: 1.0,
    maxShiftSemitones: MAX_SHIFT,
    maxSeconds: BASS_SECONDS,
    fadeSeconds: BASS_FADE,
    baseUrl: BASS_BASE,
    roots: BASS_ROOTS,
    licenseFile: 'LICENSE.txt',
    readmeFile: 'README.txt',
    docs: [
      { sourceUrl: BASS_REPO + 'LICENSE', rawName: 'bass__LICENSE', outName: 'LICENSE.txt' },
      { sourceUrl: BASS_REPO + 'readme.txt', rawName: 'bass__readme.txt', outName: 'README.txt' },
    ],
    makeFiles: (root) => roundRobins(root.source, false).map(({ rr, name }) => ({
      rr, url: BASS_BASE + name, rawName: `bass__${name}`,
    })),
  },
];

const midiToFreq = (midi) => 440 * 2 ** ((midi - 69) / 12);

function readWav(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a RIFF/WAVE file');
  let off = 12;
  let fmt = null;
  let dataOff = -1;
  let dataLen = 0;
  while (off + 8 <= bytes.length) {
    const id = tag(off);
    const size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = {
        format: dv.getUint16(body, true),
        channels: dv.getUint16(body + 2, true),
        sampleRate: dv.getUint32(body + 4, true),
        blockAlign: dv.getUint16(body + 12, true),
        bits: dv.getUint16(body + 14, true),
      };
      // WAVE_FORMAT_EXTENSIBLE: the real format tag is the first two bytes of the subformat GUID.
      if (fmt.format === 0xfffe) fmt.format = dv.getUint16(body + 24, true);
    } else if (id === 'data') {
      dataOff = body;
      dataLen = Math.min(size, bytes.length - body);
      break;
    }
    off = body + size + (size % 2);
  }
  if (!fmt || dataOff < 0) throw new Error('Missing fmt/data chunk');
  const { format, channels, sampleRate, blockAlign, bits } = fmt;
  const bytesPerSample = bits / 8;
  if (channels < 1) throw new Error('No channels');
  const frames = Math.floor(dataLen / blockAlign);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const p = dataOff + i * blockAlign + c * bytesPerSample;
      let v = 0;
      if (format === 1) {
        if (bits === 16) v = dv.getInt16(p, true) / 32768;
        else if (bits === 24) {
          const x = dv.getUint8(p) | (dv.getUint8(p + 1) << 8) | (dv.getUint8(p + 2) << 16);
          v = (x & 0x800000 ? x - 0x1000000 : x) / 8388608;
        } else if (bits === 32) v = dv.getInt32(p, true) / 2147483648;
        else if (bits === 8) v = (dv.getUint8(p) - 128) / 128;
        else throw new Error(`Unsupported PCM bit depth ${bits}`);
      } else if (format === 3 && bits === 32) v = dv.getFloat32(p, true);
      else throw new Error(`Unsupported WAV format ${format} (${bits}-bit)`);
      sum += v;
    }
    out[i] = sum / channels;
  }
  return { samples: out, sampleRate };
}

function rmsRange(x, a, b) {
  const lo = Math.max(0, a);
  const hi = Math.min(x.length, b);
  let s = 0;
  for (let i = lo; i < hi; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, hi - lo));
}

function findOnset(x, sr) {
  const win = Math.max(1, Math.round(sr * 0.003));
  let peakRms = 0;
  for (let i = 0; i + win <= x.length; i += win) {
    const r = rmsRange(x, i, i + win);
    if (r > peakRms) peakRms = r;
  }
  const threshold = peakRms * 0.035;
  let onset = 0;
  for (let i = 0; i + win <= x.length; i += win) {
    if (rmsRange(x, i, i + win) > threshold) { onset = i; break; }
  }
  // Keep 3 ms of attack before the threshold crossing without clipping a transient at t=0.
  return Math.max(0, onset - Math.round(sr * 0.003));
}

function windowedSincResample(x, inRate, outRate) {
  if (inRate === outRate) return x;
  const ratio = inRate / outRate;
  const outLen = Math.max(1, Math.round((x.length * outRate) / inRate));
  const out = new Float32Array(outLen);
  const cutoff = Math.min(1, outRate / inRate) * 0.955;
  const halfTaps = 12; // 24-tap Hann-windowed sinc
  const norm = cutoff;
  for (let i = 0; i < outLen; i++) {
    const t = i * ratio;
    const center = Math.floor(t);
    let acc = 0;
    const lo = center - halfTaps + 1;
    const hi = center + halfTaps;
    for (let j = lo; j <= hi; j++) {
      if (j < 0 || j >= x.length) continue;
      const u = t - j;
      let w = 1;
      const winArg = u / halfTaps;
      if (Math.abs(winArg) >= 1) continue;
      w = 0.5 + 0.5 * Math.cos(Math.PI * winArg);
      const sincArg = Math.PI * cutoff * u;
      const kern = (Math.abs(sincArg) < 1e-9 ? 1 : Math.sin(sincArg) / sincArg) * w;
      acc += x[j] * kern;
    }
    out[i] = acc * norm;
  }
  return out;
}

function processSamples(raw, sampleRate, { maxSeconds, fadeSeconds }) {
  const sr = sampleRate;
  const onset = findOnset(raw, sr);
  const maxLen = Math.round(maxSeconds * sr);
  const end = Math.min(raw.length, onset + maxLen);
  let x = raw.slice(onset, end);
  // Remove DC offset.
  let mean = 0;
  for (let i = 0; i < x.length; i++) mean += x[i];
  mean /= x.length || 1;
  for (let i = 0; i < x.length; i++) x[i] -= mean;

  x = windowedSincResample(x, sr, OUT_RATE);

  // If the sample starts loud (no pre-roll), add a tiny click-free fade-in.
  if (Math.abs(x[0]) > 0.03) {
    const fadeIn = Math.min(x.length, Math.round(OUT_RATE * 0.0012));
    for (let i = 0; i < fadeIn; i++) x[i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeIn);
  }
  // Smooth raised-cosine fade-out so the trimmed tail never clicks. The gain
  // starts at 1 at the beginning of the fade region and reaches 0 at the last
  // sample.
  const fadeLen = Math.min(x.length, Math.round(fadeSeconds * OUT_RATE));
  const fadeStart = x.length - fadeLen;
  for (let i = 0; i < fadeLen; i++) {
    const u = fadeLen > 1 ? i / (fadeLen - 1) : 1;
    x[fadeStart + i] *= 0.5 + 0.5 * Math.cos(Math.PI * u);
  }

  let peak = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; }
  if (peak > 1e-9) {
    const scale = TARGET_PEAK / peak;
    for (let i = 0; i < x.length; i++) x[i] *= scale;
  }
  return x;
}

/**
 * Estimate the fundamental near `expectedHz` via normalised autocorrelation
 * over a long window (0.55 s) so low bass notes have plenty of cycles.
 * Returns { freq, cents, score }. The caller verifies the score is high and
 * the deviation is musically plausible (a bad read fails the build).
 */
function measureTuning(x, expectedHz) {
  const sr = OUT_RATE;
  const begin = Math.min(x.length - 4096, Math.round(0.12 * sr));
  const avail = x.length - begin;
  const minPeriod = sr / (expectedHz * 1.06);
  const maxPeriod = sr / (expectedHz * 0.94);
  const winLen = Math.min(avail - Math.ceil(maxPeriod) - 2, Math.round(Math.max(0.55, 10 / expectedHz) * sr));
  if (winLen < 2048) throw new Error('Sample too short to tune');
  const score = (lag) => {
    let s = 0; let e1 = 0; let e2 = 0;
    const n = winLen - lag;
    for (let i = 0; i < n; i++) {
      const a = x[begin + i];
      const b = x[begin + i + lag];
      s += a * b; e1 += a * a; e2 += b * b;
    }
    return s / Math.sqrt(e1 * e2 || 1);
  };
  const lagLo = Math.max(2, Math.floor(minPeriod));
  const lagHi = Math.ceil(maxPeriod);
  let best = lagLo; let bestScore = -Infinity;
  for (let lag = lagLo; lag <= lagHi; lag++) {
    const sc = score(lag);
    if (sc > bestScore) { bestScore = sc; best = lag; }
  }
  const y0 = score(best - 1);
  const y1 = score(best);
  const y2 = score(best + 1);
  const denom = y0 - 2 * y1 + y2;
  const refined = best + (Math.abs(denom) > 1e-12 ? (0.5 * (y0 - y2)) / denom : 0);
  const freq = sr / refined;
  return {
    freq,
    cents: 1200 * Math.log2(freq / expectedHz),
    score: bestScore,
    periodSamples: refined,
  };
}

function encodeWavMono16(x, sampleRate) {
  const dataSize = x.length * 2;
  const out = Buffer.alloc(44 + dataSize);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < x.length; i++) {
    const s = Math.max(-1, Math.min(1, x[i]));
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s < 0 ? s * 32768 : s * 32767))), 44 + i * 2);
  }
  return out;
}

async function ensureRaw(file, url) {
  try {
    const stat = await fs.stat(file);
    if (stat.size > 1000) return;
  } catch { /* download below */ }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(file, buf);
}

async function main() {
  await fs.mkdir(RAW_DIR, { recursive: true });
  const manifest = {
    version: 1,
    generatedBy: 'scripts/build-samples.mjs',
    sampleRate: OUT_RATE,
    bits: 16,
    channels: 1,
    description: 'Compact CC0 recordings used by the optional sample-based instrument engine. Direct (unprocessed) recordings meant to feed the existing amp chain.',
    banks: {},
  };
  let totalBytes = 0;
  for (const bank of BANKS) {
    const bankDir = path.join(OUT_DIR, bank.id);
    await fs.mkdir(bankDir, { recursive: true });
    // Remove stale WAVs from earlier builds so renamed roots do not linger.
    for (const entry of await fs.readdir(bankDir)) {
      if (entry.toLowerCase().endsWith('.wav')) await fs.unlink(path.join(bankDir, entry));
    }
    // Fetch/copy upstream license + readme verbatim next to the samples.
    for (const doc of bank.docs) {
      const rawDoc = path.join(RAW_DIR, doc.rawName);
      await ensureRaw(rawDoc, doc.sourceUrl);
      await fs.copyFile(rawDoc, path.join(bankDir, doc.outName));
    }
    const bankOut = {
      label: bank.label,
      source: bank.sourceLabel,
      sourceUrl: bank.sourceUrl,
      license: bank.license,
      licenseFile: `${bank.id}/${bank.licenseFile}`,
      readmeFile: `${bank.id}/${bank.readmeFile}`,
      gain: bank.gain,
      maxShiftSemitones: bank.maxShiftSemitones,
      notes: [],
    };
    for (const root of bank.roots) {
      const files = bank.makeFiles(root);
      const noteOut = {
        midi: root.midi,
        name: root.name,
        tuningCents: 0,
        samples: [],
      };
      const centsList = [];
      for (const f of files) {
        const rawPath = path.join(RAW_DIR, f.rawName);
        await ensureRaw(rawPath, f.url);
        const bytes = await fs.readFile(rawPath);
        const { samples, sampleRate } = readWav(bytes);
        const processed = processSamples(samples, sampleRate, bank);
        const expectedHz = midiToFreq(root.midi);
        const tune = measureTuning(processed, expectedHz);
        // Fail loudly on an octave/harmonic misread instead of baking a wrong root.
        if (tune.score < 0.85 || Math.abs(tune.cents) > 45) {
          throw new Error(`${f.rawName}: suspicious tuning read ${tune.freq.toFixed(2)} Hz (${tune.cents.toFixed(1)}c, score ${tune.score.toFixed(2)}) for MIDI ${root.midi}`);
        }
        const cents = tune.cents;
        centsList.push(cents);
        const rel = `${bank.id}/${bank.id === 'guitar' ? 'g' : 'b'}${root.midi}_rr${f.rr}.wav`;
        const outPath = path.join(OUT_DIR, rel);
        const outBytes = encodeWavMono16(processed, OUT_RATE);
        await fs.writeFile(outPath, outBytes);
        totalBytes += outBytes.length;
        const peak = processed.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
        const rms = Math.sqrt(processed.reduce((s, v) => s + v * v, 0) / processed.length);
        noteOut.samples.push({
          file: rel,
          roundRobin: f.rr,
          durationSec: +(processed.length / OUT_RATE).toFixed(4),
          peak: +peak.toFixed(4),
          rms: +rms.toFixed(4),
          tuningCents: +cents.toFixed(2),
          tuningScore: +tune.score.toFixed(3),
          measuredHz: +tune.freq.toFixed(2),
        });
        console.log(`${rel.padEnd(24)} ${(processed.length / OUT_RATE).toFixed(2)}s  ${(outBytes.length / 1024).toFixed(0)} KB  ${tune.freq.toFixed(2)} Hz (${tune.cents >= 0 ? '+' : ''}${tune.cents.toFixed(1)}c)`);
      }
      noteOut.tuningCents = +(centsList.reduce((a, b) => a + b, 0) / centsList.length).toFixed(2);
      bankOut.notes.push(noteOut);
    }
    bankOut.notes.sort((a, b) => a.midi - b.midi);
    manifest.banks[bank.id] = bankOut;
  }
  await fs.writeFile(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`\nWrote ${Object.values(manifest.banks).reduce((n, b) => n + b.notes.reduce((m, note) => m + note.samples.length, 0), 0)} samples, ${(totalBytes / 1048576).toFixed(2)} MB PCM + manifest.json -> ${path.relative(ROOT, OUT_DIR)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
