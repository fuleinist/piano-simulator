import * as Tone from 'tone';
import * as MidiNS from '@tonejs/midi';
import { assignFingering, markMelody } from './fingering.js';
import { MIDI_MIN, MIDI_MAX } from './layout.js';
import { collectPedals, pedalSpans, PedalState, PEDAL_ORDER } from './pedals.js';
import { barTimes } from './score.js';
import { MusicClock } from './clock.js';
import { NoteSchedule } from './schedule.js';
import { clampSpeed } from './speed.js';
import { SamplerBank } from './samplerbank.js';
import {
  UNDAMPED_MIDI,
  HALF_PEDAL_LOW,
  MASTERING_CHAIN,
  REVERB_CONFIG,
  TONE_FILTER,
  RESONANCE_CONFIG,
  ACOUSTIC_DETAIL_CONFIG,
  AUDIO_STORAGE_KEY,
  DEFAULT_VOICE,
  DEFAULT_ROOM,
  DEFAULT_ACOUSTIC_DETAIL,
  normaliseAudioSettings,
  voicePresetFor,
  roomPresetFor,
  toneCutoffHz,
  resonanceGainForDamper,
  generateHallIRSamples,
  generateResonanceIRSamples,
  generatePedalNoiseSamples,
  generateKeyReleaseSamples,
} from './audiopolicy.js';
import {
  DEFAULT_HUMANIZE,
  normaliseHumanizeMode,
  humanizeNotes,
} from './humanizepolicy.js';

const Midi = MidiNS.Midi || (MidiNS.default && MidiNS.default.Midi) || MidiNS.default;

export const HAND_COLOR = { L: 0x2f9dff, R: 0xffab2e };

/**
 * How far ahead of the audio clock the player places its notes, in music
 * seconds. A hidden tab throttles the page timers to one tick a second, so the
 * margin must span more than that: with two seconds in hand the music never
 * runs out of notes before the next pump.
 */
export const LOOKAHEAD_S = 2;

export class Player {
  constructor(piano, bars, hands) {
    this.piano = piano;
    this.bars = bars;
    this.hands = hands;
    this.notes = [];
    this.duration = 0;
    this.speed = 1;
    this.playing = false;
    this.loop = false;
    this.voice = DEFAULT_VOICE;
    this.room = DEFAULT_ROOM;
    this.acousticDetail = DEFAULT_ACOUSTIC_DETAIL;
    this.humanize = DEFAULT_HUMANIZE;
    this._rawNotes = [];
    this._pedalEvents = [];
    this._lastDamperDown = false;
    // The audio clock owns the time of the piece. A frame that arrives late, or
    // not at all, cannot slow it: the next reading takes the elapsed time from
    // the clock that the browser runs for the sound.
    this.clock = new MusicClock({ now: () => Tone.getContext().currentTime });
    this.schedule = new NoteSchedule();
    this.sink = {
      attack: (midi, time, velocity) => this._attack(midi, time, velocity),
      release: (midi, time) => this._release(midi, time),
      pedal: (name, down, time, depth) => this._pedal(name, down, time, depth),
    };
    this.active = new Map(); // midi -> releaseTime of the key, for the view
    this.pedalSpans = { damper: [], sostenuto: [], soft: [] };
    this.pedalState = new PedalState();
    this.ready = false;
    this.title = '';
    this.barlines = [];
    this.scoreMeta = null;
    this.onState = null;
    // Fired once when the piece reaches its end. A new load or a seek does not
    // fire it; pressing play again from the end does not either, because the
    // transport restarts from zero.
    this.onEnd = null;
    // Fired once after a piece is ready, so a view can take the notes.
    this.onLoad = null;
    this._seen = 0; // music time of the last frame
    this._key = 0; // notes the frame loop has pressed
    this._irCache = new Map();
    this._buildAudio();
  }

  /** Music seconds. The audio clock owns the value, so the frame rate cannot change it. */
  get time() {
    return this.clock.read();
  }

