// Verified live remote MIDI providers and shared download dispatch.

import { resolveProvider } from '../midisources.js';
import { internetArchive } from './internetarchive.js';
import { wikimediaCommons } from './wikimedia.js';

/** All verified live remote MIDI catalogues in display order. */
export const REMOTE_PROVIDERS = Object.freeze([
  internetArchive,
  wikimediaCommons,
]);

/** Look up a built-in remote provider by id. */
export function providerById(id) {
  return REMOTE_PROVIDERS.find((p) => p.id === id) || null;
}

/**
 * Download MIDI bytes for a result returned by any configured provider.
 *
 * @param {object} result
 * @param {{ signal?: AbortSignal, base?: string, providers?: object[], fetchImpl?: Function }} [options]
 * @returns {Promise<ArrayBuffer>}
 */
export function fetchRemoteMidi(result, options = {}) {
  const provider = resolveProvider(options.providers || REMOTE_PROVIDERS, result);
  if (!provider || typeof provider.fetchMidi !== 'function') {
    throw new Error(`Unknown MIDI source: ${result?.provider || 'none'}`);
  }
  return provider.fetchMidi(result, options);
}

export { internetArchive, wikimediaCommons };
