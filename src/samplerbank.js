// Progressive multi-velocity piano sampler bank.
//
// Tier 0 loads the existing 30 Salamander core MP3s immediately so first-note
// readiness stays fast. Attacks are routed through 4 velocity layers (pp, mp,
// mf, ff) with felt-hammer brightness filters and 4 static stereo register zones
// (bass, lowMid, highMid, undamped treble). Optional multi-velocity audio slices (v3, v7,
// v11, v15) can be hydrated progressively in the background and cached via the
// browser Cache API without blocking playback.

import * as Tone from 'tone';
import { noteName } from './layout.js';
import {
  DEFAULT_SAMPLE_MANIFEST_URL,
  MASTERING_CHAIN,
  REGISTER_ZONES,
  VELOCITY_LAYERS,
  zoneForMidi,
  velocityLayerFor,
  halfPedalRelease,
  monoBassPanScale,
  restrikeMaskTime,
  normaliseSampleManifest,
  sampleNoteUrl,
} from './audiopolicy.js';

export const SAMPLE_NOTES = Object.freeze([
  'A0', 'C1', 'Ds1', 'Fs1', 'A1', 'C2', 'Ds2', 'Fs2', 'A2', 'C3', 'Ds3', 'Fs3',
  'A3', 'C4', 'Ds4', 'Fs4', 'A4', 'C5', 'Ds5', 'Fs5', 'A5', 'C6', 'Ds6', 'Fs6',
  'A6', 'C7', 'Ds7', 'Fs7', 'A7', 'C8',
]);

const CACHE_NAME = 'piano-simulator-samples-v1';

export class SamplerBank {
  /**
   * @param {{
   *   destination: Tone.ToneAudioNode,
   *   baseUrl?: string,
   *   onReady?: () => void,
   *   onError?: (err: unknown) => void,
   * }} options
   */
  constructor({ destination, baseUrl = '/samples/piano/', onReady = null, onError = null }) {
    this.destination = destination;
    this.baseUrl = baseUrl;
    this.onReady = onReady;
    this.onError = onError;
    this.ready = false;
    this.hydratedLayers = new Set();

    // Static per-zone stereo panners (bass, lowMid, highMid, treble) with
    // mono-bass anchoring. Keeping zone panners static prevents arpeggios from
    // pulling already-ringing sustained notes across the stereo field.
    this._panWidth = 1.0;
    this._softAttackS = 0;
    this.zones = new Map();
    for (const zone of REGISTER_ZONES) {
      const midMidi = (zone.minMidi + zone.maxMidi) * 0.5;
      const panner = new Tone.Panner(zone.pan * monoBassPanScale(midMidi)).connect(this.destination);
      const layers = new Map();
      for (const layer of VELOCITY_LAYERS) {
        const filter = new Tone.Filter({
          type: 'lowpass',
          frequency: layer.cutoffHz,
          Q: 0.65,
        }).connect(panner);
        layers.set(layer.id, { layer, filter, sampler: null, customLoaded: false });
      }
      this.zones.set(zone.id, { zone, panner, layers, sampler: null });
    }

    // Track active (zone, layer) entries per MIDI pitch so rapid re-strikes
    // across mixed velocities cleanly self-mask prior voices without orphaning
    // releases or stacking phasing duplicates on the same string.
    this._activeLayers = new Map();
    this._coreUrls = {};
    for (const n of SAMPLE_NOTES) this._coreUrls[n.replace('s', '#')] = `${n}.mp3`;

    this._sharedBuffers = new Tone.ToneAudioBuffers({
      urls: this._coreUrls,
      baseUrl: this.baseUrl,
      onload: () => {
        const loaded = {};
        for (const note of Object.keys(this._coreUrls)) {
          loaded[note] = this._sharedBuffers.get(note);
        }
        for (const entry of this.zones.values()) {
          for (const layerEntry of entry.layers.values()) {
            layerEntry.sampler = new Tone.Sampler({
              urls: loaded,
              release: entry.zone.release,
              volume: MASTERING_CHAIN.samplerVolumeDb,
            }).connect(layerEntry.filter);
          }
          // Keep `entry.sampler` pointing at the mf layer for backwards compatibility.
          entry.sampler = entry.layers.get('mf').sampler;
        }
        this.ready = true;
        if (this.onReady) this.onReady(this);
      },
      onerror: (err) => {
        console.error('Failed to load piano samples:', err);
        if (this.onError) this.onError(err);
      },
    });
  }

