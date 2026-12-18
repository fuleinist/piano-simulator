// Remote source tests: licence labels, file choice, normalisation across
// Internet Archive and Wikimedia Commons, provider filtering, round-robin
// fan-out, and cross-provider download dispatch.
// Run: node --test tests/midisources.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UNKNOWN_LICENSE, creatorName, dedupe, describeLicense, filterProviders,
  interleave, normaliseArchiveDoc, normaliseWikimediaPage, pickMidiFile,
  proxyUrl, resolveProvider, searchAll, stripHtml, stripMidiExtension,
} from '../src/midisources.js';
import {
  REMOTE_PROVIDERS, fetchRemoteMidi, internetArchive, providerById, wikimediaCommons,
} from '../src/sources/index.js';

test('describeLicense labels the licences the archive carries', () => {
  assert.equal(
    describeLicense('http://creativecommons.org/publicdomain/mark/1.0/').label,
    'Public domain (1.0)',
  );
  assert.equal(describeLicense('https://creativecommons.org/publicdomain/zero/1.0/').label, 'Public domain (1.0)');
  assert.equal(describeLicense('https://creativecommons.org/licenses/by/4.0/').label, 'CC BY 4.0');
  assert.equal(describeLicense('https://creativecommons.org/licenses/by-nc-sa/4.0/').label, 'CC BY-NC-SA 4.0');
  assert.equal(describeLicense('https://creativecommons.org/licenses/by-nd/3.0/').label, 'CC BY-ND 3.0');
});

test('describeLicense also parses Wikimedia short licence labels', () => {
  assert.deepEqual(describeLicense('', 'Public domain'), {
    label: 'Public domain', url: null, known: true,
  });
  assert.deepEqual(describeLicense('', 'CC0'), {
    label: 'Public domain (CC0)', url: null, known: true,
  });
  assert.deepEqual(describeLicense('https://example.org/cc', 'CC BY-SA 3.0'), {
    label: 'CC BY-SA 3.0', url: 'https://example.org/cc', known: true,
  });
  assert.deepEqual(describeLicense('', 'GFDL'), {
    label: 'GFDL', url: null, known: true,
  });
});

test('describeLicense keeps an unknown link but says it is unknown', () => {
  const other = describeLicense('https://example.com/licence');
  assert.equal(other.label, UNKNOWN_LICENSE);
  assert.equal(other.known, false);
  assert.equal(other.url, 'https://example.com/licence');

  const none = describeLicense(null);
  assert.equal(none.label, UNKNOWN_LICENSE);
  assert.equal(none.url, null);
  assert.equal(none.known, false);
});

test('stripHtml and stripMidiExtension clean metadata values', () => {
  assert.equal(stripHtml('<a href="/wiki/Bach">J. S. Bach</a> &amp; <b>Editor</b>'), 'J. S. Bach & Editor');
  assert.equal(stripMidiExtension('Chopin Nocturne.MID'), 'Chopin Nocturne');
  assert.equal(stripMidiExtension('Gymnopedie.midi'), 'Gymnopedie');
});

test('pickMidiFile takes the first MIDI in listing order', () => {
  const files = [
    { name: 'cover.jpg', size: '100' },
    { name: 'Piece.MID', size: '3958' },
    { name: 'Other.midi', size: '24' },
  ];
  assert.deepEqual(pickMidiFile(files), { name: 'Piece.MID', size: 3958 });
  assert.equal(pickMidiFile([{ name: 'readme.txt' }]), null);
  assert.equal(pickMidiFile([]), null);
  assert.equal(pickMidiFile(undefined), null);
  assert.deepEqual(pickMidiFile([{ name: 'a.mid', size: 'not a number' }]), { name: 'a.mid', size: 0 });
});

test('creatorName flattens a list and trims a string', () => {
  assert.equal(creatorName(['Frédéric Chopin', 'Edwin Hughes (ed.)']), 'Frédéric Chopin, Edwin Hughes (ed.)');
  assert.equal(creatorName('  Beethoven, Ludwig van '), 'Beethoven, Ludwig van');
  assert.equal(creatorName(undefined), '');
  assert.equal(creatorName(['', null]), '');
});

test('normaliseArchiveDoc builds a result the UI can show', () => {
  const result = normaliseArchiveDoc({
    identifier: 'MoonlightSonata_201303',
    title: 'Moonlight Sonata',
    creator: 'musician',
    licenseurl: 'http://creativecommons.org/publicdomain/mark/1.0/',
    item_size: '12345',
  });

  assert.equal(result.id, 'internetarchive:MoonlightSonata_201303');
  assert.equal(result.provider, 'internetarchive');
  assert.equal(result.source, 'Internet Archive');
  assert.equal(result.title, 'Moonlight Sonata');
  assert.equal(result.composer, 'musician');
  assert.equal(result.license, 'Public domain (1.0)');
  assert.equal(result.sourceUrl, 'https://archive.org/details/MoonlightSonata_201303');
  assert.equal(result.size, 12345);
});

