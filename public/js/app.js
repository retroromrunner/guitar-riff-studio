// Guitar Riff Studio — application controller (UI, editor, persistence, export).
import {
  NOTE_NAMES, STRING_OPEN, TAB_STRINGS, STRING_LABELS, STRING_NAMES, SCALES, CHORDS,
  midiToNote, fretToMidi, getChordPitchClasses, scaleNoteNames, classifyFret, pitchClass, midiToFreq,
} from './theory.js';
import { TIME_SIGNATURES, DURATION_OPTIONS, getBarLayout, beatLabel, clampTempo, buildTimeline } from './timeline.js';
import { EXAMPLE_RIFFS } from './library.js';
import { PRESET_CONFIG, presetDefaults, renderRiffOffline } from './synth.js';
import { PlaybackEngine } from './transport.js';
import { RiffStoreClient, generateId, stripLocal } from './storage.js';
import { exportMidi } from './midi.js';
import { encodeWav } from './wav.js';
import { normalizeEngine } from './samples.js';

const KNOB_KEYS = ['gain', 'distortion', 'tone', 'reverb', 'delay', 'sustain'];
const PREFS_KEY = 'grs.prefs.v1';
const CLIPBOARD_KEY = 'grs.clipboard.v1';
const ALLOWED_DURATIONS = DURATION_OPTIONS.map((d) => d.beats);
const TAB_WIDTHS = { 0.25: 46, 0.5: 54, 1: 70, 2: 96 };
const DURATION_SHORT = { 0.25: '1/16', 0.5: '1/8', 1: '1/4', 2: '1/2' };
const DURATION_FULL = { 0.25: '16th', 0.5: '8th', 1: 'Quarter', 2: 'Half' };
const STRING_SIZES = { 1: '1px', 2: '1.2px', 3: '1.5px', 4: '1.9px', 5: '2.3px', 6: '2.8px' };
const TUNING_LABELS = { 1: 'E4', 2: 'B3', 3: 'G3', 4: 'D3', 5: 'A2', 6: 'E2' };
const INLAY_FRETS = new Set([3, 5, 7, 9, 12, 15, 17, 19, 21, 24]);
const DOUBLE_INLAYS = new Set([12, 24]);
const DEFAULT_HINT = 'Click a fret to write a note into the selected step. Shift-click a fret to build a chord. Shift-click steps in the tab to select a section for copying; click a fret number to select it, Delete to remove it.';
const NOTE_ARTICULATIONS = [
  { id: 'normal', label: 'Normal', mark: '', title: 'Normal picked note' },
  { id: 'palmMute', label: 'Palm mute', mark: 'PM', title: 'Palm mute — short, tight chug' },
  { id: 'hammerOn', label: 'Hammer-on', mark: 'H', title: 'Hammer-on — legato up from the previous note on this string' },
  { id: 'pullOff', label: 'Pull-off', mark: 'P', title: 'Pull-off — legato down from the previous note on this string' },
  { id: 'slide', label: 'Slide', mark: '/', title: 'Slide — glide in from the previous note on this string' },
];
const NOTE_ARTICULATION_IDS = NOTE_ARTICULATIONS.map((a) => a.id);
const NOTE_ARTICULATION_META = Object.fromEntries(NOTE_ARTICULATIONS.map((a) => [a.id, a]));
/** Keep in sync with synth.js DEFAULT_VELOCITY (MIDI velocity 96/127). */
const DEFAULT_NOTE_VELOCITY = 96 / 127;

/** Validate one note and keep its optional dynamics / articulation fields. */
function normalizeNote(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const string = Number(raw.string);
  const fret = Number(raw.fret);
  if (!Number.isInteger(string) || string < 1 || string > 6) return null;
  if (!Number.isInteger(fret) || fret < 0 || fret > 24) return null;
  const note = { string, fret };
  const velRaw = Number(raw.velocity);
  if (Number.isFinite(velRaw) && raw.velocity !== null && raw.velocity !== undefined) {
    note.velocity = Math.round(clamp(velRaw, 0.05, 1) * 100) / 100;
  }
  if (NOTE_ARTICULATION_IDS.includes(raw.articulation) && raw.articulation !== 'normal') {
    note.articulation = raw.articulation;
  }
  return note;
}
function noteVelocity(note) {
  return note && note.velocity !== null && note.velocity !== undefined && Number.isFinite(Number(note.velocity))
    ? clamp(Number(note.velocity), 0.05, 1)
    : DEFAULT_NOTE_VELOCITY;
}
function noteArticulation(note) {
  return note && NOTE_ARTICULATION_IDS.includes(note.articulation) && note.articulation !== 'normal' ? note.articulation : 'normal';
}
function notePreviewOptions(note, string, fret) {
  return {
    string, fret,
    velocity: noteVelocity(note),
    articulation: noteArticulation(note),
  };
}

const clone = (obj) => JSON.parse(JSON.stringify(obj));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v)));
const clamp01 = (v) => clamp(v, 0, 1);
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (str) => String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function timeLabel(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function safeName(name) {
  return (String(name || 'riff').replace(/[^\w\-. ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60)) || 'riff';
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------------------------------------------------------------------------
// DOM references
// ---------------------------------------------------------------------------
const els = {
  riffName: $('#riff-name'), riffStyle: $('#riff-style'), saveStatus: $('#save-status'), saveStatusText: $('#save-status-text'),
  btnNew: $('#btn-new'), btnSave: $('#btn-save'), btnSaveAs: $('#btn-save-as'), btnExportMidi: $('#btn-export-midi'), btnExportWav: $('#btn-export-wav'),
  btnToggleTheory: $('#btn-toggle-theory'), btnPlay: $('#btn-play'), btnPlayLabel: $('#btn-play-label'), btnStop: $('#btn-stop'),
  btnLoop: $('#btn-loop'), btnCountin: $('#btn-countin'), btnMetronome: $('#btn-metronome'),
  progressFill: $('#progress-fill'), transportStatus: $('#transport-status'), transportPosition: $('#transport-position'),
  btnTempoDown: $('#btn-tempo-down'), btnTempoUp: $('#btn-tempo-up'), tempoInput: $('#tempo-input'), tempoSlider: $('#tempo-slider'), tempoEffective: $('#tempo-effective'),
  timesigButtons: $('#timesig-buttons'), timesigHint: $('#timesig-hint'), swingSlider: $('#swing-slider'), swingValue: $('#swing-value'), swingHint: $('#swing-hint'),
  speedSelect: $('#speed-select'), speedHint: $('#speed-hint'),
  presetButtons: $('#preset-buttons'), presetBlurb: $('#preset-blurb'), knobRack: $('#knob-rack'), btnPreviewTone: $('#btn-preview-tone'),
  engineButtons: $('#engine-buttons'), engineHint: $('#engine-hint'),
  fretReadout: $('#fret-readout'), fretboardWrap: $('#fretboard-wrap'),
  durationButtons: $('#duration-buttons'), autoAdvance: $('#auto-advance'), btnNewStep: $('#btn-new-step'), btnRest: $('#btn-rest'),
  btnInsertStep: $('#btn-insert-step'), btnDeleteStep: $('#btn-delete-step'), btnCopy: $('#btn-copy'), btnPaste: $('#btn-paste'),
  btnUndo: $('#btn-undo'), btnRedo: $('#btn-redo'), btnRemoveNote: $('#btn-remove-note'), tabWrap: $('#tab-wrap'), editorHint: $('#editor-hint'),
  noteVelocity: $('#note-velocity'), noteVelocityValue: $('#note-velocity-value'), articulationButtons: $('#articulation-buttons'), noteFeelRow: $('#note-feel-controls'),
  theoryPanel: $('#theory-panel'), btnHideTheory: $('#btn-hide-theory'), theoryBody: $('#theory-body'), theoryRoot: $('#theory-root'), theoryScale: $('#theory-scale'),
  theoryChord: $('#theory-chord'), theoryHighlight: $('#theory-highlight'), theoryRestrict: $('#theory-restrict'), scaleNotes: $('#scale-notes'),
  chordNotes: $('#chord-notes'), theorySummary: $('#theory-summary'),
  libTabExamples: $('#lib-tab-examples'), libTabSaved: $('#lib-tab-saved'), savedCount: $('#saved-count'), libraryBody: $('#library-body'), libSync: $('#lib-sync'),
  btnRefreshSaved: $('#btn-refresh-saved'),
  saveAsDialog: $('#save-as-dialog'), saveAsForm: $('#save-as-form'), saveAsName: $('#save-as-name'), saveAsCancel: $('#save-as-cancel'), saveAsConfirm: $('#save-as-confirm'),
  toastContainer: $('#toast-container'),
  knobs: {},
};
KNOB_KEYS.forEach((key) => {
  const input = document.getElementById(`knob-${key}`);
  els.knobs[key] = { input, knob: input.closest('.knob'), dial: input.closest('.knob-dial'), output: input.closest('.knob').querySelector('output') };
});

const store = new RiffStoreClient();

const state = {
  riff: null,
  currentId: null,
  dirty: false,
  rev: 0,
  saving: false,
  online: true,
  lastSavedAt: null,
  lastSavePending: false,
  cursor: 0,
  selectedNote: null, // { stepIndex, string }
  range: null, // { anchor, focus }
  clipboard: [],
  autoAdvance: true,
  prefs: { loop: true, countIn: false, metronome: false, speed: 1, theoryOpen: true },
  undoStack: [],
  redoStack: [],
  theoryReadout: null,
  hoverReadout: null,
  playingStep: null,
  transportState: 'stopped',
  savedRiffs: [],
  libTab: 'examples',
  wavBusy: false,
  engineStatus: 'idle', // 'idle' | 'loading' | 'ready' | 'unavailable'
  engineBankLabel: '',
};

const engine = new PlaybackEngine({
  onState: () => { updateTransportState(); },
});

// ---------------------------------------------------------------------------
// Riff document helpers
// ---------------------------------------------------------------------------
function blankRiff() {
  return {
    name: 'Untitled Riff',
    style: 'Other',
    description: '',
    tempo: 110,
    timeSignature: '4/4',
    swing: 0,
    key: { root: 'E', scale: 'minorPentatonic', chord: 'none', restrict: false, highlight: true },
    sound: { preset: 'clean', ...presetDefaults('clean'), engine: 'procedural' },
    defaultDuration: 0.5,
    steps: [],
  };
}

function normalizeRiff(input) {
  const base = blankRiff();
  const src = input && typeof input === 'object' ? input : {};
  const riff = { ...base, ...clone(src) };
  riff.name = String(riff.name || 'Untitled Riff').slice(0, 80) || 'Untitled Riff';
  riff.style = String(riff.style || 'Other');
  riff.description = String(riff.description || '');
  riff.tempo = clampTempo(Math.round(Number(riff.tempo) || 110));
  if (!TIME_SIGNATURES[riff.timeSignature]) riff.timeSignature = '4/4';
  riff.swing = clamp(Math.round(Number(riff.swing) || 0), 0, 100);
  const keyIn = src.key && typeof src.key === 'object' ? src.key : {};
  riff.key = {
    root: NOTE_NAMES.includes(keyIn.root) ? keyIn.root : 'E',
    scale: SCALES[keyIn.scale] ? keyIn.scale : 'minorPentatonic',
    chord: CHORDS[keyIn.chord] ? keyIn.chord : 'none',
    restrict: Boolean(keyIn.restrict),
    highlight: keyIn.highlight !== false,
  };
  const soundIn = src.sound && typeof src.sound === 'object' ? src.sound : {};
  const preset = PRESET_CONFIG[soundIn.preset] ? soundIn.preset : 'clean';
  const defaults = presetDefaults(preset);
  const sound = { preset, engine: normalizeEngine(soundIn.engine) };
  KNOB_KEYS.forEach((k) => { sound[k] = Number.isFinite(Number(soundIn[k])) ? clamp01(Number(soundIn[k])) : defaults[k]; });
  riff.sound = sound;
  if (!ALLOWED_DURATIONS.includes(Number(riff.defaultDuration))) riff.defaultDuration = 0.5;
  const steps = Array.isArray(src.steps) ? src.steps.slice(0, 512) : [];
  riff.steps = steps.filter((s) => s && typeof s === 'object').map((s) => {
    const duration = ALLOWED_DURATIONS.reduce((best, d) => (Math.abs(d - Number(s.duration)) < Math.abs(best - Number(s.duration)) ? d : best), 0.25);
    const seen = new Set();
    const notes = [];
    for (const n of Array.isArray(s.notes) ? s.notes.slice(0, 6) : []) {
      const note = normalizeNote(n);
      if (!note || seen.has(note.string)) continue;
      seen.add(note.string);
      notes.push(note);
    }
    return { duration, notes };
  });
  return riff;
}

function hasPlayableNotes() {
  return state.riff.steps.some((s) => s.notes && s.notes.length > 0);
}

function normalizedRange() {
  if (!state.range) return null;
  const a = clamp(state.range.anchor, 0, Math.max(0, state.riff.steps.length - 1));
  const b = clamp(state.range.focus, 0, Math.max(0, state.riff.steps.length - 1));
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

function positionLabel(beatInBar, timeSignature) {
  if (timeSignature === '6/8') {
    const eighths = beatInBar * 2;
    const whole = Math.floor(eighths + 1e-6) + 1;
    const frac = eighths - (whole - 1);
    return `${whole}${Math.abs(frac - 0.5) < 1e-4 ? ' &' : ''}`;
  }
  return beatLabel(beatInBar);
}

// ---------------------------------------------------------------------------
// Preferences, clipboard and working-copy persistence
// ---------------------------------------------------------------------------
function loadLocalJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}

function loadPrefs() {
  const p = loadLocalJson(PREFS_KEY, {});
  state.prefs = {
    loop: p.loop !== false,
    countIn: Boolean(p.countIn),
    metronome: Boolean(p.metronome),
    speed: [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5].includes(Number(p.speed)) ? Number(p.speed) : 1,
    theoryOpen: p.theoryOpen !== false,
  };
  state.autoAdvance = p.autoAdvance !== false;
  const clip = loadLocalJson(CLIPBOARD_KEY, []);
  state.clipboard = Array.isArray(clip)
    ? clip.filter((s) => s && ALLOWED_DURATIONS.includes(Number(s.duration)) && Array.isArray(s.notes)).map((s) => ({
      duration: Number(s.duration),
      notes: s.notes.map((n) => normalizeNote(n)).filter(Boolean),
    }))
    : [];
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...state.prefs, autoAdvance: state.autoAdvance }));
  } catch { /* ignore */ }
}

