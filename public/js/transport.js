// Look-ahead transport / playback engine. All event times are derived from an
// absolute AudioContext anchor, so timing never accumulates drift.

import { buildTimeline } from './timeline.js';
import { createAmpChain, scheduleClick, presetDefaults, buildPerformancePlan } from './synth.js';
import { normalizeEngine, preloadSamplesForPreset } from './samples.js';

const LOOKAHEAD_SEC = 0.2;
const TICK_MS = 25;
const START_PAD = 0.07;

/** Normalise the many sound shapes passed to the engine. */
function normalizeSound(configSound) {
  if (configSound && typeof configSound === 'object' && configSound.params && typeof configSound.params === 'object') {
    const params = { ...configSound.params };
    params.engine = normalizeEngine(params.engine ?? configSound.engine);
    return { preset: configSound.preset || 'clean', params };
  }
  if (configSound && typeof configSound === 'object') {
    const { preset, ...rest } = configSound;
    rest.engine = normalizeEngine(rest.engine);
    return { preset: preset || 'clean', params: rest };
  }
  return { preset: 'clean', params: { ...presetDefaults('clean'), engine: 'procedural' } };
}

export class PlaybackEngine {
  constructor(hooks = {}) {
    this.hooks = hooks; // onState(state), onFinish()
    this.ctx = null;
    this.amp = null;
    this.metroBus = null;
    this.state = 'stopped'; // 'stopped' | 'playing' | 'paused' | 'countin'? (count-in is part of playing)
    this.timer = null;
    this.session = null;
    this.config = null;
    this.sound = { preset: 'clean', params: { ...presetDefaults('clean'), engine: 'procedural' } };
    this.clickNodes = new Set();
  }