test('normaliseArchiveDoc falls back and rejects a document with no identifier', () => {
  for (const doc of [null, undefined, {}, { identifier: '   ' }]) {
    assert.equal(normaliseArchiveDoc(doc), null);
  }
  const bare = normaliseArchiveDoc({ identifier: 'abc' });
  assert.equal(bare.title, 'abc');
  assert.equal(bare.license, UNKNOWN_LICENSE);
});

test('normaliseWikimediaPage builds a canonical MIDI result and strips Artist HTML', () => {
  const result = normaliseWikimediaPage({
    pageid: 4242,
    index: 1,
    title: 'File:Beethoven_Fur_Elise.mid',
    imageinfo: [{
      url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Beethoven_Fur_Elise.mid',
      descriptionurl: 'https://commons.wikimedia.org/wiki/File:Beethoven_Fur_Elise.mid',
      size: 6144,
      mime: 'audio/midi',
      extmetadata: {
        Artist: { value: '<a href="//commons.wikimedia.org/wiki/Beethoven">Ludwig van Beethoven</a>' },
        LicenseShortName: { value: 'Public domain' },
        LicenseUrl: { value: '' },
      },
    }],
  });

  assert.equal(result.id, 'wikimedia:4242');
  assert.equal(result.provider, 'wikimedia');
  assert.equal(result.source, 'Wikimedia Commons');
  assert.equal(result.title, 'Beethoven Fur Elise');
  assert.equal(result.composer, 'Ludwig van Beethoven');
  assert.equal(result.license, 'Public domain');
  assert.equal(result.downloadUrl, 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Beethoven_Fur_Elise.mid');
  assert.equal(result.sourceUrl, 'https://commons.wikimedia.org/wiki/File:Beethoven_Fur_Elise.mid');
  assert.equal(result.size, 6144);
});

test('normaliseWikimediaPage rejects non-MIDI or non-HTTPS entries', () => {
  assert.equal(normaliseWikimediaPage(null), null);
  assert.equal(normaliseWikimediaPage({
    pageid: 1,
    title: 'File:Photo.jpg',
    imageinfo: [{ url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Photo.jpg', mime: 'image/jpeg' }],
  }), null);
  assert.equal(normaliseWikimediaPage({
    pageid: 2,
    title: 'File:Song.mid',
    imageinfo: [{ url: 'http://upload.wikimedia.org/wikipedia/commons/a/ab/Song.mid', mime: 'audio/midi' }],
  }), null);
});

test('the source link escapes the identifier', () => {
  const result = normaliseArchiveDoc({ identifier: 'a b/c' });
  assert.equal(result.sourceUrl, 'https://archive.org/details/a%20b%2Fc');
});

test('proxyUrl encodes the target', () => {
  const url = proxyUrl('https://archive.org/download/x/a b.mid');
  assert.match(url, /^\/api\/midi\?url=/);
  assert.ok(url.includes(encodeURIComponent('https://archive.org/download/x/a b.mid')));
  assert.ok(!url.includes(' '), 'the query must carry no raw space');
});

const provider = (id, search) => ({ id, label: id, search });

test('searchAll ignores an empty query', async () => {
  let calls = 0;
  const one = provider('one', async () => { calls += 1; return []; });
  assert.deepEqual(await searchAll([one], '   '), { results: [], errors: [] });
  assert.equal(calls, 0);
});

test('one dead provider leaves the other results intact', async () => {
  const good = provider('good', async () => [{ id: 'good:1', title: 'A', source: 'Good' }]);
  const bad = provider('bad', async () => { throw new Error('blocked by CORS'); });

  const { results, errors } = await searchAll([good, bad], 'chopin');
  assert.deepEqual(results.map((r) => r.id), ['good:1']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].source, 'bad');
  assert.match(errors[0].message, /CORS/);
});

test('searchAll interleaves results across multiple providers before slicing to limit', async () => {
  const p1 = provider('p1', async () => [
    { id: 'p1:1' }, { id: 'p1:2' }, { id: 'p1:3' }, { id: 'p1:4' },
  ]);
  const p2 = provider('p2', async () => [
    { id: 'p2:1' }, { id: 'p2:2' },
  ]);
  const p3 = provider('p3', async () => [
    { id: 'p3:1' }, { id: 'p3:2' },
  ]);

  const { results, errors } = await searchAll([p1, p2, p3], 'chopin', { limit: 6 });
  assert.equal(errors.length, 0);
  assert.deepEqual(results.map((r) => r.id), ['p1:1', 'p2:1', 'p3:1', 'p1:2', 'p2:2', 'p3:2']);
  assert.deepEqual(interleave([[{ id: 'a' }], [], [{ id: 'b' }, { id: 'c' }]]).map((r) => r.id), ['a', 'b', 'c']);
});

test('a provider that never answers times out without blocking the list', async () => {
  const good = provider('good', async () => [{ id: 'good:1', title: 'A' }]);
  const slow = provider('slow', () => new Promise(() => {})); // ignores its signal

  const started = Date.now();
  const { results, errors } = await searchAll([good, slow], 'tchaikovsky', { timeoutMs: 40 });
  assert.ok(Date.now() - started < 2000, 'the fan-out must not wait for the dead provider');
  assert.deepEqual(results.map((r) => r.id), ['good:1']);
  assert.match(errors[0].message, /did not answer within 40 ms/);
});

test('the fan-out passes its abort signal to the provider', async () => {
  let seen = null;
  const slow = provider('slow', (query, options) => {
    seen = options.signal;
    return new Promise(() => {});
  });
  await searchAll([slow], 'anything', { timeoutMs: 30 });
  assert.ok(seen instanceof AbortSignal, 'the provider must receive a signal');
  assert.equal(seen.aborted, true, 'the signal must abort at the timeout');
});

test('duplicate results collapse and the limit applies after dedupe', async () => {
  const twice = provider('dup', async () => [
    { id: 'dup:1', title: 'A' }, { id: 'dup:1', title: 'A again' }, { id: 'dup:2', title: 'B' },
  ]);
  const { results } = await searchAll([twice], 'x', { limit: 5 });
  assert.deepEqual(results.map((r) => r.id), ['dup:1', 'dup:2']);

  const many = provider('many', async () => Array.from({ length: 10 }, (_, i) => ({ id: `many:${i}` })));
  assert.equal((await searchAll([many], 'x', { limit: 3 })).results.length, 3);
});

test('dedupe keeps the first result for an id', () => {
  const list = [{ id: 'a', title: 'first' }, { id: 'a', title: 'second' }, { id: 'b' }];
  assert.deepEqual(dedupe(list).map((r) => r.title || r.id), ['first', 'b']);
  assert.deepEqual(dedupe(null), []);
});

test('filterProviders and resolveProvider support user-selected provider subsets', () => {
  assert.deepEqual(REMOTE_PROVIDERS.map((p) => p.id), ['internetarchive', 'wikimedia']);
  assert.equal(providerById('internetarchive'), internetArchive);
  assert.equal(providerById('wikimedia'), wikimediaCommons);
  assert.equal(providerById('unknown'), null);

  assert.equal(filterProviders(REMOTE_PROVIDERS, 'all').length, 2);
  assert.equal(filterProviders(REMOTE_PROVIDERS, []).length, 2);
  assert.deepEqual(
    filterProviders(REMOTE_PROVIDERS, ['wikimedia']).map((p) => p.id),
    ['wikimedia'],
  );

  assert.equal(resolveProvider(REMOTE_PROVIDERS, { provider: 'wikimedia' }), wikimediaCommons);
  assert.equal(resolveProvider(REMOTE_PROVIDERS, { provider: 'internetarchive' }), internetArchive);
});

test('wikimediaCommons searches with filemime:audio/midi, sorts by index, and downloads via proxy', async () => {
  let seenUrl = '';
  const searchFetch = async (url) => {
    seenUrl = url;
    return new Response(JSON.stringify({
      query: {
        pages: [
          {
            pageid: 20,
            index: 2,
            title: 'File:Second_Piece.mid',
            imageinfo: [{
              url: 'https://upload.wikimedia.org/wikipedia/commons/2/22/Second_Piece.mid',
              size: 4000,
              mime: 'audio/midi',
              extmetadata: { LicenseShortName: { value: 'CC BY-SA 4.0' } },
            }],
          },
          {
            pageid: 10,
            index: 1,
            title: 'File:First_Piece.mid',
            imageinfo: [{
              url: 'https://upload.wikimedia.org/wikipedia/commons/1/11/First_Piece.mid',
              size: 8000,
              mime: 'audio/midi',
              extmetadata: { LicenseShortName: { value: 'Public domain' } },
            }],
          },
        ],
      },
    }), { status: 200 });
  };

  const results = await wikimediaCommons.search('chopin', { limit: 5, fetchImpl: searchFetch });
  assert.match(seenUrl, /commons\.wikimedia\.org\/w\/api\.php/);
  assert.match(seenUrl, /filemime%3Aaudio%2Fmidi/);
  assert.match(seenUrl, /origin=\*/);
  assert.deepEqual(results.map((r) => r.title), ['First Piece', 'Second Piece']);

  let proxyCall = '';
  const bytes = new Uint8Array([0x4d, 0x54, 0x68, 0x64]);
  const dlFetch = async (url) => {
    proxyCall = url;
    return new Response(bytes, { status: 200 });
  };
  const buf = await fetchRemoteMidi(results[0], { fetchImpl: dlFetch });
  assert.match(proxyCall, /^\/api\/midi\?url=https%3A%2F%2Fupload\.wikimedia\.org/);
  assert.deepEqual(new Uint8Array(buf), bytes);

  // Existing callers that invoke internetArchive.fetchMidi(result) also dispatch
  // cleanly to Wikimedia Commons results.
  proxyCall = '';
  const viaArchive = await internetArchive.fetchMidi(results[1], { fetchImpl: dlFetch });
  assert.match(proxyCall, /Second_Piece\.mid/);
  assert.deepEqual(new Uint8Array(viaArchive), bytes);
});
