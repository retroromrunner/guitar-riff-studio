// End-to-end browser tests for Guitar Riff Studio.
//
// Playwright is used ONLY as test tooling (it is not an app dependency). Point
// PLAYWRIGHT_MODULE at a Playwright install, e.g.:
//   PLAYWRIGHT_MODULE=/tmp/grs-test/node_modules/playwright/index.mjs npm run test:e2e
// The script starts its own server with a temporary data file, exercises the app
// in headless Chromium (real Web Audio + OfflineAudioContext + service worker),
// writes screenshots to /tmp/grs-artifacts and exits non-zero on any failure.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ARTIFACTS = process.env.GRS_ARTIFACTS || '/tmp/grs-artifacts';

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
  console.error('Playwright not found. Install it outside the app, e.g.:');
  console.error('  mkdir -p /tmp/grs-test && cd /tmp/grs-test && npm init -y && npm i playwright && npx playwright install chromium');
  console.error('  PLAYWRIGHT_MODULE=/tmp/grs-test/node_modules/playwright/index.mjs npm run test:e2e');
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Tiny test harness
// ---------------------------------------------------------------------------
const results = [];
let currentName = '';
async function step(name, fn) {
  currentName = name;
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`✔ ${name} (${Date.now() - started} ms)`);
  } catch (err) {
    results.push({ name, ok: false, error: err });
    console.error(`✖ ${name} (${Date.now() - started} ms)\n    ${String(err?.stack || err).split('\n').slice(0, 4).join('\n    ')}`);
  }
}
function check(cond, message) { if (!cond) throw new Error(message || 'Assertion failed'); }
function near(actual, expected, tolerance, label) {
  check(Math.abs(actual - expected) <= tolerance, `${label || 'value'}: expected ${expected} ± ${tolerance}, got ${actual}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Server lifecycle (separate process so restart persistence is exercised for real)
// ---------------------------------------------------------------------------
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grs-e2e-'));
const dataFile = path.join(tmpDir, 'data', 'riffs.json');
const port = 4700 + Math.floor(Math.random() * 200);
const base = `http://127.0.0.1:${port}`;
let serverProc = null;

async function startServer() {
  serverProc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', RIFFS_FILE: dataFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await sleep(75);
  }
  throw new Error('Server did not start in time');
}
async function stopServer() {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  await new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.kill('SIGTERM');
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 2500);
  });
}
async function apiRiffs() {
  const r = await fetch(`${base}/api/riffs`);
  return (await r.json()).riffs;
}

// ---------------------------------------------------------------------------
// Page-side analysis helpers (injected before every navigation)
// ---------------------------------------------------------------------------
function installAnalyzers() {
  function fftPower(x, start, N) {
    const re = new Float64Array(N); const im = new Float64Array(N);
    for (let i = 0; i < N; i++) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)); re[i] = (x[start + i] || 0) * w; }
    for (let i = 1, j = 0; i < N; i++) { let bit = N >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let len = 2; len <= N; len <<= 1) {
      const ang = -2 * Math.PI / len; const wr = Math.cos(ang); const wi = Math.sin(ang);
      for (let i = 0; i < N; i += len) {
        let cwr = 1; let cwi = 0;
        for (let j = 0; j < len / 2; j++) {
          const ur = re[i + j]; const ui = im[i + j];
          const vr = re[i + j + len / 2] * cwr - im[i + j + len / 2] * cwi;
          const vi = re[i + j + len / 2] * cwi + im[i + j + len / 2] * cwr;
          re[i + j] = ur + vr; im[i + j] = ui + vi; re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi;
          const nwr = cwr * wr - cwi * wi; cwi = cwr * wi + cwi * wr; cwr = nwr;
        }
      }
    }
    const P = new Float64Array(N / 2);
    for (let k = 0; k < N / 2; k++) P[k] = re[k] * re[k] + im[k] * im[k];
    return P;
  }
  function detectPitch(samples, sr, f0) {
    const begin = Math.round((0.06 + 0.03) * sr);
    const len = Math.min(12288, samples.length - begin - Math.ceil(sr / (f0 * 0.72)) - 2);
    const lagMin = Math.floor(sr / (f0 * 1.35)); const lagMax = Math.ceil(sr / (f0 * 0.72));
    const score = (lag) => {
      let s = 0; let e1 = 0; let e2 = 0; const n = len - lag;
      for (let i = 0; i < n; i++) { const a = samples[begin + i]; const b = samples[begin + i + lag]; s += a * b; e1 += a * a; e2 += b * b; }
      return s / Math.sqrt((e1 * e2) || 1);
    };
    let best = lagMin; let bs = -Infinity;
    for (let lag = lagMin; lag <= lagMax; lag++) { const sc = score(lag); if (sc > bs) { bs = sc; best = lag; } }
    const y0 = score(best - 1); const y1 = score(best); const y2 = score(best + 1);
    const denom = y0 - 2 * y1 + y2;
    const refined = best + (Math.abs(denom) > 1e-12 ? 0.5 * (y0 - y2) / denom : 0);
    return { freq: sr / refined, score: bs };
  }
  function analyze(channels, sr, f0) {
    const x = channels[0];
    let peak = 0; let sum = 0;
    for (let i = 0; i < x.length; i++) { const a = x[i]; sum += a * a; if (Math.abs(a) > peak) peak = Math.abs(a); }
    const rms = Math.sqrt(sum / x.length);
    const N = 16384; const start = Math.round((0.06 + 0.08) * sr);
    const P = fftPower(x, start, N);
    let total = 0; let centNum = 0; let fund = 0; let harm = 0; let sub = 0; let hi = 0;
    for (let k = 1; k < N / 2; k++) {
      const f = k * sr / N; const p = P[k];
      if (f < 40 || f > 12000) continue;
      total += p; centNum += f * p;
      if (f > 1500) hi += p;
      if (Math.abs(f - f0) <= 7) fund += p;
      if (Math.abs(f - f0 / 2) <= 7) sub += p;
      for (let h = 2; h <= 14; h++) if (Math.abs(f - h * f0) <= 7) { harm += p; break; }
    }
    const finite = channels.every((ch) => {
      for (let i = 0; i < ch.length; i += 97) if (!Number.isFinite(ch[i])) return false;
      return true;
    });
    // Energy in the final 0.7 s (after the note has ended) reveals reverb / delay tails.
    let tailSum = 0; let tailN = 0;
    for (let i = Math.max(0, x.length - Math.round(0.7 * sr)); i < x.length; i++) { tailSum += x[i] * x[i]; tailN++; }
    const tailRms = Math.sqrt(tailSum / Math.max(1, tailN));
    // Energy late inside a 0.6 s held note (0.44..0.56 s after the 0.06 s lead-in) reveals string sustain.
    let lateSum = 0; let lateN = 0;
    for (let i = Math.round((0.06 + 0.44) * sr); i < Math.round((0.06 + 0.56) * sr) && i < x.length; i++) { lateSum += x[i] * x[i]; lateN++; }
    const lateRms = Math.sqrt(lateSum / Math.max(1, lateN));
    return {
      rms, peak, crest: rms ? peak / rms : 0, finite, tailRms, lateRms,
      channels: channels.length, samples: x.length, sr,
      centroid: centNum / total, harmonicRatio: harm / (fund || 1e-12),
      hiRatio: hi / total, subRatio: sub / total,
      pitch: detectPitch(x, sr, f0),
    };
  }
  function onsets(x, sr) {
    const win = Math.round(0.01 * sr);
    const env = [];
    for (let i = 0; i + win < x.length; i += win) {
      let s = 0; for (let j = 0; j < win; j++) s += x[i + j] * x[i + j];
      env.push(Math.sqrt(s / win));
    }
    const emax = Math.max(...env);
    const found = []; let armed = true;
    for (let i = 1; i < env.length; i++) {
      if (armed && env[i] > 0.2 * emax && env[i] > env[i - 1] * 1.8) { found.push(+(i * win / sr).toFixed(4)); armed = false; }
      if (!armed && env[i] < 0.05 * emax) armed = true;
    }
    return { onsets: found, peakEnv: emax };
  }
  window.__A = { analyze, onsets, detectPitch };
  window.__AN_READY = true;
}

// ---------------------------------------------------------------------------
// Shared page helpers
// ---------------------------------------------------------------------------
const IGNORABLE_CONSOLE = [/net::ERR_INTERNET_DISCONNECTED/, /net::ERR_FAILED/, /Failed to load resource: net::ERR/];
let ignoreNetworkConsole = false;
const consoleErrors = [];
const pageErrors = [];
const httpErrors = [];
let dialogsSeen = [];
let allowDialogs = true;

