import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { Fn, cameraViewMatrix, clamp, exp, length, mrt, positionLocal, uv, vec3, vec4 } from 'three/tsl';
import { PLATE_Y, cameraFar, plateSize } from '../backdroppolicy.js';
import { createContext, createUniforms, measureBuilder } from '../backdropcommon.js';

// The world contract shared by every backdrop world.
//
// A world owns a THREE.Group that the orchestrator mounts into the plate scene,
// builds its geometry/materials headlessly (with no renderer or DOM required),
// reports its shader sample cost and measured 3D resource budget, applies tier
// changes cleanly without leaking old resources, and frees every resource it
// created on dispose().
//
// PLATE FRAME COORDINATES (shared by all 3D worlds via `this.plateFrame()`):
//   Origin : (0, PLATE_Y, 0) in stage world coordinates (PLATE_Y = -8.5,
//            five times deeper than FLOOR_Y = -1.7, staying under the piano).
//   Rotation: rotation.x = -Math.PI / 2, matching createPlateMesh():
//     +X  -> world +X  (across the plate / left-to-right along the keyboard)
//     +Y  -> world -Z  (toward the horizon; large +Y maps to the shader horizon)
//     +Z  -> world +Y  (up out of the plate toward the stage / piano)
//   Inverse (world direction -> plate-frame direction):
//     plate(x, y, z) = (world.x, -world.z, world.y)
//   Span   : `plateSize(cameraFar())` stored in `frame.userData.plateSize`.