function persistClipboard() {
  try { localStorage.setItem(CLIPBOARD_KEY, JSON.stringify(state.clipboard)); } catch { /* ignore */ }
}

let workingTimer = null;
function saveWorkingNow() {
  if (!state.riff) return;
  store.saveWorking({
    riff: stripLocal(state.riff),
    currentId: state.currentId,
    cursor: state.cursor,
    dirty: state.dirty,
    savedAt: state.lastSavedAt || null,
  });
}

function scheduleWorkingSave() {
  clearTimeout(workingTimer);
  workingTimer = setTimeout(saveWorkingNow, 220);
}

function markDirty() {
  state.rev++;
  state.dirty = true;
  updateSaveStatus();
  scheduleWorkingSave();
}

function updateSaveStatus() {
  const pending = state.currentId ? Boolean(state.savedRiffs.find((r) => r.id === state.currentId)?._pending || state.lastSavePending) : false;
  let mode = 'new';
  let text = 'Not saved yet';
  if (state.saving) {
    mode = 'saving'; text = 'Saving…';
  } else if (state.dirty) {
    mode = 'dirty';
    text = state.currentId ? 'Unsaved changes' : (hasPlayableNotes() ? 'Not saved yet' : 'New riff');
    if (!state.online) text += ' · offline';
  } else if (state.currentId) {
    if (pending) { mode = 'offline'; text = 'Saved on this device · sync pending'; }
    else { mode = 'saved'; text = `Saved · ${timeLabel(state.lastSavedAt) || 'in library'}`; }
  }
  els.saveStatus.dataset.state = mode;
  els.saveStatusText.textContent = text;
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------
function toast(message, type = 'info', ms = 3200) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.setAttribute('role', 'status');
  el.textContent = message;
  els.toastContainer.appendChild(el);
  while (els.toastContainer.children.length > 4) els.toastContainer.firstElementChild.remove();
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 300);
  }, ms);
}

// ---------------------------------------------------------------------------
// Rendering: document header, transport, amp rack, theory panel
// ---------------------------------------------------------------------------
function renderHeaderDoc() {
  if (document.activeElement !== els.riffName) els.riffName.value = state.riff.name;
  const style = state.riff.style;
  if (!Array.from(els.riffStyle.options).some((o) => o.value === style)) {
    const opt = document.createElement('option');
    opt.value = style; opt.textContent = style;
    els.riffStyle.appendChild(opt);
  }
  els.riffStyle.value = style;
}

function renderTransportValues() {
  const riff = state.riff;
  const bpm = Math.round(riff.tempo);
  if (document.activeElement !== els.tempoInput) els.tempoInput.value = bpm;
  els.tempoSlider.value = bpm;
  const speed = state.prefs.speed;
  els.tempoEffective.textContent = speed === 1 ? 'At 100% speed' : `At ${Math.round(speed * 100)}% speed → ${Math.round(bpm * speed)} BPM`;
  $$('#timesig-buttons [data-timesig]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.timesig === riff.timeSignature));
  });
  const tsHints = { '4/4': '4 quarter-note beats per bar', '3/4': '3 quarter-note beats per bar', '6/8': '6 eighth notes · 2 dotted-quarter pulses' };
  els.timesigHint.textContent = tsHints[riff.timeSignature] || '';
  els.swingSlider.value = riff.swing;
  els.swingValue.textContent = `${riff.swing}%`;
  els.swingHint.textContent = swingDescription(riff.swing);
  els.speedSelect.value = String(speed);
  els.speedHint.textContent = `Plays at ${Math.round(bpm * speed)} BPM`;
  els.btnLoop.setAttribute('aria-pressed', String(state.prefs.loop));
  els.btnCountin.setAttribute('aria-pressed', String(state.prefs.countIn));
  els.btnMetronome.setAttribute('aria-pressed', String(state.prefs.metronome));
}

function swingDescription(v) {
  if (v <= 0) return 'Straight eighths';
  if (v < 25) return 'Light swing';
  if (v < 55) return 'Medium shuffle';
  if (v < 78) return 'Triplet shuffle feel';
  return 'Heavy dotted swing';
}

function updateKnobUi(key, v) {
  const k = els.knobs[key];
  if (!k) return;
  k.dial.style.setProperty('--p', clamp01(v).toFixed(3));
  k.output.textContent = `${Math.round(clamp01(v) * 100)}%`;
}

function engineHintText() {
  const mode = normalizeEngine(state.riff.sound.engine);
  if (mode === 'procedural') return 'Procedural synth · physical-model plucks, no downloads';
  if (state.engineStatus === 'loading') return 'Sample engine · loading CC0 recordings…';
  if (state.engineStatus === 'ready') return `Sample engine · ${state.engineBankLabel || 'CC0 recordings'} through the same amp`;
  if (state.engineStatus === 'unavailable') return 'Sample engine · recordings unavailable, falling back to synth';
  return 'Sample engine · CC0 direct recordings through the same amp';
}

function renderPresetsAndKnobs() {
  const sound = state.riff.sound;
  $$('#preset-buttons [data-preset]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.preset === sound.preset));
  });
  const mode = normalizeEngine(sound.engine);
  $$('#engine-buttons [data-engine]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.engine === mode));
  });
  if (els.engineHint) els.engineHint.textContent = engineHintText();
  const cfg = PRESET_CONFIG[sound.preset] || PRESET_CONFIG.clean;
  els.presetBlurb.textContent = cfg.blurb;
  KNOB_KEYS.forEach((key) => {
    const v = clamp01(sound[key]);
    els.knobs[key].input.value = Math.round(v * 100);
    updateKnobUi(key, v);
  });
}