async function hookPage(page, label = 'page') {
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (IGNORABLE_CONSOLE.some((re) => re.test(text))) {
      if (!ignoreNetworkConsole) consoleErrors.push(`[${label}] ${text}`);
      return;
    }
    consoleErrors.push(`[${label}] ${text}`);
  });
  page.on('pageerror', (err) => pageErrors.push(`[${label}] ${err.message}`));
  page.on('response', (r) => { if (r.status() >= 400) { let p = r.url(); try { p = new URL(p).pathname; } catch { /* keep */ } httpErrors.push(`[${label}] ${r.status()} ${r.request().method()} ${p}`); } });
  page.on('dialog', async (d) => {
    dialogsSeen.push(d.message());
    if (allowDialogs) await d.accept(); else await d.dismiss();
  });
}
async function waitReady(page) {
  await page.waitForFunction(() => document.body.dataset.ready === 'true', null, { timeout: 15000 });
  await page.waitForFunction(() => Boolean(window.__GRS__ && window.__GRS__.riff), null, { timeout: 10000 });
}
async function openApp(page) {
  await page.goto(base + '/', { waitUntil: 'load' });
  await waitReady(page);
  // Let the initial library refresh settle.
  await page.waitForFunction(() => window.__GRS__.state.savedRiffs !== null && document.querySelector('#lib-sync').textContent.length > 0, null, { timeout: 8000 });
}
const stateOf = (page) => page.evaluate(() => {
  const G = window.__GRS__;
  return {
    name: G.riff.name, steps: G.riff.steps.length, cursor: G.state.cursor, dirty: G.state.dirty, currentId: G.state.currentId,
    tempo: G.riff.tempo, timeSignature: G.riff.timeSignature, swing: G.riff.swing, preset: G.riff.sound.preset,
    engineState: G.engine.getState(), selectedNote: G.state.selectedNote, range: G.state.range,
    stepNotes: G.riff.steps.map((s) => ({ duration: s.duration, notes: s.notes.map((n) => `${n.string}:${n.fret}`) })),
    savedRiffs: G.state.savedRiffs.length, online: G.state.online, undo: G.state.undoStack.length, redo: G.state.redoStack.length,
  };
});
const fretSel = (string, fret) => `.fb-cell[data-string="${string}"][data-fret="${fret}"]`;
const clickFret = (page, string, fret, opts = {}) => page.click(fretSel(string, fret), opts);

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
await fs.mkdir(ARTIFACTS, { recursive: true });
await startServer();
const browser = await chromium.launch({
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required'],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
await context.addInitScript(installAnalyzers);
let page = await context.newPage();
await hookPage(page, 'main');
await openApp(page);

// Save a pristine example reference for comparisons made later.
const EXAMPLE_NOTE_TOTAL = await page.evaluate(() => window.__GRS__.riff.steps.reduce((n, s) => n + s.notes.length, 0));

// ===========================================================================
// 1. Homepage load and initial studio state
// ===========================================================================
await step('homepage loads with editor, fretboard, transport, amp and library rendered', async () => {
  check((await page.title()).includes('Guitar Riff Studio'), 'title');
  check(await page.evaluate(() => Boolean(window.__A && window.__A.analyze)), 'analysis helpers installed');
  const info = await page.evaluate(() => ({
    name: window.__GRS__.riff.name,
    steps: window.__GRS__.riff.steps.length,
    fbCells: document.querySelectorAll('.fb-cell').length,
    fbStrings: document.querySelectorAll('.fretboard .fb-row.string-row').length,
    fbFrets: [...document.querySelectorAll('.fb-row.string-row')].every((r) => r.querySelectorAll('.fb-cell').length === 25),
    tabNotes: document.querySelectorAll('.tab-note').length,
    tabRows: document.querySelectorAll('.tab-row.string-row').length,
    exampleCards: document.querySelectorAll('.lib-card[data-example-id]').length,
    styles: [...document.querySelectorAll('.lib-card[data-example-id] .badge.style')].map((e) => e.textContent),
    activePreset: document.querySelector('.preset-btn[aria-pressed="true"]')?.dataset.preset,
    saveStatus: document.querySelector('#save-status-text').textContent,
    ready: document.body.dataset.ready,
  }));
  check(info.name === 'Midnight Freeway', `expected first example loaded, got ${info.name}`);
  check(info.steps === 31 && info.tabNotes === EXAMPLE_NOTE_TOTAL && EXAMPLE_NOTE_TOTAL === 63, `steps ${info.steps}, tab notes ${info.tabNotes}/${EXAMPLE_NOTE_TOTAL}`);
  check(info.fbStrings === 6 && info.fbCells === 150 && info.fbFrets, 'fretboard is 6 strings x 25 frets (0-24)');
  check(info.tabRows === 6, 'six tab lines');
  check(info.exampleCards === 6, 'six library examples');
  check(['Classic Rock', 'Blues', 'Heavy Metal', 'Punk Rock', 'Funk', 'Alternative Rock'].every((s) => info.styles.includes(s)), `styles ${info.styles}`);
  check(info.activePreset === 'overdrive', `preset ${info.activePreset}`);
  for (const sel of ['#btn-play', '#btn-stop', '#btn-save', '#btn-export-midi', '#btn-export-wav', '#btn-loop', '#knob-gain', '#theory-root', '#theory-scale', '#riff-name']) {
    check(await page.isVisible(sel), `${sel} visible`);
  }
  // Tempo and swing controls reflect the loaded riff.
  check(await page.inputValue('#tempo-input') === '108', 'tempo input 108');
  check(await page.inputValue('#riff-style') === 'Classic Rock', 'style select');
  check(await page.getAttribute('#btn-loop', 'aria-pressed') === 'true', 'loop on by default');
  await page.screenshot({ path: path.join(ARTIFACTS, '01-desktop.png'), fullPage: true });
});

// ===========================================================================
// 2. Music theory: scale highlighting, chords, readout
// ===========================================================================
await step('scale highlighting, root/scale/chord changes and note readout work', async () => {
  const expectedCounts = await page.evaluate(() => {
    const open = { 1: 64, 2: 59, 3: 55, 4: 50, 5: 45, 6: 40 };
    const scales = { minorPentatonic: [0, 3, 5, 7, 10], majorPentatonic: [0, 2, 4, 7, 9], blues: [0, 3, 5, 6, 7, 10], major: [0, 2, 4, 5, 7, 9, 11] };
    const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const countFor = (root, scale) => {
      const r = names.indexOf(root); const pcs = new Set(scales[scale].map((i) => (r + i) % 12));
      let inScale = 0; let roots = 0;
      for (const s of [1, 2, 3, 4, 5, 6]) for (let f = 0; f <= 24; f++) { const pc = (open[s] + f) % 12; if (pcs.has(pc)) inScale++; if (pc === r) roots++; }
      return { inScale, roots };
    };
    return {
      ePenta: countFor('E', 'minorPentatonic'), aBlues: countFor('A', 'blues'), aMinorPenta: countFor('A', 'minorPentatonic'),
      dom: { inScale: document.querySelectorAll('.fb-cell.in-scale').length, roots: document.querySelectorAll('.fb-cell.is-root').length, chord: document.querySelectorAll('.fb-cell.chord-tone').length },
    };
  });
  check(expectedCounts.dom.inScale === expectedCounts.ePenta.inScale, `E minor pentatonic highlight count ${expectedCounts.dom.inScale} vs ${expectedCounts.ePenta.inScale}`);
  check(expectedCounts.dom.roots === expectedCounts.ePenta.roots, `root count ${expectedCounts.dom.roots}`);
  check(expectedCounts.dom.chord === 0, 'no chord tones without chord overlay');
  check(await page.locator('#scale-notes .chip').allTextContents().then((a) => a.join(' ')) === 'E G A B D', 'E minor pentatonic chips');

  // Change root to A -> highlight set changes.
  await page.selectOption('#theory-root', 'A');
  let dom = await page.evaluate(() => ({ inScale: document.querySelectorAll('.fb-cell.in-scale').length, roots: document.querySelectorAll('.fb-cell.is-root').length, chips: [...document.querySelectorAll('#scale-notes .chip')].map((e) => e.textContent).join(' ') }));
  check(dom.inScale === expectedCounts.aMinorPenta.inScale, `A minor pentatonic count ${dom.inScale} vs ${expectedCounts.aMinorPenta.inScale}`);
  check(dom.inScale !== expectedCounts.ePenta.inScale, 'changing root changes highlighted frets');
  check(dom.chips === 'A C D E G', `A minor pentatonic chips: ${dom.chips}`);
  check(dom.roots !== expectedCounts.dom.roots, 'root markers moved');

  // Change scale to blues -> one extra pitch class (D#).
  await page.selectOption('#theory-scale', 'blues');
  dom = await page.evaluate(() => ({ inScale: document.querySelectorAll('.fb-cell.in-scale').length, chips: [...document.querySelectorAll('#scale-notes .chip')].map((e) => e.textContent).join(' ') }));
  check(dom.inScale === expectedCounts.aBlues.inScale, `A blues count ${dom.inScale} vs ${expectedCounts.aBlues.inScale}`);
  check(dom.inScale > expectedCounts.aMinorPenta.inScale, 'blues adds the flat fifth');
  check(dom.chips === 'A C D D# E G', `A blues chips: ${dom.chips}`);
  check((await page.textContent('#theory-summary')).includes('A Blues'), 'summary names scale');

  // Chord overlay highlights triad tones.
  await page.selectOption('#theory-chord', 'major');
  const chord = await page.evaluate(() => ({
    chordTone: document.querySelectorAll('.fb-cell.chord-tone').length,
    chips: [...document.querySelectorAll('#chord-notes .chip')].map((e) => e.textContent).join(' '),
    expected: (() => { const open = { 1: 64, 2: 59, 3: 55, 4: 50, 5: 45, 6: 40 }; const pcs = new Set([9, 1, 4]); let n = 0; for (const s of [1, 2, 3, 4, 5, 6]) for (let f = 0; f <= 24; f++) if (pcs.has((open[s] + f) % 12)) n++; return n; })(),
  }));
  check(chord.chordTone === chord.expected && chord.chordTone > 0, `chord tones ${chord.chordTone} vs ${chord.expected}`);
  check(chord.chips === 'A C# E', `A major chord chips: ${chord.chips}`);
  // In-scale frets also count chord tones when they belong to both sets.
  check(await page.locator('.fb-cell.chord-tone.in-scale').count() > 0, 'chord tones inside the scale are marked');

  // Highlight toggle removes the highlight styling class.
  await page.click('label.switch:has(#theory-highlight)');
  check(await page.locator('.fretboard.no-highlight').count() === 1, 'no-highlight class when highlighting disabled');
  await page.click('label.switch:has(#theory-highlight)');
  check(await page.locator('.fretboard.no-highlight').count() === 0, 'highlight returns');

  // Note name + octave + frequency readout on hover.
  await page.hover(fretSel(1, 12));
  const ro1 = await page.textContent('#fret-readout');
  check(/E5/.test(ro1) && /659\.3 Hz/.test(ro1) && /MIDI 76/.test(ro1), `readout for high e fret 12: ${ro1}`);
  await page.hover(fretSel(6, 0));
  const ro2 = await page.textContent('#fret-readout');
  check(/E2/.test(ro2) && /82\.4 Hz/.test(ro2) && /MIDI 40/.test(ro2), `readout for low E open: ${ro2}`);
  await page.mouse.move(5, 5);

  // Restore defaults for following tests.
  await page.selectOption('#theory-chord', 'none');
  await page.selectOption('#theory-scale', 'minorPentatonic');
  await page.selectOption('#theory-root', 'E');
  dom = await page.evaluate(() => ({ inScale: document.querySelectorAll('.fb-cell.in-scale').length }));
  check(dom.inScale === expectedCounts.ePenta.inScale, 'restored E minor pentatonic');
});

// ===========================================================================
// 3. Scale lock + basic fretboard entry, preview, undo/redo
// ===========================================================================
await step('fretboard writing, scale lock, note preview and undo/redo', async () => {
  await page.click('#btn-new');
  let s = await stateOf(page);
  check(s.name === 'Untitled Riff' && s.steps === 0 && s.cursor === 0, 'New creates a blank riff');
  check(await page.locator('.tab-empty').count() === 1, 'empty editor hint shown');

  // Lock to scale.
  await page.click('label.switch:has(#theory-restrict)');
  check(await page.evaluate(() => window.__GRS__.riff.key.restrict === true), 'restrict flag set');
  check(await page.locator('.fretboard.locked').count() === 1, 'fretboard shows locked state');
  await clickFret(page, 6, 1); // F natural, outside E minor pentatonic
  s = await stateOf(page);
  check(s.steps === 0, 'out-of-scale fret must not write a note while locked');
  const toastText = await page.locator('.toast').last().textContent();
  check(/outside E Minor Pentatonic/i.test(toastText) && /lock/i.test(toastText), `lock warning toast: ${toastText}`);
  check(await page.locator(fretSel(6, 1) + '.blocked').count() === 1, 'blocked fret marked');

  // In-scale entry auto-advances (cursor stays at end).
  await clickFret(page, 6, 3); // G2
  s = await stateOf(page);
  check(s.steps === 1 && s.cursor === 1, `first note appended (steps ${s.steps}, cursor ${s.cursor})`);
  check(s.stepNotes[0].notes.join() === '6:3' && s.stepNotes[0].duration === 0.5, `first step content ${JSON.stringify(s.stepNotes[0])}`);
  // Preview voice was triggered for the picked note (AudioContext running).
  const preview = await page.evaluate(() => ({ active: window.__GRS__.engine.amp?.activeCount || 0, ctx: window.__GRS__.engine.ctx?.state }));
  check(preview.active >= 1 && preview.ctx === 'running', `note preview voice active (${JSON.stringify(preview)})`);
  await clickFret(page, 5, 2); // B2
  s = await stateOf(page);
  check(s.steps === 2 && s.cursor === 2 && s.stepNotes[1].notes.join() === '5:2', 'second note appended as new step');
  check(await page.locator('.tab-note').count() === 2, 'two tab numbers shown');

  // Undo / redo.
  await page.click('#btn-undo');
  s = await stateOf(page);
  check(s.steps === 1 && s.cursor === 1, `undo restores 1 step (${s.steps}), cursor ${s.cursor}`);
  check(!(await page.isDisabled('#btn-redo')), 'redo enabled after undo');
  await page.click('#btn-redo');
  s = await stateOf(page);
  check(s.steps === 2 && s.stepNotes[1].notes.join() === '5:2', 'redo restores the note');
  await page.click('#btn-undo');
  s = await stateOf(page);
  check(s.steps === 1, 'back to 1 step for the next tests');

  // Unlock and select the existing note in the tab: highlights on fretboard + tab.
  await page.click('label.switch:has(#theory-restrict)');
  await page.click('.tab-note[data-step="0"][data-string="6"]');
  s = await stateOf(page);
  check(s.selectedNote && s.selectedNote.stepIndex === 0 && s.selectedNote.string === 6, 'tab note selected');
  check(await page.locator('.tab-note.is-selected').count() === 1, 'selected tab note highlighted');
  check(await page.locator(fretSel(6, 3) + '.is-selected-note').count() === 1, 'matching fretboard cell highlighted');
  check(await page.locator('.fb-cell.in-selected-step').count() === 1, 'selected step notes highlighted on fretboard');
});

// ===========================================================================
// 4. Editor: durations, chords, rests, copy/paste, delete, remove note
// ===========================================================================
await step('editor supports durations, chords, rests, section copy/paste, delete and remove note', async () => {
  // Current riff: step 0 = 6:3 (8th). Clicking + New step moves cursor to the end.
  await page.click('#btn-new-step');
  // Set new-note duration to quarter.
  await page.click('#duration-buttons [data-duration="1"]');
  check(await page.getAttribute('#duration-buttons [data-duration="1"]', 'aria-pressed') === 'true', 'quarter duration selected');
  // Shift-click builds a chord in a new step at 1/4.
  await clickFret(page, 6, 0, { modifiers: ['Shift'] });
  let s = await stateOf(page);
  check(s.steps === 2 && s.cursor === 1, `shift-click creates step and keeps cursor for chord (steps ${s.steps}, cursor ${s.cursor})`);
  check(s.stepNotes[1].duration === 1 && s.stepNotes[1].notes.join() === '6:0', `chord root note ${JSON.stringify(s.stepNotes[1])}`);
  await clickFret(page, 5, 2, { modifiers: ['Shift'] });
  await clickFret(page, 4, 2, { modifiers: ['Shift'] });
  s = await stateOf(page);
  check(s.steps === 2 && s.stepNotes[1].notes.join() === '4:2,5:2,6:0', `E5 power chord ${JSON.stringify(s.stepNotes[1].notes)}`);
  check(await page.locator('.tab-note[data-step="1"]').count() === 3, 'three note numbers in chord step');
  // Clicking the same fret again toggles it off.
  await clickFret(page, 4, 2, { modifiers: ['Shift'] });
  s = await stateOf(page);
  check(s.stepNotes[1].notes.join() === '5:2,6:0', 'clicking existing string/fret removes it');
  // Change current step duration with the duration buttons.
  await page.click('#duration-buttons [data-duration="2"]');
  s = await stateOf(page);
  check(s.stepNotes[1].duration === 2, 'selected step duration changed to half note');
  await page.click('#duration-buttons [data-duration="1"]');
  s = await stateOf(page);
  check(s.stepNotes[1].duration === 1, 'selected step duration changed back to quarter');

  // Move to end and add a rest with the default duration (quarter).
  await page.click('#btn-new-step');
  await page.click('#btn-rest');
  s = await stateOf(page);
  check(s.steps === 3 && s.stepNotes[2].notes.length === 0 && s.stepNotes[2].duration === 1, `rest step ${JSON.stringify(s.stepNotes[2])}`);
  check(s.cursor === 3, 'auto-advance moves past rest');

  // Insert an empty step after selected step (click step 1 in bar header), then add a note with R.
  await page.click('.tab-head .tab-cell[data-step="1"]');
  await page.click('#btn-insert-step');
  s = await stateOf(page);
  check(s.steps === 4 && s.cursor === 2 && s.stepNotes[2].notes.length === 0, 'insert step after selected');
  await page.click('#btn-rest'); // turns the selected empty step into a rest
  s = await stateOf(page);
  check(s.steps === 4 && s.stepNotes[2].notes.length === 0, 'rest action on empty step');
  // Delete that step.
  await page.click('#btn-delete-step');
  s = await stateOf(page);
  check(s.steps === 3 && s.cursor === 2, 'delete selected step');

  // Range select steps 0..1 with shift-click on the tab header and copy.
  await page.click('.tab-head .tab-cell[data-step="0"]');
  await page.click('.tab-head .tab-cell[data-step="1"]', { modifiers: ['Shift'] });
  s = await stateOf(page);
  check(s.range && s.range.anchor === 0 && s.range.focus === 1, `range selection ${JSON.stringify(s.range)}`);
  check(await page.locator('.tab-head .tab-cell.is-range').count() === 2, 'two header cells marked as range');
  await page.click('#btn-copy');
  check((await page.textContent('#editor-hint')).includes('Section selected'), 'toolbar hint reports selection');
  // Select step 2 only, then paste after it.
  await page.click('.tab-head .tab-cell[data-step="2"]');
  await page.click('#btn-paste');
  s = await stateOf(page);
  check(s.steps === 5, `paste inserted 2 steps -> ${s.steps}`);
  check(JSON.stringify(s.stepNotes[3]) === JSON.stringify(s.stepNotes[0]) && JSON.stringify(s.stepNotes[4]) === JSON.stringify(s.stepNotes[1]), 'pasted steps match the copied section');
  check(s.range && s.range.anchor === 3 && s.range.focus === 4, 'pasted section remains selected');
  // Delete the pasted section in one action.
  await page.click('#btn-delete-step');
  s = await stateOf(page);
  check(s.steps === 3, 'delete step removes the whole selected section');

  // Remove single note: select the note in step 1, remove, undo.
  await page.click('.tab-note[data-step="1"][data-string="6"]');
  check(await page.isEnabled('#btn-remove-note'), 'remove note enabled with selected note');
  await page.click('#btn-remove-note');
  s = await stateOf(page);
  check(s.stepNotes[1].notes.join() === '5:2' && s.selectedNote === null, 'selected note removed, other chord tone kept');
  await page.click('#btn-undo');
  s = await stateOf(page);
  check(s.stepNotes[1].notes.join() === '5:2,6:0', 'undo restores removed note');

  // Keyboard shortcuts: N (new step), R (rest), then undo.
  await page.keyboard.press('n');
  s = await stateOf(page);
  check(s.cursor === 3, 'N moves cursor to end');
  await page.keyboard.press('r');
  s = await stateOf(page);
  check(s.steps === 4, 'R adds a rest step');
  await page.keyboard.press('Control+z');
  s = await stateOf(page);
  check(s.steps === 3, 'Ctrl+Z undoes');
  // Delete-key removal of a selected note.
  await page.click('.tab-note[data-step="1"][data-string="5"]');
  await page.keyboard.press('Delete');
  s = await stateOf(page);
  check(s.stepNotes[1].notes.join() === '6:0', 'Delete key removes selected note');
  await page.click('#btn-undo');
  s = await stateOf(page);
  check(s.stepNotes[1].notes.join() === '5:2,6:0', 'undo again');

  // Double-clicking a tab note deletes it (then undo).
  await page.dblclick('.tab-note[data-step="1"][data-string="5"]');
  s = await stateOf(page);
  check(s.stepNotes[1].notes.join() === '6:0', 'double-click removes a note');
  await page.click('#btn-undo');

  // Auto-advance off: writing at the end keeps the cursor on the new step.
  await page.uncheck('#auto-advance');
  await page.click('#btn-new-step');
  await clickFret(page, 5, 3);
  s = await stateOf(page);
  check(s.steps === 4 && s.cursor === 3, `without auto-advance cursor stays on new step (cursor ${s.cursor})`);
  await clickFret(page, 4, 5, { modifiers: ['Shift'] });
  s = await stateOf(page);
  check(s.steps === 4 && s.stepNotes[3].notes.join() === '4:5,5:3', `can keep stacking notes in same step (${s.stepNotes[3].notes.join()})`);
  await page.check('#auto-advance');
  await page.click('#btn-undo'); // remove 4:5 addition
  await page.click('#btn-undo'); // remove step 4
  s = await stateOf(page);
  check(s.steps === 3, 'cleanup back to 3 steps');
  await page.screenshot({ path: path.join(ARTIFACTS, '02-editor-desktop.png'), fullPage: true });
});

// ===========================================================================
// 4b. Note feel controls: velocity, articulations, persistence and audio
// ===========================================================================
await step('note feel controls set velocity and articulations, persist and shape the audio', async () => {
  await page.evaluate(() => {
    window.__GRS__.applyLoadedDoc({
      name: 'Feel Probe', tempo: 100, timeSignature: '4/4', swing: 0,
      steps: [
        { duration: 1, notes: [{ string: 2, fret: 3 }] },
        { duration: 1, notes: [{ string: 2, fret: 5 }] },
        { duration: 1, notes: [{ string: 2, fret: 3 }] },
        { duration: 1, notes: [{ string: 2, fret: 7 }] },
      ],
      sound: { preset: 'overdrive', gain: 0.78, distortion: 0.55, tone: 0.6, reverb: 0, delay: 0, sustain: 0.6 },
    }, { dirty: true, cursor: null });
  });
  const feelOf = () => page.evaluate(() => {
    const G = window.__GRS__;
    const sel = G.state.selectedNote;
    const noteEl = sel ? document.querySelector(`.tab-note[data-step="${sel.stepIndex}"][data-string="${sel.string}"]`) : null;
    const velInput = document.querySelector('#note-velocity');
    return {
      disabled: velInput.disabled,
      slider: velInput.value,
      output: document.querySelector('#note-velocity-value').textContent,
      artDisabled: Array.from(document.querySelectorAll('#articulation-buttons [data-articulation]')).every((b) => b.disabled),
      pressed: document.querySelector('#articulation-buttons [aria-pressed="true"]')?.dataset.articulation || null,
      notes: G.riff.steps.map((s) => s.notes.map((n) => ({ ...n }))),
      selected: sel,
      mark: noteEl ? noteEl.dataset.mark : null,
      markText: noteEl ? noteEl.textContent : null,
      art: noteEl ? noteEl.dataset.articulation : null,
      velocityAttr: noteEl ? noteEl.dataset.velocity : null,
      classes: noteEl ? noteEl.className : '',
      pseudo: noteEl ? getComputedStyle(noteEl, '::after').content : '',
      hint: document.querySelector('#editor-hint').textContent,
      toast: document.querySelector('#toast-container .toast:last-child')?.textContent || '',
      undo: G.state.undoStack.length, redo: G.state.redoStack.length, dirty: G.state.dirty,
    };
  });

  // Nothing selected -> feel controls are disabled.
  let f = await feelOf();
  check(f.disabled && f.artDisabled && f.output === '—', `feel controls disabled without selection (${JSON.stringify({ disabled: f.disabled, artDisabled: f.artDisabled, output: f.output })})`);

  // Select the first note -> controls activate at default 76% / Normal.
  await page.click('.tab-note[data-step="0"][data-string="2"]');
  f = await feelOf();
  check(!f.disabled && !f.artDisabled, 'feel controls enabled when a note is selected');
  check(f.slider === '76' && f.output === '76%' && f.pressed === 'normal', `feel defaults ${JSON.stringify({ slider: f.slider, output: f.output, pressed: f.pressed })}`);
  check(f.selected && f.selected.stepIndex === 0 && f.selected.string === 2, 'note selected from tab');
  check(/Selected note: B string, fret 3/.test(f.hint) && /76% pick/.test(f.hint), `selection hint: ${f.hint}`);

  // Vel slider: input previews label, change commits to the riff.
  await page.evaluate(() => {
    const el = document.querySelector('#note-velocity');
    el.value = '35';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  f = await feelOf();
  check(f.output === '35%', `slider input previews label (${f.output})`);
  check(f.notes[0][0].velocity === undefined, 'input event has not committed velocity yet');
  await page.evaluate(() => {
    const el = document.querySelector('#note-velocity');
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  f = await feelOf();
  check(f.notes[0][0].velocity === 0.35, `velocity committed (${f.notes[0][0].velocity})`);
  check(f.velocityAttr === '0.35' && f.classes.includes('vel-soft') && f.output === '35%', `soft note marker/class (${f.velocityAttr}, ${f.classes})`);
  check(/35% pick/.test(f.toast), `toast confirms velocity: ${f.toast}`);
  check(f.undo >= 1 && f.dirty, 'velocity edit marks dirty and is undoable');

  // Undo / redo around the velocity edit.
  await page.click('#btn-undo');
  f = await feelOf();
  check(f.notes[0][0].velocity === undefined && f.selected?.stepIndex === 0, 'undo reverts velocity and keeps selection');
  await page.click('#btn-redo');
  f = await feelOf();
  check(f.notes[0][0].velocity === 0.35, 'redo restores velocity');

  // Hard velocity gets the hard class.
  await page.evaluate(() => {
    const el = document.querySelector('#note-velocity');
    el.value = '95';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  f = await feelOf();
  check(f.notes[0][0].velocity === 0.95 && f.classes.includes('vel-hard') && f.output === '95%', 'hard velocity class');

  // Palm mute the selected note: marker + aria-pressed while the fret text stays clean.
  await page.click('#articulation-buttons [data-articulation="palmMute"]');
  f = await feelOf();
  check(f.notes[0][0].articulation === 'palmMute' && f.art === 'palmMute' && f.pressed === 'palmMute', 'palm mute stored on note');
  check(f.mark === 'PM' && f.pseudo.includes('PM') && f.markText === '3', `palm mute marker rendered (${f.mark}, ${f.pseudo}, text ${f.markText})`);
  check(/palm mute/i.test(f.hint), 'hint describes articulation');

  // Normal clears the articulation; hammer-on, pull-off and slide set their own.
  await page.click('#articulation-buttons [data-articulation="normal"]');
  f = await feelOf();
  check(f.notes[0][0].articulation === undefined && f.pressed === 'normal' && f.mark === '', 'normal clears articulation');
  const artPlan = [['hammerOn', '1', 'H'], ['pullOff', '2', 'P'], ['slide', '3', '/']];
  for (const [art, stepIdx, mark] of artPlan) {
    await page.click(`.tab-note[data-step="${stepIdx}"][data-string="2"]`);
    await page.click(`#articulation-buttons [data-articulation="${art}"]`);
    f = await feelOf();
    check(f.notes[Number(stepIdx)][0].articulation === art && f.pressed === art, `${art} stored`);
    check(f.mark === mark && f.pseudo.includes(mark) && f.markText === f.notes[Number(stepIdx)][0].fret.toString(), `${art} marker (${f.mark}, ${f.pseudo})`);
  }
  // Re-apply palm mute on the first note for the persistence + audio checks.
  await page.click('.tab-note[data-step="0"][data-string="2"]');
  await page.click('#articulation-buttons [data-articulation="palmMute"]');
  const aria = await page.getAttribute('.tab-note[data-step="0"][data-string="2"]', 'aria-label');
  check(/95% pick/.test(aria) && /palm mute/i.test(aria), `aria label includes feel: ${aria}`);

  // Save to the server, reload, and verify metadata round-trips into the editor.
  await page.fill('#riff-name', 'Feel Probe');
  await page.click('#btn-save');
  await page.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'saved', null, { timeout: 10000 });
  const feelSavedId = await page.evaluate(() => window.__GRS__.state.currentId);
  check(Boolean(feelSavedId), 'feel riff saved with id');
  const savedRiffs = await apiRiffs();
  const savedRec = savedRiffs.find((r) => r.id === feelSavedId);
  check(savedRec && savedRec.steps[0].notes[0].velocity === 0.95 && savedRec.steps[0].notes[0].articulation === 'palmMute', `server stored feel fields (${JSON.stringify(savedRec?.steps[0].notes[0])})`);
  check(savedRec.steps[1].notes[0].articulation === 'hammerOn' && savedRec.steps[2].notes[0].articulation === 'pullOff' && savedRec.steps[3].notes[0].articulation === 'slide', 'server stored legato articulations');
  await page.reload({ waitUntil: 'load' });
  await waitReady(page);
  f = await feelOf();
  check(f.notes[0][0].velocity === 0.95 && f.notes[0][0].articulation === 'palmMute', 'feel fields restored after reload');
  check(f.notes[1][0].articulation === 'hammerOn' && f.notes[2][0].articulation === 'pullOff' && f.notes[3][0].articulation === 'slide', 'articulations restored after reload');
  check(await page.locator('.tab-note[data-step="0"][data-string="2"]').getAttribute('data-mark') === 'PM', 'palm mute marker restored after reload');
  // Remove the temporary record so later library tests start from an empty server.
  await fetch(`${base}/api/riffs/${feelSavedId}`, { method: 'DELETE' });
  await page.evaluate(() => window.__GRS__.refreshSaved());
  check((await apiRiffs()).length === 0, 'temporary feel riff cleaned up');

  // Audio: velocity, palm mute and legato articulations measurably shape the render.
  const audio = await page.evaluate(async () => {
    const G = window.__GRS__;
    const sound = { preset: 'overdrive', gain: 0.78, distortion: 0.55, tone: 0.6, reverb: 0, delay: 0, sustain: 0.6 };
    const metric = (channels, sr) => {
      const x = channels[0];
      const win = (t0, t1) => {
        let s = 0; let n = 0; let hf = 0; let all = 0;
        const a = Math.max(0, Math.round(t0 * sr)); const b = Math.min(x.length, Math.round(t1 * sr));
        for (let i = a; i < b; i++) {
          s += x[i] * x[i]; n++;
          if (i > a) { const d = x[i] - x[i - 1]; hf += d * d; all += x[i] * x[i]; }
        }
        return { rms: Math.sqrt(s / Math.max(1, n)), hf: hf / (all || 1) };
      };
      let peak = 0; let sum = 0;
      for (let i = 0; i < x.length; i++) { sum += x[i] * x[i]; if (Math.abs(x[i]) > peak) peak = Math.abs(x[i]); }
      return {
        peak, rms: Math.sqrt(sum / x.length),
        early: win(0.07, 0.26), mid: win(0.26, 0.46), late: win(0.48, 0.64),
      };
    };
    const render = async (steps, tail, tempo = 100) => {
      const r = await G.renderRiffOffline({ name: 'feel-audio', tempo, timeSignature: '4/4', swing: 0, steps, sound }, { tail });
      return metric(r.channels, r.sampleRate);
    };
    const soft = await render([{ duration: 1, notes: [{ string: 2, fret: 3, velocity: 0.2 }] }], 0.4);
    const hard = await render([{ duration: 1, notes: [{ string: 2, fret: 3, velocity: 0.95 }] }], 0.4);
    const picked = await render([{ duration: 1, notes: [{ string: 2, fret: 3 }] }], 0.2);
    const palm = await render([{ duration: 1, notes: [{ string: 2, fret: 3, articulation: 'palmMute' }] }], 0.2);
    const pickedRun = await render([3, 5, 3, 7].map((fret) => ({ duration: 0.5, notes: [{ string: 2, fret }] })), 0.3, 180);
    const legatoRun = await render([
      { duration: 0.5, notes: [{ string: 2, fret: 3 }] },
      { duration: 0.5, notes: [{ string: 2, fret: 5, articulation: 'hammerOn' }] },
      { duration: 0.5, notes: [{ string: 2, fret: 3, articulation: 'pullOff' }] },
      { duration: 0.5, notes: [{ string: 2, fret: 7, articulation: 'slide' }] },
    ], 0.3, 180);
    return { soft, hard, picked, palm, pickedRun, legatoRun };
  });
  check(audio.hard.early.rms > audio.soft.early.rms * 1.2, `hard picking is louder than soft (${audio.soft.early.rms.toFixed(3)} -> ${audio.hard.early.rms.toFixed(3)})`);
  check(audio.hard.early.hf > audio.soft.early.hf * 1.3, `hard picking is brighter (${audio.soft.early.hf.toFixed(4)} -> ${audio.hard.early.hf.toFixed(4)})`);
  check(audio.palm.early.rms > 0.02, `palm mute still has attack (${audio.palm.early.rms.toFixed(3)})`);
  check(audio.palm.late.rms < audio.picked.late.rms * 0.1, `palm mute is tightly damped (${audio.picked.late.rms.toFixed(4)} -> ${audio.palm.late.rms.toFixed(4)})`);
  check(audio.legatoRun.mid.hf < audio.pickedRun.mid.hf * 0.85, `legato run is softer/darker than picked run (${audio.pickedRun.mid.hf.toFixed(4)} -> ${audio.legatoRun.mid.hf.toFixed(4)})`);
  check(audio.legatoRun.mid.rms > 0.02 && audio.pickedRun.mid.rms > 0.02, 'both runs are audible');
  check(audio.hard.peak <= 0.995 && audio.picked.peak <= 0.995, 'feel renders do not clip');
});

// ===========================================================================
// 5. Offline audio rendering: non-silence, pitch, preset tone, knobs, tempo
// ===========================================================================
const PRESET_KNOBS = {
  clean: { gain: 0.78, distortion: 0.12, tone: 0.68, reverb: 0.22, delay: 0.12, sustain: 0.55 },
  overdrive: { gain: 0.78, distortion: 0.55, tone: 0.6, reverb: 0.18, delay: 0.12, sustain: 0.6 },
  distortion: { gain: 0.82, distortion: 0.78, tone: 0.58, reverb: 0.12, delay: 0.08, sustain: 0.62 },
  bass: { gain: 0.82, distortion: 0.2, tone: 0.55, reverb: 0.04, delay: 0.0, sustain: 0.65 },
};
const DRY_KNOBS = { gain: 0.7, distortion: 0.05, tone: 0.6, reverb: 0, delay: 0, sustain: 0.6 };

async function renderProbe(preset, knobs, opts = {}) {
  return page.evaluate(async ({ preset, knobs, opts }) => {
    const G = window.__GRS__;
    const riff = {
      name: 'probe', tempo: opts.tempo || 100, timeSignature: '4/4', swing: 0,
      steps: opts.steps || [{ duration: opts.duration || 1, notes: opts.notes || [{ string: 2, fret: 3 }] }],
      sound: { preset, ...knobs },
    };
    const t0 = performance.now();
    const res = await G.renderRiffOffline(riff);
    const ms = performance.now() - t0;
    return {
      ms, durationSec: res.durationSec, sampleRate: res.sampleRate, peakReported: res.peak,
      timeline: { totalSec: res.timeline.totalSec, totalBeats: res.timeline.totalBeats, bpm: res.timeline.bpm },
      ...window.__A.analyze(res.channels, res.sampleRate, opts.analyzeF0 || 293.665),
    };
  }, { preset, knobs, opts });
}

let presetMetrics = {};
await step('offline amp render is non-silent and the four instruments sound measurably different', async () => {
  for (const preset of Object.keys(PRESET_KNOBS)) {
    const m = await renderProbe(preset, PRESET_KNOBS[preset]);
    presetMetrics[preset] = m;
    check(m.finite, `${preset}: finite audio`);
    check(m.channels === 2 && m.sampleRate === 44100, `${preset}: stereo 44.1 kHz (${m.channels}/${m.sampleRate})`);
    check(m.rms > 0.03, `${preset}: non-silent RMS ${m.rms.toFixed(4)}`);
    check(m.peak > 0.1 && m.peak <= 0.99, `${preset}: healthy peak ${m.peak.toFixed(3)}`);
    check(m.durationSec > 3.0 && m.durationSec < 3.2, `${preset}: duration includes 0.06s lead-in + 0.6s note + 2.4s tail (${m.durationSec})`);
    check(m.timeline.totalBeats === 1 && m.timeline.bpm === 100, `${preset}: timeline`);
    check(m.ms < 20000, `${preset}: render speed ${Math.round(m.ms)} ms`);
  }
  const { clean, overdrive, distortion, bass } = presetMetrics;
  // Gain staging: driven tones are louder and more compressed (lower crest factor) than clean.
  check(overdrive.rms > clean.rms * 1.2, `overdrive louder than clean (${overdrive.rms} vs ${clean.rms})`);
  check(distortion.rms > clean.rms * 1.3, `distortion louder than clean (${distortion.rms} vs ${clean.rms})`);
  check(clean.crest > overdrive.crest * 1.6, `clean is more dynamic than overdrive (${clean.crest} vs ${overdrive.crest})`);
  check(clean.crest > distortion.crest * 1.4, `clean is more dynamic than distortion (${clean.crest} vs ${distortion.crest})`);
  // Brightness: distortion > overdrive > clean in both centroid and high-band energy.
  check(distortion.centroid > overdrive.centroid * 1.2, `distortion brighter than overdrive (${distortion.centroid} vs ${overdrive.centroid})`);
  check(overdrive.centroid > clean.centroid * 1.1, `overdrive brighter than clean (${overdrive.centroid} vs ${clean.centroid})`);
  check(distortion.hiRatio > overdrive.hiRatio && overdrive.hiRatio > clean.hiRatio, `high-band ratio ordering ${clean.hiRatio}/${overdrive.hiRatio}/${distortion.hiRatio}`);
  // Bass: distinctive sub-octave layer and much darker top end.
  check(bass.subRatio > 0.01, `bass sub-octave energy ${bass.subRatio}`);
  check(clean.subRatio < 0.002 && overdrive.subRatio < 0.002 && distortion.subRatio < 0.002, 'guitars have no sub-octave');
  check(bass.hiRatio < 0.09 && bass.hiRatio < overdrive.hiRatio * 0.7, `bass darker than guitars (${bass.hiRatio})`);
  check(bass.centroid < overdrive.centroid && bass.centroid < distortion.centroid, 'bass centroid lowest of driven stack');
  // Distinct spectral signatures for every pair.
  const sig = (m) => `${(m.centroid / 100).toFixed(1)}|${(m.crest * 10).toFixed(1)}|${(m.hiRatio * 100).toFixed(1)}|${(m.subRatio * 1000).toFixed(0)}`;
  check(new Set(Object.values(presetMetrics).map(sig)).size === 4, 'all four presets distinct');
});

await step('offline render pitch matches fretted notes within a few cents across the fretboard', async () => {
  const cases = [
    [{ string: 6, fret: 0 }, 82.4069, 'E2 (low E open)'],
    [{ string: 4, fret: 2 }, 164.8138, 'E3 (D string fret 2)'],
    [{ string: 2, fret: 3 }, 293.6648, 'D4 (B string fret 3)'],
    [{ string: 1, fret: 12 }, 659.2551, 'E5 (high e fret 12)'],
    [{ string: 1, fret: 24 }, 1318.5102, 'E6 (high e fret 24)'],
  ];
  for (const [note, f0, label] of cases) {
    const res = await page.evaluate(async ({ note, f0, knobs }) => {
      const G = window.__GRS__;
      const riff = { name: 'pitch', tempo: 100, timeSignature: '4/4', swing: 0, steps: [{ duration: 1, notes: [note] }], sound: { preset: 'clean', ...knobs } };
      const r = await G.renderRiffOffline(riff);
      const p = window.__A.detectPitch(r.channels[0], r.sampleRate, f0);
      return { freq: p.freq, score: p.score, cents: 1200 * Math.log2(p.freq / f0), rms: Math.sqrt(r.channels[0].reduce((s, v) => s + v * v, 0) / r.channels[0].length) };
    }, { note: note, f0, knobs: DRY_KNOBS });
    check(res.rms > 0.01, `${label}: audible (${res.rms})`);
    check(res.score > 0.8, `${label}: strong periodicity (${res.score})`);
    check(Math.abs(res.cents) < 12, `${label}: pitch ${res.freq.toFixed(2)} Hz vs ${f0.toFixed(2)} Hz (${res.cents.toFixed(1)} cents)`);
  }
});

await step('amp knobs audibly shape the tone (tone, gain, drive, reverb, delay, sustain)', async () => {
  const dark = await renderProbe('clean', { ...PRESET_KNOBS.clean, tone: 0.1, reverb: 0, delay: 0 });
  const bright = await renderProbe('clean', { ...PRESET_KNOBS.clean, tone: 0.95, reverb: 0, delay: 0 });
  check(bright.centroid > dark.centroid * 1.2, `tone knob brightens (${dark.centroid.toFixed(0)} -> ${bright.centroid.toFixed(0)} Hz)`);
  check(bright.hiRatio > dark.hiRatio * 1.5, 'tone knob adds high band');

  const quiet = await renderProbe('clean', { ...PRESET_KNOBS.clean, gain: 0.3, reverb: 0, delay: 0 });
  const loud = await renderProbe('clean', { ...PRESET_KNOBS.clean, gain: 1.0, reverb: 0, delay: 0 });
  check(loud.rms > quiet.rms * 1.5, `gain knob raises level (${quiet.rms} -> ${loud.rms})`);

  const crunch = await renderProbe('overdrive', { ...PRESET_KNOBS.overdrive, distortion: 0.95, reverb: 0, delay: 0 });
  const warm = await renderProbe('overdrive', { ...PRESET_KNOBS.overdrive, distortion: 0.05, reverb: 0, delay: 0 });
  check(crunch.rms > warm.rms * 1.3, `distortion knob drives level (${warm.rms} -> ${crunch.rms})`);
  check(crunch.crest < warm.crest, `distortion knob compresses dynamics (${warm.crest} -> ${crunch.crest})`);

  const dry = await renderProbe('clean', { ...PRESET_KNOBS.clean, reverb: 0, delay: 0 });
  const wet = await renderProbe('clean', { ...PRESET_KNOBS.clean, reverb: 0.9, delay: 0 });
  check(wet.tailRms > dry.tailRms * 3, `reverb knob adds a tail (${dry.tailRms} -> ${wet.tailRms})`);
  const echo = await renderProbe('clean', { ...PRESET_KNOBS.clean, reverb: 0, delay: 0.8 });
  check(echo.tailRms > dry.tailRms * 2, `delay knob adds repeats (${dry.tailRms} -> ${echo.tailRms})`);

  const short = await renderProbe('clean', { ...PRESET_KNOBS.clean, sustain: 0.1, reverb: 0, delay: 0 }, { analyzeF0: 293.665 });
  const long = await renderProbe('clean', { ...PRESET_KNOBS.clean, sustain: 0.95, reverb: 0, delay: 0 });
  check(long.lateRms > short.lateRms * 3, `sustain knob lengthens the held note (late RMS ${short.lateRms} -> ${long.lateRms})`);
  check(short.lateRms < short.rms * 0.2, 'short sustain decays quickly within the note');
});

await step('tempo changes the actual rendered timing (audio onsets double/halve)', async () => {
  const pattern = [
    { duration: 1, notes: [{ string: 6, fret: 0 }] }, { duration: 1, notes: [] },
    { duration: 1, notes: [{ string: 6, fret: 3 }] }, { duration: 1, notes: [] },
    { duration: 1, notes: [{ string: 5, fret: 0 }] },
  ];
  const measure = async (tempo) => page.evaluate(async ({ pattern, tempo, knobs }) => {
    const G = window.__GRS__;
    const riff = { name: 'tempo-probe', tempo, timeSignature: '4/4', swing: 0, steps: pattern, sound: { preset: 'clean', ...knobs } };
    const r = await G.renderRiffOffline({ ...riff, sound: { ...riff.sound, sustain: 0.2 } });
    return { totalSec: r.timeline.totalSec, totalBeats: r.timeline.totalBeats, bpm: r.timeline.bpm, ...window.__A.onsets(r.channels[0], r.sampleRate) };
  }, { pattern, tempo, knobs: DRY_KNOBS });
  const slow = await measure(90);
  const fast = await measure(180);
  const faster = await measure(240);
  check(slow.totalBeats === 5 && slow.bpm === 90 && fast.bpm === 180, 'timeline bpm');
  near(slow.totalSec, 5 * 60 / 90, 1e-9, '90 BPM total');
  near(fast.totalSec, 5 * 60 / 180, 1e-9, '180 BPM total');
  near(slow.totalSec / fast.totalSec, 2, 1e-9, 'tempo ratio');
  check(slow.onsets.length === 3, `90 BPM onsets: ${slow.onsets}`);
  check(fast.onsets.length === 3, `180 BPM onsets: ${fast.onsets}`);
  check(faster.onsets.length === 3, `240 BPM onsets: ${faster.onsets}`);
  // Onsets are 2 beats apart because rests sit between the notes.
  near(slow.onsets[1] - slow.onsets[0], 2 * 60 / 90, 0.03, '90 BPM onset gap 1');
  near(slow.onsets[2] - slow.onsets[1], 2 * 60 / 90, 0.03, '90 BPM onset gap 2');
  near(fast.onsets[1] - fast.onsets[0], 2 * 60 / 180, 0.03, '180 BPM onset gap 1');
  near((slow.onsets[1] - slow.onsets[0]) / (fast.onsets[1] - fast.onsets[0]), 2, 0.12, 'onset gap ratio 90 vs 180');
  near(fast.onsets[2] - fast.onsets[1], 2 * 60 / 180, 0.03, '180 BPM onset gap 2');
  near(faster.onsets[1] - faster.onsets[0], 2 * 60 / 240, 0.03, '240 BPM onset gap');
  // First onset arrives one lead-in after rendering starts.
  near(slow.onsets[0], 0.06, 0.04, 'first onset lead-in');
  // Timeline speed multiplier behaves like a tempo multiplier.
  const tl = await page.evaluate((pattern) => {
    const fast = window.__GRS__.buildTimeline(pattern, { tempo: 120, speed: 1, swing: 0, timeSignature: '4/4' });
    const half = window.__GRS__.buildTimeline(pattern, { tempo: 120, speed: 0.5, swing: 0, timeSignature: '4/4' });
    return { fast: fast.totalSec, half: half.totalSec, bpm: half.bpm };
  }, pattern);
  near(tl.fast, 2.5, 1e-9, '120 BPM timeline');
  near(tl.half, 5, 1e-9, '50% speed timeline');
  check(tl.bpm === 60, '50% speed BPM');
});

// ===========================================================================
// 6. Live transport: play, analyser non-silence, loop, pause/resume, tempo, count-in, metronome
// ===========================================================================
await step('live playback produces audio, loops across passes and stops cleanly', async () => {
  await page.evaluate(() => {
    window.__GRS__.applyLoadedDoc({
      name: 'Loop Probe', tempo: 160, timeSignature: '4/4', swing: 0,
      steps: [
        { duration: 0.5, notes: [{ string: 6, fret: 0 }] }, { duration: 0.5, notes: [{ string: 6, fret: 3 }] },
        { duration: 0.5, notes: [{ string: 5, fret: 0 }] }, { duration: 0.5, notes: [{ string: 5, fret: 2 }] },
      ],
      sound: { preset: 'overdrive', gain: 0.78, distortion: 0.55, tone: 0.6, reverb: 0.18, delay: 0.12, sustain: 0.6 },
      key: { root: 'E', scale: 'blues', chord: 'none', restrict: false, highlight: true },
    }, { dirty: true, cursor: null });
  });
  await page.click('#btn-play');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'playing', null, { timeout: 3000 });
  // Tap the amp output with an AnalyserNode (fan-out; does not alter the audio path).
  const setup = await page.evaluate(async () => {
    const e = window.__GRS__.engine; const ctx = e.ctx;
    const an = ctx.createAnalyser(); an.fftSize = 2048; e.amp.master.connect(an);
    window.__an = an; window.__buf = new Float32Array(an.fftSize);
    window.__rms = () => { an.getFloatTimeDomainData(window.__buf); let s = 0; for (const v of window.__buf) s += v * v; return Math.sqrt(s / window.__buf.length); };
    return { state: e.getState(), ctxState: ctx.state, sampleRate: ctx.sampleRate, totalSec: e.getTimeline().totalSec, bpm: e.getTimeline().bpm };
  });
  check(setup.state === 'playing' && setup.ctxState === 'running', `AudioContext running (${setup.ctxState})`);
  near(setup.totalSec, 0.75, 1e-9, 'loop pass length (4 eighths at 160 BPM)');
  const rmsSamples = []; const passes = []; let sawHighlight = false; let sawProgress = false;
  for (let i = 0; i < 22; i++) {
    await sleep(75);
    const probe = await page.evaluate(() => {
      const e = window.__GRS__.engine; const p = e.getPosition();
      return {
        rms: window.__rms(), pass: p ? p.pass : -1, step: p ? p.stepIndex : -1, active: e.amp.activeCount,
        highlight: document.querySelectorAll('.tab-cell.is-playing').length,
        progress: parseFloat(document.querySelector('#progress-fill').style.width) || 0,
        status: document.querySelector('#transport-status').textContent,
      };
    });
    rmsSamples.push(probe.rms); passes.push(probe.pass);
    if (probe.highlight > 0) sawHighlight = true;
    if (probe.progress > 0) sawProgress = true;
    if (i === 3) check(/Playing/.test(probe.status), `transport status during playback: ${probe.status}`);
  }
  const maxRms = Math.max(...rmsSamples);
  check(maxRms > 0.02, `live output non-silent (max analyser RMS ${maxRms.toFixed(4)})`);
  check(rmsSamples.filter((v) => v > 0.01).length >= 15, `audio present throughout loop (${rmsSamples.map((v) => v.toFixed(3)).join(' ')})`);
  const maxPass = Math.max(...passes);
  check(maxPass >= 2, `loop continued into multiple passes (max pass index ${maxPass}; sequence ${passes.join(',')})`);
  check(sawHighlight, 'playing step highlighted in tab');
  check(sawProgress, 'progress bar advances');
  // Still playing after more than two full passes.
  check(await page.evaluate(() => window.__GRS__.engine.getState()) === 'playing', 'still playing after loop passes');

  // Pause & resume.
  await page.click('#btn-play');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'paused', null, { timeout: 2000 });
  const pausedA = await page.evaluate(() => ({ pos: window.__GRS__.engine.getPosition(), ctx: window.__GRS__.engine.ctx.state, label: document.querySelector('#btn-play-label').textContent, status: document.querySelector('#transport-status').textContent }));
  check(pausedA.ctx === 'suspended' && pausedA.label === 'Resume' && pausedA.status === 'Paused', `paused UI ${JSON.stringify(pausedA)}`);
  await sleep(250);
  const pausedB = await page.evaluate(() => window.__GRS__.engine.getPosition());
  near(pausedB.posInPass, pausedA.pos.posInPass, 1e-6, 'position frozen while paused');
  await page.click('#btn-play');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'playing' && window.__GRS__.engine.ctx.state === 'running', null, { timeout: 2000 });
  await sleep(200);
  const resumed = await page.evaluate(() => ({ pos: window.__GRS__.engine.getPosition(), rms: window.__rms(), label: document.querySelector('#btn-play-label').textContent }));
  check(resumed.label === 'Pause', 'button label back to Pause');
  check(resumed.rms > 0.01, `audio resumes after pause (${resumed.rms})`);
  check(resumed.pos.posInPass > pausedB.posInPass - 1e-6 || resumed.pos.pass > pausedB.pos.pass, 'playback continues from paused point');

  // Live tempo change (restarts current step without count-in).
  await page.fill('#tempo-input', '120');
  await page.waitForFunction(() => window.__GRS__.engine.getTimeline()?.bpm === 120, null, { timeout: 2000 });
  const live = await page.evaluate(() => ({ st: window.__GRS__.engine.getState(), bpm: window.__GRS__.engine.getTimeline().bpm, tempo: window.__GRS__.riff.tempo, effective: document.querySelector('#tempo-effective').textContent, hint: document.querySelector('#speed-hint').textContent }));
  check(live.st === 'playing' && live.bpm === 120 && live.tempo === 120, `tempo applied live (${JSON.stringify(live)})`);
  check(/At 100% speed/.test(live.effective) && /Plays at 120 BPM/.test(live.hint), `tempo labels update (${live.effective} / ${live.hint})`);

  // Speed control (50% -> 60 BPM) also updates live.
  await page.selectOption('#speed-select', '0.5');
  await page.waitForFunction(() => window.__GRS__.engine.getTimeline()?.bpm === 60, null, { timeout: 2000 });
  const slow = await page.evaluate(() => ({ bpm: window.__GRS__.engine.getTimeline().bpm, totalSec: window.__GRS__.engine.getTimeline().totalSec, hint: document.querySelector('#speed-hint').textContent }));
  check(slow.bpm === 60, `50% speed sets effective BPM to 60 (${slow.bpm})`); check(await page.evaluate(() => window.__GRS__.engine.getTimeline().speed === 0.5), 'timeline speed 0.5');
  near(slow.totalSec, 2, 1e-9, '50% speed doubles pass length (2 beats at 60 BPM)');
  check(/Plays at 60 BPM/.test(slow.hint), 'speed hint');
  await page.selectOption('#speed-select', '1');
  await page.waitForFunction(() => window.__GRS__.engine.getTimeline()?.bpm === 120, null, { timeout: 2000 });

  // Stop.
  await page.click('#btn-stop');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'stopped', null, { timeout: 2000 });
  const stopped = await page.evaluate(() => ({ status: document.querySelector('#transport-status').textContent, pos: window.__GRS__.engine.getPosition(), progress: document.querySelector('#progress-fill').style.width, highlights: document.querySelectorAll('.tab-cell.is-playing').length, active: window.__GRS__.engine.amp.activeCount, label: document.querySelector('#btn-play-label').textContent }));
  check(stopped.status === 'Ready' && stopped.pos === null && stopped.label === 'Play', `stopped UI ${JSON.stringify(stopped)}`);
  check(stopped.highlights === 0 && stopped.active === 0, 'highlight cleared and voices released');

  // Loop off: playback stops by itself at the end of the riff.
  await page.click('#btn-loop');
  check(await page.getAttribute('#btn-loop', 'aria-pressed') === 'false', 'loop toggled off');
  await page.click('#btn-play');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'playing', null, { timeout: 2000 });
  await sleep(900);
  check(await page.evaluate(() => window.__GRS__.engine.getState()) === 'playing', 'non-looping riff still playing mid-pass');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'stopped', null, { timeout: 4000 });
  const done = await page.evaluate(() => ({ status: document.querySelector('#transport-status').textContent, progress: document.querySelector('#progress-fill').style.width }));
  check(done.status === 'Ready' && done.progress === '0%', `auto-stop resets UI ${JSON.stringify(done)}`);
  await page.click('#btn-loop'); // back on
});

await step('count-in and metronome work during live playback', async () => {
  // Make the start state deterministic even if an earlier check failed mid-playback.
  await page.evaluate(() => window.__GRS__.engine.stop());
  await page.selectOption('#speed-select', '1');
  // Count-in: one full bar at 120 BPM = 2.0 s before the riff starts.
  await page.click('#btn-countin');
  check(await page.getAttribute('#btn-countin', 'aria-pressed') === 'true', 'count-in toggled on');
  await page.click('#btn-play');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'playing', null, { timeout: 2000 });
  await sleep(120);
  const ci = await page.evaluate(() => ({ pos: window.__GRS__.engine.getPosition(), status: document.querySelector('#transport-status').textContent, text: document.querySelector('#transport-position').textContent, progress: document.querySelector('#progress-fill').style.width, clicks: window.__GRS__.engine.clickNodes.size }));
  check(ci.pos.phase === 'countin' && ci.pos.countInTotal === 4, `count-in phase ${JSON.stringify(ci.pos)}`);
  check(/Count-in · click \d of 4/.test(ci.status), `count-in status: ${ci.status}`);
  check(/^count-in \d\/4$/.test(ci.text) && ci.progress === '0%', `count-in position text: ${ci.text}`);
  check(ci.clicks > 0, 'count-in clicks scheduled');
  near(ci.pos.countInBeat, 0, 0.5, 'first count-in beat');
  await sleep(1200);
  const mid = await page.evaluate(() => window.__GRS__.engine.getPosition());
  check(mid.phase === 'countin', `still in count-in after 1.3 s (${JSON.stringify(mid)})`);
  await page.waitForFunction(() => window.__GRS__.engine.getPosition()?.phase === 'playing', null, { timeout: 3000 });
  const startedAt = Date.now();
  const after = await page.evaluate(() => ({ pos: window.__GRS__.engine.getPosition(), status: document.querySelector('#transport-status').textContent, pass: window.__GRS__.engine.getPosition().pass }));
  check(after.status.startsWith('Playing'), `status after count-in: ${after.status}`);
  check(startedAt > 0 && after.pass === 0, 'first riff pass starts after count-in');
  // Total elapsed since pressing play should be >= count-in (2.0 s) + small pad.
  await page.click('#btn-stop');
  await page.click('#btn-countin');

  // Metronome clicks are scheduled while playing.
  await page.click('#btn-metronome');
  await page.click('#btn-play');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'playing', null, { timeout: 2000 });
  let sawClick = false;
  for (let i = 0; i < 30 && !sawClick; i++) {
    await sleep(45);
    sawClick = await page.evaluate(() => window.__GRS__.engine.clickNodes.size > 0 && window.__GRS__.engine.session.metronome === true);
  }
  check(sawClick, 'metronome click nodes observed during playback');
  await page.click('#btn-stop');
  await page.click('#btn-metronome');
  check(await page.getAttribute('#btn-metronome', 'aria-pressed') === 'false', 'metronome off again');
  // Reset tempo for later tests.
  await page.fill('#tempo-input', '160');
  await page.evaluate(() => window.__GRS__.engine.stop());
});

