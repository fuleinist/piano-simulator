// Wikimedia Commons as a MIDI source.
//
// A single MediaWiki Action API request (`generator=search` in File namespace 6
// filtered with `filemime:audio/midi` plus `prop=imageinfo`) returns the file
// URL, byte size, MIME type, artist, and structured licence metadata with CORS
// enabled via `origin=*`.
//
// Downloads route through `/api/midi`, which sends a compliant Wikimedia
// User-Agent header, enforces the 8 MB cap, checks the `MThd` MIDI header, and
// caches the file at the edge for a day.

import { normaliseWikimediaPage, proxyUrl, registerProvider } from '../midisources.js';

const API = 'https://commons.wikimedia.org/w/api.php';

function searchUrl(query, limit) {
  const gsrlimit = Math.min(Math.max(limit * 2, 12), 25);
  const params = new URLSearchParams({
    action: 'query',
    generator: 'search',
    gsrnamespace: '6',
    gsrsearch: `${query} filemime:audio/midi`,
    gsrlimit: String(gsrlimit),
    prop: 'imageinfo',
    iiprop: 'url|size|mime|extmetadata',
    iiextmetadatafilter: 'LicenseShortName|LicenseUrl|Artist|ObjectName',
    format: 'json',
    formatversion: '2',
    origin: '*',
  });
  return `${API}?${params}`;
}

export const wikimediaCommons = registerProvider({
  id: 'wikimedia',
  label: 'Wikimedia Commons',
  homeUrl: 'https://commons.wikimedia.org',

  /**
   * @param {string} query
   * @param {{ limit?: number, signal?: AbortSignal, fetchImpl?: Function }} [options]
   * @returns {Promise<object[]>}
   */
  async search(query, { limit = 12, signal, fetchImpl = fetch } = {}) {
    // Plain CORS GET without custom headers keeps this a browser simple request.
    const response = await fetchImpl(searchUrl(query, limit), { signal });
    if (!response.ok) throw new Error(`Wikimedia Commons answered ${response.status}`);
    const data = await response.json();

    const rawPages = data?.query?.pages;
    const pages = Array.isArray(rawPages)
      ? [...rawPages]
      : (rawPages && typeof rawPages === 'object' ? Object.values(rawPages) : []);

    // Preserve CirrusSearch relevance order via each page's `index` field.
    pages.sort((a, b) => (Number(a?.index) || Number.MAX_SAFE_INTEGER) - (Number(b?.index) || Number.MAX_SAFE_INTEGER));

    return pages
      .map(normaliseWikimediaPage)
      .filter(Boolean)
      .slice(0, limit);
  },

  /**
   * Download a Wikimedia Commons MIDI file through the proxy.
   *
   * @param {object} result
   * @param {{ signal?: AbortSignal, base?: string, fetchImpl?: Function }} [options]
   * @returns {Promise<ArrayBuffer>}
   */
  async fetchMidi(result, { signal, base, fetchImpl = fetch } = {}) {
    const target = String(result?.downloadUrl ?? '').trim();
    if (!target) throw new Error('This Wikimedia Commons item has no MIDI download URL');
    const response = await fetchImpl(proxyUrl(target, base), { signal });
    if (!response.ok) throw new Error(`The download failed (${response.status})`);
    return response.arrayBuffer();
  },
});
