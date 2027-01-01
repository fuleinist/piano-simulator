import * as THREE from 'three';
import { Scene } from './scene.js';
import { Piano } from './piano.js';
import { Bars } from './bars.js';
import { Hands } from './hands.js';
import { CharacterManager } from './character.js';
import { mountCharacterUI } from './characterui.js';
import { Player, loadAudioSettings, saveAudioSettings } from './player.js';
import { Recorder } from './recorder.js';
import { FramePreview } from './framepreview.js';
import { ScoreView } from './scoreui.js';
import { SONGS } from './songs.js';
import { SongPicker } from './songpicker.js';
import { LibraryStore, libraryAvailable } from './librarystore.js';
import { LibraryPanel } from './libraryui.js';
import {
  buildRecord, contentId, displayName, isQuotaError, sortRecords, stripExtension, toEntry,
} from './library.js';
import { SearchPanel } from './searchui.js';
import { internetArchive } from './sources/internetarchive.js';
import { musicBox, upcomingSpan } from './framing.js';
import { knobToSpeed, formatSpeed } from './speed.js';
import { KeyFx } from './fx.js';
import { KeyLabels } from './keylabels.js';
import { cyclePianoModel } from './pianopolicy.js';
import { roomForBackdrop } from './audiopolicy.js';
import { i18n } from './i18nui.js';

const $ = (id) => document.getElementById(id);
const canvas = $('stage');

const scene = await Scene.create(canvas);
scene.postfx.setBackdrop(scene.backdrop);
scene.postfx.applyDefaults(window.location.search);
const piano = new Piano(scene.scene);
const bars = new Bars(scene.scene);
const hands = new Hands(scene.scene);
const character = new CharacterManager(scene.scene, { hands, pianoModel: piano.state().model });
const player = new Player(piano, bars, hands);
// The effect that plays on a key when the piano presses it. It listens to the
// piano, so a strike from the piece and a strike from a seek both draw it.
const fx = new KeyFx(scene.scene);
piano.onPress = (midi, velocity) => {
  fx.burst(midi, velocity);
  // The bus carries the same strike to the backdrop's shaders.
  scene.midiBus.onPress(midi, velocity);
};
// A phone that locks its screen keeps the music. Safari suspends the audio
// context unless the page declares playback, and other browsers ignore this.
if (navigator.audioSession) navigator.audioSession.type = 'playback';
const recorder = new Recorder(canvas, scene);
const preview = new FramePreview(scene, $('framePreview'));
const score = new ScoreView({ root: $('score'), svg: $('scoreSvg') });
// Note-name letters on the fallboard and finger-number badges on the keybed,
// shown for the keys that are sounding. The toggle starts checked.
const keyLabels = new KeyLabels(scene.scene);
keyLabels.setVisible($('labelsToggle').checked);

// The paper takes the notes of every piece the player loads, and the bar lines
// that the file's own time signatures define.
player.onLoad = (p) => {
  score.setSong({ notes: p.notes, bars: p.barlines, meta: p.scoreMeta });
  keyLabels.load(p.notes);
};
// The toggle starts checked, so the paper starts on screen.
score.setVisible($('scoreToggle').checked);
// Solid paper starts off: the default sheet is translucent so the bars show through.
const solidPaperToggle = $('solidPaperToggle');
if (solidPaperToggle) {
  score.setSolidPaper(solidPaperToggle.checked);
  solidPaperToggle.addEventListener('change', (e) => score.setSolidPaper(e.target.checked));
}

// How long the recorder keeps rolling after the piece ends, in seconds. The
// sampler releases the final chord over about a second, so an instant stop
// would cut the sound off.
const RECORD_TAIL_S = 2;

// How a recording holds its view. A note that needs more room pulls the camera
// back three seconds before it lands, and the wider view is kept while any note
// in the next ten seconds still needs it. Both windows are off by a few
// seconds on purpose: a view that answers every chord makes a jittery video.
const FIT_OUT_S = 3;
const FIT_HOLD_S = 10;

