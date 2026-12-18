// Video backdrop arithmetic and file policy, independent of the browser and Three.js.
export const VIDEO_CURTAIN_OPACITY = 0.5;

/** Centred texture UV scale for aspect-preserving cover framing. */
export function videoCoverScale(videoWidth, videoHeight, width, height) {
  if (![videoWidth, videoHeight, width, height].every((n) => Number.isFinite(n) && n > 0)) return [1, 1];
  const ratio = (width / height) / (videoWidth / videoHeight);
  return ratio < 1 ? [ratio, 1] : [1, 1 / ratio];
}

export function isVideoFile(file) {
  if (!file || !(file.size > 0)) return false;
  if (file.type) return /^video\//i.test(file.type);
  // Some operating systems leave the MIME type empty for local media.
  return /\.(mp4|m4v|mov|webm|ogv|ogg|avi|mkv)$/i.test(file.name || '');
}
