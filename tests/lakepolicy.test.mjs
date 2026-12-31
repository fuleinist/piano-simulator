import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import {
  UYUNI_MOUNTAIN_RANGE,
  UYUNI_PALETTE,
  computeMirrorCameraBasis,
  lakeBreezeEnvelope,
  lakeTierConfig,
  stepLakeMotion,
  uyuniMountainElevation,
  uyuniRidgeSeedOffset,
} from '../src/lakepolicy.js';
import { LakeWorld } from '../src/backdrops/lake.js';
import { createUniforms } from '../src/backdropcommon.js';
import { PLATE_Y } from '../src/backdroppolicy.js';
import { PRESETS } from '../src/scene.js';

function compileMaterialWGSL(material) {
  const renderer = new WebGPURenderer({
    canvas: { width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {} },
  });
  renderer._bindings = { getSharedBindGroup: (g) => g };
  renderer.hasFeature = () => true;
  renderer.backend.capabilities.getUniformBufferLimit = () => 65536;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  const scene = new THREE.Scene();
  scene.add(mesh);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const builder = renderer.backend.createNodeBuilder(mesh, renderer);
  builder.scene = scene;
  builder.camera = camera;
  builder.material = material;
  builder.build();
  const wgsl = { vertex: builder.vertexShader, fragment: builder.fragmentShader };
  mesh.geometry.dispose();
  return wgsl;
}

