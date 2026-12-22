// Procedural 3D piano builder supporting Concert Grand and Upright bodies,
// selectable realistic finishes & custom body colour, realistic white/black key
// profiles, and live-animated 3-pedal hardware.
//
// Preserves every existing layout and interaction contract:
// - src/layout.js coordinates (WHITE_TOP = 0, BLACK_TOP = 0.5, KEY_BACK_Z = -3.2)
// - PRESS_ANGLE = 0.05 and keyHighlight()-driven press glow
// - exact onPress(midi, velocity) notification in press()
// - zero-allocation update(dt) hot path and idempotent dispose()

import * as THREE from 'three';
import { keyHighlight } from './keylight.js';
import {
  CUSTOM_FINISH_SPEC, DEFAULT_PIANO_FINISH, DEFAULT_PIANO_MODEL,
  PIANO_DIMS, PIANO_FINISH_BY_ID, findPianoFinish, isValidPianoModel,
  normalisePianoColor,
} from './pianopolicy.js';
import {
  applyBodyFinish, createPianoMaterials, disposePianoMaterials,
} from './piano/materials.js';
import {
  buildKeyboardAssembly, buildOctaveLabels, buildSharedKeybed,
} from './piano/keys.js';
import { buildGrandBody } from './piano/grand.js';
import { buildUprightBody } from './piano/upright.js';

const PRESS_ANGLE = 0.05;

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
    this._disposed = false;

    // Pre-allocated pedal animation state (zero hot-path allocations).
    this._pedalTarget = { unaCorda: 0, sostenuto: 0, damper: 0 };
    this._pedalPos = { unaCorda: 0, sostenuto: 0, damper: 0 };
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

  _mountBody(model) {
    this._disposeBody();
    const built = model === 'upright'
      ? buildUprightBody(this._materials)
      : buildGrandBody(this._materials);
    this._body = built;
    this.group.add(built.group);
    this._syncPedalPivots();
  }

  _syncPedalPivots() {
    if (!this._body || !this._body.pedals) return;
    const p = this._body.pedals;
    const angle = PIANO_DIMS.pedalPressAngle;
    p.unaCorda.rotation.x = this._pedalPos.unaCorda * angle;
    p.sostenuto.rotation.x = this._pedalPos.sostenuto * angle;
    p.damper.rotation.x = this._pedalPos.damper * angle;
  }

  /** Switch live between `'grand'` and `'upright'` bodies, disposing replaced geometry. */
  setModel(model) {
    if (this._disposed || !isValidPianoModel(model)) return this._model;
    if (model === this._model && this._body) return this._model;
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
    k.target = PRESS_ANGLE * (0.6 + 0.4 * velocity);
    k.color.set(colorHex);
    k.glowTarget = 0.55 + 0.45 * velocity;
    if (this.onPress) this.onPress(midi, velocity);
  }

  release(midi) {
    const k = this.keys.get(midi);
    if (!k) return;
    k.target = 0;
    k.glowTarget = 0;
  }

  update(dt) {
    if (this._disposed) return;
    const k = 1 - Math.pow(0.0001, dt);
    const list = this._keyList;
    for (let i = 0; i < list.length; i++) {
      const key = list[i];
      key.pivot.rotation.x += (key.target - key.pivot.rotation.x) * k;
      key.glow += (key.glowTarget - key.glow) * k;
      const light = keyHighlight(key.glow, key.black);
      // Ivory keys need their body colour moved to show the press at all: see
      // keylight.js for why emissive alone is invisible on them.
      key.mat.color.copy(key.baseColor).lerp(key.color, light.tint);
      key.mat.emissive.copy(key.color).multiplyScalar(light.emissive);
    }

    const pk = 1 - Math.pow(PIANO_DIMS.pedalDamping, dt);
    const pos = this._pedalPos;
    const tgt = this._pedalTarget;
    pos.unaCorda += (tgt.unaCorda - pos.unaCorda) * pk;
    pos.sostenuto += (tgt.sostenuto - pos.sostenuto) * pk;
    pos.damper += (tgt.damper - pos.damper) * pk;
    this._syncPedalPivots();
  }

  /** Release all GPU geometries, materials, and textures owned by the piano. Idempotent. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;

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
