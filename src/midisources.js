// Normalisation, provider registry, and fan-out for remote MIDI catalogues.
//
// A provider turns a query into results with a licence, and turns a result into
// bytes. This module holds the parts that do not touch the network or the DOM:
// the result shapes, licence labels, file choice, provider selection, timeout
// wrapper, round-robin interleaving, and deduplication.
// tests/midisources.test.mjs runs it under `node --test`.

/** The proxy path that adds CORS and MIDI validation to a third-party download. */
export const PROXY_PATH = '/api/midi';

/** The label shown when a record carries no licence. */
export const UNKNOWN_LICENSE = 'Licence not stated';

const CC_HOST = /creativecommons\.org\/(licenses\/([a-z-]+)\/(\d\.\d)|publicdomain\/(mark|zero)\/(\d\.\d))/i;
const CC_SHORT = /^cc[\s-]+([a-z-]+)(?:[\s-]+(\d\.\d))?/i;
const PD_SHORT = /^(public\s+domain|pd|pd-[a-z0-9-]+|cc0(?:\s+\d\.\d)?)$/i;
const OPEN_SHORT = /^(gfdl|mit|gpl|lgpl|apache|artistic|fal|free\s+art)/i;

const WIKIMEDIA_FILE_BASE = 'https://commons.wikimedia.org/wiki/';

const providerRegistry = new Map();

/** Register a remote provider by id so result downloads can dispatch cleanly. */
export function registerProvider(provider) {
  if (provider?.id) providerRegistry.set(provider.id, provider);
  return provider;
}

/** Look up a previously registered provider by id. */
export function registeredProvider(id) {
  return providerRegistry.get(id) || null;
}

/**
 * Strip HTML tags and common entities from metadata strings such as Wikimedia
 * Commons `Artist` and `ObjectName` fields.
 *
 * @param {string | null | undefined} value
 */
