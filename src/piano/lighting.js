// Localized warm-vs-cool practical piano accent lighting.
// Adds a warm treble-side practical light (~2800K) paired with a soft cool
// bass-side rim fill so the glossy top lid, exposed upright felt hammers, and
// sculpted keys exhibit directional studio modeling without extra shadow passes.

import * as THREE from 'three';

export const PIANO_ACCENT_LIGHTS = Object.freeze({
  trebleWarm: Object.freeze({
    color: 0xffc88a,
    intensity: 1.35,
    distance: 88,
    decay: 1.6,
    pos: Object.freeze([22, 26, 6]),
  }),
  bassCoolRim: Object.freeze({
    color: 0x8aa8e6,
    intensity: 0.42,
    distance: 82,
    decay: 1.6,
    pos: Object.freeze([-24, 18, -6]),
  }),
});

/**
 * Create localized practical accent lights attached to the piano group.
 * Zero extra shadow maps and zero draw calls; scales smoothly with piano opacity.
 */
export function createPianoAccentLights() {
  const group = new THREE.Group();
  group.name = 'piano:accentLights';

  const tw = PIANO_ACCENT_LIGHTS.trebleWarm;
  const trebleWarm = new THREE.PointLight(tw.color, tw.intensity, tw.distance, tw.decay);
  trebleWarm.name = 'piano:light:trebleWarm';
  trebleWarm.position.set(tw.pos[0], tw.pos[1], tw.pos[2]);
  group.add(trebleWarm);

  const bc = PIANO_ACCENT_LIGHTS.bassCoolRim;
  const bassCoolRim = new THREE.PointLight(bc.color, bc.intensity, bc.distance, bc.decay);
  bassCoolRim.name = 'piano:light:bassCoolRim';
  bassCoolRim.position.set(bc.pos[0], bc.pos[1], bc.pos[2]);
  group.add(bassCoolRim);

  return {
    group,
    trebleWarm,
    bassCoolRim,
    setOpacityScale(alpha) {
      const s = Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1;
      trebleWarm.intensity = tw.intensity * s;
      bassCoolRim.intensity = bc.intensity * s;
    },
    dispose() {
      group.clear();
    },
  };
}
