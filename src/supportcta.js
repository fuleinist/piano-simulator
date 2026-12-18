// Animated Buy Me a Coffee SVG Logo CTA controller.
//
// Mounts two synchronized, accessible CTAs linking to the creator's Buy Me a
// Coffee page without altering index.html's mobile 6-column topbar grid or
// blocking canvas video recordings:
// - Desktop top bar (`#bmcTopLink` in `#topbar .top-right`): full yellow
//   animated SVG pill on wide viewports (>= 1020px), compact animated cup badge
//   on medium widths (721px..1019px), and hidden at <= 720px.
// - Side panel / mobile Controls sheet (`#supportSection` / `#bmcPanelLink` in
//   `#side`): full-width animated SVG pill reachable on every screen size with
//   44px touch targets on coarse pointers.

import {
  SUPPORT_BRAND_LABEL, SUPPORT_PALETTE,
  buildBuyMeACoffeeIconSvg, buildBuyMeACoffeeLogoSvg, supportLinkAttrs,
} from './supportpolicy.js';

const STYLE_ID = 'support-cta-styles';

/** Scoped CSS for the Buy Me a Coffee SVG CTA animations and responsive layout. */
export function buildSupportStyles() {
  return [
    '.bmc-cta {',
    '  display: inline-flex; align-items: center; justify-content: center;',
    '  text-decoration: none; border-radius: 10px; flex: none; cursor: pointer;',
    '  line-height: 0; user-select: none; -webkit-tap-highlight-color: transparent;',
    '  transition: transform 0.18s cubic-bezier(0.22, 1, 0.36, 1), filter 0.18s ease, box-shadow 0.2s ease;',
    '  box-shadow: 0 2px 10px rgba(255, 221, 0, 0.18);',
    '}',
    '.bmc-cta:hover {',
    '  transform: translateY(-1px) scale(1.025);',
    '  box-shadow: 0 6px 18px rgba(255, 221, 0, 0.34);',
    '}',
    '.bmc-cta:hover .bmc-pill-bg { fill: ' + SUPPORT_PALETTE.bgHover + '; }',
    '.bmc-cta:active { transform: translateY(0) scale(0.985); }',
    '.bmc-cta:focus-visible { outline: 2px solid ' + SUPPORT_PALETTE.bg + '; outline-offset: 2px; }',
    '.bmc-cta-top { height: 34px; }',
    '.bmc-cta-top .bmc-svg-full { height: 34px; width: auto; display: block; }',
    '.bmc-cta-top .bmc-svg-icon { height: 34px; width: 34px; display: none; }',
    '.bmc-cta-panel { width: 100%; border-radius: 12px; }',
    '.bmc-cta-panel .bmc-svg-full { width: 100%; height: auto; display: block; }',
    '.support-section .support-caption { margin: 7px 0 0; }',
    /* Continuous liquid ripple inside the coffee cup (seamless 24-unit loop) */
    '.bmc-cta .bmc-liquid-wave { animation: bmcWave 2.6s linear infinite; }',
    /* Rising aromatic steam wisps above the cup lid */
    '.bmc-cta .bmc-steam {',
    '  opacity: 0;',
    '  transform-box: fill-box; transform-origin: center bottom;',
    '  animation: bmcSteam 2.7s ease-in-out infinite;',
    '}',
    '.bmc-cta .bmc-steam-1 { animation-delay: 0s; }',
    '.bmc-cta .bmc-steam-2 { animation-delay: 0.9s; }',
    '.bmc-cta .bmc-steam-3 { animation-delay: 1.8s; }',
    /* Gentle periodic light sheen sweeping across the yellow pill */
    '.bmc-cta .bmc-sheen { animation: bmcSheen 6.4s ease-in-out infinite; }',
    /* Cheerful coffee-cup clink tilt on hover/focus */
    '.bmc-cta .bmc-cup-body { transform-box: fill-box; transform-origin: 50% 62%; }',
    '.bmc-cta:hover .bmc-cup-body, .bmc-cta:focus-visible .bmc-cup-body {',
    '  animation: bmcCupWiggle 0.65s ease-in-out;',
    '}',
    '.bmc-cta:hover .bmc-steam, .bmc-cta:focus-visible .bmc-steam {',
    '  animation-duration: 1.6s;',
    '}',
    '@keyframes bmcWave {',
    '  0% { transform: translateX(0px); }',
    '  100% { transform: translateX(-24px); }',
    '}',
    '@keyframes bmcSteam {',
    '  0% { opacity: 0; transform: translateY(3px) scaleY(0.72); }',
    '  32% { opacity: 0.62; }',
    '  75% { opacity: 0.28; }',
    '  100% { opacity: 0; transform: translateY(-5px) scaleY(1.12); }',
    '}',
    '@keyframes bmcSheen {',
    '  0%, 72% { transform: translateX(-120px) skewX(-20deg); opacity: 0; }',
    '  78% { opacity: 1; }',
    '  94% { opacity: 1; }',
    '  100% { transform: translateX(420px) skewX(-20deg); opacity: 0; }',
    '}',
    '@keyframes bmcCupWiggle {',
    '  0%, 100% { transform: rotate(0deg); }',
    '  25% { transform: rotate(-7deg) translateY(-1px); }',
    '  55% { transform: rotate(5deg) translateY(-1px); }',
    '  80% { transform: rotate(-3deg); }',
    '}',
    '@media (max-width: 1020px) {',
    '  .bmc-cta-top .bmc-svg-full { display: none; }',
    '  .bmc-cta-top .bmc-svg-icon { display: block; }',
    '}',
    '@media (max-width: 720px) {',
    '  .bmc-cta-top { display: none; }',
    '}',
    '@media (pointer: coarse) {',
    '  .bmc-cta-panel { min-height: 44px; }',
    '}',
    '@media (prefers-reduced-motion: reduce) {',
    '  .bmc-cta, .bmc-cta .bmc-liquid-wave, .bmc-cta .bmc-steam,',
    '  .bmc-cta .bmc-sheen, .bmc-cta .bmc-cup-body {',
    '    animation: none !important; transition: none !important;',
    '  }',
    '  .bmc-cta .bmc-steam { opacity: 0.35; }',
    '}',
  ].join('\n');
}

