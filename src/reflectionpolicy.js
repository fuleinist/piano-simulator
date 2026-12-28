// Pure Node-testable policy for glossy fallboard & open-lid reflections (#158).
// Zero Three.js or DOM imports so Node unit tests run directly.

/**
 * Lacquer eligibility thresholds: glossy piano lacquer (`body` ebony, `nameboard`,
 * `grand:fallboard`, `grand:lid`) passes while satin ebony black keys (`roughness: 0.48`,
 * `clearcoat: 0.0`) and matte felt (`roughness: 0.95`) are strictly masked to 0.
 */
export const REFLECTION_LACQUER_THRESHOLDS = Object.freeze({
  maxRoughness: 0.30,
  minClearcoat: 0.70,
});

/**
 * Return a calibrated reflection mask weight in [0, 1] for a material specification.
 * Non-lacquer / satin / matte materials strictly return 0 so black-key contrast
 * in `top` view is never degraded.
 */
export function materialReflectionMask({ roughness = 1, clearcoat = 0 } = {}) {
  const r = Number(roughness);
  const c = Number(clearcoat);
  if (!Number.isFinite(r) || !Number.isFinite(c)) return 0;
  if (r > REFLECTION_LACQUER_THRESHOLDS.maxRoughness || c < REFLECTION_LACQUER_THRESHOLDS.minClearcoat) {
    return 0;
  }
  const glossFactor = 1 - (r / REFLECTION_LACQUER_THRESHOLDS.maxRoughness) * 0.35;
  const coatFactor = Math.min(1, c);
  return Math.max(0, Math.min(1, Number((glossFactor * coatFactor).toFixed(4))));
}

/**
 * Resolve reflection mode and parameters by backend, quality tier, and URL overrides.
 * - WebGPU Tier 0: half-resolution `SSRNode` raymarching masked to glossy lacquer.
 * - WebGPU Tier 1 or WebGL 2 (Tier 0/1): lightweight low-res planar fallboard mirror fallback.
 * - Tier 2 or `?reflections=0`: disabled (`mode: 'off'`).
 */
export function reflectionConfigForTier({ backend = 'unknown', tier = 0, search = '' } = {}) {
  const idx = Math.max(0, Math.min(2, tier | 0));
  const params = new URLSearchParams(typeof search === 'string' ? search : '');
  const override = (params.get('reflections') || params.get('ssr') || '').toLowerCase();

  if (override === '0' || override === 'off' || override === 'false' || idx >= 2) {
    return Object.freeze({ mode: 'off', resolutionScale: 0, opacity: 0 });
  }

  if (backend === 'webgpu' && idx === 0 && override !== 'planar') {
    return Object.freeze({
      mode: 'ssr',
      resolutionScale: 0.5,
      maxDistance: 18,
      thickness: 0.25,
      opacity: 0.48,
      maxSteps: 24,
    });
  }

  return Object.freeze({
    mode: 'planar',
    resolutionScale: 0.25,
    opacity: 0.32,
  });
}

/**
 * Compute world-space planar mirror placement for the glossy fallboard / nameboard
 * so Tier-1 / WebGL 2 planar reflections align with the keyboard and never obscure keys.
 */
export function fallboardPlanarSpec({
  boardW = 52,
  nameboardTopY = 2.6,
  fallboardTopY = 6.2,
  keyBackZ = -4.2,
} = {}) {
  const height = Math.max(1.0, fallboardTopY - nameboardTopY);
  const midY = nameboardTopY + height * 0.5;
  return Object.freeze({
    normal: Object.freeze([0, 0, 1]),
    point: Object.freeze([0, midY, keyBackZ - 0.98]),
    width: Math.max(1.0, boardW),
    height,
    opacity: 0.32,
  });
}
