// Procedural 3D piano builder supporting Concert Grand, Upright, and Keys-only modes,
// selectable realistic finishes & custom body colour, live opacity control,
// realistic white/black key profiles, live-animated hammers, and 3-pedal hardware.
//
// Preserves every existing layout and interaction contract:
// - src/layout.js coordinates (WHITE_TOP = 0, BLACK_TOP = 0.5, KEY_BACK_Z = -3.2)
// - PRESS_ANGLE = 0.05 and keyHighlight()-driven press glow
// - exact onPress(midi, velocity) notification in press()
// - zero-allocation update(dt) hot path and idempotent dispose()

import * as THREE from 'three';
import { MIDI_MIN } from './layout.js';
import {
  FELT_BOUNCE_HEX, FINGER_SHADOW_CONFIG, KEY_CONTACT_CONFIG,
  accumulateFingertipShadows, keyContactResponse, keyHighlight,
} from './keylight.js';
import {
  CUSTOM_FINISH_SPEC, DEFAULT_MODEL_OPACITY, DEFAULT_PIANO_FINISH, DEFAULT_PIANO_MODEL,
  PIANO_DIMS, PIANO_FINISH_BY_ID, clampOpacity, findPianoFinish, formatOpacityPercent,
  isValidPianoModel, normalisePianoColor,
} from './pianopolicy.js';
import {
  applyBodyFinish, applyPianoOpacity, createPianoMaterials, disposePianoMaterials,
} from './piano/materials.js';
import {
  buildKeyboardAssembly, buildOctaveLabels, buildSharedKeybed,
} from './piano/keys.js';
import { buildGrandBody } from './piano/grand.js';
import { buildUprightBody } from './piano/upright.js';
import {
  createHammerBank, triggerHammer, releaseHammer, stepHammerBank,
} from './piano/hammerpolicy.js';
import { syncHammerInstances } from './piano/hammers.js';

const PRESS_ANGLE = 0.05;
const SHADOW_OPACITY_THRESHOLD = 0.25;
const OPACITY_STYLE_ID = 'model-opacity-styles';

function ensureOpacityStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(OPACITY_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = OPACITY_STYLE_ID;
  style.textContent = [
    '.opacity-control { display: block; margin: 8px 0 4px; font-size: 12px; color: var(--muted); }',
    '.opacity-control .opacity-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 3px; }',
    '.opacity-control .val { font-variant-numeric: tabular-nums; color: var(--text); font-size: 11px; }',
    '.opacity-control input[type="range"] { width: 100%; accent-color: var(--accent); margin: 0; }',
    '.opacity-control.indented { margin: 2px 0 8px 20px; }',
  ].join('\n');
  document.head.appendChild(style);
}

function countObjectStats(root) {
  let triangles = 0;
  let drawCalls = 0;
  if (!root) return { triangles, drawCalls };
  root.traverse((obj) => {
    if (!obj.visible) return;
    if (!(obj.isMesh || obj.isInstancedMesh)) return;
    const geo = obj.geometry;
    if (!geo) return;
    drawCalls += 1;
    const triPerMesh = geo.index
      ? geo.index.count / 3
      : (geo.attributes.position ? geo.attributes.position.count / 3 : 0);
    const mult = obj.isInstancedMesh ? obj.count : 1;
    triangles += Math.round(triPerMesh * mult);
  });
  return { triangles, drawCalls };
}