export function stripHtml(value) {
  return String(value ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Remove a trailing `.mid` or `.midi` extension for display titles. */
export function stripMidiExtension(name) {
  return String(name ?? '').replace(/\.midi?$/i, '').trim();
}

/**
 * Turn a licence URL (and optional short label such as Wikimedia Commons
 * `LicenseShortName`) into a short label the UI can show next to a result.
 * Unrecognised or missing values return the unknown label, so the result still
 * shows something honest.
 *
 * @param {string | null | undefined} url
 * @param {string | null | undefined} [fallbackLabel]
 * @returns {{ label: string, url: string | null, known: boolean }}
 */
export function describeLicense(url, fallbackLabel = '') {
  const link = String(url ?? '').trim();
  const match = link ? link.match(CC_HOST) : null;
  if (match) {
    if (match[4]) {
      return { label: `Public domain (${match[5]})`, url: link, known: true };
    }
    const code = match[2].toUpperCase();
    return { label: `CC ${code} ${match[3]}`, url: link, known: true };
  }

  const short = stripHtml(fallbackLabel);
  if (short) {
    if (PD_SHORT.test(short)) {
      const label = /^cc0/i.test(short) ? 'Public domain (CC0)' : 'Public domain';
      return { label, url: link || null, known: true };
    }
    const ccMatch = short.match(CC_SHORT);
    if (ccMatch) {
      const code = ccMatch[1].toUpperCase();
      const ver = ccMatch[2] ? ` ${ccMatch[2]}` : '';
      return { label: `CC ${code}${ver}`, url: link || null, known: true };
    }
    if (OPEN_SHORT.test(short)) {
      return { label: short, url: link || null, known: true };
    }
  }

  return { label: UNKNOWN_LICENSE, url: link || null, known: false };
}

/**
 * Choose the file to download from an item's file list. Files arrive in the
 * order the archive lists them, so the choice stays stable between calls.
 *
 * @param {{ name?: string, size?: string | number }[]} files
 * @returns {{ name: string, size: number } | null}
 */
export function pickMidiFile(files) {
  for (const file of files ?? []) {
    const name = String(file?.name ?? '');
    if (!/\.midi?$/i.test(name)) continue;
    const size = Number(file.size);
    return { name, size: Number.isFinite(size) ? size : 0 };
  }
  return null;
}

/** A readable creator string: the archive returns a string or a list. */
export function creatorName(creator) {
  if (Array.isArray(creator)) return creator.filter(Boolean).join(', ');
  return String(creator ?? '').trim();
}

/**
 * Build a canonical result from one Internet Archive search document.
 *
 * @param {Record<string, unknown>} doc
 * @returns {object | null}
 */
export function normaliseArchiveDoc(doc) {
  const identifier = String(doc?.identifier ?? '').trim();
  if (!identifier) return null;
  const title = String(doc.title ?? identifier).trim() || identifier;
  const licence = describeLicense(doc.licenseurl);
  return {
    id: `internetarchive:${identifier}`,
    provider: 'internetarchive',
    source: 'Internet Archive',
    identifier,
    title,
    composer: creatorName(doc.creator),
    license: licence.label,
    licenseUrl: licence.url,
    sourceUrl: `https://archive.org/details/${encodeURIComponent(identifier)}`,
    size: Number(doc.item_size) || 0,
  };
}

/**
 * Build a canonical result from one Wikimedia Commons `generator=search` page
 * with `prop=imageinfo`. Rejects entries without an HTTPS MIDI download URL.
 *
 * @param {Record<string, any>} page
 * @returns {object | null}
 */
export function normaliseWikimediaPage(page) {
  const info = Array.isArray(page?.imageinfo) ? page.imageinfo[0] : null;
  const downloadUrl = String(info?.url ?? '').trim();
  if (!downloadUrl || !/^https:\/\//i.test(downloadUrl)) return null;

  const mime = String(info?.mime ?? '').toLowerCase();
  const rawTitle = String(page?.title ?? '').trim();
  const isMidi = mime === 'audio/midi' || mime === 'audio/x-midi' || /\.midi?$/i.test(downloadUrl) || /\.midi?$/i.test(rawTitle);
  if (!isMidi) return null;

  const meta = info?.extmetadata ?? {};
  const fallbackName = stripMidiExtension(rawTitle.replace(/^File:/i, '').replace(/_/g, ' '));
  const objectName = stripMidiExtension(stripHtml(meta.ObjectName?.value));
  const title = objectName || fallbackName || 'Untitled MIDI';
  const composer = stripHtml(meta.Artist?.value);
  const licence = describeLicense(meta.LicenseUrl?.value, meta.LicenseShortName?.value);
  const pageKey = page?.pageid != null ? String(page.pageid) : rawTitle || downloadUrl;
  const sourceUrl = String(info?.descriptionurl ?? '').trim()
    || (rawTitle ? `${WIKIMEDIA_FILE_BASE}${encodeURIComponent(rawTitle.replace(/\s+/g, '_'))}` : downloadUrl);
  const size = Number(info?.size);

  return {
    id: `wikimedia:${pageKey}`,
    provider: 'wikimedia',
    source: 'Wikimedia Commons',
    title,
    composer,
    license: licence.label,
    licenseUrl: licence.url,
    sourceUrl,
    downloadUrl,
    size: Number.isFinite(size) && size > 0 ? size : 0,
  };
}

/** The proxy URL for one third-party download. */
export function proxyUrl(target, base = PROXY_PATH) {
  return `${base}?url=${encodeURIComponent(target)}`;
}

/**
 * Filter a provider list to the user's selected source ids.
 * Passing `'all'`, null, undefined, or an empty collection returns all providers.
 *
 * @param {object[]} providers
 * @param {'all' | string[] | Set<string> | null | undefined} selectedIds
 */
export function filterProviders(providers, selectedIds) {
  const list = [...(providers ?? [])].filter(Boolean);
  if (!selectedIds || selectedIds === 'all') return list;
  const set = selectedIds instanceof Set ? selectedIds : new Set(selectedIds);
  if (!set.size) return list;
  return list.filter((p) => set.has(p.id));
}

/** Resolve the provider object responsible for a remote result. */
export function resolveProvider(providers, result) {
  const id = result?.provider;
  if (!id) return null;
  return (providers ?? []).find((p) => p?.id === id) || registeredProvider(id);
}

/**
 * Round-robin interleave result buckets from multiple providers so every source
 * surfaces its strongest hits instead of letting the first source fill the cap.
 *
 * @param {object[][]} buckets
 */
export function interleave(buckets) {
  const lists = (buckets ?? []).filter((b) => Array.isArray(b) && b.length > 0);
  const out = [];
  let row = 0;
  for (;;) {
    let added = false;
    for (const list of lists) {
      if (row < list.length) {
        if (list[row]) out.push(list[row]);
        added = true;
      }
    }
    if (!added) break;
    row += 1;
  }
  return out;
}

/** How long a provider may take before the fan-out gives up on it. */
export const DEFAULT_TIMEOUT_MS = 7000;

async function withTimeout(provider, query, { limit, timeoutMs }) {
  const controller = new AbortController();
  let timer;
  // Race the provider against a timer, so a provider that ignores its signal
  // cannot stall the fan-out. The abort still reaches a provider that listens.
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${provider.label} did not answer within ${timeoutMs} ms`);
      error.name = 'TimeoutError';
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([provider.search(query, { limit, signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Query every active provider at once. One dead provider must not blank the
 * list, so a failure becomes an entry in `errors` and the rest of the results
 * stay. When multiple providers answer, results are interleaved round-robin so
 * each catalogue gets fair representation before the limit applies.
 *
 * @param {{ id: string, label: string, search: Function }[]} providers
 * @param {string} query
 * @param {{ limit?: number, timeoutMs?: number }} [options]
 * @returns {Promise<{ results: object[], errors: { source: string, message: string }[] }>}
 */
export async function searchAll(providers, query, { limit = 12, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const trimmed = String(query ?? '').trim();
  if (!trimmed || !providers?.length) return { results: [], errors: [] };

  const settled = await Promise.allSettled(
    providers.map((provider) => withTimeout(provider, trimmed, { limit, timeoutMs })),
  );

  const buckets = [];
  const errors = [];
  settled.forEach((outcome, index) => {
    const provider = providers[index];
    if (outcome.status === 'fulfilled') {
      const list = (outcome.value ?? []).filter(Boolean);
      if (list.length) buckets.push(list);
    } else {
      errors.push({ source: provider.label || provider.id, message: String(outcome.reason?.message || outcome.reason) });
    }
  });

  return { results: dedupe(interleave(buckets)).slice(0, limit), errors };
}

/** Drop repeated results, keeping the first. */
export function dedupe(results) {
  const seen = new Set();
  const out = [];
  for (const result of results ?? []) {
    const key = result?.id || `${result?.source}:${result?.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(result);
  }
  return out;
}