/**
 * The two boxes a capture must hold in frame: the keys that arrive inside the
 * three second lead, and the keys that arrive inside the ten second hold.
 * Both start from the keys the piece holds down now. Null when nothing is
 * pressed, so the fit lets the view back to the one the player chose.
 */
function fitBoxes() {
  const held = [...player.active.keys()];
  const near = upcomingSpan(player.notes, player.time, player.time + FIT_OUT_S);
  const wide = upcomingSpan(player.notes, player.time, player.time + FIT_HOLD_S);
  return {
    box: musicBox(near ? [...held, ...near] : held),
    hold: musicBox(wide ? [...held, ...wide] : held),
  };
}

// --- Song library --------------------------------------------------------
// Everything the picker lists is an entry with a stable id, so a built-in file
// and a stored MIDI share one code path. A built-in reads its bytes from
// /midi/<file>; a stored entry reads them from IndexedDB by content hash.
const BUILTIN = SONGS.map((s) => ({
  id: `builtin:${s.file}`, kind: 'builtin', file: s.file, title: s.title, composer: s.composer,
}));

const store = new LibraryStore();
let libraryReady = false;
let records = [];          // stored records, most recently played first
let currentEntry = null;   // the entry the player holds
let persistAsked = false;

const picker = new SongPicker({
  input: $('songSearch'),
  listbox: $('songListbox'),
  onSelect: (item) => loadEntry(item),
});

const panel = new LibraryPanel({
  dialog: $('libraryDialog'),
  list: $('libList'),
  summary: $('libSummary'),
  storage: $('libStorage'),
  empty: $('libEmpty'),
  onLoad: (key) => {
    const record = records.find((r) => r.id === key);
    if (record) loadEntry(toEntry(record));
  },
  onRename: (key, changes) => renameRecord(key, changes),
  onDelete: (key) => deleteRecord(key),
});

const search = new SearchPanel({
  dialog: $('searchDialog'),
  form: $('searchForm'),
  input: $('searchInput'),
  status: $('searchStatus'),
  results: $('searchResults'),
  providers: [internetArchive],
  onLoad: (result) => loadRemote(result),
  onSave: (result) => saveRemote(result),
});

// The pedals that the piece carries, for the song label. A piece with no
// pedal events adds nothing.
const pedalNote = (pedals) => (pedals && pedals.length ? ` · pedal: ${pedals.join(', ')}` : '');

function renderPicker() {
  const groups = [{ label: 'Built-in', items: BUILTIN }];
  if (records.length) groups.push({ label: 'My MIDI files', items: records.map(toEntry) });
  picker.setGroups(groups);
}

async function refreshLibrary() {
  if (libraryReady) {
    try {
      records = sortRecords(await store.list());
    } catch (e) {
      // A broken database must not take the app down: the built-in list still
      // works, and the next import reports the failure.
      libraryReady = false;
      console.warn('The local library is unavailable:', e);
    }
  }
  renderPicker();
  panel.setRecords(records);
}

/**
 * Load an entry, whether it is built in or stored. A stored file keeps the
 * exact bytes that were imported, so it plays as it did on the first import.
 */
async function loadEntry(entry) {
  currentEntry = entry;
  picker.setSelection(entry.id);
  $('loaderText').textContent = `Loading ${entry.title}…`;
  $('loader').classList.remove('hide');
  try {
    const info = entry.kind === 'local'
      ? await loadStored(entry)
      : await player.loadSong(entry);
    $('songLabel').textContent = `${info.title} · ${info.notes} notes${pedalNote(info.pedals)}`;
  } catch (e) {
    $('songLabel').textContent = `Failed to load ${entry.title}: ${e.message}`;
  }
  maybeHideLoader();
}

async function loadStored(entry) {
  const record = await store.get(entry.key);
  if (!record) throw new Error('this file is no longer in your library');
  const info = await player.loadBuffer(record.bytes, displayName(record));
  // Recency drives the picker order, but it must not hold up playback.
  store.touch(entry.key).then(refreshLibrary).catch(() => {});
  return info;
}

