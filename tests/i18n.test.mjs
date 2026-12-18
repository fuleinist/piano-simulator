// Multilingual i18n tests: locale definitions, 100% key and placeholder parity
// across English, Chinese, Japanese, Korean, French, and German, browser
// language detection, dynamic UI string translation, headless controller, and
// Buy Me a Coffee animated SVG CTA policy/mounting guards.
// Run: node --test tests/i18n.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  DEFAULT_LANGUAGE, LANGUAGES, LANGUAGE_BY_ID, LANGUAGE_IDS, MESSAGES,
  bcp47Of, detectBrowserLanguage, formatDatePlayed, formatLibrarySummary,
  formatPedals, isValidLanguage, joinLocalizedLabels, normaliseLanguage,
  t, translateDynamicText, translateGroupLabel, translateLicence, translatePedal,
} from '../src/i18n.js';
import { I18nController } from '../src/i18nui.js';
import {
  SUPPORT_BRAND_LABEL, SUPPORT_HANDLE, SUPPORT_HOST, SUPPORT_PALETTE, SUPPORT_URL,
  buildBuyMeACoffeeIconSvg, buildBuyMeACoffeeLogoSvg, buildCoffeeCupMarkup,
  isSafeSupportUrl, supportLinkAttrs,
} from '../src/supportpolicy.js';
import { SupportCtaController, buildSupportStyles } from '../src/supportcta.js';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

const placeholdersOf = (str) => [...String(str).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('all video controls and lifecycle feedback are translated in all six languages', () => {
  const keys = ['video', 'chooseVideo', 'clearVideo', 'videoFileAria',
    'videoEmpty', 'videoLoading', 'videoReady', 'videoError', 'videoBlocked'];
  for (const lang of LANGUAGE_IDS) {
    for (const key of keys) assert.ok(MESSAGES[lang][`backdrop.${key}`]?.trim(), `${lang}: ${key}`);
    assert.equal(t(lang, 'backdrop.videoReady', { name: 'local <video>.webm' }), 'local <video>.webm');
  }
});

// Strip comments and string/template literals so a guard on browser globals
// only reads executable code: the dictionary legitimately contains UI copy
// such as "private window closes".
const codeOnly = (src) => {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i++;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') i++;
        i++;
      }
      i++;
      out += ' ';
      continue;
    }
    out += c;
    i++;
  }
  return out;
};

