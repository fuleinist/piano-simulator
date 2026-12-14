import * as THREE from 'three';
import { PLATE_Y, cameraFar, plateSize } from '../backdroppolicy.js';
import { createUniforms } from '../backdropcommon.js';

// The world contract shared by every backdrop world.
//
// A world owns a THREE.Group that the orchestrator mounts into the plate scene,
// builds its geometry/materials headlessly (with no renderer or DOM required),
// reports its shader sample cost and measured 3D resource budget, applies tier
// changes without rebuilding, and frees every resource it created on dispose().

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

/** Measure `{ objects, triangles, particles }` across a world's built THREE.Group. */
export function measureGroupBudget(group) {
  let objects = 0;
  let triangles = 0;
  let particles = 0;
  if (!group) return { objects, triangles, particles };

  group.traverse((obj) => {
    if (obj === group) return;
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
    } else if (obj.isInstancedMesh) {
      objects += 1;
      const instances = Number.isFinite(obj.count) ? Math.max(0, obj.count) : 0;
      triangles += geometryTriangles(obj.geometry) * instances;
      if (obj.userData && obj.userData.isParticles) particles += instances;
    } else if (obj.isMesh) {
      objects += 1;
      triangles += geometryTriangles(obj.geometry);
    } else if (obj.isLine) {
      objects += 1;
    }
  });

  return { objects, triangles, particles };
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
    this._tier = 0;
    this._built = false;
    this._disposed = false;
    this._ownedTextures = new Set();

    this._resolveReady = null;
    this._ready = new Promise((resolve) => {
      this._resolveReady = resolve;
    });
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
    this._group.clear();
  }
}