// ===========================================================================
// 6b. Live transport uses the same performance plan as offline WAV rendering
// ===========================================================================
await step('live playback schedules the same velocity and articulation plan as the offline WAV render', async () => {
  const riff = {
    name: 'Plan Probe', tempo: 200, timeSignature: '4/4', swing: 0,
    steps: [
      { duration: 0.5, notes: [{ string: 2, fret: 3, velocity: 0.3 }] },
      { duration: 0.5, notes: [{ string: 2, fret: 5, articulation: 'hammerOn', velocity: 0.85 }] },
      { duration: 0.5, notes: [{ string: 2, fret: 3, articulation: 'pullOff' }] },
      { duration: 0.5, notes: [{ string: 2, fret: 7, articulation: 'slide' }] },
      { duration: 0.5, notes: [{ string: 6, fret: 0, articulation: 'palmMute', velocity: 0.5 }] },
      { duration: 0.5, notes: [{ string: 5, fret: 5, articulation: 'hammerOn' }] },
    ],
    sound: { preset: 'overdrive', gain: 0.78, distortion: 0.55, tone: 0.6, reverb: 0, delay: 0, sustain: 0.6 },
  };
  const playConfig = await page.evaluate(async (riff) => {
    const G = window.__GRS__;
    G.engine.stop();
    G.applyLoadedDoc(riff, { dirty: true, cursor: null });
    if (!G.engine.amp) await G.engine.ensureContext();
    const synth = await import('/js/synth.js');
    const tl = G.buildTimeline(riff.steps, { tempo: riff.tempo, speed: 1, swing: 0, timeSignature: riff.timeSignature });
    const plan = synth.buildPerformancePlan(tl);
    window.__planExpected = plan.flatMap((p, stepIndex) => p.notes.map((n) => ({
      stepIndex, ...n, durationSec: tl.events[stepIndex].durationSec, startSec: tl.events[stepIndex].startSec,
    })));
    // triggerNote receives the audible subset; the stored plan keeps the resolution metadata too.
    window.__planKeys = ['string', 'fret', 'midi', 'velocity', 'articulation', 'fromMidi', 'variation', 'legatoOut'];
    window.__sessionPlanKeys = [...window.__planKeys, 'requestedArticulation', 'legato', 'stepIndex'];
    window.__liveTriggers = [];
    const amp = G.engine.amp;
    const orig = amp.triggerNote.bind(amp);
    window.__origTrigger = orig;
    amp.triggerNote = (midi, when, dur, velocity, opts = {}) => {
      window.__liveTriggers.push({ midi, when, dur, velocity, ...opts });
      return orig(midi, when, dur, velocity, opts);
    };
    return { ...G.buildPlayConfig(), loop: false, countIn: false, metronome: false, speed: 1 };
  }, riff);
  await page.evaluate(async (cfg) => { await window.__GRS__.engine.play(cfg); }, playConfig);
  await page.waitForFunction(() => window.__liveTriggers.length >= window.__planExpected.length, null, { timeout: 5000 });
  const result = await page.evaluate(() => {
    const G = window.__GRS__;
    const expected = window.__planExpected;
    const live = window.__liveTriggers.slice(0, expected.length);
    const sess = G.engine.session;
    const riffStart = sess ? sess.riffStart : null;
    const sessionPlan = sess
      ? sess.plan.flatMap((p, stepIndex) => p.notes.map((n) => ({ stepIndex, ...n })))
      : [];
    // Stop and restore the instrumented amp before comparing.
    G.engine.stop();
    if (window.__origTrigger) G.engine.amp.triggerNote = window.__origTrigger;
    const mismatches = [];
    for (let i = 0; i < expected.length; i++) {
      const e = expected[i]; const a = live[i];
      if (!a) { mismatches.push(`missing trigger ${i}`); continue; }
      for (const k of window.__planKeys) {
        const x = k === 'velocity' ? +Number(e[k]).toFixed(4) : e[k];
        const y = k === 'velocity' ? +Number(a[k]).toFixed(4) : a[k];
        if (x !== y) mismatches.push(`trigger ${i}.${k}: ${x} !== ${y}`);
      }
      if (a.midi !== e.midi) mismatches.push(`trigger ${i} midi`);
      if (riffStart !== null && Math.abs((a.when - riffStart) - e.startSec) > 0.09) mismatches.push(`trigger ${i} onset offset ${(a.when - riffStart).toFixed(3)} vs ${e.startSec.toFixed(3)}`);
      if (Math.abs(a.dur - e.durationSec) > 0.09) mismatches.push(`trigger ${i} duration ${a.dur.toFixed(3)} vs ${e.durationSec.toFixed(3)}`);
    }
    const planMismatches = [];
    if (sessionPlan.length !== expected.length) planMismatches.push(`length ${sessionPlan.length} vs ${expected.length}`);
    for (let i = 0; i < Math.min(sessionPlan.length, expected.length); i++) {
      for (const k of window.__sessionPlanKeys) {
        const x = k === 'velocity' ? +Number(expected[i][k]).toFixed(4) : expected[i][k];
        const y = k === 'velocity' ? +Number(sessionPlan[i][k]).toFixed(4) : sessionPlan[i][k];
        if (x !== y) planMismatches.push(`plan ${i}.${k}: ${x} !== ${y}`);
      }
    }
    return {
      liveCount: window.__liveTriggers.length, expectedCount: expected.length, mismatches, planMismatches,
      sequence: expected.map((n) => `${n.midi}:${n.articulation}:${n.velocity.toFixed(2)}:v${n.variation}:from${n.fromMidi}`),
      engineState: G.engine.getState(),
    };
  });
  check(result.expectedCount === 6, `expected 6 planned notes (${result.expectedCount})`);
  check(result.mismatches.length === 0, `live triggers match plan: ${result.mismatches.join('; ')}`);
  check(result.planMismatches.length === 0, `live session plan matches offline plan: ${result.planMismatches.join('; ')}`);
  check(result.engineState === 'stopped', 'engine stopped after plan capture');
  // Sanity: the plan really did exercise hammer-on, pull-off, slide, palm mute, velocity and fallback.
  check(result.sequence[0].startsWith('62:normal:0.30'), `soft picked note (${result.sequence[0]})`);
  check(result.sequence[1].startsWith('64:hammerOn:0.85') && result.sequence[1].includes('from62'), `hammer-on up (${result.sequence[1]})`);
  check(result.sequence[2].startsWith('62:pullOff:') && result.sequence[2].includes('from64'), `pull-off down (${result.sequence[2]})`);
  check(result.sequence[3].startsWith('66:slide:') && result.sequence[3].includes('from62'), `slide from previous note (${result.sequence[3]})`);
  check(result.sequence[4].startsWith('40:palmMute:0.50') && result.sequence[4].includes('fromnull'), `palm-muted note (${result.sequence[4]})`);
  check(result.sequence[5].startsWith('50:normal:') && result.sequence[5].includes('fromnull'), `hammer-on without a previous note falls back to normal (${result.sequence[5]})`);
});