function populateSelects() {
  els.theoryRoot.innerHTML = NOTE_NAMES.map((n) => `<option value="${n}">${n}</option>`).join('');
  els.theoryScale.innerHTML = Object.entries(SCALES).map(([k, s]) => `<option value="${k}">${esc(s.name)}</option>`).join('');
  els.theoryChord.innerHTML = Object.entries(CHORDS).map(([k, c]) => `<option value="${k}">${esc(c.name)}</option>`).join('');
}

function renderTheoryPanel() {
  const key = state.riff.key;
  els.theoryRoot.value = key.root;
  els.theoryScale.value = key.scale;
  els.theoryChord.value = key.chord;
  els.theoryHighlight.checked = Boolean(key.highlight);
  els.theoryRestrict.checked = Boolean(key.restrict);
  const rootPc = pitchClass(key.root);
  const scale = SCALES[key.scale] || SCALES.naturalMinor;
  const names = scaleNoteNames(key.root, key.scale);
  els.scaleNotes.innerHTML = names.map((n) => `<span class="chip${pitchClass(n) === rootPc ? ' root' : ''}">${esc(n)}</span>`).join('');
  if (key.chord === 'none') {
    els.chordNotes.innerHTML = '<span class="chip none">No chord overlay</span>';
  } else {
    const ivs = CHORDS[key.chord].intervals;
    els.chordNotes.innerHTML = ivs.map((iv) => {
      const n = NOTE_NAMES[(rootPc + iv) % 12];
      return `<span class="chip ${iv === 0 ? 'root' : 'chord'}">${esc(n)}</span>`;
    }).join('');
  }
  const lockText = key.restrict
    ? '<strong>Locked:</strong> only scale tones can be written to the fretboard.'
    : 'Turn on <strong>Lock notes to scale</strong> to block out-of-scale frets.';
  const highlightText = key.highlight ? 'Scale tones are highlighted on the fretboard.' : 'Fretboard highlighting is off (scale still applies to locking).';
  els.theorySummary.innerHTML = `<strong>${esc(key.root)} ${esc(scale.name)}</strong> · ${names.length} notes per octave. ${highlightText} ${lockText}`;
  els.theoryBody.hidden = !state.prefs.theoryOpen;
  els.btnHideTheory.textContent = state.prefs.theoryOpen ? 'Hide' : 'Show';
  els.btnToggleTheory.setAttribute('aria-pressed', String(state.prefs.theoryOpen));
}

// ---------------------------------------------------------------------------
// Fretboard rendering + readout
// ---------------------------------------------------------------------------
function readoutInfo(string, fret) {
  const note = midiToNote(STRING_OPEN[string] + Number(fret));
  return { string: Number(string), fret: Number(fret), ...note };
}

function readoutHtml(info) {
  if (!info) return 'Hover or click a fret to inspect its pitch.';
  const key = state.riff.key;
  const cls = info.pc === pitchClass(key.root) ? 'ro-root' : 'ro-note';
  const where = info.fret === 0 ? 'open' : `fret ${info.fret}`;
  return `<span>FRET</span> ${esc(STRING_NAMES[info.string])} string · ${where} → <span class="${cls}">${esc(info.label)}</span> <span>(${info.freq.toFixed(1)} Hz · MIDI ${info.midi})</span>`;
}

function refreshReadout() {
  const info = state.hoverReadout || state.theoryReadout;
  els.fretReadout.innerHTML = readoutHtml(info);
}

function renderFretboard() {
  const steps = state.riff.steps;
  const key = state.riff.key;
  const selectedNotes = state.cursor < steps.length ? steps[state.cursor].notes : [];
  const selSet = new Set(selectedNotes.map((n) => `${n.string}:${n.fret}`));
  const selected = state.selectedNote;
  const used = new Set();
  for (const step of steps) for (const n of step.notes) used.add(`${n.string}:${n.fret}`);
  const html = [];
  html.push(`<div class="fretboard${key.highlight ? '' : ' no-highlight'}${key.restrict ? ' locked' : ''}" role="group" aria-label="Guitar fretboard, frets 0 to 24">`);
  html.push('<div class="fb-row fb-markers"><div class="fb-label">INLAY</div><div class="fb-marker open-marker">OPEN</div>');
  for (let fret = 1; fret <= 24; fret++) {
    const cls = INLAY_FRETS.has(fret) ? `fb-marker inlay${DOUBLE_INLAYS.has(fret) ? ' double' : ''}` : 'fb-marker';
    html.push(`<div class="${cls}"></div>`);
  }
  html.push('</div>');
  for (const str of TAB_STRINGS) {
    html.push(`<div class="fb-row string-row" style="--sw:${STRING_SIZES[str]}"><div class="fb-label">${STRING_LABELS[str]}<small>${TUNING_LABELS[str]}</small></div>`);
    for (let fret = 0; fret <= 24; fret++) {
      const midi = STRING_OPEN[str] + fret;
      const note = midiToNote(midi);
      const c = classifyFret(midi, key);
      const isSel = selSet.has(`${str}:${fret}`);
      const isSelNote = selected && selected.stepIndex === state.cursor && selected.string === str && steps[selected.stepIndex]?.notes.some((n) => n.string === str && n.fret === fret);
      const blocked = key.restrict && !c.inScale;
      const classes = ['fb-cell'];
      if (fret === 0) classes.push('fb-open');
      classes.push(c.inScale ? 'in-scale' : 'out-scale');
      if (c.isRoot) classes.push('is-root');
      if (c.isChordTone) classes.push('chord-tone');
      if (isSel) classes.push('in-selected-step');
      if (isSelNote) classes.push('is-selected-note');
      if (used.has(`${str}:${fret}`)) classes.push('used');
      if (blocked) classes.push('blocked');
      const aria = `${STRING_NAMES[str]} string, fret ${fret}, ${note.label}${c.inScale ? '' : ', outside scale'}${isSelNote ? ', selected' : ''}`;
      html.push(`<button type="button" class="${classes.join(' ')}" data-string="${str}" data-fret="${fret}" data-midi="${midi}" data-note="${note.label}" data-pc="${note.pc}" aria-label="${esc(aria)}" aria-pressed="${Boolean(isSelNote)}" title="${esc(STRING_NAMES[str])} string · fret ${fret} · ${note.label} (${note.freq.toFixed(1)} Hz)"><span class="fb-note">${note.label}</span></button>`);
    }
    html.push('</div>');
  }
  html.push('</div>');
  els.fretboardWrap.innerHTML = html.join('');
  refreshReadout();
}

// ---------------------------------------------------------------------------
// Tablature rendering
// ---------------------------------------------------------------------------
function renderTab() {
  const steps = state.riff.steps;
  const riff = state.riff;
  const widthFor = (dur) => TAB_WIDTHS[dur] || 54;
  const layout = getBarLayout(steps, riff.timeSignature);
  const range = normalizedRange();
  const cursor = state.cursor;
  const selNote = state.selectedNote;
  const parts = [];
  parts.push('<div class="tab-grid" role="group" aria-label="Tablature">');

  // Header row
  parts.push('<div class="tab-row tab-head"><div class="tab-label">BAR</div>');
  steps.forEach((step, i) => {
    const w = widthFor(step.duration);
    const lay = layout[i];
    const cls = ['tab-cell', 'head-cell'];
    if (lay.isBarStart) cls.push('bar-start');
    if (range && i >= range.start && i <= range.end) cls.push('is-range');
    if (i === cursor) cls.push('is-cursor');
    const label = lay.isBarStart ? `<span class="bar-num">${lay.barIndex + 1}</span>` : '';
    parts.push(`<div class="${cls.join(' ')}" data-step="${i}" style="width:${w}px" title="Step ${i + 1} · ${DURATION_FULL[step.duration] || ''} · click to select, shift-click to select a section">${label}<span class="beat-label">${esc(positionLabel(lay.beatInBar, riff.timeSignature))}</span></div>`);
  });
  parts.push(`<div class="tab-cell head-cell add-col${cursor === steps.length ? ' is-cursor' : ''}" data-step="add" style="width:54px" title="New step at the end">+</div></div>`);

  // String rows
  for (const str of TAB_STRINGS) {
    parts.push(`<div class="tab-row string-row" data-string="${str}"><div class="tab-label">${STRING_LABELS[str]}</div>`);
    steps.forEach((step, i) => {
      const w = widthFor(step.duration);
      const lay = layout[i];
      const cls = ['tab-cell'];
      if (lay.isBarStart) cls.push('bar-start');
      if (range && i >= range.start && i <= range.end) cls.push('is-range');
      if (i === cursor) cls.push('is-cursor');
      const note = step.notes.find((n) => n.string === str);
      let content = '';
      if (note) {
        const info = readoutInfo(str, note.fret);
        const selected = selNote && selNote.stepIndex === i && selNote.string === str;
        const vel = noteVelocity(note);
        const art = NOTE_ARTICULATION_META[noteArticulation(note)];
        const noteClasses = ['tab-note'];
        if (selected) noteClasses.push('is-selected');
        if (vel < 0.52) noteClasses.push('vel-soft');
        else if (vel > 0.86) noteClasses.push('vel-hard');
        if (art.id !== 'normal') noteClasses.push(`art-${art.id}`);
        const feelText = `${Math.round(vel * 100)}% pick${art.id !== 'normal' ? `, ${art.label.toLowerCase()}` : ''}`;
        content = `<button type="button" class="${noteClasses.join(' ')}" data-step="${i}" data-string="${str}" data-fret="${note.fret}" data-velocity="${vel.toFixed(2)}" data-articulation="${art.id}" data-mark="${esc(art.mark)}" style="--vel:${vel.toFixed(2)}" aria-label="${esc(STRING_LABELS[str])} string fret ${note.fret}, ${esc(info.label)}, ${esc(feelText)}${selected ? ', selected' : ''}" aria-pressed="${Boolean(selected)}" title="${esc(STRING_NAMES[str])} string · fret ${note.fret} · ${esc(info.label)} · ${esc(feelText)}">${note.fret}</button>`;
      }
      parts.push(`<div class="${cls.join(' ')}" data-step="${i}" data-string="${str}" style="width:${w}px">${content}</div>`);
    });
    parts.push(`<div class="tab-cell add-col${cursor === steps.length ? ' is-cursor' : ''}" data-step="add" style="width:54px" title="Click + then pick frets to add new steps"></div></div>`);
  }

  // Rhythm footer row
  parts.push('<div class="tab-row tab-foot"><div class="tab-label">RHY</div>');
  steps.forEach((step, i) => {
    const w = widthFor(step.duration);
    const cls = ['tab-cell', 'foot-cell'];
    if (range && i >= range.start && i <= range.end) cls.push('is-range');
    if (i === cursor) cls.push('is-cursor');
    parts.push(`<div class="${cls.join(' ')}" data-step="${i}" style="width:${w}px">${DURATION_SHORT[step.duration] || ''}</div>`);
  });
  parts.push(`<div class="tab-cell add-col foot-cell${cursor === steps.length ? ' is-cursor' : ''}" data-step="add" style="width:54px">ADD</div></div>`);
  parts.push('</div>');

  const empty = steps.length === 0
    ? '<div class="tab-empty">No steps yet — click a fret on the fretboard to write your first note, or press <strong>Rest</strong> to add a rest.</div>'
    : '';
  els.tabWrap.innerHTML = empty + parts.join('');
  applyPlayingHighlight();
}

