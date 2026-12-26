# Backdrop Worlds

Every backdrop in Piano Simulator is a self-contained 3D world (plus `off`, the plain fallback plate) built headlessly inside the plate's own coordinate frame (`+X` across the keyboard, `+Y` toward the horizon = world `-Z`, `+Z` up = world `+Y`, origin at `y = -31.0`). Worlds render into an offscreen target in `src/backdrop.js` and composite behind the stage with a 0.6 s cross-fade (`uThemeMix`).

All triangle budgets, policy ceilings, MIDI bindings, and fog colours below come directly from `src/backdroppolicy.js` (`BACKDROPS`, `WORLD_BUDGETS`, `budgetFor(id)`) and `world.budget()`.

## Summary Table

| World | Fog Colour | Policy Budget (`objects / triangles / particles`) | Tier 0 Measured (`obj / tris / ptcl`) | Tier 2 Measured (`obj / tris / ptcl`) | MIDI Signals |
|---|---|---|---|---|---|
| `off` | `#07090f` (`0x07090f`) | `1 / 2 / 0` | `1 / 2 / 0` | `1 / 2 / 0` | None |
| `clouds` | `#e8a978` (`0xe8a978`) | `12 / 60,000 / 0` | `8 / 41,112 / 0` | `6 / 6,808 / 0` | `uEnergy`, `uPitchBalance`, `uKeyTexture` |
| `ocean` | `#5c759a` (`0x5c759a`) | `10 / 80,000 / 0` | `3 / 66,040 / 0` | `3 / 14,040 / 0` | `uEnergy`, `uKeyTexture` |
| `beach` | `#b8dce8` (`0xb8dce8`) | `10 / 80,000 / 0` | `3 / 66,040 / 0` | `3 / 14,040 / 0` | `uEnergy`, `uKeyTexture` |
| `lake` | `#edb78a` (`0xedb78a`) | `10 / 80,000 / 0` | `4 / 53,080 / 0` | `4 / 11,864 / 0` | None |
| `forest` | `#c6d4e4` (`0xc6d4e4`) | `12 / 100,000 / 1,024` | `6 / 88,320 / 1,024` | `6 / 23,296 / 512` | None |
| `stars` | `#040712` (`0x040712`) | `20 / 40,000 / 0` | `8 / 12,872 / 0` | `4 / 4,752 / 0` | `uEnergy`, `uSustain`, `uKeyTexture` |
| `dunes` | `#dca972` (`0xdca972`) | `40 / 120,000 / 1,024` | `4 / 82,264 / 512` | `4 / 21,752 / 256` | `uEnergy`, `uKeyTexture` |
| `impasto` | `#0b1f48` (`0x0b1f48`) | `30 / 100,000 / 0` | `9 / 88,576 / 0` | `6 / 7,060 / 0` | `uEnergy`, `uPitchBalance`, `uKeyTexture` |
| `blackhole` | `#04050c` (`0x04050c`) | `16 / 40,000 / 0` | `9 / 17,548 / 0` | `6 / 3,764 / 0` | None |
| `stage` | `#3b3f4a` (`0x3b3f4a`) | `25 / 60,000 / 512` | `8 / 16,208 / 256` | `8 / 5,848 / 128` | `uEnergy`, `uKeyTexture` |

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

## Lake (`lake`)

A golden-hour reflective mirror salt lake surrounded by a distant blue-violet mountain ridge (`MOUNTAIN_HEIGHT = 52`). Perspective-projected altocumulus and lenticular clouds sweep across a cobalt-to-apricot sky dome and reflect 1:1 across shallow water animated by slow, coherent directional flow and capillary current ripples (`LAKE_FLOW_DIR`), framed by sculpted wet salt-crust flats in the foreground.

- **Objects drawn**: Inverted golden-hour sky dome (`lake:sky`), low starburst sun disc (`lake:sun`), panoramic distant mountain silhouette ring (`lake:mountains`), and graded reflective lake / salt-flat surface (`lake:surface`; scales segments across tiers 0 / 1 / 2).
- **Policy ceiling (`budgetFor('lake')`)**: 10 objects, 80,000 triangles, 0 particles.
- **Measured budget**: Tier 0 — 4 objects, 53,080 triangles, 0 particles; Tier 2 — 4 objects, 11,864 triangles, 0 particles.
- **MIDI signals**: None (pure continuous ambient animation).
- **Fog colour**: `#edb78a` (`0xedb78a`).
- **Shader cost**: 3 `fbm`, 2 `vnoise`, 0 loops, 0 texture samples.

![Lake backdrop at perform preset](screenshots/backdrops/lake.png)

---

## Forest (`forest`)

