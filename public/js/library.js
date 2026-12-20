// Built-in riff library. Every riff below is an original composition written for
// Guitar Riff Studio (not transcribed from any existing song).
import { presetDefaults } from './synth.js';

const s = (duration, ...notes) => ({
  duration,
  notes: notes.map((token) => {
    const [string, fret] = token.split(':').map(Number);
    return { string, fret };
  }),
});

const r = (duration) => ({ duration, notes: [] });

function makeSound(preset, overrides = {}) {
  return { preset, ...presetDefaults(preset), ...overrides };
}

function makeKey(root, scale) {
  return { root, scale, chord: 'none', restrict: false, highlight: true };
}

// ---------------------------------------------------------------------------
// Shared power-chord shapes
// ---------------------------------------------------------------------------
const E5 = ['6:0', '5:2', '4:2'];
const G5 = ['6:3', '5:5', '4:5'];
const A5 = ['6:5', '5:7', '4:7'];
const B5 = ['6:7', '5:9', '4:9'];
const D5 = ['5:5', '4:7', '3:7'];

const midnightFreewayBar1 = [
  s(0.5, ...E5), s(0.5, ...E5), s(0.5, ...G5), s(0.5, ...A5),
  s(0.5, ...G5), s(0.5, ...E5), s(0.5, ...D5), s(0.5, ...E5),
];
const midnightFreewayBar3 = midnightFreewayBar1.map((step) => ({ duration: step.duration, notes: step.notes.map((n) => ({ ...n })) }));

