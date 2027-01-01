#!/usr/bin/env node
/**
 * Prepare progressive multi-velocity Salamander Grand Piano slices for SamplerBank.
 *
 * Source attribution:
 *   Salamander Grand Piano (Yamaha C5) recorded by Alexander Holm.
 *   Licensed under Creative Commons Attribution 3.0 Unported (CC-BY 3.0).
 *
 * Usage:
 *   node tools/prepare-salamander.mjs --src /path/to/salamander/48khz24bit --out public/samples/piano
 *
 * Expects ffmpeg on PATH. Encodes 4 velocity layers (v3, v7, v11, v15) across
 * the 30 minor-third notes used by `SAMPLE_NOTES` and writes `manifest.json`
 * so `SamplerBank.hydrateLayers(manifest)` can stream and Cache-API-store them
 * progressively behind the instant Tier-0 core bank.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SAMPLE_NOTES = [
  'A0', 'C1', 'Ds1', 'Fs1', 'A1', 'C2', 'Ds2', 'Fs2', 'A2', 'C3', 'Ds3', 'Fs3',
  'A3', 'C4', 'Ds4', 'Fs4', 'A4', 'C5', 'Ds5', 'Fs5', 'A5', 'C6', 'Ds6', 'Fs6',
  'A6', 'C7', 'Ds7', 'Fs7', 'A7', 'C8',
];

const LAYERS = [
  { id: 'pp', salamander: 'v3' },
  { id: 'mp', salamander: 'v7' },
  { id: 'mf', salamander: 'v11' },
  { id: 'ff', salamander: 'v15' },
];

function parseArgs(argv) {
  const args = { src: '', out: 'public/samples/piano', ext: 'mp3', bitrate: '96k' };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--src') args.src = argv[++i] || '';
    else if (argv[i] === '--out') args.out = argv[++i] || args.out;
    else if (argv[i] === '--ext') args.ext = argv[++i] || args.ext;
    else if (argv[i] === '--bitrate') args.bitrate = argv[++i] || args.bitrate;
  }
  return args;
}

const args = parseArgs(process.argv);
if (!args.src) {
  console.log('Usage: node tools/prepare-salamander.mjs --src <salamander-wav-dir> [--out public/samples/piano] [--ext mp3] [--bitrate 96k]');
  process.exit(0);
}

const manifest = {
  attribution: 'Salamander Grand Piano (Yamaha C5) by Alexander Holm — CC-BY 3.0',
  layers: {},
};

for (const layer of LAYERS) {
  const layerDir = path.join(args.out, layer.salamander);
  fs.mkdirSync(layerDir, { recursive: true });
  for (const note of SAMPLE_NOTES) {
    const sharpNote = note.replace('s', '#');
    const candidates = [
      `${note}${layer.salamander}.wav`,
      `${sharpNote}${layer.salamander}.wav`,
      `${sharpNote}${layer.salamander}.flac`,
      `${note}${layer.salamander}.flac`,
    ];
    const input = candidates.map((c) => path.join(args.src, c)).find((p) => fs.existsSync(p)) || path.join(args.src, candidates[0]);
    const output = path.join(layerDir, `${note}.${args.ext}`);
    if (!fs.existsSync(input)) {
      console.warn(`Skipping missing source file: ${input}`);
      continue;
    }
    execFileSync('ffmpeg', ['-y', '-i', input, '-b:a', args.bitrate, output], { stdio: 'ignore' });
  }
  manifest.layers[layer.id] = {
    baseUrl: `/samples/piano/${layer.salamander}`,
    ext: args.ext,
  };
}

const manifestPath = path.join(args.out, 'manifest.json');
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${manifestPath}`);
