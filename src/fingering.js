// Hand split + fingering assignment. Pure module: no three.js imports.
// Produces, for every note: hand ('L'/'R'), finger (1=thumb .. 5=pinky),
// wristX (target hand position in key units) and spread (hand stretch factor).
//
// Method:
//  1. Split notes between hands by staff. A MIDI track is the closest thing a
//     file has to a staff, so a track that names its hand keeps that hand for
//     every note. When titles are absent or partial, single-hand tracks infer
//     their staff from absolute or relative register. Remaining chords use a
//     stateful, continuity- and active-note-aware cost model that avoids
//     unintended hand crossovers.
//  2. Group each hand's notes into chords (onsets within CHORD_WINDOW).
//  3. Beam search over finger assignments. Cost favours small hand shifts,
//     comfortable spans, finger reuse and pitch-ordered fingers.

import { keyX, isBlack } from './layout.js';

// One shared chord window for grouping, dedup and melody marking. The
// renderer and the measured baseline used the same window, so one constant
// removes the mismatch.
export const CHORD_WINDOW = 0.025; // s
export const DEDUP_WINDOW = 0.012; // s
export const FAST_REPEAT_GAP_S = 0.14; // s
const BEAM = 12;

// Natural finger offsets from the wrist, in white-key widths.
// Right hand: thumb(1) on the left, pinky(5) on the right. Left hand mirrored.
function fingerOffset(hand, finger) {
  return hand === 'R' ? (finger - 3) * 1.0 : (3 - finger) * 1.0;
}

