// Rhythm / timing helpers shared by the player, MIDI export, WAV renderer and tab UI.

export const TIME_SIGNATURES = {
  '4/4': { label: '4/4', numerator: 4, denominator: 4, barBeats: 4, clicks: [0, 1, 2, 3], accents: [0] },
  '3/4': { label: '3/4', numerator: 3, denominator: 4, barBeats: 3, clicks: [0, 1, 2], accents: [0] },
  // BPM counts quarter notes, so a 6/8 bar is 3 quarter beats long (six eighth notes).
  '6/8': { label: '6/8', numerator: 6, denominator: 8, barBeats: 3, clicks: [0, 0.5, 1, 1.5, 2, 2.5], accents: [0, 1.5] },
};

export const DURATION_OPTIONS = [
  { beats: 0.25, label: '16th', fraction: '1/16', key: '16' },
  { beats: 0.5, label: '8th', fraction: '1/8', key: '8' },
  { beats: 1, label: 'Quarter', fraction: '1/4', key: '4' },
  { beats: 2, label: 'Half', fraction: '1/2', key: '2' },
];

export const MIN_BPM = 40;
export const MAX_BPM = 240;

export function clampTempo(bpm) {
  return Math.min(MAX_BPM, Math.max(MIN_BPM, Number(bpm) || 120));
}

/** Swing 0..100 maps to an eighth-note pair ratio of 50%..75% (67 ~= triplet shuffle). */
export function swingRatio(swing) {
  return 0.5 + 0.25 * (Math.min(100, Math.max(0, Number(swing) || 0)) / 100);
}

/** Extra delay, in quarter-note beats, applied to off-beat eighth-note positions. */
export function swingDelayBeats(beat, swing) {
  const s = Math.min(100, Math.max(0, Number(swing) || 0));
  if (s <= 0) return 0;
  const frac = beat - Math.floor(beat);
  if (Math.abs(frac - 0.5) < 1e-6) return (0.25 * s) / 100;
  return 0;
}

/**
 * Turn riff steps into a sample-accurate timeline.
 * Tempo is always expressed in quarter-note BPM; speed multiplies it for playback.
 */
export function buildTimeline(steps, options = {}) {
  const tempo = Number(options.tempo) || 120;
  const speed = Number(options.speed) || 1;
  const swing = Number(options.swing) || 0;
  const timeSignature = TIME_SIGNATURES[options.timeSignature] ? options.timeSignature : '4/4';
  const sig = TIME_SIGNATURES[timeSignature];
  const bpm = tempo * speed;
  const beatSec = 60 / bpm;
  const totalBeats = steps.reduce((sum, s) => sum + Number(s.duration || 0), 0);
  const onsetBeat = (beat) => beat + swingDelayBeats(beat, swing);

  const events = [];
  let cursor = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const dur = Number(step.duration || 0);
    const startBeat = onsetBeat(cursor);
    const straightEnd = cursor + dur;
    let endBeat = onsetBeat(straightEnd);
    // Guarantee a small positive duration even in extreme swing + 16th combinations.
    if (endBeat < startBeat + 0.0625) endBeat = startBeat + 0.0625;
    events.push({
      stepIndex: i,
      durationBeats: dur,
      straightStartBeat: cursor,
      straightEndBeat: straightEnd,
      startBeat,
      endBeat,
      startSec: startBeat * beatSec,
      endSec: endBeat * beatSec,
      durationSec: (endBeat - startBeat) * beatSec,
      notes: (step.notes || []).map((n) => {
        const note = { string: n.string, fret: n.fret };
        if (Number.isFinite(Number(n.velocity)) && n.velocity !== null && n.velocity !== undefined) note.velocity = Number(n.velocity);
        if (typeof n.articulation === 'string' && n.articulation && n.articulation !== 'normal') note.articulation = n.articulation;
        return note;
      }),
      isRest: !step.notes || step.notes.length === 0,
    });
    cursor = straightEnd;
  }

  // Metronome clicks for one pass of the riff.
  const clicks = [];
  for (let bar = 0; bar * sig.barBeats < totalBeats - 1e-9; bar++) {
    for (const offset of sig.clicks) {
      const beatPos = bar * sig.barBeats + offset;
      if (beatPos < totalBeats - 1e-9) {
        const swung = onsetBeat(beatPos);
        clicks.push({
          beat: beatPos,
          timeSec: swung * beatSec,
          accent: sig.accents.includes(offset),
          barBeat: offset,
        });
      }
    }
  }

  // Count-in clicks (one full bar, straight feel).
  const countInClicks = sig.clicks.map((offset) => ({
    beat: offset,
    timeSec: offset * beatSec,
    accent: sig.accents.includes(offset),
  }));

  return {
    tempo, speed, bpm, swing, timeSignature, sig, beatSec,
    totalBeats,
    totalSec: totalBeats * beatSec,
    countInBeats: sig.barBeats,
    countInSec: sig.barBeats * beatSec,
    events,
    clicks,
    countInClicks,
  };
}

/** Per-step bar/beat layout for tab rendering. */
export function getBarLayout(steps, timeSignature) {
  const sig = TIME_SIGNATURES[timeSignature] || TIME_SIGNATURES['4/4'];
  let cursor = 0;
  return steps.map((step) => {
    const barIndex = Math.floor((cursor + 1e-9) / sig.barBeats);
    const beatInBar = cursor - barIndex * sig.barBeats;
    const isBarStart = Math.abs(beatInBar) < 1e-6;
    const layout = { startBeat: cursor, barIndex, beatInBar, isBarStart };
    cursor += Number(step.duration || 0);
    return layout;
  });
}

/** Human readable position inside a bar, e.g. "1", "1 &", "2 e". */
export function beatLabel(beatInBar) {
  const whole = Math.floor(beatInBar + 1e-6) + 1;
  const frac = beatInBar - Math.floor(beatInBar + 1e-6);
  let suffix = '';
  if (Math.abs(frac - 0.25) < 1e-4) suffix = ' e';
  else if (Math.abs(frac - 0.5) < 1e-4) suffix = ' &';
  else if (Math.abs(frac - 0.75) < 1e-4) suffix = ' a';
  return `${whole}${suffix}`;
}
