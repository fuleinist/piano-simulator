import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import { MidiBusState } from '../src/midibuspolicy.js';
import { MidiBus } from '../src/midibus.js';
import { createUniforms } from '../src/backdropcommon.js';
import { BOARD_W, X_MIN } from '../src/layout.js';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

// keys is a Float32Array, so expected values go through Math.fround.
test('a press clamps to the ends of the strip', () => {
  const s = new MidiBusState();
  s.onPress(10, 0.5); // below A0
  s.onPress(120, 0.4); // above C8
  assert.equal(s.keys[0], Math.fround(0.5));
  assert.equal(s.keys[87], Math.fround(0.4));
  s.onPress(21, 0.7);
  assert.equal(s.keys[0], Math.fround(0.7), 'A0 is the first cell');
  s.onPress(108, 0.2);
  assert.equal(s.keys[87], Math.fround(0.4), 'C8 is the last cell, and the louder strike wins');
});

test('a restrike takes the louder strike, not the sum', () => {
  const s = new MidiBusState();
  s.onPress(60, 0.5);
  s.onPress(60, 0.9);
  s.onPress(60, 0.3);
  assert.equal(s.keys[60 - 21], Math.fround(0.9));
});

test('decay is frame-rate independent', () => {
  const press = (s) => { s.onPress(39, 0.9); s.onPress(60, 0.6); };
  const one = new MidiBusState();
  press(one);
  one.update(0.1);
  const many = new MidiBusState();
  press(many);
  for (let i = 0; i < 10; i++) many.update(0.01);
  // The key cells round to float32 on every write, so ten small steps
  // land within a few float32 ulps of the single large one.
  assert.ok(Math.abs(one.keys[39 - 21] - many.keys[39 - 21]) < 1e-5, 'the key decay agrees');
  assert.ok(Math.abs(one.energy - many.energy) < 1e-9, 'the energy decay agrees');
});

test('the balance chases the sounding mean pitch and returns to the middle', () => {
  const s = new MidiBusState();
  s.onPress(21, 0.2);
  s.onPress(108, 1.0);
  s.update(0.25);
  // Both keys decayed by the same factor, so the mean pitch is the
  // intensity-weighted mean of the two, mapped onto 0..1. The key cells
  // are float32, which leaves a few parts in a billion of slack.
  const want = ((0.2 * 21 + 1.0 * 108) / 1.2 - 21) / 87;
  assert.ok(Math.abs(s.pitchBalance - want) < 1e-6, `balance ${s.pitchBalance} vs ${want}`);
  s.update(60);
  assert.ok(Math.abs(s.pitchBalance - 0.5) < 1e-12, 'silence returns the balance to the middle');
  assert.ok(s.energy < 1e-6, 'the energy falls away with the silence');
});

test('the damper pedal slows the decay', () => {
  const plain = new MidiBusState();
  plain.onPress(60, 0.9);
  plain.update(1);
  const held = new MidiBusState();
  held.onPress(60, 0.9);
  held.setSustain(true);
  held.update(1);
  assert.ok(held.keys[60 - 21] > plain.keys[60 - 21], 'the held key keeps more energy');
  held.update(5);
  assert.equal(held.sustain, 1, 'the pedal eases all the way down');
  held.setSustain(false);
  held.update(10);
  assert.equal(held.sustain, 0, 'and all the way back up');
});

test('dirty tracks whether a byte actually moved', () => {
  const s = new MidiBusState();
  assert.equal(s.dirty, true, 'a fresh bus is dirty so its first frame uploads');
  s.onPress(60, 1.0);
  assert.equal(s.dirty, true);
  s.update(0.016);
  assert.equal(s.dirty, true, 'the strike changed a byte');
  s.update(10);
  assert.equal(s.dirty, true, 'the decay to silence changed a byte');
  s.update(0.016);
  assert.equal(s.dirty, false, 'a quiet frame uploads nothing');
  s.update(0.016);
  assert.equal(s.dirty, false);
});

test('a zero-velocity press changes no byte', () => {
  const s = new MidiBusState();
  s.onPress(60, 0);
  assert.equal(s.dirty, true, 'the press flags the state');
  s.update(0.016);
  assert.equal(s.dirty, false, 'but the next frame finds nothing to upload');
  assert.equal(s.keyBytes[60 - 21], 0);
});

test('the byte strip quantises the floats exactly', () => {
  const s = new MidiBusState();
  s.onPress(21, 1.0);
  s.onPress(108, 0.5);
  s.update(0.1);
  for (let i = 0; i < 88; i++) {
    assert.equal(s.keyBytes[i], Math.round(Math.min(1, s.keys[i]) * 255), `byte ${i}`);
  }
  assert.ok(s.keyBytes[0] > s.keyBytes[87], 'a louder key is a brighter byte');
});

test('a zero or negative frame changes nothing', () => {
  const s = new MidiBusState();
  s.onPress(39, 0.9);
  s.update(0.016);
  const keys = Float32Array.from(s.keys);
  const bytes = Uint8Array.from(s.keyBytes);
  const snap = { energy: s.energy, pitchBalance: s.pitchBalance, sustain: s.sustain, dirty: s.dirty };
  s.update(0);
  s.update(-1);
  s.update(Number.NaN);
  assert.deepEqual(s.keys, keys);
  assert.deepEqual(s.keyBytes, bytes);
  assert.equal(s.energy, snap.energy);
  assert.equal(s.pitchBalance, snap.pitchBalance);
  assert.equal(s.sustain, snap.sustain);
  assert.equal(s.dirty, snap.dirty);
});