// ===========================================================================
// 6c. Optional sample-based instrument engine (CC0 recordings + procedural fallback)
// ===========================================================================
await step('sample engine plays CC0 recordings through the amp chain with pitch, feel, knobs and fallback', async () => {
  const metrics = await page.evaluate(async () => {
    const G = window.__GRS__;
    const sr = 44100;
    const KNOBS = {
      clean: { gain: 0.78, distortion: 0.12, tone: 0.68, reverb: 0.22, delay: 0.12, sustain: 0.55 },
      overdrive: { gain: 0.78, distortion: 0.55, tone: 0.6, reverb: 0.18, delay: 0.12, sustain: 0.6 },
      distortion: { gain: 0.82, distortion: 0.78, tone: 0.58, reverb: 0.12, delay: 0.08, sustain: 0.62 },
      bass: { gain: 0.82, distortion: 0.2, tone: 0.55, reverb: 0.04, delay: 0, sustain: 0.65 },
    };
    const DRY = { gain: 0.7, distortion: 0.05, tone: 0.6, reverb: 0, delay: 0, sustain: 0.6 };
    const makeRiff = (preset, steps, opts = {}) => ({
      name: 'sample-probe', tempo: opts.tempo || 100, timeSignature: '4/4', swing: 0, steps,
      sound: { preset, ...(opts.dry ? DRY : KNOBS[preset]), ...(opts.knob || {}), engine: opts.engine === undefined ? 'sample' : opts.engine },
    });
    const render = (preset, steps, opts) => G.renderRiffOffline(makeRiff(preset, steps, opts));
    const diffRms = (a, b, startSec = 0, endSec = 1.5) => {
      const x = a[0]; const y = b[0];
      const i0 = Math.max(0, Math.round(startSec * sr)); const i1 = Math.min(x.length, y.length, Math.round(endSec * sr));
      let d = 0; let e = 0;
      for (let i = i0; i < i1; i++) { const z = x[i] - y[i]; d += z * z; e += x[i] * x[i] + y[i] * y[i]; }
      return Math.sqrt(d / Math.max(1, i1 - i0)) / Math.sqrt(e / Math.max(1, 2 * (i1 - i0)) || 1);
    };
    const segRms = (r, a, b) => {
      const x = r.channels[0]; let s = 0; let n = 0;
      for (let i = Math.round(a * sr); i < Math.min(x.length, Math.round(b * sr)); i++) { s += x[i] * x[i]; n++; }
      return Math.sqrt(s / Math.max(1, n));
    };
    const rmsOf = (r) => Math.sqrt(r.channels[0].reduce((s, v) => s + v * v, 0) / r.channels[0].length);
    const detectAt = (x, f0, startSec, lenN = 8192) => {
      const begin = Math.round(startSec * sr);
      const len = Math.min(lenN, x.length - begin - Math.ceil(sr / (f0 * 0.72)) - 2);
      const lagMin = Math.floor(sr / (f0 * 1.35)); const lagMax = Math.ceil(sr / (f0 * 0.72));
      const score = (lag) => {
        let s = 0; let e1 = 0; let e2 = 0; const n = len - lag;
        for (let i = 0; i < n; i++) { const a = x[begin + i]; const b = x[begin + i + lag]; s += a * b; e1 += a * a; e2 += b * b; }
        return s / Math.sqrt((e1 * e2) || 1);
      };
      let best = lagMin; let bs = -Infinity;
      for (let lag = lagMin; lag <= lagMax; lag++) { const sc = score(lag); if (sc > bs) { bs = sc; best = lag; } }
      const y0 = score(best - 1); const y1 = score(best); const y2 = score(best + 1);
      const denom = y0 - 2 * y1 + y2;
      const refined = best + (Math.abs(denom) > 1e-12 ? 0.5 * (y0 - y2) / denom : 0);
      return { freq: sr / refined, score: bs };
    };
    const out = { presets: {}, pitch: [], bassPitch: [] };

    // 1. All four presets render audible, finite sample-based audio through the
    // shared amp chain; sample mode differs from the procedural model.
    for (const preset of Object.keys(KNOBS)) {
      const step = preset === 'bass'
        ? [{ duration: 1, notes: [{ string: 4, fret: 2 }] }]
        : [{ duration: 1, notes: [{ string: 2, fret: 3 }] }];
      const res = await render(preset, step);
      const a = window.__A.analyze(res.channels, res.sampleRate, preset === 'bass' ? 164.8138 : 293.6648);
      const proc = await render(preset, step, { engine: 'procedural' });
      out.presets[preset] = {
        rms: a.rms, peak: a.peak, crest: a.crest, centroid: a.centroid, hiRatio: a.hiRatio, subRatio: a.subRatio,
        finite: a.finite, channels: a.channels, sampleRate: res.sampleRate, durationSec: res.durationSec,
        sampleVoices: res.sampleVoices, proceduralVoices: res.proceduralVoices,
        diff: diffRms(res.channels, proc.channels, 0, 1.5),
      };
    }

    // 2. Pitch accuracy across the guitar fretboard (nearest root + tuning comp).
    const pitchCases = [
      [{ string: 6, fret: 0 }, 82.4069, 'E2'], [{ string: 6, fret: 3 }, 97.9989, 'G2'],
      [{ string: 4, fret: 2 }, 164.8138, 'E3'], [{ string: 2, fret: 3 }, 293.6648, 'D4'],
      [{ string: 1, fret: 12 }, 659.2551, 'E5'], [{ string: 1, fret: 24 }, 1318.5102, 'E6'],
    ];
    for (const [note, f0, label] of pitchCases) {
      const res = await render('clean', [{ duration: 1, notes: [note] }], { dry: true });
      const p = window.__A.detectPitch(res.channels[0], res.sampleRate, f0);
      out.pitch.push({
        label, freq: p.freq, cents: 1200 * Math.log2(p.freq / f0), score: p.score,
        sampleVoices: res.sampleVoices, proceduralVoices: res.proceduralVoices,
      });
    }
    // Bass keeps its sub-octave layer, both from the bass bank.
    for (const [note, f0, label] of [[{ string: 5, fret: 0 }, 110, 'A2'], [{ string: 6, fret: 0 }, 82.4069, 'E2']]) {
      const res = await render('bass', [{ duration: 1, notes: [note] }], { dry: true });
      const p = window.__A.detectPitch(res.channels[0], res.sampleRate, f0);
      out.bassPitch.push({
        label, freq: p.freq, cents: 1200 * Math.log2(p.freq / f0), score: p.score,
        sampleVoices: res.sampleVoices, proceduralVoices: res.proceduralVoices,
      });
    }

    // 3. Velocity, palm mute, legato and slide.
    const soft = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3, velocity: 0.3 }] }], { dry: true });
    const loud = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3, velocity: 1 }] }], { dry: true });
    out.velocity = { softRms: rmsOf(soft), loudRms: rmsOf(loud), diff: diffRms(soft.channels, loud.channels, 0, 1.2) };
    const normal = await render('overdrive', [{ duration: 1, notes: [{ string: 6, fret: 0, velocity: 0.85 }] }], { dry: true, tempo: 100 });
    const palm = await render('overdrive', [{ duration: 1, notes: [{ string: 6, fret: 0, velocity: 0.85, articulation: 'palmMute' }] }], { dry: true, tempo: 100 });
    out.palm = {
      normalLate: segRms(normal, 0.41, 0.65), palmLate: segRms(palm, 0.41, 0.65),
      palmEarly: segRms(palm, 0.06, 0.2), diff: diffRms(normal.channels, palm.channels, 0, 0.8),
    };
    const legatoSteps = [
      { duration: 0.5, notes: [{ string: 2, fret: 3 }] },
      { duration: 0.5, notes: [{ string: 2, fret: 5, articulation: 'hammerOn' }] },
      { duration: 0.5, notes: [{ string: 2, fret: 3, articulation: 'pullOff' }] },
    ];
    const pickedSteps = [
      { duration: 0.5, notes: [{ string: 2, fret: 3 }] },
      { duration: 0.5, notes: [{ string: 2, fret: 5 }] },
      { duration: 0.5, notes: [{ string: 2, fret: 3 }] },
    ];
    const legato = await render('overdrive', legatoSteps, { dry: true, tempo: 180 });
    const picked = await render('overdrive', pickedSteps, { dry: true, tempo: 180 });
    out.legato = {
      diff: diffRms(legato.channels, picked.channels, 0.06, 1.0),
      sampleVoices: legato.sampleVoices, proceduralVoices: legato.proceduralVoices,
    };
    const slideRiff = await render('clean', [
      { duration: 1, notes: [{ string: 2, fret: 3 }] },
      { duration: 1, notes: [{ string: 2, fret: 7, articulation: 'slide' }] },
    ], { dry: true, tempo: 120 });
    const pickedSlideRiff = await render('clean', [
      { duration: 1, notes: [{ string: 2, fret: 3 }] },
      { duration: 1, notes: [{ string: 2, fret: 7 }] },
    ], { dry: true, tempo: 120 });
    const secondStart = 0.06 + 0.5;
    const slideStart = detectAt(slideRiff.channels[0], 369.9944, secondStart + 0.003, 4096);
    const slideSettled = detectAt(slideRiff.channels[0], 369.9944, secondStart + 0.16, 8192);
    out.slide = {
      startHz: slideStart.freq, startScore: slideStart.score,
      settledHz: slideSettled.freq, settledScore: slideSettled.score,
      diff: diffRms(slideRiff.channels, pickedSlideRiff.channels, secondStart, secondStart + 0.4),
    };

    // 4. Repeated-note variation (round robin + micro variation) and determinism.
    const repSteps = Array.from({ length: 4 }, () => ({ duration: 0.5, notes: [{ string: 2, fret: 3, velocity: 0.8 }] }));
    const rep = await render('clean', repSteps, { dry: true, tempo: 180 });
    const rx = rep.channels[0]; const stepSec = 1 / 6;
    const pairDiff = (aStart, bStart, lenSec = 0.12) => {
      const n = Math.round(lenSec * sr); const a = Math.round(aStart * sr); const b = Math.round(bStart * sr);
      let d = 0; let e = 0;
      for (let i = 0; i < n; i++) { const u = rx[a + i]; const v = rx[b + i]; d += (u - v) ** 2; e += u * u + v * v; }
      return Math.sqrt(d / n) / Math.sqrt(e / (2 * n) || 1);
    };
    const repSegs = [0, 1, 2, 3].map((i) => {
      let s = 0; const n = Math.round(0.12 * sr); const st = Math.round((0.07 + i * stepSec) * sr);
      for (let j = 0; j < n; j++) s += rx[st + j] * rx[st + j];
      return Math.sqrt(s / n);
    });
    out.repeat = { segs: repSegs, diff01: pairDiff(0.07, 0.07 + stepSec), diff02: pairDiff(0.07, 0.07 + 2 * stepSec), sampleVoices: rep.sampleVoices };
    const detA = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], { dry: true });
    const detB = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], { dry: true });
    out.determinism = diffRms(detA.channels, detB.channels, 0, 1.5);

    // 5. Knobs still shape sample-mode tone (tone, gain, sustain, reverb/delay).
    const toneDark = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], { dry: true, knob: { tone: 0.1 } });
    const toneBright = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], { dry: true, knob: { tone: 0.95 } });
    const da = window.__A.analyze(toneDark.channels, toneDark.sampleRate, 293.6648);
    const ba = window.__A.analyze(toneBright.channels, toneBright.sampleRate, 293.6648);
    out.tone = { darkCentroid: da.centroid, brightCentroid: ba.centroid, darkHi: da.hiRatio, brightHi: ba.hiRatio };
    const gainQuiet = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], { dry: true, knob: { gain: 0.3 } });
    const gainLoud = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], { dry: true, knob: { gain: 1.0 } });
    out.gain = { quiet: rmsOf(gainQuiet), loud: rmsOf(gainLoud) };
    const susLo = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], { dry: true, knob: { sustain: 0 } });
    const susHi = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], { dry: true, knob: { sustain: 1 } });
    out.sustain = {
      lo: window.__A.analyze(susLo.channels, susLo.sampleRate, 293.6648).lateRms,
      hi: window.__A.analyze(susHi.channels, susHi.sampleRate, 293.6648).lateRms,
    };
    const fxDry = await render('clean', [{ duration: 0.5, notes: [{ string: 2, fret: 3 }] }], { dry: true, knob: { reverb: 0, delay: 0 }, tempo: 100 });
    const fxWet = await render('clean', [{ duration: 0.5, notes: [{ string: 2, fret: 3 }] }], { dry: true, knob: { reverb: 0.9, delay: 0.6 }, tempo: 100 });
    out.fx = { dryTail: segRms(fxDry, 1.6, 2.2), wetTail: segRms(fxWet, 1.6, 2.2) };

    // 6. Bank selection details exposed by the samples module.
    const samples = await import('/js/samples.js');
    const manifest = await samples.loadSampleManifest();
    const v0 = samples.chooseSample(manifest.banks.guitar, 64, { variation: 0 });
    const v1 = samples.chooseSample(manifest.banks.guitar, 64, { variation: 1 });
    const v2 = samples.chooseSample(manifest.banks.guitar, 64, { variation: 2 });
    out.choose = {
      files: [v0.sample.file, v1.sample.file, v2.sample.file],
      rates: [v0.playbackRate, v1.playbackRate, v2.playbackRate],
      gains: [v0.gain, v1.gain, v2.gain],
      bassOut: samples.chooseSample(manifest.banks.bass, 88, { variation: 0 }),
    };

    // 7. Fallback: bass notes above the sampled range use the procedural pluck;
    // a missing sample manifest falls back for every note instead of silencing.
    const bassHigh = await render('bass', [{ duration: 1, notes: [{ string: 1, fret: 24 }] }], { dry: true });
    out.bassHigh = {
      sampleVoices: bassHigh.sampleVoices, proceduralVoices: bassHigh.proceduralVoices,
      rms: rmsOf(bassHigh), finite: bassHigh.channels.every((ch) => ch.every(Number.isFinite)),
    };
    const emptyManifestUrl = 'data:application/json,' + encodeURIComponent(JSON.stringify({ version: 1, banks: {} }));
    const failed = await render('clean', [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], { dry: true });
    const failedLoad = await G.renderRiffOffline(
      makeRiff('clean', [{ duration: 1, notes: [{ string: 2, fret: 3 }] }], { dry: true }),
      { sampleLoadOptions: { forceReload: true, manifestUrl: emptyManifestUrl } },
    );
    out.fallbackLoad = {
      sampleVoices: failedLoad.sampleVoices, proceduralVoices: failedLoad.proceduralVoices,
      rms: rmsOf(failedLoad), finite: failedLoad.channels.every((ch) => ch.every(Number.isFinite)),
    };
    // Restore the real manifest in the module cache for later steps.
    await samples.loadSampleManifest({ forceReload: true });
    return out;
  });

  // Presets: audible, finite, stereo 44.1 kHz, paid-for samples only (no synth voices).
  for (const [preset, m] of Object.entries(metrics.presets)) {
    check(m.finite, `${preset}: finite sample audio`);
    check(m.channels === 2 && m.sampleRate === 44100, `${preset}: stereo 44.1 kHz`);
    check(m.rms > 0.03, `${preset}: non-silent RMS ${m.rms.toFixed(4)}`);
    check(m.peak > 0.1 && m.peak <= 0.99, `${preset}: healthy peak ${m.peak.toFixed(3)}`);
    check(m.durationSec > 3.0 && m.durationSec < 3.2, `${preset}: duration ${m.durationSec}`);
    check(m.sampleVoices > 0 && m.proceduralVoices === 0, `${preset}: used sample voices (${m.sampleVoices}/${m.proceduralVoices})`);
    check(m.diff > 0.2, `${preset}: sample output differs from procedural model (${m.diff.toFixed(2)})`);
  }
  const pm = metrics.presets;
  check(pm.overdrive.rms > pm.clean.rms * 1.2, `sample overdrive louder than clean (${pm.overdrive.rms.toFixed(3)} vs ${pm.clean.rms.toFixed(3)})`);
  check(pm.distortion.rms > pm.clean.rms * 1.3, `sample distortion louder than clean (${pm.distortion.rms.toFixed(3)} vs ${pm.clean.rms.toFixed(3)})`);
  check(pm.bass.subRatio > 0.0025 && pm.clean.subRatio < 0.0005, `sample bass sub-octave layer (${pm.bass.subRatio.toFixed(4)})`);
  const sig = (m) => `${(m.centroid / 100).toFixed(1)}|${(m.crest * 10).toFixed(1)}|${(m.hiRatio * 100).toFixed(1)}|${(m.subRatio * 1000).toFixed(0)}`;
  check(new Set(Object.values(metrics.presets).map(sig)).size === 4, 'sample presets keep distinct spectral signatures');

  // Pitch accuracy.
  for (const p of metrics.pitch) {
    check(p.sampleVoices === 1 && p.proceduralVoices === 0, `${p.label}: sample voice (${p.sampleVoices}/${p.proceduralVoices})`);
    check(p.score > 0.8, `${p.label}: periodicity ${p.score.toFixed(2)}`);
    check(Math.abs(p.cents) < 12, `${p.label}: pitch ${p.freq.toFixed(2)} Hz (${p.cents.toFixed(1)} cents)`);
  }
  for (const p of metrics.bassPitch) {
    check(p.sampleVoices === 2 && p.proceduralVoices === 0, `bass ${p.label}: main+sub from samples (${p.sampleVoices}/${p.proceduralVoices})`);
    check(p.score > 0.65, `bass ${p.label}: periodicity ${p.score.toFixed(2)}`);
    check(Math.abs(p.cents) < 12, `bass ${p.label}: pitch ${p.freq.toFixed(2)} Hz (${p.cents.toFixed(1)} cents)`);
  }

  // Feel and articulation controls.
  check(metrics.velocity.loudRms > metrics.velocity.softRms * 2, `velocity scales level (${metrics.velocity.softRms.toFixed(4)} -> ${metrics.velocity.loudRms.toFixed(4)})`);
  check(metrics.velocity.diff > 0.1, 'velocity changes the sample render');
  check(metrics.palm.palmLate < metrics.palm.normalLate * 0.1 && metrics.palm.palmEarly > 0.02 && metrics.palm.diff > 0.1, `palm mute damps the sample (${metrics.palm.normalLate.toFixed(4)} -> ${metrics.palm.palmLate.toFixed(4)})`);
  check(metrics.legato.sampleVoices === 3 && metrics.legato.proceduralVoices === 0 && metrics.legato.diff > 0.05, `legato run uses samples and sounds different from picked (${metrics.legato.diff.toFixed(3)})`);
  check(metrics.slide.startHz < 369.9944 * 0.95 && Math.abs(metrics.slide.settledHz - 369.9944) / 369.9944 < 0.05 && metrics.slide.diff > 0.02, `slide glides from previous pitch (${metrics.slide.startHz.toFixed(1)} -> ${metrics.slide.settledHz.toFixed(1)} Hz)`);
  check(metrics.repeat.sampleVoices === 4 && metrics.repeat.diff01 > 0.05 && metrics.repeat.diff02 > 0.01, `repeated sample notes vary (${metrics.repeat.diff01.toFixed(2)} / ${metrics.repeat.diff02.toFixed(2)})`);
  check(metrics.determinism < 1e-6, `offline sample render deterministic (${metrics.determinism})`);

  // Knobs.
  check(metrics.tone.brightCentroid > metrics.tone.darkCentroid * 1.2 && metrics.tone.brightHi > metrics.tone.darkHi * 1.5, `sample tone knob brightens (${metrics.tone.darkCentroid.toFixed(0)} -> ${metrics.tone.brightCentroid.toFixed(0)} Hz)`);
  check(metrics.gain.loud > metrics.gain.quiet * 1.2, `sample gain knob raises level (${metrics.gain.quiet.toFixed(4)} -> ${metrics.gain.loud.toFixed(4)})`);
  check(metrics.sustain.hi > metrics.sustain.lo * 1.5, `sample sustain knob holds the note (${metrics.sustain.lo.toFixed(4)} -> ${metrics.sustain.hi.toFixed(4)})`);
  check(metrics.fx.wetTail > 0.0005 && metrics.fx.wetTail > metrics.fx.dryTail * 5, `sample reverb/delay tail (${metrics.fx.dryTail.toExponential(2)} -> ${metrics.fx.wetTail.toFixed(4)})`);

  // Selection/round robin and fallbacks.
  check(metrics.choose.files.join() === 'guitar/g64_rr1.wav,guitar/g64_rr2.wav,guitar/g64_rr1.wav', `round robin files ${metrics.choose.files.join()}`);
  check(metrics.choose.rates[0] !== metrics.choose.rates[2] && metrics.choose.gains[0] !== metrics.choose.gains[2], 'variation micro-detune/gain differs between takes');
  check(metrics.choose.bassOut === null, 'bass above sampled range selects no sample');
  check(metrics.bassHigh.sampleVoices === 0 && metrics.bassHigh.proceduralVoices === 2 && metrics.bassHigh.rms > 0.01 && metrics.bassHigh.finite, `bass high note falls back to synth (${metrics.bassHigh.sampleVoices}/${metrics.bassHigh.proceduralVoices}, rms ${metrics.bassHigh.rms.toFixed(3)})`);
  check(metrics.fallbackLoad.sampleVoices === 0 && metrics.fallbackLoad.proceduralVoices === 1 && metrics.fallbackLoad.rms > 0.01 && metrics.fallbackLoad.finite, `missing bank falls back to synth (rms ${metrics.fallbackLoad.rms.toFixed(3)})`);
});

