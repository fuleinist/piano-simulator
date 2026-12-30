// Page and deploy-config tests. Run: node --test tests/page.test.mjs
//
// These guard the two things a reader of the repo cannot see break from a unit
// test: the repository link in the header, and the deploy wiring that keeps the
// published site in step with main.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const html = read('index.html');
const pkg = JSON.parse(read('package.json'));
const css = read('src/styles.css');
const workflow = read('.github/workflows/deploy.yml');

// wrangler.jsonc allows comments, so drop the line comments before parsing.
const wrangler = JSON.parse(
  read('wrangler.jsonc')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, ''),
);

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`${name}="([^"]*)"`));
  return m ? m[1] : null;
};

test('the header links to the repository', () => {
  const anchor = html.match(/<a\b[^>]*class="icon-link"[^>]*>/);
  assert.ok(anchor, 'index.html carries no .icon-link anchor');

  const href = attr(anchor[0], 'href');
  assert.ok(href, 'the repository link has no href');
  const remote = pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
  assert.equal(href.replace(/\.git$/, ''), remote, 'header link and package.json repository disagree');

  // A link that leaves the page needs its own tab and no opener access.
  assert.equal(attr(anchor[0], 'target'), '_blank');
  assert.match(attr(anchor[0], 'rel') || '', /noopener/);
  // The icon carries no text, so it needs a label for a screen reader.
  assert.ok(attr(anchor[0], 'aria-label'), 'the icon link needs an aria-label');
  assert.equal(attr(anchor[0], 'aria-label'), attr(anchor[0], 'title'));
});