function median(arr) {
  if (!arr.length) return 60;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// --- Step 1: hand split -------------------------------------------------
// A score divides the hands by staff, not by clef or register: the lower staff
// is the left hand even when its notes climb above middle C. A MIDI file has no
// staff, so three kinds of evidence stand in for one.
//   1. A track name that names a hand ("Piano right", "Accompaniment left",
//      "R.H.", "m.s.", LilyPond "up"/"down"). This is direct evidence of a
//      staff, so it holds across the whole track.
//   2. A single-hand track's register, when its title names no hand. A track
//      that stays within one hand's reach is one voice, and its register (or
//      relative register against sibling tracks) names its hand.
//   3. A stateful cost model when neither of the above decides a chord. It
//      tracks rolling hand anchors, hysteresis around the active phrase, and
//      currently held notes on the opposite hand so melodies dipping below
//      middle C or accompaniments climbing above it stay on the right hand
//      without accidental crossovers.
//
// A staff split that puts the left hand above the right is refused, because a
// MIDI file cannot mark a real hand crossing. A chord may still reach beyond
// one hand: MAX_SPAN caps a single-hand span, and a wide chord divides between
// the hands using recent hand positions and active-note guards.
const MAX_SPAN = 15;
const NOTE_MAX = 5;
const MIDDLE_C = 60;
const HOME_L = 52;
const HOME_R = 68;
// A hand cannot sound two notes this far apart at one instant: 19 semitones is
// an octave and a fifth, past every reach. A track that regularly does carries
// both hands at once, so its register names no staff.
const TWO_HAND_SPAN = 19;
const RELATIVE_REGISTER_GAP = 7;
const ACTIVE_EPS = 0.01;
const ANCHOR_DECAY_S = 1.5;
const RECENT_CROSS_DECAY_S = 0.35;
const HYSTERESIS_GAP_S = 1.2;
const HYSTERESIS_RANGE = 7;

const spanOf = (ns) => ns[ns.length - 1].midi - ns[0].midi;

const SIDE_WORDS = {
  R: new Set(['right', 'rh', 'maindroite', 'treble', 'discant', 'diskant', 'up']),
  L: new Set(['left', 'lh', 'maingauche', 'bass', 'basso', 'down']),
};

// Hand named by a track title, or null. "Piano right", "Accompaniment left",
// "R.H.", "L.H.", "m.d.", "m.s.", and LilyPond "up"/"down" all resolve here.
// The dotted abbreviations become unique sentinel words, so a title like
// "MS Basic" (a GM soundfont name) or "MD" never names a hand on its own.
function nameSide(name) {
  const normalized = String(name || '')
    .toLowerCase()
    .replace(/\b([rl])\.\s*h\.?(?![a-z])/g, '$1h')
    .replace(/\bm\.\s*([ds])\.?(?![a-z])/g, (_, hand) => (hand === 'd' ? ' maindroite ' : ' maingauche '));
  const tokens = normalized.split(/[^a-z]+/).filter(Boolean);
  for (const side of ['R', 'L']) {
    if (tokens.some((t) => SIDE_WORDS[side].has(t))) return side;
  }
  return null;
}

// Middle pitch of a note list, averaging the two middle notes of an even count
// so the value lands between them instead of on the upper one.
function middlePitch(ns) {
  const s = ns.map((x) => x.midi).sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// True when a track behaves as a single hand's voice. Allows a tiny outlier
// tolerance (<= 2% wide chords on tracks with >= 20 chords) so a single stray
// rolled/glitched chord does not discard an otherwise clean staff track.
function isSingleHandTrack(ns) {
  const sorted = [...ns].sort((a, b) => a.time - b.time);
  let chordCount = 0;
  let wideCount = 0;
  for (let i = 0; i < sorted.length;) {
    let j = i;
    let lo = sorted[i].midi;
    let hi = sorted[i].midi;
    while (j + 1 < sorted.length && sorted[j + 1].time - sorted[i].time <= CHORD_WINDOW) {
      j++;
      lo = Math.min(lo, sorted[j].midi);
      hi = Math.max(hi, sorted[j].midi);
    }
    chordCount++;
    if (hi - lo > TWO_HAND_SPAN) wideCount++;
    i = j + 1;
  }
  if (wideCount === 0) return true;
  return chordCount >= 20 && wideCount / chordCount <= 0.02;
}

// Infer the staff side ('L' | 'R' | null) for every track.
// Direct track-name evidence always wins. When another track exists to divide
// against, unnamed single-hand tracks infer their side by register — including
// partially named files (one named staff + one unnamed partner) and multi-track
// high/low-register files where all unnamed tracks sit on one side of middle C.
function inferTrackSides(byTrack) {
  const namedSide = new Map();
  for (const [track, ns] of byTrack) {
    namedSide.set(track, nameSide(ns[0].trackName));
  }
  const titled = [...namedSide.values()].some(Boolean);
  const trackSide = new Map(namedSide);
  const inferredTracks = new Set();

  if (byTrack.size < 2) {
    return { trackSide, namedSide, inferredTracks, titled };
  }

  const unnamedSingle = [];
  for (const [track, ns] of byTrack) {
    if (namedSide.get(track)) continue;
    if (!isSingleHandTrack(ns)) continue;
    unnamedSingle.push({ track, ns, med: middlePitch(ns) });
  }

  if (!titled) {
    for (const item of unnamedSingle) {
      const side = item.med === MIDDLE_C ? null : (item.med < MIDDLE_C ? 'L' : 'R');
      if (side) {
        trackSide.set(item.track, side);
        inferredTracks.add(item.track);
      }
    }
    // If every single-hand track landed on the same side of middle C (e.g. a
    // high-register treble duet or a low-register passage), divide them
    // relatively when their registers are clearly separated.
    if (unnamedSingle.length >= 2) {
      const sides = new Set(unnamedSingle.map((c) => trackSide.get(c.track)).filter(Boolean));
      if (sides.size <= 1) {
        const sorted = [...unnamedSingle].sort((a, b) => a.med - b.med);
        if (sorted[sorted.length - 1].med - sorted[0].med >= RELATIVE_REGISTER_GAP) {
          let splitIdx = 1;
          let bestGap = -1;
          for (let i = 1; i < sorted.length; i++) {
            const gap = sorted[i].med - sorted[i - 1].med;
            if (gap > bestGap) {
              bestGap = gap;
              splitIdx = i;
            }
          }
          for (let i = 0; i < sorted.length; i++) {
            trackSide.set(sorted[i].track, i < splitIdx ? 'L' : 'R');
            inferredTracks.add(sorted[i].track);
          }
        }
      }
    }
  } else {
    // Partially named file: allow unnamed single-hand partner tracks to infer
    // their side by register instead of dropping them to null.
    const namedSides = new Set([...namedSide.values()].filter(Boolean));
    for (const item of unnamedSingle) {
      let side = item.med === MIDDLE_C ? null : (item.med < MIDDLE_C ? 'L' : 'R');
      if (!side && namedSides.size === 1) {
        side = namedSides.has('L') ? 'R' : 'L';
      }
      if (side) {
        trackSide.set(item.track, side);
        inferredTracks.add(item.track);
      }
    }
  }

  return { trackSide, namedSide, inferredTracks, titled };
}

// Group a chord by staff. A note with no staff takes the nearer staff by pitch,
// so a chord that names one staff takes every note.
function staffGroups(ns, sides) {
  const groups = { L: [], R: [] };
  const sum = { L: 0, R: 0 };
  for (let i = 0; i < ns.length; i++) {
    const side = sides[i];
    if (!side) continue;
    groups[side].push(ns[i]);
    sum[side] += ns[i].midi;
  }
  const centre = {
    L: groups.L.length ? sum.L / groups.L.length : null,
    R: groups.R.length ? sum.R / groups.R.length : null,
  };
  for (let i = 0; i < ns.length; i++) {
    if (sides[i]) continue;
    const nearL = centre.L === null ? Infinity : Math.abs(ns[i].midi - centre.L);
    const nearR = centre.R === null ? Infinity : Math.abs(ns[i].midi - centre.R);
    groups[nearL <= nearR ? 'L' : 'R'].push(ns[i]);
  }
  return groups;
}

const fitsHand = (ns) => ns.length <= NOTE_MAX && (ns.length < 2 || spanOf(ns) <= MAX_SPAN);

// True when the left-hand group sits above the right-hand group at one onset.
const crossed = (groups) => groups.L.length > 0 && groups.R.length > 0 &&
  groups.L[groups.L.length - 1].midi > groups.R[0].midi;

function activeBounds(active) {
  if (!active.length) return null;
  let min = active[0].midi;
  let max = active[0].midi;
  for (let i = 1; i < active.length; i++) {
    const m = active[i].midi;
    if (m < min) min = m;
    if (m > max) max = m;
  }
  return { min, max };
}

// Semitones by which assigning `ns` to `hand` crosses over notes currently held
// by the opposite hand (0 when no crossing occurs).
function activeCrossAmount(hand, ns, activeL, activeR) {
  if (!ns.length) return 0;
  if (hand === 'L') {
    const r = activeBounds(activeR);
    return r ? Math.max(0, ns[ns.length - 1].midi - r.min) : 0;
  }
  const l = activeBounds(activeL);
  return l ? Math.max(0, l.max - ns[0].midi) : 0;
}

// Blend a hand's rolling anchor back toward its natural register home over rests.
function decayedAnchor(last, t, home) {
  if (!last) return home;
  const w = Math.exp(-Math.max(0, t - last.time) / ANCHOR_DECAY_S);
  return home + (last.pitch - home) * w;
}

// Cost of assigning a single-hand chord `ns` at time `t` to `hand` ('L' or 'R').
function singleHandCost(hand, ns, t, lastL, lastR, activeL, activeR) {
  const med = middlePitch(ns);
  const home = hand === 'L' ? HOME_L : HOME_R;
  const lastSelf = hand === 'L' ? lastL : lastR;
  const lastOther = hand === 'L' ? lastR : lastL;
  const activeSelf = hand === 'L' ? activeL : activeR;

  // Gentle register prior.
  let cost = Math.abs(med - home) * 0.22;

  // Temporal continuity + phrase hysteresis.
  if (lastSelf) {
    const gap = Math.max(0, t - lastSelf.time);
    const recency = Math.exp(-gap / ANCHOR_DECAY_S);
    const dist = Math.abs(med - lastSelf.pitch);
    cost += dist * 0.65 * recency;
    if (gap <= HYSTERESIS_GAP_S && dist <= HYSTERESIS_RANGE) {
      cost -= 3.5 * recency;
    }
  } else {
    // Unplaced hand pays a neutral register distance so a lone bass note
    // followed by a treble note cleanly activates the right hand.
    cost += Math.abs(med - home) * 0.45;
  }

  // Hard-ish penalty for crossing currently held notes on the opposite hand.
  const crossAmt = activeCrossAmount(hand, ns, activeL, activeR);
  if (crossAmt > 0) {
    cost += 30 + crossAmt * 2.0;
  }

  // Soft anti-crossover against the opposite hand's very recent position
  // (guards staggered alternating arpeggios outside CHORD_WINDOW).
  if (lastOther) {
    const otherGap = Math.max(0, t - lastOther.time);
    const otherRecency = Math.exp(-otherGap / RECENT_CROSS_DECAY_S);
    const recentCross = hand === 'L'
      ? Math.max(0, ns[ns.length - 1].midi - lastOther.pitch)
      : Math.max(0, lastOther.pitch - ns[0].midi);
    if (recentCross > 0) {
      cost += recentCross * 2.5 * otherRecency;
    }
  }

  // Penalise forcing a hand that is already holding notes to stretch past MAX_SPAN.
  const selfBounds = activeBounds(activeSelf);
  if (selfBounds) {
    const combinedMin = Math.min(selfBounds.min, ns[0].midi);
    const combinedMax = Math.max(selfBounds.max, ns[ns.length - 1].midi);
    const combinedSpan = combinedMax - combinedMin;
    if (combinedSpan > MAX_SPAN) {
      cost += 12 + (combinedSpan - MAX_SPAN) * 1.5;
    }
  }

  return cost;
}

export function splitHands(notes) {
  const byTrack = new Map();
  for (const n of notes) {
    if (!byTrack.has(n.track)) byTrack.set(n.track, []);
    byTrack.get(n.track).push(n);
  }

  const { trackSide, namedSide, titled } = inferTrackSides(byTrack);

  // Two tracks sounding one key at one instant is one note, and the split reads
  // onsets, so the duplicates merge here. The tracks are read first on purpose:
  // a duplicate dropped before the registers are measured would leave its track
  // short of the notes that place it on a hand.
  const out = dedup(notes);
  const chords = groupChords(out);

  let lastL = null;
  let lastR = null;
  let activeL = [];
  let activeR = [];

  for (const chord of chords) {
    const t = chord.time;
    activeL = activeL.filter((x) => x.time + (x.duration || 0) > t + ACTIVE_EPS);
    activeR = activeR.filter((x) => x.time + (x.duration || 0) > t + ACTIVE_EPS);

    const ns = chord.notes; // pitch-ordered
    const n = ns.length;
    let staff = ns.map((x) => trackSide.get(x.track));
    const hasExplicitStaff = ns.some((x) => Boolean(namedSide.get(x.track)));

    // An inferred staff speaks for the chord only when it covers every note.
    // On a chord it covers in part, the notes it misses would follow the
    // nearer staff, and a bass note sounding under a right-hand melody would
    // cross to the right hand. The stateful model decides such a chord instead.
    if (!hasExplicitStaff && !staff.every(Boolean)) {
      staff = staff.map(() => null);
    }

    let assigned = false;
    if (staff.some(Boolean)) {
      // The file names (or cleanly infers) a staff for this chord. Keep every
      // note with its own staff, unless a staff group is beyond one hand or
      // causes an accidental crossing.
      const groups = staffGroups(ns, staff);
      // For inferred staves, also refuse an active-note crossover when it does
      // not involve pulling a pure bass note (C4 or below) onto the right hand.
      const inferredActiveCross = !hasExplicitStaff && (
        (groups.L.length > 0 && groups.L[groups.L.length - 1].midi >= MIDDLE_C &&
          activeCrossAmount('L', groups.L, activeL, activeR) > 0) ||
        (groups.R.length > 0 && groups.R[0].midi <= MIDDLE_C &&
          activeCrossAmount('R', groups.R, activeL, activeR) > 0)
      );
      if (crossed(groups) || inferredActiveCross) {
        // The staves put the left hand above the right. Fall back to the
        // stateful continuity & register rules so the hands do not cross.
        staff = ns.map(() => null);
      } else if (fitsHand(groups.L) && fitsHand(groups.R)) {
        for (const x of groups.L) x.hand = 'L';
        for (const x of groups.R) x.hand = 'R';
        assigned = true;
      }
    }

    if (!assigned) {
      const straddles = ns[0].midi < MIDDLE_C && ns[n - 1].midi >= MIDDLE_C;
      const fitsOne = n <= NOTE_MAX && spanOf(ns) <= MAX_SPAN;
      if (fitsOne && !staff.some(Boolean)) {
        const costL = singleHandCost('L', ns, t, lastL, lastR, activeL, activeR);
        const costR = singleHandCost('R', ns, t, lastL, lastR, activeL, activeR);
        let hand;
        if (Math.abs(costL - costR) < 1e-6) {
          // Exact tie (e.g. cold start on middle C or symmetric straddle):
          // keep an octave/straddle on the left, middle C alone on the right.
          const med = median(ns.map((x) => x.midi));
          hand = med < MIDDLE_C || (straddles && med === MIDDLE_C) ? 'L' : 'R';
        } else {
          hand = costL < costR ? 'L' : 'R';
        }
        for (const x of ns) x.hand = hand;
        assigned = true;
      }
    }

    if (!assigned) {
      // Wide or dense chord: divide between the hands. Prefer a division that
      // both hands can reach, keeping each note with its staff and anchored to
      // recent hand positions without crossing currently held notes.
      const lTarget = decayedAnchor(lastL, t, HOME_L);
      const rTarget = decayedAnchor(lastR, t, HOME_R);
      let best = null;
      let fallback = null;
      for (let k = 1; k < n; k++) {
        const lo = ns.slice(0, k);
        const hi = ns.slice(k);
        if (lo.length > NOTE_MAX || hi.length > NOTE_MAX) continue;
        const maxSpan = Math.max(spanOf(lo), spanOf(hi));
        const gap = hi[0].midi - lo[lo.length - 1].midi;
        const anchorCost =
          (Math.abs(middlePitch(lo) - lTarget) + Math.abs(middlePitch(hi) - rTarget)) * 0.08;
        const activeCross =
          (activeCrossAmount('L', lo, activeL, activeR) > 0 ? 12 : 0) +
          (activeCrossAmount('R', hi, activeL, activeR) > 0 ? 12 : 0);
        const base =
          maxSpan * 1.0 +
          Math.abs(lo.length - hi.length) * 0.4 -
          Math.min(gap, 6) * 0.3 +
          anchorCost +
          activeCross;
        if (!fallback || base < fallback.score) fallback = { k, score: base };
        if (maxSpan > MAX_SPAN) continue;
        let wrongStaff = 0;
        for (let i = 0; i < n; i++) {
          if (staff[i] && staff[i] !== (i < k ? 'L' : 'R')) wrongStaff++;
        }
        const score = base + wrongStaff * 8;
        if (!best || score < best.score) best = { k, score };
      }
      const pick = best || fallback;
      if (pick) {
        for (let i = 0; i < n; i++) ns[i].hand = i < pick.k ? 'L' : 'R';
      } else {
        // More than ten notes at once (rare rolled cluster): split by count.
        const half = Math.ceil(n / 2);
        for (let i = 0; i < n; i++) ns[i].hand = i < half ? 'L' : 'R';
      }
    }

    // Update rolling anchors and active-note sets for subsequent chords.
    const lNotes = ns.filter((x) => x.hand === 'L');
    const rNotes = ns.filter((x) => x.hand === 'R');
    if (lNotes.length) {
      lastL = { pitch: middlePitch(lNotes), time: t };
      for (const x of lNotes) {
        if ((x.duration || 0) > 0) activeL.push(x);
      }
    }
    if (rNotes.length) {
      lastR = { pitch: middlePitch(rNotes), time: t };
      for (const x of rNotes) {
        if ((x.duration || 0) > 0) activeR.push(x);
      }
    }
  }
  return out;
}

// --- Step 2: chord grouping ---------------------------------------------
function groupChords(notes) {
  const sorted = [...notes].sort((a, b) => a.time - b.time || a.midi - b.midi);
  const chords = [];
  for (const n of sorted) {
    const last = chords[chords.length - 1];
    if (last && n.time - last.time <= CHORD_WINDOW) {
      last.notes.push(n);
      last.time = Math.min(last.time, n.time);
    } else {
      chords.push({ time: n.time, notes: [n] });
    }
  }
  for (const c of chords) c.notes.sort((a, b) => a.midi - b.midi);
  return chords;
}

// --- Step 3: fingering beam search --------------------------------------
function combos(arr, k) {
  const res = [];
  const rec = (start, cur) => {
    if (cur.length === k) { res.push([...cur]); return; }
    for (let i = start; i < arr.length; i++) { cur.push(arr[i]); rec(i + 1, cur); cur.pop(); }
  };
  rec(0, []);
  return res;
}

function candidates(hand, chord) {
  const ns = chord.notes;
  const n = ns.length;
  const xs = ns.map((x) => keyX(x.midi));
  const spanX = xs[xs.length - 1] - xs[0];
  const scale = Math.min(3.4, Math.max(0.72, spanX / 4 || 0.72));
  const list = [];
  if (n > 5) {
    // Very dense chord: keep the outer five notes, fold extras onto fingers.
    const keep = [ns[0], ns[1], ns[Math.floor(n / 2)], ns[n - 2], ns[n - 1]];
    return candidates(hand, { time: chord.time, notes: keep }).map((c) => ({ ...c, overflow: n - 5 }));
  }
  const fingers = [1, 2, 3, 4, 5];
  const orders = hand === 'R' ? combos(fingers, n) : combos(fingers, n).map((c) => c.reverse());
  for (const fs of orders) {
    // RH: finger number rises with pitch. LH: finger number falls with pitch.
    let ok = true;
    let pairStretch = 0;
    for (let i = 1; i < n; i++) {
      const gap = hand === 'R' ? fs[i] - fs[i - 1] : fs[i - 1] - fs[i];
      if (gap <= 0) { ok = false; break; }
      const interval = ns[i].midi - ns[i - 1].midi;
      const maxReach = 5 + 4 * gap;
      if (interval > maxReach) { ok = false; break; }
      const comfy = 2 + 3 * gap;
      if (interval > comfy) pairStretch += (interval - comfy) * 0.45;
    }
    if (!ok) continue;
    let wristX = 0;
    for (let i = 0; i < n; i++) wristX += xs[i] - fingerOffset(hand, fs[i]) * scale;
    wristX /= n;
    let cost = pairStretch;
    if (scale > 1.45) cost += (scale - 1.45) * 4;
    if (scale < 0.8 && n >= 3) cost += (0.8 - scale) * 2;
    // Thumb on a black key is awkward; penalise lightly.
    for (let i = 0; i < n; i++) if (fs[i] === 1 && isBlack(ns[i].midi)) cost += 0.7;
    list.push({ fingers: fs, wristX, scale, cost, notes: ns });
  }
  if (!list.length) {
    // Fallback: one finger per note in pitch order, spread across the span.
    const fs = hand === 'R'
      ? ns.map((_, i) => Math.min(5, i + 1))
      : ns.map((_, i) => Math.max(1, 5 - i));
    const fbScale = Math.min(3.4, Math.max(0.72, spanX / 4 || 0.72));
    let wristX = 0;
    for (let i = 0; i < n; i++) wristX += xs[i] - fingerOffset(hand, fs[i]) * fbScale;
    list.push({ fingers: fs, wristX: wristX / n, scale: fbScale, cost: 5, notes: ns });
  }
  return list;
}

function transitionCost(hand, prev, next, gap) {
  const safeGap = Math.max(0, Number.isFinite(gap) ? gap : 0);
  const shift = Math.abs(next.wristX - prev.wristX);
  const urgency = 1 / (0.25 + Math.min(safeGap, 2));
  let c = shift * 0.32 * (0.5 + urgency);
  if (shift > 9) c += (shift - 9) * 0.9;

  const prevMidiToFinger = new Map();
  const prevFingerToMidi = new Map();
  for (let i = 0; i < prev.notes.length; i++) {
    prevMidiToFinger.set(prev.notes[i].midi, prev.fingers[i]);
    prevFingerToMidi.set(prev.fingers[i], prev.notes[i].midi);
  }

  const singleToSingle = prev.notes.length === 1 && next.notes.length === 1;
  const fastRepeat = singleToSingle && safeGap < FAST_REPEAT_GAP_S;

  for (let i = 0; i < next.notes.length; i++) {
    const midi = next.notes[i].midi;
    const f = next.fingers[i];
    const prevFForMidi = prevMidiToFinger.get(midi);
    if (prevFForMidi !== undefined) {
      if (fastRepeat) {
        // On rapid single-note repeats, rotate fingers (e.g. 3-2-1) instead of
        // jackhammering one finger on the same key.
        if (f === prevFForMidi) {
          c += 1.8 * (1 + (FAST_REPEAT_GAP_S - safeGap) / FAST_REPEAT_GAP_S);
        } else if (Math.abs(f - prevFForMidi) <= 2) {
          c -= 0.45;
        }
      } else if (f === prevFForMidi) {
        c -= 0.5;
      }
    } else if (prevFingerToMidi.has(f)) {
      // Penalise reusing the same finger across different pitches, strongest in fast passages.
      const pitchJump = Math.abs(midi - prevFingerToMidi.get(f));
      const speedWeight = safeGap < 0.35 ? (0.4 + 0.14 / Math.max(safeGap, 0.04)) : 0.25;
      c += (1.0 + Math.min(pitchJump, 7) * 0.15) * speedWeight;
    }
  }

  // Biomechanical scale/arpeggio crossing model for sequential single notes.
  if (singleToSingle) {
    const prevMidi = prev.notes[0].midi;
    const nextMidi = next.notes[0].midi;
    const prevF = prev.fingers[0];
    const nextF = next.fingers[0];
    const pitchDelta = nextMidi - prevMidi;
    if (pitchDelta !== 0 && nextF !== prevF) {
      const anatDir = hand === 'R' ? (nextF - prevF) : (prevF - nextF);
      const absPitch = Math.abs(pitchDelta);
      const absFinger = Math.abs(nextF - prevF);
      if (Math.sign(anatDir) === Math.sign(pitchDelta)) {
        // Natural non-crossing stepwise/small-interval motion.
        if (absPitch <= 4 && absFinger <= 2) c -= 0.25;
      } else if (prevF === 1 || nextF === 1) {
        // Thumb-under / finger-over crossing.
        const other = prevF === 1 ? nextF : prevF;
        if (other === 3 || other === 4) c += 0.35;
        else if (other === 2) c += 0.75;
        else c += 2.4; // 5 <-> 1 crossing is awkward
        if (nextF === 1 && isBlack(nextMidi)) c += 2.2;
        if (prevF === 1 && isBlack(prevMidi)) c += 1.4;
      } else {
        // Non-thumb crossing (e.g. 3 over 4) is awkward in fast passages.
        c += 2.6;
      }
    }
  }

  return c;
}

function assignHand(hand, notes) {
  const chords = groupChords(notes);
  if (!chords.length) return;
  let beam = candidates(hand, chords[0]).map((c) => ({ ...c, total: c.cost, path: [c] }));
  for (let k = 1; k < chords.length; k++) {
    const gap = chords[k].time - chords[k - 1].time;
    const cands = candidates(hand, chords[k]);
    const next = [];
    for (const b of beam) {
      for (const c of cands) {
        next.push({
          ...c,
          total: b.total + c.cost + transitionCost(hand, b, c, gap),
          path: [...b.path, c],
        });
      }
    }
    next.sort((a, b) => a.total - b.total);
    beam = next.slice(0, BEAM);
  }
  const best = beam[0];
  for (const c of best.path) {
    for (let i = 0; i < c.notes.length; i++) {
      const n = c.notes[i];
      n.finger = c.fingers[i];
      n.wristX = c.wristX;
      n.spread = c.scale;
    }
  }
}

// --- Public API ----------------------------------------------------------
// Merge duplicate pitches at the same onset (doubled tracks press one key).
// Cross-track duplicates merge within CHORD_WINDOW; same-track notes only merge
// within DEDUP_WINDOW so intentional rapid repeated notes are preserved.
function dedup(notes) {
  const sorted = [...notes].sort((a, b) => a.time - b.time || a.midi - b.midi);
  const kept = [];
  for (const n of sorted) {
    let dup = null;
    for (let i = kept.length - 1; i >= 0; i--) {
      const k = kept[i];
      const dt = n.time - k.time;
      if (dt > CHORD_WINDOW) break;
      if (k.midi !== n.midi) continue;
      const limit = k.track !== n.track ? CHORD_WINDOW : DEDUP_WINDOW;
      if (dt <= limit) {
        dup = k;
        break;
      }
    }
    if (dup) {
      dup.duration = Math.max(dup.duration, n.duration);
      dup.velocity = Math.max(dup.velocity, n.velocity);
    } else {
      kept.push({ ...n });
    }
  }
  return kept;
}

export function assignFingering(notes) {
  // The split merges the doubled notes itself, after reading the tracks: a
  // duplicate collapsed before that would leave one track short of its own
  // notes and shift the register that names its hand.
  const split = splitHands(notes);
  assignHand('L', split.filter((n) => n.hand === 'L'));
  assignHand('R', split.filter((n) => n.hand === 'R'));
  // Safety: every note must carry a valid assignment.
  for (const n of split) {
    if (!n.finger) {
      n.finger = 3;
      n.wristX = keyX(n.midi);
      n.spread = 1;
    }
  }
  return split;
}

// Phrasing window (seconds) around a right-hand melodic phrase during which
// solo left-hand accompaniment notes are not promoted to melody.
const MELODY_RH_PHRASE_WINDOW = 0.6;

// Melody flag: the highest note of each simultaneous group carries the tune.
// When hand assignments are present, right-hand voices take priority and solo
// left-hand arpeggios during an active right-hand phrase remain accompaniment.
// Used by both the audio voicing balance and the bar renderer.
export function markMelody(notes) {
  const sorted = [...notes].sort((a, b) => a.time - b.time);
  const rhTimes = [];
  for (let idx = 0; idx < sorted.length; idx++) {
    if (sorted[idx].hand === 'R') rhTimes.push(sorted[idx].time);
  }
  let rhPtr = 0;
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1].time - sorted[i].time <= CHORD_WINDOW) j++;
    const groupTime = sorted[i].time;

    let hasR = false;
    let hasL = false;
    for (let k = i; k <= j; k++) {
      if (sorted[k].hand === 'R') hasR = true;
      else if (sorted[k].hand === 'L') hasL = true;
    }

    if (hasR) {
      let top = -1;
      for (let k = i; k <= j; k++) {
        if (sorted[k].hand === 'R' && (top === -1 || sorted[k].midi > sorted[top].midi)) top = k;
      }
      for (let k = i; k <= j; k++) sorted[k].melody = k === top;
    } else if (hasL && rhTimes.length > 0) {
      while (rhPtr + 1 < rhTimes.length && rhTimes[rhPtr] < groupTime - MELODY_RH_PHRASE_WINDOW) {
        rhPtr++;
      }
      const rhNearby =
        Math.abs(rhTimes[rhPtr] - groupTime) <= MELODY_RH_PHRASE_WINDOW ||
        (rhPtr + 1 < rhTimes.length && Math.abs(rhTimes[rhPtr + 1] - groupTime) <= MELODY_RH_PHRASE_WINDOW);
      if (rhNearby) {
        for (let k = i; k <= j; k++) sorted[k].melody = false;
      } else {
        let top = i;
        for (let k = i; k <= j; k++) if (sorted[k].midi > sorted[top].midi) top = k;
        for (let k = i; k <= j; k++) sorted[k].melody = k === top;
      }
    } else {
      let top = i;
      for (let k = i; k <= j; k++) if (sorted[k].midi > sorted[top].midi) top = k;
      for (let k = i; k <= j; k++) sorted[k].melody = k === top;
    }
    i = j + 1;
  }
  return notes;
}
