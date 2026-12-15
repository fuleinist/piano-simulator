# Backdrop Worlds

Every backdrop in Piano Simulator is a self-contained 3D world (plus `off`, the plain fallback plate) built headlessly inside the plate's own coordinate frame (`+X` across the keyboard, `+Y` toward the horizon = world `-Z`, `+Z` up = world `+Y`, origin at `y = -8.5`). Worlds render into an offscreen target in `src/backdrop.js` and composite behind the stage with a 0.6 s cross-fade (`uThemeMix`).

All triangle budgets, policy ceilings, MIDI bindings, and fog colours below come directly from `src/backdroppolicy.js` (`BACKDROPS`, `WORLD_BUDGETS`, `budgetFor(id)`) and `world.budget()`.

## Summary Table

| World | Fog Colour | Policy Budget (`objects / triangles / particles`) | Tier 0 Measured (`obj / tris / ptcl`) | Tier 2 Measured (`obj / tris / ptcl`) | MIDI Signals |
|---|---|---|---|---|---|
| `off` | `#07090f` (`0x07090f`) | `1 / 2 / 0` | `1 / 2 / 0` | `1 / 2 / 0` | None |
| `clouds` | `#e8a978` (`0xe8a978`) | `12 / 60,000 / 0` | `8 / 41,112 / 0` | `6 / 6,808 / 0` | `uEnergy`, `uPitchBalance`, `uKeyTexture` |
| `ocean` | `#5c759a` (`0x5c759a`) | `10 / 80,000 / 0` | `3 / 66,040 / 0` | `3 / 14,040 / 0` | `uEnergy`, `uKeyTexture` |
| `beach` | `#b8dce8` (`0xb8dce8`) | `10 / 80,000 / 0` | `3 / 66,040 / 0` | `3 / 14,040 / 0` | `uEnergy`, `uKeyTexture` |
| `stars` | `#040712` (`0x040712`) | `20 / 40,000 / 0` | `8 / 12,872 / 0` | `4 / 4,752 / 0` | `uEnergy`, `uSustain`, `uKeyTexture` |
| `dunes` | `#dca972` (`0xdca972`) | `40 / 120,000 / 1,024` | `4 / 82,264 / 512` | `4 / 21,752 / 256` | `uEnergy`, `uKeyTexture` |
| `impasto` | `#242228` (`0x242228`) | `30 / 100,000 / 0` | `8 / 37,000 / 0` | `5 / 6,256 / 0` | `uEnergy`, `uPitchBalance`, `uKeyTexture` |
| `swirl` | `#050816` (`0x050816`) | `20 / 80,000 / 0` | `13 / 55,936 / 0` | `6 / 9,216 / 0` | `uEnergy`, `uSustain`, `uKeyTexture` |
| `stage` | `#3b3f4a` (`0x3b3f4a`) | `25 / 60,000 / 512` | `8 / 15,860 / 256` | `8 / 5,500 / 128` | `uEnergy`, `uKeyTexture` |

---

## Off (`off`)

Plain dark concert stage ground with no procedural sky or 3D environment. When active and settled (`fade >= 1`), the stage's own lit floor mesh is shown and the backdrop composite quad hides.

- **Objects drawn**: 1 fallback ground plate mesh (2 triangles).
- **Policy ceiling (`budgetFor('off')`)**: 1 object, 2 triangles, 0 particles.
- **Measured budget**: Tier 0 — 1 object, 2 triangles, 0 particles; Tier 2 — 1 object, 2 triangles, 0 particles.
- **MIDI signals**: None.
- **Fog colour**: `#07090f` (`0x07090f`).

![Off backdrop at perform preset](screenshots/backdrops/off.png)

---

## Clouds (`clouds`)

A golden-hour 3D cloudscape with layered drifting cloud decks moving along `WIND` at `cloudDrift()`, depth-graded aerial haze, and warm amber rim light toward the low sun.

- **Objects drawn**: Inverted sky dome (`clouds:sky`), camera-facing sun disc (`clouds:sun`), and 6 instanced cloud billboard layers (`clouds:layer:near`, `upper-mid`, `mid`, `mid-far`, `horizon`, `high-far`; reduced to 4 layers at tier 2).
- **Policy ceiling (`budgetFor('clouds')`)**: 12 objects, 60,000 triangles, 0 particles.
- **Measured budget**: Tier 0 — 8 objects, 41,112 triangles, 0 particles; Tier 2 — 6 objects, 6,808 triangles, 0 particles.
- **MIDI signals**: `uEnergy` (thins and brightens the cloud deck), `uPitchBalance` (shifts warm/cool balance), `uKeyTexture` (warms the horizon band above sounding keys).
- **Fog colour**: `#e8a978` (`0xe8a978`).

