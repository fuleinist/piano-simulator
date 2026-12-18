// Pure Buy Me a Coffee CTA policy, palette, and animated inline SVG builders.
// Zero DOM, zero Three.js, and zero external font/image CDN dependencies so
// Node unit tests can import and verify every markup and security invariant
// directly under `node --test`.

export const SUPPORT_HOST = 'buymeacoffee.com';
export const SUPPORT_HANDLE = 'husixuwibo';
export const SUPPORT_URL = `https://${SUPPORT_HOST}/${SUPPORT_HANDLE}`;
export const SUPPORT_BRAND_LABEL = 'Buy me a coffee';

export const SUPPORT_PALETTE = Object.freeze({
  bg: '#FFDD00',
  bgHover: '#FFE63B',
  ink: '#0D0C22',
  cupFill: '#FFFFFF',
  steam: '#0D0C22',
  sheen: '#FFFFFF',
});

/** True only for an HTTPS Buy Me a Coffee creator URL. */
export function isSafeSupportUrl(url) {
  if (typeof url !== 'string') return false;
  return new RegExp(`^https://${SUPPORT_HOST.replace('.', '\\.')}/[a-zA-Z0-9._-]+/?$`).test(url.trim());
}

/** Standard accessible external-link attributes for the Buy Me a Coffee CTA. */
export function supportLinkAttrs(ariaLabel = SUPPORT_BRAND_LABEL) {
  const label = String(ariaLabel || SUPPORT_BRAND_LABEL).trim() || SUPPORT_BRAND_LABEL;
  return Object.freeze({
    href: SUPPORT_URL,
    target: '_blank',
    rel: 'noopener noreferrer',
    'aria-label': label,
    title: label,
  });
}

function sanitiseIdPrefix(prefix) {
  const cleaned = String(prefix || 'bmc').replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned || 'bmc';
}

/**
 * Hand-drawn takeaway coffee cup matching the iconic Buy Me a Coffee emblem:
 * domed open-swirl lid, overhanging rim, tapered cup body with subtle left
 * shoulder gap, inset white coffee fill with seamless undulating wave, and
 * three gently rising aromatic steam wisps.
 */
export function buildCoffeeCupMarkup({ idPrefix = 'bmc', offsetX = 0, offsetY = 0 } = {}) {
  const p = sanitiseIdPrefix(idPrefix);
  const clipId = `${p}-cup-clip`;
  const tx = Number(offsetX) || 0;
  const ty = Number(offsetY) || 0;
  const ink = SUPPORT_PALETTE.ink;
  const fill = SUPPORT_PALETTE.cupFill;

  return [
    `<g class="bmc-cup-wrap" transform="translate(${tx}, ${ty})">`,
    `  <defs>`,
    `    <clipPath id="${clipId}">`,
    `      <path d="M 31.2 32.0 L 33.4 51.0 C 33.7 53.0 35.0 54.0 37.2 54.1 L 42.8 54.1 C 45.0 54.0 46.3 53.0 46.6 51.0 L 48.8 32.0 Z" />`,
    `    </clipPath>`,
    `  </defs>`,
    `  <g class="bmc-steam-group" fill="none" stroke="${ink}" stroke-width="1.8" stroke-linecap="round">`,
    `    <path class="bmc-steam bmc-steam-1" d="M 34.0 11.8 C 32.2 9.2 35.8 7.0 34.0 4.2" />`,
    `    <path class="bmc-steam bmc-steam-2" d="M 40.0 10.8 C 38.0 8.0 42.0 5.8 40.0 2.8" />`,
    `    <path class="bmc-steam bmc-steam-3" d="M 46.0 11.8 C 44.2 9.2 47.8 7.0 46.0 4.2" />`,
    `  </g>`,
    `  <g class="bmc-cup-body">`,
    `    <g clip-path="url(#${clipId})">`,
    `      <path class="bmc-liquid-wave" fill="${fill}" d="M 24 35.6 Q 30 38.0 36 35.6 T 48 35.6 T 60 35.6 T 72 35.6 L 72 58 L 24 58 Z" />`,
    `    </g>`,
    `    <path fill="none" stroke="${ink}" stroke-width="3.1" stroke-linecap="round" stroke-linejoin="round" d="M 28.8 32.2 L 31.4 51.8 C 31.8 54.8 33.8 56.2 37.0 56.4 L 43.0 56.4 C 46.2 56.2 48.2 54.8 48.6 51.8 L 51.4 29.2" />`,
    `    <path fill="none" stroke="${ink}" stroke-width="3.1" stroke-linecap="round" stroke-linejoin="round" d="M 27.6 21.8 C 25.2 22.3 24.5 24.8 25.2 26.8 C 25.8 28.2 27.2 28.6 30.0 28.9 C 36.0 29.5 44.0 29.5 50.0 28.9 C 52.8 28.6 54.2 28.2 54.8 26.8 C 55.5 24.8 54.8 22.3 52.4 21.8 C 46.8 23.2 33.2 23.2 27.6 21.8 Z" />`,
    `    <path fill="none" stroke="${ink}" stroke-width="3.1" stroke-linecap="round" stroke-linejoin="round" d="M 46.6 18.6 C 42.6 19.6 33.8 19.3 29.5 17.8 C 27.5 17.1 28.0 15.6 30.5 15.0 C 35.0 14.0 45.4 14.2 49.4 15.8 C 51.2 16.5 51.8 18.2 52.2 21.8" />`,
    `  </g>`,
    `</g>`,
  ].join('\n');
}

