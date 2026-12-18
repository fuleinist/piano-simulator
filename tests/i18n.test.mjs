// Multilingual i18n tests: locale definitions, 100% key and placeholder parity
// across English, Chinese, Japanese, Korean, French, and German, browser
// language detection, dynamic UI string translation, and headless controller.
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
