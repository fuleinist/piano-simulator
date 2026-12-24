// Browser UI controller for multilingual support (EN / ZH / JA / KO / FR / DE).
//
// Safe to import in headless Node tests (every DOM / window / localStorage call
// is guarded). In the browser it:
// - Resolves the initial language (`?lang=` -> saved preference -> browser
//   language -> English) and persists changes cleanly in localStorage.
// - Mounts an accessible language selector in the desktop top bar (`#langSelect`)
//   and a 6-language button grid in the side panel / mobile controls sheet
//   (`#langSection`) so every screen size can switch languages in one click.
// - Translates every static control in `index.html`, dynamically mounted
//   controls (opacity sliders, notation mode switcher, Jianpu RH/LH tags, Buy Me
//   a Coffee support CTA), and live runtime status strings updated by `src/main.js`.

import {
  DEFAULT_LANGUAGE, LANGUAGES, bcp47Of, detectBrowserLanguage, normaliseLanguage,
  t as translate, translateDynamicText,
} from './i18n.js';
import { supportCta } from './supportcta.js';

const STORAGE_KEY = 'piano-simulator:lang';
const STYLE_ID = 'i18n-styles';

function readStorage() {
  try {
    if (typeof localStorage !== 'undefined') return localStorage.getItem(STORAGE_KEY) || '';
  } catch { /* private mode or blocked storage */ }
  return '';
}

function writeStorage(lang) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, lang);
  } catch { /* ignore storage restrictions */ }
}

function resolveInitialLanguage() {
  if (typeof window !== 'undefined' && window.location) {
    const param = new URLSearchParams(window.location.search).get('lang');
    const fromUrl = normaliseLanguage(param, '');
    if (fromUrl) return fromUrl;
  }
  const saved = normaliseLanguage(readStorage(), '');
  if (saved) return saved;
  if (typeof navigator !== 'undefined') {
    const list = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language];
    return detectBrowserLanguage(list);
  }
  return DEFAULT_LANGUAGE;
}

/** Update the leading text node of a `<label>` without disturbing nested `<input>` children. */
function setLeadingText(el, text) {
  if (!el) return;
  for (const node of el.childNodes) {
    if (node.nodeType === 3) {
      node.nodeValue = `${text} `;
      return;
    }
  }
  el.prepend(document.createTextNode(`${text} `));
}

function ensureStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = [
    '.lang-select {',
    '  height: 34px; padding: 0 26px 0 10px; font-size: 12px; font-family: inherit;',
    '  color: var(--text); background-color: var(--panel); border: 1px solid var(--border);',
    '  border-radius: 10px; cursor: pointer; flex: none; appearance: none; -webkit-appearance: none;',
    '  backdrop-filter: blur(12px);',
    '  background-image: url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'12\' height=\'12\' viewBox=\'0 0 12 12\'%3E%3Cpath fill=\'%239aa3b5\' d=\'M3 4.5L6 8l3-3.5H3z\'/%3E%3C/svg%3E");',
    '  background-repeat: no-repeat; background-position: right 8px center;',
    '}',
    '.lang-select:hover { border-color: rgba(255,255,255,0.25); }',
    '.lang-select:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }',
    '.lang-select option { background: #0c0f18; color: #eef2fa; }',
    '.lang-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; }',
    '.lang-grid .btn.small { padding: 6px 4px; font-size: 12px; }',
    '.backdrop-grid .btn.small, .fx-grid .btn.small, .preset-grid .btn.small, .piano-model-row .btn.small, .score-mode-row .btn.small {',
    '  line-height: 1.2; overflow-wrap: anywhere;',
    '}',
    '@media (pointer: coarse) {',
    '  .lang-select { height: 44px; font-size: 14px; }',
    '  .lang-grid .btn.small { min-height: 44px; }',
    '}',
    '@media (max-width: 720px) {',
    '  .lang-select { display: none; }',
    '  .lang-grid { grid-template-columns: repeat(3, 1fr); }',
    '}',
  ].join('\n');
  document.head.appendChild(style);
}