![Clouds backdrop at perform preset](screenshots/backdrops/clouds.png)

---

## Ocean (`ocean`)

A blue-hour 3D displaced water plane with perspective-compressed vertex waves, derived wave normals, grazing Fresnel reflections, and a single silver-rose twilight glitter path aligned to the low sun.

- **Objects drawn**: Inverted dusk sky dome (`ocean:sky`), twilight sun disc (`ocean:sun`), and displaced water mesh (`ocean:water`; drops wave count and grid segments at tier 2).
- **Policy ceiling (`budgetFor('ocean')`)**: 10 objects, 80,000 triangles, 0 particles.
- **Measured budget**: Tier 0 — 3 objects, 66,040 triangles, 0 particles; Tier 2 — 3 objects, 14,040 triangles, 0 particles.
- **MIDI signals**: `uEnergy` (drives wave amplitude and glitter lift), `uKeyTexture` (ripples the glitter path under sounding keys).
- **Fog colour**: `#5c759a` (`0x5c759a`).

![Ocean backdrop at perform preset](screenshots/backdrops/ocean.png)

---

## Beach (`beach`)

A sunlit 3D coastal scene split by a gentle diagonal shoreline: warm golden sand with soft ripples and glossy wet-sand swash on the near half, and calm turquoise-to-cerulean surf with lacy foam and shallow caustics on the far half. Four long-period wave cascades roll onto the sand, and the swash and caustics track `uTime` and `uEnergy` on the GPU.

- **Objects drawn**: Inverted afternoon sky dome (`beach:sky`), camera-facing sun disc (`beach:sun`), and the graded coast mesh (`beach:coast`; 180 / 128 / 80 segments and 4 / 3 / 2 wave cascades across tiers 0 / 1 / 2).
- **Policy ceiling (`budgetFor('beach')`)**: 10 objects, 80,000 triangles, 0 particles.
- **Measured budget**: Tier 0 — 3 objects, 66,040 triangles, 0 particles; Tier 2 — 3 objects, 14,040 triangles, 0 particles.
- **MIDI signals**: `uEnergy` (lifts wave amplitude, foam and swash brightness), `uKeyTexture` (brightens the surf under sounding keys).
- **Fog colour**: `#b8dce8` (`0xb8dce8`).
- **Shader cost**: 1 `fbm`, 1 `vnoise`, 1 texture sample.

![Beach backdrop at perform preset](screenshots/backdrops/beach.png)

---

## Stars (`stars`)

A rotating 3D night cosmos turning at `starsSpinRate()`, pairing concentric parallax star shells with a warm tilted Milky Way ribbon, soft nebula billboards, a warm horizon dust band, and an anchored celestial glow behind the sheet panel.

- **Objects drawn**: Inverted night sky dome (`stars:sky`), 3 warm nebula billboards (`stars:nebula:upper-core`, `upper-warm`, `lower-band`; dropped at tier 2), 1 instanced Milky Way billboard ribbon (`stars:milkyway`), and 3 concentric instanced star shells (`stars:shell:near`, `mid`, `far`; `far` dropped at tier 2).
- **Policy ceiling (`budgetFor('stars')`)**: 20 objects, 40,000 triangles, 0 particles.
- **Measured budget**: Tier 0 — 8 objects, 12,872 triangles, 0 particles; Tier 2 — 4 objects, 4,752 triangles, 0 particles.
- **MIDI signals**: `uEnergy` (lifts star brightness and horizon key bloom), `uSustain` (deepens twinkle and swells nebula/Milky Way glow), `uKeyTexture` (adds a cool-silver bloom along the horizon above sounding keys).
- **Fog colour**: `#040712` (`0x040712`).

![Stars backdrop at perform preset](screenshots/backdrops/stars.png)

---

## Dunes (`dunes`)

A late-afternoon 3D desert heightfield sculpted by two octaves of asymmetric ridged noise that flatten smoothly with view distance into the warm horizon haze, skimmed by wind-driven dust motes.

- **Objects drawn**: Inverted afternoon sky dome (`dunes:sky`), warm sun disc (`dunes:sun`), displaced heightfield terrain (`dunes:terrain`; halves segment count at tier 2), and instanced wind-blown dust motes (`dunes:motes`; halves count from 512 to 256 at tier 2).
- **Policy ceiling (`budgetFor('dunes')`)**: 40 objects, 120,000 triangles, 1,024 particles.
- **Measured budget**: Tier 0 — 4 objects, 82,264 triangles, 512 particles; Tier 2 — 4 objects, 21,752 triangles, 256 particles.
- **MIDI signals**: `uEnergy` (drives wind gust strength, sand haze, and dust mote speed/lift), `uKeyTexture` (brightens sunlit dune crests above sounding keys).
- **Fog colour**: `#dca972` (`0xdca972`).