/** Convert an sRGB hex (0xRRGGBB) to scene-linear RGB that round-trips through toneFit + toSRGB. */
export function hexToSceneLinear(hex, exposure = 1.06) {
  const srgb = [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
  const lin = srgb.map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  // Exact inverse of ACES_OUT (matching backdropcommon.js ACES_OUT_INV).
  const y0 = Math.min(0.643038 * lin[0] + 0.311187 * lin[1] + 0.045775 * lin[2], 0.999);
  const y1 = Math.min(0.059269 * lin[0] + 0.931436 * lin[1] + 0.009295 * lin[2], 0.999);
  const y2 = Math.min(0.005962 * lin[0] + 0.063929 * lin[1] + 0.930118 * lin[2], 0.999);
  const solve = (y) => {
    const a = 1.0 - y * 0.983729;
    const b = 0.0245786 - y * 0.4329510;
    const c = -(0.000090537 + y * 0.238081);
    const disc = Math.max(b * b - 4.0 * a * c, 0.0);
    return (-b + Math.sqrt(disc)) / (2.0 * a);
  };
  const v0 = solve(y0);
  const v1 = solve(y1);
  const v2 = solve(y2);
  const scale = 0.6 / Math.max(exposure, 1e-4);
  // Exact inverse of ACES_IN (matching backdropcommon.js ACES_IN_INV).
  return [
    Math.max(0, (1.764741 * v0 - 0.675778 * v1 - 0.088963 * v2) * scale),
    Math.max(0, (-0.147028 * v0 + 1.160252 * v1 - 0.013224 * v2) * scale),
    Math.max(0, (-0.036337 * v0 - 0.162436 * v1 + 1.198773 * v2) * scale),
  ];
}

/**
 * Camera billboard basis `{ right, up, towardCam }` expressed in plate-frame
 * coordinates (`plate = (world.x, -world.z, world.y)`), derived directly from
 * `cameraViewMatrix` rows so billboards orient cleanly at every pitch/orbit
 * including straight-down top view with no poles or per-frame CPU work.
 */
export function billboardBasisPlate() {
  const rx = cameraViewMatrix.element(0).x;
  const ry = cameraViewMatrix.element(1).x;
  const rz = cameraViewMatrix.element(2).x;
  const ux = cameraViewMatrix.element(0).y;
  const uy = cameraViewMatrix.element(1).y;
  const uz = cameraViewMatrix.element(2).y;
  const fx = cameraViewMatrix.element(0).z;
  const fy = cameraViewMatrix.element(1).z;
  const fz = cameraViewMatrix.element(2).z;
  return {
    right: vec3(rx, rz.negate(), ry),
    up: vec3(ux, uz.negate(), uy),
    towardCam: vec3(fx, fz.negate(), fy),
  };
}

/** Measure and aggregate `{ cost, midiUniforms, samplers, keyReads }` across multiple TSL builders. */
export function measureBuilders(builders, uniforms = createUniforms()) {
  const cost = { fbm: 0, vnoise: 0, loops: 0, textures: 0 };
  const midiUniforms = new Set();
  const samplers = new Set();
  let keyReads = 0;
  for (const builder of builders) {
    const m = measureBuilder(builder, uniforms);
    cost.fbm += m.cost.fbm;
    cost.vnoise += m.cost.vnoise;
    cost.loops += m.cost.loops;
    cost.textures += m.cost.textures;
    keyReads += m.keyReads;
    for (const u of m.midiUniforms) midiUniforms.add(u);
    for (const s of m.samplers) samplers.add(s);
  }
  return {
    cost,
    midiUniforms: [...midiUniforms],
    samplers: [...samplers],
    keyReads,
  };
}

/** Count triangles contributed by one BufferGeometry, respecting drawRange. */
function geometryTriangles(geometry) {
  if (!geometry) return 0;
  let count = 0;
  if (geometry.index) {
    count = geometry.index.count;
  } else if (geometry.attributes && geometry.attributes.position) {
    count = geometry.attributes.position.count;
  }
  if (geometry.drawRange && Number.isFinite(geometry.drawRange.count)) {
    count = Math.min(count, Math.max(0, geometry.drawRange.count));
  }
  return Math.floor(count / 3);
}

/** Count active rendered instances for an InstancedMesh or InstancedBufferGeometry. */
function renderedInstances(obj) {
  let instances = obj.isInstancedMesh
    ? (Number.isFinite(obj.count) ? Math.max(0, obj.count) : 0)
    : 1;
  const geo = obj.geometry;
  if (geo && geo.isInstancedBufferGeometry && Number.isFinite(geo.instanceCount)) {
    const geoCount = Math.max(0, geo.instanceCount);
    instances = obj.isInstancedMesh ? Math.min(instances, geoCount) : geoCount;
  }
  return instances;
}

/** Measure `{ objects, triangles, particles }` across a world's built THREE.Group. */
export function measureGroupBudget(group) {
  let objects = 0;
  let triangles = 0;
  let particles = 0;
  if (!group) return { objects, triangles, particles };

  const visit = (obj) => {
    if (obj !== group && obj.visible === false) return;
    if (obj !== group) {
      if (obj.isPoints) {
        objects += 1;
        const pos = obj.geometry && obj.geometry.attributes && obj.geometry.attributes.position;
        let count = pos ? pos.count : 0;
        if (obj.geometry && obj.geometry.drawRange && Number.isFinite(obj.geometry.drawRange.count)) {
          count = Math.min(count, Math.max(0, obj.geometry.drawRange.count));
        }
        particles += count;
      } else if (obj.isSprite) {
        objects += 1;
        particles += 1;
      } else if (obj.isInstancedMesh || obj.isMesh) {
        objects += 1;
        const instances = renderedInstances(obj);
        const mat = obj.material;
        const doubleSided = Array.isArray(mat)
          ? mat.some((m) => m && m.side === THREE.DoubleSide)
          : Boolean(mat && mat.side === THREE.DoubleSide);
        const passes = doubleSided ? 2 : 1;
        triangles += geometryTriangles(obj.geometry) * instances * passes;
        if (obj.userData && obj.userData.isParticles) particles += instances;
      } else if (obj.isLine) {
        objects += 1;
      }
    }
    if (obj.children) {
      for (const child of obj.children) visit(child);
    }
  };

  visit(group);
  return { objects, triangles, particles };
}

/** Build an inverted sky dome mesh in plate frame with a TSL fragment builder. */
export function createSkyDomeMesh(name, radius, builder, uniforms) {
  const mat = new MeshBasicNodeMaterial({
    side: THREE.BackSide, depthWrite: false, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.colorNode = Fn(() => builder(createContext(uniforms, false), uniforms))();
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 32, 20), mat);
  mesh.name = name;
  mesh.renderOrder = -10;
  mesh.frustumCulled = false;
  return mesh;
}

/** Register a selective MRT `bloomEmissive` node on a world material (activated only during PostFx MRT bloom). */
export function setBloomEmissive(material, emissiveNode) {
  material.userData.bloomEmissive = emissiveNode;
  material.userData.bloomMrt = mrt({ bloomEmissive: emissiveNode });
  return material;
}

/** Build a camera-facing sun disc mesh positioned along world `sunPos` in plate frame. */
export function createSunDiscMesh(name, sunPos, distance, radius, builder, uniforms) {
  const [sx, sy, sz] = sunPos;
  const len = Math.hypot(sx, sy, sz) || 1;
  const center = vec3((sx / len) * distance, (-sz / len) * distance, (sy / len) * distance);
  const mat = new MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: true, fog: false, toneMapped: false, lights: false,
  });
  mat.positionNode = Fn(() => {
    const basis = billboardBasisPlate();
    return center.add(basis.right.mul(positionLocal.x)).add(basis.up.mul(positionLocal.y));
  })();
  mat.colorNode = Fn(() => builder(createContext(uniforms, false), uniforms))();
  setBloomEmissive(mat, Fn(() => {
    const p = uv().sub(0.5).mul(2.0);
    const r = length(p);
    const glow = exp(r.mul(r).negate().mul(5.2)).mul(1.35);
    return vec4(uniforms.uSunColor.mul(glow), clamp(glow, 0.0, 1.0));
  })());
  const mesh = new THREE.Mesh(new THREE.CircleGeometry(radius, 24), mat);
  mesh.name = name;
  mesh.renderOrder = -5;
  mesh.frustumCulled = false;
  return mesh;
}

