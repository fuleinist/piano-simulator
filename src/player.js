import * as Tone from 'tone';
import * as MidiNS from '@tonejs/midi';
import { assignFingering, markMelody } from './fingering.js';
import { noteName, MIDI_MIN, MIDI_MAX } from './layout.js';
import { collectPedals, pedalSpans, PedalState, PEDAL_ORDER } from './pedals.js';
import { barTimes } from './score.js';
import { MusicClock } from './clock.js';
import { NoteSchedule } from './schedule.js';
import { clampSpeed } from './speed.js';
import {
  MASTERING_CHAIN,
  REVERB_CONFIG,
  TONE_FILTER,
  REGISTER_ZONES,
  zoneForMidi,
  toneCutoffHz,
  generateHallIRSamples,
} from './audiopolicy.js';

const Midi = MidiNS.Midi || (MidiNS.default && MidiNS.default.Midi) || MidiNS.default;

const SAMPLE_NOTES = [
  'A0', 'C1', 'Ds1', 'Fs1', 'A1', 'C2', 'Ds2', 'Fs2', 'A2', 'C3', 'Ds3', 'Fs3',
  'A3', 'C4', 'Ds4', 'Fs4', 'A4', 'C5', 'Ds5', 'Fs5', 'A5', 'C6', 'Ds6', 'Fs6',
  'A6', 'C7', 'Ds7', 'Fs7', 'A7', 'C8',
];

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
    // The audio clock owns the time of the piece. A frame that arrives late, or
    // not at all, cannot slow it: the next reading takes the elapsed time from
    // the clock that the browser runs for the sound.
    this.clock = new MusicClock({ now: () => Tone.getContext().currentTime });
    this.schedule = new NoteSchedule();
    this.sink = {
      attack: (midi, time, velocity) => this._attack(midi, time, velocity),
      release: (midi, time) => this._release(midi, time),
      pedal: (name, down, time) => this._pedal(name, down, time),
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
    this._buildAudio();
  }

  /** Music seconds. The audio clock owns the value, so the frame rate cannot change it. */
  get time() {
    return this.clock.read();
  }

  _buildAudio() {
    const urls = {};
    for (const n of SAMPLE_NOTES) urls[n.replace('s', '#')] = `${n}.mp3`;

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

    // CC67 (una corda / soft pedal) tone-darkening filter sits before the
    // dry/wet reverb split so softened attacks enter the hall darkened as well.
    this.toneFilter = new Tone.Filter({
      type: 'lowpass',
      frequency: TONE_FILTER.openHz,
      Q: 0.7,
    });
    this._buildReverb();

    // Three register-aware samplers (bass, mid, undamped treble) share one
    // preloaded sample bank so only 30 MP3s are fetched while each register
    // keeps its own release time and pianist-perspective stereo position.
    // Construct each `Tone.Sampler` inside `onload` with an explicit `urls`
    // map so Tone.js never remaps `{ release, volume }` as a SamplesMap.
    this.zones = new Map();
    for (const zone of REGISTER_ZONES) {
      const panner = new Tone.Panner(zone.pan).connect(this.toneFilter);
      this.zones.set(zone.id, { zone, sampler: null, panner });
    }
    this.sampler = null;

    this._sharedBuffers = new Tone.ToneAudioBuffers({
      urls,
      baseUrl: '/samples/piano/',
      onload: () => {
        const loaded = {};
        for (const note of Object.keys(urls)) loaded[note] = this._sharedBuffers.get(note);
        for (const entry of this.zones.values()) {
          entry.sampler = new Tone.Sampler({
            urls: loaded,
            release: entry.zone.release,
            volume: MASTERING_CHAIN.samplerVolumeDb,
          }).connect(entry.panner);
        }
        this.sampler = this.zones.get('mid').sampler;
        this.ready = true;
        this._emit();
      },
      onerror: (err) => {
        console.error('Failed to load piano samples:', err);
      },
    });
  }

  _buildReverb() {
    try {
      const ctx = Tone.getContext();
      const rawCtx = ctx.rawContext || ctx;
      const sampleRate = rawCtx.sampleRate || 44100;
      const ir = generateHallIRSamples({ sampleRate });
      const audioBuf = rawCtx.createBuffer(2, ir.length, ir.sampleRate);
      audioBuf.getChannelData(0).set(ir.left);
      audioBuf.getChannelData(1).set(ir.right);

      // Parallel studio aux send: dry signal stays crisp while a pre-delayed
      // stereo hall convolution tail blends in behind it.
      this.reverbReturn = new Tone.Gain(REVERB_CONFIG.wet).connect(this.hpf);
      this.verb = new Tone.Convolver({
        url: new Tone.ToneAudioBuffer(audioBuf),
        normalize: true,
      }).connect(this.reverbReturn);
      this.reverbPreDelay = new Tone.Delay(REVERB_CONFIG.preDelay).connect(this.verb);
      this.toneFilter.connect(this.reverbPreDelay);
      this.toneFilter.connect(this.hpf);
    } catch {
      this.verb = new Tone.Freeverb({
        roomSize: 0.55,
        dampening: 3800,
        wet: REVERB_CONFIG.wet,
      }).connect(this.hpf);
      this.toneFilter.connect(this.verb);
    }
  }

  _samplerFor(midi) {
    return this.zones.get(zoneForMidi(midi).id).sampler;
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
    this.schedule = new NoteSchedule(assigned, events);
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
    if (!this.ready) return;
    const sampler = this._samplerFor(midi);
    if (sampler) sampler.triggerAttack(noteName(midi), this.clock.clockFor(time), velocity);
  }

  _release(midi, time) {
    if (!this.ready) return;
    const sampler = this._samplerFor(midi);
    if (sampler) sampler.triggerRelease(noteName(midi), this.clock.clockFor(time));
  }

  _pedal(name, down, time) {
    if (name !== 'soft' || !this.toneFilter) return;
    const at = Math.max(Tone.getContext().currentTime, this.clock.clockFor(time));
    this.toneFilter.frequency.rampTo(toneCutoffHz({ soft: down }), TONE_FILTER.rampSeconds, at);
  }

  _syncToneFilterNow(soft) {
    if (!this.toneFilter) return;
    const now = Tone.getContext().currentTime;
    this.toneFilter.frequency.cancelScheduledValues(now);
    this.toneFilter.frequency.setValueAtTime(toneCutoffHz({ soft }), now);
  }

  /** Stop every tone at once, as a pause or a seek does. */
  _stopTones() {
    if (this.toneFilter) this._syncToneFilterNow(false);
    if (!this.ready) return;
    const now = Tone.getContext().currentTime;
    for (const { sampler } of this.zones.values()) {
      if (sampler) sampler.releaseAll(now);
    }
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