$('loadBtn').addEventListener('click', () => $('fileInput').click());
$('libraryBtn').addEventListener('click', async () => {
  panel.open(records, libraryReady ? await store.estimate() : null);
});
$('libClose').addEventListener('click', () => panel.close());
$('libDone').addEventListener('click', () => panel.close());
$('libImport').addEventListener('click', () => {
  panel.close();
  $('fileInput').click();
});
$('searchBtn').addEventListener('click', () => search.open());
$('searchClose').addEventListener('click', () => search.close());
$('searchDone').addEventListener('click', () => search.close());

$('fileInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) await importFiles(files);
});

async function importFiles(files) {
  const results = [];
  for (const file of files) {
    results.push(await importFile(file));
  }
  if (results.length > 1) {
    const saved = results.filter((r) => r.saved).length;
    $('songLabel').textContent = `${saved} of ${results.length} files saved to your library`;
  }
}

/**
 * Import one file: parse it, store it under its content hash, then play it.
 * The parse comes first, so an invalid file never reaches the library.
 */
async function importFile(file) {
  $('loaderText').textContent = `Loading ${file.name}…`;
  $('loader').classList.remove('hide');
  try {
    const bytes = await file.arrayBuffer();
    const info = await player.loadBuffer(bytes, stripExtension(file.name));
    const label = `${info.title} · ${info.notes} notes${pedalNote(info.pedals)}`;

    if (!libraryReady) {
      currentEntry = null;
      picker.clearSelection();
      $('songLabel').textContent = `${label} · not saved, this browser has no local library`;
      return { saved: false };
    }

    const id = await contentId(bytes);
    const existing = await store.get(id);
    if (existing) {
      await store.touch(id);
      const entry = toEntry(existing);
      currentEntry = entry;
      await refreshLibrary();
      picker.setSelection(entry.id);
      $('songLabel').textContent = `${label} · already in your library`;
      return { saved: true };
    }

    const record = buildRecord({ id, name: file.name, bytes, info });
    try {
      await store.put(record);
    } catch (err) {
      if (!isQuotaError(err)) throw err;
      currentEntry = null;
      picker.clearSelection();
      $('songLabel').textContent = `${label} · not saved, browser storage is full. Delete a file in Library and try again.`;
      return { saved: false };
    }

    // Ask the browser to keep the library once, not on every import.
    if (!persistAsked) {
      persistAsked = true;
      store.persist().catch(() => {});
    }

    const entry = toEntry(record);
    currentEntry = entry;
    await refreshLibrary();
    picker.setSelection(entry.id);
    $('songLabel').textContent = `${label} · saved to your library`;
    return { saved: true };
  } catch (err) {
    picker.clearSelection();
    $('songLabel').textContent = `Invalid MIDI: ${err.message}`;
    return { saved: false };
  } finally {
    maybeHideLoader();
  }
}

/**
 * Play a remote result. The bytes pass through the proxy, then take the same
 * path as a local file, so notes, hands and pedals behave the same.
 */
async function loadRemote(result) {
  $('loaderText').textContent = `Downloading ${result.title}…`;
  $('loader').classList.remove('hide');
  try {
    const bytes = await internetArchive.fetchMidi(result);
    const info = await player.loadBuffer(bytes, result.composer ? `${result.title} — ${result.composer}` : result.title);
    currentEntry = null;
    picker.clearSelection();
    $('songLabel').textContent = `${info.title} · ${info.notes} notes${pedalNote(info.pedals)} · ${result.source}`;
    search.close();
    return info;
  } finally {
    maybeHideLoader();
  }
}

/** Download a remote result and keep it in the local library. */
async function saveRemote(result) {
  if (!libraryReady) throw new Error('this browser has no local library');
  $('loaderText').textContent = `Downloading ${result.title}…`;
  $('loader').classList.remove('hide');
  try {
    const bytes = await internetArchive.fetchMidi(result);
    const info = await player.loadBuffer(bytes, result.title);
    const id = await contentId(bytes);
    const existing = await store.get(id);
    if (!existing) {
      const record = buildRecord({ id, name: `${result.title}.mid`, bytes, info });
      await store.put(record);
      if (!persistAsked) { persistAsked = true; store.persist().catch(() => {}); }
    }
    const record = await store.get(id);
    const entry = toEntry(record);
    currentEntry = entry;
    await refreshLibrary();
    picker.setSelection(entry.id);
    $('songLabel').textContent = `${displayName(entry)} · ${info.notes} notes${pedalNote(info.pedals)} · saved to your library`;
    return entry;
  } finally {
    maybeHideLoader();
  }
}