/**
 * Hand-lettered calligraphic SVG stroke paths for "Buy me a coffee", matching
 * the rounded cursive rhythm and ink weight of the reference logo with zero
 * external webfont downloads.
 */
function buildWordmarkMarkup() {
  const ink = SUPPORT_PALETTE.ink;
  return [
    `<g class="bmc-wordmark" fill="none" stroke="${ink}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round">`,
    `  <!-- B -->`,
    `  <path d="M 76.5 25.5 L 74.0 44.0" />`,
    `  <path d="M 76.2 27.2 C 81.5 25.2 86.5 26.8 85.8 30.8 C 85.2 33.8 81.5 35.0 75.5 35.2 C 82.8 34.8 88.2 36.8 87.2 40.8 C 86.2 44.2 80.5 45.2 74.2 44.0" />`,
    `  <!-- u -->`,
    `  <path d="M 91.5 33.5 L 89.8 41.2 C 89.3 43.8 91.8 44.8 94.5 43.0 C 96.4 41.7 97.8 38.8 99.0 33.5 L 97.6 41.8 C 97.3 43.8 99.2 44.4 101.5 42.2" />`,
    `  <!-- y -->`,
    `  <path d="M 103.5 33.8 L 101.8 41.0 C 101.3 43.6 103.8 44.6 106.5 42.6 C 108.4 41.2 109.8 38.5 111.0 33.8 L 108.5 49.5 C 107.8 53.8 104.2 55.2 102.8 53.0 C 101.6 51.0 104.2 47.0 113.5 41.0" />`,
    `  <!-- m -->`,
    `  <path d="M 122.0 34.0 L 120.5 44.0 M 121.4 37.8 C 123.5 33.5 127.8 32.8 128.4 36.2 L 127.2 44.0 M 128.2 37.8 C 130.4 33.5 134.8 32.8 135.4 36.2 L 134.2 41.6 C 133.9 43.8 136.0 44.6 138.8 42.4" />`,
    `  <!-- e -->`,
    `  <path d="M 140.2 39.6 C 144.5 39.2 148.2 36.8 147.8 34.2 C 147.4 32.4 144.6 32.6 142.4 35.0 C 140.0 37.8 139.8 42.4 142.6 43.8 C 145.4 45.0 148.5 43.2 150.4 40.4" />`,
    `  <!-- a -->`,
    `  <path d="M 167.2 35.2 C 165.4 32.6 161.4 33.0 159.4 36.6 C 157.6 39.8 158.4 43.8 161.4 44.2 C 164.0 44.5 166.2 41.5 167.6 34.2 L 166.2 41.8 C 165.8 43.8 167.8 44.5 170.2 42.2" />`,
    `  <!-- c -->`,
    `  <path d="M 186.6 35.4 C 185.6 32.8 182.0 32.8 179.8 36.2 C 177.8 39.4 178.4 43.6 181.6 44.2 C 184.4 44.6 186.8 43.0 188.6 40.4" />`,
    `  <!-- o -->`,
    `  <path d="M 195.8 33.6 C 192.4 33.2 189.6 36.6 189.4 40.2 C 189.2 43.6 191.8 44.8 194.8 43.8 C 198.0 42.6 199.6 38.8 198.6 35.6 C 198.0 33.8 196.6 33.6 195.8 33.6 M 198.2 37.8 C 199.4 38.6 201.0 38.4 202.2 37.4" />`,
    `  <!-- ff -->`,
    `  <path d="M 207.8 25.0 C 206.0 23.8 204.6 25.6 204.2 30.0 L 202.2 49.0 C 201.8 53.0 203.6 54.4 205.4 52.8 C 206.8 51.4 207.0 48.2 205.2 45.8" />`,
    `  <path d="M 217.8 25.0 C 216.0 23.8 214.6 25.6 214.2 30.0 L 212.2 49.0 C 211.8 53.0 213.6 54.4 215.4 52.8 C 216.8 51.4 217.0 48.2 215.2 45.8" />`,
    `  <path d="M 201.0 36.4 Q 210.5 35.2 220.4 36.0" />`,
    `  <!-- e -->`,
    `  <path d="M 222.8 39.6 C 227.0 39.2 230.6 36.8 230.2 34.2 C 229.8 32.4 227.0 32.6 224.8 35.0 C 222.4 37.8 222.2 42.4 225.0 43.8 C 227.8 45.0 230.8 43.2 232.8 40.4" />`,
    `  <!-- e -->`,
    `  <path d="M 235.2 39.6 C 239.4 39.2 243.0 36.8 242.6 34.2 C 242.2 32.4 239.4 32.6 237.2 35.0 C 234.8 37.8 234.6 42.4 237.4 43.8 C 240.2 45.0 243.2 43.2 245.4 40.2" />`,
    `</g>`,
  ].join('\n');
}

