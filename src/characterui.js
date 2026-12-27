// Self-contained Character panel section, styles, and 6-language localization.
//
// Mounts into `#side` right after the Piano section (matching the pattern used
// by `src/supportcta.js` and `src/hands.js`) and stays synchronized with `i18n`.

import { CHARACTER_PRESETS, resolveCharacterPreset } from './characterpolicy.js';

const STYLE_ID = 'character-panel-styles';

export const CHARACTER_MESSAGES = Object.freeze({
  en: Object.freeze({
    heading: 'Character',
    groupAria: 'Pianist character',
    off: 'Off',
    chooseFile: 'Load VRM…',
    fileAria: 'Choose a local VRM or GLB character',
    hint: 'C cycles characters',
    statusLoading: 'Loading {name}…',
    statusReady: '{name} ready',
    statusError: 'Unable to load character. Try another preset or local VRM.',
  }),
  zh: Object.freeze({
    heading: '演奏角色',
    groupAria: '钢琴演奏角色',
    off: '关闭',
    chooseFile: '加载 VRM…',
    fileAria: '选择本地 VRM 或 GLB 角色文件',
    hint: '按 C 键循环切换角色',
    statusLoading: '正在加载 {name}…',
    statusReady: '{name} 已就绪',
    statusError: '无法加载该角色，请尝试其他预设或本地 VRM 文件。',
  }),
  ja: Object.freeze({
    heading: 'キャラクター',
    groupAria: 'ピアニストキャラクター',
    off: 'オフ',
    chooseFile: 'VRM読込…',
    fileAria: 'ローカルのVRMまたはGLBキャラクターを選択',
    hint: 'Cキーでキャラクターを切り替え',
    statusLoading: '{name} を読み込み中…',
    statusReady: '{name} 準備完了',
    statusError: 'キャラクターを読み込めません。別のプリセットまたはローカルVRMをお試しください。',
  }),
  ko: Object.freeze({
    heading: '캐릭터',
    groupAria: '피아니스트 캐릭터',
    off: '끄기',
    chooseFile: 'VRM 열기…',
    fileAria: '로컬 VRM 또는 GLB 캐릭터 선택',
    hint: 'C 키로 캐릭터 순환',
    statusLoading: '{name} 불러오는 중…',
    statusReady: '{name} 준비됨',
    statusError: '캐릭터를 불러올 수 없습니다. 다른 프리셋이나 로컬 VRM을 시도하세요.',
  }),
  fr: Object.freeze({
    heading: 'Personnage',
    groupAria: 'Personnage pianiste',
    off: 'Aucun',
    chooseFile: 'Charger VRM…',
    fileAria: 'Choisir un personnage VRM ou GLB local',
    hint: 'C fait défiler les personnages',
    statusLoading: 'Chargement de {name}…',
    statusReady: '{name} prêt',
    statusError: 'Impossible de charger le personnage. Essayez un autre préréglage ou un fichier VRM local.',
  }),
  de: Object.freeze({
    heading: 'Charakter',
    groupAria: 'Pianisten-Charakter',
    off: 'Aus',
    chooseFile: 'VRM laden…',
    fileAria: 'Lokale VRM- oder GLB-Charakterdatei auswählen',
    hint: 'C wechselt die Charaktere durch',
    statusLoading: 'Lade {name}…',
    statusReady: '{name} bereit',
    statusError: 'Charakter konnte nicht geladen werden. Anderes Preset oder lokale VRM-Datei versuchen.',
  }),
});

export function characterText(lang, key, params = null) {
  const dict = CHARACTER_MESSAGES[lang] || CHARACTER_MESSAGES.en;
  const raw = dict[key] ?? CHARACTER_MESSAGES.en[key] ?? key;
  if (!params) return raw;
  return raw.replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined ? String(params[k]) : m));
}

function ensureStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = [
    '.character-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; }',
    '.character-controls { display: flex; gap: 5px; margin-top: 6px; }',
    '.character-controls .btn { flex: 1; }',
    '.character-status { margin-top: 4px; min-height: 1.2em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  ].join('\n');
  document.head.appendChild(style);
}

/**
 * Mount the on-demand Character section into `#side` right after the Piano
 * section and wire preset buttons, local `.vrm`/`.glb` picker, and i18n updates.
 */
export function mountCharacterUI(character, i18n) {
  if (typeof document === 'undefined') return { sync() {}, dispose() {} };
  const side = document.getElementById('side');
  if (!side) return { sync() {}, dispose() {} };

  ensureStyles();

  const section = document.createElement('section');
  section.dataset.characterSection = 'true';

  const heading = document.createElement('h2');
  const grid = document.createElement('div');
  grid.className = 'character-grid';
  grid.setAttribute('role', 'group');

  const buttons = new Map();
  for (const preset of CHARACTER_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn small';
    btn.dataset.character = preset.id;
    btn.textContent = preset.label;
    btn.addEventListener('click', () => {
      character.setPreset(preset.id);
      sync();
    });
    grid.appendChild(btn);
    buttons.set(preset.id, btn);
  }

  const controls = document.createElement('div');
  controls.className = 'character-controls';
  const chooseBtn = document.createElement('button');
  chooseBtn.id = 'chooseCharacter';
  chooseBtn.type = 'button';
  chooseBtn.className = 'btn small';

  const fileInput = document.createElement('input');
  fileInput.id = 'characterFile';
  fileInput.type = 'file';
  fileInput.accept = '.vrm,.glb,model/gltf-binary';
  fileInput.hidden = true;

  chooseBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    await character.loadLocalFile(file);
    sync();
  });
  controls.append(chooseBtn, fileInput);

  const statusEl = document.createElement('p');
  statusEl.id = 'characterStatus';
  statusEl.className = 'hint character-status';
  statusEl.setAttribute('role', 'status');

  const hintEl = document.createElement('p');
  hintEl.className = 'hint hint-fine';

  section.append(heading, grid, controls, statusEl, hintEl);

  const pianoBtn = side.querySelector('[data-piano-model="grand"]');
  const pianoSection = pianoBtn ? pianoBtn.closest('section') : null;
  if (pianoSection) {
    pianoSection.after(section);
  } else {
    side.appendChild(section);
  }

  function sync() {
    const lang = i18n?.lang || 'en';
    heading.textContent = characterText(lang, 'heading');
    grid.setAttribute('aria-label', characterText(lang, 'groupAria'));
    chooseBtn.textContent = characterText(lang, 'chooseFile');
    fileInput.setAttribute('aria-label', characterText(lang, 'fileAria'));
    hintEl.textContent = characterText(lang, 'hint');

    for (const [id, btn] of buttons.entries()) {
      const on = id === character.preset;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
      if (id === 'off') btn.textContent = characterText(lang, 'off');
    }

    const label = character.customName || (
      character.preset === 'off'
        ? characterText(lang, 'off')
        : resolveCharacterPreset(character.preset).label
    );
    let text = '';
    if (character.status === 'loading') {
      text = characterText(lang, 'statusLoading', { name: label });
    } else if (character.status === 'ready') {
      text = characterText(lang, 'statusReady', { name: label });
    } else if (character.status === 'error') {
      text = characterText(lang, 'statusError');
    }
    statusEl.textContent = text;
    statusEl.title = text;
  }

  character.onStatus = sync;
  const offLang = typeof i18n?.onChange === 'function' ? i18n.onChange(sync) : null;
  sync();

  return {
    sync,
    dispose() {
      if (typeof offLang === 'function') offLang();
      section.remove();
    },
  };
}