test('src/lakepolicy.js is pure (no Three.js or DOM imports)', () => {
  const src = fs.readFileSync(new URL('../src/lakepolicy.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from\s+['"]three/);
  assert.doesNotMatch(src, /\b(window|document|HTMLElement)\b/);
});

test('src/backdrops/lake.js has no salt-crust polygon patches or circular cloud cutout around sun', () => {
  const src = fs.readFileSync(new URL('../src/backdrops/lake.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\buyuniHexDist\b/);
  assert.doesNotMatch(src, /\bevalSaltFringeMask\b/);
  assert.doesNotMatch(src, /\bvLakeCrust\b/);
  assert.doesNotMatch(src, /smoothstep\(\s*0\.065\s*,\s*0\.26\s*,\s*r\s*\)/);
});

test('lakeTierConfig scales geometry, panorama, detail, wave, and mirror resolution cleanly across tiers 0, 1, 2', () => {
  const t0 = lakeTierConfig(0);
  const t1 = lakeTierConfig(1);
  const t2 = lakeTierConfig(2);
  assert.ok(t0.surfaceSegments > t1.surfaceSegments && t1.surfaceSegments > t2.surfaceSegments);
  assert.ok(t0.mountainCols > t1.mountainCols && t1.mountainCols > t2.mountainCols);
  assert.ok(t0.mountainRows > t1.mountainRows && t1.mountainRows > t2.mountainRows);
  assert.ok(t0.panoramaWidth > t1.panoramaWidth && t1.panoramaWidth > t2.panoramaWidth);
  assert.ok(t0.cloudSteps > t1.cloudSteps && t1.cloudSteps > t2.cloudSteps);
  assert.ok(t0.mirrorDivisor < t1.mirrorDivisor && t1.mirrorDivisor < t2.mirrorDivisor);
  assert.equal(UYUNI_PALETTE.sunDir.length, 3);
});

test('uyuniMountainElevation produces bounded horizon ridges with prominent Tunupa volcano peak', () => {
  const seedOffset = uyuniRidgeSeedOffset(71);
  const tunupaAng = Math.atan2(UYUNI_MOUNTAIN_RANGE.tunupaX, -UYUNI_MOUNTAIN_RANGE.tunupaZ);
  let maxTunupa = -Infinity;
  let maxOpposite = -Infinity;

  for (let i = 0; i <= 24; i++) {
    const t = i / 24;
    const hTunupa = uyuniMountainElevation(t, tunupaAng, seedOffset);
    const hOpp = uyuniMountainElevation(t, tunupaAng + Math.PI, seedOffset);
    assert.ok(Number.isFinite(hTunupa) && hTunupa > -100 && hTunupa < 600, `Tunupa h=${hTunupa} bounded`);
    assert.ok(Number.isFinite(hOpp) && hOpp > -100 && hOpp < 600, `Opposite h=${hOpp} bounded`);
    maxTunupa = Math.max(maxTunupa, hTunupa);
    maxOpposite = Math.max(maxOpposite, hOpp);
  }
  assert.ok(maxTunupa > maxOpposite + 15, `Tunupa peak (${maxTunupa.toFixed(1)}) rises well above opposite ridges (${maxOpposite.toFixed(1)})`);
});

test('computeMirrorCameraBasis produces exact right-handed mirrored pose across all 5 camera presets', () => {
  const out = { pos: [0, 0, 0], right: [0, 0, 0], up: [0, 0, 0], forward: [0, 0, 0] };
  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 0.5, 1600);
  const vRight = new THREE.Vector3();
  const vUp = new THREE.Vector3();
  const vFwd = new THREE.Vector3();

  for (const [name, preset] of Object.entries(PRESETS)) {
    cam.position.set(...preset.pos);
    cam.up.set(0, name === 'top' ? 0 : 1, name === 'top' ? -1 : 0);
    cam.lookAt(...preset.target);
    cam.updateMatrixWorld();
    cam.matrixWorld.extractBasis(vRight, vUp, vFwd);
    vFwd.negate();

    const res = computeMirrorCameraBasis(
      [cam.position.x, cam.position.y, cam.position.z],
      [vRight.x, vRight.y, vRight.z],
      [vFwd.x, vFwd.y, vFwd.z],
      PLATE_Y,
      out,
    );
    assert.equal(res, out, `${name}: mutates out in place`);
    assert.ok(Math.abs(out.pos[1] - (2 * PLATE_Y - preset.pos[1])) < 1e-6, `${name}: Y mirrored across PLATE_Y`);
    // Verify right-handed orthonormality: forward × up ≈ right.
    const cx = out.forward[1] * out.up[2] - out.forward[2] * out.up[1];
    const cy = out.forward[2] * out.up[0] - out.forward[0] * out.up[2];
    const cz = out.forward[0] * out.up[1] - out.forward[1] * out.up[0];
    assert.ok(Math.hypot(cx - out.right[0], cy - out.right[1], cz - out.right[2]) < 1e-5, `${name}: right-handed basis`);
    assert.ok(out.forward[1] >= 0, `${name}: reflected camera looks upward or level (fy=${out.forward[1]})`);
  }
});

test('stepLakeMotion integrates monotonic C1 flow, ripple, breeze, and mist phases without allocating', () => {
  const state = { clock: 0, flowPhase: 0, ripplePhase: 0, breezePhase: 0, mistPhase: 0, breezeStrength: 0 };
  let prevFlow = 0;
  let prevRipple = 0;
  let prevBreeze = 0;
  let prevMist = 0;
  let minBreeze = Infinity;
  let maxBreeze = -Infinity;

  for (let i = 0; i < 300; i++) {
    const out = stepLakeMotion(state, 1 / 30, { flowSpeed: 0.38, rippleSpeed: 0.62, windScale: 1.0 });
    assert.equal(out, state, 'mutates state in place');
    assert.ok(state.flowPhase > prevFlow, 'flowPhase strictly increases');
    assert.ok(state.ripplePhase > prevRipple, 'ripplePhase strictly increases');
    assert.ok(state.breezePhase > prevBreeze, 'breezePhase strictly increases');
    assert.ok(state.mistPhase > prevMist, 'mistPhase strictly increases');
    prevFlow = state.flowPhase;
    prevRipple = state.ripplePhase;
    prevBreeze = state.breezePhase;
    prevMist = state.mistPhase;
    minBreeze = Math.min(minBreeze, state.breezeStrength);
    maxBreeze = Math.max(maxBreeze, state.breezeStrength);
  }
  assert.ok(minBreeze >= 0.17 && maxBreeze <= 1.05 && maxBreeze - minBreeze > 0.4, 'breeze varies smoothly');
  assert.ok(lakeBreezeEnvelope(0) >= 0.18 && lakeBreezeEnvelope(0) <= 1.0);
});

test('LakeWorld bakes Uyuni passes with fixed Uyuni sunDir and renders piano into planar mirror pass', () => {
  const compiledPasses = [];
  let activeTarget = null;
  let mirrorWorldRenders = 0;
  let mirrorPianoRenders = 0;

  const hostScene = new THREE.Scene();
  const stageScene = new THREE.Scene();
  stageScene.background = new THREE.Color(0x07090f);
  stageScene.fog = new THREE.Fog(0xd99b7c, 70, 160);
  const pianoGroup = new THREE.Group();
  pianoGroup.name = 'piano';
  const stageLight = new THREE.DirectionalLight(0xffc985, 2.65);
  const quadDummy = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  quadDummy.name = 'quad';
  stageScene.add(pianoGroup, stageLight, quadDummy);

  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 0.5, 800);
  cam.position.set(0, 36, 103);
  cam.lookAt(0, -9, -21);
  cam.updateMatrixWorld();

  const mockRenderer = {
    autoClear: true,
    shadowMap: { autoUpdate: true },
    backend: { isWebGPUBackend: true },
    getRenderTarget: () => activeTarget,
    setRenderTarget: (rt) => { activeTarget = rt; },
    getDrawingBufferSize: (v) => v.set(1600, 900),
    render: (scene, camera) => {
      if (scene === hostScene) {
        mirrorWorldRenders += 1;
        assert.ok(camera.position.y <= PLATE_Y, 'mirror camera sits below PLATE_Y');
        return;
      }
      if (scene === stageScene) {
        mirrorPianoRenders += 1;
        assert.equal(mockRenderer.autoClear, false, 'piano mirror pass preserves sky/mountain pass');
        assert.equal(mockRenderer.shadowMap.autoUpdate, false, 'piano mirror pass skips duplicate shadow map update');
        assert.equal(stageScene.background, null, 'piano mirror pass clears stage background');
        assert.equal(stageScene.fog, null, 'piano mirror pass clears stage fog');
        assert.equal(pianoGroup.visible, true, 'piano group visible during mirror pass');
        assert.equal(stageLight.visible, true, 'stage lights visible during mirror pass');
        assert.equal(quadDummy.visible, false, 'non-piano stage meshes hidden during mirror pass');
        assert.ok(camera.position.y <= PLATE_Y, 'piano mirror pass uses mirrored camera');
        return;
      }
      const quad = scene.children[0];
      if (quad && quad.material && compiledPasses.length < 3) {
        const wgsl = compileMaterialWGSL(quad.material);
        assert.ok(wgsl.fragment.length > 100, 'offscreen bake shader compiles cleanly to WGSL');
        compiledPasses.push(wgsl.fragment);
      }
    },
  };

  // Simulate hover prewarm while another backdrop's sun direction is active in shared uniforms.
  const uniforms = createUniforms();
  uniforms.uSunDir.value.set(0.364, 0.802, 0.474).normalize();

  const world = new LakeWorld({
    id: 'lake',
    scene: hostScene,
    camera: cam,
    renderer: mockRenderer,
    uniforms,
    policy: { plateY: PLATE_Y, stageScene },
  });
  world.build();
  hostScene.add(world.group);

  assert.ok(world.group.getObjectByName('lake:mountains'), 'Uyuni Tunupa mountain ring mounted');
  assert.ok(world.group.getObjectByName('lake:surface'), 'Uyuni mirror lake surface mounted');
  assert.equal(LakeWorld.prewarm, false, 'LakeWorld defers one-shot bakes via prewarm=false');

  world.warmUp();
  assert.equal(world.lakeUniforms.uDetailReady.value, 1, 'detail texture baked');
  assert.equal(world.lakeUniforms.uPanoramaReady.value, 1, 'volumetric cloud panorama baked');
  // Panorama bake WGSL must not depend on shared uSunDir (avoids previous-world sun during hover prewarm).
  assert.ok(!compiledPasses[1].includes('uSunDir'), 'cloud panorama bake uses fixed Uyuni sunDir instead of shared uSunDir');

  world.update(1 / 60);
  assert.equal(compiledPasses.length, 3, 'detail, cloud panorama, and wave bake shaders all compiled to WGSL');
  assert.equal(mirrorWorldRenders, 1, 'planar mirror sky/mountain pass rendered');
  assert.equal(mirrorPianoRenders, 1, 'planar mirror piano pass rendered');
  assert.equal(world.lakeUniforms.uMirrorReady.value, 1, 'mirror ready flag set');
  assert.equal(mockRenderer.autoClear, true, 'renderer.autoClear restored');
  assert.equal(mockRenderer.shadowMap.autoUpdate, true, 'renderer.shadowMap.autoUpdate restored');
  assert.ok(stageScene.background instanceof THREE.Color, 'stageScene.background restored');
  assert.ok(stageScene.fog instanceof THREE.Fog, 'stageScene.fog restored');
  assert.equal(quadDummy.visible, true, 'stageScene child visibility restored');
  assert.equal(activeTarget, null, 'renderTarget restored after passes');

  world.dispose();
  assert.equal(world.lakeUniforms.uMirrorReady.value, 0, 'mirror ready reset on dispose');
});