async function renameRecord(key, { title, composer }) {
  try {
    const record = await store.get(key);
    if (!record) return;
    await store.put({ ...record, title, composer });
    if (currentEntry && currentEntry.key === key) {
      currentEntry = { ...currentEntry, title, composer };
      $('songLabel').textContent = `${displayName(currentEntry)} · ${player.notes.length} notes${pedalNote(player.pedalsUsed)}`;
    }
    await refreshLibrary();
    picker.setSelection(currentEntry && currentEntry.key === key ? currentEntry.id : picker.selectedId);
  } catch (e) {
    console.warn('The rename failed:', e);
  }
}

async function deleteRecord(key) {
  const wasLoaded = currentEntry && currentEntry.kind === 'local' && currentEntry.key === key;
  try {
    await store.delete(key);
  } catch (e) {
    console.warn('The delete failed:', e);
    return;
  }
  if (wasLoaded) {
    player.pause();
    currentEntry = null;
    picker.clearSelection();
    $('songLabel').textContent = 'That file was removed from your library';
  }
  await refreshLibrary();
}

async function initLibrary() {
  if (!libraryAvailable()) {
    renderPicker();
    return;
  }
  try {
    await store.open();
    libraryReady = true;
    await refreshLibrary();
  } catch (e) {
    console.warn('The local library is unavailable; imports play but are not kept.', e);
    renderPicker();
  }
}

function maybeHideLoader() {
  if (player.ready && player.notes.length) $('loader').classList.add('hide');
}

// --- Transport -----------------------------------------------------------
const fmt = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
let seeking = false;
let lastPedalText = '';

player.onState = (p) => {
  $('playBtn').textContent = p.playing ? '❚❚' : '▶';
  $('seek').max = 1000;
};

$('playBtn').addEventListener('click', () => player.toggle());
$('seek').addEventListener('pointerdown', () => { seeking = true; });
window.addEventListener('pointerup', () => { seeking = false; commitSpeed(); });
$('seek').addEventListener('input', (e) => player.seek((e.target.value / 1000) * player.duration));

// The speed knob. The label follows the knob while it moves, and the tempo
// changes once, when the drag ends. A change drops the notes that are already
// on the audio clock and places them again, so one change per pointer move made
// the music stutter: the queue was cut and rebuilt many times a second.
const speedKnob = $('speed');
function showSpeed() {
  const text = formatSpeed(knobToSpeed(speedKnob.value));
  $('speedLabel').textContent = text;
  speedKnob.setAttribute('aria-valuetext', text);
}
function commitSpeed() {
  const speed = knobToSpeed(speedKnob.value);
  if (speed !== player.speed) player.setSpeed(speed);
}
speedKnob.addEventListener('input', showSpeed);
speedKnob.addEventListener('change', () => { showSpeed(); commitSpeed(); });
// A browser may restore the knob after a reload. Take the knob as the truth, so
// the label and the tempo agree from the first frame.
showSpeed();
commitSpeed();
$('loopToggle').addEventListener('change', (e) => { player.loop = e.target.checked; });
$('volume').addEventListener('input', (e) => { player.gain.gain.value = parseFloat(e.target.value); });