function applyPlayingHighlight() {
  $$('.tab-cell.is-playing', els.tabWrap).forEach((el) => el.classList.remove('is-playing'));
  if (state.playingStep === null || state.playingStep === undefined) return;
  $$(`.tab-cell[data-step="${state.playingStep}"]`, els.tabWrap).forEach((el) => el.classList.add('is-playing'));
}

function setPlayingStep(idx) {
  if (state.playingStep === idx) return;
  state.playingStep = idx;
  applyPlayingHighlight();
}

function renderToolbar() {
  const steps = state.riff.steps;
  const range = normalizedRange();
  const activeDuration = state.cursor < steps.length ? steps[state.cursor].duration : state.riff.defaultDuration;
  $$('#duration-buttons [data-duration]').forEach((b) => {
    b.setAttribute('aria-pressed', String(Number(b.dataset.duration) === activeDuration));
  });
  els.autoAdvance.checked = state.autoAdvance;
  els.btnUndo.disabled = state.undoStack.length === 0;
  els.btnRedo.disabled = state.redoStack.length === 0;
  els.btnCopy.disabled = steps.length === 0;
  els.btnPaste.disabled = state.clipboard.length === 0;
  els.btnDeleteStep.disabled = steps.length === 0 || (!range && state.cursor >= steps.length);
  els.btnRemoveNote.disabled = !state.selectedNote;
  els.btnRest.disabled = state.cursor < steps.length && steps[state.cursor].notes.length === 0 && steps.length > 0 ? false : false;
  const selectedNote = state.selectedNote
    ? steps[state.selectedNote.stepIndex]?.notes.find((x) => x.string === state.selectedNote.string)
    : null;
  const feelDisabled = !selectedNote;
  if (els.noteVelocity) {
    els.noteVelocity.disabled = feelDisabled;
    const pct = Math.round(noteVelocity(selectedNote) * 100);
    if (document.activeElement !== els.noteVelocity) els.noteVelocity.value = String(pct);
    if (els.noteVelocityValue) els.noteVelocityValue.textContent = feelDisabled ? '—' : `${pct}%`;
  }
  if (els.articulationButtons) {
    const activeArt = selectedNote ? noteArticulation(selectedNote) : null;
    $$('#articulation-buttons [data-articulation]').forEach((b) => {
      b.disabled = feelDisabled;
      b.setAttribute('aria-pressed', String(Boolean(activeArt) && activeArt === b.dataset.articulation));
    });
  }
  let hint = DEFAULT_HINT;
  if (range) {
    hint = `Section selected: steps ${range.start + 1}–${range.end + 1} (${range.end - range.start + 1} step${range.end > range.start ? 's' : ''}). Use Copy, Paste or Delete step — or click a step to clear the selection.`;
  } else if (state.selectedNote) {
    const n = selectedNote;
    if (n) {
      const info = readoutInfo(n.string, n.fret);
      const art = NOTE_ARTICULATION_META[noteArticulation(n)];
      hint = `Selected note: ${STRING_NAMES[n.string]} string, fret ${n.fret} → ${info.label} · ${Math.round(noteVelocity(n) * 100)}% pick · ${art.label}. Adjust its feel in the toolbar, press Delete or “Remove note” to erase it, or click another fret on the same string to change it.`;
    }
  } else if (state.cursor === steps.length) {
    hint = `Cursor is at the end (step ${steps.length + 1}, the next new step). Click a fret to write a new ${DURATION_FULL[state.riff.defaultDuration] || ''} step${state.autoAdvance ? '' : ' and keep it selected for chords'}.`;
  } else {
    hint = `Editing step ${state.cursor + 1} of ${steps.length} (${DURATION_FULL[steps[state.cursor]?.duration] || ''}). Click frets to fill this step — multiple strings make a chord. Use “+ New step” to move to the end.`;
  }
  els.editorHint.textContent = hint;
}

// ---------------------------------------------------------------------------
// Library rendering
// ---------------------------------------------------------------------------
function renderLibrary() {
  els.libTabExamples.setAttribute('aria-selected', String(state.libTab === 'examples'));
  els.libTabSaved.setAttribute('aria-selected', String(state.libTab === 'saved'));
  els.savedCount.textContent = String(state.savedRiffs.length);
  if (state.libTab === 'examples') {
    els.libraryBody.innerHTML = EXAMPLE_RIFFS.map((r) => {
      const keyText = `${r.key.root} ${SCALES[r.key.scale]?.short || r.key.scale}`;
      const preset = PRESET_CONFIG[r.sound.preset]?.label || r.sound.preset;
      return `<article class="lib-card" data-example-id="${esc(r.id)}">
        <div class="lib-card-top"><span class="lib-name">${esc(r.name)}</span><span class="badge style">${esc(r.style)}</span></div>
        <p class="lib-desc">${esc(r.description)}</p>
        <div class="lib-meta"><span>${Math.round(r.tempo)} BPM</span><span>${esc(r.timeSignature)}</span><span>${esc(keyText)}</span><span>${esc(preset)}</span>${r.swing ? `<span>swing ${r.swing}%</span>` : ''}<span>${r.steps.length} steps</span></div>
        <div class="lib-actions"><button type="button" class="btn btn-small" data-action="load-example" data-id="${esc(r.id)}">Load example</button></div>
      </article>`;
    }).join('');
  } else {
    const saved = state.savedRiffs;
    if (!saved.length) {
      els.libraryBody.innerHTML = `<div class="lib-empty">No saved riffs yet.<br>Write something on the fretboard and press <strong>Save</strong> — it will be stored as JSON on the server and mirrored on this device.</div>`;
    } else {
      els.libraryBody.innerHTML = saved.map((r) => {
        const keyText = `${r.key?.root || 'E'} ${SCALES[r.key?.scale]?.short || r.key?.scale || ''}`;
        const preset = PRESET_CONFIG[r.sound?.preset]?.label || 'Clean';
        const isCurrent = r.id === state.currentId;
        const badges = [];
        if (isCurrent) badges.push('<span class="badge">Open</span>');
        if (r._pending) badges.push('<span class="badge pending">Sync pending</span>');
        return `<article class="lib-card" data-saved-id="${esc(r.id)}">
          <div class="lib-card-top"><span class="lib-name">${esc(r.name || 'Untitled Riff')}</span><span class="lib-badges">${badges.join(' ')}<span class="badge style">${esc(r.style || 'Other')}</span></div>
          <div class="lib-meta"><span>${Math.round(r.tempo || 120)} BPM</span><span>${esc(r.timeSignature || '4/4')}</span><span>${esc(keyText)}</span><span>${esc(preset)}</span><span>${(r.steps || []).length} steps</span><span>${esc(timeLabel(Date.parse(r.updatedAt)) || '')}</span></div>
          <div class="lib-actions"><button type="button" class="btn btn-small lib-btn danger" data-action="delete-saved" data-id="${esc(r.id)}">Delete</button><button type="button" class="btn btn-small lib-btn" data-action="load-saved" data-id="${esc(r.id)}">Load</button></div>
        </article>`;
      }).join('');
    }
  }
  const pendingCount = state.savedRiffs.filter((r) => r._pending).length;
  els.libSync.textContent = state.online
    ? `Server JSON + device mirror${pendingCount ? ` · ${pendingCount} pending sync` : ''}`
    : 'Offline — using device storage; changes sync when the server is back';
}

// ---------------------------------------------------------------------------
// History (undo / redo)
// ---------------------------------------------------------------------------
function snapshot() {
  return {
    steps: clone(state.riff.steps),
    defaultDuration: state.riff.defaultDuration,
    cursor: state.cursor,
    range: state.range ? { ...state.range } : null,
    selectedNote: state.selectedNote ? { ...state.selectedNote } : null,
  };
}

function pushUndo() {
  state.undoStack.push(snapshot());
  if (state.undoStack.length > 100) state.undoStack.shift();
  state.redoStack = [];
}

function applySnapshot(snap) {
  state.riff.steps = clone(snap.steps);
  state.riff.defaultDuration = snap.defaultDuration;
  state.cursor = clamp(snap.cursor, 0, state.riff.steps.length);
  state.range = snap.range ? { ...snap.range } : null;
  state.selectedNote = snap.selectedNote ? { ...snap.selectedNote } : null;
}

function ensureStoppedForEdit() {
  if (engine.getState() !== 'stopped') engine.stop();
}

function updateReadoutForSelection() {
  state.hoverReadout = null;
  state.theoryReadout = null;
  if (state.selectedNote) {
    const step = state.riff.steps[state.selectedNote.stepIndex];
    const n = step?.notes.find((x) => x.string === state.selectedNote.string);
    if (n) { state.theoryReadout = readoutInfo(n.string, n.fret); return; }
  }
  if (state.cursor < state.riff.steps.length) {
    const notes = state.riff.steps[state.cursor].notes;
    if (notes.length) state.theoryReadout = readoutInfo(notes[0].string, notes[0].fret);
  }
}