  _buildAudio() {
    // Master output stays `this.gain` connected to `Tone.Destination` so the
    // `#volume` slider and `Recorder` audio tap keep working unchanged.
    this.gain = new Tone.Gain(MASTERING_CHAIN.masterGain).toDestination();
    this.limiter = new Tone.Limiter(MASTERING_CHAIN.limiterDb).connect(this.gain);
    this.compressor = new Tone.Compressor({ ...MASTERING_CHAIN.compressor }).connect(this.limiter);
    this.eq = new Tone.EQ3({ ...MASTERING_CHAIN.eq }).connect(this.compressor);
    this.hpf = new Tone.Filter({
      type: 'highpass',
      frequency: MASTERING_CHAIN.hpfHz,
      rolloff: -12,
    }).connect(this.eq);

    // CC67 (una corda / soft pedal) and Voice tone filter sits before the
    // dry/wet reverb split so softened attacks enter the hall darkened as well.
    this.toneFilter = new Tone.Filter({
      type: 'lowpass',
      frequency: toneCutoffHz({ soft: false, voice: this.voice }),
      Q: 0.7,
    });
    this._buildReverb();
    this._buildResonanceBus();
    this._buildAcousticDetails();

    // Progressive multi-velocity sampler bank (3 register zones x 4 velocity
    // timbre layers) sharing Tier-0 instant core buffers.
    this.samplerBank = new SamplerBank({
      destination: this.toneFilter,
      baseUrl: '/samples/piano/',
      onReady: (bank) => {
        this.zones = bank.zones;
        this.sampler = bank.primarySampler;
        this.ready = true;
        this._applyVoicePreset(this.voice, 0);
        this._emit();
      },
    });
    this.zones = this.samplerBank.zones;
    this.sampler = null;
  }

  _getRoomIRBuffer(roomId) {
    const preset = roomPresetFor(roomId);
    if (this._irCache.has(preset.id)) return this._irCache.get(preset.id);
    const ctx = Tone.getContext();
    const rawCtx = ctx.rawContext || ctx;
    const sampleRate = rawCtx.sampleRate || 44100;
    const ir = generateHallIRSamples({
      sampleRate,
      duration: preset.duration,
      decay: preset.decay,
      dampingHz: preset.dampingHz,
      seed: preset.seed,
    });
    const audioBuf = rawCtx.createBuffer(2, ir.length, ir.sampleRate);
    audioBuf.getChannelData(0).set(ir.left);
    audioBuf.getChannelData(1).set(ir.right);
    const toneBuf = new Tone.ToneAudioBuffer(audioBuf);
    this._irCache.set(preset.id, toneBuf);
    return toneBuf;
  }

  _buildReverb() {
    const preset = roomPresetFor(this.room);
    try {
      const toneBuf = this._getRoomIRBuffer(preset.id);
      // Parallel studio aux send: dry signal stays crisp while a pre-delayed
      // stereo hall convolution tail blends in behind it.
      this.reverbReturn = new Tone.Gain(preset.wet).connect(this.hpf);
      this.verb = new Tone.Convolver({
        url: toneBuf,
        normalize: true,
      }).connect(this.reverbReturn);
      this.reverbPreDelay = new Tone.Delay(preset.preDelay).connect(this.verb);
      this.toneFilter.connect(this.reverbPreDelay);
      this.toneFilter.connect(this.hpf);
      this._usesConvolver = true;
    } catch {
      this._usesConvolver = false;
      this.verb = new Tone.Freeverb({
        roomSize: 0.55,
        dampening: 3800,
        wet: REVERB_CONFIG.wet,
      }).connect(this.hpf);
      this.toneFilter.connect(this.verb);
    }
  }

  _buildResonanceBus() {
    try {
      const ctx = Tone.getContext();
      const rawCtx = ctx.rawContext || ctx;
      const sampleRate = rawCtx.sampleRate || 44100;
      const ir = generateResonanceIRSamples({ sampleRate });
      const audioBuf = rawCtx.createBuffer(2, ir.length, ir.sampleRate);
      audioBuf.getChannelData(0).set(ir.left);
      audioBuf.getChannelData(1).set(ir.right);
      const toneBuf = new Tone.ToneAudioBuffer(audioBuf);

      this.resonanceReturn = new Tone.Gain(resonanceGainForDamper(0)).connect(this.hpf);
      this.resonanceConv = new Tone.Convolver({
        url: toneBuf,
        normalize: true,
      }).connect(this.resonanceReturn);
      this.resonanceBandpass = new Tone.Filter({
        type: 'bandpass',
        frequency: RESONANCE_CONFIG.centerHz,
        Q: RESONANCE_CONFIG.Q,
      }).connect(this.resonanceConv);
      this.toneFilter.connect(this.resonanceBandpass);
    } catch {
      this.resonanceReturn = null;
      this.resonanceConv = null;
      this.resonanceBandpass = null;
    }
  }

