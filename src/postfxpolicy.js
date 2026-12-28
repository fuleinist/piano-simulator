// Pure Node-testable policy for tiered PostFx (selective MRT bloom + WebGPU MRT GTAO).
// Zero Three.js or DOM imports so Node unit tests run directly.

/** Resolution scale for the selective MRT emissive pass per quality tier (0..2). */
export const BLOOM_RESOLUTION_SCALES = Object.freeze([0.5, 0.35, 0.25]);

/** Half-/reduced-resolution GTAO contact-occlusion parameters per quality tier (0..2). */
export const GTAO_TIER_CONFIG = Object.freeze([
  Object.freeze({
    enabled: true,
    resolutionScale: 0.5,
    radius: 0.32,
    thickness: 0.65,
    samples: 8,
    distanceExponent: 1.4,
    scale: 0.72,
  }),
  Object.freeze({
    enabled: true,
    resolutionScale: 0.35,
    radius: 0.28,
    thickness: 0.60,
    samples: 6,
    distanceExponent: 1.4,
    scale: 0.62,
  }),
  Object.freeze({
    enabled: false,
    resolutionScale: 0.25,
    radius: 0.25,
    thickness: 0.50,
    samples: 4,
    distanceExponent: 1.4,
    scale: 0.50,
  }),
]);

export function clampTier(tier) {
  return Math.max(0, Math.min(BLOOM_RESOLUTION_SCALES.length - 1, tier | 0));
}

export function gtaoConfigForTier(tier) {
  return GTAO_TIER_CONFIG[clampTier(tier)];
}

/**
 * Resolve default tiered PostFx effects for the active renderer backend, quality tier,
 * and optional URL query string (`?postfx=0|off`, `?gtao=0|1`, `?bloom=0|1`).
 *
 * - WebGPU Tier 0/1: enables half-/reduced-res GTAO contact occlusion and selective MRT bloom by default.
 * - WebGPU Tier 2 & WebGL 2: stays on the zero-overhead direct render path by default unless explicitly overridden.
 */
export function resolvePostFxPolicy({ backend = 'unknown', tier = 0, search = '' } = {}) {
  const idx = clampTier(tier);
  const params = new URLSearchParams(typeof search === 'string' ? search : '');
  const postfxParam = (params.get('postfx') || '').toLowerCase();
  const bloomParam = (params.get('bloom') || '').toLowerCase();
  const gtaoParam = (params.get('gtao') || '').toLowerCase();

  const gtaoCfg = GTAO_TIER_CONFIG[idx];
  const bloomScale = BLOOM_RESOLUTION_SCALES[idx];

  if (postfxParam === '0' || postfxParam === 'off' || postfxParam === 'false') {
    return { bloom: false, gtao: false, tier: idx, bloomScale, gtaoConfig: gtaoCfg };
  }

  const isWebGPU = backend === 'webgpu';
  let gtao = isWebGPU && gtaoCfg.enabled;
  let bloom = isWebGPU && idx <= 1;

  if (gtaoParam === '0' || gtaoParam === 'off' || gtaoParam === 'false') gtao = false;
  else if (gtaoParam === '1' || gtaoParam === 'on' || gtaoParam === 'true') gtao = isWebGPU;

  if (bloomParam === '0' || bloomParam === 'off' || bloomParam === 'false') bloom = false;
  else if (bloomParam === '1' || bloomParam === 'on' || bloomParam === 'true') bloom = true;

  return {
    bloom,
    gtao,
    tier: idx,
    bloomScale,
    gtaoConfig: gtaoCfg,
  };
}
