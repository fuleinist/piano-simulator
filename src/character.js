// On-demand VRM/GLB pianist character manager.
//
// Default state is `off`: zero network requests and zero GPU memory on boot.
// Presets stream on-demand from madjin/vrm-samples (jsDelivr CDN primary with
// GitHub Raw fallback) and cache in the browser Cache API when available.

import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import {
  DEFAULT_CHARACTER_PRESET,
  resolveCharacterPreset,
  cycleCharacterPreset,
  characterModelUrls,
  handReplacementMode,
} from './characterpolicy.js';
import { CharacterRig } from './characterrig.js';

const VRM_CACHE_NAME = 'piano-simulator-vrm-v1';

async function fetchArrayBufferWithCache(url, fetchImpl) {
  if (typeof caches !== 'undefined' && caches?.open) {
    try {
      const cache = await caches.open(VRM_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached && cached.ok) {
        return await cached.arrayBuffer();
      }
      const res = await fetchImpl(url, { mode: 'cors' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const clone = res.clone();
      cache.put(url, clone).catch(() => {});
      return await res.arrayBuffer();
    } catch (err) {
      if (err && /^HTTP \d+/.test(err.message)) throw err;
    }
  }
  const res = await fetchImpl(url, { mode: 'cors' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.arrayBuffer();
}

export class CharacterManager {
  constructor(scene, {
    hands = null,
    pianoModel = 'grand',
    onStatus = null,
    fetchImpl = null,
    loaderFactory = null,
    rigFactory = null,
  } = {}) {
    this.scene = scene;
    this.hands = hands;
    this.pianoModel = pianoModel;
    this.onStatus = typeof onStatus === 'function' ? onStatus : null;
    this._fetch = fetchImpl || ((...args) => fetch(...args));
    this._createLoader = loaderFactory || (() => new GLTFLoader());
    this._createRig = rigFactory || ((gltf, opts) => new CharacterRig(gltf, opts));

    this.preset = DEFAULT_CHARACTER_PRESET;
    this.status = 'idle'; // 'idle' | 'loading' | 'ready' | 'error'
    this.customName = '';
    this.rig = null;
    this.suppressesStandaloneHands = false;
    this._loadToken = 0;
  }

  _emitStatus(status, detail = '') {
    this.status = status;
    if (this.onStatus) {
      this.onStatus({
        preset: this.preset,
        status,
        detail,
        customName: this.customName,
      });
    }
  }

  _syncHandSuppression() {
    const mode = handReplacementMode(
      Boolean(this.rig),
      Boolean(this.rig?.hasFingers),
      Boolean(this.hands?.visible),
    );
    this.suppressesStandaloneHands = mode.suppressStandaloneHands;
    if (!this.hands) return;
    if (mode.suppressStandaloneHands) {
      if (this.hands.L?.root) this.hands.L.root.visible = false;
      if (this.hands.R?.root) this.hands.R.root.visible = false;
    } else if (typeof this.hands.setVisible === 'function') {
      this.hands.setVisible(this.hands.visible);
    }
  }

  _unloadRig() {
    if (this.rig) {
      if (this.scene && this.rig.root) {
        this.scene.remove(this.rig.root);
      }
      this.rig.dispose();
      this.rig = null;
    }
    this._syncHandSuppression();
  }

  async _fetchPresetBuffer(presetId) {
    const urls = characterModelUrls(presetId);
    if (!urls) return null;
    try {
      return await fetchArrayBufferWithCache(urls.primary, this._fetch);
    } catch {
      return await fetchArrayBufferWithCache(urls.fallback, this._fetch);
    }
  }

  async _parseAndMount(buffer, preset, token, label) {
    const loader = this._createLoader();
    const gltf = await loader.parseAsync(buffer, '');
    if (token !== this._loadToken) {
      return false;
    }
    this._unloadRig();
    const rig = this._createRig(gltf, { preset, pianoModel: this.pianoModel });
    this.rig = rig;
    if (this.scene && rig.root) {
      this.scene.add(rig.root);
    }
    this._syncHandSuppression();
    this._emitStatus('ready', label);
    return true;
  }

  /** Switch to a curated preset (`'off'`, `'sample-a'`, `'sample-b'`, `'sample-c'`, `'seed-san'`). */
  async setPreset(id) {
    const resolved = resolveCharacterPreset(id);
    const token = ++this._loadToken;
    this.preset = resolved.id;
    this.customName = '';

    if (resolved.id === 'off') {
      this._unloadRig();
      this._emitStatus('idle', '');
      return true;
    }

    this._emitStatus('loading', resolved.label);
    try {
      const buffer = await this._fetchPresetBuffer(resolved.id);
      if (token !== this._loadToken) return false;
      return await this._parseAndMount(buffer, resolved, token, resolved.label);
    } catch (error) {
      if (token !== this._loadToken) return false;
      this._unloadRig();
      this._emitStatus('error', error?.message || 'Failed to load character');
      return false;
    }
  }

  /** Load a user-supplied local `.vrm` or `.glb` File/Blob with zero upload. */
  async loadLocalFile(file) {
    if (!file || typeof file.arrayBuffer !== 'function') return false;
    const token = ++this._loadToken;
    const name = file.name || 'Custom VRM';
    this.preset = 'custom';
    this.customName = name;
    this._emitStatus('loading', name);

    try {
      const buffer = await file.arrayBuffer();
      if (token !== this._loadToken) return false;
      return await this._parseAndMount(
        buffer,
        { id: 'custom', label: name, defaultHeightM: 1.65 },
        token,
        name,
      );
    } catch (error) {
      if (token !== this._loadToken) return false;
      this._unloadRig();
      this._emitStatus('error', error?.message || 'Invalid VRM/GLB file');
      return false;
    }
  }

  /** Cycle through curated presets (`off` -> `sample-a` -> ... -> `off`). */
  cycle(step = 1) {
    const next = cycleCharacterPreset(this.preset === 'custom' ? 'off' : this.preset, step);
    return this.setPreset(next);
  }

  /** Keep bench & seated distance synchronized with piano model (`grand`/`upright`/`keys`). */
  setPianoModel(model) {
    this.pianoModel = model;
    if (this.rig) this.rig.setPianoModel(model);
  }

  /** Per-frame update called from `src/main.js` (no-op when `off`). */
  update(dt, state) {
    if (!this.rig) return;
    if (this.suppressesStandaloneHands && this.hands?.L?.root && this.hands?.R?.root) {
      this.hands.L.root.visible = false;
      this.hands.R.root.visible = false;
    }
    this.rig.update(dt, state);
  }

  dispose() {
    this._loadToken++;
    this._unloadRig();
    this.preset = DEFAULT_CHARACTER_PRESET;
    this.customName = '';
    this.status = 'idle';
  }
}