await step('sample engine UI, live playback, WAV/MIDI export and saved document wiring work', async () => {
  await page.evaluate(() => window.__GRS__.engine.stop());
  const legacyUi = await page.evaluate(() => ({
    engine: window.__GRS__.riff.sound.engine,
    pressed: document.querySelector('#engine-buttons [data-engine="procedural"]').getAttribute('aria-pressed'),
    hint: document.querySelector('#engine-hint').textContent,
    playEngine: window.__GRS__.buildPlayConfig().sound.engine,
  }));
  check(legacyUi.engine === 'procedural' && legacyUi.pressed === 'true' && /Procedural synth/.test(legacyUi.hint), `procedural is the default engine (${JSON.stringify(legacyUi)})`);
  check(legacyUi.playEngine === 'procedural', 'play config defaults to procedural');

  // Select samples in the UI: bank preloads, selector state and hug feedback update.
  await page.click('#engine-buttons [data-engine="sample"]');
  await page.waitForFunction(() => window.__GRS__.state.engineStatus === 'ready' && document.querySelector('#engine-buttons [data-engine="sample"]').getAttribute('aria-pressed') === 'true', null, { timeout: 20000 });
  let ui = await page.evaluate(() => {
    const G = window.__GRS__;
    return {
      engine: G.riff.sound.engine, pressedProc: document.querySelector('#engine-buttons [data-engine="procedural"]').getAttribute('aria-pressed'),
      pressedSample: document.querySelector('#engine-buttons [data-engine="sample"]').getAttribute('aria-pressed'),
      hint: document.querySelector('#engine-hint').textContent, playEngine: G.buildPlayConfig().sound.engine,
      ampEngine: G.engine.amp?.engine || null, status: G.state.engineStatus,
    };
  });
  check(ui.engine === 'sample' && ui.pressedProc === 'false' && ui.pressedSample === 'true', 'sample engine button selected');
  check(ui.playEngine === 'sample' && ui.ampEngine === 'sample' && /Sample engine/.test(ui.hint) && /Electric guitar/.test(ui.hint), `sample UI state ${JSON.stringify(ui)}`);

  // Changing preset keeps the chosen engine and loads that preset's bank.
  await page.click('.preset-btn[data-preset="bass"]');
  await page.waitForFunction(() => window.__GRS__.state.engineStatus === 'ready' && /Electric bass/.test(document.querySelector('#engine-hint').textContent), null, { timeout: 20000 });
  ui = await page.evaluate(() => {
    const G = window.__GRS__;
    return { preset: G.riff.sound.preset, engine: G.riff.sound.engine, hint: document.querySelector('#engine-hint').textContent, playEngine: G.buildPlayConfig().sound.engine };
  });
  check(ui.preset === 'bass' && ui.engine === 'sample' && ui.playEngine === 'sample' && /Electric bass/.test(ui.hint), `preset switch preserves sample engine (${JSON.stringify(ui)})`);

  // Load a sample-engine riff and play live: triggers must come from the bass
  // sample bank and drive real audio output.
  const liveRiff = {
    name: 'Sample Live', tempo: 120, timeSignature: '4/4', swing: 0,
    steps: [
      { duration: 1, notes: [{ string: 4, fret: 2 }] },
      { duration: 1, notes: [{ string: 5, fret: 0, articulation: 'palmMute' }] },
    ],
    sound: { preset: 'bass', ...PRESET_KNOBS.bass, engine: 'sample' },
  };
  await page.evaluate((riff) => {
    const G = window.__GRS__;
    G.engine.stop();
    G.applyLoadedDoc(riff, { dirty: true, cursor: null });
    if (!G.engine.amp) throw new Error('engine context not created');
    const amp = G.engine.amp;
    window.__sampleOrigTrigger = amp.triggerNote.bind(amp);
    window.__sampleTriggers = [];
    amp.triggerNote = (...args) => {
      const layers = window.__sampleOrigTrigger(...args);
      for (const v of layers) if (v.sourceInfo) window.__sampleTriggers.push(v.sourceInfo);
      return layers;
    };
    if (!window.__sampleAn) {
      window.__sampleAn = G.engine.ctx.createAnalyser();
      window.__sampleAn.fftSize = 2048;
      amp.master.connect(window.__sampleAn);
    }
  }, liveRiff);
  await page.click('#btn-play');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'playing', null, { timeout: 5000 });
  await page.waitForFunction(() => window.__sampleTriggers.length >= 4, null, { timeout: 5000 });
  await sleep(180);
  const live = await page.evaluate(() => {
    const G = window.__GRS__;
    const e = G.engine;
    const buf = new Float32Array(window.__sampleAn.fftSize);
    window.__sampleAn.getFloatTimeDomainData(buf);
    let s = 0; for (const v of buf) s += v * v;
    const triggers = window.__sampleTriggers.slice(0, 4).map((t) => ({ ...t }));
    e.stop();
    if (window.__sampleOrigTrigger) {
      e.amp.triggerNote = window.__sampleOrigTrigger;
      window.__sampleOrigTrigger = null;
    }
    return {
      rms: Math.sqrt(s / buf.length), ctx: e.ctx.state, triggers, active: e.amp.activeCount,
      docEngine: G.riff.sound.engine, docPreset: G.riff.sound.preset, playEngine: G.buildPlayConfig().sound.engine,
    };
  });
  check(live.rms > 0.01 && live.ctx === 'running', `live sample playback is audible (rms ${live.rms.toFixed(4)}, ctx ${live.ctx})`);
  check(live.docEngine === 'sample' && live.playEngine === 'sample' && live.docPreset === 'bass', 'sample riff document keeps engine after load');
  check(live.triggers.length === 4, `live bass notes triggered main+sub layers (${live.triggers.length})`);
  check(live.triggers.every((t) => t.source === 'sample' && /^bass\/b\\d+_rr[12]\\.wav$/.test(t.sampleFile) && t.rootMidi !== null), `live triggers use bass samples ${JSON.stringify(live.triggers)}`);
  check(live.triggers.some((t) => t.articulation === 'palmMute'), 'live sample playback keeps palm-mute articulation');
  check(live.triggers.map((t) => t.midi).join(',') === '52,40,45,33', `main+sub midi order ${live.triggers.map((t) => t.midi).join(',')}`);

  // Offline render of the same riff uses samples and keeps the WAV/MIDI export.
  const offline = await page.evaluate(async (riff) => {
    const G = window.__GRS__;
    const res = await G.renderRiffOffline(riff);
    const rms = Math.sqrt(res.channels[0].reduce((s, v) => s + v * v, 0) / res.channels[0].length);
    const midi = G.exportMidi();
    return { sampleVoices: res.sampleVoices, proceduralVoices: res.proceduralVoices, rms, dur: res.durationSec, totalBeats: res.timeline.totalBeats, noteCount: midi.noteCount, midiBytes: midi.bytes.length };
  }, liveRiff);
  check(offline.sampleVoices === 4 && offline.proceduralVoices === 0 && offline.rms > 0.01, `offline sample export uses samples (rms ${offline.rms.toFixed(3)})`);
  check(offline.noteCount === 2 && offline.midiBytes > 20 && offline.totalBeats === 2, `MIDI export works for sample riff (${offline.noteCount} notes)`);

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 60000 }),
    page.click('#btn-export-wav'),
  ]);
  check(download.suggestedFilename() === 'Sample-Live.wav', `sample WAV filename ${download.suggestedFilename()}`);
  const wavPath = path.join(ARTIFACTS, 'sample-export.wav');
  await download.saveAs(wavPath);
  const buf = await fs.readFile(wavPath);
  check(buf.length > 100000 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE', 'sample WAV header');
  check(buf.readUInt16LE(22) === 2 && buf.readUInt32LE(24) === 44100 && buf.readUInt16LE(34) === 16, 'sample WAV is stereo 16-bit 44.1 kHz');
  const frames = buf.readUInt32LE(40) / 4;
  const dur = frames / 44100;
  check(Math.abs(dur - (0.06 + 1.0 + 2.4)) < 0.02, `sample WAV duration ${dur.toFixed(3)}s`);
  let sum = 0;
  for (let i = 0; i < frames; i++) { const l = buf.readInt16LE(44 + i * 4) / 32768; const r = buf.readInt16LE(46 + i * 4) / 32768; sum += l * l + r * r; }
  const wavRms = Math.sqrt(sum / (frames * 2));
  check(wavRms > 0.02, `sample WAV is audible (rms ${wavRms.toFixed(4)})`);
  check((await page.locator('.toast.success').last().textContent()).includes('WAV exported'), 'sample WAV toast shown');

  // Back to the procedural engine in the UI: sound + amp revert.
  await page.click('#engine-buttons [data-engine="procedural"]');
  await page.waitForFunction(() => window.__GRS__.riff.sound.engine === 'procedural' && window.__GRS__.engine.amp?.engine === 'procedural', null, { timeout: 3000 });
  const back = await page.evaluate(() => ({
    engine: window.__GRS__.riff.sound.engine, ampEngine: window.__GRS__.engine.amp.engine,
    pressed: document.querySelector('#engine-buttons [data-engine="procedural"]').getAttribute('aria-pressed'),
    hint: document.querySelector('#engine-hint').textContent, playEngine: window.__GRS__.buildPlayConfig().sound.engine,
  }));
  check(back.engine === 'procedural' && back.ampEngine === 'procedural' && back.pressed === 'true' && back.playEngine === 'procedural' && /Procedural synth/.test(back.hint), `procedural engine restored ${JSON.stringify(back)}`);
  await page.evaluate(() => window.__GRS__.engine.stop());
});

