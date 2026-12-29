// Adapted from lovisdotio/cloud-lab (MIT License, Copyright (c) 2026 Lovis Odin).
// Self-contained WebGL 2 volumetric cloud renderer: GLSL sources are bundled via
// ./shaders.js and the 96x96x96 seamless periodic value+Worley noise volume is
// baked directly on the GPU at startup (zero runtime fetch, zero binary assets).
import { clouds, lighting, scene, direction, frame, rad } from './library.mjs';
import { buildForm, grid } from './forms.mjs';
import { VOLUME_GLSL, BAKE_GLSL, TRACE_GLSL, NOISE_GLSL } from './shaders.js';

export { clouds, lighting, scene, frame, direction, orbit, defaults } from './library.mjs';

const header = '#version 300 es\n';
const vertex = header + `
void main(){
  gl_Position=vec4(gl_VertexID==1 ? 3. : -1.,gl_VertexID==2 ? 3. : -1.,0.,1.);
}`;

const finish = header + `
precision highp float;
uniform highp sampler2D imageTex;
uniform vec2 resolution;
uniform float filtering;
uniform vec2 emitter;
uniform vec3 shaft;
out vec4 frag;
vec3 denoise(vec2 uv,vec3 center){
  // Range-weighted neighbours reduce the dither during single-sample motion.
  vec3 sum=center;
  float total=1.;
  for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){
    if(x==0&&y==0)continue;
    vec3 next=textureLod(imageTex,uv+vec2(x,y)/resolution,0.).rgb;
    vec3 delta=next-center;
    float w=1./(1.+dot(delta,delta)*17.);
    sum+=w*next;
    total+=w;
  }
  return sum/total;
}
// Supplement the 3D haze integral with higher-frequency shafts at openings.
// Use actual camera transmittance, never the brightness of a sunlit surface.
vec3 lightShafts(vec2 uv,float noise){
  vec2 ray=emitter-uv;
  float r=length(ray*vec2(resolution.x/resolution.y,1.));
  if(shaft.r<=.0||r>.96)return vec3(0.);
  float stop=min(.99,.41/max(r,.001));
  float flux=0.;
  float lod=clamp(log2(resolution.y*.0018),.0,3.);
  for(int i=0;i<22;i++){
    float t=(float(i)+noise)/22.;
    vec2 p=uv+ray*(t*stop);
    float aperture=textureLod(imageTex,p,lod).a;
    float base=textureLod(imageTex,p,lod+4.).a;
    flux+=max(0.,aperture-.83*base)*(.4+t);
  }
  return shaft*(flux/22.)*exp(-4.6*r)*(1.-smoothstep(.68,.96,r));
}
void main(){
  vec2 uv=gl_FragCoord.xy/resolution;
  vec3 image=textureLod(imageTex,uv,0.).rgb;
  vec3 soft=textureLod(imageTex,uv,1.35).rgb;
  vec3 bloom=textureLod(imageTex,uv,3.).rgb*.64+textureLod(imageTex,uv,5.).rgb*.36;
  float grain=fract(52.982*fract(dot(gl_FragCoord.yx,vec2(.06711056,.00583715))))-.5;
  vec3 glow=max(bloom-.57,0.)*.21;
  if(filtering>0.)image=mix(image,denoise(uv,image),filtering);
  vec3 beams=lightShafts(uv,grain+.5);
  frag=vec4(image+.33*(1.-filtering)*(image-soft)+(glow+beams)*(1.-image)+grain*.009,1.);
}`;

const cellsSize = [96, 96, 96];
const shapeSize = [160, 112, 160];
const lightSize = [96, 72, 96];
const DEFAULT_WIND_DIR = [0.923, -0.385];