function commitEdit(message) {
  state.rev++;
  state.dirty = true;
  updateReadoutForSelection();
  renderAll();
  updateSaveStatus();
  scheduleWorkingSave();
  if (message) toast(message, 'info', 2000);
}

function undo() {
  if (!state.undoStack.length) return;
  ensureStoppedForEdit();
  state.redoStack.push(snapshot());
  applySnapshot(state.undoStack.pop());
  afterHistory();
  toast('Undo', 'info', 1400);
}

function redo() {
  if (!state.redoStack.length) return;
  ensureStoppedForEdit();
  state.undoStack.push(snapshot());
  applySnapshot(state.redoStack.pop());
  afterHistory();
  toast('Redo', 'info', 1400);
}

function afterHistory() {
  state.rev++;
  state.dirty = true;
  updateReadoutForSelection();
  renderAll();
  updateSaveStatus();
  scheduleWorkingSave();
}

// ---------------------------------------------------------------------------
// Editor actions
// ---------------------------------------------------------------------------
function addFretToStep(string, fret, keepInStep = false) {
  const key = state.riff.key;
  const midi = fretToMidi(string, fret);
  const info = readoutInfo(string, fret);
  const cls = classifyFret(midi, key);
  if (key.restrict && !cls.inScale) {
    toast(`${info.label} is outside ${key.root} ${SCALES[key.scale].short} — scale lock is on. Pick a highlighted fret or unlock the scale.`, 'warn');
    refreshReadout();
    return false;
  }
  state.theoryReadout = info;
  const existingNote = state.cursor < state.riff.steps.length
    ? state.riff.steps[state.cursor].notes.find((n) => n.string === string)
    : null;
  engine.previewNote(midi, 0.5, notePreviewOptions(existingNote, string, fret));
  ensureStoppedForEdit();
  pushUndo();
  const steps = state.riff.steps;
  if (state.cursor < steps.length) {
    const step = steps[state.cursor];
    const idx = step.notes.findIndex((n) => n.string === string);
    if (idx >= 0 && step.notes[idx].fret === fret) {
      step.notes.splice(idx, 1);
      state.selectedNote = null;
      commitEdit(`Removed ${info.label} from step ${state.cursor + 1}.`);
    } else if (idx >= 0) {
      step.notes[idx].fret = fret;
      state.selectedNote = { stepIndex: state.cursor, string };
      commitEdit(`Changed ${STRING_NAMES[string]} string to fret ${fret} (${info.label}).`);
    } else {
      step.notes.push({ string, fret });
      step.notes.sort((a, b) => a.string - b.string);
      state.selectedNote = { stepIndex: state.cursor, string };
      commitEdit(`Added ${info.label} to step ${state.cursor + 1}.`);
    }
    return true;
  }
  // Cursor is at the virtual end: append a new step.
  steps.push({ duration: state.riff.defaultDuration || 0.5, notes: [{ string, fret }] });
  const newIdx = steps.length - 1;
  state.range = null;
  if (keepInStep || !state.autoAdvance) {
    state.cursor = newIdx;
    state.selectedNote = { stepIndex: newIdx, string };
  } else {
    state.cursor = steps.length;
    state.selectedNote = null;
  }
  commitEdit(`Added ${info.label} at step ${newIdx + 1}.`);
  return true;
}

/** Update velocity and/or articulation of the currently selected note. */
function applyNoteFeel(patch = {}) {
  if (!state.selectedNote) return false;
  const step = state.riff.steps[state.selectedNote.stepIndex];
  const note = step?.notes.find((x) => x.string === state.selectedNote.string);
  if (!note) return false;
  const nextVelocity = patch.velocity !== undefined ? Math.round(clamp(Number(patch.velocity), 0.05, 1) * 100) / 100 : null;
  const nextArticulation = patch.articulation !== undefined && NOTE_ARTICULATION_IDS.includes(patch.articulation)
    ? patch.articulation
    : null;
  const velChanged = nextVelocity !== null && Math.abs(noteVelocity(note) - nextVelocity) > 1e-6;
  const artChanged = nextArticulation !== null && noteArticulation(note) !== nextArticulation;
  if (!velChanged && !artChanged) return false;
  ensureStoppedForEdit();
  pushUndo();
  if (velChanged) note.velocity = nextVelocity;
  if (artChanged) {
    if (nextArticulation === 'normal') delete note.articulation;
    else note.articulation = nextArticulation;
  }
  const parts = [];
  if (velChanged) parts.push(`${Math.round(nextVelocity * 100)}% pick`);
  if (artChanged) parts.push(NOTE_ARTICULATION_META[nextArticulation].label.toLowerCase());
  commitEdit(`Note feel updated · ${parts.join(' · ')}.`);
  const midi = fretToMidi(note.string, note.fret);
  engine.previewNote(midi, 0.5, notePreviewOptions(note, note.string, note.fret));
  return true;
}

function removeSelectedNote() {
  if (!state.selectedNote) return;
  const { stepIndex, string } = state.selectedNote;
  const step = state.riff.steps[stepIndex];
  if (!step) { state.selectedNote = null; return; }
  const idx = step.notes.findIndex((n) => n.string === string);
  if (idx < 0) { state.selectedNote = null; renderAll(); return; }
  const info = readoutInfo(string, step.notes[idx].fret);
  ensureStoppedForEdit();
  pushUndo();
  step.notes.splice(idx, 1);
  state.selectedNote = null;
  commitEdit(`Removed note ${info.label}.`);
}

function selectStep(index, { keepRange = false } = {}) {
  state.cursor = clamp(index, 0, state.riff.steps.length);
  if (!keepRange) state.range = null;
  state.selectedNote = null;
  updateReadoutForSelection();
  renderTab();
  renderFretboard();
  renderToolbar();
  renderTheoryPanel();
  scheduleWorkingSave();
}

function rangeSelectTo(index) {
  if (state.cursor >= state.riff.steps.length) {
    // No step selected yet: anchor at the clicked step.
    state.cursor = index;
    state.range = { anchor: index, focus: index };
  } else if (!state.range) {
    state.range = { anchor: state.cursor, focus: index };
  } else {
    state.range.focus = index;
  }
  state.cursor = clamp(index, 0, state.riff.steps.length - 1);
  state.selectedNote = null;
  updateReadoutForSelection();
  renderTab();
  renderFretboard();
  renderToolbar();
  scheduleWorkingSave();
}

function newStep() {
  state.cursor = state.riff.steps.length;
  state.range = null;
  state.selectedNote = null;
  updateReadoutForSelection();
  renderTab();
  renderFretboard();
  renderToolbar();
  renderTheoryPanel();
  scheduleWorkingSave();
}

function setDuration(beats) {
  if (!ALLOWED_DURATIONS.includes(beats)) return;
  if (state.cursor < state.riff.steps.length) {
    const step = state.riff.steps[state.cursor];
    state.riff.defaultDuration = beats;
    if (step.duration !== beats) {
      ensureStoppedForEdit();
      pushUndo();
      step.duration = beats;
      commitEdit(`Step ${state.cursor + 1} is now a ${DURATION_FULL[beats]} note (${DURATION_SHORT[beats]}).`);
    } else {
      renderToolbar();
      renderTransportValues();
      updateSaveStatus();
      scheduleWorkingSave();
    }
  } else {
    state.riff.defaultDuration = beats;
    state.rev++;
    state.dirty = true;
    renderToolbar();
    updateSaveStatus();
    scheduleWorkingSave();
  }
}

function addRest() {
  ensureStoppedForEdit();
  pushUndo();
  const steps = state.riff.steps;
  if (state.cursor < steps.length) {
    steps[state.cursor].notes = [];
    state.selectedNote = null;
    commitEdit(`Step ${state.cursor + 1} is now a rest.`);
    return;
  }
  steps.push({ duration: state.riff.defaultDuration || 0.5, notes: [] });
  const newIdx = steps.length - 1;
  state.range = null;
  state.selectedNote = null;
  if (state.autoAdvance) state.cursor = steps.length;
  else state.cursor = newIdx;
  commitEdit(`Rest added at step ${newIdx + 1}.`);
}

function insertStep() {
  ensureStoppedForEdit();
  pushUndo();
  const steps = state.riff.steps;
  const at = state.cursor < steps.length ? state.cursor + 1 : steps.length;
  steps.splice(at, 0, { duration: state.riff.defaultDuration || 0.5, notes: [] });
  state.cursor = at;
  state.range = null;
  state.selectedNote = null;
  commitEdit(`Inserted an empty step at position ${at + 1}.`);
}

function deleteStep() {
  const steps = state.riff.steps;
  const range = normalizedRange();
  let start; let count;
  if (range) { start = range.start; count = range.end - range.start + 1; }
  else if (state.cursor < steps.length) { start = state.cursor; count = 1; }
  else { toast('Select a step to delete first.', 'warn'); return; }
  ensureStoppedForEdit();
  pushUndo();
  steps.splice(start, count);
  state.cursor = Math.min(start, steps.length);
  state.range = null;
  state.selectedNote = null;
  commitEdit(`Deleted ${count} step${count > 1 ? 's' : ''}.`);
}

function copySection() {
  const steps = state.riff.steps;
  if (!steps.length) { toast('Nothing to copy yet.', 'warn'); return; }
  const range = normalizedRange();
  let a; let b;
  if (range) { a = range.start; b = range.end; }
  else if (state.cursor < steps.length) { a = state.cursor; b = state.cursor; }
  else { a = 0; b = steps.length - 1; }
  state.clipboard = clone(steps.slice(a, b + 1));
  persistClipboard();
  renderToolbar();
  toast(`Copied ${state.clipboard.length} step${state.clipboard.length > 1 ? 's' : ''}.`, 'success', 1800);
}

function pasteSection() {
  if (!state.clipboard.length) { toast('Clipboard is empty — copy a step or section first.', 'warn'); return; }
  ensureStoppedForEdit();
  pushUndo();
  const steps = state.riff.steps;
  const range = normalizedRange();
  let at;
  if (range) at = range.end + 1;
  else if (state.cursor < steps.length) at = state.cursor + 1;
  else at = steps.length;
  const pasted = clone(state.clipboard).map((s) => ({ duration: s.duration, notes: s.notes.map((n) => normalizeNote(n)).filter(Boolean) }));
  steps.splice(at, 0, ...pasted);
  state.cursor = at;
  state.range = { anchor: at, focus: at + pasted.length - 1 };
  state.selectedNote = null;
  commitEdit(`Pasted ${pasted.length} step${pasted.length > 1 ? 's' : ''}.`);
}