// ===========================================================================
// 7. Library, saving, reloading, fresh-browser load, Save As/delete, server restart
// ===========================================================================
function parseMidiFile(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o, n) => String.fromCharCode(...bytes.subarray(o, o + n));
  check(tag(0, 4) === 'MThd', 'MThd header');
  check(dv.getUint32(4) === 6, 'header length');
  const format = dv.getUint16(8); const tracks = dv.getUint16(10); const division = dv.getUint16(12);
  let off = 14;
  check(tag(off, 4) === 'MTrk', 'MTrk chunk');
  const trackLen = dv.getUint32(off + 4);
  let p = off + 8; const end = p + trackLen;
  check(end === bytes.length, `track length ${trackLen} vs file ${bytes.length}`);
  let tick = 0; let running = 0; let sawEot = false;
  const notes = []; const metas = []; const programs = []; const open = new Map();
  const readVlq = () => { let v = 0; for (let i = 0; i < 4; i++) { const b = bytes[p++]; v = (v << 7) | (b & 0x7f); if (!(b & 0x80)) break; } return v; };
  while (p < end) {
    tick += readVlq();
    let status = bytes[p];
    if (status & 0x80) p++; else status = running;
    if (status === 0xff) {
      const type = bytes[p++]; const len = readVlq(); const data = Array.from(bytes.subarray(p, p + len)); p += len;
      metas.push({ tick, type, data });
      if (type === 0x2f) { sawEot = true; break; }
      continue;
    }
    running = status;
    const kind = status & 0xf0;
    if (kind === 0xc0 || kind === 0xd0) { const d = bytes[p++]; if (kind === 0xc0) programs.push({ tick, program: d }); }
    else {
      const a = bytes[p++]; const b = bytes[p++];
      if (kind === 0x90 && b > 0) { if (!open.has(a)) open.set(a, []); open.get(a).push({ start: tick, velocity: b }); }
      else if (kind === 0x80 || (kind === 0x90 && b === 0)) { const list = open.get(a); if (list && list.length) { const n = list.shift(); notes.push({ midi: a, start: n.start, end: tick, velocity: n.velocity }); } }
    }
  }
  check(sawEot, 'end-of-track meta event');
  return { format, tracks, division, notes, metas, programs, sawEot };
}

let savedId = null;
const SAVED_NAME = 'E2E Saved Riff';
await step('library example loads with its settings, edits, saves to JSON and restores after reload', async () => {
  await page.click('[data-action="load-example"][data-id="example-iron-tempest"]');
  let s = await stateOf(page);
  check(s.name === 'Iron Tempest' && s.steps === 46 && s.tempo === 168 && s.preset === 'distortion' && s.timeSignature === '4/4', `example state ${JSON.stringify({ name: s.name, steps: s.steps, tempo: s.tempo, preset: s.preset })}`);
  const ui = await page.evaluate(() => ({
    tempoInput: document.querySelector('#tempo-input').value, tempoSlider: document.querySelector('#tempo-slider').value,
    pressed: document.querySelector('.preset-btn[aria-pressed="true"]')?.dataset.preset, blurb: document.querySelector('#preset-blurb').textContent,
    root: document.querySelector('#theory-root').value, scale: document.querySelector('#theory-scale').value, style: document.querySelector('#riff-style').value,
    gain: document.querySelector('#knob-gain').value, distortion: document.querySelector('#knob-distortion').value, tone: document.querySelector('#knob-tone').value,
    swing: document.querySelector('#swing-value').textContent, tabNotes: document.querySelectorAll('.tab-note').length, saveStatus: document.querySelector('#save-status').dataset.state,
    selectedNotes: document.querySelectorAll('.fb-cell.is-selected-note').length,
  }));
  check(ui.tempoInput === '168' && ui.tempoSlider === '168', 'tempo UI reflects example');
  check(ui.pressed === 'distortion' && /high-gain/i.test(ui.blurb), 'preset UI reflects example');
  check(ui.root === 'E' && ui.scale === 'naturalMinor' && ui.style === 'Heavy Metal', `theory/style UI (${ui.root} ${ui.scale} ${ui.style})`);
  check(ui.gain === '85' && ui.distortion === '82' && ui.tone === '56', `knobs reflect example (${ui.gain}/${ui.distortion}/${ui.tone})`);
  check(ui.swing === '0%' && ui.tabNotes === 106, `swing and tab notes (${ui.swing}, ${ui.tabNotes})`);
  check(ui.saveStatus === 'dirty', 'loaded example is marked unsaved');
  // The example riff is original and fully editable: append an eighth-note low E.
  await page.click('#btn-new-step');
  await page.click('#duration-buttons [data-duration="0.5"]');
  await clickFret(page, 6, 0);
  s = await stateOf(page);
  check(s.steps === 47 && s.stepNotes[46].notes.join() === '6:0' && s.stepNotes[46].duration === 0.5, `appended edited step ${JSON.stringify(s.stepNotes[46])}`);
  // Rename and save.
  await page.fill('#riff-name', SAVED_NAME);
  await page.click('#btn-save');
  await page.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'saved', null, { timeout: 10000 });
  await page.waitForFunction(() => window.__GRS__.state.savedRiffs.length === 1, null, { timeout: 5000 });
  s = await stateOf(page);
  savedId = s.currentId;
  check(savedId && s.dirty === false && s.name === SAVED_NAME, `saved state id=${savedId} dirty=${s.dirty}`);
  check((await page.textContent('#save-status-text')).includes('Saved'), 'save status text');
  // Server JSON API + on-disk file contain the riff.
  const riffs = await apiRiffs();
  check(riffs.length === 1 && riffs[0].id === savedId && riffs[0].name === SAVED_NAME && riffs[0].steps.length === 47 && riffs[0].tempo === 168 && riffs[0].sound.preset === 'distortion', 'server API record');
  const disk = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  check(disk.version === 1 && disk.riffs.length === 1 && disk.riffs[0].name === SAVED_NAME && disk.riffs[0].steps[46].notes[0].fret === 0, 'data/riffs.json on disk');
  check((await fs.readdir(path.dirname(dataFile))).filter((f) => f.endsWith('.tmp')).length === 0, 'no leftover temp files after atomic write');
  // Saved tab lists it.
  await page.click('#lib-tab-saved');
  await page.waitForFunction(() => document.querySelectorAll('.lib-card[data-saved-id]').length === 1, null, { timeout: 3000 });
  const cardText = await page.textContent(`.lib-card[data-saved-id="${savedId}"]`);
  check(cardText.includes(SAVED_NAME) && cardText.includes('168 BPM') && cardText.includes('47 steps') && cardText.includes('Distortion'), `saved card text: ${cardText}`);
  check((await page.textContent('#saved-count')) === '1', 'saved count badge');

  // Reload the page in the same browser: working copy + saved record come back.
  await page.reload({ waitUntil: 'load' });
  await waitReady(page);
  await page.waitForFunction(() => window.__GRS__.state.savedRiffs.length === 1, null, { timeout: 5000 });
  s = await stateOf(page);
  check(s.name === SAVED_NAME && s.currentId === savedId && s.steps === 47 && s.dirty === false && s.tempo === 168 && s.preset === 'distortion', `state after reload ${JSON.stringify({ name: s.name, currentId: s.currentId, steps: s.steps, dirty: s.dirty })}`);
  check(await page.getAttribute('#save-status', 'data-state') === 'saved', 'save status after reload');
  check(await page.inputValue('#riff-name') === SAVED_NAME && await page.inputValue('#tempo-input') === '168', 'inputs restored after reload');
  check(await page.locator('.tab-note').count() === 107, `tab restored with all notes (${await page.locator('.tab-note').count()})`);
});