A winter twilight 3D pine-forest fly-through where undulating snow terrain, two instanced layers of procedural multi-tier scalloped snow-laden evergreens, and a flight-coupled snowstorm scroll continuously backward beneath the piano (`plate -Y` / world `+Z`). A low-frequency gust envelope (`0.15–0.3 Hz`) modulates snow speed, lateral crosswind, flake size, opacity, and view-space velocity-aligned billboard streak length driven by the flight direction uniform (`uFlightDir` / `uFlightSpeed`), settling into gentle bokeh snowfall during calm lulls.

- **Objects drawn**: Pastel twilight winter sky dome (`forest:sky`), veiled winter glow disc (`forest:sun`), scrolling undulating snow ground (`forest:ground`), hero/mid-ground instanced 3D pines (`forest:trees:near`), distant misty flanking pines (`forest:trees:far`), and instanced velocity-aligned snowstorm layer (`forest:snow`; scales 1,024 / 768 / 512 particles across tiers 0 / 1 / 2).
- **Policy ceiling (`budgetFor('forest')`)**: 12 objects, 100,000 triangles, 1,024 particles.
- **Measured budget**: Tier 0 — 6 objects, 88,320 triangles, 1,024 particles; Tier 2 — 6 objects, 23,296 triangles, 512 particles.
- **MIDI signals**: None (pure continuous ambient animation).
- **Fog colour**: `#c6d4e4` (`0xc6d4e4`).
- **Shader cost**: 2 `fbm`, 2 `vnoise`, 0 loops, 0 texture samples.

---

## Stars (`stars`)

A rotating 3D night cosmos turning at `starsSpinRate()`, pairing concentric parallax star shells with a narrowed blue-indigo and amber tilted Milky Way ribbon, subtle indigo-violet nebula layers, thinned horizon dust, and a single silver-blue moon.

- **Objects drawn**: Inverted night sky dome (`stars:sky`), 3 subtle nebula billboards (`stars:nebula:upper-core`, `upper-warm`, `lower-band`; dropped at tier 2), 1 instanced Milky Way billboard ribbon (`stars:milkyway`), and 3 concentric instanced star shells (`stars:shell:near`, `mid`, `far`; `far` dropped at tier 2).
- **Policy ceiling (`budgetFor('stars')`)**: 20 objects, 40,000 triangles, 0 particles.
- **Measured budget**: Tier 0 — 8 objects, 12,872 triangles, 0 particles; Tier 2 — 4 objects, 4,752 triangles, 0 particles.
- **MIDI signals**: `uEnergy`, `uSustain`, `uKeyTexture` (wired in the shader and pinned neutral by `MidiBus` during idle continuous ambient animation).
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

A dynamic 3D Van Gogh *Starry Night* oil painting built in pure Three.js WebGPU/TSL: a deep Prussian and ultramarine painted sky dome, sculpted 3D oil-paint underpainting and twin-vortex relief slabs (spanning both a concave panoramic canvas behind the piano and a swirling ground canvas beneath it), and thousands of GPU-advected curved 3D instanced impasto brushstrokes flowing along interlocking spirals, sweeping horizon waves, and concentric orbiting golden-yellow celestial star halos with bristle-groove relief and woven linen canvas grain.

- **Objects drawn**: Starry Night painted sky dome (`impasto:sky`), 5 sculpted organic oil-paint slabs (`impasto:slab:ground`, `backdrop`, `vortex-main`, `vortex-sub`, `orb-halo`; reduced to 2 slabs at tier 2), and 3 instanced 3D curved brushstroke ribbon layers (`impasto:strokes:sky-swirl`, `ground-swirl`, `orb`; stroke counts and ribbon subdivisions scale across tiers 0 / 1 / 2).
- **Policy ceiling (`budgetFor('impasto')`)**: 30 objects, 100,000 triangles, 0 particles.
- **Measured budget**: Tier 0 — 9 objects, 88,576 triangles, 0 particles; Tier 2 — 6 objects, 7,060 triangles, 0 particles.
- **MIDI signals**: `uEnergy`, `uPitchBalance`, `uKeyTexture` (pinned neutral by `MidiBus` for continuous ambient oil-paint animation).
- **Fog colour**: `#0b1f48` (`0x0b1f48`).

![Impasto backdrop at perform preset](screenshots/backdrops/impasto.png)

---

## Blackhole (`blackhole`)