// ---------------------------------------------------------------------------
// Transport / playback
// ---------------------------------------------------------------------------
function buildPlayConfig() {
  const sound = { preset: state.riff.sound.preset, engine: normalizeEngine(state.riff.sound.engine) };
  KNOB_KEYS.forEach((k) => { sound[k] = state.riff.sound[k]; });
  return {
    steps: state.riff.steps,
    timeSignature: state.riff.timeSignature,
    tempo: state.riff.tempo,
    swing: state.riff.swing,
    speed: state.prefs.speed,
    loop: state.prefs.loop,
    countIn: state.prefs.countIn,
    metronome: state.prefs.metronome,
    sound,
  };
}

function updateTransportState() {
  const st = engine.getState();
  state.transportState = st;
  els.btnPlay.classList.toggle('is-playing', st === 'playing');
  els.btnPlayLabel.textContent = st === 'playing' ? 'Pause' : st === 'paused' ? 'Resume' : 'Play';
  $('.ico', els.btnPlay).textContent = st === 'playing' ? '❚❚' : '▶';
  els.btnPlay.setAttribute('aria-label', st === 'playing' ? 'Pause playback' : st === 'paused' ? 'Resume playback' : 'Play riff');
  if (st === 'stopped') {
    setPlayingStep(null);
    els.transportStatus.textContent = 'Ready';
    els.transportStatus.className = 'transport-status';
    els.transportPosition.textContent = '';
    els.progressFill.style.width = '0%';
  } else if (st === 'paused') {
    els.transportStatus.textContent = 'Paused';
    els.transportStatus.className = 'transport-status is-paused';
  } else {
    els.transportStatus.textContent = 'Playing';
    els.transportStatus.className = 'transport-status is-playing';
  }
}

function formatBarBeat(pos, tl) {
  if (!tl) return '';
  const beats = pos.posInPass / tl.beatSec;
  const barBeats = tl.sig.barBeats;
  const bar = Math.floor(beats / barBeats + 1e-9) + 1;
  const inBar = beats - (bar - 1) * barBeats;
  const beat = tl.timeSignature === '6/8' ? Math.floor(inBar * 2 + 1e-6) + 1 : Math.floor(inBar + 1e-6) + 1;
  return `Bar ${bar} · Beat ${beat}`;
}

function playbackLoop() {
  if (engine.getState() === 'playing') {
    const pos = engine.getPosition();
    if (pos) {
      if (pos.phase === 'countin') {
        setPlayingStep(null);
        els.transportStatus.textContent = `Count-in · click ${pos.countInBeat + 1} of ${pos.countInTotal}`;
        els.transportStatus.className = 'transport-status is-countin';
        els.transportPosition.textContent = `count-in ${pos.countInBeat + 1}/${pos.countInTotal}`;
        els.progressFill.style.width = '0%';
      } else {
        setPlayingStep(pos.stepIndex);
        const tl = engine.getTimeline();
        const pct = tl && tl.totalSec ? clamp((pos.posInPass / tl.totalSec) * 100, 0, 100) : 0;
        els.progressFill.style.width = `${pct.toFixed(1)}%`;
        els.transportStatus.textContent = `Playing · step ${pos.stepIndex + 1} of ${state.riff.steps.length}`;
        els.transportStatus.className = 'transport-status is-playing';
        els.transportPosition.textContent = `${formatBarBeat(pos, tl)}${pos.pass > 0 ? ` · loop ${pos.pass + 1}` : ''}`;
      }
    }
  }
  requestAnimationFrame(playbackLoop);
}

async function handlePlayPause() {
  const st = engine.getState();
  if (st === 'playing') { await engine.pause(); return; }
  if (st === 'paused') { await engine.resume(); return; }
  if (!hasPlayableNotes()) { toast('Add at least one note before pressing Play.', 'warn'); return; }
  try {
    await engine.play(buildPlayConfig());
  } catch (err) {
    console.error(err);
    toast('Could not start audio: ' + (err?.message || err), 'error');
  }
}

function setTempo(value, { force = false } = {}) {
  const raw = Number(value);
  if (!Number.isFinite(raw)) return;
  const bpm = clampTempo(Math.round(raw));
  if (!force && bpm === state.riff.tempo) { renderTransportValues(); return; }
  state.riff.tempo = bpm;
  engine.updateTiming({ tempo: bpm });
  markDirty();
  renderTransportValues();
}

function setTimeSignature(ts) {
  if (!TIME_SIGNATURES[ts] || state.riff.timeSignature === ts) return;
  state.riff.timeSignature = ts;
  engine.updateTiming({ timeSignature: ts });
  markDirty();
  renderAll();
}

function togglePref(key, enginePatch) {
  state.prefs[key] = !state.prefs[key];
  savePrefs();
  engine.updateTiming(enginePatch(state.prefs[key]));
  renderTransportValues();
}

function selectPreset(presetKey) {
  if (!PRESET_CONFIG[presetKey]) return;
  const mode = normalizeEngine(state.riff.sound.engine);
  state.riff.sound = { preset: presetKey, ...presetDefaults(presetKey), engine: mode };
  engine.updateSound(presetKey, state.riff.sound);
  if (mode === 'sample') watchEngineLoad(engine.preloadCurrentSound(presetKey, state.riff.sound));
  markDirty();
  renderPresetsAndKnobs();
  toast(`${PRESET_CONFIG[presetKey].label} loaded — ${PRESET_CONFIG[presetKey].blurb}`, 'info', 2600);
}

let engineLoadSeq = 0;
function watchEngineLoad(loadPromise) {
  const seq = ++engineLoadSeq;
  state.engineStatus = 'loading';
  renderPresetsAndKnobs();
  Promise.resolve(loadPromise).then((bank) => {
    if (seq !== engineLoadSeq) return;
    if (normalizeEngine(state.riff.sound.engine) !== 'sample') return;
    state.engineStatus = bank ? 'ready' : 'unavailable';
    state.engineBankLabel = bank ? bank.label : '';
    renderPresetsAndKnobs();
  }).catch(() => {
    if (seq !== engineLoadSeq) return;
    state.engineStatus = 'unavailable';
    renderPresetsAndKnobs();
  });
}

/** Switch between the built-in procedural synth and the optional CC0 samples. */
function setEngine(engineKey) {
  const next = normalizeEngine(engineKey);
  if (normalizeEngine(state.riff.sound.engine) === next) return;
  state.riff.sound.engine = next;
  engineLoadSeq++;
  state.engineStatus = 'idle';
  state.engineBankLabel = '';
  markDirty();
  if (next === 'sample') {
    watchEngineLoad(engine.preloadCurrentSound(state.riff.sound.preset, state.riff.sound));
  } else {
    engine.updateSound(state.riff.sound.preset, state.riff.sound);
    renderPresetsAndKnobs();
  }
}

function applyKnobValue(key, value) {
  const v = clamp01(Number(value) / 100);
  state.riff.sound[key] = v;
  engine.updateSound(state.riff.sound.preset, state.riff.sound);
  updateKnobUi(key, v);
  markDirty();
}

async function previewCurrentNote() {
  let note = null;
  let string = 6;
  let fret = 0;
  if (state.selectedNote) {
    const n = state.riff.steps[state.selectedNote.stepIndex]?.notes.find((x) => x.string === state.selectedNote.string);
    if (n) { note = n; string = n.string; fret = n.fret; }
  }
  if (!note && state.cursor < state.riff.steps.length) {
    const n = state.riff.steps[state.cursor].notes[0];
    if (n) { note = n; string = n.string; fret = n.fret; }
  }
  const midi = fretToMidi(string, fret);
  await engine.previewNote(midi, 0.75, notePreviewOptions(note, string, fret));
}

// ---------------------------------------------------------------------------
// Theory panel actions
// ---------------------------------------------------------------------------
function setTheoryOpen(open) {
  state.prefs.theoryOpen = Boolean(open);
  savePrefs();
  renderTheoryPanel();
}