export class Piano {
  constructor(scene, options = {}) {
    this.scene = scene || null;
    this.group = new THREE.Group();
    this.group.name = 'piano';

    const initialModel = isValidPianoModel(options.model) ? options.model : DEFAULT_PIANO_MODEL;
    const initialFinish = findPianoFinish(options.finish) || PIANO_FINISH_BY_ID[DEFAULT_PIANO_FINISH];

    this._model = initialModel;
    this._finish = initialFinish.id;
    this._color = initialFinish.hex;
    this._opacity = clampOpacity(options.opacity, DEFAULT_MODEL_OPACITY);
    this._disposed = false;
    this._opacityEl = null;
    this._opacityInput = null;
    this._opacityVal = null;

    // Pre-allocated pedal and hammer animation state (zero hot-path allocations).
    this._pedalTarget = { unaCorda: 0, sostenuto: 0, damper: 0 };
    this._pedalPos = { unaCorda: 0, sostenuto: 0, damper: 0 };
    this._lastUnaCorda = 0;
    this._hammerBank = createHammerBank();
    this._hammerDummy = new THREE.Object3D();
    this._feltBounceColor = new THREE.Color(FELT_BOUNCE_HEX);
    this._scratchColor = new THREE.Color();
    this._contactQuery = { depth: 0, velocity: 0, black: false };
    this._fingerShadows = new Float32Array(88);
    this._fingerShadowStrength = 1;
    this._body = null;

    this._materials = createPianoMaterials();
    applyBodyFinish(this._materials, initialFinish, initialFinish.hex);

    const keyboard = buildKeyboardAssembly(this._materials);
    this.keys = keyboard.keys; // midi -> { pivot, mat, black, baseColor, target, glow, glowTarget, color }
    this._keyList = keyboard.keyList;
    this._keyGroup = keyboard.group;
    this._keyGeometries = keyboard.geometries;
    this.group.add(this._keyGroup);

    const keybed = buildSharedKeybed(this._materials);
    this._keybedGroup = keybed.group;
    this._keybedGeometries = keybed.geometries;
    this.group.add(this._keybedGroup);

    const labels = buildOctaveLabels();
    this._labelsGroup = labels.group;
    this._labelGeometries = labels.geometries;
    this._labelMaterials = labels.materials;
    this._labelTextures = labels.textures;
    this.group.add(this._labelsGroup);

    this._mountBody(this._model);
    if (this._opacity < 1) this._applyOpacity();
    this._mountOpacityControl();

    if (this.scene) this.scene.add(this.group);

    // A view that reacts to a strike, such as the key effect, listens here.
    // A press lands in no other place.
    this.onPress = null;
  }

  _disposeBody() {
    if (!this._body) return;
    this.group.remove(this._body.group);
    for (let i = 0; i < this._body.geometries.length; i++) {
      this._body.geometries[i].dispose();
    }
    this._body.group.clear();
    this._body = null;
  }