// The renderer owns its WebGL2 context. No DOM, input events or animation loop.
export async function createCloudRenderer(canvas) {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    depth: false,
    antialias: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  if (!gl) throw Error('Cloud Lab needs WebGL 2. Enable graphics acceleration and reload.');

  const resources = [];
  function make(type) {
    const id = gl['create' + type]();
    resources.push(() => gl['delete' + type](id));
    return id;
  }

  function program(fragment, name, vert = vertex) {
    const prog = make('Program');
    for (const [type, src] of [[gl.VERTEX_SHADER, vert], [gl.FRAGMENT_SHADER, fragment]]) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw Error(name + ' shader ' + gl.getShaderInfoLog(sh));
      gl.attachShader(prog, sh);
      gl.deleteShader(sh);
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw Error(name + ' ' + gl.getProgramInfoLog(prog));
    const uniforms = {};
    for (let i = 0; i < gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS); ++i) {
      const { name: uname, type } = gl.getActiveUniform(prog, i);
      const location = gl.getUniformLocation(prog, uname);
      uniforms[uname] = [location, type];
    }
    return (values) => {
      gl.useProgram(prog);
      for (const [key, [loc, type]] of Object.entries(uniforms)) {
        const value = values[key];
        if (value === undefined) throw Error('Missing uniform ' + key);
        if (type === gl.FLOAT) gl.uniform1f(loc, value);
        else if (type === gl.FLOAT_VEC3) gl.uniform3fv(loc, value);
        else if (type === gl.FLOAT_VEC2) gl.uniform2fv(loc, value);
        else gl.uniform1i(loc, value);
      }
    };
  }

  const bakeNoise = program(header + NOISE_GLSL, 'Noise');
  const prepare = program(header + '#define BUILD_FIELD\n' + VOLUME_GLSL + BAKE_GLSL, 'Structure');
  const illuminate = program(header + VOLUME_GLSL + BAKE_GLSL, 'Sunlight');
  const integrate = program(header + VOLUME_GLSL + TRACE_GLSL, 'Cloud');
  const finishFrame = program(finish, 'Lens');

  const V = gl.TEXTURE_3D;
  const T = gl.TEXTURE_2D;
  const F = gl.FRAMEBUFFER;

  function bind(unit, target, tex) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, tex);
  }

  function texture(unit, target, mips, repeat = false) {
    const id = make('Texture');
    bind(unit, target, id);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (!repeat) {
      for (const dim of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) {
        gl.texParameteri(target, dim, gl.CLAMP_TO_EDGE);
      }
    }
    return id;
  }

  const cellsTex = texture(0, V, false, true);
  gl.texStorage3D(V, 1, gl.RGBA8, ...cellsSize);
  texture(1, V, false);
  gl.texStorage3D(V, 1, gl.R8, ...grid);

  function volume(unit, size, format) {
    const tex = texture(unit, V, true);
    gl.texStorage3D(V, 1 + Math.floor(Math.log2(Math.max(...size))), format, ...size);
    return { tex, size };
  }

  const field = volume(2, shapeSize, gl.RG8);
  const light = volume(3, lightSize, gl.RGBA8);
  const layers = make('Framebuffer');
  const attachments = [0, 1, 2, 3].map((i) => gl.COLOR_ATTACHMENT0 + i);
  const targets = [0, 1].map(() => {
    const fb = make('Framebuffer');
    const tex = texture(4, T, true);
    gl.bindFramebuffer(F, fb);
    gl.framebufferTexture2D(F, gl.COLOR_ATTACHMENT0, T, tex, 0);
    return { fb, tex };
  });
  gl.bindFramebuffer(F, null);
  gl.disable(gl.DITHER);

  const triangle = () => gl.drawArrays(gl.TRIANGLES, 0, 3);

  function bakeVolume({ tex, size }, unit, use, params, generateMips = true) {
    gl.bindFramebuffer(F, layers);
    gl.drawBuffers(attachments);
    gl.viewport(0, 0, size[0], size[1]);
    const values = { ...params, texel: size.map((x) => 1 / x) };
    for (let z = 0; z < size[2]; z += 4) {
      for (let a = 0; a < 4; a++) gl.framebufferTextureLayer(F, attachments[a], tex, 0, z + a);
      if (z === 0 && gl.checkFramebufferStatus(F) !== gl.FRAMEBUFFER_COMPLETE) {
        throw Error('Cannot render volume slices on this WebGL device.');
      }
      values.slice = z;
      use(values);
      triangle();
    }
    gl.bindFramebuffer(F, null);
    gl.activeTexture(gl.TEXTURE0 + unit);
    if (generateMips) gl.generateMipmap(V);
  }

  // Bake the seamless 96x96x96 3D value + Worley noise tile once on GPU startup.
  bakeVolume({ tex: cellsTex, size: cellsSize }, 0, bakeNoise, {}, false);

  let formKey = '';
  let fieldKey = '';
  let lightKey = '';
  let previous = '';
  let offset;
  let sequence = 0;
  let sizeKey = '';
  let disposed = false;

  function draw(
    options = {},
    camera,
    time = 0,
    { quality = 1, accumulate = true, history = 0.42, filtering = null } = {},
  ) {
    if (disposed) return canvas;
    const s = scene(options);
    const { cloud, seed, erosion, density, elevation, bearing, wind, scattering, rays, haze, exposure } = s;
    const { span, center, extinction, kind } = clouds[cloud];
    const lamp = lighting[s.lighting];
    const w = canvas.width;
    const h = canvas.height;
    if (!(w > 0 && h > 0)) return canvas;

    const { position, yaw, pitch, fov, roll = 0 } = camera ?? frame(cloud, w / h);
    const formID = [cloud, seed].join();
    if (formID !== formKey) {
      const form = buildForm(cloud, seed);
      offset = form.offset;
      gl.activeTexture(gl.TEXTURE1);
      gl.texSubImage3D(V, 0, 0, 0, 0, ...grid, gl.RED, gl.UNSIGNED_BYTE, form.data);
      formKey = formID;
    }

    const sun = direction(bearing * rad, elevation * rad);
    const common = {
      span,
      kind,
      origin: [0, center, 0],
      offset,
      sun,
      extinction: extinction * density,
      erosion,
      cells: 0,
      form: 1,
      field: 2,
      lighting: 3,
      history: 4,
    };

    const fieldID = [formID, erosion].join();
    if (fieldID !== fieldKey) {
      for (const unit of [2, 3]) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        const wrap = (kind === 5 || kind === 7) ? gl.MIRRORED_REPEAT : gl.CLAMP_TO_EDGE;
        gl.texParameteri(V, gl.TEXTURE_WRAP_S, wrap);
        gl.texParameteri(V, gl.TEXTURE_WRAP_R, wrap);
      }
      bakeVolume(field, 2, prepare, common);
      fieldKey = fieldID;
    }

    const lightID = [fieldKey, elevation, bearing, density].join();
    if (lightKey !== lightID) {
      bakeVolume(light, 3, illuminate, common);
      lightKey = lightID;
    }

    const res = [w, h].join();
    if (res !== sizeKey) {
      for (const { tex } of targets) {
        bind(4, T, tex);
        gl.texImage2D(T, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.generateMipmap(T);
      }
      sizeKey = res;
    }

    // Only reset temporal history on discrete structural, lighting-rig, or
    // camera changes so smooth MIDI flow/scattering modulation never flashes.
    const id = [
      lightID, s.lighting, position, yaw, pitch, fov,
      s.pass, s.reveal, s.slice, roll, s.assembly, res, quality,
    ].join();
    if (id !== previous || !accumulate || s.pass >= 5) sequence = 0;
    previous = id;

    const windDir = Array.isArray(options.windDir) && options.windDir.length >= 2
      ? options.windDir
      : DEFAULT_WIND_DIR;

    const write = targets[sequence % 2];
    const read = targets[1 - (sequence % 2)];
    gl.viewport(0, 0, w, h);
    bind(4, T, read.tex);
    gl.bindFramebuffer(F, write.fb);
    integrate({
      ...lamp,
      ...common,
      resolution: [w, h],
      angles: [yaw, pitch],
      eye: position,
      fov: fov * rad,
      subpixel: [(sequence * 0.754877666 + 0.5) % 1 - 0.5, (sequence * 0.56984029 + 0.5) % 1 - 0.5],
      sequence: (sequence * 0.61803398875) % 1,
      blend: Math.min(history, sequence / (sequence + 1)),
      quality,
      roll,
      flow: [s.shear, s.lift, s.swirl],
      windDir,
      diagnostic: s.pass,
      reveal: s.reveal,
      cutPlane: s.slice,
      seconds: time * wind,
      scattering,
      rays,
      haze: haze * lamp.mist,
      exposure,
    });
    triangle();

    gl.bindFramebuffer(F, null);
    bind(4, T, write.tex);
    gl.generateMipmap(T);

    const plane = 2 * Math.tan(fov * rad * 0.5);
    const horizontal = sun[0] * Math.sin(yaw) + sun[2] * Math.cos(yaw);
    const depth = horizontal * Math.cos(pitch) + sun[1] * Math.sin(pitch);
    const x = sun[0] * Math.cos(yaw) - sun[2] * Math.sin(yaw);
    const y = sun[1] * Math.cos(pitch) - horizontal * Math.sin(pitch);
    const q = Math.max(0.01, depth) * plane;
    const emitter = [
      0.5 + (x * Math.cos(roll) + y * Math.sin(roll)) * h / (q * w),
      0.5 + (y * Math.cos(roll) - x * Math.sin(roll)) / q,
    ];
    const edge = Math.min(emitter[0], emitter[1], 1 - emitter[0], 1 - emitter[1]);
    const energy = !(s.pass && s.reveal >= 1) && depth > 0
      ? Math.min(1, Math.max(0, edge * 8)) * rays * haze * lamp.halo
      : 0;
    const shaft = lamp.direct.map((c) => Math.sqrt(c) * energy * 1.54);
    const denoiseStrength = Number.isFinite(filtering) ? filtering : (quality === 0 ? 0.74 : 0.36);
    finishFrame({ imageTex: 4, resolution: [w, h], emitter, shaft, filtering: denoiseStrength });
    triangle();
    sequence++;
    return canvas;
  }

  function still(options, camera, time = 0, samples = 8) {
    for (let i = 0; i < samples; i++) {
      draw(options, camera, time, { quality: 2, accumulate: i !== 0, history: 1, filtering: 0 });
    }
    return canvas;
  }

  return {
    draw,
    still,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const release of resources.splice(0)) release();
    },
  };
}
