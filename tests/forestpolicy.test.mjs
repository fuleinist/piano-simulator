import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  FOREST_CLOUD_DEFAULTS,
  SNOW_ALONG_FLUTTER_SHARE,
  SNOW_HEADING_MAX,
  SNOW_SPEED_MULT_MAX,
  SNOW_SPEED_MULT_MIN,
  SNOW_STREAM_BASE_MULT,
  SNOW_STREAM_GUST_BOOST,
  createStormWindState,
  forestCloudTierConfig,
  rotateWindHeading,
  snowStreamVelocity,
  stepForestMotion,
  stepStormWindHeading,
} from '../src/forestpolicy.js';

describe('forestpolicy', () => {
  it('exposes frozen winter twilight Cloud Lab defaults and monotonically scaled tier configs', () => {
    assert.equal(Object.isFrozen(FOREST_CLOUD_DEFAULTS), true);
    assert.equal(FOREST_CLOUD_DEFAULTS.form, 'stratus');
    assert.equal(FOREST_CLOUD_DEFAULTS.preset, 'dusk');

    const t0 = forestCloudTierConfig(0);
    const t1 = forestCloudTierConfig(1);
    const t2 = forestCloudTierConfig(2);
    assert.ok(t0.width > t1.width && t1.width > t2.width);
    assert.ok(t0.quality > t1.quality && t1.quality > t2.quality);
    assert.equal(t2.accumulate, false);
    assert.deepEqual(forestCloudTierConfig(-5), t0);
    assert.deepEqual(forestCloudTierConfig(99), t2);
  });

  it('integrates wind, flutter, mist, and spindrift phases monotonically with zero backward jumps', () => {
    const state = {
      clock: 0, windPhase: 0, flutterPhase: 0, mistPhase: 0, spindriftPhase: 0,
      canopyBendX: 0, canopyBendY: 0, gustSmooth: 0,
    };

    let prevWind = 0;
    let prevFlutter = 0;
    let prevMist = 0;
    let prevSpin = 0;

    for (let i = 0; i < 120; i++) {
      const gust = i % 30 < 15 ? 0.95 : 0.05;
      const out = stepForestMotion(state, 1 / 60, {
        gust,
        crossSpeed: gust * 10,
        flightFactor: 1.0,
        dirX: 0,
        dirY: 1,
      });
      assert.equal(out, state, 'mutates state in place');
      assert.ok(state.windPhase > prevWind);
      assert.ok(state.flutterPhase > prevFlutter);
      assert.ok(state.mistPhase > prevMist);
      assert.ok(state.spindriftPhase > prevSpin);
      prevWind = state.windPhase;
      prevFlutter = state.flutterPhase;
      prevMist = state.mistPhase;
      prevSpin = state.spindriftPhase;
    }
  });

  it('smoothly bends canopy into crosswind & headwind during gusts and rebounds in lulls', () => {
    const state = {
      clock: 0, windPhase: 0, flutterPhase: 0, mistPhase: 0, spindriftPhase: 0,
      canopyBendX: 0, canopyBendY: 0, gustSmooth: 0,
    };

    for (let i = 0; i < 60; i++) {
      stepForestMotion(state, 1 / 30, {
        gust: 1.0, crossSpeed: 11.5, flightFactor: 1.0, dirX: 0, dirY: 1,
      });
    }
    const peakBendX = Math.abs(state.canopyBendX);
    const peakBendY = state.canopyBendY;
    assert.ok(peakBendX > 0.8, `expected strong lateral canopy lean during crosswind gust, got ${peakBendX}`);
    assert.ok(peakBendY < -0.8, `expected backward headwind canopy lean along -Y, got ${peakBendY}`);
    assert.ok(state.gustSmooth > 0.85);

    // Relax into calm lull with zero flight
    for (let i = 0; i < 90; i++) {
      stepForestMotion(state, 1 / 30, {
        gust: 0.0, crossSpeed: 0.0, flightFactor: 0.0, dirX: 0, dirY: 1,
      });
    }
    assert.ok(Math.abs(state.canopyBendX) < 0.15, 'canopy lateral lean rebounds smoothly');
    assert.ok(Math.abs(state.canopyBendY) < 0.15, 'canopy headwind lean rebounds smoothly');
    assert.ok(state.gustSmooth < 0.1);
  });

  it('sanitizes non-finite inputs and clamps oversized dt safely', () => {
    const state = {
      clock: NaN, windPhase: NaN, flutterPhase: Infinity, mistPhase: NaN,
      spindriftPhase: NaN, canopyBendX: NaN, canopyBendY: NaN, gustSmooth: NaN,
    };
    stepForestMotion(state, 10.0, {
      gust: NaN, crossSpeed: Infinity, flightFactor: -5, dirX: NaN, dirY: NaN,
    });
    assert.equal(state.clock, 0.1);
    assert.ok(Number.isFinite(state.windPhase) && state.windPhase > 0);
    assert.ok(Number.isFinite(state.canopyBendX) && Math.abs(state.canopyBendX) <= 2.4);
    assert.ok(Number.isFinite(state.canopyBendY) && Math.abs(state.canopyBendY) <= 2.4);
  });

  it('has zero Three.js or DOM imports in src/forestpolicy.js', () => {
    const src = fs.readFileSync(new URL('../src/forestpolicy.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]three/);
    assert.doesNotMatch(src, /\b(window|document|HTMLElement)\b/);
  });

  it('aligns snow stream velocity strictly with the blizzard wind vector (cos >= 0.999) and bounds flutter along wind', () => {
    const winds = [
      { x: -13, y: -54, z: -19 },
      { x: 18, y: -42, z: -16 },
      { x: 0, y: -26, z: -12.5 },
      { x: 0, y: 0, z: -12.5 },
    ];
    for (const wind of winds) {
      const wLen = Math.hypot(wind.x, wind.y, wind.z);
      for (const gust of [0, 0.4, 0.8, 1.0]) {
        for (const speedMult of [SNOW_SPEED_MULT_MIN, 1.0, SNOW_SPEED_MULT_MAX]) {
          const v = snowStreamVelocity({ wind, gust, speedMult });
          const dot = v.x * wind.x + v.y * wind.y + v.z * wind.z;
          const cos = dot / (v.speed * wLen);
          assert.ok(cos >= 0.999, `expected cos >= 0.999 for wind=${JSON.stringify(wind)}, got ${cos}`);
          assert.ok(v.flutterAmp <= v.speed * 0.12, `flutterAmp ${v.flutterAmp} must stay <= 12% of 1s drift ${v.speed}`);
        }
      }
    }
    assert.ok(SNOW_ALONG_FLUTTER_SHARE > 0 && SNOW_ALONG_FLUTTER_SHARE <= 0.12);
  });

  it('drives fast blizzard drift (>= 1.5x |wind| at flightFactor 1), scales monotonically with gust, and clamps speedMult', () => {
    // Representative ForestWorld wind at gust=0.8, flightFactor=1: uSnowVel ~= (-13, -54, -19), |v| ~= 58.7
    const wind = { x: -13, y: -54, z: -19 };
    const wLen = Math.hypot(wind.x, wind.y, wind.z);

    // Every flake in the bounded speedMult band [0.8, 1.4] streams >= 1.5 * |wind| at gust=0.8.
    for (const speedMult of [SNOW_SPEED_MULT_MIN, 1.0, SNOW_SPEED_MULT_MAX]) {
      const v = snowStreamVelocity({ wind, gust: 0.8, speedMult });
      assert.ok(v.speed >= 1.5 * wLen, `expected speed ${v.speed} >= ${1.5 * wLen} at gust 0.8, speedMult ${speedMult}`);
    }

    // Nominal flake (speedMult=1) stays >= 1.5 * |wind| across all gusts and increases strictly monotonically with gust.
    let prevSpeed = 0;
    for (const gust of [0.0, 0.2, 0.4, 0.6, 0.8, 1.0]) {
      const v = snowStreamVelocity({ wind, gust, speedMult: 1.0 });
      assert.ok(v.speed >= 1.5 * wLen, `expected speed ${v.speed} >= ${1.5 * wLen} at gust ${gust}`);
      assert.ok(v.speed > prevSpeed, `expected strictly increasing speed with gust (${v.speed} > ${prevSpeed})`);
      prevSpeed = v.speed;
    }

    // Per-flake speedMult is clamped to [0.8, 1.4], and out-param mutates in place (zero allocation).
    const out = { x: 0, y: 0, z: 0, speed: 0, scale: 0, dirX: 0, dirY: 0, dirZ: 0, flutterAmp: 0 };
    const low = snowStreamVelocity({ wind, gust: 0.8, speedMult: 0.1 }, out);
    assert.equal(low, out, 'reuses out buffer in place');
    const atMin = snowStreamVelocity({ wind, gust: 0.8, speedMult: SNOW_SPEED_MULT_MIN });
    assert.equal(low.speed, atMin.speed);

    const high = snowStreamVelocity({ wind, gust: 0.8, speedMult: 5.0 });
    const atMax = snowStreamVelocity({ wind, gust: 0.8, speedMult: SNOW_SPEED_MULT_MAX });
    assert.equal(high.speed, atMax.speed);
  });

  it('uses 3x stream speed constants (46.5 base, 16.5 gust boost)', () => {
    assert.equal(SNOW_STREAM_BASE_MULT, 46.5);
    assert.equal(SNOW_STREAM_GUST_BOOST, 16.5);
  });

  it('creates deterministic seeded storm wind states that vary across seeds', () => {
    const a1 = createStormWindState(42);
    const a2 = createStormWindState(42);
    const b = createStormWindState(43);

    assert.deepEqual(a1, a2);
    assert.notDeepEqual(a1, b);
    assert.equal(a1.windClock, 0);
    assert.ok(a1.windHeading >= -0.4 && a1.windHeading <= 0.4);
    assert.ok(b.windHeading >= -0.4 && b.windHeading <= 0.4);
    assert.notEqual(a1.windHeading, b.windHeading);
  });

  it('steps storm wind heading smoothly in place within [-1.30, 1.30] and bounded rate', () => {
    assert.equal(SNOW_HEADING_MAX, 1.30);
    const dt = 1 / 60;
    const steps = 500 * 60;
    const maxStepDelta = 0.2 * dt + 1e-9;

    const states = [
      createStormWindState(42),
      createStormWindState(1337),
      { ...createStormWindState(7), windHeading: SNOW_HEADING_MAX },
      { ...createStormWindState(9), windHeading: -SNOW_HEADING_MAX },
    ];

    for (const state of states) {
      let prev = state.windHeading;
      for (let i = 0; i < steps; i++) {
        const ret = stepStormWindHeading(state, dt);
        assert.equal(ret, state, 'mutates wind state in place');
        assert.ok(
          state.windHeading >= -SNOW_HEADING_MAX && state.windHeading <= SNOW_HEADING_MAX,
          `heading ${state.windHeading} out of [-${SNOW_HEADING_MAX}, ${SNOW_HEADING_MAX}]`,
        );
        const delta = Math.abs(state.windHeading - prev);
        assert.ok(delta <= maxStepDelta, `step delta ${delta} exceeded ${maxStepDelta}`);
        prev = state.windHeading;
      }
    }
  });

  it('rotates horizontal plate-frame wind vectors accurately while preserving magnitude and reusing out', () => {
    const zero = rotateWindHeading(13.5, -42.25, 0);
    assert.deepEqual(zero, { x: 13.5, y: -42.25 });

    const quarter = rotateWindHeading(1, 0, Math.PI / 2);
    assert.ok(Math.abs(quarter.x - 0) < 1e-12, `expected rx ~= 0, got ${quarter.x}`);
    assert.ok(Math.abs(quarter.y - 1) < 1e-12, `expected ry ~= 1, got ${quarter.y}`);

    const out = { x: 0, y: 0 };
    const vectors = [
      [1, 0],
      [-13, -54],
      [18.5, -26.2],
      [0, -30],
    ];
    for (const [vx, vy] of vectors) {
      const mag = Math.hypot(vx, vy);
      for (const h of [-1.3, -0.75, 0, 0.42, Math.PI / 2, 1.3]) {
        const res = rotateWindHeading(vx, vy, h, out);
        assert.equal(res, out, 'reuses out buffer in place');
        const rotMag = Math.hypot(res.x, res.y);
        assert.ok(Math.abs(rotMag - mag) <= 1e-9, `magnitude changed: ${mag} -> ${rotMag}`);
      }
    }
  });
});
