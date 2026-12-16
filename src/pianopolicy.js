// Piano models, finishes, colour normalisation, and pure geometry proportions.
// Pure module: no three.js and no DOM imports, so Node tests run it directly.
// Units match src/layout.js: 1 unit = 1 white key width (~23.5 mm).

import {
  BOARD_W, WHITE_W, WHITE_LEN, WHITE_H, BLACK_W, BLACK_LEN, BLACK_TOP,
  KEY_FRONT_Z, KEY_BACK_Z,
} from './layout.js';

/** Available 3D piano body models in cycle order. */
export const PIANO_MODELS = Object.freeze(['grand', 'upright']);

/** Display labels for the model toggle buttons. */
export const PIANO_MODEL_LABELS = Object.freeze({
  grand: 'Grand',
  upright: 'Upright',
});

export const DEFAULT_PIANO_MODEL = 'grand';
export const DEFAULT_PIANO_FINISH = 'ebony';

/**
 * Curated realistic piano body finishes.
 *
 * `woodGrain` controls procedural grain visibility and micro-bump strength
 * (0 = mirror polyester lacquer, 0.7..1.0 = figured hardwood grain).
 */
export const PIANO_FINISHES = Object.freeze([
  Object.freeze({
    id: 'ebony',
    label: 'Ebony Gloss',
    shortLabel: 'Ebony',
    hex: '#0c0c10',
    woodGrain: 0,
    roughness: 0.14,
    clearcoat: 1.0,
    clearcoatRoughness: 0.07,
    metalness: 0.08,
  }),
  Object.freeze({
    id: 'white',
    label: 'Pearl White',
    shortLabel: 'White',
    hex: '#f0eee9',
    woodGrain: 0,
    roughness: 0.15,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    metalness: 0.04,
  }),
  Object.freeze({
    id: 'walnut',
    label: 'Polished Walnut',
    shortLabel: 'Walnut',
    hex: '#4a2c1a',
    woodGrain: 0.85,
    roughness: 0.24,
    clearcoat: 0.92,
    clearcoatRoughness: 0.11,
    metalness: 0.03,
  }),
  Object.freeze({
    id: 'mahogany',
    label: 'Mahogany',
    shortLabel: 'Mahogany',
    hex: '#521b18',
    woodGrain: 0.78,
    roughness: 0.22,
    clearcoat: 0.95,
    clearcoatRoughness: 0.10,
    metalness: 0.04,
  }),
  Object.freeze({
    id: 'oak',
    label: 'Satin Oak',
    shortLabel: 'Oak',
    hex: '#b58d5c',
    woodGrain: 0.95,
    roughness: 0.48,
    clearcoat: 0.25,
    clearcoatRoughness: 0.36,
    metalness: 0.02,
  }),
  Object.freeze({
    id: 'midnight',
    label: 'Midnight Blue',
    shortLabel: 'Midnight',
    hex: '#142038',
    woodGrain: 0,
    roughness: 0.15,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    metalness: 0.12,
  }),
]);

/** Fast lookup table from finish id to finish descriptor. */
export const PIANO_FINISH_BY_ID = Object.freeze(
  Object.fromEntries(PIANO_FINISHES.map((f) => [f.id, f])),
);

/** Material defaults when the user chooses an arbitrary hex body colour. */
export const CUSTOM_FINISH_SPEC = Object.freeze({
  id: 'custom',
  label: 'Custom',
  woodGrain: 0,
  roughness: 0.16,
  clearcoat: 1.0,
  clearcoatRoughness: 0.08,
  metalness: 0.08,
});

const HEX_RE = /^#?[0-9a-f]{6}$/i;

/**
 * Normalise a `#rrggbb` or `rrggbb` hex colour to lowercase `#rrggbb`.
 * Returns `null` when invalid.
 */
export function normalisePianoColor(hex) {
  if (typeof hex !== 'string') return null;
  const s = hex.trim();
  if (!HEX_RE.test(s)) return null;
  return (s[0] === '#' ? s : `#${s}`).toLowerCase();
}

/** True when `id` is a supported piano model id (`'grand'` or `'upright'`). */
export function isValidPianoModel(id) {
  return PIANO_MODELS.includes(id);
}

/** Look up a curated finish preset by id, or return `null` when unknown. */
export function findPianoFinish(id) {
  if (typeof id !== 'string') return null;
  return PIANO_FINISH_BY_ID[id] || null;
}

/**
 * Next piano model in cycle order (`'grand'` -> `'upright'` -> `'grand'`).
 * Unknown inputs fall back to the default model (`'grand'`).
 */
export function cyclePianoModel(id) {
  const idx = PIANO_MODELS.indexOf(id);
  if (idx === -1) return DEFAULT_PIANO_MODEL;
  return PIANO_MODELS[(idx + 1) % PIANO_MODELS.length];
}

/**
 * Pure proportion constants derived from `src/layout.js`.
 *
 * The Concert Grand outer rim and interior stay at or below `barClearanceY`
 * (`0.82 < 0.85`, where note bars glide at `y = 1.1 +/- 0.25`) while its open
 * S-curved lid rises on the bass-spine hinge (capped <= 15 to fit all camera
 * presets) with a treble prop stick and upright music desk. The Upright rises
 * into a full studio upper cabinet behind the nameboard, and note bars render
 * as a foreground overlay above both bodies in all five camera presets.
 */
