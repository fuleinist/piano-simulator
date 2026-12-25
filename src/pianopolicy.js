// Piano models, finishes, colour normalisation, opacity policy, and pure geometry proportions.
// Pure module: no three.js and no DOM imports, so Node tests run it directly.
// Units match src/layout.js: 1 unit = 1 white key width (~23.5 mm).

import {
  BOARD_W, WHITE_W, WHITE_LEN, WHITE_H, BLACK_W, BLACK_LEN, BLACK_TOP,
  KEY_FRONT_Z, KEY_BACK_Z,
} from './layout.js';
import { PLATE_Y } from './backdroppolicy.js';

/** Available 3D piano body models in cycle order (`'keys'` hides the body and renders only the keyboard). */
export const PIANO_MODELS = Object.freeze(['grand', 'upright', 'keys']);

/** Display labels for the model toggle buttons. */
export const PIANO_MODEL_LABELS = Object.freeze({
  grand: 'Grand',
  upright: 'Upright',
  keys: 'Keys',
});

export const DEFAULT_PIANO_MODEL = 'grand';
export const DEFAULT_PIANO_FINISH = 'ebony';

/** Opacity bounds and default for 3D piano and hand models. */
export const DEFAULT_MODEL_OPACITY = 1;
export const MIN_MODEL_OPACITY = 0;
export const MAX_MODEL_OPACITY = 1;

/**
 * Clamp a numeric opacity input into `[0, 1]`, falling back when non-finite.
 * Accepts numbers or numeric strings (such as range input values).
 */
export function clampOpacity(value, fallback = DEFAULT_MODEL_OPACITY) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_MODEL_OPACITY, Math.max(MIN_MODEL_OPACITY, n));
}

/** Format a `[0, 1]` opacity value as a whole-number percentage label (e.g. `"75%"`). */
export function formatOpacityPercent(opacity) {
  return `${Math.round(clampOpacity(opacity, DEFAULT_MODEL_OPACITY) * 100)}%`;
}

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

/** True when `id` is a supported piano model id (`'grand'`, `'upright'`, or `'keys'`). */
export function isValidPianoModel(id) {
  return PIANO_MODELS.includes(id);
}

/** Look up a curated finish preset by id, or return `null` when unknown. */
export function findPianoFinish(id) {
  if (typeof id !== 'string') return null;
  return PIANO_FINISH_BY_ID[id] || null;
}

/**
 * Next piano model in cycle order (`'grand'` -> `'upright'` -> `'keys'` -> `'grand'`).
 * Unknown inputs fall back to the default model (`'grand'`).
 */
export function cyclePianoModel(id) {
  const idx = PIANO_MODELS.indexOf(id);
  if (idx === -1) return DEFAULT_PIANO_MODEL;
  return PIANO_MODELS[(idx + 1) % PIANO_MODELS.length];
}

/**
 * Pure proportion constants derived from `src/layout.js` (1 u = 23.5 mm).
 *
 * Key tops sit at y = 0 and rest 31.0 u (~728.5 mm) above `floorY = PLATE_Y`.
 * The Concert Grand matches Yamaha C3X-class proportions (~1490 mm wide,
 * ~1860 mm deep, ~1010 mm closed height, ~1830 mm open-lid height) and the
 * Studio Upright matches Yamaha U1-class proportions (~1530 mm wide, ~620 mm
 * deep, ~1235 mm tall) with an open upper action bay exposing its internal
 * hammers, rest rail, harp struts, and strings.
 */