function applyLinkAttrs(anchor, ariaLabel) {
  const attrs = supportLinkAttrs(ariaLabel);
  for (const [key, value] of Object.entries(attrs)) {
    anchor.setAttribute(key, value);
  }
}

export class SupportCtaController {
  constructor({ doc = null, win = null } = {}) {
    this._doc = doc;
    this._win = win;
    this._mounted = false;
    this._topLink = null;
    this._panelSection = null;
    this._panelHeading = null;
    this._panelLink = null;
    this._panelCaption = null;
    this._styleEl = null;
    this._labels = {
      heading: 'Support',
      ctaAria: SUPPORT_BRAND_LABEL,
      caption: 'Enjoying Piano Simulator? Fuel future updates with a coffee.',
    };
  }

  _document() {
    if (this._doc) return this._doc;
    return typeof document !== 'undefined' ? document : null;
  }

  _window() {
    if (this._win) return this._win;
    return typeof window !== 'undefined' ? window : null;
  }

  _ensureStyles(doc) {
    if (!doc.head) return;
    const existing = doc.getElementById(STYLE_ID);
    if (existing) {
      this._styleEl = existing;
      return;
    }
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = buildSupportStyles();
    doc.head.appendChild(style);
    this._styleEl = style;
  }

  _mountTopLink(doc) {
    const existing = doc.getElementById('bmcTopLink');
    if (existing) {
      this._topLink = existing;
      return;
    }
    const topRight = doc.querySelector('#topbar .top-right');
    if (!topRight) return;

    const anchor = doc.createElement('a');
    anchor.id = 'bmcTopLink';
    anchor.className = 'bmc-cta bmc-cta-top';
    applyLinkAttrs(anchor, this._labels.ctaAria);
    anchor.innerHTML = [
      buildBuyMeACoffeeLogoSvg({ idPrefix: 'bmc-top' }),
      buildBuyMeACoffeeIconSvg({ idPrefix: 'bmc-top-icon' }),
    ].join('\n');

    const anchorBefore = topRight.querySelector('#langSelect') || topRight.querySelector('.icon-link');
    if (anchorBefore) topRight.insertBefore(anchor, anchorBefore);
    else topRight.appendChild(anchor);
    this._topLink = anchor;
  }

  _mountPanelSection(doc) {
    const existing = doc.getElementById('supportSection');
    if (existing) {
      this._panelSection = existing;
      this._panelHeading = doc.getElementById('supportHeading');
      this._panelLink = doc.getElementById('bmcPanelLink');
      this._panelCaption = doc.getElementById('supportCaption');
      return;
    }
    const side = doc.getElementById('side');
    if (!side) return;

    const section = doc.createElement('section');
    section.id = 'supportSection';
    section.className = 'support-section';

    const heading = doc.createElement('h2');
    heading.id = 'supportHeading';
    heading.textContent = this._labels.heading;

    const anchor = doc.createElement('a');
    anchor.id = 'bmcPanelLink';
    anchor.className = 'bmc-cta bmc-cta-panel';
    applyLinkAttrs(anchor, this._labels.ctaAria);
    anchor.innerHTML = buildBuyMeACoffeeLogoSvg({ idPrefix: 'bmc-panel' });

    const caption = doc.createElement('p');
    caption.id = 'supportCaption';
    caption.className = 'hint support-caption';
    caption.textContent = this._labels.caption;

    section.append(heading, anchor, caption);
    side.appendChild(section);

    this._panelSection = section;
    this._panelHeading = heading;
    this._panelLink = anchor;
    this._panelCaption = caption;
  }

  init(labels = null) {
    if (labels) this.setLabels(labels);
    const doc = this._document();
    if (!doc) return this;
    if (this._mounted) return this;
    this._mounted = true;

    this._ensureStyles(doc);
    this._mountTopLink(doc);
    this._mountPanelSection(doc);
    this._applyLabels();

    const win = this._window();
    if (win) {
      queueMicrotask(() => {
        if (win.__piano && !win.__piano.support) win.__piano.support = this;
      });
    }
    return this;
  }

  setLabels({ heading, ctaAria, caption } = {}) {
    if (typeof heading === 'string' && heading) this._labels.heading = heading;
    if (typeof ctaAria === 'string' && ctaAria) this._labels.ctaAria = ctaAria;
    if (typeof caption === 'string' && caption) this._labels.caption = caption;
    this._applyLabels();
  }

  _applyLabels() {
    if (this._topLink) applyLinkAttrs(this._topLink, this._labels.ctaAria);
    if (this._panelLink) applyLinkAttrs(this._panelLink, this._labels.ctaAria);
    if (this._panelHeading) this._panelHeading.textContent = this._labels.heading;
    if (this._panelCaption) this._panelCaption.textContent = this._labels.caption;
  }

  dispose() {
    if (this._topLink) { this._topLink.remove(); this._topLink = null; }
    if (this._panelSection) { this._panelSection.remove(); this._panelSection = null; }
    this._panelHeading = null;
    this._panelLink = null;
    this._panelCaption = null;
    if (this._styleEl) { this._styleEl.remove(); this._styleEl = null; }
    this._mounted = false;
  }
}

export const supportCta = new SupportCtaController();
