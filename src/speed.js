// The speed knob. Pure module: no three.js and no Tone.js, so a Node test can
// check the mapping that the transport and the player share.
//
// The knob is a range input with 1.00x at the centre of its travel. A linear
// track cannot do that: the ends are 0.10x and 2.00x, so a linear scale puts
// 1.00x at 47% of the track, and a log scale puts it at 76%. Each half of the
// knob therefore has its own curve, and 1.00x sits at the exact centre: the
// left half runs from 0.10x to 1.00x, the right half from 1.00x to 2.00x.
// Both halves are logarithmic, so a small step changes the tempo by a small
// fraction of its value at any point of the travel.

export const SPEED_MIN = 0.1;
export const SPEED_MAX = 2;
export const KNOB_MIN = -100;
export const KNOB_MAX = 100;

/** A speed the player can run at. A value of zero or less cannot slow the clock. */
export function clampSpeed(speed) {
  const s = Number(speed);
  if (!(s > 0)) return 1;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, s));
}

/** The speed that a knob value selects. A value of 0 selects 1.00x. */
export function knobToSpeed(value) {
  const v = Math.min(KNOB_MAX, Math.max(KNOB_MIN, Number(value) || 0));
  if (v >= 0) return SPEED_MAX ** (v / KNOB_MAX);
  return SPEED_MIN ** (v / KNOB_MIN);
}

/** The knob value that selects a speed. It inverts knobToSpeed. */
export function speedToKnob(speed) {
  const s = clampSpeed(speed);
  if (s >= 1) return KNOB_MAX * (Math.log(s) / Math.log(SPEED_MAX));
  return KNOB_MIN * (Math.log(s) / Math.log(SPEED_MIN));
}

/** The label text of a speed, as the transport shows it. */
export function formatSpeed(speed) {
  return `${clampSpeed(speed).toFixed(2)}×`;
}