  _syncKeybedVisibility() {
    if (!this._keybedGroup) return;
    const showCase = this._model !== 'keys';
    const children = this._keybedGroup.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      child.visible = showCase || child.name === 'piano:keybedWell';
    }
  }

  _mountBody(model) {
    this._disposeBody();
    if (model === 'grand' || model === 'upright') {
      const built = model === 'upright'
        ? buildUprightBody(this._materials)
        : buildGrandBody(this._materials);
      this._body = built;
      this.group.add(built.group);
    }
    this._syncKeybedVisibility();
    this._syncPedalPivots();
    this._syncHammers();
    this._syncShadowCast();
  }

  _syncPedalPivots() {
    if (!this._body || !this._body.pedals) return;
    const p = this._body.pedals;
    const angle = PIANO_DIMS.pedalPressAngle;
    p.unaCorda.rotation.x = this._pedalPos.unaCorda * angle;
    p.sostenuto.rotation.x = this._pedalPos.sostenuto * angle;
    p.damper.rotation.x = this._pedalPos.damper * angle;
  }

  _syncHammers() {
    if (!this._body || !this._body.hammers) return;
    syncHammerInstances(
      this._body.hammers,
      this._hammerBank,
      this._pedalPos.unaCorda,
      this._hammerDummy,
    );
    this._lastUnaCorda = this._pedalPos.unaCorda;
  }

  _syncShadowCast() {
    const allowShadow = this._opacity >= SHADOW_OPACITY_THRESHOLD;
    this.group.traverse((obj) => {
      if (!(obj.isMesh || obj.isInstancedMesh)) return;
      if (obj.userData._origCastShadow === undefined) {
        obj.userData._origCastShadow = obj.castShadow;
      }
      obj.castShadow = allowShadow ? obj.userData._origCastShadow : false;
    });
  }

  _applyOpacity() {
    applyPianoOpacity(this._materials, this._keyList, this._labelMaterials, this._opacity);
    this.group.visible = this._opacity > 0.001;
    this._syncShadowCast();
  }

  _mountOpacityControl() {
    if (typeof document === 'undefined') return;
    const existing = document.getElementById('pianoOpacity');
    if (existing) {
      this._opacityInput = existing;
      this._opacityVal = document.getElementById('pianoOpacityVal');
      this._syncOpacityUI();
      return;
    }
    const anchor = document.getElementById('pianoColor');
    const hostRow = anchor && anchor.closest ? anchor.closest('label') : null;
    if (!hostRow || !hostRow.parentElement) return;

    ensureOpacityStyles();
    const wrapper = document.createElement('label');
    wrapper.className = 'opacity-control';
    wrapper.setAttribute('for', 'pianoOpacity');

    const head = document.createElement('span');
    head.className = 'opacity-head';
    const title = document.createElement('span');
    title.textContent = 'Piano opacity';
    const val = document.createElement('span');
    val.id = 'pianoOpacityVal';
    val.className = 'val';
    head.append(title, val);

    const input = document.createElement('input');
    input.id = 'pianoOpacity';
    input.type = 'range';
    input.min = '0';
    input.max = '100';
    input.step = '1';
    input.setAttribute('aria-label', 'Piano model opacity');
    input.addEventListener('input', (e) => {
      this.setOpacity(Number(e.target.value) / 100);
    });

    wrapper.append(head, input);
    hostRow.after(wrapper);
    this._opacityEl = wrapper;
    this._opacityInput = input;
    this._opacityVal = val;
    this._syncOpacityUI();
  }

  _syncOpacityUI() {
    const pct = Math.round(this._opacity * 100);
    if (this._opacityInput) this._opacityInput.value = String(pct);
    if (this._opacityVal) this._opacityVal.textContent = formatOpacityPercent(this._opacity);
  }

  /** Switch live between `'grand'`, `'upright'`, and `'keys'` (keyboard-only), disposing replaced body geometry. */
  setModel(model) {
    if (this._disposed || !isValidPianoModel(model)) return this._model;
    if (model === this._model && (model === 'keys' ? !this._body : Boolean(this._body))) {
      return this._model;
    }
    this._model = model;
    this._mountBody(model);
    return this._model;
  }

  /** Apply one of the curated realistic finishes in place (no geometry rebuild). */
  setFinish(id) {
    if (this._disposed) return false;
    const preset = findPianoFinish(id);
    if (!preset) return false;
    this._finish = preset.id;
    this._color = preset.hex;
    applyBodyFinish(this._materials, preset, preset.hex);
    return true;
  }

  /** Apply any custom `#rrggbb` body lacquer colour in place (no geometry rebuild). */
  setBodyColor(hex) {
    if (this._disposed) return false;
    const norm = normalisePianoColor(hex);
    if (!norm) return false;
    this._finish = 'custom';
    this._color = norm;
    applyBodyFinish(this._materials, CUSTOM_FINISH_SPEC, norm);
    return true;
  }

  /** Set the 3D piano model opacity in `[0, 1]` without rebuilding geometry. */
  setOpacity(value) {
    if (this._disposed) return this._opacity;
    const next = clampOpacity(value, this._opacity);
    this._opacity = next;
    this._applyOpacity();
    this._syncOpacityUI();
    return this._opacity;
  }

  /** Current piano opacity in `[0, 1]`. */
  getOpacity() {
    return this._opacity;
  }

  /**
   * Feed per-frame world-space fingertip positions (`Float32Array` of `[x, y, z, ...]`)
   * into overhead key-surface contact shading (zero hot-path allocations).
   */
  setFingertipPositions(tips, count = 0, opacity = 1) {
    if (this._disposed) return;
    const strength = Number.isFinite(opacity) ? Math.min(1, Math.max(0, opacity)) : 1;
    this._fingerShadowStrength = strength;
    if (!tips || !(count > 0) || strength <= 0.001) {
      this._fingerShadows.fill(0);
      return;
    }
    accumulateFingertipShadows(tips, count, this._fingerShadows);
  }

  /** Drive the 3 physical brass pedals (`{ unaCorda, sostenuto, damper }`). */
  setPedals(pedals) {
    if (this._disposed || !pedals) return;
    const soft = pedals.unaCorda !== undefined ? pedals.unaCorda : pedals.soft;
    this._pedalTarget.unaCorda = soft ? 1 : 0;
    this._pedalTarget.sostenuto = pedals.sostenuto ? 1 : 0;
    this._pedalTarget.damper = pedals.damper ? 1 : 0;
  }

  /** Current piano style and finish state for UI sync and debug inspection. */
  state() {
    return {
      model: this._model,
      finish: this._finish,
      color: this._color,
    };
  }

  /** Measured triangle and draw-call counts for the active model. */
  metrics() {
    const total = countObjectStats(this.group);
    const body = countObjectStats(this._body ? this._body.group : null);
    return {
      model: this._model,
      triangles: total.triangles,
      drawCalls: total.drawCalls,
      bodyTriangles: body.triangles,
      bodyDrawCalls: body.drawCalls,
    };
  }

  press(midi, colorHex, velocity = 0.8) {
    const k = this.keys.get(midi);
    if (!k) return;
    k.target = PRESS_ANGLE;
    k.glowTarget = 0.4 + 0.6 * velocity;
    k.velocity = Number.isFinite(velocity) ? Math.min(1, Math.max(0, velocity)) : 0.8;
    k.color.set(colorHex);
    triggerHammer(this._hammerBank, midi - MIDI_MIN, velocity);
    if (this.onPress) this.onPress(midi, velocity);
  }

  release(midi) {
    const k = this.keys.get(midi);
    if (!k) return;
    k.target = 0;
    k.glowTarget = 0;
    releaseHammer(this._hammerBank, midi - MIDI_MIN);
  }

  update(dt) {
    if (this._disposed) return;
    const k = 1 - Math.pow(0.0001, dt);
    const list = this._keyList;
    // Pass 1: advance key rotation, glow, and per-key contact shading/bleed response.
    for (let i = 0; i < list.length; i++) {
      const key = list[i];
      key.pivot.rotation.x += (key.target - key.pivot.rotation.x) * k;
      key.glow += (key.glowTarget - key.glow) * k;
      const depth = key.pivot.rotation.x > 0 ? Math.min(1, key.pivot.rotation.x / PRESS_ANGLE) : 0;
      const q = this._contactQuery;
      q.depth = depth;
      q.velocity = key.velocity;
      q.black = key.black;
      keyContactResponse(q, key.contact);
    }

    // Pass 2: apply highlight, crevice shading, velocity-scaled gap glow, and crimson felt bounce.
    for (let i = 0; i < list.length; i++) {
      const key = list[i];
      const light = keyHighlight(key.glow, key.black);
      const c = key.contact;
      // White keys blend their albedo toward the hand colour because emissive
      // alone washes out on bright ivory under tone mapping. Black keys stay
      // emissive-only (light.tint === 0) so they keep their satin-ebony contrast.
      key.mat.color.copy(key.baseColor).lerp(key.color, light.tint);
      const hoverShadow = this._fingerShadows[i] * this._fingerShadowStrength;
      if (!key.black) {
        const prevAo = i > 0 ? list[i - 1].contact.creviceAo : 0;
        const nextAo = i + 1 < list.length ? list[i + 1].contact.creviceAo : 0;
        const neighborAo = prevAo > nextAo ? prevAo : nextAo;
        const shade = Math.max(
          0.5,
          1 - c.creviceAo * KEY_CONTACT_CONFIG.selfCreviceShade
            - neighborAo * KEY_CONTACT_CONFIG.neighborCreviceShade
            - hoverShadow * FINGER_SHADOW_CONFIG.maxWhiteDarken,
        );
        if (shade < 1) key.mat.color.multiplyScalar(shade);
      } else if (hoverShadow > 0) {
        key.mat.color.multiplyScalar(1 - hoverShadow * FINGER_SHADOW_CONFIG.maxBlackDarken);
      }

      const gapScale = key.black
        ? KEY_CONTACT_CONFIG.blackGapEmissiveScale
        : KEY_CONTACT_CONFIG.whiteGapEmissiveScale;
      key.mat.emissive.copy(key.color).multiplyScalar(light.emissive + c.gapGlow * gapScale);

      if (c.feltBounce > 0) {
        const feltScale = key.black
          ? KEY_CONTACT_CONFIG.blackFeltBounceScale
          : KEY_CONTACT_CONFIG.whiteFeltBounceScale;
        this._scratchColor.copy(this._feltBounceColor).multiplyScalar(c.feltBounce * feltScale);
        key.mat.emissive.add(this._scratchColor);
      }

      if (!key.black) {
        if (i > 0 && list[i - 1].contact.gapGlow > 0) {
          this._scratchColor
            .copy(list[i - 1].color)
            .multiplyScalar(list[i - 1].contact.gapGlow * KEY_CONTACT_CONFIG.neighborGapBleedScale);
          key.mat.emissive.add(this._scratchColor);
        }
        if (i + 1 < list.length && list[i + 1].contact.gapGlow > 0) {
          this._scratchColor
            .copy(list[i + 1].color)
            .multiplyScalar(list[i + 1].contact.gapGlow * KEY_CONTACT_CONFIG.neighborGapBleedScale);
          key.mat.emissive.add(this._scratchColor);
        }
      }
    }

    const pk = 1 - Math.pow(PIANO_DIMS.pedalDamping, dt);
    const pos = this._pedalPos;
    const tgt = this._pedalTarget;
    pos.unaCorda += (tgt.unaCorda - pos.unaCorda) * pk;
    pos.sostenuto += (tgt.sostenuto - pos.sostenuto) * pk;
    pos.damper += (tgt.damper - pos.damper) * pk;
    this._syncPedalPivots();

    const hammersDirty = stepHammerBank(this._hammerBank, dt);
    if (hammersDirty || Math.abs(pos.unaCorda - this._lastUnaCorda) > 1e-4) {
      this._syncHammers();
    }
  }

  /** Release all GPU geometries, materials, and textures owned by the piano. Idempotent. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;

    if (this._opacityEl) {
      this._opacityEl.remove();
      this._opacityEl = null;
    }
    this._opacityInput = null;
    this._opacityVal = null;

    this._disposeBody();

    for (let i = 0; i < this._keyList.length; i++) {
      this._keyList[i].mat.dispose();
    }
    this._keyList.length = 0;
    this.keys.clear();

    for (let i = 0; i < this._keyGeometries.length; i++) this._keyGeometries[i].dispose();
    this._keyGeometries.length = 0;

    for (let i = 0; i < this._keybedGeometries.length; i++) this._keybedGeometries[i].dispose();
    this._keybedGeometries.length = 0;

    for (let i = 0; i < this._labelGeometries.length; i++) this._labelGeometries[i].dispose();
    for (let i = 0; i < this._labelMaterials.length; i++) this._labelMaterials[i].dispose();
    for (let i = 0; i < this._labelTextures.length; i++) this._labelTextures[i].dispose();
    this._labelGeometries.length = 0;
    this._labelMaterials.length = 0;
    this._labelTextures.length = 0;

    disposePianoMaterials(this._materials);
    this._materials = null;

    if (this.scene) this.scene.remove(this.group);
    this.group.clear();
  }
}