await step('fresh browser profile loads the saved riff from the server and Save As / delete work', async () => {
  const context2 = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await context2.addInitScript(installAnalyzers);
  const page2 = await context2.newPage();
  await hookPage(page2, 'fresh');
  await openApp(page2);
  await page2.waitForFunction(() => window.__GRS__.state.savedRiffs.length === 1, null, { timeout: 6000 });
  let s = await stateOf(page2);
  check(s.name === 'Midnight Freeway' && s.currentId === null, 'fresh profile starts with the built-in example');
  check(s.savedRiffs === 1 && s.online === true, 'saved riff fetched from the server');
  await page2.click('#lib-tab-saved');
  await page2.waitForSelector(`.lib-card[data-saved-id="${savedId}"]`, { timeout: 3000 });
  await page2.click(`[data-action="load-saved"][data-id="${savedId}"]`);
  s = await stateOf(page2);
  check(s.name === SAVED_NAME && s.currentId === savedId && s.steps === 47 && s.tempo === 168 && s.preset === 'distortion' && s.dirty === false, 'saved riff loaded from server in fresh profile');
  check(await page2.getAttribute('#save-status', 'data-state') === 'saved', 'fresh profile save status');
  check(await page2.locator('.tab-note').count() === 107, `fresh profile tab notes (${await page2.locator('.tab-note').count()})`);

  // Save As creates an independent copy.
  await page2.click('#btn-save-as');
  await page2.waitForSelector('#save-as-dialog[open]', { timeout: 2000 });
  check(await page2.inputValue('#save-as-name') === `${SAVED_NAME} (copy)`, 'default Save As name');
  await page2.fill('#save-as-name', 'E2E Saved Riff Copy');
  await page2.click('#save-as-confirm');
  await page2.waitForFunction(() => window.__GRS__.state.savedRiffs.length === 2 && document.querySelector('#save-status').dataset.state === 'saved' && window.__GRS__.riff.name === 'E2E Saved Riff Copy', null, { timeout: 10000 });
  s = await stateOf(page2);
  const copyId = s.currentId;
  check(copyId && copyId !== savedId, 'copy has a new id');
  let riffs = await apiRiffs();
  check(riffs.length === 2, `two riffs on server (${riffs.length})`);
  check(riffs.find((r) => r.id === savedId)?.name === SAVED_NAME, 'original untouched by Save As');
  check(riffs.find((r) => r.id === copyId)?.name === 'E2E Saved Riff Copy', 'copy stored on server');

  // Delete the copy through the UI (confirm dialog auto-accepted).
  await page2.click('#lib-tab-saved');
  await page2.waitForSelector(`.lib-card[data-saved-id="${copyId}"]`, { timeout: 3000 });
  const before = dialogsSeen.length;
  await page2.click(`.lib-card[data-saved-id="${copyId}"] [data-action="delete-saved"]`);
  await page2.waitForFunction(() => window.__GRS__.state.savedRiffs.length === 1, null, { timeout: 6000 });
  check(dialogsSeen.length === before + 1 && /Delete/i.test(dialogsSeen[dialogsSeen.length - 1]), 'delete confirmation shown');
  riffs = await apiRiffs();
  check(riffs.length === 1 && riffs[0].id === savedId && riffs[0].name === SAVED_NAME, 'copy deleted from server, original kept');
  check(await page2.locator(`.lib-card[data-saved-id="${copyId}"]`).count() === 0, 'deleted card removed from library');
  // Reload the original in the editor.
  await page2.click(`[data-action="load-saved"][data-id="${savedId}"]`);
  s = await stateOf(page2);
  check(s.name === SAVED_NAME && s.steps === 47 && s.currentId === savedId, 'original reloaded');

  // Swap the main page for this fresh profile and keep its context for later tests.
  await page.close();
  page = page2;
  context.switchTo = null;
  globalThis.__grsContext2 = context2;
});

await step('saved riff survives a real server restart', async () => {
  await stopServer();
  // While the server is down, nothing is lost on disk.
  const offlineDisk = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  check(offlineDisk.riffs.length === 1 && offlineDisk.riffs[0].name === SAVED_NAME, 'riff still on disk while server is stopped');
  await startServer();
  const riffs = await apiRiffs();
  check(riffs.length === 1 && riffs[0].id === savedId && riffs[0].steps.length === 47, 'riff served again after restart');
  await page.click('#btn-refresh-saved');
  await page.waitForFunction(() => window.__GRS__.state.online === true && window.__GRS__.state.savedRiffs.length === 1, null, { timeout: 6000 });
  const card = await page.textContent(`.lib-card[data-saved-id="${savedId}"]`);
  check(card.includes(SAVED_NAME) && card.includes('47 steps'), `card after restart: ${card}`);
  await page.click(`[data-action="load-saved"][data-id="${savedId}"]`);
  const s = await stateOf(page);
  check(s.name === SAVED_NAME && s.steps === 47 && s.tempo === 168 && s.preset === 'distortion' && s.stepNotes[46].notes.join() === '6:0', 'editable riff restored after restart');
  check(await page.locator('.tab-note').count() === 107, `all notes present after restart (${await page.locator('.tab-note').count()})`);
});

// ===========================================================================
// 8. Offline-first saving, sync on reconnect, and offline app shell
// ===========================================================================
const activeContext = globalThis.__grsContext2;
const OFFLINE_NAME = 'Offline Queue Riff';
let offlineId = null;
await step('saving while the server is unreachable queues the riff and syncs when back online', async () => {
  ignoreNetworkConsole = true;
  await activeContext.setOffline(true);
  await page.click('#btn-new');
  await page.click('#duration-buttons [data-duration="1"]');
  await clickFret(page, 6, 0);
  await clickFret(page, 5, 2);
  await page.fill('#riff-name', OFFLINE_NAME);
  await page.click('#btn-save');
  await page.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'offline', null, { timeout: 12000 });
  let s = await stateOf(page);
  offlineId = s.currentId;
  check(offlineId && s.dirty === false && s.name === OFFLINE_NAME && s.steps === 2, `offline-saved local state ${JSON.stringify({ id: offlineId, dirty: s.dirty, steps: s.steps })}`);
  check((await page.textContent('#save-status-text')).includes('sync pending'), 'save status says sync pending');
  check(s.online === false, 'state knows it is offline');
  // The local mirror shows it as pending, and it is NOT on the server yet.
  check(s.savedRiffs === 2, `local mirror has both riffs (${s.savedRiffs})`);
  await page.click('#lib-tab-saved');
  const card = page.locator(`.lib-card[data-saved-id="${offlineId}"]`);
  check(await card.locator('.badge.pending').count() === 1, 'pending badge on offline-saved card');
  check((await page.textContent('#lib-sync')).includes('Offline'), 'library sync label shows offline mode');
  const serverBefore = await apiRiffs();
  check(serverBefore.length === 1 && !serverBefore.some((r) => r.id === offlineId), 'not on server while offline');
  // Editing while offline marks dirty and still autosaves the working copy.
  await page.click('#btn-new-step');
  await clickFret(page, 4, 2);
  s = await stateOf(page);
  check(s.dirty === true && s.steps === 3, 'offline edit marks dirty');
  await page.click('#btn-save');
  await page.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'offline', null, { timeout: 12000 });

  // Reconnect: the online handler flushes the pending queue to the server.
  ignoreNetworkConsole = false;
  await activeContext.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => window.__GRS__.state.online === true && window.__GRS__.state.savedRiffs.length === 2 && document.querySelector('#save-status').dataset.state === 'saved', null, { timeout: 12000 });
  const serverAfter = await apiRiffs();
  const synced = serverAfter.find((r) => r.id === offlineId);
  check(serverAfter.length === 2 && synced && synced.name === OFFLINE_NAME && synced.steps.length === 3, `offline riff synced to server ${JSON.stringify(serverAfter.map((r) => ({ id: r.id, name: r.name, steps: r.steps.length })))}`);
  check(synced.steps[2].notes[0].string === 4 && synced.steps[2].notes[0].fret === 2, 'latest offline edit synced (not stale first save)');
  check(synced.steps[0].duration === 1 && synced.steps[0].notes[0].string === 6, 'synced step content');
  await page.waitForFunction((id) => { const c = document.querySelector(`.lib-card[data-saved-id="${id}"]`); return c && !c.querySelector('.badge.pending'); }, offlineId, { timeout: 5000 });
  check((await page.textContent('#save-status-text')).startsWith('Saved ·'), `save status after sync: ${await page.textContent('#save-status-text')}`);
  const disk = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  check(disk.riffs.length === 2 && disk.riffs.some((r) => r.name === OFFLINE_NAME), 'synced riff written to JSON file');
});

// ===========================================================================
// 9. Exports: MIDI + WAV via the real buttons / downloads
// ===========================================================================
await step('MIDI export download is a valid, correctly-timed format-0 file', async () => {
    // Load a known example (Rain on Satellite) for a rich pattern, then export.
  await page.click('#lib-tab-examples');
  await page.click('[data-action="load-example"][data-id="example-rain-on-satellite"]');
  let s = await stateOf(page);
  const expected = await page.evaluate(() => {
    const G = window.__GRS__; const r = G.riff;
    const tl = G.buildTimeline(r.steps, { tempo: r.tempo, speed: 1, swing: r.swing, timeSignature: r.timeSignature });
    return { name: r.name, tempo: r.tempo, swing: r.swing, timeSignature: r.timeSignature, preset: r.sound.preset, totalBeats: tl.totalBeats, totalSec: tl.totalSec, lastNoteEnd: tl.events.filter((x) => x.notes.length).map((x) => x.endBeat).reduce((a, b) => Math.max(a, b), 0) };
  });
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 15000 }),
    page.click('#btn-export-midi'),
  ]);
  check(download.suggestedFilename() === 'Rain-on-Satellite.mid', `midi filename ${download.suggestedFilename()}`);
  const midiPath = path.join(ARTIFACTS, 'export.mid');
  await download.saveAs(midiPath);
  const bytes = new Uint8Array(await fs.readFile(midiPath));
  const midi = parseMidiFile(bytes);
  check(midi.format === 0 && midi.tracks === 1 && midi.division === 480, `midi header format=${midi.format} tracks=${midi.tracks} division=${midi.division}`);
  check(midi.programs.length === 1 && midi.programs[0].program === 29, `GM program for overdrive (${midi.programs[0]?.program})`);
  const tempoMeta = midi.metas.find((m) => m.type === 0x51);
  const usPerQuarter = (tempoMeta.data[0] << 16) | (tempoMeta.data[1] << 8) | tempoMeta.data[2];
  near(60000000 / usPerQuarter, expected.tempo, 0.01, 'MIDI tempo meta');
  const tsMeta = midi.metas.find((m) => m.type === 0x58);
  check(tsMeta && tsMeta.data[0] === 4 && tsMeta.data[1] === 2, `MIDI time signature 4/4 (${tsMeta?.data})`);
  const expectedNotes = s.stepNotes.reduce((n, st) => n + st.notes.length, 0);
  check(midi.notes.length === expectedNotes, `MIDI note count ${midi.notes.length} vs ${expectedNotes}`);
  check(midi.notes.every((n, i, a) => n.end > n.start && n.velocity >= 1 && n.velocity <= 127 && (i === 0 || n.start >= a[i - 1].start)), 'notes ordered with valid durations/velocity');
  // Every MIDI pitch matches string/fret on the tab.
  const expectedPitches = new Set();
  for (const st of s.stepNotes) for (const pair of st.notes) { const [str, fr] = pair.split(':').map(Number); expectedPitches.add(openStringMidi(str) + fr); }
  function openStringMidi(stringNo) { return { 1: 64, 2: 59, 3: 55, 4: 50, 5: 45, 6: 40 }[stringNo]; }
  check(midi.notes.every((n) => expectedPitches.has(n.midi)), 'all exported pitches correspond to tab string/fret');
  const midiMin = Math.min(...midi.notes.map((n) => n.midi)); const midiMax = Math.max(...midi.notes.map((n) => n.midi));
  check(midiMin <= 45 && midiMax >= 69, `export spans low and high strings (MIDI ${midiMin}..${midiMax})`);
  const lastEnd = Math.max(...midi.notes.map((n) => n.end));
  const expectedEndTick = Math.max(lastEnd + 1, Math.round(expected.totalBeats * 480));
  const eot = midi.metas.find((m) => m.type === 0x2f);
  check(eot && eot.tick === expectedEndTick, `EOT tick ${eot?.tick} vs ${expectedEndTick} (last note ends ${lastEnd})`);
  check((await page.locator('.toast.success').last().textContent()).includes('MIDI exported'), 'MIDI toast shown');
  // Save this download path for the tempo-change comparison below.
  globalThis.__midiBaseline = { lastEnd, totalBeats: expected.totalBeats, tempo: expected.tempo, name: expected.name };
});

await step('WAV export download is valid 44.1 kHz stereo PCM with audible audio', async () => {
  const expected = await page.evaluate(() => {
    const G = window.__GRS__; const r = G.riff;
    const tl = G.buildTimeline(r.steps, { tempo: r.tempo, speed: 1, swing: r.swing, timeSignature: r.timeSignature });
    return { name: r.name, totalSec: tl.totalSec, preset: r.sound.preset };
  });
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 60000 }),
    page.click('#btn-export-wav'),
  ]);
  check(download.suggestedFilename() === 'Rain-on-Satellite.wav', `wav filename ${download.suggestedFilename()}`);
  const wavPath = path.join(ARTIFACTS, 'export.wav');
  await download.saveAs(wavPath);
  const buf = await fs.readFile(wavPath);
  check(buf.length > 100000, `wav size ${buf.length}`);
  const checkStr = (off, str) => { for (let i = 0; i < str.length; i++) check(buf[off + i] === str.charCodeAt(i), `RIFF tag ${str} at ${off}`); };
  checkStr(0, 'RIFF'); checkStr(8, 'WAVE'); checkStr(12, 'fmt ');
  const fmtSize = buf.readUInt32LE(16);
  check(fmtSize === 16, 'fmt chunk size 16');
  check(buf.readUInt16LE(20) === 1, 'PCM format tag');
  check(buf.readUInt16LE(22) === 2, 'stereo');
  check(buf.readUInt32LE(24) === 44100, 'sample rate 44100');
  check(buf.readUInt32LE(28) === 44100 * 4, 'byte rate');
  check(buf.readUInt16LE(32) === 4, 'block align');
  check(buf.readUInt16LE(34) === 16, 'bits per sample');
  checkStr(36, 'data');
  const dataSize = buf.readUInt32LE(40);
  check(44 + dataSize === buf.length, `data chunk size ${dataSize} matches file (${buf.length - 44})`);
  const frames = dataSize / 4;
  const durationSec = frames / 44100;
  near(durationSec, 0.06 + expected.totalSec + 2.4, 0.002, 'WAV duration = lead-in + riff + tail');
  // Measure level / peaks / stereo content.
  let sumL = 0; let sumR = 0; let sumSide = 0; let peak = 0; let nonZero = 0;
  for (let i = 0; i < frames; i++) {
    const l = buf.readInt16LE(44 + i * 4) / 32768; const r = buf.readInt16LE(44 + i * 4 + 2) / 32768;
    sumL += l * l; sumR += r * r; sumSide += (l - r) * (l - r);
    if (Math.abs(l) > peak) peak = Math.abs(l); if (Math.abs(r) > peak) peak = Math.abs(r);
    if (Math.abs(l) > 0.001) nonZero++;
  }
  const rmsL = Math.sqrt(sumL / frames); const rmsR = Math.sqrt(sumR / frames);
  check(rmsL > 0.02 && rmsR > 0.02, `WAV channels non-silent (L ${rmsL.toFixed(4)}, R ${rmsR.toFixed(4)})`);
  check(peak > 0.1 && peak <= 1, `WAV peak ${peak.toFixed(3)}`);
  check(nonZero / frames > 0.5, `WAV active for most of its length (${(nonZero / frames * 100).toFixed(1)}%)`);
  check(sumSide / frames > 1e-5, 'stereo reverb/delay widens the image');
  check(Math.abs(rmsL - rmsR) / Math.max(rmsL, rmsR) < 0.25, 'balanced channels');
  // Leading 0.06 s is the silent lead-in, first note arrives right after.
  let firstLoud = -1;
  for (let i = 0; i < frames; i++) { const l = Math.abs(buf.readInt16LE(44 + i * 4) / 32768); if (l > 0.01) { firstLoud = i / 44100; break; } }
  check(firstLoud >= 0.045 && firstLoud < 0.2, `first audio after lead-in at ${firstLoud.toFixed(3)} s`);
  check((await page.locator('.toast.success').last().textContent()).includes('WAV exported'), 'WAV toast shown');
  check(await page.isEnabled('#btn-export-wav'), 'export button re-enabled');
  await page.screenshot({ path: path.join(ARTIFACTS, '03-exports.png'), fullPage: false });
});