test('the icon link is styled and sits in the top bar', () => {
  assert.match(css, /\.icon-link\s*\{/, 'no .icon-link rule in styles.css');
  const header = html.slice(html.indexOf('<header id="topbar"'), html.indexOf('</header>'));
  assert.ok(header.includes('class="icon-link"'), 'the link belongs in the top bar');
});

test('the song picker is a searchable combobox, not a native select', () => {
  assert.doesNotMatch(html, /<select\b[^>]*\bid="songSelect"/, 'the native select is still in index.html');

  const inputTag = html.match(/<input\b[^>]*\bid="songSearch"[^>]*>/);
  assert.ok(inputTag, 'index.html carries no #songSearch input');
  const tag = inputTag[0];

  // WAI-ARIA 1.2 combobox: the input keeps focus and drives a listbox popup.
  assert.ok(attr(tag, 'aria-label'), 'the picker needs an accessible name');
  assert.equal(attr(tag, 'aria-expanded'), 'false', 'the popup starts closed');
  assert.equal(attr(tag, 'aria-autocomplete'), 'list');
  assert.ok(/\brole="combobox"/.test(tag), 'the input declares no combobox role');

  const popup = html.match(/<div\b[^>]*\brole="listbox"[^>]*>/);
  assert.ok(popup, 'index.html carries no listbox popup');
  assert.equal(attr(popup[0], 'id'), attr(tag, 'aria-controls'), 'aria-controls must name the listbox');
  assert.ok(/\bhidden\b/.test(popup[0]), 'the listbox must start hidden');

  // A styleable popup and touch-sized rows.
  assert.match(css, /\.cb-list\s*\{/, 'no .cb-list rule in styles.css');
  assert.match(css, /\.cb-option\s*\{/, 'no .cb-option rule in styles.css');
});

test('the global shortcuts do not fire while the picker has focus', () => {
  const main = read('src/main.js');
  assert.doesNotMatch(main, /\$\(['"]songSelect['"]\)/, 'main.js still drives the removed select');
  // The guard must cover the combobox, not only <input>: the popup and the
  // container sit outside a tag-name check.
  assert.match(main, /isTypingTarget/, 'main.js has no typing guard');
  const guard = main.slice(main.indexOf('const isTypingTarget'), main.indexOf('window.addEventListener(\'keydown\''));
  assert.match(guard, /#songPicker/, 'the typing guard does not cover the song picker');
  assert.match(guard, /input, textarea, select/, 'the typing guard dropped the plain field check');
});

test('the view pad spins the pan around the zoom pair', () => {
  // Pan is an angle spin and not a slide, so each press carries its degrees.
  const pads = [...html.matchAll(/<button\b[^>]*\bdata-orbit="([^"]+)"[^>]*>/g)];
  assert.equal(pads.length, 2, 'index.html needs two pan spins');
  assert.deepEqual(pads.map((m) => m[1]).sort(), ['-12', '12'], 'the pan pair needs both directions');
  for (const m of pads) {
    // An icon-only button carries no text for a screen reader.
    assert.ok(attr(m[0], 'aria-label'), 'every pan spin needs an aria-label');
    assert.equal(attr(m[0], 'aria-label'), attr(m[0], 'title'));
  }
  // The two circle arrows carry the meaning, and the icon needs no label of
  // its own because the button names the action.
  assert.match(html, /<circle\b[^>]*\bcx="8"[^>]*\bcy="8"[^>]*\br="5"[^>]*\bstroke-dasharray=/,
    'no circle-arrow mark in index.html');
  assert.match(html, /<path\b[^>]*\bd="M8\.3 1\.8L10\.5 3L8\.3 4\.2Z"/,
    'the circle arrow needs its head');
  assert.equal((html.match(/scale\(-1,1\) translate\(-16,0\)/g) || []).length, 1,
    'one circle arrow must be the mirrored copy');

  const open = html.indexOf('<div class="viewpad">');
  assert.ok(open > 0, 'index.html carries no .viewpad');
  const pad = html.slice(open, html.indexOf('</div>', open));
  assert.ok(pad.includes('id="zoomIn"') && pad.includes('id="zoomOut"'), 'the zoom pair belongs in the pad');
  assert.match(css, /\.viewpad\s*\{/, 'no .viewpad rule in styles.css');

  const main = read('src/main.js');
  assert.match(main, /\[data-orbit\]/, 'main.js does not wire the pan spins');
  assert.match(main, /scene\.orbitBy\(/, 'main.js calls no orbit spin');
});

test('a camera gesture keeps the view it reaches', () => {
  const scene = read('src/scene.js');
  assert.match(scene, /orbitBy\(deg\)/, 'scene.js has no orbit spin');
  // A spin turns the angle and keeps the distance.
  const spin = scene.slice(scene.indexOf('orbitBy(deg)'), scene.indexOf('zoomBy(factor)'));
  assert.match(spin, /_base\.pos/, 'a spin must move the anchor');
  assert.doesNotMatch(spin, /radius|distance/i, 'a spin must not change the distance');
  assert.match(scene, /_settling/, 'scene.js has no travel flag');

  // The anchor must not be taken from the camera before the gesture runs.
  // That copy is the view the gesture started from, so the preset lerp pulls
  // the view back and every drag, zoom, or spin is lost.
  const start = scene.indexOf("addEventListener('start'");
  const end = scene.indexOf("addEventListener('end'");
  assert.ok(start > 0 && end > start, 'scene.js has no gesture handlers');
  const handler = scene.slice(start, end);
  assert.doesNotMatch(handler, /_syncBaseFromCamera/,
    'the anchor is taken before the gesture runs, so the gesture snaps back');
  // An idle frame holds the anchor on the view on screen. A recording fit is
  // the one more reason to move, and it stops as soon as the box fits again.
  assert.match(scene, /if \(!this\._settling && !follow && !fitting\)/,
    'scene.js has no idle frame that leaves the camera alone');
});

test('a recording frame holds the keys the hands press', () => {
  const scene = read('src/scene.js');
  const main = read('src/main.js');
  const framing = read('src/framing.js');
  const recorder = read('src/recorder.js');

  // The frame is a shape only: the fit is what keeps the music inside it.
  assert.match(scene, /setFitBox\(/, 'scene.js has no recording fit');
  assert.match(scene, /_fitNeed\(this\._fitBox\)/, 'the fit must be measured against the pressed keys');
  // The camera never zooms in past the view the player chose, so the pull-back
  // is a lower bound on the distance and not a new anchor.
  assert.match(framing, /Math\.max\(1, fitDistance\(box, view\) \/ distance\)/,
    'the fit must not zoom in past the chosen view');
  // The view lift moves the subject down the frame, so one module owns it.
  assert.match(framing, /export const VIEW_LIFT/, 'framing.js does not carry the view lift');
  assert.doesNotMatch(scene, /const VIEW_LIFT\s*=/, 'scene.js keeps a second copy of the view lift');
  assert.match(scene, /VIEW_LIFT, fitScale, nextFit/, 'scene.js does not read the lift from framing.js');

  // A steady view comes from the committed fit, not from the need of the
  // frame: the need changes with every chord, the commitment does not.
  assert.match(scene, /nextFit\(this\._fitState, out, hold, dt\)/,
    'the camera chases the need of the frame instead of a committed value');
  assert.match(framing, /export function nextFit/, 'framing.js has no committed fit');

  // A fit only exists while a capture runs. It widens on a three second lead,
  // and it stays wide while the next ten seconds still need it.
  assert.match(main, /const FIT_OUT_S = 3;/, 'the widen lead is not three seconds');
  assert.match(main, /const FIT_HOLD_S = 10;/, 'the widen hold is not ten seconds');
  assert.match(main, /scene\.setFitBox\(fit\.box, fit\.hold\)/,
    'main.js does not hand both windows to the fit');
  assert.match(framing, /export function upcomingSpan/, 'framing.js has no lead window');

  // A capture must start with live audio: a MediaRecorder never adds a track
  // later, and a context that is still suspended records silence.
  assert.match(recorder, /await this\._resumeAudio\(\)/, 'the recorder does not resume the audio context');
  const start = recorder.slice(recorder.indexOf('async start()'), recorder.indexOf('new MediaRecorder'));
  assert.match(start, /await this\._resumeAudio\(\)/,
    'the audio context must be running before the recorder is built');

  // The hint is the only place a player learns the camera moves on its own.
  assert.match(html, /The camera pulls back to keep the hands in frame/,
    'index.html does not mention the recording fit');
  assert.match(main, /The camera pulls back to keep the hands in frame/,
    'main.js restores a hint that does not mention the fit');
});

test('a hidden tab keeps the music, and only a control stops it', () => {
  const player = read('src/player.js');
  const main = read('src/main.js');
  const clock = read('src/clock.js');
  const schedule = read('src/schedule.js');

  // The time comes from the audio clock, so a frame that arrives late, or not
  // at all, cannot slow the piece down.
  assert.match(player, /Tone\.getContext\(\)\.currentTime/, 'the player does not read the audio clock');
  assert.doesNotMatch(player, /this\.time \+= dt/, 'the player still adds up frame time');
  assert.match(clock, /clockFor\(/, 'the clock cannot place a music time on the audio clock');

  // The notes are placed on the audio clock before they sound, so a stalled
  // frame loop cannot silence the piece.
  assert.match(player, /export const LOOKAHEAD_S/, 'the player has no look-ahead');
  assert.match(schedule, /pump\(until, sink\)/, 'the schedule cannot be pumped');
  assert.match(main, /setInterval\(\(\) => player\.pump\(\)/,
    'main.js pumps the audio from the frame loop only');

  // A hidden tab allows a timer one tick a second, so a shorter look-ahead
  // would leave a gap between the notes.
  const lookahead = Number((player.match(/LOOKAHEAD_S = ([\d.]+)/) || [])[1]);
  assert.ok(lookahead >= 1, `a look-ahead of ${lookahead}s is shorter than the gap a hidden tab allows`);

  // Nothing stops or slows the piece on a tab change: the transport controls
  // are the only way.
  for (const [name, source] of [['main.js', main], ['player.js', player]]) {
    assert.doesNotMatch(source, /visibilitychange/, `${name} stops the music when the tab changes`);
  }
  assert.doesNotMatch(player, /document\.hidden/, 'the player reads the visibility of the page');
});

test('every test file runs under npm test', () => {
  const dir = new URL('../tests/', import.meta.url);
  const suites = fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs'));
  assert.ok(suites.length >= 8, 'the test directory looks empty');
  for (const suite of suites) {
    assert.ok(pkg.scripts.test.includes(`tests/${suite}`), `${suite} is not in the npm test script`);
  }
});

test('the local library has a dialog and a persistent store', () => {
  const button = html.match(/<button\b[^>]*\bid="libraryBtn"[^>]*>/);
  assert.ok(button, 'index.html carries no #libraryBtn');
  assert.equal(attr(button[0], 'aria-haspopup'), 'dialog', 'the button must announce the dialog');

  const dialog = html.match(/<dialog\b[^>]*\bid="libraryDialog"[^>]*>/);
  assert.ok(dialog, 'index.html carries no library dialog');
  const labelled = attr(dialog[0], 'aria-labelledby');
  assert.ok(labelled, 'the dialog needs a name');
  assert.ok(html.includes(`id="${labelled}"`), 'aria-labelledby must name a real element');
  assert.match(html, /<ul\b[^>]*\bid="libList"/, 'the dialog needs its list');
  assert.match(html, /\bmultiple\b/, 'the file input should accept a batch');
  assert.match(css, /\.lib-dialog\s*\{/, 'no .lib-dialog rule in styles.css');

  // The bytes belong in IndexedDB: localStorage is string-only and near 5 MB.
  const store = read('src/librarystore.js');
  // The comment above the module explains the choice; this checks for a call.
  for (const file of ['src/librarystore.js', 'src/library.js', 'src/libraryui.js', 'src/main.js']) {
    assert.doesNotMatch(read(file), /localStorage\s*[.[]/, `${file} must not reach for localStorage`);
  }
  assert.match(store, /indexedDB\.open/, 'the library must open an IndexedDB database');
  assert.match(read('src/library.js'), /crypto\.subtle\.digest/, 'imports must dedupe on a content hash');
});

test('the remote search is wired to a Worker proxy', () => {
  assert.match(html, /<button\b[^>]*\bid="searchBtn"[^>]*aria-haspopup="dialog"/, 'no #searchBtn');
  const dialog = html.match(/<dialog\b[^>]*\bid="searchDialog"[^>]*>/);
  assert.ok(dialog, 'index.html carries no #searchDialog');
  const labelled = attr(dialog[0], 'aria-labelledby');
  assert.ok(labelled, 'the dialog needs a name');
  assert.ok(html.includes(`id="${labelled}"`), 'aria-labelledby must name a real element');
  assert.match(html, /<input\b[^>]*\bid="searchInput"/, 'the dialog needs a search field');
  assert.match(html, /<ul\b[^>]*\bid="searchResults"/, 'the dialog needs a result list');

  // The Worker serves the site and owns /api/midi. Without the binding the
  // script has nothing to serve the build from.
  assert.equal(wrangler.main, 'worker/index.js', 'wrangler must run the Worker');
  assert.equal(wrangler.assets.binding, 'ASSETS', 'the Worker needs the assets binding');
  const worker = read('worker/index.js');
  assert.match(worker, /'\/api\/midi'/, 'the Worker must route the proxy path');
  assert.match(worker, /env\.ASSETS\.fetch/, 'the Worker must fall through to the assets');

  // The dev and preview servers have no Worker, so the same handler runs as
  // middleware there. Otherwise the feature only works after a deploy.
  const vite = read('vite.config.js');
  assert.match(vite, /worker\/proxy\.js/, 'vite must reuse the proxy handler');
  assert.match(vite, /configurePreviewServer/, 'vite preview must serve the proxy too');

  // The proxy is the only new network surface, so its limits are guarded.
  const proxy = read('worker/proxy.js');
  assert.match(proxy, /isAllowedTarget/, 'the proxy needs an address allowlist');
  assert.match(proxy, /MAX_BYTES/, 'the proxy needs a size cap');
  assert.match(proxy, /RateLimiter/, 'the proxy needs a rate limit');
});

test('the backdrop has a button per scene, a key to cycle, and a draw before the stage', () => {
  const buttons = [...html.matchAll(/<button\b[^>]*\bdata-backdrop="([^"]+)"[^>]*>/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ['off', 'clouds', 'ocean', 'beach', 'lake', 'forest', 'stars', 'dunes', 'impasto', 'blackhole', 'nebula', 'stage'], 'one button per backdrop, in cycle order');
  for (const m of html.matchAll(/<button\b[^>]*\bdata-backdrop="[^"]+"[^>]*>/g)) {
    assert.ok(['true', 'false'].includes(attr(m[0], 'aria-pressed')), 'a backdrop button must announce its state');
  }
  assert.equal(attr(html.match(/<button\b[^>]*\bdata-backdrop="off"[^>]*>/)[0], 'aria-pressed'), 'true', 'off is the scene the page opens on');
  assert.match(css, /\.backdrop-grid\s*\{/, 'no .backdrop-grid rule in styles.css');

  const main = read('src/main.js');
  assert.match(main, /\[data-backdrop\]/, 'main.js does not wire the backdrop buttons');
  assert.match(main, /case 'KeyB':[^\n]*scene\.backdrop\.cycle\(\)/, 'B does not cycle the backdrop');
  assert.match(main, /scene\.render\(recorder\.recording\)/, 'a recording must draw the backdrop every frame');

  const scene = read('src/scene.js');
  assert.match(scene, /this\.backdrop\.prepare\(/, 'the stage renders without drawing the backdrop first');
  assert.match(scene, /this\.backdrop\.resize\(\)/, 'a resize leaves the backdrop target at the old size');
  assert.doesNotMatch(scene, /visibilitychange/, 'scene.js must not listen for a hidden tab');
  // The scene draws through the stage camera, so the ground moves with the view.
  const backdrop = read('src/backdrop.js');
  assert.match(backdrop, /render\(this\.planeScene, this\.camera\)/, 'the backdrop must draw through the stage camera');
  assert.match(backdrop, /new THREE\.ShadowMaterial/, 'the piano casts no shadow on the backdrop');
  // The plate hangs deep and wide, the far plane clears the fog, and the quad
  // lets the stage's sky show above the horizon instead of a black band.
  assert.match(scene, /new THREE\.PerspectiveCamera\(45, 1, 0\.1, cameraFar\(\)\)/, 'the far plane no longer derives from the fog');
  assert.match(backdrop, /renderer\.setClearAlpha\(0\)/, 'the offscreen target must clear to nothing above the plate');
  assert.match(backdrop, /createCompositeMaterial\(/, 'the quad must use the TSL composite material');
  assert.match(backdrop, /quadMaterial\.transparent = true;[\s\S]*?quadMaterial\.depthWrite = false;/, 'the quad must let the sky show through its clear alpha');
  const backdropcommon = read('src/backdropcommon.js');
  assert.match(backdropcommon, /transparent: true,\s*depthWrite: false/, 'the composite node material must keep transparent: true, depthWrite: false');
});

test('local video controls are accessible and separate from the built-in keyboard cycle', () => {
  const input = html.match(/<input\b[^>]*\bid="videoFile"[^>]*>/)?.[0];
  assert.ok(input);
  assert.equal(attr(input, 'type'), 'file');
  assert.equal(attr(input, 'accept'), 'video/*');
  assert.ok(attr(input, 'aria-label'));
  const toggle = html.match(/<button\b[^>]*\bid="videoBackdrop"[^>]*>/)?.[0];
  assert.equal(attr(toggle, 'aria-pressed'), 'false');
  assert.ok(/\bdisabled\b/.test(toggle), 'video needs a loaded file before activation');
  assert.match(html, /id="chooseVideo"/);
  assert.match(html, /id="clearVideo"/);
  assert.match(html, /id="videoStatus"[^>]*role="status"/);
  assert.match(css, /\.video-status\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /@media\s*\(pointer:\s*coarse\)\s*\{\s*\.video-controls\s+\.btn\s*\{[^}]*min-height:\s*44px/);
  const main = read('src/main.js');
  assert.match(main, /selection === videoSelection/, 'a late decode must not override a newer backdrop choice');
});

test('the key effects have a button per effect, a colour, and a key to cycle', () => {
  const buttons = [...html.matchAll(/<button\b[^>]*\bdata-fx="([^"]+)"[^>]*>/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ['off', 'fire', 'sparkle', 'lighting', 'oil', 'quantum'], 'one button per effect, in cycle order');
  for (const m of html.matchAll(/<button\b[^>]*\bdata-fx="[^"]+"[^>]*>/g)) {
    assert.ok(['true', 'false'].includes(attr(m[0], 'aria-pressed')), 'an effect button must announce its state');
  }
  assert.equal(attr(html.match(/<button\b[^>]*\bdata-fx="off"[^>]*>/)[0], 'aria-pressed'), 'true',
    'off is the effect the page opens on');
  assert.match(css, /\.fx-grid\s*\{/, 'no .fx-grid rule in styles.css');

  // The main colour is a colour input, so the browser opens its own picker.
  const colour = html.match(/<input\b[^>]*\bid="fxColor"[^>]*>/);
  assert.ok(colour, 'index.html carries no #fxColor input');
  assert.equal(attr(colour[0], 'type'), 'color', 'the main colour is not a colour picker');
  assert.match(attr(colour[0], 'value') || '', /^#[0-9a-f]{6}$/, 'the picker needs a full hex value');

  const main = read('src/main.js');
  assert.match(main, /\[data-fx\]/, 'main.js does not wire the effect buttons');
  assert.match(main, /fxColor/, 'main.js does not wire the colour picker');
  assert.match(main, /piano\.onPress = /, 'a strike never reaches the effect');
  assert.match(main, /fx\.update\(dt, scene\.camera, scene\.renderer\)/, 'the particles are never advanced');
  assert.match(main, /case 'KeyF':[^\n]*setFx\(/, 'F does not cycle the effects');
  // A press on the page is the one path into the effect, so the piano reports it.
  assert.match(read('src/piano.js'), /if \(this\.onPress\) this\.onPress\(midi, velocity\)/,
    'the piano does not report a press');
});

test('the effect shaders leave the instancing attributes to the renderer', () => {
  const fx = read('src/fx.js');
  // The instanced 3D meshes and the instanced glow use TSL node materials
  // instead of raw GLSL ShaderMaterials, and neither may attach or read custom
  // instanceMatrix or instanceColor attributes that the renderer owns.
  assert.doesNotMatch(fx, /\bShaderMaterial\b/, 'src/fx.js must not use GLSL ShaderMaterial');
  assert.match(fx, /\bMeshStandardNodeMaterial\b/, 'src/fx.js must use MeshStandardNodeMaterial for 3D particles');
  assert.match(fx, /\bMeshPhysicalNodeMaterial\b/, 'src/fx.js must use MeshPhysicalNodeMaterial for the impasto strokes');
  assert.match(fx, /\bMeshBasicNodeMaterial\b/, 'src/fx.js must use MeshBasicNodeMaterial for glows');
  assert.doesNotMatch(fx, /setAttribute\(\s*['"]instance(?:Color|Matrix)['"]/,
    'src/fx.js must not overwrite instanceColor or instanceMatrix on geometry');
  assert.doesNotMatch(fx, /attribute\(\s*['"]instance(?:Color|Matrix)['"]/,
    'src/fx.js must not declare custom attribute() nodes for instanceColor or instanceMatrix');
});

test('the speed knob trips at 1.00x in the middle of its travel', () => {
  const knob = html.match(/<input\b[^>]*\bid="speed"[^>]*>/);
  assert.ok(knob, 'index.html carries no #speed input');
  assert.equal(attr(knob[0], 'type'), 'range', 'the speed control is not a slider');
  // A symmetric track of -100..100 puts the value 0 at its exact centre, and
  // 0 selects 1.00x. The old track of 0.25..2 could not reach 0.10x.
  assert.equal(attr(knob[0], 'min'), '-100', 'the knob has no slow end');
  assert.equal(attr(knob[0], 'max'), '100', 'the knob has no fast end');
  assert.equal(attr(knob[0], 'step'), '1', 'the knob has no step size');
  assert.equal(attr(knob[0], 'value'), '0', 'the knob does not start at its centre');
  assert.ok(attr(knob[0], 'aria-valuetext'), 'the knob needs a spoken value');
  assert.match(html, /id="speedLabel">1\.00×/, 'the label does not start at 1.00x');
  // A tick shows where 1.00x sits, so a player can find it without the label.
  assert.match(css, /\.speed-tick\s*\{/, 'the knob has no centre tick');
});

test('the tempo changes at the end of the drag, not on every pointer move', () => {
  const main = read('src/main.js');
  const player = read('src/player.js');

  // The label follows the knob while it moves.
  const input = main.match(/speedKnob\.addEventListener\('input',[^\n]*/);
  assert.ok(input, 'the label does not follow the knob');
  assert.doesNotMatch(input[0], /setSpeed/, 'a pointer move re-places the whole queue');
  // One change per gesture: a change drops the notes on the audio clock and
  // places them again, and a cut per pointer move made the music stutter.
  assert.match(main, /speedKnob\.addEventListener\('change'/, 'the knob never sets the tempo');
  assert.match(main, /player\.setSpeed\(/, 'main.js never hands a speed to the player');
  assert.match(main, /knobToSpeed\(/, 'main.js does not use the knob mapping');

  // The player keeps its own speed in step with the clock, or the label and the
  // look-ahead stay at 1.00x.
  assert.match(player, /setSpeed\(s\)\s*\{[\s\S]{0,400}?this\.speed = /,
    'setSpeed leaves player.speed at 1.00x');
  assert.match(player, /this\.clock\.setSpeed\(speed\)/, 'setSpeed does not reach the clock');
});

test('the deploy publishes the build output', () => {
  assert.equal(wrangler.assets.directory, './dist', 'the Worker must serve dist/');
  // vite writes to dist/ unless vite.config.js says otherwise.
  assert.doesNotMatch(read('vite.config.js'), /outDir/, 'vite outDir moved; update wrangler.jsonc');
  // The deploy script has to build first, or it would publish the last bundle.
  assert.match(pkg.scripts.deploy, /npm run build/);
  assert.match(pkg.scripts.deploy, /wrangler deploy/);
  assert.match(pkg.devDependencies.wrangler, /^\^\d+\./, 'wrangler must be a pinned devDependency');
});

test('main is the only branch that deploys, and it deploys only a tested build', () => {
  const on = workflow.slice(workflow.indexOf('on:'), workflow.indexOf('concurrency:'));
  assert.match(on, /^\s{2}push:/m, 'the workflow does not run on push');
  assert.match(on, /branches:\s*\[main\]/, 'the deploy must be limited to main');

  const order = ['npm ci', 'npm test', 'npm run build', 'npx wrangler deploy'];
  let at = -1;
  for (const step of order) {
    const next = workflow.indexOf(step, at + 1);
    assert.ok(next > at, `${step} is missing or runs out of order in deploy.yml`);
    at = next;
  }
  assert.match(workflow, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(workflow, /secrets\.CLOUDFLARE_ACCOUNT_ID/);
});

test('the key labels have a toggle, a key to hide them, and a frame update', () => {
  const toggle = html.match(/<input\b[^>]*\bid="labelsToggle"[^>]*>/);
  assert.ok(toggle, 'index.html carries no #labelsToggle checkbox');
  assert.equal(attr(toggle[0], 'type'), 'checkbox', 'the label control is not a checkbox');
  assert.match(html, /id="labelsToggle"[^>]*\/><span>Key labels<\/span>/, 'the toggle needs a label');
  assert.match(toggle[0], /\bchecked\b/, 'the toggle starts checked');

  const main = read('src/main.js');
  assert.match(main, /import \{ KeyLabels \} from '\.\/keylabels\.js';/, 'main.js does not import KeyLabels');
  assert.match(main, /new KeyLabels\(scene\.scene\)/, 'main.js never builds the label overlay');
  assert.match(main, /player\.onLoad = \(p\) => \{[\s\S]*?keyLabels\.load\(p\.notes\)/,
    'a loaded piece never reaches the label overlay');
  assert.match(main, /\$\('labelsToggle'\)\.addEventListener\('change', \(e\) => keyLabels\.setVisible\(e\.target\.checked\)\)/,
    'the toggle does not show the labels');
  assert.match(main, /keyLabels\.update\(player\.time\)/, 'the labels are never advanced with the piece');
  assert.match(main, /case 'KeyK':[^\n]*labelsToggle[^\n]*keyLabels\.setVisible/, 'K does not toggle the labels');
  assert.match(main, /window\.__piano = \{[^}]*\bkeyLabels\b/, '__piano does not expose keyLabels');
});

test('the piano section has model buttons, finish swatches, custom colour picker, G shortcut, and live pedals', () => {
  const models = [...html.matchAll(/<button\b[^>]*\bdata-piano-model="([^"]+)"[^>]*>/g)].map((m) => m[1]);
  assert.deepEqual(models, ['grand', 'upright', 'keys'], 'index.html needs grand, upright, and keys model buttons');
  for (const m of html.matchAll(/<button\b[^>]*\bdata-piano-model="[^"]+"[^>]*>/g)) {
    assert.ok(['true', 'false'].includes(attr(m[0], 'aria-pressed')), 'every model button must announce aria-pressed');
  }
  assert.equal(attr(html.match(/<button\b[^>]*\bdata-piano-model="grand"[^>]*>/)[0], 'aria-pressed'), 'true',
    'grand is the default piano model');

  const finishes = [...html.matchAll(/<button\b[^>]*\bdata-piano-finish="([^"]+)"[^>]*>/g)].map((m) => m[1]);
  assert.deepEqual(finishes, ['ebony', 'white', 'walnut', 'mahogany', 'oak', 'midnight'],
    'one finish swatch per curated piano finish');
  for (const m of html.matchAll(/<button\b[^>]*\bdata-piano-finish="[^"]+"[^>]*>/g)) {
    assert.ok(['true', 'false'].includes(attr(m[0], 'aria-pressed')), 'every finish swatch must announce aria-pressed');
    assert.ok(attr(m[0], 'aria-label'), 'every finish swatch needs an accessible label');
  }

  const colour = html.match(/<input\b[^>]*\bid="pianoColor"[^>]*>/);
  assert.ok(colour, 'index.html carries no #pianoColor input');
  assert.equal(attr(colour[0], 'type'), 'color', '#pianoColor must be a colour input');
  assert.match(attr(colour[0], 'value') || '', /^#[0-9a-f]{6}$/, '#pianoColor needs a 6-digit hex value');

  assert.match(css, /\.piano-model-row\s*\{/, 'no .piano-model-row rule in styles.css');
  assert.match(css, /\.piano-swatches\s*\{/, 'no .piano-swatches rule in styles.css');
  assert.match(css, /\.piano-swatch\s*\{/, 'no .piano-swatch rule in styles.css');

  const main = read('src/main.js');
  assert.match(main, /\[data-piano-model\]/, 'main.js does not wire the piano model buttons');
  assert.match(main, /\[data-piano-finish\]/, 'main.js does not wire the piano finish swatches');
  assert.match(main, /pianoColor/, 'main.js does not wire #pianoColor');
  assert.match(main, /case 'KeyG':[^\n]*cyclePianoModel/, 'G does not cycle the piano model');
  assert.match(main, /piano\.setPedals\(/, 'main.js never drives the 3D piano pedals from pedalState');
  assert.match(main, /window\.__piano = \{[^}]*\bpiano\b/, '__piano does not expose piano');

  // Procedural piano modules must never use GLSL ShaderMaterial.
  for (const rel of ['src/piano.js', 'src/piano/materials.js', 'src/piano/keys.js', 'src/piano/grand.js', 'src/piano/upright.js']) {
    assert.doesNotMatch(read(rel), /\bShaderMaterial\b/, `${rel} must not use ShaderMaterial`);
  }
});