  async ensureContext() {
    if (this.ctx) return this.ctx;
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctor) throw new Error('Web Audio API is not supported in this browser');
    this.ctx = new Ctor({ latencyHint: 'interactive' });
    this.metroBus = this.ctx.createGain();
    this.metroBus.gain.value = 0.85;
    this.metroBus.connect(this.ctx.destination);
    this.amp = createAmpChain(this.ctx, this.sound.preset, this.sound.params, {
      destination: this.ctx.destination, engine: this.sound.params.engine,
    });
    return this.ctx;
  }

  async resumeContext() {
    const ctx = await this.ensureContext();
    if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch { /* ignore */ }
    }
    return ctx;
  }

  /**
   * Update the amp to a new preset / knob settings (also valid while playing).
   * Returns a promise that settles once sample banks (if any) are decoded.
   */
  updateSound(preset, params) {
    const normalized = normalizeSound({ preset, params });
    this.sound = normalized;
    if (this.amp) {
      const bpm = this.session ? this.session.timeline.bpm : (this.config?.tempo || 120);
      this.amp.setParams(normalized.preset, normalized.params);
      try {
        const delayTime = Math.min(0.9, Math.max(0.1, (60 / bpm) * 0.75));
        this.amp.delay.delayTime.setTargetAtTime(delayTime, this.ctx.currentTime, 0.03);
      } catch { /* ignore */ }
    }
    if (normalized.params.engine === 'sample' && this.ctx) {
      return preloadSamplesForPreset(this.ctx, normalized.preset).catch(() => null);
    }
    return Promise.resolve(null);
  }

  /** Make sure the sample bank for the current sound is decoded before playback. */
  async preloadCurrentSound(preset, params) {
    const sound = normalizeSound({ preset, params });
    if (sound.params.engine !== 'sample') return null;
    const ctx = await this.resumeContext();
    return preloadSamplesForPreset(ctx, sound.preset).catch(() => null);
  }

  /** Preview a single fret note immediately (used when picking notes). */
  async previewNote(midi, durationSec = 0.55, options = {}) {
    try {
      const ctx = await this.resumeContext();
      if (this.amp && normalizeEngine(this.amp.engine) === 'sample') {
        await preloadSamplesForPreset(ctx, this.amp.preset).catch(() => null);
      }
      if (this.amp) this.amp.preview(midi, durationSec, options);
    } catch (err) {
      console.warn('Preview unavailable:', err);
    }
  }

  getState() {
    return this.state;
  }

  _click(when, accent) {
    const c = scheduleClick(this.ctx, when, accent, this.metroBus, 1);
    if (!c) return;
    this.clickNodes.add(c);
    c.osc.onended = () => {
      this.clickNodes.delete(c);
      try { c.env.disconnect(); } catch { /* ignore */ }
    };
  }

  _stopClicks() {
    const now = this.ctx ? this.ctx.currentTime : 0;
    for (const c of Array.from(this.clickNodes)) {
      try { c.env.gain.cancelScheduledValues(now); c.env.gain.setValueAtTime(0, now); } catch { /* ignore */ }
      try { c.osc.stop(now + 0.005); } catch { /* ignore */ }
    }
    this.clickNodes.clear();
  }

  _clearTimer() {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Start (or resume) playback.
   * config: { steps, timeSignature, tempo, swing, speed, loop, countIn, metronome, sound }
   */
  async play(config) {
    this.config = { ...(this.config || {}), ...config };
    if (this.config.sound) this.sound = normalizeSound(this.config.sound);
    await this.resumeContext();
    if (this.state === 'paused') return this.resume();
    if (this.state === 'playing') return;
    // Decode the selected sample bank before starting so every note in the
    // first look-ahead window comes from samples (or falls back cleanly).
    if (this.sound.params.engine === 'sample') {
      await preloadSamplesForPreset(this.ctx, this.sound.preset).catch(() => null);
    }
    this._begin(this.config, { startStep: 0, countIn: Boolean(this.config.countIn) });
  }

  _begin(config, { startStep = 0, countIn = false } = {}) {
    const ctx = this.ctx;
    const sound = normalizeSound(config.sound || this.sound);
    this.sound = sound;
    this.amp.setParams(sound.preset, sound.params);
    if (sound.params.engine === 'sample' && ctx) {
      preloadSamplesForPreset(ctx, sound.preset).catch(() => null);
    }

    const timeline = buildTimeline(config.steps || [], {
      tempo: config.tempo, speed: config.speed || 1, swing: config.swing || 0, timeSignature: config.timeSignature,
    });
    const plan = buildPerformancePlan(timeline);
    const delayTime = Math.min(0.9, Math.max(0.1, (60 / timeline.bpm) * 0.75));
    try { this.amp.delay.delayTime.setValueAtTime(delayTime, ctx.currentTime); } catch { /* ignore */ }

    this._clearTimer();
    this.amp.allNotesOff(0.02);
    this._stopClicks();

    const countInStart = ctx.currentTime + START_PAD;
    const doCountIn = countIn && timeline.countInSec > 0;
    const riffStart = doCountIn ? countInStart + timeline.countInSec : countInStart;
    let offsetSec = 0;
    if (startStep > 0 && timeline.events[startStep]) {
      offsetSec = timeline.events[startStep].startSec;
    }
    const eventBase = riffStart - offsetSec;
    // Clicks use their own pass counter aligned to riffStart.
    let clickIdx = 0;
    if (offsetSec > 0) {
      clickIdx = timeline.clicks.findIndex((c) => c.timeSec >= offsetSec - 1e-6);
      if (clickIdx === -1) clickIdx = timeline.clicks.length;
    }

    const session = {
      timeline,
      plan,
      loop: Boolean(config.loop),
      metronome: Boolean(config.metronome),
      countInStart,
      riffStart,
      eventBase,
      eventPass: 0,
      nextEventIdx: Math.min(startStep, timeline.events.length),
      clickBase: riffStart,
      clickPass: 0,
      clickIdx,
      totalSec: timeline.totalSec,
      countInActive: doCountIn,
    };
    this.session = session;
    this.state = 'playing';

    if (doCountIn) {
      for (const c of timeline.countInClicks) {
        this._click(countInStart + c.timeSec, c.accent);
      }
    }
    this._tick();
    this.timer = setInterval(() => this._tick(), TICK_MS);
    if (this.hooks.onState) this.hooks.onState('playing');
  }

  _tick() {
    if (this.state !== 'playing' || !this.session || !this.ctx) return;
    const s = this.session;
    const now = this.ctx.currentTime;
    const horizon = now + LOOKAHEAD_SEC;
    const tl = s.timeline;
    const events = tl.events;

    // Schedule note events. eventPass is a scheduling cursor and may run ahead
    // of the audible pass by up to LOOKAHEAD_SEC.
    let guard = 0;
    while (guard++ < 400) {
      if (s.nextEventIdx >= events.length) {
        if (!s.loop) break;
        s.eventPass++;
        s.nextEventIdx = 0;
      }
      const ev = events[s.nextEventIdx];
      const when = s.eventBase + s.eventPass * s.totalSec + ev.startSec;
      if (when > horizon) break;
      const notesPlan = s.plan?.[s.nextEventIdx]?.notes || [];
      if (!ev.isRest && notesPlan.length) {
        const lateBy = Math.max(0, now - when);
        const actualWhen = Math.max(when, now + 0.003);
        const dur = Math.max(0.035, ev.durationSec - lateBy);
        for (const n of notesPlan) {
          this.amp.triggerNote(n.midi, actualWhen, dur, n.velocity, {
            string: n.string,
            fret: n.fret,
            articulation: n.articulation,
            fromMidi: n.fromMidi,
            variation: n.variation,
            legatoOut: n.legatoOut,
          });
        }
      }
      s.nextEventIdx++;
    }

    // Schedule metronome clicks.
    if (s.metronome) {
      guard = 0;
      while (guard++ < 200) {
        if (s.clickIdx >= tl.clicks.length) {
          if (!s.loop) break;
          s.clickPass++;
          s.clickIdx = 0;
        }
        const c = tl.clicks[s.clickIdx];
        if (!c) break;
        const when = s.clickBase + s.clickPass * s.totalSec + c.timeSec;
        if (when > horizon) break;
        if (when >= now - 0.03) this._click(Math.max(when, now + 0.004), c.accent);
        s.clickIdx++;
      }
    }

    // Natural end of a non-looping pass.
    if (!s.loop && s.eventPass === 0 && s.nextEventIdx >= events.length) {
      const endTime = s.eventBase + s.totalSec;
      if (now >= endTime + 0.02) this._finish();
    }
  }

  _finish() {
    this._clearTimer();
    this._stopClicks();
    this.session = null;
    this.state = 'stopped';
    if (this.hooks.onState) this.hooks.onState('stopped');
  }

  async pause() {
    if (this.state !== 'playing' || !this.ctx) return;
    this._clearTimer();
    this.state = 'paused';
    try { await this.ctx.suspend(); } catch { /* ignore */ }
    if (this.hooks.onState) this.hooks.onState('paused');
  }

  async resume() {
    if (this.state !== 'paused' || !this.ctx) return;
    try { await this.ctx.resume(); } catch { /* ignore */ }
    this.state = 'playing';
    this._tick();
    this.timer = setInterval(() => this._tick(), TICK_MS);
    if (this.hooks.onState) this.hooks.onState('playing');
  }

  stop() {
    if (!this.ctx) {
      this.state = 'stopped';
      if (this.hooks.onState) this.hooks.onState('stopped');
      return;
    }
    this._clearTimer();
    this._stopClicks();
    if (this.amp) this.amp.allNotesOff(0.035);
    if (this.ctx.state === 'suspended') { try { this.ctx.resume(); } catch { /* ignore */ } }
    this.session = null;
    this.state = 'stopped';
    if (this.hooks.onState) this.hooks.onState('stopped');
  }

  /**
   * Update timing, loop or metronome settings live.
   * Timing changes while playing restart from the current step without a count-in.
   */
  updateTiming(patch) {
    const prev = this.config || {};
    const next = { ...prev, ...patch };
    this.config = next;
    if (!this.session || !this.ctx) return;

    const timingChanged = ['tempo', 'speed', 'swing', 'timeSignature'].some((k) => patch[k] !== undefined && patch[k] !== prev[k]);
    if (this.state === 'paused') {
      if (timingChanged) {
        // The suspended graph still holds the old schedule; restart cleanly.
        this.stop();
      } else {
        if (patch.loop !== undefined) this.session.loop = Boolean(patch.loop);
        if (patch.metronome !== undefined) {
          this.session.metronome = Boolean(patch.metronome);
          if (this.session.metronome) this._repositionClicks();
        }
      }
      return;
    }
    if (this.state !== 'playing') return;

    if (timingChanged) {
      const pos = this.getPosition();
      const stepIndex = pos ? pos.stepIndex : 0;
      this._begin(next, { startStep: Math.max(0, stepIndex), countIn: false });
      return;
    }
    if (patch.loop !== undefined) this.session.loop = Boolean(patch.loop);
    if (patch.metronome !== undefined) {
      this.session.metronome = Boolean(patch.metronome);
      if (this.session.metronome) this._repositionClicks();
    }
  }

  _repositionClicks() {
    const s = this.session;
    if (!s) return;
    const tl = s.timeline;
    const elapsed = Math.max(0, this.ctx.currentTime - s.clickBase);
    let pass = Math.floor(elapsed / s.totalSec);
    let pos = elapsed - pass * s.totalSec;
    let idx = tl.clicks.findIndex((c) => c.timeSec >= pos - 1e-6);
    if (idx === -1) { pass++; idx = 0; }
    s.clickPass = pass;
    s.clickIdx = idx;
  }

  /**
   * Musical position at the current audio time (or at time=ctx.currentTime).
   * Returns { phase: 'countin'|'playing', stepIndex, posInPass, pass, countInBeat }.
   */
  getPosition(atTime) {
    if (!this.session || !this.ctx) return null;
    const s = this.session;
    const tl = s.timeline;
    const now = atTime !== undefined ? atTime : this.ctx.currentTime;
    if (now < s.riffStart - 0.0005) {
      const clicks = tl.countInClicks;
      const total = clicks.length;
      let beat = 0;
      for (let i = 0; i < total; i++) {
        if (now - s.countInStart >= clicks[i].timeSec - 1e-6) beat = i;
      }
      return { phase: 'countin', stepIndex: 0, countInBeat: beat, countInTotal: total, posInPass: 0, pass: 0 };
    }
    const elapsed = Math.max(0, now - s.eventBase);
    const pass = Math.floor(elapsed / s.totalSec);
    const pos = elapsed - pass * s.totalSec;
    let stepIndex = 0;
    for (let i = 0; i < tl.events.length; i++) {
      const ev = tl.events[i];
      if (pos >= ev.startSec - 1e-6) stepIndex = i;
      if (pos >= ev.startSec - 1e-6 && pos < ev.endSec - 1e-6) { stepIndex = i; break; }
    }
    return { phase: 'playing', stepIndex, posInPass: pos, pass, countInBeat: 0, countInTotal: tl.countInClicks.length };
  }

  getTimeline() {
    return this.session ? this.session.timeline : null;
  }
}