export class I18nController {
  constructor({ lang = null, persist = true } = {}) {
    this._persist = persist;
    this._lang = lang ? normaliseLanguage(lang) : resolveInitialLanguage();
    this._listeners = new Set();
    this._mounted = false;
    this._applying = false;
    this._rawText = new WeakMap();
    this._rawAria = new WeakMap();
    // Last string this controller wrote into an observed node. MutationObserver
    // callbacks arrive as microtasks after `_applying` has been reset, so a
    // write of our own must be recognised by its value or the translated text
    // replaces the cached English source and live language switches stop.
    this._writtenText = new WeakMap();
    this._writtenAria = new WeakMap();
    this._observers = [];
    this._topSelect = null;
    this._panelSection = null;
  }

  get lang() {
    return this._lang;
  }

  get bcp47() {
    return bcp47Of(this._lang);
  }

  getLanguage() {
    return this._lang;
  }

  t(key, params = null) {
    return translate(this._lang, key, params);
  }

  /** Subscribe to language changes. Returns an unsubscribe function. */
  onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    this._listeners.add(fn);
    return () => { this._listeners.delete(fn); };
  }

  /** Switch the active UI language, persist it, and re-translate the whole page. */
  setLanguage(nextLang) {
    const next = normaliseLanguage(nextLang, this._lang);
    const changed = next !== this._lang;
    this._lang = next;
    if (this._persist) writeStorage(next);
    if (typeof document !== 'undefined') {
      this._syncControls();
      this.apply();
    }
    if (changed) {
      for (const fn of this._listeners) {
        try { fn(this._lang); } catch { /* isolate listener failure */ }
      }
    }
    return this._lang;
  }

  /** Mount controls, attach dynamic text observers, and apply translations once. */
  init() {
    if (typeof document === 'undefined') return this;
    if (this._mounted) return this;
    this._mounted = true;

    ensureStyles();
    this._mountTopSelect();
    this._mountSideSection();
    supportCta.init({
      heading: this.t('support.heading'),
      ctaAria: this.t('support.ctaAria'),
      caption: this.t('support.caption'),
    });
    this._attachObservers();
    this._syncControls();
    this.apply();

    if (typeof window !== 'undefined') {
      window.__pianoI18n = this;
      queueMicrotask(() => {
        this.apply();
        if (window.__piano && !window.__piano.i18n) window.__piano.i18n = this;
      });
    }
    return this;
  }

  _mountTopSelect() {
    const existing = document.getElementById('langSelect');
    if (existing) {
      this._topSelect = existing;
      return;
    }
    const topRight = document.querySelector('#topbar .top-right');
    if (!topRight) return;

    const select = document.createElement('select');
    select.id = 'langSelect';
    select.className = 'lang-select';
    select.setAttribute('aria-label', this.t('topbar.language'));
    select.title = this.t('topbar.language');

    for (const item of LANGUAGES) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.label;
      select.appendChild(opt);
    }

    select.addEventListener('change', (e) => {
      this.setLanguage(e.target.value);
    });

    const ghLink = topRight.querySelector('.icon-link');
    if (ghLink) topRight.insertBefore(select, ghLink);
    else topRight.appendChild(select);
    this._topSelect = select;
  }

  _mountSideSection() {
    const existing = document.getElementById('langSection');
    if (existing) {
      this._panelSection = existing;
      return;
    }
    const side = document.getElementById('side');
    if (!side) return;

    const section = document.createElement('section');
    section.id = 'langSection';
    section.className = 'lang-section';

    const heading = document.createElement('h2');
    heading.id = 'langHeading';
    heading.textContent = this.t('lang.heading');

    const grid = document.createElement('div');
    grid.className = 'lang-grid';
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', this.t('lang.groupAria'));

    for (const item of LANGUAGES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small';
      btn.dataset.lang = item.id;
      btn.lang = item.bcp47;
      btn.textContent = item.label;
      grid.appendChild(btn);
    }

    grid.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-lang]');
      if (!btn) return;
      this.setLanguage(btn.dataset.lang);
    });

    section.append(heading, grid);
    side.appendChild(section);
    this._panelSection = section;
  }

  _syncControls() {
    if (this._topSelect) {
      this._topSelect.value = this._lang;
      this._topSelect.setAttribute('aria-label', this.t('topbar.language'));
      this._topSelect.title = this.t('topbar.language');
    }
    if (this._panelSection) {
      const h2 = this._panelSection.querySelector('h2');
      if (h2) h2.textContent = this.t('lang.heading');
      const grid = this._panelSection.querySelector('.lang-grid');
      if (grid) grid.setAttribute('aria-label', this.t('lang.groupAria'));
      for (const btn of this._panelSection.querySelectorAll('button[data-lang]')) {
        const active = btn.dataset.lang === this._lang;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
    }
    supportCta.setLabels({
      heading: this.t('support.heading'),
      ctaAria: this.t('support.ctaAria'),
      caption: this.t('support.caption'),
    });
  }

  _captureAndTranslateText(el) {
    if (!el) return;
    if (!this._rawText.has(el)) {
      this._rawText.set(el, el.textContent || '');
    }
    const raw = this._rawText.get(el);
    const next = translateDynamicText(this._lang, raw);
    if (el.textContent !== next) {
      this._writtenText.set(el, next);
      el.textContent = next;
    }
  }

  _captureAndTranslateAria(el) {
    if (!el) return;
    if (!this._rawAria.has(el)) {
      this._rawAria.set(el, el.getAttribute('aria-label') || '');
    }
    const raw = this._rawAria.get(el);
    const next = translateDynamicText(this._lang, raw);
    if (el.getAttribute('aria-label') !== next) {
      this._writtenAria.set(el, next);
      el.setAttribute('aria-label', next);
    }
  }

  _translateScoreGutter() {
    const svg = document.getElementById('scoreSvg');
    if (!svg) return;
    const tags = svg.querySelectorAll('.sc-jp-hand');
    if (tags.length >= 2) {
      tags[0].textContent = this.t('score.rh');
      tags[1].textContent = this.t('score.lh');
    }
  }

  _attachObservers() {
    if (typeof MutationObserver === 'undefined') return;

    const textIds = ['songLabel', 'pedalLabel', 'loaderText', 'recHint', 'recordBtn'];
    for (const id of textIds) {
      const el = document.getElementById(id);
      if (!el) continue;
      this._rawText.set(el, el.textContent || '');
      const obs = new MutationObserver(() => {
        if (this._applying) return;
        const cur = el.textContent || '';
        if (this._writtenText.get(el) === cur) {
          this._writtenText.delete(el);
          return;
        }
        this._rawText.set(el, cur);
        this._applying = true;
        try {
          const next = translateDynamicText(this._lang, cur);
          if (cur !== next) {
            this._writtenText.set(el, next);
            el.textContent = next;
          }
        } finally {
          this._applying = false;
        }
      });
      obs.observe(el, { childList: true, characterData: true, subtree: true });
      this._observers.push(obs);
    }

    const playBtn = document.getElementById('playBtn');
    if (playBtn) {
      this._rawAria.set(playBtn, playBtn.getAttribute('aria-label') || 'Play');
      const obs = new MutationObserver(() => {
        if (this._applying) return;
        const cur = playBtn.getAttribute('aria-label') || '';
        if (this._writtenAria.get(playBtn) === cur) {
          this._writtenAria.delete(playBtn);
          return;
        }
        this._rawAria.set(playBtn, cur);
        this._applying = true;
        try {
          const next = translateDynamicText(this._lang, cur);
          if (cur !== next) {
            this._writtenAria.set(playBtn, next);
            playBtn.setAttribute('aria-label', next);
          }
        } finally {
          this._applying = false;
        }
      });
      obs.observe(playBtn, { attributes: true, attributeFilter: ['aria-label'] });
      this._observers.push(obs);
    }

    const scoreSvg = document.getElementById('scoreSvg');
    if (scoreSvg) {
      const obs = new MutationObserver(() => {
        if (this._applying) return;
        this._applying = true;
        try {
          this._translateScoreGutter();
        } finally {
          this._applying = false;
        }
      });
      obs.observe(scoreSvg, { childList: true });
      this._observers.push(obs);
    }
  }

  /** Translate all static and dynamically mounted UI nodes to the current language. */
  apply() {
    if (typeof document === 'undefined') return;
    this._applying = true;
    try {
      const tr = (k, p) => this.t(k, p);
      const $ = (id) => document.getElementById(id);
      const setText = (sel, key) => {
        const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
        if (el) el.textContent = tr(key);
      };
      const setAria = (sel, key) => {
        const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
        if (el) el.setAttribute('aria-label', tr(key));
      };
      const setAriaTitle = (sel, key) => {
        const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
        if (!el) return;
        const val = tr(key);
        el.setAttribute('aria-label', val);
        el.title = val;
      };

      // Document metadata
      if (document.documentElement) document.documentElement.lang = this.bcp47;
      document.title = tr('meta.title');

      // Top bar
      setText('#topbar .brand h1', 'brand.name');
      const logo = document.querySelector('#topbar .logo');
      if (logo) logo.alt = tr('brand.logoAlt');
      setAriaTitle($('panelBtn'), 'topbar.controls');

      const songSearch = $('songSearch');
      if (songSearch) {
        songSearch.setAttribute('aria-label', tr('topbar.songAria'));
        songSearch.placeholder = tr('topbar.searchPieces');
      }
      setAria($('songListbox'), 'topbar.piecesAria');
      setText($('loadBtn'), 'topbar.loadMidi');
      setText($('libraryBtn'), 'topbar.library');
      setText($('searchBtn'), 'topbar.findMusic');
      setAriaTitle('#topbar .icon-link', 'topbar.github');

      // Side panel / mobile controls sheet
      const side = $('side');
      if (side) {
        side.setAttribute('aria-label', tr('side.controls'));
        setText('#side .sheet-head h2', 'side.controls');
        setAria($('panelClose'), 'side.closeControls');

        // Identify each section by a stable control inside it rather than index.
        const sectionOf = (selector) => {
          const el = side.querySelector(selector);
          return el ? el.closest('section') : null;
        };

        // View section
        const viewSec = sectionOf('[data-view="top"]');
        if (viewSec) {
          setText(viewSec.querySelector('h2'), 'view.heading');
          for (const id of ['top', 'perform', 'front', 'side', 'close']) {
            setText(viewSec.querySelector(`[data-view="${id}"]`), `view.${id}`);
          }
          setAriaTitle(viewSec.querySelector('[data-orbit="12"]'), 'view.panLeft');
          setAriaTitle(viewSec.querySelector('[data-orbit="-12"]'), 'view.panRight');
          setAriaTitle($('zoomOut'), 'view.zoomOut');
          setAriaTitle($('zoomIn'), 'view.zoomIn');
          setText(viewSec.querySelector('.hint-fine'), 'view.hintFine');
          setText(viewSec.querySelector('.hint-coarse'), 'view.hintCoarse');
        }

        // Show section
        const showSec = sectionOf('#handsToggle');
        if (showSec) {
          setText(showSec.querySelector('h2'), 'show.heading');
          const toggles = [
            ['handsToggle', 'show.hands'],
            ['barsToggle', 'show.fallingBars'],
            ['scoreToggle', 'show.sheetMusic'],
            ['pedalsToggle', 'show.pedalLane'],
            ['labelsToggle', 'show.keyLabels'],
            ['loopToggle', 'show.loop'],
          ];
          for (const [id, key] of toggles) {
            const input = $(id);
            const span = input?.closest('label')?.querySelector('span');
            if (span) span.textContent = tr(key);
          }

          // Dynamically mounted hand opacity slider (src/hands.js)
          const handOpLabel = side.querySelector('label[for="handOpacity"] .opacity-head > span:first-child');
          if (handOpLabel) handOpLabel.textContent = tr('show.handOpacity');
          setAria($('handOpacity'), 'show.handOpacityAria');

          // Dynamically mounted sheet notation mode bar (src/scoreui.js)
          const modeBar = side.querySelector('.score-mode-row[data-score-modes]');
          if (modeBar) {
            modeBar.setAttribute('aria-label', tr('score.styleGroup'));
            setText(modeBar.querySelector('[data-score-mode="staff"]'), 'score.modeStaff');
            setText(modeBar.querySelector('[data-score-mode="jianpu"]'), 'score.modeJianpu');
          }
        }

        // Piano section
        const pianoSec = sectionOf('[data-piano-model="grand"]');
        if (pianoSec) {
          setText(pianoSec.querySelector('h2'), 'piano.heading');
          setAria(pianoSec.querySelector('.piano-model-row'), 'piano.bodyGroup');
          setText(pianoSec.querySelector('[data-piano-model="grand"]'), 'piano.grand');
          setText(pianoSec.querySelector('[data-piano-model="upright"]'), 'piano.upright');
          setAria(pianoSec.querySelector('.piano-swatches'), 'piano.finishGroup');
          for (const finish of ['ebony', 'white', 'walnut', 'mahogany', 'oak', 'midnight']) {
            setAriaTitle(pianoSec.querySelector(`[data-piano-finish="${finish}"]`), `piano.finish.${finish}`);
          }
          setLeadingText(pianoSec.querySelector('label.piano-colour'), tr('piano.colour'));
          setAria($('pianoColor'), 'piano.colourAria');
          const pianoOpLabel = pianoSec.querySelector('label[for="pianoOpacity"] .opacity-head > span:first-child');
          if (pianoOpLabel) pianoOpLabel.textContent = tr('piano.opacity');
          setAria($('pianoOpacity'), 'piano.opacityAria');
          setText(pianoSec.querySelector('.hint-fine'), 'piano.hint');
        }

        // Backdrop section
        const bgSec = sectionOf('[data-backdrop="off"]');
        if (bgSec) {
          setText(bgSec.querySelector('h2'), 'backdrop.heading');
          setAria(bgSec.querySelector('.backdrop-grid'), 'backdrop.groupAria');
          for (const id of ['off', 'clouds', 'ocean', 'beach', 'lake', 'forest', 'stars', 'dunes', 'impasto', 'blackhole', 'stage']) {
            setText(bgSec.querySelector(`[data-backdrop="${id}"]`), `backdrop.${id}`);
          }
          setText(bgSec.querySelector('.hint-fine'), 'backdrop.hint');
          setText($('videoBackdrop'), 'backdrop.video');
          setText($('chooseVideo'), 'backdrop.chooseVideo');
          setText($('clearVideo'), 'backdrop.clearVideo');
          setAria($('videoFile'), 'backdrop.videoFileAria');
        }

        // Key FX section
        const fxSec = sectionOf('[data-fx="off"]');
        if (fxSec) {
          setText(fxSec.querySelector('h2'), 'fx.heading');
          setAria(fxSec.querySelector('.fx-grid'), 'fx.groupAria');
          for (const id of ['off', 'fire', 'sparkle', 'lighting', 'oil', 'quantum']) {
            setText(fxSec.querySelector(`[data-fx="${id}"]`), `fx.${id}`);
          }
          setLeadingText(fxSec.querySelector('label.fx-colour'), tr('fx.colour'));
          setAria($('fxColor'), 'fx.colourAria');
          setText(fxSec.querySelector('.hint-fine'), 'fx.hint');
        }

        // Sound section
        const soundSec = sectionOf('#volume');
        if (soundSec) {
          setText(soundSec.querySelector('h2'), 'sound.heading');
          setAria($('volume'), 'sound.volumeAria');
          setText($('soundVoiceLabel'), 'sound.voiceLabel');
          setAria(soundSec.querySelector('.sound-voice-row'), 'sound.voiceGroup');
          for (const id of ['grand', 'upright', 'studio']) {
            setText(soundSec.querySelector(`[data-sound-voice="${id}"]`), `sound.voice.${id}`);
          }
          setText($('soundRoomLabel'), 'sound.roomLabel');
          setAria(soundSec.querySelector('.sound-room-grid'), 'sound.roomGroup');
          for (const id of ['dry', 'studio', 'hall', 'cathedral']) {
            setText(soundSec.querySelector(`[data-sound-room="${id}"]`), `sound.room.${id}`);
          }
          const matchSpan = $('matchBackdropToggle')?.closest('label')?.querySelector('span');
          if (matchSpan) matchSpan.textContent = tr('sound.matchBackdrop');
          setText($('soundHumanizeLabel'), 'sound.humanizeLabel');
          setAria(soundSec.querySelector('.sound-humanize-row'), 'sound.humanizeGroup');
          for (const id of ['off', 'subtle', 'expressive']) {
            setText(soundSec.querySelector(`[data-sound-humanize="${id}"]`), `sound.humanize.${id}`);
          }
          const detailSpan = $('acousticDetailToggle')?.closest('label')?.querySelector('span');
          if (detailSpan) detailSpan.textContent = tr('sound.acousticDetail');
        }

        // Record section
        const recSec = sectionOf('#recordBtn');
        if (recSec) {
          setText(recSec.querySelector('h2'), 'record.heading');
          setAriaTitle(recSec.querySelector('[data-frame="16:9"]'), 'record.frame16x9');
          setAriaTitle(recSec.querySelector('[data-frame="9:16"]'), 'record.frame9x16');
        }
      }

      // Transport bar
      setAria($('seek'), 'transport.seekAria');
      setText('#transport .speed label', 'transport.speed');

      // Library dialog static chrome
      setText($('libTitle'), 'library.title');
      setAria($('libClose'), 'library.close');
      const libEmpty = $('libEmpty');
      if (libEmpty) {
        libEmpty.textContent = '';
        const strong = document.createElement('strong');
        strong.textContent = tr('topbar.loadMidi');
        libEmpty.append(tr('library.emptyBefore'), strong, tr('library.emptyAfter'));
      }
      setText($('libImport'), 'library.addFiles');
      setText($('libDone'), 'library.done');

      // Find music dialog static chrome
      setText($('searchTitle'), 'search.title');
      setAria($('searchClose'), 'search.close');
      setText($('searchGo'), 'search.button');
      setText($('searchDone'), 'search.done');

      // Dynamic runtime text & SVG labels
      for (const id of ['songLabel', 'pedalLabel', 'loaderText', 'recHint', 'recordBtn']) {
        this._captureAndTranslateText($(id));
      }
      this._captureAndTranslateAria($('playBtn'));
      this._translateScoreGutter();
      this._syncControls();
    } finally {
      this._applying = false;
    }
  }

  dispose() {
    for (const obs of this._observers) obs.disconnect();
    this._observers.length = 0;
    this._listeners.clear();
    if (this._topSelect) { this._topSelect.remove(); this._topSelect = null; }
    if (this._panelSection) { this._panelSection.remove(); this._panelSection = null; }
    supportCta.dispose();
    this._mounted = false;
  }
}

export const i18n = new I18nController();