export const EXAMPLE_RIFFS = [
  {
    id: 'example-midnight-freeway',
    name: 'Midnight Freeway',
    style: 'Classic Rock',
    description: 'Open-road power-chord stomp with a pentatonic double-stop turnaround. Try the overdrive knob around 10 o’clock.',
    tempo: 108,
    timeSignature: '4/4',
    swing: 0,
    key: makeKey('E', 'minorPentatonic'),
    sound: makeSound('overdrive', { gain: 0.78, distortion: 0.58, tone: 0.62, reverb: 0.2, delay: 0.14, sustain: 0.58 }),
    defaultDuration: 0.5,
    steps: [
      ...midnightFreewayBar1,
      // Bar 2 – loose E minor pentatonic lead answer
      s(0.5, '6:0'), s(0.5, '6:3'), s(0.5, '5:0'), s(0.5, '5:2'),
      s(1, '4:0'), s(0.5, '5:2'), s(0.5, '6:3'),
      ...midnightFreewayBar3,
      // Bar 4 – rising turnaround back to the low E
      s(0.5, '6:0'), s(0.5, '5:2'), s(0.5, '4:2'), s(0.5, '4:0'),
      s(0.5, '5:2'), s(0.5, '5:0'), s(0.5, '6:3'), s(0.5, '6:0'),
    ],
  },
  {
    id: 'example-blue-lamp-shuffle',
    name: 'Blue Lamp Shuffle',
    style: 'Blues',
    description: 'A swung E blues shuffle: walking boogie bass, a greasy G–A–B♭ answer and a classic V–IV turnaround.',
    tempo: 96,
    timeSignature: '4/4',
    swing: 67,
    key: makeKey('E', 'blues'),
    sound: makeSound('overdrive', { gain: 0.76, distortion: 0.4, tone: 0.55, reverb: 0.26, delay: 0.16, sustain: 0.55 }),
    defaultDuration: 0.5,
    steps: [
      // Bar 1 – boogie walk
      s(0.5, '6:0'), s(0.5, '6:3'), s(0.5, '5:0'), s(0.5, '5:2'),
      s(0.5, '6:0'), s(0.5, '6:3'), s(0.5, '5:0'), s(0.5, '5:2'),
      // Bar 2 – blues lick on the G string
      s(0.5, '3:0'), s(0.5, '3:2'), s(0.5, '3:3'), s(0.5, '3:2'),
      s(1, '3:0'), s(0.5, '4:2'), s(0.5, '4:0'),
      // Bar 3 – shuffle comping
      s(0.5, ...E5), s(0.5, ...E5), s(0.5, ...G5), s(0.5, ...E5),
      s(0.5, ...A5), s(0.5, ...G5), s(0.5, ...E5), s(0.5, ...E5),
      // Bar 4 – turnaround ride-out
      s(0.5, '5:2'), s(0.5, '4:2'), s(0.5, '4:0'), s(0.5, '3:3'),
      s(0.5, '3:2'), s(0.5, '3:0'), s(0.5, '4:0'), s(0.5, '4:2'),
    ],
  },
  {
    id: 'example-iron-tempest',
    name: 'Iron Tempest',
    style: 'Heavy Metal',
    description: 'Sixteenth-note gallop chugs in E minor that open into a fast ascending scale run. Crank the distortion and palm-mute your imagination.',
    tempo: 168,
    timeSignature: '4/4',
    swing: 0,
    key: makeKey('E', 'naturalMinor'),
    sound: makeSound('distortion', { gain: 0.85, distortion: 0.82, tone: 0.56, reverb: 0.1, delay: 0.06, sustain: 0.6 }),
    defaultDuration: 0.25,
    steps: [
      // Bar 1 – gallop riff
      s(0.5, ...E5), s(0.25, ...E5), s(0.25, ...E5),
      s(0.5, ...E5), s(0.25, ...E5), s(0.25, ...E5),
      s(0.5, ...E5), s(0.25, ...E5), s(0.25, ...G5),
      s(0.5, ...A5), s(0.25, ...G5), s(0.25, ...E5),
      // Bar 2 – ascending sixteenth run
      s(0.25, '6:0'), s(0.25, '6:3'), s(0.25, '5:0'), s(0.25, '5:2'),
      s(0.25, '4:0'), s(0.25, '4:2'), s(0.25, '3:0'), s(0.25, '3:2'),
      s(0.25, '2:0'), s(0.25, '2:3'), s(0.25, '1:0'), s(0.25, '1:3'),
      s(0.25, '1:5'), s(0.25, '1:7'), s(0.25, '1:5'), s(0.25, '1:3'),
      // Bar 3 – gallop variation
      s(0.5, ...E5), s(0.25, ...E5), s(0.25, ...E5),
      s(0.5, ...E5), s(0.25, ...E5), s(0.25, ...G5),
      s(0.5, ...A5), s(0.25, ...A5), s(0.25, ...G5),
      s(0.5, ...E5), s(0.25, ...D5), s(0.25, ...E5),
      // Bar 4 – B5 lift and final E5
      s(0.5, ...E5), s(0.5, ...E5), s(0.5, ...G5), s(0.5, ...A5),
      s(1, ...B5), s(1, ...E5),
    ],
  },
  {
    id: 'example-neon-basement',
    name: 'Neon Basement',
    style: 'Punk Rock',
    description: 'Three-chord downstroke energy at 184 BPM with a shout-along pentatonic lead break. Fast, loose and loud.',
    tempo: 184,
    timeSignature: '4/4',
    swing: 0,
    key: makeKey('E', 'minorPentatonic'),
    sound: makeSound('distortion', { gain: 0.82, distortion: 0.62, tone: 0.68, reverb: 0.08, delay: 0.05, sustain: 0.5 }),
    defaultDuration: 0.5,
    steps: [
      // Bar 1
      s(0.5, ...E5), s(0.5, ...E5), s(0.5, ...E5), s(0.5, ...E5),
      s(0.5, ...G5), s(0.5, ...G5), s(0.5, ...A5), s(0.5, ...A5),
      // Bar 2
      s(0.5, ...E5), s(0.5, ...E5), s(0.5, ...E5), s(0.5, ...E5),
      s(0.5, '5:3', '4:5', '3:5'), s(0.5, '5:3', '4:5', '3:5'),
      s(0.5, ...D5), s(0.5, ...D5),
      // Bar 3 – lead melody
      s(0.5, '4:2'), s(0.5, '4:2'), s(0.5, '4:5'), s(0.5, '4:5'),
      s(0.5, '4:7'), s(0.5, '4:7'), s(0.5, '3:7'), s(0.5, '3:9'),
      // Bar 4 – resolution
      s(0.5, '4:7'), s(0.5, '4:5'), s(0.5, '4:2'), s(0.5, '4:2'),
      s(1, ...E5), s(0.5, ...G5), s(0.5, ...A5),
    ],
  },
  {
    id: 'example-velvet-pocket',
    name: 'Velvet Pocket',
    style: 'Funk',
    description: 'A 16th-note single-coil groove built on Em7, A5 and G/D dyads with a syncopated single-note answer. Clean tone, light swing.',
    tempo: 104,
    timeSignature: '4/4',
    swing: 8,
    key: makeKey('E', 'minorPentatonic'),
    sound: makeSound('clean', { gain: 0.74, distortion: 0.18, tone: 0.8, reverb: 0.14, delay: 0.08, sustain: 0.34 }),
    defaultDuration: 0.25,
    steps: [
      // Bar 1 – choppy dyad groove
      s(0.25, '4:2', '3:0'), r(0.25), r(0.25), s(0.25, '4:2', '3:0'),
      r(0.25), s(0.25, '5:0', '4:2'), s(0.25, '4:2', '3:0'), r(0.25),
      s(0.25, '4:0', '3:0'), r(0.25), s(0.25, '4:2', '3:0'), r(0.25),
      s(0.25, '3:2'), r(0.25), s(0.25, '4:2'), r(0.25),
      // Bar 2 – variation
      s(0.25, '4:2', '3:0'), r(0.25), s(0.25, '4:2', '3:0'), r(0.25),
      s(0.25, '5:0', '4:2'), r(0.25), s(0.25, '4:2', '3:0'), s(0.25, '4:0', '3:0'),
      r(0.25), s(0.25, '4:2', '3:0'), s(0.25, '4:2', '3:0'), r(0.25),
      s(0.25, '5:2', '4:2'), r(0.25), s(0.25, '4:0'), s(0.25, '4:2'),
      // Bar 3 – syncopated single-note line
      r(0.25), s(0.25, '4:2'), s(0.25, '4:0'), s(0.25, '5:0'),
      r(0.25), s(0.25, '4:2'), s(0.25, '4:2'), s(0.25, '4:0'),
      r(0.25), s(0.25, '5:2'), s(0.25, '4:2'), s(0.25, '4:0'),
      r(0.25), s(0.25, '5:0'), s(0.25, '4:2'), s(0.25, '4:0'),
      // Bar 4 – turnaround
      s(0.25, '4:2', '3:0'), r(0.25), s(0.25, '4:2', '3:0'), r(0.25),
      s(0.25, '5:0', '4:2'), r(0.25), s(0.25, '4:2', '3:0'), r(0.25),
      s(0.25, '5:2', '4:2'), s(0.25, '5:2', '4:2'), r(0.25), s(0.25, '5:0', '4:2'),
      s(0.5, '4:2', '3:0'), r(0.5),
    ],
  },
  {
    id: 'example-rain-on-satellite',
    name: 'Rain on Satellite',
    style: 'Alternative Rock',
    description: 'Dreamy eighth-note arpeggios rolling through Bm – G – D – A, drenched in delay and reverb. Add distortion to taste.',
    tempo: 122,
    timeSignature: '4/4',
    swing: 0,
    key: makeKey('B', 'naturalMinor'),
    sound: makeSound('overdrive', { gain: 0.72, distortion: 0.26, tone: 0.66, reverb: 0.38, delay: 0.32, sustain: 0.6 }),
    defaultDuration: 0.5,
    steps: [
      // Bar 1 – Bm
      s(0.5, '5:2'), s(0.5, '4:4'), s(0.5, '3:4'), s(0.5, '2:3'),
      s(0.5, '1:2'), s(0.5, '2:3'), s(0.5, '3:4'), s(0.5, '4:4'),
      // Bar 2 – G
      s(0.5, '6:3'), s(0.5, '4:0'), s(0.5, '3:0'), s(0.5, '2:0'),
      s(0.5, '1:3'), s(0.5, '2:0'), s(0.5, '3:0'), s(0.5, '4:0'),
      // Bar 3 – D
      s(0.5, '4:0'), s(0.5, '3:2'), s(0.5, '2:3'), s(0.5, '1:2'),
      s(0.5, '1:5'), s(0.5, '1:2'), s(0.5, '2:3'), s(0.5, '3:2'),
      // Bar 4 – A
      s(0.5, '5:0'), s(0.5, '4:2'), s(0.5, '3:2'), s(0.5, '2:2'),
      s(0.5, '1:0'), s(0.5, '2:2'), s(0.5, '3:2'), s(0.5, '5:0'),
    ],
  },
];

export function getExampleRiffs() {
  return EXAMPLE_RIFFS.map((riff) => JSON.parse(JSON.stringify(riff)));
}