test('src/i18n.js is a pure module with no DOM, Three.js, or localStorage references', () => {
  const src = read('src/i18n.js');
  assert.doesNotMatch(src, /from\s+['"]three/, 'i18n.js must not import three.js');
  assert.doesNotMatch(codeOnly(src), /\b(document|window|localStorage)\b/, 'i18n.js must not touch browser globals');
});

test('all six required languages are defined with native endonyms and BCP-47 tags', () => {
  assert.deepEqual(LANGUAGE_IDS, ['en', 'zh', 'ja', 'ko', 'fr', 'de']);
  assert.equal(DEFAULT_LANGUAGE, 'en');
  assert.equal(LANGUAGES.length, 6);
  for (const item of LANGUAGES) {
    assert.equal(LANGUAGE_BY_ID[item.id], item);
    assert.equal(isValidLanguage(item.id), true);
    assert.match(item.bcp47, /^[a-z]{2}-[A-Z]{2}$/);
    assert.match(item.label, /\S/);
    assert.equal(bcp47Of(item.id), item.bcp47);
  }
  assert.equal(isValidLanguage('es'), false);
  assert.equal(isValidLanguage(''), false);
});

test('every language dictionary has 100% key and interpolation-token parity with English', () => {
  const baseKeys = Object.keys(MESSAGES.en).sort();
  assert.ok(baseKeys.length >= 120, `expected complete UI coverage (>= 120 keys), got ${baseKeys.length}`);

  for (const id of LANGUAGE_IDS) {
    const dict = MESSAGES[id];
    assert.ok(dict, `missing dictionary for ${id}`);
    assert.deepEqual(Object.keys(dict).sort(), baseKeys, `${id} keys must match English verbatim`);

    for (const key of baseKeys) {
      const val = dict[key];
      assert.equal(typeof val, 'string', `${id}.${key} must be a string`);
      assert.ok(val.length > 0, `${id}.${key} must not be empty`);
      assert.deepEqual(
        placeholdersOf(val),
        placeholdersOf(MESSAGES.en[key]),
        `${id}.${key} placeholder tokens must match English`,
      );
    }
  }
});

test('normaliseLanguage and detectBrowserLanguage resolve regional BCP-47 tags safely', () => {
  assert.equal(normaliseLanguage('en'), 'en');
  assert.equal(normaliseLanguage('zh-CN'), 'zh');
  assert.equal(normaliseLanguage('zh_Hans_SG'), 'zh');
  assert.equal(normaliseLanguage('ja-JP'), 'ja');
  assert.equal(normaliseLanguage('ko-KR'), 'ko');
  assert.equal(normaliseLanguage('fr-CA'), 'fr');
  assert.equal(normaliseLanguage('de-AT'), 'de');
  assert.equal(normaliseLanguage('pt-BR'), 'en');
  assert.equal(normaliseLanguage(null), 'en');
  assert.equal(normaliseLanguage('  '), 'en');

  assert.equal(detectBrowserLanguage(['es-ES', 'de-DE', 'en-US']), 'de');
  assert.equal(detectBrowserLanguage(['it-IT', 'ja']), 'ja');
  assert.equal(detectBrowserLanguage(['ru-RU']), 'en');
  assert.equal(detectBrowserLanguage([]), 'en');
});

test('t() interpolates parameters and falls back safely for unknown languages or keys', () => {
  assert.equal(t('en', 'song.notes', { count: 865 }), '865 notes');
  assert.equal(t('zh', 'song.notes', { count: 865 }), '865 个音符');
  assert.equal(t('ja', 'song.notes', { count: 865 }), '865 音符');
  assert.equal(t('ko', 'song.notes', { count: 865 }), '865개 음표');
  assert.equal(t('fr', 'song.notes', { count: 865 }), '865 notes');
  assert.equal(t('de', 'song.notes', { count: 865 }), '865 Noten');
  assert.equal(t('unknown', 'topbar.loadMidi'), 'Load MIDI');
  assert.equal(t('de', 'nonexistent.key'), 'nonexistent.key');
});

test('translateDynamicText translates every runtime status pattern across all six languages', () => {
  const samples = [
    'Load a piece to begin',
    'Loading samples…',
    'Loading Für Elise…',
    'Downloading Nocturne…',
    'Play',
    'Pause',
    '● Record video',
    '■ Stop recording',
    'Finishing the last chord…',
    'Saves a WebM with audio. Stops when the piece ends. The camera pulls back to keep the hands in frame.',
    'Records at 9:16. Stops when the piece ends.',
    'Recording 16:9. Press Stop to save now.',
    'Pedal: damper + soft',
    'Für Elise — Beethoven · 865 notes · pedal: damper · saved to your library',
    'Moonlight Sonata · 1200 notes · Internet Archive',
    '3 of 4 files saved to your library',
    'Failed to load Für Elise: network error',
    'Invalid MIDI: bad header',
    'That file was removed from your library',
  ];

  // English stays untouched.
  for (const text of samples) {
    assert.equal(translateDynamicText('en', text), text);
  }

  // French shares exact cognates for "Pause" and "<N> notes", so exempt those two exact matches.
  const cognateOk = (lang, text) => (
    text === 'Pause'
    || (lang === 'fr' && text === 'Moonlight Sonata · 1200 notes · Internet Archive')
  );

  for (const lang of ['zh', 'ja', 'ko', 'fr', 'de']) {
    for (const text of samples) {
      const out = translateDynamicText(lang, text);
      assert.ok(out.length > 0, `${lang} returned empty string for ${text}`);
      if (!cognateOk(lang, text)) {
        assert.notEqual(out, text, `${lang} did not translate "${text}"`);
      }
    }
    assert.ok(translateDynamicText(lang, 'Für Elise — Beethoven · 865 notes · pedal: damper').includes('Für Elise — Beethoven'));
    assert.ok(translateDynamicText(lang, 'Moonlight Sonata · 1200 notes · Internet Archive').includes('Internet Archive'));
    assert.ok(translateDynamicText(lang, 'Recording 16:9. Press Stop to save now.').includes('16:9'));
  }
});

test('formatters localise pedals, group labels, licences, library summaries, dates, and source lists', () => {
  assert.equal(translatePedal('de', 'damper'), 'Haltepedal');
  assert.equal(formatPedals('zh', ['damper', 'soft']), '延音, 弱音');
  assert.equal(translateGroupLabel('ja', 'Built-in'), '内蔵曲');
  assert.equal(translateGroupLabel('ko', 'My MIDI files'), '내 MIDI 파일');
  assert.equal(translateGroupLabel('fr', 'Custom'), 'Custom');

  assert.equal(translateLicence('fr', 'Licence not stated'), 'Licence non indiquée');
  assert.equal(translateLicence('de', 'Public domain'), 'Gemeinfrei');
  assert.equal(translateLicence('zh', 'Public domain (1.0)'), '公有领域 (1.0)');
  assert.equal(translateLicence('ja', 'CC BY-SA 4.0'), 'CC BY-SA 4.0');

  assert.equal(formatLibrarySummary('de', 0, '0 B'), 'Noch keine Dateien');
  assert.equal(formatLibrarySummary('de', 1, '4.0 KB'), '1 Datei · 4.0 KB');
  assert.equal(formatLibrarySummary('de', 3, '12 KB'), '3 Dateien · 12 KB');
  assert.equal(formatDatePlayed('ko', 0), '재생 기록 없음');
  assert.ok(formatDatePlayed('fr', Date.UTC(2026, 0, 15)).includes('joué'));

  assert.equal(joinLocalizedLabels('fr', ['Internet Archive', 'Wikimedia Commons']), 'Internet Archive et Wikimedia Commons');
  assert.equal(joinLocalizedLabels('de', ['A', 'B', 'C']), 'A, B und C');
});

test('I18nController runs headlessly in Node, normalises languages, and notifies subscribers', () => {
  const ctrl = new I18nController({ lang: 'en', persist: false });
  assert.equal(ctrl.getLanguage(), 'en');
  assert.equal(ctrl.bcp47, 'en-US');

  const seen = [];
  const off = ctrl.onChange((next) => seen.push(next));

  assert.equal(ctrl.setLanguage('ja-JP'), 'ja');
  assert.equal(ctrl.getLanguage(), 'ja');
  assert.equal(ctrl.bcp47, 'ja-JP');
  assert.equal(ctrl.t('piano.grand'), 'グランド');

  // Setting the same language does not emit a duplicate notification.
  assert.equal(ctrl.setLanguage('ja'), 'ja');
  assert.equal(ctrl.setLanguage('de'), 'de');
  assert.deepEqual(seen, ['ja', 'de']);

  off();
  ctrl.setLanguage('fr');
  assert.deepEqual(seen, ['ja', 'de']);
  assert.doesNotThrow(() => ctrl.init());
  assert.doesNotThrow(() => ctrl.apply());
  assert.doesNotThrow(() => ctrl.dispose());
});

test('Buy Me a Coffee SVG CTA policy is pure, targets husixuwibo, and renders self-contained animated SVG', () => {
  const src = read('src/supportpolicy.js');
  assert.doesNotMatch(src, /from\s+['"]three/, 'supportpolicy.js must not import three.js');
  assert.doesNotMatch(codeOnly(src), /\b(document|window|localStorage)\b/, 'supportpolicy.js must be pure');

  assert.equal(SUPPORT_HOST, 'buymeacoffee.com');
  assert.equal(SUPPORT_HANDLE, 'husixuwibo');
  const expectedUrl = `https://${SUPPORT_HOST}/${SUPPORT_HANDLE}`;
  assert.equal(SUPPORT_URL, expectedUrl);
  assert.equal(isSafeSupportUrl(SUPPORT_URL), true);
  assert.equal(isSafeSupportUrl(`http://${SUPPORT_HOST}/${SUPPORT_HANDLE}`), false);
  assert.equal(isSafeSupportUrl(`https://evil.example/${SUPPORT_HANDLE}`), false);

  const attrs = supportLinkAttrs('Buy me a coffee');
  assert.equal(attrs.href, expectedUrl);
  assert.equal(attrs.target, '_blank');
  assert.equal(attrs.rel, 'noopener noreferrer');
  assert.equal(attrs['aria-label'], SUPPORT_BRAND_LABEL);

  const fullSvg = buildBuyMeACoffeeLogoSvg({ idPrefix: 'bmc-top' });
  const iconSvg = buildBuyMeACoffeeIconSvg({ idPrefix: 'bmc-top-icon' });
  const cup = buildCoffeeCupMarkup({ idPrefix: 'bmc-panel' });

  assert.ok(fullSvg.includes('viewBox="0 0 270 70"'), 'full badge uses wide pill viewBox');
  assert.ok(fullSvg.includes(`fill="${SUPPORT_PALETTE.bg}"`), 'uses Buy Me a Coffee yellow background');
  assert.ok(fullSvg.includes(`stroke="${SUPPORT_PALETTE.ink}"`), 'uses dark navy ink outline');
  assert.ok(fullSvg.includes(`fill="${SUPPORT_PALETTE.cupFill}"`), 'uses white coffee liquid fill');
  assert.ok(fullSvg.includes('class="bmc-liquid-wave"'), 'includes animated liquid wave');
  assert.ok(fullSvg.includes('class="bmc-steam bmc-steam-1"'), 'includes animated rising steam wisps');
  assert.ok(fullSvg.includes('class="bmc-wordmark"'), 'includes calligraphic Buy me a coffee wordmark');
  assert.ok(fullSvg.includes('id="bmc-top-cup-clip"'), 'namespaces clipPath ids per instance');
  assert.ok(iconSvg.includes('viewBox="0 0 70 70"'), 'compact icon badge uses square viewBox');
  assert.ok(cup.includes('id="bmc-panel-cup-clip"'), 'panel cup uses distinct clipPath id');
  assert.doesNotMatch(fullSvg, /https?:\/\/(?!www\.w3\.org\/2000\/svg)/, 'zero external asset or font URLs in SVG');

  for (const lang of LANGUAGE_IDS) {
    assert.ok(MESSAGES[lang]['support.heading']?.trim(), `${lang}: support.heading`);
    assert.ok(MESSAGES[lang]['support.ctaAria']?.trim(), `${lang}: support.ctaAria`);
    assert.ok(MESSAGES[lang]['support.caption']?.trim(), `${lang}: support.caption`);
  }
});

test('SupportCtaController styles animate smoothly, respect reduced-motion, and mount/dispose cleanly', () => {
  const css = buildSupportStyles();
  assert.match(css, /@keyframes bmcWave/, 'defines liquid wave animation');
  assert.match(css, /@keyframes bmcSteam/, 'defines rising steam animation');
  assert.match(css, /@keyframes bmcSheen/, 'defines subtle pill sheen animation');
  assert.match(css, /@keyframes bmcCupWiggle/, 'defines interactive cup hover wiggle');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/, 'honours prefers-reduced-motion');
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*\.bmc-cta-top\s*\{\s*display:\s*none/, 'keeps phone topbar 6-column grid intact');
  assert.match(css, /@media \(pointer: coarse\)[\s\S]*\.bmc-cta-panel\s*\{\s*min-height:\s*44px/, 'keeps 44px touch target in controls sheet');

  // Headless safety when document is absent.
  const headless = new SupportCtaController();
  assert.doesNotThrow(() => headless.init());
  assert.doesNotThrow(() => headless.setLabels({ heading: 'Support', ctaAria: 'Support', caption: 'Thanks' }));
  assert.doesNotThrow(() => headless.dispose());

  // Minimal fake DOM to verify mounting, live label sync, and clean teardown.
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      innerHTML: '',
      children: [],
      attrs: {},
      parentNode: null,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      append(...nodes) { for (const n of nodes) this.appendChild(n); },
      insertBefore(child, ref) {
        child.parentNode = this;
        const idx = this.children.indexOf(ref);
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx !== -1) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      querySelector(sel) {
        if (sel === '#langSelect') return this.children.find((c) => c.id === 'langSelect') || null;
        if (sel === '.icon-link') return this.children.find((c) => c.className === 'icon-link') || null;
        return null;
      },
    };
    return el;
  };

  const head = makeEl('head');
  const topRight = makeEl('div');
  const langSelect = makeEl('select');
  langSelect.id = 'langSelect';
  const ghLink = makeEl('a');
  ghLink.className = 'icon-link';
  topRight.append(langSelect, ghLink);
  const side = makeEl('aside');
  side.id = 'side';

  const byId = (root, id) => {
    if (root.id === id) return root;
    for (const c of root.children) {
      const hit = byId(c, id);
      if (hit) return hit;
    }
    return null;
  };

  const fakeDoc = {
    head,
    createElement: makeEl,
    getElementById(id) {
      return byId(head, id) || byId(topRight, id) || byId(side, id);
    },
    querySelector(sel) {
      return sel === '#topbar .top-right' ? topRight : null;
    },
  };

  const ctrl = new SupportCtaController({ doc: fakeDoc, win: {} });
  ctrl.init({ heading: 'Support', ctaAria: 'Buy me a coffee', caption: 'Thank you' });

  assert.equal(topRight.children[0].id, 'bmcTopLink', 'mounts desktop CTA before language select and GitHub link');
  assert.equal(topRight.children[0].getAttribute('href'), SUPPORT_URL);
  assert.equal(topRight.children[0].getAttribute('target'), '_blank');
  assert.equal(topRight.children[0].getAttribute('rel'), 'noopener noreferrer');
  assert.ok(topRight.children[0].innerHTML.includes('bmc-svg-full'));
  assert.ok(topRight.children[0].innerHTML.includes('bmc-svg-icon'));

  const panelSec = fakeDoc.getElementById('supportSection');
  assert.ok(panelSec, 'mounts Support section in side panel / mobile controls sheet');
  assert.equal(fakeDoc.getElementById('bmcPanelLink').getAttribute('href'), SUPPORT_URL);
  assert.ok(fakeDoc.getElementById('support-cta-styles'), 'injects scoped animation stylesheet');

  ctrl.setLabels({ heading: '支持作者', ctaAria: '请我喝杯咖啡', caption: '感谢支持' });
  assert.equal(fakeDoc.getElementById('supportHeading').textContent, '支持作者');
  assert.equal(fakeDoc.getElementById('bmcTopLink').getAttribute('aria-label'), '请我喝杯咖啡');
  assert.equal(fakeDoc.getElementById('bmcPanelLink').getAttribute('aria-label'), '请我喝杯咖啡');
  assert.equal(fakeDoc.getElementById('supportCaption').textContent, '感谢支持');

  ctrl.dispose();
  assert.equal(fakeDoc.getElementById('bmcTopLink'), null);
  assert.equal(fakeDoc.getElementById('supportSection'), null);
  assert.equal(fakeDoc.getElementById('support-cta-styles'), null);
});