function onTheoryChanged() {
  markDirty();
  renderTheoryPanel();
  renderFretboard();
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------
function exportMidiFile() {
  if (!hasPlayableNotes()) { toast('Nothing to export yet — add some notes first.', 'warn'); return; }
  try {
    const result = exportMidi(state.riff);
    const blob = new Blob([result.bytes], { type: 'audio/midi' });
    downloadBlob(blob, `${safeName(state.riff.name)}.mid`);
    toast(`MIDI exported · ${result.noteCount} notes · ${Math.round(result.tempo)} BPM · ${result.bytes.length} bytes`, 'success');
    return result;
  } catch (err) {
    console.error(err);
    toast('MIDI export failed: ' + (err?.message || err), 'error');
    return null;
  }
}

async function exportWavFile() {
  if (state.wavBusy) return null;
  if (!hasPlayableNotes()) { toast('Nothing to export yet — add some notes first.', 'warn'); return null; }
  if (engine.getState() !== 'stopped') engine.stop();
  state.wavBusy = true;
  els.btnExportWav.disabled = true;
  const oldLabel = els.btnExportWav.textContent;
  els.btnExportWav.textContent = 'Rendering…';
  try {
    const result = await renderRiffOffline(state.riff);
    const wav = encodeWav(result.channels, result.sampleRate);
    downloadBlob(new Blob([wav], { type: 'audio/wav' }), `${safeName(state.riff.name)}.wav`);
    toast(`WAV exported · ${result.durationSec.toFixed(1)}s · 44.1 kHz stereo · ${(wav.length / 1048576).toFixed(1)} MB`, 'success');
    return { wav, result };
  } catch (err) {
    console.error(err);
    toast('WAV export failed: ' + (err?.message || err), 'error');
    return null;
  } finally {
    state.wavBusy = false;
    els.btnExportWav.disabled = false;
    els.btnExportWav.textContent = oldLabel;
  }
}

// ---------------------------------------------------------------------------
// Save / load / library actions
// ---------------------------------------------------------------------------
function renderAll() {
  renderHeaderDoc();
  renderTransportValues();
  renderPresetsAndKnobs();
  renderFretboard();
  renderTab();
  renderTheoryPanel();
  renderToolbar();
}

function applyLoadedDoc(doc, { currentId = null, dirty = false, cursor = null, lastSavedAt = null, lastSavePending = false } = {}) {
  if (engine.getState() !== 'stopped') engine.stop();
  const riff = normalizeRiff(doc);
  if (currentId) riff.id = currentId; else delete riff.id;
  state.riff = riff;
  state.currentId = currentId;
  state.dirty = dirty;
  state.rev++;
  state.cursor = cursor === null ? riff.steps.length : clamp(cursor, 0, riff.steps.length);
  state.selectedNote = null;
  state.range = null;
  state.undoStack = [];
  state.redoStack = [];
  state.theoryReadout = null;
  state.hoverReadout = null;
  state.playingStep = null;
  state.lastSavedAt = lastSavedAt;
  state.lastSavePending = lastSavePending;
  engine.updateSound(riff.sound.preset, riff.sound);
  engine.updateTiming({ tempo: riff.tempo, swing: riff.swing, timeSignature: riff.timeSignature });
  if (engine.amp) engine.amp.setParams(riff.sound.preset, riff.sound);
  renderAll();
  updateTransportState();
  updateSaveStatus();
  saveWorkingNow();
}

function loadExample(id) {
  const source = EXAMPLE_RIFFS.find((r) => r.id === id);
  if (!source) return;
  const doc = clone(source);
  delete doc.id;
  applyLoadedDoc(doc, { currentId: null, dirty: true, cursor: null });
  toast(`${doc.name} loaded from the library — edit it freely and Save to keep your version.`, 'info');
}

function loadSaved(id) {
  const saved = state.savedRiffs.find((r) => r.id === id);
  if (!saved) { toast('That saved riff is no longer in the library.', 'warn'); return; }
  const doc = clone(stripLocal(saved));
  applyLoadedDoc(doc, {
    currentId: saved.id, dirty: false, cursor: null,
    lastSavedAt: Date.parse(saved.updatedAt) || Date.now(), lastSavePending: Boolean(saved._pending),
  });
  toast(`Loaded “${doc.name}”.`, 'success', 2000);
}

async function deleteSaved(id) {
  const saved = state.savedRiffs.find((r) => r.id === id);
  const name = saved?.name || 'this riff';
  if (!window.confirm(`Delete “${name}” from your saved riffs? This cannot be undone.`)) return;
  const res = await store.remove(id);
  if (state.currentId === id) {
    state.currentId = null;
    delete state.riff.id;
    state.dirty = true;
    state.lastSavePending = false;
  }
  await refreshSaved();
  updateSaveStatus();
  saveWorkingNow();
  toast(res.synced ? `Deleted “${name}”.` : `Deleted “${name}” on this device — server sync pending.`, 'info');
}

async function refreshSaved(showToast = false) {
  try {
    const res = await store.list();
    state.savedRiffs = res.riffs || [];
    state.online = res.online !== false;
    const cur = state.savedRiffs.find((r) => r.id === state.currentId);
    if (cur && !cur._pending) state.lastSavePending = false;
    renderLibrary();
    updateSaveStatus();
    if (showToast) toast(state.online ? 'Library refreshed from the local server.' : 'Server unreachable — showing device copies.', state.online ? 'success' : 'warn');
  } catch (err) {
    console.warn('Library refresh failed', err);
    state.online = false;
    renderLibrary();
    updateSaveStatus();
    if (showToast) toast('Could not refresh the library: ' + (err?.message || err), 'error');
  }
}

async function saveCurrent({ asNew = false, newName = null } = {}) {
  if (state.saving) return null;
  if (!state.riff.steps.length) { toast('Add at least one note before saving.', 'warn'); return null; }
  state.saving = true;
  els.btnSave.disabled = true;
  els.btnSaveAs.disabled = true;
  updateSaveStatus();
  const revAtStart = state.rev;
  try {
    const doc = clone(state.riff);
    if (newName !== null) doc.name = String(newName).trim().slice(0, 80) || 'Untitled Riff';
    if (asNew) {
      doc.id = generateId();
      delete doc.createdAt;
      delete doc.updatedAt;
    } else if (state.currentId) {
      doc.id = state.currentId;
    } else {
      delete doc.id;
    }
    const isNew = asNew || !state.currentId;
    const result = await store.save(doc, { isNew });
    const saved = result.riff;
    state.currentId = saved.id;
    state.riff.id = saved.id;
    if (newName !== null) state.riff.name = saved.name;
    state.riff.createdAt = saved.createdAt;
    state.riff.updatedAt = saved.updatedAt;
    state.online = result.online;
    if (state.rev === revAtStart) state.dirty = false;
    state.lastSavedAt = Date.now();
    state.lastSavePending = Boolean(result.pending);
    if (newName !== null) renderHeaderDoc();
    if (result.pending) {
      toast(result.online ? 'Saved on this device — server sync is pending.' : 'Offline: saved to this device and queued for server sync.', 'info');
      if (result.error && result.online) toast('Server sync issue: ' + result.error, 'error');
    } else {
      toast(`Saved “${saved.name}” to your riff library.`, 'success');
    }
    await refreshSaved();
    return { riff: saved, ...result };
  } catch (err) {
    console.error('Save failed', err);
    toast('Could not save the riff: ' + (err?.message || err), 'error');
    return null;
  } finally {
    state.saving = false;
    els.btnSave.disabled = false;
    els.btnSaveAs.disabled = false;
    updateSaveStatus();
    saveWorkingNow();
  }
}

function startNewRiff() {
  if (state.dirty && hasPlayableNotes() && !window.confirm('Start a new blank riff? Unsaved changes to the current riff will be lost.')) return;
  const doc = blankRiff();
  applyLoadedDoc(doc, { currentId: null, dirty: false, cursor: 0 });
  toast('New blank riff ready — pick a fret to write your first note.', 'info');
}

function openSaveAsDialog() {
  if (!state.riff.steps.length) { toast('Add at least one note before saving.', 'warn'); return; }
  const base = (state.riff.name || 'Untitled Riff').replace(/\s*\(copy( \d+)?\)$/i, '');
  els.saveAsName.value = `${base} (copy)`;
  if (typeof els.saveAsDialog.showModal === 'function') els.saveAsDialog.showModal();
  else els.saveAsDialog.setAttribute('open', '');
  setTimeout(() => { els.saveAsName.focus(); els.saveAsName.select(); }, 30);
}

function closeSaveAsDialog() {
  if (typeof els.saveAsDialog.close === 'function') { try { els.saveAsDialog.close(); } catch { /* ignore */ } }
  else els.saveAsDialog.removeAttribute('open');
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------
function handleGlobalKeydown(e) {
  const target = e.target;
  const tag = (target && target.tagName ? target.tagName : '').toLowerCase();
  const typing = tag === 'input' || tag === 'select' || tag === 'textarea' || (target && target.isContentEditable);
  const mod = e.ctrlKey || e.metaKey;
  const key = String(e.key || '').toLowerCase();

  if (mod && key === 's') { e.preventDefault(); saveCurrent(); return; }
  if (typing) return;

  if (e.code === 'Space' && tag !== 'button' && tag !== 'a') { e.preventDefault(); handlePlayPause(); return; }
  if (mod && key === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if (mod && key === 'y') { e.preventDefault(); redo(); return; }
  if (mod && key === 'c') {
    const sel = window.getSelection ? String(window.getSelection()) : '';
    if (sel.length > 0) return;
    if (state.selectedNote && !state.range) {
      // Copying a highlighted fret note still copies its step/section.
    }
    e.preventDefault();
    copySection();
    return;
  }
  if (mod && key === 'v') { e.preventDefault(); pasteSection(); return; }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (e.shiftKey) { e.preventDefault(); deleteStep(); }
    else if (state.selectedNote) { e.preventDefault(); removeSelectedNote(); }
    return;
  }
  if (key === 'escape') {
    state.range = null;
    state.selectedNote = null;
    updateReadoutForSelection();
    renderTab(); renderFretboard(); renderToolbar();
    return;
  }
  if (key === 'n') { e.preventDefault(); newStep(); return; }
  if (key === 'r') { e.preventDefault(); addRest(); return; }
  if (key === 'i') { e.preventDefault(); insertStep(); return; }
  if (key === 'l') { e.preventDefault(); togglePref('loop', (v) => ({ loop: v })); return; }
}

function bindEvents() {
  // Top bar
  els.riffName.addEventListener('input', () => {
    state.riff.name = els.riffName.value.slice(0, 80);
    markDirty();
  });
  els.riffName.addEventListener('blur', () => {
    if (!els.riffName.value.trim()) {
      state.riff.name = 'Untitled Riff';
      els.riffName.value = state.riff.name;
      markDirty();
    }
  });
  els.riffStyle.addEventListener('change', () => { state.riff.style = els.riffStyle.value; markDirty(); });
  els.btnNew.addEventListener('click', startNewRiff);
  els.btnSave.addEventListener('click', () => saveCurrent());
  els.btnSaveAs.addEventListener('click', openSaveAsDialog);
  els.btnExportMidi.addEventListener('click', exportMidiFile);
  els.btnExportWav.addEventListener('click', exportWavFile);
  els.btnToggleTheory.addEventListener('click', () => setTheoryOpen(!state.prefs.theoryOpen));
  els.btnHideTheory.addEventListener('click', () => setTheoryOpen(!state.prefs.theoryOpen));

  // Transport
  els.btnPlay.addEventListener('click', handlePlayPause);
  els.btnStop.addEventListener('click', () => engine.stop());
  els.btnLoop.addEventListener('click', () => togglePref('loop', (v) => ({ loop: v })));
  els.btnCountin.addEventListener('click', () => togglePref('countIn', (v) => ({ countIn: v })));
  els.btnMetronome.addEventListener('click', () => togglePref('metronome', (v) => ({ metronome: v })));
  els.btnTempoDown.addEventListener('click', () => setTempo(state.riff.tempo - 1, { force: true }));
  els.btnTempoUp.addEventListener('click', () => setTempo(state.riff.tempo + 1, { force: true }));
  els.tempoSlider.addEventListener('input', () => setTempo(els.tempoSlider.value));
  els.tempoInput.addEventListener('input', () => {
    const v = Number(els.tempoInput.value);
    if (els.tempoInput.value !== '' && Number.isFinite(v) && v >= 40 && v <= 240) setTempo(v);
  });
  els.tempoInput.addEventListener('change', () => {
    const v = Number(els.tempoInput.value);
    if (els.tempoInput.value === '' || !Number.isFinite(v)) {
      renderTransportValues();
    } else {
      setTempo(v, { force: true });
      els.tempoInput.value = state.riff.tempo;
    }
  });
  els.tempoInput.addEventListener('blur', () => { els.tempoInput.value = state.riff.tempo; });
  els.timesigButtons.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-timesig]');
    if (btn) setTimeSignature(btn.dataset.timesig);
  });
  els.swingSlider.addEventListener('input', () => {
    const v = clamp(Math.round(Number(els.swingSlider.value) || 0), 0, 100);
    state.riff.swing = v;
    engine.updateTiming({ swing: v });
    markDirty();
    renderTransportValues();
  });
  els.speedSelect.addEventListener('change', () => {
    const v = Number(els.speedSelect.value);
    state.prefs.speed = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5].includes(v) ? v : 1;
    savePrefs();
    engine.updateTiming({ speed: state.prefs.speed });
    renderTransportValues();
  });

  // Amp rack
  els.presetButtons.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preset]');
    if (btn) selectPreset(btn.dataset.preset);
  });
  if (els.engineButtons) {
    els.engineButtons.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-engine]');
      if (btn) setEngine(btn.dataset.engine);
    });
  }
  KNOB_KEYS.forEach((key) => {
    const input = els.knobs[key].input;
    input.addEventListener('input', () => applyKnobValue(key, input.value));
    input.addEventListener('change', () => { previewCurrentNote(); });
  });
  els.btnPreviewTone.addEventListener('click', previewCurrentNote);

  // Fretboard
  els.fretboardWrap.addEventListener('click', (e) => {
    const btn = e.target.closest('.fb-cell');
    if (!btn) return;
    addFretToStep(Number(btn.dataset.string), Number(btn.dataset.fret), e.shiftKey);
  });
  els.fretboardWrap.addEventListener('mouseover', (e) => {
    const btn = e.target.closest('.fb-cell');
    if (!btn) return;
    state.hoverReadout = readoutInfo(Number(btn.dataset.string), Number(btn.dataset.fret));
    refreshReadout();
  });
  els.fretboardWrap.addEventListener('mouseleave', () => { state.hoverReadout = null; refreshReadout(); });
  els.fretboardWrap.addEventListener('focusin', (e) => {
    const btn = e.target.closest('.fb-cell');
    if (!btn) return;
    state.hoverReadout = readoutInfo(Number(btn.dataset.string), Number(btn.dataset.fret));
    refreshReadout();
  });
  els.fretboardWrap.addEventListener('focusout', () => { state.hoverReadout = null; refreshReadout(); });

  // Tab editor
  els.tabWrap.addEventListener('click', (e) => {
    const noteBtn = e.target.closest('.tab-note');
    const cell = e.target.closest('[data-step]');
    if (!cell) return;
    if (cell.dataset.step === 'add') { newStep(); return; }
    const idx = Number(cell.dataset.step);
    if (noteBtn) {
      if (e.shiftKey) { rangeSelectTo(idx); return; }
      const string = Number(noteBtn.dataset.string);
      const fret = Number(noteBtn.dataset.fret);
      state.cursor = idx;
      state.range = null;
      state.selectedNote = { stepIndex: idx, string };
      // Second click of a double-click deletes the note. This is detected from
      // the click's detail counter because the first click re-renders the tab
      // (so the browser never fires a native dblclick on the same element).
      if (e.detail >= 2) { removeSelectedNote(); return; }
      updateReadoutForSelection();
      const note = state.riff.steps[idx]?.notes.find((n) => n.string === string);
      engine.previewNote(fretToMidi(string, fret), 0.45, notePreviewOptions(note, string, fret));
      renderTab(); renderFretboard(); renderToolbar(); renderTheoryPanel();
      scheduleWorkingSave();
      return;
    }
    if (e.shiftKey) { rangeSelectTo(idx); return; }
    selectStep(idx);
  });
  els.durationButtons.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-duration]');
    if (btn) setDuration(Number(btn.dataset.duration));
  });
  els.autoAdvance.addEventListener('change', () => { state.autoAdvance = els.autoAdvance.checked; savePrefs(); renderToolbar(); });
  if (els.noteVelocity) {
    els.noteVelocity.addEventListener('input', () => {
      if (els.noteVelocityValue) els.noteVelocityValue.textContent = `${els.noteVelocity.value}%`;
    });
    els.noteVelocity.addEventListener('change', () => {
      applyNoteFeel({ velocity: Number(els.noteVelocity.value) / 100 });
    });
  }
  if (els.articulationButtons) {
    els.articulationButtons.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-articulation]');
      if (!btn || btn.disabled) return;
      applyNoteFeel({ articulation: btn.dataset.articulation });
    });
  }
  els.btnNewStep.addEventListener('click', newStep);
  els.btnRest.addEventListener('click', addRest);
  els.btnInsertStep.addEventListener('click', insertStep);
  els.btnDeleteStep.addEventListener('click', deleteStep);
  els.btnCopy.addEventListener('click', copySection);
  els.btnPaste.addEventListener('click', pasteSection);
  els.btnUndo.addEventListener('click', undo);
  els.btnRedo.addEventListener('click', redo);
  els.btnRemoveNote.addEventListener('click', removeSelectedNote);

  // Theory
  els.theoryRoot.addEventListener('change', () => { state.riff.key.root = els.theoryRoot.value; onTheoryChanged(); });
  els.theoryScale.addEventListener('change', () => { state.riff.key.scale = els.theoryScale.value; onTheoryChanged(); });
  els.theoryChord.addEventListener('change', () => { state.riff.key.chord = els.theoryChord.value; onTheoryChanged(); });
  els.theoryHighlight.addEventListener('change', () => { state.riff.key.highlight = els.theoryHighlight.checked; onTheoryChanged(); });
  els.theoryRestrict.addEventListener('change', () => { state.riff.key.restrict = els.theoryRestrict.checked; onTheoryChanged(); });

  // Library
  els.libTabExamples.addEventListener('click', () => { state.libTab = 'examples'; renderLibrary(); });
  els.libTabSaved.addEventListener('click', () => { state.libTab = 'saved'; renderLibrary(); refreshSaved(); });
  els.libraryBody.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const { action, id } = btn.dataset;
    if (action === 'load-example') loadExample(id);
    else if (action === 'load-saved') loadSaved(id);
    else if (action === 'delete-saved') deleteSaved(id);
  });
  els.btnRefreshSaved.addEventListener('click', () => refreshSaved(true));

  // Save As dialog
  els.saveAsForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = els.saveAsName.value.trim().slice(0, 80);
    if (!name) { els.saveAsName.focus(); return; }
    closeSaveAsDialog();
    saveCurrent({ asNew: true, newName: name });
  });
  els.saveAsCancel.addEventListener('click', (e) => { e.preventDefault(); closeSaveAsDialog(); });
  els.saveAsDialog.addEventListener('click', (e) => { if (e.target === els.saveAsDialog) closeSaveAsDialog(); });

  window.addEventListener('keydown', handleGlobalKeydown);
  window.addEventListener('online', async () => {
    const res = await store.sync();
    await refreshSaved();
    if (res.synced) toast('Back online — saved riffs synced with the server.', 'success');
  });
  window.addEventListener('beforeunload', () => { saveWorkingNow(); });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !location.protocol.startsWith('http')) return;
  navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('Service worker registration failed:', err));
}

