// Music theory helpers: note names, tuning, scales and chords.

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

/** Open string MIDI numbers, keyed by guitar string number (1 = high e ... 6 = low E). */
export const STRING_OPEN = { 1: 64, 2: 59, 3: 55, 4: 50, 5: 45, 6: 40 };

/** Strings in tablature order (top line = high e, bottom line = low E). */
export const TAB_STRINGS = [1, 2, 3, 4, 5, 6];

export const STRING_LABELS = { 1: 'e', 2: 'B', 3: 'G', 4: 'D', 5: 'A', 6: 'E' };
export const STRING_NAMES = { 1: 'high e', 2: 'B', 3: 'G', 4: 'D', 5: 'A', 6: 'low E' };

export const SCALES = {
  major: { name: 'Major (Ionian)', intervals: [0, 2, 4, 5, 7, 9, 11], short: 'Major' },
  naturalMinor: { name: 'Natural Minor (Aeolian)', intervals: [0, 2, 3, 5, 7, 8, 10], short: 'Natural Minor' },
  harmonicMinor: { name: 'Harmonic Minor', intervals: [0, 2, 3, 5, 7, 8, 11], short: 'Harmonic Minor' },
  majorPentatonic: { name: 'Major Pentatonic', intervals: [0, 2, 4, 7, 9], short: 'Major Pentatonic' },
  minorPentatonic: { name: 'Minor Pentatonic', intervals: [0, 3, 5, 7, 10], short: 'Minor Pentatonic' },
  blues: { name: 'Blues (Minor)', intervals: [0, 3, 5, 6, 7, 10], short: 'Blues' },
  dorian: { name: 'Dorian', intervals: [0, 2, 3, 5, 7, 9, 10], short: 'Dorian' },
  mixolydian: { name: 'Mixolydian', intervals: [0, 2, 4, 5, 7, 9, 10], short: 'Mixolydian' },
};

export const CHORDS = {
  none: { name: 'No chord overlay', intervals: [] },
  major: { name: 'Major chord (1 3 5)', intervals: [0, 4, 7] },
  minor: { name: 'Minor chord (1 b3 5)', intervals: [0, 3, 7] },
};

/** Convert a note name such as "F#" or "Bb" to a pitch class 0..11. */
export function pitchClass(name) {
  if (typeof name === 'number') return ((name % 12) + 12) % 12;
  const cleaned = String(name || '').trim();
  const sharpIdx = NOTE_NAMES.indexOf(cleaned);
  if (sharpIdx >= 0) return sharpIdx;
  const flatIdx = FLAT_NAMES.indexOf(cleaned);
  if (flatIdx >= 0) return flatIdx;
  return 0;
}

export function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function freqToMidi(freq) {
  return 69 + 12 * Math.log2(freq / 440);
}

/** MIDI number -> { midi, pc, name, octave, label, freq }. C4 = MIDI 60. */
export function midiToNote(midi) {
  const m = Math.round(midi);
  const pc = ((m % 12) + 12) % 12;
  const octave = Math.floor(m / 12) - 1;
  const name = NOTE_NAMES[pc];
  return { midi: m, pc, name, octave, label: `${name}${octave}`, freq: midiToFreq(m) };
}

/** Sounding MIDI note for a string / fret position in standard tuning. */
export function fretToMidi(string, fret) {
  return STRING_OPEN[string] + Number(fret);
}

export function fretToNote(string, fret) {
  return midiToNote(fretToMidi(string, fret));
}

export function getScalePitchClasses(root, scaleKey) {
  const rootPc = pitchClass(root);
  const scale = SCALES[scaleKey] || SCALES.naturalMinor;
  return new Set(scale.intervals.map((i) => (rootPc + i) % 12));
}

export function getChordPitchClasses(root, chordKey) {
  const chord = CHORDS[chordKey];
  if (!chord || chord.intervals.length === 0) return new Set();
  const rootPc = pitchClass(root);
  return new Set(chord.intervals.map((i) => (rootPc + i) % 12));
}

export function isInScale(midi, root, scaleKey) {
  return getScalePitchClasses(root, scaleKey).has(((midi % 12) + 12) % 12);
}

/** Names of the notes in a scale starting from the root (one octave). */
export function scaleNoteNames(root, scaleKey) {
  const rootPc = pitchClass(root);
  const scale = SCALES[scaleKey] || SCALES.naturalMinor;
  return scale.intervals.map((i) => NOTE_NAMES[(rootPc + i) % 12]);
}

/** Classify a fret position against the current scale / chord overlay. */
export function classifyFret(midi, theory) {
  const pc = ((midi % 12) + 12) % 12;
  const rootPc = pitchClass(theory.root);
  const scalePcs = getScalePitchClasses(theory.root, theory.scale);
  const chordPcs = getChordPitchClasses(theory.root, theory.chord);
  return {
    pc,
    inScale: scalePcs.has(pc),
    isRoot: pc === rootPc,
    isChordTone: chordPcs.has(pc),
    isChordRoot: chordPcs.has(pc) && pc === rootPc,
  };
}
