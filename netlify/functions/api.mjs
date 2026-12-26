// Netlify Function (v2) providing the same /api JSON API as server.js,
// backed by Netlify Blobs so riffs persist across deploys and instances.
import crypto from 'node:crypto';
import { getStore } from '@netlify/blobs';

const PRESETS = ['clean', 'overdrive', 'distortion', 'bass'];
const ENGINES = ['procedural', 'sample'];
const TIME_SIGNATURES = ['4/4', '3/4', '6/8'];
const ALLOWED_DURATIONS = [0.25, 0.5, 1, 2];
const ARTICULATIONS = ['normal', 'palmMute', 'hammerOn', 'pullOff', 'slide'];
const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const SCALES = ['major', 'naturalMinor', 'harmonicMinor', 'majorPentatonic', 'minorPentatonic', 'blues', 'dorian', 'mixolydian'];
const CHORDS = ['none', 'major', 'minor'];

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const unit = (v, fallback = 0.5) => {
  const n = Number(v);
  return Number.isFinite(n) ? clamp(n, 0, 1) : fallback;
};

/** Keep this in sync with sanitizeRiff() in server.js. */
function sanitizeRiff(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const name = (typeof input.name === 'string' ? input.name.trim() : '').slice(0, 80) || 'Untitled Riff';
  const style = (typeof input.style === 'string' ? input.style.trim() : '').slice(0, 40) || 'Original';
  const description = (typeof input.description === 'string' ? input.description : '').slice(0, 400);
  const tempoRaw = Number(input.tempo);
  const tempo = Number.isFinite(tempoRaw) ? clamp(Math.round(tempoRaw), 40, 240) : 120;
  const timeSignature = TIME_SIGNATURES.includes(input.timeSignature) ? input.timeSignature : '4/4';
  const swingRaw = Number(input.swing);
  const swing = Number.isFinite(swingRaw) ? clamp(Math.round(swingRaw), 0, 100) : 0;

  const keyIn = input.key && typeof input.key === 'object' ? input.key : {};
  const key = {
    root: NOTES.includes(keyIn.root) ? keyIn.root : 'E',
    scale: SCALES.includes(keyIn.scale) ? keyIn.scale : 'minorPentatonic',
    chord: CHORDS.includes(keyIn.chord) ? keyIn.chord : 'none',
    restrict: Boolean(keyIn.restrict),
    highlight: keyIn.highlight !== false,
  };

  const soundIn = input.sound && typeof input.sound === 'object' ? input.sound : {};
  const sound = {
    preset: PRESETS.includes(soundIn.preset) ? soundIn.preset : 'clean',
    engine: ENGINES.includes(soundIn.engine) ? soundIn.engine : 'procedural',
    gain: unit(soundIn.gain, 0.75),
    distortion: unit(soundIn.distortion, 0.3),
    tone: unit(soundIn.tone, 0.65),
    reverb: unit(soundIn.reverb, 0.2),
    delay: unit(soundIn.delay, 0.1),
    sustain: unit(soundIn.sustain, 0.55),
  };

  const stepsIn = Array.isArray(input.steps) ? input.steps.slice(0, 512) : [];
  const steps = [];
  for (const raw of stepsIn) {
    if (!raw || typeof raw !== 'object') continue;
    const dur = Number(raw.duration);
    let duration = ALLOWED_DURATIONS.reduce((best, d) => (Math.abs(d - dur) < Math.abs(best - dur) ? d : best), 0.25);
    const notes = [];
    const seenStrings = new Set();
    if (Array.isArray(raw.notes)) {
      for (const n of raw.notes.slice(0, 6)) {
        if (!n || typeof n !== 'object') continue;
        const string = Number(n.string);
        const fret = Number(n.fret);
        if (!Number.isInteger(string) || string < 1 || string > 6) continue;
        if (!Number.isInteger(fret) || fret < 0 || fret > 24) continue;
        if (seenStrings.has(string)) continue;
        seenStrings.add(string);
        const note = { string, fret };
        const velRaw = Number(n.velocity);
        if (Number.isFinite(velRaw) && n.velocity !== null && n.velocity !== undefined) {
          note.velocity = Math.round(clamp(velRaw, 0.05, 1) * 100) / 100;
        }
        if (ARTICULATIONS.includes(n.articulation) && n.articulation !== 'normal') {
          note.articulation = n.articulation;
        }
        notes.push(note);
      }
    }
    notes.sort((a, b) => a.string - b.string);
    steps.push({ duration, notes });
  }
  if (steps.length === 0) return null;

  let defaultDuration = Number(input.defaultDuration);
  if (!ALLOWED_DURATIONS.includes(defaultDuration)) defaultDuration = 0.5;

  return { name, style, description, tempo, timeSignature, swing, key, sound, defaultDuration, steps };
}