  _buildAcousticDetails() {
    try {
      const ctx = Tone.getContext();
      const rawCtx = ctx.rawContext || ctx;
      const sampleRate = rawCtx.sampleRate || 44100;
      this.detailGain = new Tone.Gain(
        this.acousticDetail ? ACOUSTIC_DETAIL_CONFIG.masterGain : 0,
      ).connect(this.hpf);

      const makeMono = (data) => {
        const buf = rawCtx.createBuffer(1, data.length, data.sampleRate);
        buf.getChannelData(0).set(data.samples);
        return buf;
      };
      this._pedalDownBuf = makeMono(generatePedalNoiseSamples({ sampleRate, down: true }));
      this._pedalUpBuf = makeMono(generatePedalNoiseSamples({ sampleRate, down: false }));
      this._keyReleaseBuf = makeMono(generateKeyReleaseSamples({ sampleRate }));
    } catch {
      this.detailGain = null;
      this._pedalDownBuf = null;
      this._pedalUpBuf = null;
      this._keyReleaseBuf = null;
    }
  }

  _playDetailBuffer(audioBuf, at, gainScale) {
    if (!this.acousticDetail || !audioBuf || !this.detailGain) return;
    try {
      const ctx = Tone.getContext();
      const rawCtx = ctx.rawContext || ctx;
      const dest = this.detailGain.input || this.detailGain;
      if (!rawCtx?.createBufferSource || !dest) return;
      const src = rawCtx.createBufferSource();
      src.buffer = audioBuf;
      const g = rawCtx.createGain();
      g.gain.value = gainScale;
      src.connect(g);
      g.connect(dest);
      src.start(Math.max(rawCtx.currentTime, at));
    } catch { /* ignore audio scheduling edge cases */ }
  }

  /** Toggle procedural mechanical micro-details (pedal & damper felt noise). */
  setAcousticDetail(enabled) {
    this.acousticDetail = Boolean(enabled);
    if (this.detailGain) {
      const target = this.acousticDetail ? ACOUSTIC_DETAIL_CONFIG.masterGain : 0;
      const now = Tone.getContext().currentTime;
      if (this.detailGain.gain?.rampTo) this.detailGain.gain.rampTo(target, 0.04, now);
      else this.detailGain.gain.value = target;
    }
    return this.acousticDetail;
  }

  /** Switch non-destructive MIDI playback humanization mode ('off' | 'subtle' | 'expressive'). */
  setHumanize(mode) {
    const next = normaliseHumanizeMode(mode);
    const changed = next !== this.humanize;
    this.humanize = next;
    if (changed && this._rawNotes.length) {
      const time = this.time;
      this.schedule = new NoteSchedule(
        humanizeNotes(this._rawNotes, { mode: this.humanize }),
        this._pedalEvents,
      );
      this.schedule.reset(time);
      if (this.playing) {
        this._stopTones();
        this.pump();
      }
    }
    return this.humanize;
  }

  /** Switch piano voice preset smoothly in real time without clicks. */
  setVoice(voiceId) {
    const preset = voicePresetFor(voiceId);
    this.voice = preset.id;
    this._applyVoicePreset(preset.id, 0.04);
    return this.voice;
  }