  /** Default mid-zone sampler handle for callers inspecting `player.sampler`. */
  get primarySampler() {
    return this.zones.get('lowMid')?.sampler || this.zones.get('highMid')?.sampler || null;
  }

  /** Trigger a note attack routed to its register zone and velocity layer. */
  triggerAttack(midi, time, velocity) {
    if (!this.ready) return;
    const zone = zoneForMidi(midi);
    const layer = velocityLayerFor(velocity);
    const zoneEntry = this.zones.get(zone.id);
    const layerEntry = zoneEntry?.layers.get(layer.id);
    if (!layerEntry?.sampler) return;
    const name = noteName(midi);
    let activeSet = this._activeLayers.get(midi);
    if (activeSet && activeSet.size > 0) {
      const maskAt = restrikeMaskTime(time, Tone.getContext().currentTime);
      for (const prev of activeSet) {
        if (prev?.sampler) prev.sampler.triggerRelease(name, maskAt);
      }
      activeSet.clear();
    } else if (!activeSet) {
      activeSet = new Set();
      this._activeLayers.set(midi, activeSet);
    }
    activeSet.add(layerEntry);
    layerEntry.sampler.triggerAttack(name, time, velocity);
  }

  /** Release a sounding note on every velocity layer currently holding that pitch. */
  triggerRelease(midi, time) {
    if (!this.ready) return;
    const name = noteName(midi);
    const activeSet = this._activeLayers.get(midi);
    if (activeSet && activeSet.size > 0) {
      for (const prev of activeSet) {
        if (prev?.sampler) prev.sampler.triggerRelease(name, time);
      }
      activeSet.clear();
      return;
    }
    const zone = zoneForMidi(midi);
    const entry = this.zones.get(zone.id);
    if (!entry) return;
    for (const layerEntry of entry.layers.values()) {
      if (layerEntry.sampler) layerEntry.sampler.triggerRelease(name, time);
    }
  }

  /** Release every voice across all register zones and velocity layers. */
  releaseAll(time) {
    for (const activeSet of this._activeLayers.values()) activeSet.clear();
    if (!this.ready) return;
    for (const entry of this.zones.values()) {
      for (const layerEntry of entry.layers.values()) {
        if (layerEntry.sampler) layerEntry.sampler.releaseAll(time);
      }
    }
  }

  /** Scale stereo pan width smoothly when switching Voice or Lid presets. */
  setPanWidth(scale, rampSeconds = 0.04) {
    this._panWidth = Number.isFinite(scale) ? Math.max(0, Math.min(1, scale)) : 1;
    const now = Tone.getContext().currentTime;
    for (const entry of this.zones.values()) {
      const midMidi = (entry.zone.minMidi + entry.zone.maxMidi) * 0.5;
      const target = entry.zone.pan * monoBassPanScale(midMidi) * this._panWidth;
      if (entry.panner?.pan?.rampTo) entry.panner.pan.rampTo(target, rampSeconds, now);
    }
  }

  /**
   * Apply optional felt-hammer soft-attack rounding (seconds) to the `pp` and
   * `mp` velocity layers so intimate/felt presets smooth out bright Tier-0
   * strike transients while keeping `mf`/`ff` attacks crisp.
   */
  setSoftAttack(seconds = 0) {
    const clamped = Number.isFinite(seconds) ? Math.max(0, Math.min(0.03, seconds)) : 0;
    this._softAttackS = clamped;
    if (!this.ready) return;
    for (const entry of this.zones.values()) {
      for (const [id, layerEntry] of entry.layers.entries()) {
        if (!layerEntry.sampler) continue;
        const attack = id === 'pp' ? clamped : (id === 'mp' ? clamped * 0.65 : 0);
        layerEntry.sampler.attack = attack;
      }
    }
  }

  /**
   * Adjust damped register (bass & mid) release duration for continuous
   * half-pedaling (`0..1`). Undamped treble keeps its natural ring-out.
   */
  setDamperDepth(depth) {
    if (!this.ready) return;
    for (const entry of this.zones.values()) {
      if (entry.zone.id === 'treble') continue;
      const rel = halfPedalRelease(entry.zone.release, depth);
      for (const layerEntry of entry.layers.values()) {
        if (layerEntry.sampler) layerEntry.sampler.release = rel;
      }
    }
  }

