import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BACKDROPS, BACKDROP_ORDER, TIERS, TIER_UP_S, TIER_DOWN_S,
  nextBackdrop, initialTier, nextTier, targetSize, dueThisFrame, timeScale, meanMs,
  FOG_FAR, FOG_REFERENCE, MAX_DISTANCE, PLATE_Y, PLATE_DROP, cameraFar, plateSize,
  WIND, CLOUD_DRIFT, CLOUD_SCALE, cloudDrift, STARS_PERIOD_S, starsSpinRate, SKY_HORIZON, skyShare,
  MAX_BUDGET, WORLD_BUDGETS, budgetFor, fitsBudget, environmentProbeSpec,
  PRESET_SHADOW_FRUSTUMS, shadowFrustumForPreset,
} from '../src/backdroppolicy.js';
import { worldFor } from '../src/backdrops/index.js';
import { Backdrop } from '../src/backdrop.js';
import { Scene as ThreeScene, SRGBColorSpace } from 'three';
import { VideoBackdrop } from '../src/backdropvideo.js';
import { createUniforms } from '../src/backdropcommon.js';
import { VIDEO_CURTAIN_OPACITY, isVideoFile, videoCoverScale } from '../src/videopolicy.js';

function worldCost(id) {
  const W = worldFor(id);
  const w = new W({ id, scene: null, camera: null, renderer: null, uniforms: null, policy: null });
  const c = w.cost();
  w.dispose();
  return c;
}

const videoFile = (name = 'clip.webm', type = 'video/webm') => ({ name, type, size: 1024 });

function videoHarness(existing = null) {
  const videos = [], revoked = [];
  const services = {
    createVideo() {
      const video = {
        videoWidth: 1920, videoHeight: 1080, paused: true, plays: 0,
        play() { this.paused = false; this.plays++; return Promise.resolve(); },
        pause() { this.paused = true; },
        load() {},
        removeAttribute(name) { delete this[name]; },
      };
      videos.push(video);
      return video;
    },
    createURL: () => `blob:video-${videos.length}`,
    revokeURL: (url) => revoked.push(url),
  };
  const video = existing || new VideoBackdrop(createUniforms(), services);
  if (existing) {
    video._createVideo = services.createVideo;
    video._createURL = services.createURL;
    video._revokeURL = services.revokeURL;
  }
  return { video, videos, revoked };
}

test('video cover UVs fill desktop, portrait and recording frames without distortion', () => {
  assert.equal(VIDEO_CURTAIN_OPACITY, 0.5);
  assert.deepEqual(videoCoverScale(1920, 1080, 1920, 1080), [1, 1]);
  assert.deepEqual(videoCoverScale(1920, 1080, 1080, 1920), [0.31640625, 1]);
  for (const [vw, vh] of [[1920, 1080], [1080, 1920], [640, 480], [100, 100]]) {
    for (const [w, h] of [[1920, 1080], [1080, 1920], [1000, 1000], [1200, 900], [393, 852]]) {
      const [x, y] = videoCoverScale(vw, vh, w, h);
      assert.equal(Math.max(x, y), 1, 'one axis spans the entire source');
      assert.ok(x > 0 && x <= 1 && y > 0 && y <= 1, 'UVs never sample outside the source');
      assert.ok(Math.abs((x * vw) / (y * vh) - w / h) < 1e-12, 'the cropped image preserves aspect ratio');
    }
  }
  for (const bad of [0, -1, NaN, Infinity, undefined]) {
    assert.deepEqual(videoCoverScale(bad, 1080, 100, 100), [1, 1]);
    assert.deepEqual(videoCoverScale(1920, 1080, 100, bad), [1, 1]);
  }
});