![Dunes backdrop at perform preset](screenshots/backdrops/dunes.png)

---

## Impasto (`impasto`)

A 3D oil-paint gallery composed of depth-staggered non-rectangular sculpted paint slabs with vertex-stage brush relief, domain-warped FBM heavy-brush marbling, carved anisotropic grooves, and sharp gallery-light specular ridges.

- **Objects drawn**: Inverted dark gallery dome (`impasto:sky`) and 7 sculpted organic paint slabs (`impasto:slab:ground`, `deep-indigo`, `mid-ochre`, `near-umber`, `crest-sienna`, plus two pitched upper slabs `upper-indigo` and `upper-ochre` above the horizon; reduced to 4 slabs at half segment resolution at tier 2).
- **Policy ceiling (`budgetFor('impasto')`)**: 30 objects, 100,000 triangles, 0 particles.
- **Measured budget**: Tier 0 — 8 objects, 37,000 triangles, 0 particles; Tier 2 — 5 objects, 6,256 triangles, 0 particles.
- **MIDI signals**: `uEnergy` (drives vertex brush relief height and specular ridge contrast), `uPitchBalance` (shifts pigment temperature from warm burnt sienna/ochre in the bass to cool Prussian indigo in the treble), `uKeyTexture` (warms paint slabs above sounding keys).
- **Fog colour**: `#242228` (`0x242228`).

![Impasto backdrop at perform preset](screenshots/backdrops/impasto.png)

---

## Swirl (`swirl`)

A nocturnal field of depth-staggered 3D conical helical spiral coils in soft lavender and periwinkle with warm dusty-rose accents, using real hardware depth occlusion (`depthWrite: true`) so near turns overlap deeper receding turns before dissolving into midnight fog.

- **Objects drawn**: Starry nocturnal sky dome (`swirl:sky`) and 12 staggered multi-turn 3D spiral coil tubes (`swirl:tube:fg-left/center/right`, `mid-left/center/right`, `back-left/center/right`, `far-left/center/right`; reduced to 5 lower-resolution coils at tier 2).
- **Policy ceiling (`budgetFor('swirl')`)**: 20 objects, 80,000 triangles, 0 particles.
- **Measured budget**: Tier 0 — 13 objects, 55,936 triangles, 0 particles; Tier 2 — 6 objects, 9,216 triangles, 0 particles.
- **MIDI signals**: `uEnergy` (tightens helical twist and inward funnel pull), `uSustain` (widens and softens glowing lavender filaments), `uKeyTexture` (adds a warm rose-gold / periwinkle glow band above sounding keys).
- **Fog colour**: `#050816` (`0x050816`).

![Swirl backdrop at perform preset](screenshots/backdrops/swirl.png)

---

## Stage (`stage`)

An enclosed dark concert hall featuring a brushed reflective stage floor with six distinct elliptical spotlight pools, dark architectural back and side walls, a slim overhead truss rig with six angled spotlight cans and emissive lenses, six discrete Fresnel-rimmed additive volumetric beam cones clipped flush into the floor, and drifting low floor haze.

- **Objects drawn**: Dark hall dome (`stage:sky`), 3 acoustic back/side walls (`stage:walls`), slim overhead truss (`stage:truss`), brushed reflective floor (`stage:floor`; halves segments at tier 2), 6 lamp housings (`stage:lamps`), 6 emissive lenses (`stage:lenses`), 6 volumetric beam cones (`stage:beams`; drops outer 2 spotlights at tier 2), and 256 floor haze billboard puffs (`stage:haze`; halves to 128 at tier 2).
- **Policy ceiling (`budgetFor('stage')`)**: 25 objects, 60,000 triangles, 512 particles.
- **Measured budget**: Tier 0 — 8 objects, 15,860 triangles, 256 particles; Tier 2 — 8 objects, 5,500 triangles, 128 particles.
- **MIDI signals**: `uEnergy` (lifts overall beam intensity, floor pool brightness, and floor haze height), `uKeyTexture` (brightens and narrows the spotlight shaft and floor pool in each active key's column).
- **Fog colour**: `#3b3f4a` (`0x3b3f4a`).

![Stage backdrop at perform preset](screenshots/backdrops/stage.png)

### Selective Bloom (`?bloom=1`)

Enabling opt-in selective bloom via `?bloom=1` or `window.__piano.scene.postfx.enable('bloom')` runs a half-resolution MRT `bloomEmissive` pass over the backdrop world so bright world elements (such as the six spotlight lenses and upper shafts on `stage`, ocean sun glitter, swirl rings, and star glow) bloom before the ACES tone fit, while the piano, hands, keys, sheet panel, and UI remain crisp and unbloomed.

![Stage backdrop with selective bloom enabled](screenshots/backdrops/bloom-on.png)