  _applyVoicePreset(voiceId, rampSeconds = 0.04) {
    const preset = voicePresetFor(voiceId);
    const now = Tone.getContext().currentTime;
    if (this.eq) {
      if (rampSeconds > 0 && this.eq.low?.rampTo) {
        this.eq.low.rampTo(preset.eq.low, rampSeconds, now);
        this.eq.mid.rampTo(preset.eq.mid, rampSeconds, now);
        this.eq.high.rampTo(preset.eq.high, rampSeconds, now);
      } else {
        this.eq.low.value = preset.eq.low;
        this.eq.mid.value = preset.eq.mid;
        this.eq.high.value = preset.eq.high;
      }
    }
    if (this.compressor) {
      this.compressor.threshold.value = preset.compressor.threshold;
      this.compressor.ratio.value = preset.compressor.ratio;
    }
    if (this.samplerBank) {
      this.samplerBank.setPanWidth(preset.panWidth, rampSeconds);
    }
    if (this.toneFilter) {
      const targetHz = toneCutoffHz({ soft: this.pedalState.down.soft, voice: preset.id });
      if (rampSeconds > 0) this.toneFilter.frequency.rampTo(targetHz, rampSeconds, now);
      else this.toneFilter.frequency.setValueAtTime(targetHz, now);
    }
  }

  /** Switch room acoustics preset smoothly in real time. */
  setRoom(roomId) {
    const preset = roomPresetFor(roomId);
    const changed = preset.id !== this.room;
    this.room = preset.id;
    const now = Tone.getContext().currentTime;

    if (this._usesConvolver && this.reverbReturn && this.verb) {
      if (changed && preset.wet > 0) {
        try {
          this.verb.buffer = this._getRoomIRBuffer(preset.id);
        } catch { /* keep current buffer if swap is rejected */ }
      }
      if (this.reverbPreDelay?.delayTime?.rampTo) {
        this.reverbPreDelay.delayTime.rampTo(preset.preDelay, 0.05, now);
      }
      if (this.reverbReturn.gain?.rampTo) {
        this.reverbReturn.gain.rampTo(preset.wet, 0.06, now);
      } else {
        this.reverbReturn.gain.value = preset.wet;
      }
    } else if (this.verb?.wet) {
      this.verb.wet.value = preset.wet;
    }
    return this.room;
  }

  /** Snapshot of current audio preset state. */
  audioState() {
    return {
      voice: this.voice,
      room: this.room,
      acousticDetail: this.acousticDetail,
      humanize: this.humanize,
      hydratedLayers: this.samplerBank ? [...this.samplerBank.hydratedLayers] : [],
    };
  }

  async loadBuffer(buffer, title = 'Custom MIDI') {
    const midi = new Midi(buffer);
    const raw = [];
    midi.tracks.forEach((track, ti) => {
      if (track.channel === 9) return; // skip percussion
      for (const n of track.notes) {
        if (n.midi < MIDI_MIN || n.midi > MIDI_MAX) continue;
        raw.push({
          midi: n.midi, time: n.time, duration: n.duration, velocity: n.velocity,
          track: ti, trackName: track.name,
        });
      }
    });
    raw.sort((a, b) => a.time - b.time || a.midi - b.midi);
    const assigned = markMelody(assignFingering(raw));
    this.notes = assigned;
    this.duration = Math.max(midi.duration, ...assigned.map((n) => n.time + n.duration), 1);
    const events = collectPedals(midi.tracks);
    this.pedalSpans = pedalSpans(events, this.duration);
    this.pedalState = new PedalState(events);
    this.pedalsUsed = PEDAL_ORDER.filter((name) => this.pedalSpans[name].length);
    // Bar lines come from the file's own time signatures and tempo map, so the
    // sheet marks the bars that the score marks.
    this.barlines = barTimes(midi.header, { duration: this.duration });
    // The sheet needs the tempo and the time signatures to name a note value
    // and to place a rest, so the file header travels with the notes.
    this.scoreMeta = {
      ppq: midi.header.ppq || 480,
      tempos: midi.header.tempos || [],
      timeSignatures: midi.header.timeSignatures || [],
      keySignatures: midi.header.keySignatures || [],
    };
    this.title = title;
    this._rawNotes = assigned;
    this._pedalEvents = events;
    this._lastDamperDown = false;
    this.schedule = new NoteSchedule(
      humanizeNotes(assigned, { mode: this.humanize }),
      events,
    );
    this.bars.load(assigned, this.pedalSpans);
    this.hands.load(assigned);
    this.seek(0);
    this._emit();
    if (this.onLoad) this.onLoad(this);
    return { notes: assigned.length, duration: this.duration, title, pedals: this.pedalsUsed };
  }