const MAX_BODY = 1024 * 1024;
const STORE_NAME = 'guitar-riff-studio';
const KEY = 'riffs';

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readRiffs(store) {
  const data = await store.get(KEY, { type: 'json' });
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.riffs)) return data.riffs;
  return [];
}

async function writeRiffs(store, riffs) {
  await store.setJSON(KEY, { version: 1, riffs });
}

async function resetIfCorrupt(store) {
  try {
    const raw = await store.get(KEY);
    if (raw && typeof raw === 'string') JSON.parse(raw);
  } catch {
    await writeRiffs(store, []);
  }
}

async function readBody(req) {
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY) throw httpError(413, 'Payload too large');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, 'Invalid JSON');
  }
}

async function list(store) {
  const riffs = await readRiffs(store);
  return riffs
    .slice()
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

async function create(store, input) {
  const clean = sanitizeRiff(input);
  if (!clean) throw httpError(400, 'Invalid riff data');
  const riffs = await readRiffs(store);
  const id =
    typeof input.id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(input.id)
      ? input.id
      : crypto.randomUUID();
  if (riffs.some((r) => r.id === id)) throw httpError(409, 'A riff with that id already exists');
  const now = new Date().toISOString();
  const record = { id, ...clean, createdAt: now, updatedAt: now };
  riffs.push(record);
  await writeRiffs(store, riffs);
  return record;
}

async function update(store, id, input) {
  const clean = sanitizeRiff(input);
  if (!clean) throw httpError(400, 'Invalid riff data');
  const riffs = await readRiffs(store);
  const idx = riffs.findIndex((r) => r.id === id);
  if (idx === -1) throw httpError(404, 'Riff not found');
  const existing = riffs[idx];
  const record = {
    ...existing,
    ...clean,
    id,
    createdAt: existing.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  riffs[idx] = record;
  await writeRiffs(store, riffs);
  return record;
}

async function remove(store, id) {
  const riffs = await readRiffs(store);
  const idx = riffs.findIndex((r) => r.id === id);
  if (idx === -1) return false;
  riffs.splice(idx, 1);
  await writeRiffs(store, riffs);
  return true;
}

export default async (req) => {
  try {
    await Promise.resolve();
    const store = getStore({ name: STORE_NAME, consistency: 'strong' });
    await resetIfCorrupt(store);

    const url = new URL(req.url);
    let pathname = url.pathname;
    const apiIdx = pathname.indexOf('/api/');
    if (apiIdx !== -1) pathname = pathname.slice(apiIdx);
    else if (pathname.endsWith('/api')) pathname = '/api';
    const parts = pathname.split('/').filter(Boolean); // ['api','riffs',id?]
    const method = req.method || 'GET';

    if (parts[1] === 'health' && method === 'GET') {
      const riffs = await readRiffs(store);
      return json(200, { ok: true, name: 'Guitar Riff Studio', riffs: riffs.length, storage: 'netlify-blobs' });
    }
    if (parts[1] !== 'riffs') return json(404, { error: 'Not found' });
    const id = parts[2] ? decodeURIComponent(parts[2]) : null;

    if (method === 'GET' && !id) {
      return json(200, { riffs: await list(store) });
    }
    if (method === 'GET' && id) {
      const riffs = await readRiffs(store);
      const riff = riffs.find((r) => r.id === id) || null;
      return riff ? json(200, riff) : json(404, { error: 'Riff not found' });
    }
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      return json(201, await create(store, body));
    }
    if (method === 'PUT' && id) {
      const body = await readBody(req);
      return json(200, await update(store, id, body));
    }
    if (method === 'DELETE' && id) {
      const removed = await remove(store, id);
      if (!removed) return json(404, { error: 'Riff not found' });
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }
    return json(405, { error: 'Method not allowed' });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[api]', err);
    return json(status, { error: err.message || 'Server error' });
  }
};

export const config = {
  path: '/api/*',
};