/** Build the deep horizontal plate mesh used by procedural shader worlds. */
export function createPlateMesh(material, policy = null) {
  const side = policy && Number.isFinite(policy.plateSize)
    ? policy.plateSize
    : plateSize(cameraFar());
  const y = policy && Number.isFinite(policy.plateY)
    ? policy.plateY
    : PLATE_Y;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(side, side), material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = y;
  return mesh;
}

export class World {
  /**
   * Whether Backdrop.compile() precompiles this world at page load. A world
   * whose shader or GPU set-up is heavy enough to stall the boot sets this to
   * false; the orchestrator then warms it from an idle callback after the
   * first frame, so the page is interactive before its pipeline is built.
   */
  static prewarm = true;

  constructor({ id, scene = null, camera = null, renderer = null, uniforms = null, policy = null } = {}) {
    this._id = id;
    this.scene = scene;
    this.camera = camera;
    this.renderer = renderer;
    this._ownsUniforms = !uniforms;
    this.uniforms = uniforms || createUniforms();
    this.policy = policy;

    this._group = new THREE.Group();
    this._group.name = `world:${id}`;
    this._plateFrame = null;
    this._tier = 0;
    this._built = false;
    this._disposed = false;
    this._ownedTextures = new Set();

    this._resolveReady = null;
    this._ready = new Promise((resolve) => {
      this._resolveReady = resolve;
    });
  }

  /**
   * Return this world's plate-frame THREE.Group (creating it lazily):
   * positioned at `y = PLATE_Y`, rotated by `rotation.x = -Math.PI / 2`, and
   * carrying `userData.plateSize = plateSize()` so 3D worlds build with
   * +X across the keyboard, +Y toward the horizon, and +Z up out of the plate.
   */
  plateFrame() {
    if (!this._plateFrame) {
      const side = this.policy && Number.isFinite(this.policy.plateSize)
        ? this.policy.plateSize
        : plateSize(cameraFar());
      const y = this.policy && Number.isFinite(this.policy.plateY)
        ? this.policy.plateY
        : PLATE_Y;
      const frame = new THREE.Group();
      frame.name = `plateFrame:${this._id}`;
      frame.rotation.x = -Math.PI / 2;
      frame.position.y = y;
      frame.userData.plateSize = side;
      frame.userData.plateY = y;
      this._plateFrame = frame;
    }
    return this._plateFrame;
  }

  get id() {
    return this._id;
  }

  get group() {
    return this._group;
  }

  get ready() {
    return this._ready;
  }

  /**
   * Build the world's group contents once, before `ready` resolves.
   * Works headlessly with no renderer.
   */
  build() {
    if (this._built || this._disposed) return this._ready;
    this._built = true;
    const result = this._build();
    if (result && typeof result.then === 'function') {
      result.then(() => {
        if (this._resolveReady) this._resolveReady(this);
      });
    } else if (this._resolveReady) {
      this._resolveReady(this);
    }
    return this._ready;
  }

  /** Subclass hook that populates `this._group`. */
  _build() {}

  /** Per-frame update. Zero allocation per call. */
  update(_dt, _ctx) {}

  /** Apply a quality tier without rebuilding geometry or materials. */
  setTier(tier) {
    this._tier = tier | 0;
  }

  /** Shader sample counters `{ fbm, vnoise, loops, textures }`. */
  cost() {
    return { fbm: 0, vnoise: 0, loops: 0, textures: 0 };
  }

  /** Resource counts `{ objects, triangles, particles }` measured from `this.group`. */
  budget() {
    return measureGroupBudget(this._group);
  }

  /** Free geometries, materials, and world-owned textures, and empty the group. Idempotent. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;

    const sharedKeyTex = !this._ownsUniforms && this.uniforms && this.uniforms.uKeyTexture
      ? this.uniforms.uKeyTexture.value
      : null;

    const geometries = new Set();
    const materials = new Set();
    const textures = new Set(this._ownedTextures);

    this._group.traverse((obj) => {
      if (obj.geometry && typeof obj.geometry.dispose === 'function') {
        geometries.add(obj.geometry);
      }
      if (obj.material) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of mats) {
          if (!mat) continue;
          materials.add(mat);
          for (const val of Object.values(mat)) {
            if (val && val.isTexture && val !== sharedKeyTex) {
              textures.add(val);
            }
          }
        }
      }
    });

    if (this._ownsUniforms && this.uniforms && this.uniforms.uKeyTexture && this.uniforms.uKeyTexture.value) {
      textures.add(this.uniforms.uKeyTexture.value);
    }

    for (const tex of textures) tex.dispose();
    for (const mat of materials) mat.dispose();
    for (const geo of geometries) geo.dispose();

    this._ownedTextures.clear();
    if (this._plateFrame) {
      this._plateFrame.clear();
      this._plateFrame = null;
    }
    this._group.clear();
  }
}
