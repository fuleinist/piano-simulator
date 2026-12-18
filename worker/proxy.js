// The MIDI download proxy.
//
// Remote MIDI catalogues either redirect to storage hosts with no CORS header
// (Internet Archive) or require a compliant User-Agent header (Wikimedia
// Commons). This handler serves one explicit allowlist of verified HTTPS MIDI
// hosts and nothing else:
//
// - Only https requests matching ALLOWED_TARGETS pass. The allowlist runs
//   again on every redirect hop, so a source cannot bounce the request off site.
// - Only GET and HEAD pass, so the proxy cannot be used to write.
// - A foreign Origin is refused, which keeps the endpoint from becoming a
//   general-purpose fetcher for other sites.
// - Every downloaded payload must begin with the 4-byte SMF `MThd` header so
//   HTML error pages or corrupt files never poison the cache or reach Tone.js.
// - Responses are cached at the edge for a day.
// - A small token bucket limits each client address. Isolates do not share the
//   map, so this is a speed bump rather than a hard quota.

const MAX_BYTES = 8 * 1024 * 1024;
const CACHE_SECONDS = 86_400;

/** Descriptive User-Agent required by the Wikimedia Foundation User-Agent Policy. */
export const PROXY_USER_AGENT = 'PianoSimulator/1.0 (https://github.com/fuleinist/piano-simulator)';

/**
 * Verified remote MIDI download hosts and allowed path prefixes.
 * Each entry matches either an exact `host` or a subdomain `suffix`.
 */
export const ALLOWED_TARGETS = Object.freeze([
  // Internet Archive apex download route and storage redirect hosts (e.g. dn711309.ca.archive.org).
  Object.freeze({ host: 'archive.org', pathPrefix: '/download/' }),
  Object.freeze({ suffix: '.archive.org', pathPrefix: '/' }),
  // Wikimedia Commons original media host.
  Object.freeze({ host: 'upload.wikimedia.org', pathPrefix: '/wikipedia/' }),
]);

/**
 * True when this URL may be fetched on a visitor's behalf.
 * @param {string} raw
 */
export function isAllowedTarget(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  for (const rule of ALLOWED_TARGETS) {
    const hostMatch = rule.host ? host === rule.host : host.endsWith(rule.suffix);
    if (hostMatch && url.pathname.startsWith(rule.pathPrefix)) return true;
  }
  return false;
}

/**
 * True when `bytes` begins with the 4-byte Standard MIDI File magic header (`MThd`).
 * @param {Uint8Array} bytes
 */
export function isMidiHeader(bytes) {
  return Boolean(
    bytes
    && bytes.byteLength >= 4
    && bytes[0] === 0x4d
    && bytes[1] === 0x54
    && bytes[2] === 0x68
    && bytes[3] === 0x64
  );
}

/** True when this origin may call the proxy. */
export function isAllowedOrigin(origin, self) {
  if (!origin) return true; // same-origin GET sends no Origin header
  if (origin === self) return true;
  try {
    const { hostname, protocol } = new URL(origin);
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

/** Small sliding window limiter, kept per isolate. */
export class RateLimiter {
  constructor({ limit = 60, windowMs = 60_000 } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  /** @returns {boolean} true when the call is allowed */
  check(key, now = Date.now()) {
    if (this.hits.size > 5_000) {
      for (const [k, v] of this.hits) if (now - v.start >= this.windowMs) this.hits.delete(k);
    }
    const entry = this.hits.get(key);
    if (!entry || now - entry.start >= this.windowMs) {
      this.hits.set(key, { start: now, count: 1 });
      return true;
    }
    if (entry.count >= this.limit) return false;
    entry.count += 1;
    return true;
  }
}

const limiter = new RateLimiter();

const cors = (origin) => ({
  'Access-Control-Allow-Origin': origin || '*',
  Vary: 'Origin',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Accept',
  'Access-Control-Max-Age': '86400',
});

const fail = (status, message, origin, extra = {}) => new Response(JSON.stringify({ error: message }), {
  status,
  headers: {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...cors(origin),
    ...extra,
  },
});

/**
 * @param {Request} request
 * @param {{ fetchImpl?: Function, cache?: Cache, clientKey?: string, now?: number }} [options]
 * @returns {Promise<Response>}
 */
export async function handleProxy(request, options = {}) {
  const {
    fetchImpl = fetch,
    cache = globalThis.caches?.default,
    clientKey = request.headers.get('cf-connecting-ip') || 'unknown',
    now = Date.now(),
  } = options;

  const origin = request.headers.get('Origin');
  const self = new URL(request.url).origin;

  if (!isAllowedOrigin(origin, self)) return fail(403, 'Origin not allowed', null);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return fail(405, 'Method not allowed', origin, { Allow: 'GET, HEAD, OPTIONS' });
  }
  if (!limiter.check(clientKey, now)) {
    return fail(429, 'Too many requests', origin, { 'Retry-After': '60' });
  }

  const target = new URL(request.url).searchParams.get('url');
  if (!target) return fail(400, 'Missing url', origin);
  if (!isAllowedTarget(target)) return fail(400, 'That address is not allowed', origin);

  const cacheKey = new Request(`https://proxy.invalid/?url=${encodeURIComponent(target)}`);
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const headers = new Headers(hit.headers);
        for (const [k, v] of Object.entries(cors(origin))) headers.set(k, v);
        return new Response(request.method === 'HEAD' ? null : hit.body, { status: 200, headers });
      }
    } catch {
      /* a cache miss must not block the download */
    }
  }

  // Follow redirects by hand, so every hop meets the allowlist.
  let url = target;
  let response = null;
  for (let hop = 0; hop < 4; hop++) {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': PROXY_USER_AGENT,
        Accept: 'audio/midi, audio/x-midi, application/octet-stream, */*',
      },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('Location');
      if (!location) return fail(502, 'The source returned no location', origin);
      const next = new URL(location, url).toString();
      if (!isAllowedTarget(next)) return fail(502, 'The source redirected off site', origin);
      url = next;
      continue;
    }
    break;
  }

  if (!response || !response.ok) {
    return fail(502, `The source answered ${response ? response.status : 'nothing'}`, origin);
  }

  const declared = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    return fail(413, 'That file is too large', origin);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_BYTES) return fail(413, 'That file is too large', origin);
  if (!isMidiHeader(bytes)) return fail(502, 'The source did not return a valid MIDI file', origin);

  const headers = new Headers(cors(origin));
  headers.set('Content-Type', 'audio/midi');
  headers.set('Content-Length', String(bytes.byteLength));
  headers.set('Cache-Control', `public, max-age=${CACHE_SECONDS}`);

  if (cache) {
    try {
      await cache.put(cacheKey, new Response(bytes, {
        status: 200,
        headers: { 'Content-Type': 'audio/midi', 'Cache-Control': `public, max-age=${CACHE_SECONDS}` },
      }));
    } catch {
      /* the download still succeeds without a cache entry */
    }
  }

  return new Response(request.method === 'HEAD' ? null : bytes, { status: 200, headers });
}