  async loadFile(file) {
    return this.loadBuffer(await file.arrayBuffer(), file.name.replace(/\.midi?$/i, ''));
  }

  async loadSong(song) {
    const res = await fetch(`/midi/${song.file}`);
    if (!res.ok) throw new Error(`Cannot load ${song.file}`);
    return this.loadBuffer(await res.arrayBuffer(), `${song.title} — ${song.composer}`);
  }

  play() {
    if (!this.notes.length) return;
    if (this.time >= this.duration - 0.05) this.seek(0);
    Tone.start();
    this.playing = true;
    this.clock.play();
    this._syncToneFilterNow(this.pedalState.down.soft);
    const damperDepth = this.pedalState.damperDepth();
    if (this.samplerBank) this.samplerBank.setDamperDepth(damperDepth);
    this._syncResonanceNow(damperDepth);
    this._emit();
    this.pump();
  }

  pause() {
    this.clock.pause();
    this.playing = false;
    this._releaseKeys();
    this._stopTones();
    this.schedule.reset(this.time);
    this._emit();
  }

  toggle() { this.playing ? this.pause() : this.play(); }

  seek(t) {
    this.clock.seek(THREE_clamp(t, 0, this.duration));
    this.schedule.reset(this.time);
    this._stopTones();
    this._releaseKeys();
    this._seen = this.time;
    this._key = lowerBound(this.notes, this.time);
    this.pedalState.reset(this.time);
    this._syncToneFilterNow(this.pedalState.down.soft);
    const damperDepth = this.pedalState.damperDepth();
    if (this.samplerBank) this.samplerBank.setDamperDepth(damperDepth);
    this._syncResonanceNow(damperDepth);
    this.hands.seek(this.time);
    this._emit();
  }

  setSpeed(s) {
    // `this.speed` is the state the label and the look-ahead read, so it must
    // follow the clock. A clock-only change leaves both at the old tempo: the
    // label read 1.00x at every speed, and the look-ahead stayed 2 s of music.
    const speed = clampSpeed(s);
    const time = this.time;
    this.speed = speed;
    this.clock.setSpeed(speed);
    // The notes already placed on the audio clock keep the old speed, so they
    // would sound at the wrong moment. Drop them and place the rest again.
    if (this.playing) {
      this.schedule.reset(time);
      this._stopTones();
      this.pump();
    }
  }

  update(dt) {
    if (this.playing) {
      if (this.time >= this.duration) {
        if (this.loop) this.seek(0);
        else this._finish();
      } else {
        this._pressKeys(this._seen, this.time);
      }
    }
    const time = this.time;
    this.pedalState.advance(time, this.active.keys());
    // Release the keys whose note has ended. The key lifts at the note end even
    // when a pedal keeps the tone alive, because a damper pedal does not hold
    // the key down.
    for (const [midi, rel] of this.active) {
      if (time >= rel) { this.piano.release(midi); this.active.delete(midi); }
    }
    this._seen = time;
    this.bars.update(time);
    this.hands.update(time, dt);
    this.pump();
  }

  /**
   * Place the notes of the next seconds on the audio clock. The frame loop
   * calls this, and so does a page timer: a hidden tab draws no frames, and the
   * music must not wait for one.
   */
  pump() {
    if (!this.playing || !this.notes.length) return;
    const until = Math.min(this.time + LOOKAHEAD_S * this.speed, this.duration);
    this.schedule.pump(until, this.sink);
  }

  /** The music reached its end. A player lifts the pedal and lets the tail ring. */
  _finish() {
    this.clock.seek(this.duration);
    this.clock.pause();
    this.playing = false;
    this.pedalState.liftAll();
    this.schedule.drain(this.duration, this.sink);
    this.schedule.reset(this.duration);
    this._releaseKeys();
    this._emit();
    if (this.onEnd) this.onEnd();
  }

  _attack(midi, time, velocity) {
    if (!this.ready || !this.samplerBank) return;
    this.samplerBank.triggerAttack(midi, this.clock.clockFor(time), velocity);
  }