export const PIANO_DIMS = Object.freeze({
  floorY: -8.5,
  barClearanceY: 0.82,
  pedalLaneClearX: -(BOARD_W / 2) - 1.6, // stays right of pedal lane at X_MIN - 2.2

  // Shared keyboard & keybed dimensions.
  boardW: BOARD_W,
  caseHalfW: BOARD_W / 2 + 1.4, // 27.4 (clears pedal lane at -28.2)
  caseW: BOARD_W + 2.8, // 54.8
  cheekW: 1.32,
  keyGap: WHITE_W * 0.06,
  whiteKeyW: WHITE_W * 0.94,
  whiteKeyLipH: 0.16,
  whiteKeyLipRecess: 0.15,
  whiteKeyH: WHITE_H,
  whiteKeyLen: WHITE_LEN,
  blackKeyBaseW: BLACK_W,
  blackKeyTopW: BLACK_W * 0.72,
  blackKeyBaseLen: BLACK_LEN,
  blackKeyTopLen: BLACK_LEN * 0.90,
  blackKeyH: BLACK_TOP,

  keyFrontZ: KEY_FRONT_Z,
  keyBackZ: KEY_BACK_Z,
  keybedTopY: -0.56,
  keybedBottomY: -1.72,
  keybedFrontZ: KEY_FRONT_Z + 0.44,
  keybedBackZ: KEY_BACK_Z - 1.05,
  keyslipZ: KEY_FRONT_Z + 0.26,
  keyslipTopY: -0.52,
  nameboardZ: KEY_BACK_Z - 0.56,
  nameboardTopY: 0.62,
  feltZ: KEY_BACK_Z - 0.05,
  feltY: 0.03,

  // Concert Grand proportions (open S-curved lid hinged along bass spine with
  // treble prop stick, exposed interior, and raised upright music desk).
  grand: Object.freeze({
    rimLeftX: -(BOARD_W / 2 + 1.4), // -27.4
    rimRightX: BOARD_W / 2 + 1.4, // +27.4
    rimFrontZ: KEY_BACK_Z - 0.4, // -3.6
    rimTailZ: -24.4,
    rimTrebleZ: -10.6,
    rimWallThickness: 1.05,
    rimBottomY: -1.72,
    rimTopY: 0.56,
    lidOverhang: 0.14,
    lidHingeX: -(BOARD_W / 2 + 1.4), // -27.4 (bass spine hinge axis)
    lidHingeY: 0.58,
    lidThickness: 0.20,
    lidOpenAngle: 0.314, // ~18.0 deg compressed open pose (fits y <= 15 across presets)
    lidSpanScale: 0.80, // matches Y-compressed case proportions while keeping a full-width wing
    lidMaxY: 15.0,
    propBaseX: 20.0,
    propBaseY: 0.38,
    propBaseZ: -12.57,
    propLidOrigX: 24.8,
    propTopZ: -10.2,
    musicDeskW: 30.0,
    musicDeskH: 2.6,
    musicDeskTilt: 0.24, // ~13.8 deg backward tilt
    musicDeskBaseY: 0.56,
    musicDeskFrontZ: KEY_BACK_Z - 1.04, // -4.24 (clears keys, felt, and nameboard labels)
    soundboardY: -0.52,
    harpY: -0.10,
    trebleStringY: 0.22,
    bassStringY: 0.31,
    legPositions: Object.freeze([
      Object.freeze([-23.2, -1.2]),
      Object.freeze([23.2, -1.2]),
      Object.freeze([-13.5, -20.2]),
    ]),
    lyreZ: -3.8,
    pedalBoxY: -7.55,
    pedalSpacing: 1.65,
    trebleStringCount: 54,
    bassStringCount: 24,
    tuningPinCount: 108,
    hammerCount: 88,
  }),

  // Upright Piano proportions (full studio upright silhouette with upper
  // paneled cabinet, music desk ledge, and overhanging beveled top lid).
  upright: Object.freeze({
    cabinetHalfW: BOARD_W / 2 + 1.35, // 27.35
    cabinetFrontZ: KEY_BACK_Z - 0.18, // -3.38 (lower case front)
    upperFrontZ: KEY_BACK_Z - 1.05, // -4.25 (upper case front behind nameboard)
    cabinetBackZ: -10.55,
    cabinetBottomY: -8.5,
    lowerTopY: 0.56,
    cabinetTopY: 5.45,
    lidTopY: 5.75,
    lidOverhang: 0.28,
    musicDeskY: 1.44,
    musicDeskW: 34.0,
    musicDeskFrontZ: KEY_BACK_Z - 0.30, // -3.50 (stays behind key backs)
    consoleLegX: BOARD_W / 2 - 0.6, // 25.4
    consoleLegZ: KEY_FRONT_Z - 1.15, // +2.05
    toeBlockFrontZ: KEY_FRONT_Z - 0.35,
    pedalZ: KEY_BACK_Z - 0.22,
    pedalY: -7.65,
    pedalSpacing: 1.65,
  }),

  // Live pedal animation constants.
  pedalPressAngle: 0.22,
  pedalDamping: 0.0005,
});

/**
 * Triangle and draw-call ceilings asserted by tests/piano.test.mjs.
 * `bodyDrawCalls` covers the swappable grand/upright body meshes; `totalDrawCalls`
 * includes the 88 individual keys, shared keybed/felt/nameboard, and octave labels.
 */
export const PIANO_BUDGETS = Object.freeze({
  grand: Object.freeze({
    maxBodyDrawCalls: 30,
    maxTotalDrawCalls: 135,
    maxTriangles: 45000,
    minBodyTriangles: 1500,
  }),
  upright: Object.freeze({
    maxBodyDrawCalls: 30,
    maxTotalDrawCalls: 135,
    maxTriangles: 25000,
    minBodyTriangles: 800,
  }),
});
