// Standard MIDI File (format 0) exporter. Notes carry real pitch, timed duration,
// tempo, time signature, swing timing and the GM program matching the selected amp.
import { buildTimeline, TIME_SIGNATURES } from './timeline.js';
import { STRING_OPEN } from './theory.js';

export const TICKS_PER_QUARTER = 480;

const GM_PROGRAMS = { clean: 27, overdrive: 29, distortion: 30, bass: 33 };

export function midiProgramForPreset(preset) {
  return GM_PROGRAMS[preset] ?? 27;
}

function vlq(value) {
  let v = Math.max(0, Math.round(value));
  const bytes = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return bytes;
}

function ascii(text) {
  return Array.from(String(text)).map((ch) => {
    const code = ch.charCodeAt(0);
    return code >= 32 && code <= 126 ? code : 63;
  });
}

function meta(type, data) {
  return [0xff, type, ...vlq(data.length), ...data];
}

/**
 * Build a MIDI file for a riff.
 * @returns {{ bytes: Uint8Array, noteCount: number, tickCount: number, tempo: number, program: number }}
 */
export function exportMidi(riff, options = {}) {
  const tempo = Math.min(240, Math.max(40, Number(riff.tempo) || 120));
  const timeSignature = TIME_SIGNATURES[riff.timeSignature] ? riff.timeSignature : '4/4';
  const timeline = buildTimeline(riff.steps, {
    tempo, speed: 1, swing: riff.swing || 0, timeSignature,
  });
  const division = options.ticksPerQuarter || TICKS_PER_QUARTER;
  const events = []; // { tick, order, bytes }

  events.push({ tick: 0, order: 0, bytes: meta(0x03, ascii(riff.name || 'Guitar Riff')) });
  const mpq = Math.round(60000000 / tempo);
  events.push({
    tick: 0, order: 1,
    bytes: meta(0x51, [(mpq >> 16) & 0xff, (mpq >> 8) & 0xff, mpq & 0xff]),
  });
  const sig = TIME_SIGNATURES[timeSignature];
  const denPow = Math.round(Math.log2(sig.denominator));
  events.push({ tick: 0, order: 2, bytes: meta(0x58, [sig.numerator, denPow, 24, 8]) });
  const program = midiProgramForPreset(riff.sound?.preset);
  events.push({ tick: 0, order: 3, bytes: [0xc0, program] });

  let noteCount = 0;
  let lastTick = 0;
  for (const ev of timeline.events) {
    if (ev.isRest) continue;
    const startTick = Math.round(ev.startBeat * division);
    const fullEndTick = Math.max(startTick + 1, Math.round(ev.endBeat * division));
    for (const n of ev.notes) {
      const open = STRING_OPEN[n.string];
      if (open === undefined) continue;
      const midi = open + Number(n.fret);
      if (midi < 0 || midi > 127) continue;
      // Dynamic velocity (defaults to the classic 96 when the note has none).
      const rawVel = Number(n.velocity);
      const velocity = Number.isFinite(rawVel) && n.velocity !== null && n.velocity !== undefined
        ? Math.min(127, Math.max(1, Math.round(rawVel * 127)))
        : 96;
      // Palm-muted chugs are written as shorter notes; GM gear ignores the rest.
      const endTick = n.articulation === 'palmMute'
        ? Math.max(startTick + 1, startTick + Math.round((fullEndTick - startTick) * 0.55))
        : fullEndTick;
      events.push({ tick: startTick, order: 5, bytes: [0x90, midi, velocity] });
      events.push({ tick: endTick, order: 4, bytes: [0x80, midi, 0] });
      noteCount++;
      if (endTick > lastTick) lastTick = endTick;
    }
  }

  // End of track meta event (never before the final note-off).
  const endTick = Math.max(lastTick + 1, Math.round(timeline.totalBeats * division));
  events.push({ tick: endTick, order: 9, bytes: meta(0x2f, []) });

  events.sort((a, b) => a.tick - b.tick || a.order - b.order);

  const track = [];
  let prevTick = 0;
  for (const ev of events) {
    const delta = Math.max(0, ev.tick - prevTick);
    track.push(...vlq(delta), ...ev.bytes);
    prevTick = ev.tick;
  }

  const header = [
    0x4d, 0x54, 0x68, 0x64, // MThd
    0, 0, 0, 6,
    0, 0, // format 0
    0, 1, // one track
    (division >> 8) & 0xff, division & 0xff,
  ];
  const trackHeader = [
    0x4d, 0x54, 0x72, 0x6b, // MTrk
    (track.length >>> 24) & 0xff, (track.length >>> 16) & 0xff,
    (track.length >>> 8) & 0xff, track.length & 0xff,
  ];
  const bytes = new Uint8Array(header.length + trackHeader.length + track.length);
  bytes.set(header, 0);
  bytes.set(trackHeader, header.length);
  bytes.set(track, header.length + trackHeader.length);

  return {
    bytes,
    noteCount,
    tickCount: prevTick,
    durationSec: timeline.totalSec,
    tempo,
    ticksPerQuarter: division,
    program,
  };
}