  /**
   * Progressively hydrate optional multi-velocity Salamander layers described
   * by a manifest `{ layers: { pp: { baseUrl, ext }, ... } }`, caching fetched
   * assets in the browser Cache API when available.
   */
  async _fetchNoteResponse(spec, note, cache) {
    const primaryUrl = sampleNoteUrl(spec, note, spec.baseUrl);
    const candidates = [primaryUrl];
    if (spec.fallbackBaseUrl && spec.fallbackBaseUrl !== spec.baseUrl) {
      candidates.push(sampleNoteUrl(spec, note, spec.fallbackBaseUrl));
    }
    if (cache) {
      for (const url of candidates) {
        const cached = await cache.match(url);
        if (cached) return cached;
      }
    }
    let lastErr = null;
    for (const url of candidates) {
      try {
        const response = await fetch(url);
        if (!response.ok) {
          lastErr = new Error(`HTTP ${response.status} for ${url}`);
          continue;
        }
        if (cache) cache.put(url, response.clone()).catch(() => {});
        return response;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error(`Failed to fetch sample ${note}`);
  }

  async hydrateLayers(manifest) {
    if (!manifest || typeof manifest !== 'object' || !manifest.layers) return;
    const rawCtx = Tone.getContext().rawContext || Tone.getContext();
    let cache = null;
    try {
      if (typeof caches !== 'undefined') cache = await caches.open(CACHE_NAME);
    } catch { /* Cache API unavailable in private/opaque contexts */ }

    const CONCURRENCY = 6;
    for (const layer of VELOCITY_LAYERS) {
      const spec = manifest.layers[layer.id];
      if (!spec || !spec.baseUrl || this.hydratedLayers.has(layer.id)) continue;
      try {
        const loaded = {};
        for (let i = 0; i < SAMPLE_NOTES.length; i += CONCURRENCY) {
          const batch = SAMPLE_NOTES.slice(i, i + CONCURRENCY);
          await Promise.all(batch.map(async (note) => {
            const response = await this._fetchNoteResponse(spec, note, cache);
            const buf = await rawCtx.decodeAudioData(await response.arrayBuffer());
            loaded[note.replace('s', '#')] = new Tone.ToneAudioBuffer(buf);
          }));
        }

        const targetCutoff = layer.hydratedCutoffHz ?? layer.cutoffHz;
        const now = Tone.getContext().currentTime;
        for (const entry of this.zones.values()) {
          const layerEntry = entry.layers.get(layer.id);
          if (!layerEntry) continue;
          const layerAttack = layer.id === 'pp' ? this._softAttackS : (layer.id === 'mp' ? this._softAttackS * 0.65 : 0);
          const nextSampler = new Tone.Sampler({
            urls: loaded,
            attack: layerAttack,
            release: entry.zone.release,
            volume: MASTERING_CHAIN.samplerVolumeDb,
          }).connect(layerEntry.filter);
          if (layerEntry.filter?.frequency) {
            if (typeof layerEntry.filter.frequency.rampTo === 'function') {
              layerEntry.filter.frequency.rampTo(targetCutoff, 0.08, now);
            } else {
              layerEntry.filter.frequency.value = targetCutoff;
            }
          }
          const prev = layerEntry.sampler;
          layerEntry.sampler = nextSampler;
          layerEntry.customLoaded = true;
          if (layer.id === 'mf') entry.sampler = nextSampler;
          if (prev) setTimeout(() => { try { prev.dispose(); } catch {} }, 2500);
        }
        this.hydratedLayers.add(layer.id);
      } catch {
        // Keep Tier-0 core buffers active if any optional layer fails to fetch.
      }
    }
  }

  /**
   * Non-blocking progressive hydration entry point. Checks an optional inline
   * override (`window.__PIANO_SAMPLE_MANIFEST__`) or fetches `manifestUrl`
   * silently, staying on Tier-0 buffers if no multi-velocity manifest is hosted.
   */
  async hydrateFromManifestUrl(manifestUrl = DEFAULT_SAMPLE_MANIFEST_URL) {
    try {
      const inline = typeof globalThis !== 'undefined' ? globalThis.__PIANO_SAMPLE_MANIFEST__ : null;
      const inlineManifest = normaliseSampleManifest(inline);
      if (inlineManifest) {
        await this.hydrateLayers(inlineManifest);
        return true;
      }
      if (!manifestUrl || typeof fetch !== 'function') return false;
      const res = await fetch(manifestUrl);
      if (!res || !res.ok) return false;
      const manifest = normaliseSampleManifest(await res.json());
      if (!manifest) return false;
      await this.hydrateLayers(manifest);
      return true;
    } catch {
      return false;
    }
  }
}