// ===========================================================================
// 10. Service worker: app shell loads with the server unreachable
// ===========================================================================
await step('service worker serves the app shell offline and the local mirror reopens', async () => {
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  let hasController = await page.evaluate(() => Boolean(navigator.serviceWorker.controller));
  if (!hasController) {
    await page.reload({ waitUntil: 'load' });
    await waitReady(page);
    hasController = await page.evaluate(() => Boolean(navigator.serviceWorker.controller));
  }
  check(hasController, 'service worker controls the page');
  const cached = await page.evaluate(async () => { const keys = await caches.keys(); const c = await caches.open(keys[0]); const reqs = await c.keys(); return { keys, urls: reqs.map((r) => new URL(r.url).pathname).sort() }; });
  check(cached.keys.includes('guitar-riff-studio-v2'), `cache name ${cached.keys}`);
  for (const asset of ['/', '/index.html', '/styles.css', '/js/app.js', '/js/synth.js', '/js/samples.js', '/js/transport.js', '/js/theory.js', '/js/midi.js', '/js/wav.js', '/js/library.js', '/js/storage.js', '/js/timeline.js', '/samples/manifest.json']) {
    check(cached.urls.includes(asset), `cached ${asset} (have ${cached.urls.join(', ')})`);
  }
  check(!cached.urls.some((u) => u.startsWith('/api/')), 'API responses are never cached');
  // Warm both sample banks online so the service worker runtime-caches every WAV.
  const sampleWarm = await page.evaluate(async () => {
    const G = window.__GRS__;
    const dry = { gain: 0.78, distortion: 0.12, tone: 0.68, reverb: 0, delay: 0, sustain: 0.55 };
    const guitar = await G.renderRiffOffline({
      name: 'warm-guitar', tempo: 120, timeSignature: '4/4', swing: 0, steps: [{ duration: 1, notes: [{ string: 2, fret: 3 }] }],
      sound: { preset: 'clean', ...dry, engine: 'sample' },
    });
    const bass = await G.renderRiffOffline({
      name: 'warm-bass', tempo: 120, timeSignature: '4/4', swing: 0, steps: [{ duration: 1, notes: [{ string: 4, fret: 2 }] }],
      sound: { preset: 'bass', ...dry, engine: 'sample' },
    });
    const manifest = await (await fetch('/samples/manifest.json')).json();
    const files = [];
    for (const bank of Object.values(manifest.banks)) for (const note of bank.notes) for (const s of note.samples) files.push('/samples/' + s.file);
    let cachedFiles = 0;
    for (let tries = 0; tries < 120; tries++) {
      const matches = await Promise.all(['/samples/manifest.json', ...files].map((u) => caches.match(u)));
      cachedFiles = matches.filter(Boolean).length;
      if (cachedFiles === files.length + 1) break;
      await new Promise((r) => setTimeout(r, 75));
    }
    const rms = (r) => Math.sqrt(r.channels[0].reduce((s, v) => s + v * v, 0) / r.channels[0].length);
    return {
      fileCount: files.length, cachedFiles,
      guitar: { sv: guitar.sampleVoices, pv: guitar.proceduralVoices, rms: rms(guitar) },
      bass: { sv: bass.sampleVoices, pv: bass.proceduralVoices, rms: rms(bass) },
    };
  });
  check(sampleWarm.guitar.sv === 1 && sampleWarm.guitar.pv === 0 && sampleWarm.guitar.rms > 0.01, `online sample guitar render ${JSON.stringify(sampleWarm.guitar)}`);
  check(sampleWarm.bass.sv === 2 && sampleWarm.bass.pv === 0 && sampleWarm.bass.rms > 0.01, `online sample bass render ${JSON.stringify(sampleWarm.bass)}`);
  check(sampleWarm.cachedFiles === sampleWarm.fileCount + 1, `all sample WAVs cached by SW (${sampleWarm.cachedFiles}/${sampleWarm.fileCount + 1})`);
  // Open the clean saved riff so the working copy reloads in a 'saved' state offline.
  await page.click('#lib-tab-saved');
  await page.waitForSelector(`.lib-card[data-saved-id="${savedId}"]`, { timeout: 3000 });
  await page.click(`[data-action="load-saved"][data-id="${savedId}"]`);
  await page.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'saved', null, { timeout: 3000 });
  const beforeName = await page.inputValue('#riff-name');
  ignoreNetworkConsole = true;
  await activeContext.setOffline(true);
  await page.reload({ waitUntil: 'load' });
  await waitReady(page);
  await page.waitForFunction(() => window.__GRS__.state.online === false, null, { timeout: 8000 });
  const off = await page.evaluate(() => ({
    title: document.title, name: window.__GRS__.riff.name, steps: window.__GRS__.riff.steps.length,
    fb: document.querySelectorAll('.fb-cell').length, saved: window.__GRS__.state.savedRiffs.length,
    savedNames: window.__GRS__.state.savedRiffs.map((r) => r.name).sort(),
    libSync: document.querySelector('#lib-sync').textContent, saveState: document.querySelector('#save-status').dataset.state,
    scripts: performance.getEntriesByType('resource').filter((r) => r.name.endsWith('.js')).length,
  }));
  check(off.title.includes('Guitar Riff Studio') && off.fb === 150, 'full UI rebuilt offline');
  check(off.name === beforeName, `working copy restored offline (${off.name} vs ${beforeName})`);
  check(off.saved === 2 && off.savedNames.includes('E2E Saved Riff') && off.savedNames.includes('Offline Queue Riff'), `saved riffs available from local mirror offline (${off.savedNames})`);
  check(off.libSync.includes('Offline') && off.saveState === 'saved', `offline indicators (${off.libSync} / ${off.saveState})`);
  // Offline reload can still play and render audio (synth code is cached).
  const offlineAudio = await page.evaluate(async () => {
    const G = window.__GRS__;
    const r = await G.renderRiffOffline(G.riff);
    return { rms: Math.sqrt(r.channels[0].reduce((s, v) => s + v * v, 0) / r.channels[0].length), dur: r.durationSec };
  });
  check(offlineAudio.rms > 0.01, `offline audio rendering still works (rms ${offlineAudio.rms})`);
  // Sample mode also works offline from the service-worker cache.
  const offlineSamples = await page.evaluate(async () => {
    const G = window.__GRS__;
    const dry = { gain: 0.78, distortion: 0.12, tone: 0.68, reverb: 0, delay: 0, sustain: 0.55 };
    const guitar = await G.renderRiffOffline({
      name: 'off-guitar', tempo: 120, timeSignature: '4/4', swing: 0, steps: [{ duration: 1, notes: [{ string: 2, fret: 3 }] }],
      sound: { preset: 'clean', ...dry, engine: 'sample' },
    });
    const bass = await G.renderRiffOffline({
      name: 'off-bass', tempo: 120, timeSignature: '4/4', swing: 0, steps: [{ duration: 1, notes: [{ string: 4, fret: 2 }] }],
      sound: { preset: 'bass', gain: 0.82, distortion: 0.2, tone: 0.55, reverb: 0, delay: 0, sustain: 0.65, engine: 'sample' },
    });
    const rms = (r) => Math.sqrt(r.channels[0].reduce((s, v) => s + v * v, 0) / r.channels[0].length);
    return {
      guitar: { sv: guitar.sampleVoices, pv: guitar.proceduralVoices, rms: rms(guitar) },
      bass: { sv: bass.sampleVoices, pv: bass.proceduralVoices, rms: rms(bass) },
    };
  });
  check(offlineSamples.guitar.sv === 1 && offlineSamples.guitar.pv === 0 && offlineSamples.guitar.rms > 0.01, `offline sample guitar render ${JSON.stringify(offlineSamples.guitar)}`);
  check(offlineSamples.bass.sv === 2 && offlineSamples.bass.pv === 0 && offlineSamples.bass.rms > 0.01, `offline sample bass render ${JSON.stringify(offlineSamples.bass)}`);
  await page.screenshot({ path: path.join(ARTIFACTS, '04-offline.png'), fullPage: true });
  ignoreNetworkConsole = false;
  await activeContext.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => window.__GRS__.state.online === true, null, { timeout: 8000 });
});

// ===========================================================================
// 11. Keyboard shortcuts + timing controls in UI
// ===========================================================================
await step('keyboard shortcuts, 3/4 and 6/8 time signatures, swing and tempo range limits', async () => {
  // Space toggles play/pause when not typing.
  await page.evaluate(() => { document.activeElement?.blur?.(); });
  await page.keyboard.press('Space');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'playing', null, { timeout: 2500 });
  await page.keyboard.press('Space');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'paused', null, { timeout: 2500 });
  await page.keyboard.press('Space');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'playing', null, { timeout: 2500 });
  await page.keyboard.press('Space');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'paused', null, { timeout: 2500 });
  await page.click('#btn-stop');

  // Typing spaces in the name input must never toggle playback.
  await page.click('#riff-name');
  await page.keyboard.type(' Quartet');
  check(await page.evaluate(() => window.__GRS__.engine.getState()) === 'stopped', 'Space typed in an input does not start playback');
  check((await page.inputValue('#riff-name')).endsWith(' Quartet'), 'name typed with spaces');

  // Tempo limits and sliders.
  await page.fill('#tempo-input', '999');
  await page.keyboard.press('Tab');
  check(await page.inputValue('#tempo-input') === '240', `tempo clamped to 240 (${await page.inputValue('#tempo-input')})`);
  await page.fill('#tempo-input', '5');
  await page.keyboard.press('Tab');
  check(await page.inputValue('#tempo-input') === '40', `tempo clamped to 40 (${await page.inputValue('#tempo-input')})`);
  await page.click('#btn-tempo-up');
  check(await page.inputValue('#tempo-input') === '41', 'tempo + button increments');
  await page.click('#btn-tempo-down');
  check(await page.inputValue('#tempo-input') === '40', 'tempo - button decrements');
  // Slider input sets tempo too.
  await page.evaluate(() => { const el = document.querySelector('#tempo-slider'); el.value = '144'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  check(await page.inputValue('#tempo-input') === '144', 'slider updates tempo input');

  // Time signature buttons: 3/4 -> 3 beats per bar, 6/8 -> 2 dotted-quarter beats.
  for (const [ts, barBeats, clicks] of [['3/4', 3, 3], ['6/8', 3, 6], ['4/4', 4, 4]]) {
    await page.click(`#timesig-buttons [data-timesig="${ts}"]`);
    const info = await page.evaluate(() => {
      const G = window.__GRS__; const tl = G.buildTimeline(G.riff.steps, { tempo: G.riff.tempo, speed: 1, swing: G.riff.swing, timeSignature: G.riff.timeSignature });
      return {
        ts: G.riff.timeSignature, totalBeats: tl.totalBeats, events: tl.events.length, sigBarBeats: tl.sig.barBeats,
        clicksPerBar: tl.sig.clicks.length, countInBeats: tl.countInBeats, countInClicks: tl.countInClicks.length,
        pressed: document.querySelector('#timesig-buttons [aria-pressed="true"]').dataset.timesig, hint: document.querySelector('#timesig-hint').textContent,
      };
    });
    check(info.ts === ts && info.pressed === ts, `time signature ${ts}`);
    check(info.sigBarBeats === barBeats, `${ts} barBeats ${info.sigBarBeats} vs ${barBeats}`);
    check(info.clicksPerBar === clicks, `${ts} clicks per bar ${info.clicksPerBar} vs ${clicks}`);
    check(info.countInBeats === barBeats && info.countInClicks === clicks, `${ts} count-in is one bar (${info.countInBeats} beats, ${info.countInClicks} clicks)`);
    check(info.totalBeats > 0 && info.events > 0, `${ts} timeline built (${info.totalBeats} beats, ${info.events} events)`);
  }
  // 6/8 count-in uses the same bar length (2 clicks -> 6 eighth clicks? check countInTotal matches bar eighth clicks).
  await page.click('#timesig-buttons [data-timesig="6/8"]');
  await page.click('#btn-countin');
  await page.click('#btn-play');
  await page.waitForFunction(() => window.__GRS__.engine.getState() === 'playing', null, { timeout: 2500 });
  await sleep(100);
  const ci68 = await page.evaluate(() => ({ pos: window.__GRS__.engine.getPosition(), status: document.querySelector('#transport-status').textContent }));
  check(ci68.pos.phase === 'countin' && ci68.pos.countInTotal === 6, `6/8 count-in has 6 clicks (${JSON.stringify(ci68.pos)})`);
  check(/Count-in · click \d of 6/.test(ci68.status), `6/8 count-in status: ${ci68.status}`);
  await page.click('#btn-stop');
  await page.click('#btn-countin');
  await page.click('#timesig-buttons [data-timesig="4/4"]');

  // Swing slider updates label and stored value.
  await page.evaluate(() => { const el = document.querySelector('#swing-slider'); el.value = '45'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  check((await page.textContent('#swing-value')) === '45%', `swing label ${await page.textContent('#swing-value')}`);
  check(await page.evaluate(() => window.__GRS__.riff.swing) === 45, 'swing stored on riff');
  check(/shuffle|swing|swung|off-beat/i.test(await page.textContent('#swing-hint')), `swing hint: ${await page.textContent('#swing-hint')}`);
  await page.evaluate(() => { const el = document.querySelector('#swing-slider'); el.value = '0'; el.dispatchEvent(new Event('input', { bubbles: true })); });

  // Amp preset buttons + knob controls.
  await page.click('.preset-btn[data-preset="bass"]');
  check(await page.evaluate(() => window.__GRS__.riff.sound.preset) === 'bass', 'preset button switches to bass');
  check(await page.getAttribute('.preset-btn[data-preset="bass"]', 'aria-pressed') === 'true', 'bass preset pressed');
  await page.evaluate(() => { const el = document.querySelector('#knob-gain'); el.value = '64'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  check(await page.evaluate(() => window.__GRS__.riff.sound.gain) === 0.64, 'gain knob updates riff sound');
  const knob = await page.evaluate(() => {
    const dial = document.querySelector('#knob-gain').closest('.knob-dial');
    return { p: dial.style.getPropertyValue('--p'), out: dial.closest('.knob').querySelector('output').textContent, conic: getComputedStyle(dial).backgroundImage };
  });
  check(Math.abs(parseFloat(knob.p) - 0.64) < 1e-9 && knob.out === '64%', `knob dial visual + output update (--p ${knob.p}, ${knob.out})`);
  check(knob.conic.includes('conic-gradient'), 'knob dial renders its conic fill');
  await page.click('#btn-preview-tone');
  await sleep(120);
  const tone = await page.evaluate(() => ({ active: window.__GRS__.engine.amp.activeCount, ctx: window.__GRS__.engine.ctx.state }));
  check(tone.active >= 1 && tone.ctx === 'running', `audition chord plays a voice (${JSON.stringify(tone)})`);
  await page.click('#btn-stop');
  // Restore a guitar preset.
  await page.click('.preset-btn[data-preset="overdrive"]');
  // Ctrl+S saves.
  await page.fill('#riff-name', 'Rain on Satellite Quartet');
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'saved', null, { timeout: 10000 });
  check((await apiRiffs()).some((r) => r.name === 'Rain on Satellite Quartet'), 'Ctrl+S saved the renamed riff');
});

// ===========================================================================
// 12. Responsive layouts and visual review screenshots
// ===========================================================================
await step('layout adapts from desktop to tablet and phone widths without horizontal overflow', async () => {
  const sizes = [
    { w: 1440, h: 1000, name: 'desktop', shot: '05-desktop-final.png' },
    { w: 1100, h: 900, name: 'laptop', shot: '06-laptop-1100.png' },
    { w: 820, h: 1000, name: 'tablet', shot: '07-tablet-820.png' },
    { w: 390, h: 844, name: 'phone', shot: '08-phone-390.png' },
  ];
  const layout = [];
  for (const size of sizes) {
    await page.setViewportSize({ width: size.w, height: size.h });
    await sleep(180);
    const m = await page.evaluate(() => {
      const de = document.documentElement;
      const overflowers = [];
      for (const el of document.querySelectorAll('body *')) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right > window.innerWidth + 1.5) {
          // Ignore elements inside intentional horizontal scrollers (fretboard / tab).
          if (el.closest('.fretboard-wrap, .tab-wrap')) continue;
          overflowers.push(`${el.tagName.toLowerCase()}#${el.id}.${String(el.className).split(' ')[0]} right=${Math.round(r.right)}`);
        }
      }
      return {
        scrollWidth: de.scrollWidth, innerWidth: window.innerWidth, bodyScrollWidth: document.body.scrollWidth,
        overflowers: overflowers.slice(0, 6),
        playVisible: !!document.querySelector('#btn-play')?.getClientRects().length,
        transportTop: Math.round(document.querySelector('.transport')?.getBoundingClientRect().top ?? -1),
        fbVisible: document.querySelector('.fretboard')?.getBoundingClientRect().width > 200,
        libraryCards: document.querySelectorAll('.lib-card[data-example-id]').length,
      };
    });
    layout.push({ ...size, ...m });
    await page.screenshot({ path: path.join(ARTIFACTS, size.shot), fullPage: size.w <= 820 });
    check(m.scrollWidth <= m.innerWidth + 1, `${size.name}: document scrollWidth ${m.scrollWidth} > viewport ${m.innerWidth}`);
    check(m.overflowers.length === 0, `${size.name}: elements overflow viewport: ${m.overflowers.join(' | ')}`);
    check(m.playVisible && m.fbVisible, `${size.name}: transport and fretboard visible`);
    check(m.libraryCards === 6, `${size.name}: library rendered`);
  }
  console.log('    layout:', layout.map((l) => `${l.name} ${l.w}px scroll=${l.scrollWidth}/${l.innerWidth} transportTop=${l.transportTop}`).join(' · '));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await sleep(150);
});

// ===========================================================================
// 13. Console hygiene
// ===========================================================================
await step('no unexpected console errors or uncaught exceptions occurred during the entire run', async () => {
  check(pageErrors.length === 0, `page errors: ${pageErrors.join(' || ')}`);
  check(consoleErrors.length === 0, `console errors: ${consoleErrors.join(' || ')} | http: ${httpErrors.join(' || ')}`);
});

// ===========================================================================
// Summary
// ===========================================================================
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} e2e checks passed · artifacts in ${ARTIFACTS}`);
if (failed.length) {
  console.error('Failed checks:');
  for (const f of failed) console.error(` - ${f.name}: ${f.error?.message || f.error}`);
}
try { await browser.close(); } catch { /* ignore */ }
await stopServer();
await fs.rm(tmpDir, { recursive: true, force: true });
if (process.env.GRS_KEEP_ARTIFACTS !== '1') { /* screenshots stay in ARTIFACTS for review */ }
process.exit(failed.length ? 1 : 0);
