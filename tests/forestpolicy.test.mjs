import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FOREST_CLOUD_DEFAULTS,
  forestCloudTierConfig,
  stepForestMotion,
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
});
