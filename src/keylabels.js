// Dynamic 3D key-label overlay: displays the pitch-class letter above the back
// edge of each active key and a hand-coloured circular finger-number badge
// directly below it on the upper keybed.
//
// Compatible with Three.js r187 WebGPURenderer and WebGL 2 fallback: uses
// standard MeshBasicMaterial + cached high-DPI CanvasTextures (no ShaderMaterial).
// Zero per-frame allocations in update(t): materials are cached once per
// (pitchClass, hand) and (finger, hand), and a fixed pool of flat plane meshes
// is toggled in place.

import * as THREE from 'three';
import {
  BADGE_SIZE, FINGERS, LABEL_COLORS, MAX_LABELS, NOTE_LABEL_SIZE, PITCH_CLASSES,
  activeKeyLabels,
} from './keylabelspolicy.js';

const CANVAS_SIZE = 128;
const RENDER_ORDER_NOTE = 15;
const RENDER_ORDER_BADGE = 16;

function makeCanvasTexture(draw) {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = CANVAS_SIZE;
  canvas.height = CANVAS_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  draw(ctx, CANVAS_SIZE);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function createNoteTexture(label, hand) {
  const palette = LABEL_COLORS[hand] || LABEL_COLORS.R;
  return makeCanvasTexture((ctx, s) => {
    ctx.clearRect(0, 0, s, s);
    const fontSize = label.length > 1 ? Math.round(s * 0.56) : Math.round(s * 0.68);
    ctx.font = `700 ${fontSize}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Subtle dark halo so letters stay crisp over any backdrop or lighting.
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.round(s * 0.11);
    ctx.strokeStyle = 'rgba(8, 10, 16, 0.85)';
    ctx.strokeText(label, s / 2, s / 2 + 2);

    ctx.fillStyle = palette.text;
    ctx.fillText(label, s / 2, s / 2 + 2);
  });
}

function createBadgeTexture(finger, hand) {
  const palette = LABEL_COLORS[hand] || LABEL_COLORS.R;
  return makeCanvasTexture((ctx, s) => {
    ctx.clearRect(0, 0, s, s);
    const cx = s / 2;
    const cy = s / 2;
    const radius = s * 0.42;

    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = palette.badgeFill;
    ctx.fill();

    ctx.lineWidth = Math.round(s * 0.065);
    ctx.strokeStyle = palette.badgeStroke;
    ctx.stroke();

    ctx.font = `800 ${Math.round(s * 0.56)}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = palette.badgeText;
    ctx.fillText(String(finger), cx, cy + 2);
  });
}

function createLabelMaterial(map) {
  return new THREE.MeshBasicMaterial({
    map,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    toneMapped: false,
    fog: false,
  });
}

export class KeyLabels {
  constructor(scene) {
    this.scene = scene;
    this.group = new THREE.Group();
    this.group.name = 'keyLabels';
    this.visible = true;
    this.notes = [];
    this._activeCount = 0;
    this._disposed = false;

    this._geometry = new THREE.PlaneGeometry(1, 1);
    this._textures = [];
    this._noteMaterials = { L: Object.create(null), R: Object.create(null) };
    this._badgeMaterials = { L: Object.create(null), R: Object.create(null) };

    for (const hand of ['L', 'R']) {
      for (const pc of PITCH_CLASSES) {
        const tex = createNoteTexture(pc, hand);
        if (tex) this._textures.push(tex);
        this._noteMaterials[hand][pc] = createLabelMaterial(tex);
      }
      for (const finger of FINGERS) {
        const tex = createBadgeTexture(finger, hand);
        if (tex) this._textures.push(tex);
        this._badgeMaterials[hand][finger] = createLabelMaterial(tex);
      }
    }

    // Pre-allocate one note mesh + one badge mesh per slot (zero hot-path allocs).
    this._slots = new Array(MAX_LABELS);
    const defaultNoteMat = this._noteMaterials.R.C;
    const defaultBadgeMat = this._badgeMaterials.R[1];
    for (let i = 0; i < MAX_LABELS; i++) {
      const noteMesh = new THREE.Mesh(this._geometry, defaultNoteMat);
      noteMesh.rotation.x = -Math.PI / 2;
      noteMesh.scale.set(NOTE_LABEL_SIZE, NOTE_LABEL_SIZE, 1);
      noteMesh.renderOrder = RENDER_ORDER_NOTE;
      noteMesh.frustumCulled = false;
      noteMesh.visible = false;

      const badgeMesh = new THREE.Mesh(this._geometry, defaultBadgeMat);
      badgeMesh.rotation.x = -Math.PI / 2;
      badgeMesh.scale.set(BADGE_SIZE, BADGE_SIZE, 1);
      badgeMesh.renderOrder = RENDER_ORDER_BADGE;
      badgeMesh.frustumCulled = false;
      badgeMesh.visible = false;

      this.group.add(noteMesh, badgeMesh);
      this._slots[i] = { noteMesh, badgeMesh };
    }

    if (scene) scene.add(this.group);
  }

  /** Load the current piece's assigned notes (each carrying midi, time, duration, hand, finger). */
  load(notes) {
    this.notes = Array.isArray(notes) ? notes : [];
    this._hideAll();
  }

  /** Toggle visibility of all dynamic key labels. */
  setVisible(on) {
    this.visible = Boolean(on);
    this.group.visible = this.visible;
    if (!this.visible) this._hideAll();
  }

  /** Sync active note and finger labels to piece time `t` (seconds). */
  update(t) {
    if (this._disposed || !this.visible) return;
    const active = activeKeyLabels(this.notes, t);
    const count = active.length;
    this._activeCount = count;

    for (let i = 0; i < count; i++) {
      const item = active[i];
      const slot = this._slots[i];

      const noteMat = this._noteMaterials[item.hand][item.label];
      if (noteMat) {
        slot.noteMesh.material = noteMat;
        slot.noteMesh.position.set(item.x, item.noteY, item.noteZ);
        slot.noteMesh.visible = true;
      } else {
        slot.noteMesh.visible = false;
      }

      const badgeMat = item.finger ? this._badgeMaterials[item.hand][item.finger] : null;
      if (badgeMat) {
        slot.badgeMesh.material = badgeMat;
        slot.badgeMesh.position.set(item.x, item.badgeY, item.badgeZ);
        slot.badgeMesh.visible = true;
      } else {
        slot.badgeMesh.visible = false;
      }
    }

    for (let i = count; i < MAX_LABELS; i++) {
      const slot = this._slots[i];
      slot.noteMesh.visible = false;
      slot.badgeMesh.visible = false;
    }
  }

  /** Diagnostic snapshot for tests and debugging. */
  state() {
    return {
      visible: this.visible,
      active: this._activeCount,
      capacity: MAX_LABELS,
    };
  }

  _hideAll() {
    this._activeCount = 0;
    for (let i = 0; i < MAX_LABELS; i++) {
      this._slots[i].noteMesh.visible = false;
      this._slots[i].badgeMesh.visible = false;
    }
  }

  /** Release all GPU resources owned by this overlay. Safe to call twice. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._hideAll();
    if (this.scene) this.scene.remove(this.group);
    this.group.clear();
    this._geometry.dispose();
    for (const hand of ['L', 'R']) {
      for (const pc of PITCH_CLASSES) this._noteMaterials[hand][pc].dispose();
      for (const finger of FINGERS) this._badgeMaterials[hand][finger].dispose();
    }
    for (const tex of this._textures) tex.dispose();
    this._textures.length = 0;
  }
}