export const PIANO_DIMS = Object.freeze({
  floorY: PLATE_Y, // -31.0 u (~728.5 mm below key tops at y = 0)
  pedalLaneClearX: -(BOARD_W / 2) - 7.0, // -33.0: clears widened case, right of pedal lane at -34.2

  // Shared keyboard & keybed dimensions (1 u = 23.5 mm).
  boardW: BOARD_W,
  caseHalfW: BOARD_W / 2 + 5.7, // 31.7 (caseW = 63.4 u = 1490 mm)
  caseW: BOARD_W + 11.4, // 63.4
  keyblockW: 3.5, // ~82 mm inner cheek block beside A0 and C8
  cheekW: 2.2, // ~52 mm outer sculpted cheek arm (keyblockW + cheekW = 5.7)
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
  keybedBottomY: -5.66, // 5.10 u (~120 mm) realistic keybed thickness
  keybedFrontZ: KEY_FRONT_Z + 1.0, // +4.2
  keybedBackZ: KEY_BACK_Z - 2.6, // -5.8
  keyslipZ: KEY_FRONT_Z + 0.56, // +3.76
  keyslipTopY: -0.52,
  nameboardZ: KEY_BACK_Z - 0.56, // -3.76
  nameboardTopY: 0.90,
  feltZ: KEY_BACK_Z - 0.05,
  feltY: 0.03,

  // Concert Grand proportions (Yamaha C3X-class: ~1490 W x 1860 D x 1830 open H mm).
  grand: Object.freeze({
    rimLeftX: -(BOARD_W / 2 + 5.7), // -31.7
    rimRightX: BOARD_W / 2 + 5.7, // +31.7
    rimFrontZ: KEY_BACK_Z - 1.3, // -4.5
    rimTailZ: -74.5, // keybedFrontZ (+4.2) to tail (-74.5) = 78.7 u (~1850-1860 mm)
    rimTrebleZ: -25.0,
    rimWallThickness: 1.6, // ~38 mm bentwood rim wall
    rimBottomY: -5.66,
    rimTopY: 10.2, // ~968 mm above floor (closed lid top ~1003 mm)
    fallboardTopY: 7.6, // ~179 mm open curved fallboard behind keys
    lidOverhang: 0.25,
    lidFrontZ: -12.5, // front flap folds back on lid leaving action cavity unobstructed
    lidHingeX: -(BOARD_W / 2 + 5.7), // -31.7 (bass spine hinge axis)
    lidHingeY: 10.35,
    lidThickness: 1.45, // ~34 mm lid thickness
    lidOpenAngle: 0.57, // ~32.7 deg realistic concert-open lid pose (~1830 mm above floor)
    lidSpanScale: 1.0, // full 1:1 grand lid width
    lidMaxY: 48.0, // ~1856 mm ceiling (actual tip ~46.7 u = 1826 mm above floor)
    propBaseX: 27.2,
    propBaseY: 8.6,
    propBaseZ: -27.0,
    propLidOrigX: 25.8,
    propTopZ: -24.5,
    soundboardY: 3.6,
    harpY: 5.8,
    trebleStringY: 6.55,
    bassStringY: 6.95,
    hammerPivotY: 5.93,
    hammerPivotZ: -13.5,
    legPositions: Object.freeze([
      Object.freeze([-25.5, -5.5]),
      Object.freeze([25.5, -5.5]),
      Object.freeze([-14.5, -64.0]),
    ]),
    lyreZ: -11.5,
    pedalBoxY: -28.9, // sits cleanly above floorY = -31.0
    pedalSpacing: 2.65, // ~62 mm centre-to-centre
    trebleStringCount: 180,
    bassStringCount: 48,
    tuningPinCount: 228,
    hammerCount: 88,
  }),

  // Studio Upright proportions (Yamaha U1-class: ~1530 W x 620 D x 1234 H mm)
  // with an open upper action bay exposing internal hammers, rest rail, harp, and strings.
  upright: Object.freeze({
    cabinetHalfW: BOARD_W / 2 + 5.7, // 31.7 (63.4 u body; 65.1 u = 1530 mm with lid overhang)
    cabinetFrontZ: KEY_BACK_Z - 1.4, // -4.6 (lower case front recessed under keybed)
    upperFrontZ: KEY_BACK_Z - 3.1, // -6.3 (upper case front behind fallboard)
    cabinetBackZ: -21.8, // keybedFrontZ (+4.2) to rear lid edge (-22.2) = 26.4 u (~620 mm)
    cabinetBottomY: PLATE_Y,
    lowerTopY: 0.56,
    cabinetTopY: 20.0, // 51.0 u (~1199 mm) above floor
    lidTopY: 21.5, // 52.5 u (~1234 mm) above floor
    lidOverhang: 0.85, // ~20 mm side/front lid overhang
    musicDeskY: 6.4, // ~150 mm above key tops
    musicDeskW: 40.0, // ~940 mm wide studio music ledge
    musicDeskFrontZ: KEY_BACK_Z - 0.55, // -3.75 (strictly behind KEY_BACK_Z, projects cleanly from fallboard)
    consoleLegX: 29.8,
    consoleLegZ: KEY_FRONT_Z - 0.6, // +2.6
    toeBlockFrontZ: KEY_FRONT_Z + 0.8, // +4.0
    pedalZ: KEY_BACK_Z - 1.5, // -4.7
    pedalY: -28.6, // ~56 mm above floorY = -31.0
    pedalSpacing: 2.65, // ~62 mm centre-to-centre
    // Exposed upper action bay interior coordinates.
    openFront: true,
    bayBottomY: 6.4,
    bayTopY: 18.2,
    soundboardZ: -19.6,
    harpZ: -18.2,
    trebleStringZ: -15.8,
    bassStringZ: -15.2,
    hammerPivotY: 10.6,
    hammerPivotZ: -13.94,
    hammerRailY: 11.9,
    hammerRailZ: -12.90,
    trebleStringCount: 168,
    bassStringCount: 44,
    tuningPinCount: 184,
    hammerCount: 88,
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
    maxBodyDrawCalls: 36,
    maxTotalDrawCalls: 142,
    maxTriangles: 36000,
    minBodyTriangles: 1500,
  }),
  keys: Object.freeze({
    maxBodyDrawCalls: 0,
    maxTotalDrawCalls: 98,
    maxTriangles: 14000,
    minBodyTriangles: 0,
  }),
});