  _release(midi, time) {
    if (!this.ready || !this.samplerBank) return;
    const at = this.clock.clockFor(time);
    this.samplerBank.triggerRelease(midi, at);
    if (this.acousticDetail && midi < UNDAMPED_MIDI && this.pedalState.damperDepth() < HALF_PEDAL_LOW) {
      this._playDetailBuffer(this._keyReleaseBuf, at, ACOUSTIC_DETAIL_CONFIG.keyReleaseGain);
    }
  }

  _pedal(name, down, time, depth = down ? 1 : 0) {
    const at = Math.max(Tone.getContext().currentTime, this.clock.clockFor(time));
    if (name === 'soft' && this.toneFilter) {
      this.toneFilter.frequency.rampTo(
        toneCutoffHz({ soft: down, voice: this.voice }),
        TONE_FILTER.rampSeconds,
        at,
      );
      return;
    }
    if (name === 'damper') {
      if (this.samplerBank) this.samplerBank.setDamperDepth(depth);
      if (this.resonanceReturn?.gain?.rampTo) {
        this.resonanceReturn.gain.rampTo(
          resonanceGainForDamper(depth),
          RESONANCE_CONFIG.rampSeconds,
          at,
        );
      } else if (this.resonanceReturn?.gain) {
        this.resonanceReturn.gain.value = resonanceGainForDamper(depth);
      }
      if (down !== this._lastDamperDown) {
        this._lastDamperDown = down;
        if (this.acousticDetail) {
          this._playDetailBuffer(
            down ? this._pedalDownBuf : this._pedalUpBuf,
            at,
            down ? ACOUSTIC_DETAIL_CONFIG.pedalDownGain : ACOUSTIC_DETAIL_CONFIG.pedalUpGain,
          );
        }
      }
    }
  }

  _syncResonanceNow(depth) {
    if (!this.resonanceReturn?.gain) return;
    const now = Tone.getContext().currentTime;
    const gain = resonanceGainForDamper(depth);
    if (this.resonanceReturn.gain.cancelScheduledValues) {
      this.resonanceReturn.gain.cancelScheduledValues(now);
      this.resonanceReturn.gain.setValueAtTime(gain, now);
    } else {
      this.resonanceReturn.gain.value = gain;
    }
  }

  _syncToneFilterNow(soft) {
    if (!this.toneFilter) return;
    const now = Tone.getContext().currentTime;
    this.toneFilter.frequency.cancelScheduledValues(now);
    this.toneFilter.frequency.setValueAtTime(toneCutoffHz({ soft, voice: this.voice }), now);
  }

  /** Stop every tone at once, as a pause or a seek does. */
  _stopTones() {
    if (this.toneFilter) this._syncToneFilterNow(false);
    this._syncResonanceNow(0);
    this._lastDamperDown = false;
    if (!this.ready || !this.samplerBank) return;
    this.samplerBank.setDamperDepth(0);
    this.samplerBank.releaseAll(Tone.getContext().currentTime);
  }

  /** Press the keys that the frame now reaches. The sound is already scheduled. */
  _pressKeys(from, to) {
    while (this._key < this.notes.length && this.notes[this._key].time <= to) {
      const n = this.notes[this._key++];
      if (n.time < from - 0.02) continue;
      this.piano.press(n.midi, HAND_COLOR[n.hand], n.velocity);
      this.active.set(n.midi, n.time + n.duration);
    }
  }

  _releaseKeys() {
    for (const midi of this.active.keys()) this.piano.release(midi);
    this.active.clear();
  }

  _emit() { if (this.onState) this.onState(this); }
}

function THREE_clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }

function lowerBound(notes, t) {
  let lo = 0, hi = notes.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (notes[mid].time < t) lo = mid + 1; else hi = mid; }
  return lo;
}

export function loadAudioSettings() {
  try {
    if (typeof localStorage === 'undefined') return normaliseAudioSettings(null);
    const raw = localStorage.getItem(AUDIO_STORAGE_KEY);
    return normaliseAudioSettings(raw ? JSON.parse(raw) : null);
  } catch {
    return normaliseAudioSettings(null);
  }
}

export function saveAudioSettings(settings) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(AUDIO_STORAGE_KEY, JSON.stringify(normaliseAudioSettings(settings)));
    }
  } catch { /* ignore storage restrictions */ }
}