test('video file validation accepts media MIME types and empty-MIME extensions only', () => {
  assert.equal(isVideoFile(videoFile()), true);
  assert.equal(isVideoFile(videoFile('CLIP.MP4', '')), true);
  assert.equal(isVideoFile(videoFile('clip.webm', 'text/html')), false);
  assert.equal(isVideoFile(videoFile('clip.txt', '')), false);
  assert.equal(isVideoFile({ ...videoFile(), size: 0 }), false);
  assert.equal(isVideoFile(null), false);
  const policy = readFileSync(new URL('../src/videopolicy.js', import.meta.url), 'utf8');
  assert.doesNotMatch(policy, /\b(?:document|window|navigator)\b|from ['"]three/);
});

test('video media is muted, inline, looped, colour managed and released on replacement/clear', async () => {
  const { video, videos, revoked } = videoHarness();
  const first = video.load(videoFile());
  assert.equal(video.status, 'loading');
  for (const flag of ['muted', 'loop', 'playsInline', 'autoplay']) assert.equal(videos[0][flag], true);
  videos[0].onloadeddata();
  assert.equal(await first, true);
  assert.equal(video.filename, 'clip.webm');
  assert.equal(video._media.texture.colorSpace, SRGBColorSpace);
  assert.ok(video.background.isNode);
  video.resize(1080, 1920);
  assert.deepEqual(video.scale.value.toArray(), [0.31640625, 1]);
  video.setActive(true);
  assert.equal(videos[0].paused, false);
  video.setActive(false);
  assert.equal(videos[0].paused, true);
  video.setActive(true);
  const second = video.load(videoFile('replacement.mp4', 'video/mp4'));
  assert.equal(revoked.length, 0, 'old media remains available until replacement decodes');
  let disposed = 0;
  video._media.texture.addEventListener('dispose', () => disposed++);
  videos[1].onloadeddata();
  assert.equal(await second, true);
  assert.equal(disposed, 1);
  assert.equal(videos[0].paused, true);
  assert.equal(videos[0].src, undefined);
  assert.deepEqual(revoked, ['blob:video-1']);
  video.clear();
  video.dispose();
  video.dispose();
  assert.equal(video.loaded, false);
  assert.equal(video.status, 'empty');
  assert.deepEqual(revoked, ['blob:video-1', 'blob:video-2']);
  assert.equal(await video.load(videoFile()), false);
});

test('invalid, cancelled and unplayable replacements do not corrupt loaded video', async () => {
  const { video, videos, revoked } = videoHarness();
  const first = video.load(videoFile());
  videos[0].onloadeddata();
  await first;
  assert.equal(await video.load(videoFile('bad.html', 'text/html')), false);
  assert.equal(video.filename, 'clip.webm');
  const cancelled = video.load(videoFile('cancelled.webm'));
  const stale = videos[1].onloadeddata;
  const broken = video.load(videoFile('broken.webm'));
  assert.equal(await cancelled, false);
  stale();
  videos[2].onerror();
  assert.equal(await broken, false);
  assert.equal(video.loaded, true);
  assert.equal(video.filename, 'clip.webm');
  assert.equal(video.status, 'error');
  const pending = video.load(videoFile('pending.webm'));
  video.dispose();
  assert.equal(await pending, false);
  assert.equal(new Set(revoked).size, 4, 'each URL is revoked exactly once');
  assert.equal(revoked.length, 4);
});

test('playback rejection is handled and the loaded backdrop can be resumed', async () => {
  const { video, videos } = videoHarness();
  const pending = video.load(videoFile());
  videos[0].onloadeddata();
  await pending;
  videos[0].play = () => Promise.reject(new Error('autoplay blocked'));
  video.setActive(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(video.status, 'blocked');
  assert.equal(video.loaded, true);
  videos[0].play = () => Promise.resolve();
  video.resume();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(video.status, 'ready');
  video.dispose();
});

test('video bypasses all ground, restores Off lighting and safely recovers from decode errors', async () => {
  const scene = new ThreeScene(), floor = { visible: true };
  const backdrop = new Backdrop(null, scene, null, null, floor);
  backdrop.set('video');
  assert.equal(backdrop.id, 'off', 'unloaded video cannot be activated');
  backdrop.set('clouds');
  const { video, videos } = videoHarness(backdrop.video);
  const pending = video.load(videoFile());
  videos[0].onloadeddata();
  await pending;
  backdrop.set('video');
  assert.equal(floor.visible, false);
  assert.equal(backdrop.quad.visible, false);
  assert.equal(backdrop.shadow.visible, false);
  assert.equal(backdrop._current.group.visible, false);
  assert.equal(backdrop._outgoing, null, 'no outgoing ground can fade over the video');
  assert.equal(scene.backgroundNode, video.background);
  assert.equal(scene.environmentIntensity, BACKDROPS.off.environmentIntensity);
  backdrop.prepare(1);
  assert.equal(floor.visible, false);
  backdrop.set('off');
  assert.equal(floor.visible, true);
  assert.equal(videos[0].paused, true);
  backdrop.set('video');
  backdrop.cycle();
  assert.equal(backdrop.id, 'off', 'B leaves video without a picker');
  backdrop.set('video');
  backdrop.set('stars');
  assert.equal(videos[0].paused, true);
  backdrop.prepare(1);
  backdrop.set('video');
  videos[0].onerror();
  assert.equal(backdrop.id, 'off');
  assert.equal(floor.visible, true);
  assert.equal(video.status, 'error');
  assert.doesNotThrow(() => backdrop.prepare(1));
  backdrop.dispose();
});

const SCENES = ['clouds', 'ocean', 'beach', 'lake', 'forest', 'stars', 'dunes', 'impasto', 'blackhole', 'nebula', 'stage'];

test('the backdrop cycle runs off, clouds, ocean, beach, lake, forest, stars, dunes, impasto, blackhole, nebula, stage and back to off', () => {
  assert.deepEqual(BACKDROP_ORDER, ['off', 'clouds', 'ocean', 'beach', 'lake', 'forest', 'stars', 'dunes', 'impasto', 'blackhole', 'nebula', 'stage']);
  let id = 'off';
  const walk = [];
  for (let i = 0; i < BACKDROP_ORDER.length; i++) { id = nextBackdrop(id); walk.push(id); }
  assert.deepEqual(walk, ['clouds', 'ocean', 'beach', 'lake', 'forest', 'stars', 'dunes', 'impasto', 'blackhole', 'nebula', 'stage', 'off']);
});

test('every scene carries the colours the stage takes on', () => {
  for (const [id, b] of Object.entries(BACKDROPS)) {
    assert.ok(BACKDROP_ORDER.includes(id), `${id} is in the order`);
    assert.match(b.label, /\S/);
    for (const hex of [b.fog, b.key.color, b.hemi.sky, b.hemi.ground, b.rim.color, b.warm.color]) {
      assert.ok(Number.isInteger(hex) && hex >= 0 && hex <= 0xffffff, `${id} colour ${hex}`);
    }
    assert.equal(b.key.pos.length, 3);
    assert.ok(b.environmentIntensity > 0 && b.environmentIntensity <= 1);
    assert.ok(b.shadow >= 0 && b.shadow <= 1);
    for (const c of [b.background.top, b.background.bottom]) assert.ok(Number.isInteger(c));
  }
  // The off scene is the stage as it was: the numbers scene.js had.
  assert.equal(BACKDROPS.off.fog, 0x07090f);
  assert.equal(BACKDROPS.off.key.color, 0xfff0da);
  assert.equal(BACKDROPS.off.key.intensity, 2.4);
  assert.deepEqual(BACKDROPS.off.key.pos, [20, 44, 26]);
  assert.equal(BACKDROPS.off.hemi.sky, 0x93a7cc);
  assert.equal(BACKDROPS.off.environmentIntensity, 0.55);
  assert.equal(BACKDROPS.off.shadow, 0, 'the lit floor takes its own shadow');
});

test("a scene's horizon meets its fog, so the plane fades into the background", () => {
  for (const id of SCENES) {
    assert.equal(BACKDROPS[id].fog, BACKDROPS[id].background.bottom, id);
  }
});

test('a scene without a sun takes the key light as its sun', () => {
  for (const id of SCENES) {
    assert.deepEqual(BACKDROPS[id].sun, BACKDROPS[id].key.pos, id);
  }
});

test('the plate sits at realistic piano floor height below the keys', () => {
  assert.equal(PLATE_DROP, 5);
  assert.equal(PLATE_Y, -31);
});

test('the sky holds the fog colour up to its horizon, then fades to the top colour', () => {
  assert.equal(skyShare(0), 0, 'the bottom of the screen is the fog colour');
  assert.equal(skyShare(SKY_HORIZON), 0, 'the horizon line is the fog colour, where the plate ends');
  assert.equal(skyShare(1), 1, 'the top of the screen is the top colour');
  assert.ok(Math.abs(skyShare(1 - (1 - SKY_HORIZON) / 2) - 0.5) < 1e-12, 'the gradient is even above the horizon');
  // The front preset puts the horizon at 0.69 of the screen: the fog meets the plate there.
  assert.ok(SKY_HORIZON > 0.65 && SKY_HORIZON < 0.75);
});

test('the far plane clears the fog at the farthest pull-back, and the plate runs past the far clip', () => {
  // The fog stretches with the pull-back: FOG_FAR times MAX_DISTANCE over FOG_REFERENCE.
  const fogAtMaxPull = FOG_FAR * (MAX_DISTANCE / FOG_REFERENCE);
  assert.ok(fogAtMaxPull > 520 && fogAtMaxPull < 522, `the fog ends at ${fogAtMaxPull.toFixed(1)} units at the farthest pull-back`);
  assert.equal(cameraFar(), 800);
  assert.ok(cameraFar() >= fogAtMaxPull * 1.5, 'the far plane sits half again past the fog');
  // From the farthest camera position, the plate reaches past the far clip in every direction.
  assert.equal(plateSize(cameraFar()), 2000);
  assert.ok(plateSize(cameraFar()) / 2 >= cameraFar() + MAX_DISTANCE);
});

test('the tiers step down in octaves, light samples, size and cadence', () => {
  assert.equal(TIERS.length, 3);
  for (let i = 1; i < TIERS.length; i++) {
    assert.ok(TIERS[i].octaves <= TIERS[i - 1].octaves);
    assert.ok(TIERS[i].march <= TIERS[i - 1].march);
    assert.ok(TIERS[i].scale <= TIERS[i - 1].scale);
    assert.ok(TIERS[i].cadence >= TIERS[i - 1].cadence);
    assert.ok(TIERS[i].octaves >= 3 && TIERS[i].octaves <= 6, 'the shader loops over six octaves');
  }
  // A phone halves the size and halves the draw rate.
  assert.ok(TIERS[1].scale <= 0.6);
  assert.equal(TIERS[TIERS.length - 1].cadence, 2);
});

test('a desktop starts at the top tier, a phone one down, a weak device at the bottom', () => {
  assert.equal(initialTier({ cores: 8, memory: 8, coarse: false }), 0);
  assert.equal(initialTier({ cores: 8, memory: 8, coarse: true }), 1);
  assert.equal(initialTier({ cores: 4, memory: 8, coarse: false }), 2);
  assert.equal(initialTier({ cores: 8, memory: 4, coarse: true }), 2);
  // A browser that reports nothing gets the benefit of the doubt.
  assert.equal(initialTier({}), 0);
});

test('two slow seconds step the tier down, capped at the last tier', () => {
  assert.equal(nextTier(0, { meanMs: 22, slowFor: TIER_UP_S - 0.1 }), 0, 'not yet');
  assert.equal(nextTier(0, { meanMs: 22, slowFor: TIER_UP_S }), 1);
  assert.equal(nextTier(2, { meanMs: 22, slowFor: TIER_UP_S }), 2, 'no tier below the last');
});

test('five fast seconds climb back, but never above the tier the device started on', () => {
  assert.equal(nextTier(2, { meanMs: 10, fastFor: TIER_DOWN_S - 0.1 }), 2, 'not yet');
  assert.equal(nextTier(2, { meanMs: 10, fastFor: TIER_DOWN_S }, 0), 1);
  assert.equal(nextTier(2, { meanMs: 10, fastFor: TIER_DOWN_S }, 2), 2, 'the floor holds');
  assert.equal(nextTier(1, { meanMs: 16, slowFor: 0, fastFor: 0 }), 1, 'inside the band');
});

test('the target is a share of the buffer, never empty and never above the cap', () => {
  assert.deepEqual(targetSize(1920, 1080, 0.75), [1440, 810]);
  // A phone at 3x reports 390x844 CSS pixels at 2x device ratio.
  assert.deepEqual(targetSize(780, 1688, 0.5), [390, 844]);
  assert.deepEqual(targetSize(3, 2, 0.5), [2, 1]);
  assert.deepEqual(targetSize(1, 1, 0.5), [1, 1]);
  assert.deepEqual(targetSize(4000, 3000, 0.75, 2048), [2048, 2048]);
});

test('the phone cadence draws every other frame, and a recording draws every frame', () => {
  assert.equal(dueThisFrame(1, 1), true);
  assert.equal(dueThisFrame(1, 2), false);
  assert.equal(dueThisFrame(2, 2), true);
  assert.equal(dueThisFrame(3, 2), false);
  assert.equal(dueThisFrame(1, 2, true), true);
  assert.equal(dueThisFrame(0, 0), true, 'a zero cadence never divides by zero');
});

test('reduced motion nearly holds the scene still', () => {
  assert.equal(timeScale(false), 1);
  assert.equal(timeScale(true), 0.1);
});

test('the mean frame time over a window', () => {
  assert.equal(meanMs([]), 0);
  assert.equal(meanMs([10, 20, 30]), 20);
});

test('the cloud deck drifts with the wind and its shapes evolve as it moves', () => {
  // One scene unit a second downwind, so the deck crosses the 52-unit keyboard in under a minute.
  assert.equal(CLOUD_DRIFT, 1.0);
  assert.equal(CLOUD_SCALE, 0.12);
  assert.ok(Math.abs(cloudDrift() - 0.12) < 1e-12, 'the drift in the shader units');
  const tenSeconds = cloudDrift() * 10 / CLOUD_SCALE;
  assert.ok(Math.abs(tenSeconds - 10) < 1e-9, `the deck moves ${tenSeconds} scene units in ten seconds`);
  assert.ok(Math.abs(Math.hypot(...WIND) - 1) < 1e-3, 'the wind is a unit vector');
  assert.ok(WIND[0] > 0 && WIND[1] > 0, 'the wind blows toward the far keys');
  // The cloud deck drifts along uWind at uDrift within the shader cost ceiling.
  const cloudsSrc = readFileSync(new URL('../src/backdrops/clouds.js', import.meta.url), 'utf8');
  assert.ok(cloudsSrc.includes('uWind') && cloudsSrc.includes('uDrift'), 'clouds.js reads uWind and uDrift');
  assert.ok(worldCost('clouds').fbm <= 6, 'clouds fbm stays within the six-call ceiling');
});

test('the night sky turns once in STARS_PERIOD_S seconds', () => {
  assert.equal(STARS_PERIOD_S, 360);
  assert.ok(Math.abs(starsSpinRate() - (2 * Math.PI) / 360) < 1e-15);
  // One degree a second: a full turn in six minutes.
  assert.ok(Math.abs(starsSpinRate() * 180 / Math.PI - 1) < 1e-12);
  const starsSrc = readFileSync(new URL('../src/backdrops/stars.js', import.meta.url), 'utf8');
  assert.ok(starsSrc.includes('uSpin'), 'stars.js reads uSpin');
});

test('the dunes blow sand along the wind and fade their ripples with distance', () => {
  const dunesSrc = readFileSync(new URL('../src/backdrops/dunes.js', import.meta.url), 'utf8');
  assert.ok(dunesSrc.includes('uWind'), 'the dunes read the wind');
  assert.ok(dunesSrc.includes('fwidth('), 'the ripples fade with the pixel footprint');
  const cost = worldCost('dunes');
  assert.ok(cost.fbm <= 6, 'dunes fbm within ceiling');
  assert.ok(cost.vnoise <= 4, 'dunes vnoise within ceiling');
});

test('3D world budgets sit under MAX_BUDGET and reject over-budget or unknown worlds', () => {
  assert.deepEqual(MAX_BUDGET, { objects: 40, triangles: 120000, particles: 4096 });
  for (const id of BACKDROP_ORDER) {
    const b = budgetFor(id);
    assert.ok(b, `budgetFor(${id}) returns a budget`);
    assert.ok(b.objects <= MAX_BUDGET.objects);
    assert.ok(b.triangles <= MAX_BUDGET.triangles);
    assert.ok(b.particles <= MAX_BUDGET.particles);
    assert.equal(fitsBudget(id, b), true);
    assert.equal(fitsBudget(id, { objects: b.objects + 1, triangles: b.triangles, particles: b.particles }), false);
  }
  assert.equal(budgetFor('unknown'), null);
  assert.equal(fitsBudget('unknown', { objects: 1, triangles: 2, particles: 0 }), false);
  assert.equal(fitsBudget('clouds', { objects: -1, triangles: 0, particles: 0 }), false);
  assert.equal(Object.keys(WORLD_BUDGETS).length, BACKDROP_ORDER.length);
});

test('a world that opts out of boot precompile is only warmed on demand, never at load', async () => {
  assert.equal(worldFor('nebula').prewarm, false, 'nebula defers its boot compile');
  assert.equal(worldFor('stage').prewarm, true, 'other worlds still precompile at boot');

  const renderer = {
    toneMappingExposure: 1,
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    compileAsync: async () => {},
    getClearColor: (c) => c,
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
  };
  const backdrop = new Backdrop(null, new ThreeScene(), null, null, { visible: true }, null);
  backdrop.renderer = renderer;
  const mounted = [];
  const mount = backdrop._mountWorld.bind(backdrop);
  backdrop._mountWorld = (id) => { mounted.push(id); return mount(id); };

  await backdrop.compile();
  assert.equal(backdrop.programs().compiled, true);
  assert.ok(mounted.length > 0, 'compile() still mounts the other worlds');
  assert.ok(!mounted.includes('nebula'), 'compile() skips the deferred world');

  // Nothing warms in the background: wait past any old idle/timer window.
  await new Promise((r) => setTimeout(r, 1700));
  assert.ok(!mounted.includes('nebula'), 'no deferred warm fires after load');

  mounted.length = 0;
  await backdrop.prewarm('nebula');
  assert.deepEqual(mounted, ['nebula'], 'prewarm() mounts the deferred world once');
  assert.ok(!backdrop.live().includes('nebula'), 'the warmed instance is unmounted again');

  mounted.length = 0;
  await backdrop.prewarm('nebula');
  assert.deepEqual(mounted, [], 'prewarm() is a no-op once the world is warmed');
  backdrop.dispose();
});

test('backdrop.js is a world orchestrator using node materials, uThemeMix, async compile(), and renderer-agnostic programs()', () => {
  const source = readFileSync(new URL('../src/backdrop.js', import.meta.url), 'utf8');
  assert.ok(source.includes('uThemeMix'), 'backdrop.js drives uThemeMix');
  assert.ok(!source.includes('uFade'), 'backdrop.js no longer references uFade');
  assert.ok(!source.includes('ShaderMaterial'), 'backdrop.js no longer builds GLSL ShaderMaterials');
  assert.ok(!source.includes('backdropglsl'), 'backdrop.js no longer imports backdropglsl.js');
  assert.ok(!source.includes('WebGLRenderTarget'), 'backdrop.js uses THREE.RenderTarget instead of WebGLRenderTarget');
  assert.ok(source.includes('new RenderTarget('), 'backdrop.js allocates RenderTarget from three/webgpu');
  assert.ok(source.includes('worldRegistry'), 'backdrop.js builds worlds from the world registry');
  assert.ok(source.includes('createCompositeMaterial('), 'backdrop.js builds the composite quad via createCompositeMaterial');
  assert.ok(source.includes('async compile()'), 'backdrop.js compiles asynchronously via compile()');
  assert.ok(source.includes('this.renderer.compileAsync('), 'backdrop.js compiles materials via renderer.compileAsync');
  assert.ok(!source.includes('renderer.info.programs'), 'WebGPURenderer does not expose renderer.info.programs');
  assert.match(
    source,
    /programs\(\)\s*\{\s*return\s*\{\s*count:\s*this\._registry\.ids\.length,\s*compiled:\s*this\._compiled\s*\};/,
    'programs() returns registered world count and compiled flag',
  );
});

test('dispose releases what the backdrop created, and is safe twice', () => {
  const source = readFileSync(new URL('../src/backdrop.js', import.meta.url), 'utf8');
  const start = source.indexOf('dispose() {');
  assert.ok(start >= 0, 'the class has a dispose');
  const end = source.indexOf('\n  }', start);
  const body = source.slice(start, end);
  assert.ok(body.includes('this._disposed'), 'a guard makes the second call a no-op');
  assert.ok(body.includes('this._outgoing'), 'dispose unmounts and frees the outgoing world');
  assert.ok(body.includes('this._current'), 'dispose unmounts and frees the current world');
  assert.ok(body.includes('this._unmountWorld('), 'each live world is unmounted and disposed');
  assert.ok(body.includes('this.quad.geometry.dispose()'), 'the quad geometry is released');
  assert.ok(body.includes('this.quad.material.dispose()'), 'the quad material is released');
  assert.ok(body.includes('this.shadow.geometry.dispose()'), 'the shadow geometry is released');
  assert.ok(body.includes('this.shadow.material.dispose()'), 'the shadow material is released');
  assert.ok(body.includes('this.targets'), 'dispose walks the offscreen targets');
  assert.ok(body.includes('target.dispose()'), 'each target is released');
  assert.ok(body.includes('this.pmrem.dispose()'), 'the pmrem generator is released');
  assert.ok(body.includes('this._fallbackKeys'), 'the fallback key texture is released');
  // The stage's own lights, floor, scene and background textures are not
  // the backdrop's to release.
  assert.ok(!body.includes('this.lights'), 'dispose does not touch the stage lights');
  assert.ok(!body.includes('this.floor'), 'dispose does not touch the stage floor');
  assert.ok(!body.includes('this.scene.'), 'dispose does not touch the stage scene');
});

test('Backdrop catches world build/update/render throws, logs once, and keeps the previous world and loop alive', () => {
  const floor = { visible: true };
  const backdrop = new Backdrop(null, null, null, null, floor, null);
  backdrop.set('clouds');
  backdrop.prepare(0.7);
  assert.deepEqual(backdrop.live(), ['clouds']);
  assert.equal(backdrop.state().fade, 1);

  const logged = [];
  const origErr = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    // 1. World throwing during update() during cross-fade rolls back to 'clouds' and logs once.
    backdrop.set('ocean');
    backdrop._current.update = () => { throw new Error('boom-update'); };
    assert.doesNotThrow(() => backdrop.prepare(0.1));
    assert.deepEqual(backdrop.live(), ['clouds']);
    assert.equal(backdrop.id, 'clouds');
    assert.equal(backdrop.state().fade, 1);
    assert.equal(logged.length, 1);

    // Repeating a throw for the same world id does not spam console.error.
    backdrop.set('ocean');
    backdrop._current.update = () => { throw new Error('boom-update-2'); };
    assert.doesNotThrow(() => backdrop.prepare(0.1));
    assert.equal(logged.length, 1);
    assert.deepEqual(backdrop.live(), ['clouds']);

    // 2. NaN / undefined dt never poisons fade or time.
    backdrop.set('stars');
    assert.doesNotThrow(() => backdrop.prepare(undefined));
    assert.equal(backdrop.state().fade, 0);
    backdrop.prepare(0.7);
    assert.equal(backdrop.state().fade, 1);
    assert.deepEqual(backdrop.live(), ['stars']);
  } finally {
    console.error = origErr;
    backdrop.dispose();
  }
});

test('Backdrop runtime budget guard warns once on an oversized world and keeps fading and rendering alive', () => {
  let renderCalls = 0;
  const fakeRenderer = {
    toneMappingExposure: 1,
    getDrawingBufferSize: (v) => v.set(800, 600),
    getClearColor: (c) => c.setHex(0x000000),
    getClearAlpha: () => 1,
    setClearColor: () => {},
    setClearAlpha: () => {},
    setRenderTarget: () => {},
    clear: () => {},
    render: () => { renderCalls += 1; },
  };
  const backdrop = new Backdrop(null, null, null, null, { visible: true }, null);
  backdrop.renderer = fakeRenderer;
  const origRegistry = backdrop._registry;
  const origCreate = origRegistry.create.bind(origRegistry);
  const fakeRegistry = {
    ids: origRegistry.ids,
    has: (id) => origRegistry.has(id),
    create: (id, opts) => {
      const w = origCreate(id, opts);
      if (id === 'stage') w.budget = () => ({ objects: 7, triangles: 999999, particles: 128 });
      return w;
    },
  };
  backdrop._registry = fakeRegistry;

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    backdrop.set('stage');
    assert.equal(warnings.length, 1, 'logs one console.warn for oversized world');
    assert.match(warnings[0], /stage.*triangles.*999999.*60000/);
    assert.deepEqual(backdrop.budgetWarnings(), [{ id: 'stage', field: 'triangles', value: 999999, ceiling: 60000 }]);

    // Fade still completes and rendering still runs cleanly.
    backdrop.prepare(0.3);
    backdrop.prepare(0.4);
    assert.equal(backdrop.state().fade, 1);
    assert.deepEqual(backdrop.live(), ['stage']);
    assert.ok(renderCalls > 0, 'rendering continued after budget warning');

    // Re-mounting the same world does not duplicate the first-build warning.
    backdrop.set('off');
    backdrop.prepare(0.7);
    backdrop.set('stage');
    assert.equal(warnings.length, 1, 'warning is logged only once on first build');
    assert.equal(backdrop.budgetWarnings().length, 1);
  } finally {
    console.warn = origWarn;
    backdrop.dispose();
  }
});

test('Backdrop._renderWorld raises camera.far for worlds declaring renderFar and always restores it', () => {
  const projFars = [];
  const camera = {
    far: 800,
    updateProjectionMatrix() { projFars.push(this.far); },
  };
  const renderFars = [];
  let shouldThrow = false;
  const renderer = {
    setRenderTarget: () => {},
    render: (_scene, cam) => {
      renderFars.push(cam.far);
      if (shouldThrow) throw new Error('render-boom');
    },
  };
  const backdrop = new Backdrop(null, null, camera, null, { visible: true }, null);
  backdrop.renderer = renderer;
  const target = {};
  try {
    // World with renderFar > camera.far raises far for the pass and restores it after.
    backdrop._renderWorld({ id: 'blackhole', renderFar: 25000 }, target);
    assert.deepEqual(renderFars, [25000]);
    assert.equal(camera.far, 800);
    assert.deepEqual(projFars, [25000, 800]);

    // Worlds without renderFar, or with renderFar <= camera.far, do not touch camera.far.
    renderFars.length = 0;
    projFars.length = 0;
    backdrop._renderWorld({ id: 'clouds' }, target);
    backdrop._renderWorld({ id: 'clouds', renderFar: 800 }, target);
    backdrop._renderWorld({ id: 'clouds', renderFar: 400 }, target);
    assert.deepEqual(renderFars, [800, 800, 800]);
    assert.equal(camera.far, 800);
    assert.deepEqual(projFars, []);

    // Even if renderer.render throws, camera.far is restored to 800.
    renderFars.length = 0;
    projFars.length = 0;
    shouldThrow = true;
    assert.throws(() => backdrop._renderWorld({ id: 'blackhole', renderFar: 25000 }, target), /render-boom/);
    assert.deepEqual(renderFars, [25000]);
    assert.equal(camera.far, 800);
    assert.deepEqual(projFars, [25000, 800]);
  } finally {
    backdrop.dispose();
  }
});

test('every backdrop defines a localized warm treble accent light for warm-right / cool-left shading', () => {
  for (const id of BACKDROP_ORDER) {
    const spec = BACKDROPS[id];
    assert.ok(spec.treble, `${id} defines treble accent light`);
    assert.equal(typeof spec.treble.color, 'number', `${id} treble color is hex integer`);
    assert.ok(spec.treble.intensity > 0, `${id} treble intensity is positive`);
    assert.ok(Array.isArray(spec.treble.pos) && spec.treble.pos[0] > 0, `${id} treble sits on upper/right side`);
  }
});

test('environmentProbeSpec provides glare-safe, world-matched IBL probes for every backdrop', () => {
  for (const id of [...BACKDROP_ORDER, 'video']) {
    const spec = environmentProbeSpec(id);
    assert.equal(spec.id, id);
    assert.ok(spec.zenithScale <= 0.08, `${id} zenithScale must stay restrained to prevent black-key glare`);
    assert.ok(spec.environmentIntensity >= 0.42 && spec.environmentIntensity <= 0.85, `${id} intensity out of bounds`);
    assert.ok(spec.blurSigma > 0 && spec.blurSigma <= 0.25, `${id} blurSigma out of bounds`);
    assert.ok(Number.isInteger(spec.horizonColor) && spec.horizonColor >= 0);
    assert.ok(Number.isInteger(spec.keyStripColor) && spec.keyStripColor >= 0);
    assert.ok(Number.isInteger(spec.rimStripColor) && spec.rimStripColor >= 0);
  }

  // Unknown backdrop falls back safely to 'off'.
  assert.equal(environmentProbeSpec('nonexistent').id, 'off');

  // Distinct worlds produce distinct reflection palettes and intensities.
  const clouds = environmentProbeSpec('clouds');
  const blackhole = environmentProbeSpec('blackhole');
  const ocean = environmentProbeSpec('ocean');
  assert.notEqual(clouds.horizonColor, ocean.horizonColor);
  assert.notEqual(blackhole.rimStripColor, ocean.rimStripColor);
  assert.ok(blackhole.environmentIntensity < clouds.environmentIntensity);
});

test('scene.js caches dynamic backdrop PMREM probes and disposes render targets cleanly', () => {
  const sceneSrc = readFileSync(new URL('../src/scene.js', import.meta.url), 'utf8');
  assert.match(sceneSrc, /environmentProbeSpec\(/, 'Scene should derive IBL probe params from backdroppolicy');
  assert.match(sceneSrc, /this\._envCache/, 'Scene should cache PMREM probes per backdrop');
  assert.match(sceneSrc, /this\._applyEnvironment\(/, 'Scene should swap scene.environment on backdrop change');
  assert.match(sceneSrc, /disposeEnvironments\s*\(/, 'Scene should expose PMREM render-target disposal');
});

test('shadowFrustumForPreset tightens bounds for close and top presets while keeping full case coverage in wide views', () => {
  const area = (f) => (f.right - f.left) * (f.top - f.bottom);
  const close = shadowFrustumForPreset('close');
  const top = shadowFrustumForPreset('top');
  const perform = shadowFrustumForPreset('perform');
  const front = shadowFrustumForPreset('front');
  const side = shadowFrustumForPreset('side');

  assert.ok(area(close) < area(top), 'close preset tightens frustum over top view');
  assert.ok(area(top) < area(perform), 'top preset tightens frustum over wide stage views');
  assert.equal(area(perform), area(front));
  assert.equal(area(perform), area(side));
  assert.deepEqual(shadowFrustumForPreset('unknown'), PRESET_SHADOW_FRUSTUMS.top);

  for (const [name, f] of Object.entries(PRESET_SHADOW_FRUSTUMS)) {
    assert.ok(f.left < f.right && f.bottom < f.top && f.near > 0 && f.far > f.near, `${name} frustum bounds valid`);
    assert.ok(f.bias < 0 && f.normalBias > 0 && f.radius > 0, `${name} shadow bias/radius valid`);
  }
});

test('scene.js applies adaptive shadow frustums on light init and camera preset switches', () => {
  const sceneSrc = readFileSync(new URL('../src/scene.js', import.meta.url), 'utf8');
  assert.match(sceneSrc, /shadowFrustumForPreset\(/, 'Scene imports and uses shadowFrustumForPreset');
  assert.match(sceneSrc, /_applyShadowFrustum\(/, 'Scene applies shadow frustum updates');
  assert.match(sceneSrc, /updateProjectionMatrix\(\)/, 'Scene updates directional shadow camera projection matrix');
});
