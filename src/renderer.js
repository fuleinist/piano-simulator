import {
  ACESFilmicToneMapping,
  PCFShadowMap,
  SRGBColorSpace,
  WebGPURenderer,
} from 'three/webgpu';

// The renderer factory — the only module that constructs a renderer.
//
// Builds three.js r187's WebGPURenderer with its automatic WebGL2 backend. If
// init() throws (no adapter or device request failure), disposes the failed
// instance and retries once with `{ forceWebGL: true }`.

const SETTINGS = Object.freeze({
  antialias: true,
  powerPreference: 'high-performance',
  maxPixelRatio: 2,
  shadowMapEnabled: true,
  shadowMapType: PCFShadowMap,
  toneMapping: ACESFilmicToneMapping,
  toneMappingExposure: 1.06,
  outputColorSpace: SRGBColorSpace,
});

/** Pure renderer configuration values so Node tests can assert them without a canvas. */
export function rendererSettings() {
  return { ...SETTINGS };
}

function applySettings(renderer, settings) {
  const dpr = typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
    ? window.devicePixelRatio
    : 1;
  renderer.setPixelRatio(Math.min(dpr, settings.maxPixelRatio));
  renderer.shadowMap.enabled = settings.shadowMapEnabled;
  renderer.shadowMap.type = settings.shadowMapType;
  renderer.toneMapping = settings.toneMapping;
  renderer.toneMappingExposure = settings.toneMappingExposure;
  renderer.outputColorSpace = settings.outputColorSpace;
}

/**
 * Create and initialize the live renderer for `canvas`.
 * Returns `{ renderer, backend }` where `backend` is `'webgpu'` or `'webgl2'`.
 */
export async function createRenderer(canvas, { RendererClass = WebGPURenderer } = {}) {
  const settings = rendererSettings();
  const baseOptions = {
    canvas,
    antialias: settings.antialias,
    powerPreference: settings.powerPreference,
  };

  let renderer = new RendererClass(baseOptions);
  try {
    await renderer.init();
  } catch {
    try {
      await renderer.dispose();
    } catch {
      // Renderer.dispose() awaits a rejected _initPromise when init() fails; ignore and retry on WebGL2.
    }
    renderer = new RendererClass({ ...baseOptions, forceWebGL: true });
    await renderer.init();
  }

  applySettings(renderer, settings);
  const backend = renderer.backend && renderer.backend.isWebGLBackend !== true ? 'webgpu' : 'webgl2';
  return { renderer, backend };
}