function init() {
  populateSelects();
  loadPrefs();
  bindEvents();

  const working = store.loadWorking();
  let doc;
  let currentId = null;
  let dirty = false;
  let cursor = null;
  let lastSavedAt = null;
  if (working && working.riff && Array.isArray(working.riff.steps)) {
    doc = normalizeRiff(working.riff);
    currentId = working.currentId || doc.id || null;
    if (currentId) { doc.id = currentId; } else { delete doc.id; }
    dirty = Boolean(working.dirty);
    cursor = Number.isInteger(working.cursor) ? working.cursor : doc.steps.length;
    lastSavedAt = working.savedAt || null;
  } else {
    doc = normalizeRiff(clone(EXAMPLE_RIFFS[0]));
    delete doc.id;
    dirty = true;
    cursor = doc.steps.length;
  }
  state.riff = doc;
  state.currentId = currentId;
  state.dirty = dirty;
  state.cursor = clamp(cursor, 0, doc.steps.length);
  state.lastSavedAt = lastSavedAt;
  state.lastSavePending = false;
  state.rev = 1;
  engine.updateSound(doc.sound.preset, doc.sound);
  engine.updateTiming({ tempo: doc.tempo, swing: doc.swing, timeSignature: doc.timeSignature });

  renderAll();
  updateTransportState();
  updateSaveStatus();
  requestAnimationFrame(playbackLoop);
  refreshSaved();
  registerServiceWorker();
  document.body.dataset.ready = 'true';

  // Small debug / test surface used by the automated browser tests.
  window.__GRS__ = {
    state, engine, store,
    get riff() { return state.riff; },
    loadExample, loadSaved, saveCurrent, refreshSaved, renderAll, applyLoadedDoc,
    exportMidi: () => exportMidi(state.riff),
    exportMidiFile, exportWavFile, renderRiffOffline, encodeWav,
    buildTimeline, buildPlayConfig, handlePlayPause, addFretToStep, setDuration, addRest, insertStep, deleteStep,
    copySection, pasteSection, undo, redo, newStep, loadPrefs, applyNoteFeel,
    setEngine, normalizeEngine,
    version: '1.0.0',
  };
}

init();
