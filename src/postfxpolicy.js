// Pure Node-testable policy for tiered PostFx (selective MRT bloom + WebGPU MRT GTAO + SMAA).
// Zero Three.js or DOM imports so Node unit tests run directly.

/** Resolution scale for the selective MRT emissive pass per quality tier (0..2). */
export const BLOOM_RESOLUTION_SCALES = Object.freeze([0.5, 0.35, 0.25]);

/** Half-/reduced-resolution GTAO contact-occlusion parameters per quality tier (0..2). */
export const GTAO_TIER_CONFIG = Object.freeze([
  Object.freeze({
    enabled: true,
    resolutionScale: 0.5,
    radius: 0.9,
    thickness: 0.9,
    samples: 12,
    distanceExponent: 1.4,
    scale: 1.0,
  }),
  Object.freeze({
    enabled: true,
    resolutionScale: 0.35,
    radius: 0.7,
    thickness: 0.8,
    samples: 8,
    distanceExponent: 1.4,
    scale: 0.8,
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
 * Resolve post-process anti-aliasing mode for the active backend, quality tier,
 * and optional URL query override (`?aa=0|off|none|smaa`).
 * - WebGPU Tier 0/1: `'smaa'` to smooth thin key gaps, music-stand rails, and specular edges.
 * - WebGPU Tier 2 & WebGL 2: `'none'` to preserve the zero-overhead direct path.
 */
export function aaModeForTier({ backend = 'unknown', tier = 0, search = '' } = {}) {
  const idx = clampTier(tier);
  const params = new URLSearchParams(typeof search === 'string' ? search : '');
  const postfxParam = (params.get('postfx') || '').toLowerCase();
  if (postfxParam === '0' || postfxParam === 'off' || postfxParam === 'false') return 'none';

  const isWebGPU = backend === 'webgpu';
  const aaParam = (params.get('aa') || '').toLowerCase();
  if (aaParam === '0' || aaParam === 'off' || aaParam === 'none' || aaParam === 'false') return 'none';
  if (aaParam === 'smaa' || aaParam === '1' || aaParam === 'on' || aaParam === 'true') {
    return isWebGPU ? 'smaa' : 'none';
  }
  return isWebGPU && idx <= 1 ? 'smaa' : 'none';
}

/**
 * Resolve default tiered PostFx effects for the active renderer backend, quality tier,
 * and optional URL query string (`?postfx=0|off`, `?gtao=0|1`, `?bloom=0|1`, `?aa=0|smaa`).
 *
 * - WebGPU Tier 0/1: enables half-/reduced-res GTAO contact occlusion, selective MRT bloom, and SMAA by default.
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
    return { bloom: false, gtao: false, smaa: false, aa: 'none', tier: idx, bloomScale, gtaoConfig: gtaoCfg };
  }

  const isWebGPU = backend === 'webgpu';
  let gtao = isWebGPU && gtaoCfg.enabled;
  let bloom = isWebGPU && idx <= 1;

  if (gtaoParam === '0' || gtaoParam === 'off' || gtaoParam === 'false') gtao = false;
  else if (gtaoParam === '1' || gtaoParam === 'on' || gtaoParam === 'true') gtao = isWebGPU;

  if (bloomParam === '0' || bloomParam === 'off' || bloomParam === 'false') bloom = false;
  else if (bloomParam === '1' || bloomParam === 'on' || bloomParam === 'true') bloom = true;

  const aa = aaModeForTier({ backend, tier: idx, search });
  return {
    bloom,
    gtao,
    smaa: aa === 'smaa',
    aa,
    tier: idx,
    bloomScale,
    gtaoConfig: gtaoCfg,
  };
}
