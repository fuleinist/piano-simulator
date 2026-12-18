import { SRGBColorSpace, Vector2, VideoTexture } from 'three';
import { screenUV, texture, uniform, vec4 } from 'three/tsl';
import { fromSRGB, invToneFit, toSRGB } from './backdropcommon.js';
import { isVideoFile, VIDEO_CURTAIN_OPACITY, videoCoverScale } from './videopolicy.js';

/** Owns local media independently of procedural worlds, so switching away retains it. */
export class VideoBackdrop {
  constructor(uniforms, {
    createVideo = () => document.createElement('video'),
    createURL = (file) => URL.createObjectURL(file),
    revokeURL = (url) => URL.revokeObjectURL(url),
  } = {}) {
    this.uniforms = uniforms;
    this._createVideo = createVideo;
    this._createURL = createURL;
    this._revokeURL = revokeURL;
    this._media = null;
    this._pending = null;
    this.active = false;
    this.status = 'empty';
    this.filename = '';
    this.background = null;
    this.scale = uniform(new Vector2(1, 1));
    this.onChange = null;
    this._disposed = false;
  }

  get loaded() { return !!this._media; }

  _notify(status) {
    this.status = status;
    if (this.onChange) this.onChange();
  }

  _release(entry) {
    if (!entry) return;
    entry.video.onloadeddata = entry.video.onerror = null;
    entry.video.pause();
    entry.video.removeAttribute('src');
    entry.video.load();
    if (entry.texture) entry.texture.dispose();
    this._revokeURL(entry.url);
    if (entry.resolve) entry.resolve(false);
  }

  load(file) {
    if (this._disposed) return Promise.resolve(false);
    this._release(this._pending);
    this._pending = null;
    if (!isVideoFile(file)) {
      this._notify('error');
      return Promise.resolve(false);
    }
    this._notify('loading');
    return new Promise((resolve) => {
      let entry;
      try {
        const video = this._createVideo();
        entry = { video, url: this._createURL(file), resolve, texture: null };
        this._pending = entry;
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        video.autoplay = true;
        video.preload = 'auto';
        video.onloadeddata = () => {
          if (this._pending !== entry) return;
          if (!(video.videoWidth > 0 && video.videoHeight > 0)) { video.onerror(); return; }
          video.onloadeddata = null;
          entry.texture = new VideoTexture(video);
          entry.texture.colorSpace = SRGBColorSpace;
          const uv = screenUV.flipY().sub(0.5).mul(this.scale).add(0.5);
          const sample = texture(entry.texture, uv);
          // Apply the curtain in display space, then cancel the stage's ACES transfer.
          const dimmed = fromSRGB(toSRGB(sample.rgb).mul(1 - VIDEO_CURTAIN_OPACITY));
          this.background = vec4(invToneFit(dimmed, this.uniforms.uExposure), 1);
          this._release(this._media);
          this._media = entry;
          this._pending = null;
          entry.resolve = null;
          this.filename = file.name;
          this._notify('ready');
          if (this.active) this.resume();
          else video.pause();
          resolve(true);
        };
        video.onerror = () => {
          if (this._pending === entry) this._pending = null;
          else if (this._media === entry) {
            this._media = null;
            this.background = null;
            this.filename = '';
          } else return;
          this._release(entry);
          this._notify('error');
        };
        video.src = entry.url;
        video.load();
      } catch {
        if (entry) this._release(entry);
        this._pending = null;
        this._notify('error');
        resolve(false);
      }
    });
  }

  setActive(active) {
    this.active = active;
    if (active) this.resume();
    else if (this._media) this._media.video.pause();
  }

  resume() {
    const entry = this._media;
    if (!entry || !this.active) return;
    const blocked = () => {
      if (this.active && this._media === entry) this._notify('blocked');
    };
    try {
      Promise.resolve(entry.video.play()).then(() => {
        if (this.active && this._media === entry && this.status === 'blocked') this._notify('ready');
      }).catch(blocked);
    }
    catch { blocked(); }
  }

  resize(width, height) {
    if (!this._media) return;
    const video = this._media.video;
    this.scale.value.set(...videoCoverScale(video.videoWidth, video.videoHeight, width, height));
  }

  clear() {
    this._release(this._pending);
    this._release(this._media);
    this._pending = this._media = null;
    this.background = null;
    this.filename = '';
    this._notify('empty');
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.clear();
    this.onChange = null;
  }
}