test('the bus is one 88x1 texture reading the state buffer directly', () => {
  const bus = new MidiBus();
  const tex = bus.keyTexture;
  assert.equal(tex.image.width, 88);
  assert.equal(tex.image.height, 1);
  assert.equal(tex.format, THREE.RedFormat);
  assert.equal(tex.type, THREE.UnsignedByteType);
  assert.equal(tex.magFilter, THREE.LinearFilter);
  assert.equal(tex.minFilter, THREE.LinearFilter);
  assert.equal(tex.generateMipmaps, false);
  assert.equal(tex.image.data, bus.state.keyBytes, 'the texture reads the policy buffer, not a copy');
  assert.deepEqual(Object.keys(bus.uniforms), ['uEnergy', 'uPitchBalance', 'uSustain', 'uKeyTexture']);
});

test('the texture uploads only when a byte moved', () => {
  const bus = new MidiBus();
  bus.update(0.016); // no press: nothing moved
  assert.equal(bus.keyTexture.version, 0);
  bus.onPress(60, 0.9);
  bus.update(0.016);
  assert.ok(bus.keyTexture.version >= 1, 'the strike uploads');
  bus.update(60); // the key decays to silence: one more upload
  assert.ok(bus.keyTexture.version >= 2);
  const quiet = bus.keyTexture.version;
  bus.update(0.016);
  bus.update(0.016);
  assert.equal(bus.keyTexture.version, quiet, 'a settled keyboard uploads nothing');
});

test('the uniforms copy the policy state every frame', () => {
  const bus = new MidiBus();
  bus.onPress(21, 0.3);
  bus.onPress(108, 1.0);
  bus.setSustain(true);
  bus.update(0.25);
  assert.equal(bus.uniforms.uEnergy.value, bus.state.energy);
  assert.equal(bus.uniforms.uPitchBalance.value, bus.state.pitchBalance);
  assert.equal(bus.uniforms.uSustain.value, bus.state.sustain);
  assert.equal(bus.uniforms.uKeyTexture.value, bus.keyTexture);
  assert.ok(bus.state.energy > 0);
  assert.ok(bus.state.pitchBalance > 0.5, 'the balance leans towards the top of the keyboard');
});

test('disposing the bus disposes its texture', () => {
  const bus = new MidiBus();
  let fired = 0;
  bus.keyTexture.addEventListener('dispose', () => { fired++; });
  bus.dispose();
  assert.equal(fired, 1);
});

test('main.js feeds the bus every frame', () => {
  const main = read('src/main.js');
  assert.match(main, /scene\.midiBus\.onPress\(midi, velocity\)/);
  assert.match(main, /fx\.burst\(midi, velocity\)/, 'the strike still reaches the effect');
  assert.match(main, /player\.pedalState\.active\(\)/);
  assert.match(main, /scene\.midiBus\.setSustain\(down\.includes\('damper'\)\)/);
  assert.match(main, /scene\.midiBus\.update\(dt\)/);
  assert.ok(
    main.indexOf('scene.midiBus.update(dt)') < main.indexOf('scene.render(recorder.recording)'),
    'the bus runs before the frame is drawn',
  );
});

test('bindUniforms copies scalar MIDI state into TSL uniform nodes without breaking plain uniforms', () => {
  const bus = new MidiBus();
  const tslUniforms = createUniforms({ keyTexture: bus.keyTexture });
  bus.onPress(21, 0.3);
  bus.onPress(108, 1.0);
  bus.setSustain(true);
  bus.update(0.25);
  bus.bindUniforms(tslUniforms);
  assert.equal(tslUniforms.uEnergy.value, bus.state.energy);
  assert.equal(tslUniforms.uPitchBalance.value, bus.state.pitchBalance);
  assert.equal(tslUniforms.uSustain.value, bus.state.sustain);
  assert.equal(tslUniforms.uKeyTexture.value, bus.keyTexture);
  // Plain uniforms remain intact.
  assert.equal(bus.uniforms.uEnergy.value, bus.state.energy);
  assert.equal(bus.uniforms.uPitchBalance.value, bus.state.pitchBalance);
  assert.equal(bus.uniforms.uSustain.value, bus.state.sustain);
});

test('scene.js hands the bus to the backdrop', () => {
  const scene = read('src/scene.js');
  assert.match(scene, /import \{ MidiBus \} from '\.\/midibus\.js'/);
  assert.match(scene, /this\.midiBus = new MidiBus\(\)/);
  assert.match(scene, /new Backdrop\([\s\S]*?this\.midiBus\)/);
});

test('backdrop.js builds TSL uniforms from the bus or falls back to a 1x1 texture and binds floats each frame', () => {
  const backdrop = read('src/backdrop.js');
  assert.match(backdrop, /midiBus = null/);
  assert.match(backdrop, /createUniforms\(/);
  assert.match(backdrop, /fallbackKeyTexture\(\)/);
  assert.match(backdrop, /bindUniforms\(this\.uniforms\)/);
});

test('backdropcommon.js declares the bus uniforms and matches the keyboard span', () => {
  const u = createUniforms();
  for (const name of ['uEnergy', 'uPitchBalance', 'uSustain', 'uKeyTexture']) {
    assert.ok(u[name] && u[name].isNode, `${name} is a TSL node`);
  }
  const common = read('src/backdropcommon.js');
  assert.ok(common.includes(`const BOARD_W = ${BOARD_W}.0;`), 'the board width matches layout.js');
  assert.ok(common.includes(`const X_MIN = ${X_MIN}.0;`), 'the keyboard origin matches layout.js');
  assert.match(common, /const keyGlow = Fn\(/, 'keyGlow is defined in backdropcommon.js');
});