/**
 * Full yellow rounded-pill animated Buy Me a Coffee SVG logo CTA matching the
 * attached badge (`#FFDD00` pill, animated `#0D0C22`/`#FFFFFF` takeaway cup,
 * calligraphic "Buy me a coffee" wordmark, and periodic diagonal sheen).
 */
export function buildBuyMeACoffeeLogoSvg({ idPrefix = 'bmc' } = {}) {
  const p = sanitiseIdPrefix(idPrefix);
  const pillClipId = `${p}-pill-clip`;
  const sheenGradId = `${p}-sheen-grad`;
  return [
    `<svg class="bmc-svg bmc-svg-full" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 270 70" role="img" aria-hidden="true" focusable="false">`,
    `  <defs>`,
    `    <clipPath id="${pillClipId}">`,
    `      <rect x="0" y="0" width="270" height="70" rx="16" ry="16" />`,
    `    </clipPath>`,
    `    <linearGradient id="${sheenGradId}" x1="0%" y1="0%" x2="100%" y2="0%">`,
    `      <stop offset="0%" stop-color="${SUPPORT_PALETTE.sheen}" stop-opacity="0" />`,
    `      <stop offset="50%" stop-color="${SUPPORT_PALETTE.sheen}" stop-opacity="0.34" />`,
    `      <stop offset="100%" stop-color="${SUPPORT_PALETTE.sheen}" stop-opacity="0" />`,
    `    </linearGradient>`,
    `  </defs>`,
    `  <g clip-path="url(#${pillClipId})">`,
    `    <rect class="bmc-pill-bg" x="0" y="0" width="270" height="70" rx="16" ry="16" fill="${SUPPORT_PALETTE.bg}" />`,
    `    <rect class="bmc-sheen" x="-80" y="-12" width="64" height="94" fill="url(#${sheenGradId})" transform="skewX(-20)" />`,
    `  </g>`,
    buildCoffeeCupMarkup({ idPrefix: p, offsetX: 0, offsetY: 0 }),
    buildWordmarkMarkup(),
    `</svg>`,
  ].join('\n');
}

/**
 * Compact square yellow rounded animated coffee-cup icon badge for tight tablet
 * header widths (`721px..1019px`) where the full pill would crowd the top bar.
 */
export function buildBuyMeACoffeeIconSvg({ idPrefix = 'bmc-icon' } = {}) {
  const p = sanitiseIdPrefix(idPrefix);
  const pillClipId = `${p}-pill-clip`;
  return [
    `<svg class="bmc-svg bmc-svg-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 70 70" role="img" aria-hidden="true" focusable="false">`,
    `  <defs>`,
    `    <clipPath id="${pillClipId}">`,
    `      <rect x="0" y="0" width="70" height="70" rx="16" ry="16" />`,
    `    </clipPath>`,
    `  </defs>`,
    `  <g clip-path="url(#${pillClipId})">`,
    `    <rect class="bmc-pill-bg" x="0" y="0" width="70" height="70" rx="16" ry="16" fill="${SUPPORT_PALETTE.bg}" />`,
    `  </g>`,
    buildCoffeeCupMarkup({ idPrefix: p, offsetX: -5, offsetY: 0 }),
    `</svg>`,
  ].join('\n');
}