A 3D relativistic black hole world adapted from [`ibra-kdbra/black-hole`](https://github.com/ibra-kdbra/black-hole) (MIT License) into procedural Three.js r187 TSL node materials. Features a depth-written Schwarzschild event-horizon shadow with a simmering Fresnel rim, a shimmering photon ring and Einstein halo, gravitationally lensed upper/lower accretion arches, a tilted Keplerian + Kerr frame-dragging accretion disc with unwound two-phase flow-map advection, relativistic Doppler beaming, gravitational redshift, and an orbiting hot-spot flare, plus subtle synchrotron polar jets and Planckian blackbody star shells.

- **Objects drawn**: Deep-space cosmic dome (`blackhole:sky`), opaque event-horizon shadow sphere (`blackhole:shadow`), shimmering photon ring (`blackhole:photonRing`), gravitational-lensing arches (`blackhole:lensArch`), relativistic accretion disc (`blackhole:disc`), north/south synchrotron polar jets (`blackhole:jet:north`, `blackhole:jet:south`; dropped at tier 2), and two Planckian blackbody starfield shells (`blackhole:stars:near`, `blackhole:stars:far`; `far` dropped at tier 2).
- **Policy ceiling (`budgetFor('blackhole')`)**: 16 objects, 40,000 triangles, 0 particles.
- **Measured budget**: Tier 0 — 9 objects, 17,548 triangles, 0 particles; Tier 2 — 6 objects, 3,764 triangles, 0 particles.
- **MIDI signals**: None (pure continuous ambient animation).
- **Fog colour**: `#04050c` (`0x04050c`).
- **Shader cost**: 3 `fbm`, 3 `vnoise`, 0 loops, 0 texture samples.
- **Scale and framing**: built at 260x the base radii (shadow radius 5,200 u) with the stage 260x further from the hole (standoff 32,500 u) and framed at `BH_X = -5,000`, `BH_Z = -5,800` so the full sphere and ring fit Front, Perform, and Side; the backdrop pass raises the camera far plane to 81,800 via `renderFar` (restored to 800 before the stage draws).
- **Animated ring**: orbital phase runs on `uTime * BH_SCALE * ORBIT_TEMPO` so Keplerian rotation stays visible at any scale; the ISCO rim carries an orbiting bright clump and the photon ring / lensed arches carry orbiting hot-spot knots (28 s period) with matching bloom.
- **Attribution**: Visual design and relativistic shader architecture adapted from [ibra-kdbra/black-hole](https://github.com/ibra-kdbra/black-hole) (MIT License).

![Blackhole backdrop at front preset](screenshots/backdrops/blackhole.png)

---

## Stage (`stage`)

An enclosed dark concert hall featuring a brushed reflective stage floor with six distinct elliptical spotlight pools, a smooth curved cyclorama fading seamlessly into `#3b3f4a` fog, a slim overhead truss rig raised to `LAMP_Z = 58.0` (world `Y = +27.0`) with six angled spotlight cans and emissive lenses, six discrete Fresnel-rimmed additive volumetric beam cones clipped flush into the floor, and drifting low floor haze.

- **Objects drawn**: Dark hall dome (`stage:sky`), curved cyclorama (`stage:walls`), slim overhead truss (`stage:truss` at `LAMP_Z = 58.0`, world `Y = +27.0`), brushed reflective floor (`stage:floor`; halves segments at tier 2), 6 lamp housings (`stage:lamps`), 6 emissive lenses (`stage:lenses`), 6 volumetric beam cones (`stage:beams`; drops outer 2 spotlights at tier 2), and 256 floor haze billboard puffs (`stage:haze`; halves to 128 at tier 2).
- **Policy ceiling (`budgetFor('stage')`)**: 25 objects, 60,000 triangles, 512 particles.
- **Measured budget**: Tier 0 — 8 objects, 16,208 triangles, 256 particles; Tier 2 — 8 objects, 5,848 triangles, 128 particles.
- **MIDI signals**: `uEnergy` (lifts overall beam intensity, floor pool brightness, and floor haze height), `uKeyTexture` (brightens and narrows the spotlight shaft and floor pool in each active key's column).
- **Fog colour**: `#3b3f4a` (`0x3b3f4a`).

![Stage backdrop at perform preset](screenshots/backdrops/stage.png)

### Selective Bloom (`?bloom=1`)

Enabling opt-in selective bloom via `?bloom=1` or `window.__piano.scene.postfx.enable('bloom')` runs a tier-scaled MRT `bloomEmissive` pass over the backdrop world so bright world elements (such as the six spotlight lenses and upper shafts on `stage`, ocean sun glitter, the *Starry Night* celestial orb on `impasto`, blackhole photon ring and inner accretion rim, and star glow) bloom before the ACES tone fit, while the piano, hands, keys, sheet panel, and UI remain crisp and unbloomed.

![Stage backdrop with selective bloom enabled](screenshots/backdrops/bloom-on.png)
