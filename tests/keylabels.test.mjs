// Dynamic key-label tests. Run: node --test tests/keylabels.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
  BADGE_Y, BADGE_Z, LABEL_COLORS, MAX_LABELS, NOTE_LABEL_Y, NOTE_LABEL_Z,
  PITCH_CLASSES, activeKeyLabels, labelAnchors, notePitchClass,
} from '../src/keylabelspolicy.js';
import { KeyLabels } from '../src/keylabels.js';
import { BLACK_TOP, KEY_BACK_Z, keyX } from '../src/layout.js';

const note = (over) => ({
  midi: 60, time: 0, duration: 0.5, hand: 'R', finger: 1, ...over,
});

test('notePitchClass maps every chromatic pitch to its letter without octave', () => {
  assert.equal(PITCH_CLASSES.length, 12);
  assert.equal(notePitchClass(60), 'C');
  assert.equal(notePitchClass(61), 'C#');
  assert.equal(notePitchClass(62), 'D');
  assert.equal(notePitchClass(65), 'F');
  assert.equal(notePitchClass(69), 'A');
  assert.equal(notePitchClass(71), 'B');
  assert.equal(notePitchClass(21), 'A');
  assert.equal(notePitchClass(108), 'C');
  assert.equal(notePitchClass(NaN), '');
});

test('labelAnchors aligns note letters on the fallboard and badges above the key tops', () => {
  const white = labelAnchors(60);
  const black = labelAnchors(61);
  assert.equal(white.x, keyX(60));
  assert.equal(black.x, keyX(61));
  assert.equal(white.noteZ, NOTE_LABEL_Z);
  assert.ok(white.noteZ < KEY_BACK_Z, 'note letter sits behind the back edge of the keys');
  assert.ok(white.badgeZ > KEY_BACK_Z, 'finger badge sits on the upper portion of the key');
  assert.equal(white.noteY, NOTE_LABEL_Y);
  assert.ok(white.badgeY > BLACK_TOP, 'white-key badge clears adjacent black keys');
  assert.ok(black.badgeY >= BADGE_Y, 'black-key badge sits at or above white-key badge height');
});

test('activeKeyLabels returns only sounding notes with hand, pitch class, and finger', () => {
  const notes = [
    note({ midi: 50, time: 0.0, duration: 1.0, hand: 'L', finger: 5 }),
    note({ midi: 60, time: 0.0, duration: 0.5, hand: 'L', finger: 1 }),
    note({ midi: 65, time: 0.2, duration: 0.8, hand: 'R', finger: 1 }),
    note({ midi: 69, time: 0.2, duration: 0.8, hand: 'R', finger: 2 }),
    note({ midi: 76, time: 1.5, duration: 0.4, hand: 'R', finger: 5 }),
  ];

  const at03 = activeKeyLabels(notes, 0.3);
  assert.deepEqual(
    at03.map((x) => ({ midi: x.midi, label: x.label, hand: x.hand, finger: x.finger })),
    [
      { midi: 50, label: 'D', hand: 'L', finger: 5 },
      { midi: 60, label: 'C', hand: 'L', finger: 1 },
      { midi: 65, label: 'F', hand: 'R', finger: 1 },
      { midi: 69, label: 'A', hand: 'R', finger: 2 },
    ],
  );

  // After 0.5s, C4 has released; D3, F4, A4 remain active.
  assert.deepEqual(activeKeyLabels(notes, 0.7).map((x) => x.midi), [50, 65, 69]);

  // Between chords nothing is active.
  assert.deepEqual(activeKeyLabels(notes, 1.2), []);

  // At 1.6s only E5 is active.
  assert.deepEqual(activeKeyLabels(notes, 1.6).map((x) => [x.label, x.finger]), [['E', 5]]);
});

test('a re-struck key reflects the most recently started active note', () => {
  const notes = [
    note({ midi: 64, time: 0.0, duration: 1.0, hand: 'L', finger: 1 }),
    note({ midi: 64, time: 0.3, duration: 0.5, hand: 'R', finger: 3 }),
  ];
  const active = activeKeyLabels(notes, 0.4);
  assert.equal(active.length, 1);
  assert.equal(active[0].hand, 'R');
  assert.equal(active[0].finger, 3);
});

test('activeKeyLabels caps output at MAX_LABELS and handles invalid inputs safely', () => {
  const dense = [];
  for (let m = 21; m < 21 + MAX_LABELS + 10; m++) {
    dense.push(note({ midi: m, time: 0, duration: 1, finger: ((m - 21) % 5) + 1 }));
  }
  assert.equal(activeKeyLabels(dense, 0.5).length, MAX_LABELS);
  assert.deepEqual(activeKeyLabels([], 0), []);
  assert.deepEqual(activeKeyLabels(dense, NaN), []);
});

test('LABEL_COLORS defines distinct left (cyan) and right (amber) palettes', () => {
  assert.notEqual(LABEL_COLORS.L.badgeFill, LABEL_COLORS.R.badgeFill);
  assert.notEqual(LABEL_COLORS.L.text, LABEL_COLORS.R.text);
});

test('KeyLabels pools meshes, toggles visibility, updates cleanly, and disposes twice safely', () => {
  const scene = new THREE.Scene();
  const labels = new KeyLabels(scene);
  assert.equal(scene.children.includes(labels.group), true);
  assert.equal(labels.state().visible, true);
  assert.equal(labels.state().active, 0);

  labels.load([
    note({ midi: 50, time: 0, duration: 1, hand: 'L', finger: 5 }),
    note({ midi: 65, time: 0, duration: 1, hand: 'R', finger: 1 }),
  ]);
  labels.update(0.25);
  assert.equal(labels.state().active, 2);
  assert.equal(labels._slots[0].noteMesh.visible, true);
  assert.equal(labels._slots[0].badgeMesh.visible, true);
  assert.equal(labels._slots[1].noteMesh.visible, true);
  assert.equal(labels._slots[1].badgeMesh.visible, true);
  assert.equal(labels._slots[2].noteMesh.visible, false);

  // Hiding clears all active slots immediately.
  labels.setVisible(false);
  assert.equal(labels.state().visible, false);
  assert.equal(labels.state().active, 0);
  assert.equal(labels._slots[0].noteMesh.visible, false);

  // Showing again and updating restores active slots.
  labels.setVisible(true);
  labels.update(0.25);
  assert.equal(labels.state().active, 2);

  // Release hides all slots.
  labels.update(2.0);
  assert.equal(labels.state().active, 0);
  assert.equal(labels._slots[0].noteMesh.visible, false);

  // Dispose is idempotent and removes the group from the scene.
  labels.dispose();
  assert.equal(scene.children.includes(labels.group), false);
  assert.doesNotThrow(() => labels.dispose());
});