// --- Sound presets (Voice, Lid & Room) -----------------------------------
const audioSettings = loadAudioSettings();
function syncSoundUI() {
  document.querySelectorAll('[data-sound-voice]').forEach((b) => {
    const on = b.dataset.soundVoice === audioSettings.voice;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  document.querySelectorAll('[data-sound-lid]').forEach((b) => {
    const on = b.dataset.soundLid === audioSettings.lid;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  document.querySelectorAll('[data-sound-room]').forEach((b) => {
    const on = b.dataset.soundRoom === audioSettings.room;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  const matchToggle = $('matchBackdropToggle');
  if (matchToggle) matchToggle.checked = audioSettings.matchBackdrop;
}
function applySoundVoice(voiceId, persist = true) {
  audioSettings.voice = player.setVoice(voiceId);
  if (persist) saveAudioSettings(audioSettings);
  syncSoundUI();
}
function applySoundLid(lidPosition, persist = true) {
  audioSettings.lid = player.setLid(lidPosition);
  if (persist) saveAudioSettings(audioSettings);
  syncSoundUI();
}
function applySoundRoom(roomId, persist = true) {
  audioSettings.room = player.setRoom(roomId);
  if (persist) saveAudioSettings(audioSettings);
  syncSoundUI();
}
document.querySelectorAll('[data-sound-voice]').forEach((b) => {
  b.addEventListener('click', () => applySoundVoice(b.dataset.soundVoice));
});
document.querySelectorAll('[data-sound-lid]').forEach((b) => {
  b.addEventListener('click', () => applySoundLid(b.dataset.soundLid));
});
document.querySelectorAll('[data-sound-room]').forEach((b) => {
  b.addEventListener('click', () => {
    audioSettings.matchBackdrop = false;
    applySoundRoom(b.dataset.soundRoom);
  });
});
$('matchBackdropToggle')?.addEventListener('change', (e) => {
  audioSettings.matchBackdrop = e.target.checked;
  if (audioSettings.matchBackdrop) {
    audioSettings.room = player.setRoom(roomForBackdrop(scene.backdrop.id));
  }
  saveAudioSettings(audioSettings);
  syncSoundUI();
});
applySoundVoice(audioSettings.voice, false);
applySoundLid(audioSettings.lid, false);
applySoundRoom(audioSettings.matchBackdrop ? roomForBackdrop(scene.backdrop.id) : audioSettings.room, false);
$('handsToggle').addEventListener('change', (e) => hands.setVisible(e.target.checked));
$('barsToggle').addEventListener('change', (e) => bars.setVisible(e.target.checked));
$('pedalsToggle').addEventListener('change', (e) => bars.setPedalsVisible(e.target.checked));
$('scoreToggle').addEventListener('change', (e) => score.setVisible(e.target.checked));
$('labelsToggle').addEventListener('change', (e) => keyLabels.setVisible(e.target.checked));

// --- View ----------------------------------------------------------------
let activeViewPreset = 'top';
function setViewPreset(name) {
  activeViewPreset = name;
  scene.setPreset(name);
}
// A drag, wheel or pan leaves the preset. The character must come back opaque
// with its head once the user orbits away from `top` or `close`.
scene.controls.addEventListener('start', () => { activeViewPreset = 'free'; });
document.querySelectorAll('[data-view]').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('[data-view]').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    setViewPreset(b.dataset.view);
  });
});

// The backdrop under the piano. One row of buttons, and the B key cycles
// through the scenes in order, so a player can try them without the panel.
let videoSelection = 0;
function setBackdrop(id) {
  videoSelection++;
  scene.setBackdrop(id);
  syncBackdropUI();
  if (audioSettings.matchBackdrop) applySoundRoom(roomForBackdrop(scene.backdrop.id), false);
}
function syncBackdropUI() {
  document.querySelectorAll('[data-backdrop]').forEach((b) => {
    const on = b.dataset.backdrop === scene.backdrop.id;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  syncVideoUI();
}
document.querySelectorAll('[data-backdrop]').forEach((b) => {
  b.addEventListener('click', () => setBackdrop(b.dataset.backdrop));
  // Hover or keyboard focus warms a deferred world (Nebula) so the click is
  // instant; the world is never compiled at page load.
  const warm = () => scene.backdrop.prewarm(b.dataset.backdrop);
  b.addEventListener('pointerenter', warm);
  b.addEventListener('focus', warm);
});
function syncVideoUI() {
  const video = scene.backdrop.video;
  const active = scene.backdrop.id === 'video';
  $('videoBackdrop').disabled = !video.loaded;
  $('videoBackdrop').classList.toggle('active', active);
  $('videoBackdrop').setAttribute('aria-pressed', String(active));
  $('clearVideo').disabled = !video.loaded && video.status === 'empty';
  const status = $('videoStatus');
  const text = video.status === 'ready'
    ? i18n.t('backdrop.videoReady', { name: video.filename })
    : i18n.t(`backdrop.video${video.status[0].toUpperCase()}${video.status.slice(1)}`);
  status.textContent = text;
  status.title = text;
}
scene.backdrop.onVideoChange = syncBackdropUI;
i18n.onChange(syncVideoUI);
$('chooseVideo').addEventListener('click', () => $('videoFile').click());
$('videoBackdrop').addEventListener('click', () => setBackdrop('video'));
$('clearVideo').addEventListener('click', () => scene.backdrop.video.clear());
$('videoFile').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const selection = ++videoSelection;
  if (await scene.backdrop.video.load(file) && selection === videoSelection) setBackdrop('video');
});
syncVideoUI();
document.querySelectorAll('[data-orbit]').forEach((b) => {
  b.addEventListener('click', () => scene.orbitBy(Number(b.dataset.orbit)));
});
$('zoomIn').addEventListener('click', () => scene.zoomBy(0.8));
$('zoomOut').addEventListener('click', () => scene.zoomBy(1.25));

// --- Piano style & finish -------------------------------------------------
const pianoColour = $('pianoColor');
function syncPianoUI() {
  const st = piano.state();
  document.querySelectorAll('[data-piano-model]').forEach((b) => {
    const on = b.dataset.pianoModel === st.model;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  document.querySelectorAll('[data-piano-finish]').forEach((b) => {
    const on = b.dataset.pianoFinish === st.finish;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  if (pianoColour) pianoColour.value = st.color;
}
document.querySelectorAll('[data-piano-model]').forEach((b) => {
  b.addEventListener('click', () => {
    piano.setModel(b.dataset.pianoModel);
    character.setPianoModel(piano.state().model);
    syncPianoUI();
  });
});
document.querySelectorAll('[data-piano-finish]').forEach((b) => {
  b.addEventListener('click', () => {
    piano.setFinish(b.dataset.pianoFinish);
    syncPianoUI();
  });
});
pianoColour.addEventListener('input', (e) => {
  if (piano.setBodyColor(e.target.value)) syncPianoUI();
  else e.target.value = piano.state().color;
});
syncPianoUI();
const characterUI = mountCharacterUI(character, i18n);

// --- Key FX ---------------------------------------------------------------
// The effect on a pressed key. One row of buttons, a colour, and the F key
// cycles through the effects. Each effect keeps its own colour, so the picker
// shows the colour of the effect on screen.
const fxColour = $('fxColor');
function setFx(id) {
  fx.setEffect(id);
  fxColour.value = fx.colour;
  document.querySelectorAll('[data-fx]').forEach((b) => {
    const on = b.dataset.fx === fx.effect;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
}
document.querySelectorAll('[data-fx]').forEach((b) => {
  b.addEventListener('click', () => setFx(b.dataset.fx));
});
fxColour.addEventListener('input', (e) => {
  // A colour the effect cannot take leaves the picker on the current colour.
  if (!fx.setColour(e.target.value)) e.target.value = fx.colour;
});
// The page opens with no effect. The buttons and the picker take that state.
setFx('off');

// --- Record --------------------------------------------------------------
recorder.onState = (r) => {
  const b = $('recordBtn');
  b.classList.toggle('on', r.recording);
  b.textContent = r.recording ? '■ Stop recording' : '● Record video';
  // The shape cannot change while a capture runs, so lock the buttons.
  document.querySelectorAll('[data-frame]').forEach((x) => { x.disabled = r.recording; });
  // A capture holds the canvas only, so the paper must not claim a place in
  // the file. It comes back as soon as the capture stops.
  score.setRecording(r.recording);
  if (r.stopping) $('recHint').textContent = 'Finishing the last chord…';
  else if (r.recording) $('recHint').textContent = `Recording ${recorder.frame}. Press Stop to save now.`;
  else $('recHint').textContent = 'Saves a WebM with audio. Stops when the piece ends. The camera pulls back to keep the hands in frame.';
};
$('recordBtn').addEventListener('click', () => { preview.clear(); recorder.toggle(); });

document.querySelectorAll('[data-frame]').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('[data-frame]').forEach((x) => x.classList.toggle('active', x === b));
    recorder.frame = b.dataset.frame;
    // Show the frame for a few seconds, so the shape can be checked first.
    preview.show(recorder.frame);
    $('recHint').textContent = `Records at ${recorder.frame}. Stops when the piece ends.`;
  });
});

// A recording follows the piece: it stops itself a moment after the last note.
player.onEnd = () => {
  if (recorder.recording) recorder.stopIn(RECORD_TAIL_S);
};

// --- Keyboard ------------------------------------------------------------
// No shortcut may fire while the player is typing in a field or picking a
// piece. The song picker keeps its own keys (arrows, Home/End, Enter, Escape)
// on the input, so the guard covers the whole combobox, not just <input>.
const isTypingTarget = (target) => {
  if (!(target instanceof Element)) return false;
  if (target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return true;
  return target.closest('#songPicker') !== null;
};

window.addEventListener('keydown', (e) => {
  if (isTypingTarget(e.target)) return;
  switch (e.code) {
    case 'Space': e.preventDefault(); player.toggle(); break;
    case 'ArrowLeft': scene.panBy(-3); break;
    case 'ArrowRight': scene.panBy(3); break;
    case 'Equal': case 'NumpadAdd': scene.zoomBy(0.8); break;
    case 'Minus': case 'NumpadSubtract': scene.zoomBy(1.25); break;
    case 'KeyL': $('loopToggle').checked = player.loop = !player.loop; break;
    case 'KeyM': $('scoreToggle').checked = !$('scoreToggle').checked; score.setVisible($('scoreToggle').checked); break;
    case 'KeyP': $('pedalsToggle').checked = !$('pedalsToggle').checked; bars.setPedalsVisible($('pedalsToggle').checked); break;
    case 'KeyK': $('labelsToggle').checked = !$('labelsToggle').checked; keyLabels.setVisible($('labelsToggle').checked); break;
    case 'KeyB': scene.backdrop.cycle(); setBackdrop(scene.backdrop.id); break;
    case 'KeyG': piano.setModel(cyclePianoModel(piano.state().model)); character.setPianoModel(piano.state().model); syncPianoUI(); break;
    case 'KeyC': character.cycle(); characterUI.sync(); break;
    case 'KeyF': setFx(fx.settings.cycle()); break;
    case 'KeyR': preview.clear(); recorder.toggle(); break;
    case 'Digit1': setViewPreset('top'); break;
    case 'Digit2': setViewPreset('perform'); break;
    case 'Digit3': setViewPreset('front'); break;
    case 'Digit4': setViewPreset('side'); break;
    case 'Digit5': setViewPreset('close'); break;
  }
});

// --- Controls sheet ------------------------------------------------------
// A narrow screen has no room for the side panel, so the panel opens as a
// sheet over the stage. The Controls button and the scrim both toggle it, and
// Escape closes it. A wide screen ignores the state: the panel is always open.
const sidePanel = $('side');
const panelBtn = $('panelBtn');
const panelScrim = $('panelScrim');
const sheetOpen = () => sidePanel.dataset.open === 'true';

function setSheet(open) {
  sidePanel.dataset.open = String(open);
  panelBtn.setAttribute('aria-expanded', String(open));
  panelScrim.hidden = !open;
}

panelBtn.addEventListener('click', () => setSheet(!sheetOpen()));
$('panelClose').addEventListener('click', () => setSheet(false));
panelScrim.addEventListener('click', () => setSheet(false));
window.addEventListener('keydown', (e) => {
  if (e.code === 'Escape' && sheetOpen()) setSheet(false);
});

window.addEventListener('resize', () => {
  scene.resize();
  preview.refresh();
  sizePaper();
  // A rotation to a wide window shows the panel in the corner, so the sheet
  // must not leave its scrim behind.
  if (sheetOpen() && window.innerWidth > 720) setSheet(false);
});

// The paper sits under the header, whose height changes with the layout. The
// measured edge keeps the paper clear of it at every width.
function sizePaper() {
  const top = $('topbar').getBoundingClientRect().bottom;
  document.documentElement.style.setProperty('--score-top', `${Math.round(top + 8)}px`);
  score.resize();
}
sizePaper();

// --- Main loop -----------------------------------------------------------
const clock = new THREE.Clock();
// A hidden tab draws no frames, and a locked phone stops drawing them too. The
// audio pump runs on a timer so the music keeps its notes while the page is out
// of sight, and the audio clock keeps the time. Two seconds of look-ahead
// covers the one tick a second that a hidden tab allows a timer.
setInterval(() => player.pump(), 250);

// Pre-allocated pedal input scratch so the frame loop allocates nothing.
const pedalInput = { unaCorda: false, sostenuto: false, damper: false };
const tipPositions = new Float32Array(30);
const characterFrameState = {
  hands,
  pedals: pedalInput,
  camera: scene.camera,
  preset: activeViewPreset,
  energy: 0,
};

function frame() {
  const dt = Math.min(clock.getDelta(), 0.05);
  player.update(dt);
  // Following presets need this frame's hand position before the camera moves.
  scene.setFocus(hands.centerX());
  // A capture holds the pressed keys in its frame, whatever shape it takes.
  const fit = recorder.recording ? fitBoxes() : { box: null, hold: null };
  scene.setFitBox(fit.box, fit.hold);
  scene.update(dt);
  // The damper pedal lifts the dampers, so the bus slows the keys' decay
  // while it is down. The same reading drives the 3D pedals and label below.
  const down = player.pedalState.active();
  pedalInput.unaCorda = down.includes('soft');
  pedalInput.sostenuto = down.includes('sostenuto');
  pedalInput.damper = down.includes('damper');
  piano.setPedals(pedalInput);
  const tipCount = hands.fillTipPositions(tipPositions);
  piano.setFingertipPositions(tipPositions, tipCount, hands.getOpacity());
  piano.update(dt);
  characterFrameState.energy = Math.min(1, player.active.size / 6);
  characterFrameState.preset = activeViewPreset;
  character.update(dt, characterFrameState);
  // The point size comes from the camera and the drawing buffer this frame.
  fx.update(dt, scene.camera, scene.renderer);
  score.update(player.time);
  keyLabels.update(player.time);
  scene.midiBus.setSustain(down.includes('damper'));
  scene.midiBus.update(dt);
  // A recording needs the backdrop on every frame, not at the phone cadence.
  scene.render(recorder.recording);
  if (!seeking && player.duration) {
    $('seek').value = Math.round((player.time / player.duration) * 1000);
  }
  $('timeLabel').textContent = `${fmt(player.time)} / ${fmt(player.duration)}`;
  // Show the pedals that are down. The text changes only on a pedal event, so
  // the frame loop does not write the DOM on every frame.
  const pedalText = down.length ? `Pedal: ${down.join(' + ')}` : '';
  if (pedalText !== lastPedalText) {
    $('pedalLabel').textContent = pedalText;
    lastPedalText = pedalText;
  }
  requestAnimationFrame(frame);
}

// Boot: open the library, load the first piece, then reveal once samples are ready.
initLibrary()
  .then(() => loadEntry(BUILTIN[0]))
  .then(() => {
    const wait = setInterval(() => { if (player.ready) { maybeHideLoader(); clearInterval(wait); } }, 120);
  });
frame();

// Debug/test handle (harmless in production).
window.__piano = {
  player, scene, piano, bars, hands, character, recorder, preview, score, keyLabels, THREE, picker, store, panel, search, fx,
  postfx: scene.postfx,
  library: () => ({ ready: libraryReady, records, currentEntry }),
};
