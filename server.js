// Guitar Riff Studio - zero-dependency Node.js HTTP server + JSON riff storage.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.wav': 'audio/wav',
};

const PRESETS = ['clean', 'overdrive', 'distortion', 'bass'];
const ENGINES = ['procedural', 'sample'];
const TIME_SIGNATURES = ['4/4', '3/4', '6/8'];
const ALLOWED_DURATIONS = [0.25, 0.5, 1, 2];
const ARTICULATIONS = ['normal', 'palmMute', 'hammerOn', 'pullOff', 'slide'];
const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const SCALES = ['major', 'naturalMinor', 'harmonicMinor', 'majorPentatonic', 'minorPentatonic', 'blues', 'dorian', 'mixolydian'];
const CHORDS = ['none', 'major', 'minor'];
const MAX_BODY = 1024 * 1024;

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const unit = (v, fallback = 0.5) => {
  const n = Number(v);
  return Number.isFinite(n) ? clamp(n, 0, 1) : fallback;
};

/** Validate and normalise a riff document coming from a client. Returns null when unusable. */
export function sanitizeRiff(input) {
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
    // Snap to the nearest supported note length so playback and tab rendering stay sane.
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

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/** JSON file backed storage. Data lives in a single human-readable JSON file. */
export class RiffStore {
  constructor(dataFile) {
    this.dataFile = dataFile;
    this.writeChain = Promise.resolve();
  }

  async readAll() {
    try {
      const text = await fsp.readFile(this.dataFile, 'utf8');
      if (!text.trim()) return [];
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.riffs)) return parsed.riffs;
      return [];
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      if (err instanceof SyntaxError) {
        // Keep a copy of the unreadable file rather than silently destroying data.
        const backup = `${this.dataFile}.corrupt-${Date.now()}`;
        try { await fsp.rename(this.dataFile, backup); } catch { /* ignore */ }
        console.error(`[storage] Corrupt riff file moved to ${backup}`);
        return [];
      }
      throw err;
    }
  }

  async writeAll(riffs) {
    const run = async () => {
      await fsp.mkdir(path.dirname(this.dataFile), { recursive: true });
      const tmp = `${this.dataFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify({ version: 1, riffs }, null, 2) + '\n', 'utf8');
      await fsp.rename(tmp, this.dataFile);
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => {});
    return next;
  }

  async list() {
    const riffs = await this.readAll();
    return riffs.slice().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  async get(id) {
    const riffs = await this.readAll();
    return riffs.find((r) => r.id === id) || null;
  }

  async create(input) {
    const clean = sanitizeRiff(input);
    if (!clean) throw Object.assign(new Error('Invalid riff data'), { status: 400 });
    const riffs = await this.readAll();
    let id = typeof input.id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(input.id) ? input.id : crypto.randomUUID();
    if (riffs.some((r) => r.id === id)) {
      throw Object.assign(new Error('A riff with that id already exists'), { status: 409 });
    }
    const now = new Date().toISOString();
    const record = { id, ...clean, createdAt: now, updatedAt: now };
    riffs.push(record);
    await this.writeAll(riffs);
    return record;
  }

  async update(id, input) {
    const clean = sanitizeRiff(input);
    if (!clean) throw Object.assign(new Error('Invalid riff data'), { status: 400 });
    const riffs = await this.readAll();
    const idx = riffs.findIndex((r) => r.id === id);
    if (idx === -1) throw Object.assign(new Error('Riff not found'), { status: 404 });
    const existing = riffs[idx];
    const record = { ...existing, ...clean, id, createdAt: existing.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
    riffs[idx] = record;
    await this.writeAll(riffs);
    return record;
  }

  async remove(id) {
    const riffs = await this.readAll();
    const idx = riffs.findIndex((r) => r.id === id);
    if (idx === -1) return false;
    riffs.splice(idx, 1);
    await this.writeAll(riffs);
    return true;
  }
}

/** Create the HTTP server (not yet listening). */
export function createRiffServer(options = {}) {
  const publicDir = path.resolve(options.publicDir || path.join(__dirname, 'public'));
  const dataFile = path.resolve(options.dataFile || process.env.RIFFS_FILE || path.join(__dirname, 'data', 'riffs.json'));
  const store = new RiffStore(dataFile);

  async function handleApi(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean); // ['api','riffs',id?]
    const method = req.method || 'GET';
    if (parts[1] === 'health' && method === 'GET') {
      const riffs = await store.readAll();
      return sendJson(res, 200, { ok: true, name: 'Guitar Riff Studio', riffs: riffs.length, storage: dataFile });
    }
    if (parts[1] !== 'riffs') return sendJson(res, 404, { error: 'Not found' });
    const id = parts[2] ? decodeURIComponent(parts[2]) : null;

    if (method === 'GET' && !id) {
      return sendJson(res, 200, { riffs: await store.list() });
    }
    if (method === 'GET' && id) {
      const riff = await store.get(id);
      return riff ? sendJson(res, 200, riff) : sendJson(res, 404, { error: 'Riff not found' });
    }
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      const record = await store.create(body);
      return sendJson(res, 201, record);
    }
    if (method === 'PUT' && id) {
      const body = await readBody(req);
      const record = await store.update(id, body);
      return sendJson(res, 200, record);
    }
    if (method === 'DELETE' && id) {
      const removed = await store.remove(id);
      if (!removed) return sendJson(res, 404, { error: 'Riff not found' });
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      return res.end();
    }
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  async function handleStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      return res.end('Method not allowed');
    }
    let rel;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400);
      return res.end('Bad request');
    }
    if (rel === '/' || rel === '') rel = '/index.html';
    if (rel.includes('\0')) {
      res.writeHead(400);
      return res.end('Bad request');
    }
    const filePath = path.resolve(publicDir, '.' + rel);
    if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) {
      // Unknown non-asset paths fall back to the single page app shell.
      if (!path.extname(rel)) {
        return serveFile(req, res, path.join(publicDir, 'index.html'));
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    return serveFile(req, res, filePath, stat);
  }

  async function serveFile(req, res, filePath, knownStat) {
    const stat = knownStat || (await fsp.stat(filePath));
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' || ext === '.webmanifest' ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    };
    if (path.basename(filePath) === 'sw.js') headers['Service-Worker-Allowed'] = '/';
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        await handleStatic(req, res, url);
      }
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error('[server]', err);
      if (!res.headersSent) sendJson(res, status, { error: err.message || 'Server error' });
      else res.end();
    }
  });
  server.store = store;
  server.dataFile = dataFile;
  server.publicDir = publicDir;
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const server = createRiffServer();
  server.listen(port, host, () => {
    console.log(`Guitar Riff Studio running at http://localhost:${port}`);
    console.log(`Riff storage: ${server.dataFile}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
