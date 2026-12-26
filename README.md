# Piano Simulator

<img src="public/brand/logo.png" alt="Piano Simulator logo" width="128" />

A browser piano visualizer for practice and video recording. It loads a MIDI file, draws all 88 keys, and animates two hands that play the piece. Colored bars glide from far behind the piano toward the keys to show each note before it sounds. A multi-velocity sampled piano with a mastering DSP chain and convolution reverb plays the audio.

![Performance view](docs/screenshots/perform.png)

## Features

### Full 88-key keyboard and 3D piano
The keyboard spans A0 to C8. It holds 52 white keys and 36 black keys. Each key uses the correct width and offset, with beveled white-key overhang lips, tapered satin-ebony black keys, and a crimson backrail felt strip. A key dips when a note sounds and glows in the color of its hand.

Three display modes are available in the **Piano** panel, with both 3D bodies built to real-world proportions (`1 unit = 23.5 mm`, key tops `729 mm` above the floor):

- **Grand** (Yamaha C3X-class ~1490 × 1860 × 1830 mm open): raised open beveled S-curved top lid with folded front flap hinged along the bass spine, dark-wood underside, treble prop stick, brass spine hinges, curved open fallboard, S-curved cheek arms, bentwood rim with lower molding, exposed Sitka spruce soundboard, cast-iron harp, trichord and bichord overstrung strings with agraffes, felt braids, hitch pins, and tuning pins, 88 live-animated sculpted natural-wood hammers seated flush against the strings at rest, three tapered square legs with curved capitals & brass casters, and a 3-pedal lyre. The music desk is omitted so the harp, strings, and hammers remain clearly visible.
- **Upright** (Yamaha U1-class ~1530 × 620 × 1235 mm): open-front upper acoustic bay exposing the Sitka spruce soundboard, gilded cast-iron harp and section struts, vertical steel treble trichords, diagonally overstrung copper bass strings, pressure bar, dark tuning pins, felt braids, wooden hammer rest rail, lower action sticker rods, and 88 live-animated sculpted hammers, paired with the lower framed cabinet, open fallboard, beveled overhanging top lid, brass hinges, tapered console legs on side toe-block runners with casters, and 3 recessed brass pedals.
- **Keys**: hides the 3D piano body while keeping all 88 keys, key dips, hand animations, falling bars, and key effects rendered.

Every struck key drives an 88-slot escapement hammer physics bank (`src/piano/hammerpolicy.js`): velocity-scaled throw (18–38 ms), immediate string-impact rebound, backcheck catch at ~28% travel while held, smooth return on release, and una corda (CC67) lateral hammer shift on the Grand or rest-rail tilt on the Upright. Case surfaces, interior wood, hammer felt, and keys use procedural WebGPU/TSL `MeshPhysicalNodeMaterial` shading (with `MeshPhysicalMaterial` fallback), with satin-ebony black-key reflectance tuned so black keys stay deep and readable even from high top-down angles. Six curated finishes (**Ebony Gloss**, **Pearl White**, **Polished Walnut**, **Mahogany**, **Satin Oak**, **Midnight Blue**) and a custom body colour picker update the case material live without stalling playback. Both 3D bodies animate all three brass pedals from the piece's MIDI pedal state, and the falling note bars render as a foreground overlay so they stay unobstructed across all five camera presets. Press `G` to cycle through Grand, Upright, and Keys.

| Concert Grand (Ebony Gloss) | Upright (Polished Walnut) |
|---|---|
| ![Concert Grand piano in ebony gloss](docs/screenshots/piano-grand.png) | ![Upright piano in polished walnut](docs/screenshots/piano-upright.png) |

![Seven piano body finishes](docs/screenshots/piano-finishes.png)

### Flowing note bars
Each note draws a bar that travels in depth. The bar starts on the grand rim far behind the keyboard and slides toward the keys. This far-to-near motion reads clearly from the default overhead view. The bar fades out just behind the keyboard, before it reaches the keys. The key glow marks the actual strike.

The bar holds the length of its own note, so a long note draws a long bar. It stops at the next note on the same key, so two bars never cover each other. A bar is 3.2 world units long for each second of its note. A note shorter than about 37 ms draws a 0.12-unit sliver, so the strike stays visible.

Bar width encodes note weight. Loud melody notes draw wide bars. Soft accompaniment notes draw thin bars. Width ranges from about 0.29 to 0.56 key units. Bar color encodes the hand. Blue bars belong to the left hand. Orange bars belong to the right hand.

### Piano pedals
A MIDI file can carry the piano pedals as control changes. CC64 is the damper pedal, CC66 the sostenuto pedal, and CC67 the soft pedal. The player reads these events, and the sheet draws each pedal that the file uses in its own lane beside the left end of the keyboard.

| Pedal | CC | Color | Effect |
|---|---|---|---|
| Damper (sustain) | 64 | Teal | Continuous half-pedaling (`0.25`–`0.75`); rings after key release until the pedal lifts. |
| Sostenuto | 66 | Violet | Holds the tones that are already sounding as the pedal goes down. |
| Soft (una corda) | 67 | Amber | Scales new note velocity to 60%, darkens tone via a low-pass filter (`16 kHz → 3.6 kHz`), and shifts the 3D hammer action. |

A span rides in with the note bars, so a pedal press reaches the strike line at the moment it sounds. A lane is empty until its pedal goes down. The transport shows the pedals that are down, for example `Pedal: damper`.

The player lifts every pedal at the end of a piece, so the last chord rings out and then stops. A piece with no pedal events shows no lane and no readout.

Eighteen of the 21 built-in pieces carry the damper pedal, three also carry the soft pedal, and two carry all three pedals: the Nutcracker Andante and the Bach WTC II Prelude. The other three carry no pedal event at all. In addition to reducing attack velocity to 60%, CC67 engages a low-pass tone filter (`16 kHz → 3.6 kHz`) to darken high harmonics and shifts the Grand hammer rail laterally (or tilts the Upright rest rail forward).

### Sheet music
A translucent white band sits over the top of the stage and scrolls the piece past a fixed amber marker. The band is 60% transparent, so the falling note bars stay visible behind it. The right hand takes the upper staff and the left hand takes the lower staff. A note outside its staff draws ledger lines. A note that sounds turns green.

The band writes the symbols that a printed piano score uses. Each note takes the notehead of its value: a solid head for a quarter note or a shorter note, and a hollow head for a half note or a whole note. A whole note carries no stem. An eighth note carries one flag and a sixteenth note carries two. Notes that fall in one beat join under a beamed line, so a run of short notes reads as a group. A dotted value puts one dot in the space beside its head.

A beat with no note on a staff takes a rest. Two silent beats share a half rest, and a bar with no note takes a whole rest. A note still sounding fills its beat, so it takes no rest. The time signature sits beside the clefs and follows a change of signature.

The key signature sits between the clef and the time signature, and it follows a key change. Each note takes its letter and its sign from the key. A note that the key covers carries no accidental. A note that cancels a mark of the key carries a natural sign. A note outside the key carries a sharp or a flat, and the key decides which one.

The key-signature event of the MIDI file sets the marks. Seven of the 21 built-in pieces carry no such event. For those pieces the band prints the signature that covers most of the sounding notes, and it charges one mark for each added sign. A piece in C major therefore keeps an empty signature.

The notes stop at the system line. No note scrolls under the clef, the key signature or the time signature, so the marks keep a clear column at the left margin of the paper.

Every mark takes its place from the staff. A notehead sits on its line or space. A stem starts on the head it belongs to and ends on a fixed length, or on the beam. A beam runs from the first stem to the last, and the stems of the group take one direction from the average pitch. A whole rest hangs from the fourth line and a half rest sits on the middle line. The digits of the time signature fill the two spaces beside the middle line, and a clef centres on the middle line of its own staff.

Bar lines come from the time signature and the tempo map of the file, so the bars follow a tempo change. The line spacing shrinks when the register is wide, so no note leaves the paper. The scroll speed follows the note density, so a fast passage keeps its notes apart. The band takes about a third of the window, and the stage sits below it.

The note value comes from the length the file gives, rounded to the sixteenth grid. A note held past the next onset on its staff stops at that onset, because the band draws no tie.

**Sheet music** in the Show section hides the paper, and the `M` key does the same. The paper shows at start.

The paper is an HTML layer, not part of the WebGL scene. A recording captures the canvas only, so the paper hides while a capture runs and the file shows the stage alone.

![Sheet music over the stage](docs/screenshots/score.png)

### Two rigged hands
Each hand is a skinned mesh with 25 joints, the WebXR hand skeleton. The mesh comes from the `generic-hand` profile of the WebXR Input Profiles, which is the asset Three.js uses for hand tracking. A rig module poses the bones, and a contact solve places the wrist so the playing fingertips meet their keys. Each hand extends into a tapered black concert-pianist suit sleeve with four outer cuff buttons and a soft cuff fade (`src/handpolicy.js`), shaded with procedural TSL skin, warm knuckle highlights, and glossy fingernails (`src/handmaterial.js`) under a tighter keyboard-scoped shadow frustum for crisp fingertip contact shadows.

![Both hands on the keys](docs/screenshots/hands.png)

The solve keeps the five fingers in their natural order. It measures each finger from the wrist, not from the world, so a wide chord cannot cross one finger over another. The playing fingers hold their keys, and the resting fingers spread between them. A relaxation pass then separates the finger shafts. It stops before it moves a playing finger off its key.

A finger fans at its knuckle, not across the palm. Each metacarpal holds its bind pose, so the palm keeps its width and the hand opens the way a real hand does. Only the thumb swings from its base joint, because its metacarpal sits free in the palm. The fan limit is 0.55 rad.

Each key has its own strike depth. A black key ends about 17 mm before the white strike line, so the solve aims a black-key finger at the black key. Each chord also gets a depth range, because the thumb reaches about 80 mm less far forward than the fingers.

Hands travel smoothly between chords in song time instead of teleporting (`src/motion.js`). A tempo-adaptive Fritsch-Carlson cubic Hermite wrist spline interpolates chord waypoints with precomputed per-chord waypoint velocities, speed-scaled timing, small-shift arc suppression, and world-space anchoring (with smooth release ramps) for sustaining fingers so held keys are not dragged off. Individual fingers follow gap-clamped ballistic strike and pre-lift envelopes so rapid passages stay crisp. At the phrase level (`src/handpolicy.js`), 250 ms wrist-Z stabilization eliminates depth chatter while respecting key strike ranges, paired with shoulder-anchored wrist yaw, black-key wrist pitch, and phrase-smoothed bidirectional forearm pronation/supination with inertia damping.

The solve trims the curl of each finger until its tip meets its own key. It fans each finger at its knuckle to reach a wide chord, and it lifts the wrist when a chord lies beyond the reach of the hand. Between notes the resting fingers straighten and hover above the keys. On a strike they curl to the key surface. When the thumb still misses, the solve turns the palm about its forward axis, which dips the thumb side.

A fingering engine (`src/fingering.js`) assigns the fingers. It groups notes with a tight `25 ms` chord window and `12 ms` cross-track deduplication, splits them between the hands, and runs a beam search with biomechanical thumb-under/finger-over crossing costs, comfortable pair-span limits, and fast repeated-note finger rotation (for gaps under `140 ms`). The hand split follows the score rule that the lower staff is the left hand and the upper staff is the right hand, whatever the pitch: a track that names its hand, such as "Piano left", keeps all of its notes on that hand. Only a track with no name falls back to middle C. The layout, chord, fingering, motion, hand policy, and rig modules import no Three.js, so you can test them in Node.

The original primitive hands remain as a fallback. Add `?hands=procedural` to the URL to use them, or `?hands=debug` to draw the skeletons.

### Selectable music
The picker lists 21 famous pieces, with four pieces by Liszt. You can also load any standard MIDI file from your disk. The player parses the file, splits the notes between the hands, and marks the melody.

The picker is a searchable combobox. Type part of a title or a composer to filter the list. Matching ignores case and accents, so `fur elise` finds Für Elise and `pathetique` finds Pathétique. A query with more than one word needs every word to match, so `chopin nocturne` narrows the list rather than widening it. A title match ranks above a composer match, and a match at the start of the title ranks above a match in the middle. The matched text is marked in the list.

The keyboard drives the picker: the arrow keys move through the list, Home and End jump to either end, Enter loads the highlighted piece, and Escape closes the list and restores the current piece. Selecting the piece that is already loaded restarts it from the beginning.

No keyboard shortcut fires while the picker has focus, so Space, `G`, `L`, `P`, `R` and `1`–`5` type into the search field instead of changing the view or the transport.

### My MIDI files

**Load MIDI** keeps every imported file in a local library. A stored file stays in the picker after a reload, and the picker lists it under **My MIDI files**.

The bytes live in IndexedDB, keyed by the SHA-256 hash of the file. An import of the same bytes selects the stored copy instead of adding a duplicate. Nothing is uploaded to a server.

The **Library** button lists the stored files. Each row shows the size, the note count and the last played date. A row offers Load, Rename and Delete. Delete needs a second click. A rename sets the title and the composer, and the picker shows the new name.

- The app asks the browser to keep the library on the first import. The browser may refuse.
- A full storage quota shows a message and keeps the stored files. The imported file still plays.
- A private window may clear the library when it closes. A browser under storage pressure may also clear it.

### Finding music online

**Find music** searches the Internet Archive for MIDI files. Each result shows its source, its size and its licence before you load it. A result offers Load, Save and a link to the item page.

Save keeps the file in the local library, so it joins **My MIDI files**. Load plays it once without keeping it.

- A result is only shown when the item really holds a MIDI file. The app checks the item metadata before it lists the result.
- The licence comes from the item record. An item with no licence reads `Licence not stated`, and the item page is one click away.
- A provider that times out or fails leaves the rest of the list intact and reports the failure. Your own files keep working.
- Typing is debounced by 300 ms, and a new query cancels the old one.

The Internet Archive allows a browser to call its search API, but not its file download. A small Worker route, `/api/midi`, adds the missing CORS header. The route accepts only `https` downloads from `archive.org` or its storage hosts, refuses a foreign origin, caps a file at 8 MB, caches a download for a day, and limits each client to 60 requests a minute. A development server runs the same handler as middleware, so the feature works without a deploy.

### Sampled audio and Sound presets
A progressive multi-velocity Tone.js sampler bank (`src/samplerbank.js`, `src/audiopolicy.js`) plays the Salamander Grand piano across four velocity layers (`pp`, `mp`, `mf`, `ff` — `v3`, `v7`, `v11`, `v15`) with per-layer felt-hammer brightness filters, three acoustic register zones (bass, mid, and undamped top treble MIDI 90–108 with stereo bench panning), and a convex hammer velocity curve (`0.08` floor, `1.55` exponent, plus melody voicing lift). Audio runs through a mastering DSP chain (28 Hz high-pass filter, 3-band EQ, compressor, `-1 dB` limiter) and a procedural stereo concert-hall convolution reverb synthesized at startup with zero external impulse-response files.

The **Sound** panel exposes three **Voice** presets (**Grand**, **Upright**, **Studio**), four **Room** acoustic presets (**Dry**, **Studio**, **Hall**, **Cathedral**), and a **Match backdrop** toggle that automatically pairs the room acoustics to the active backdrop scene. The browser needs one click before it can start audio.

### Playback that survives a hidden tab
The piece keeps its own time. The player reads the time from the audio clock, which the browser runs for the sound it plays. A frame that arrives late, or not at all, therefore cannot slow the piece. The notes are placed on that clock two seconds ahead, so the rhythm holds while the page draws no frames. A background tab, a minimised window, or a locked phone continues to play. Only the transport controls stop or slow the piece.

### Camera and tempo
The default view looks straight down at the keyboard at 90°, so key widths and hand spans read at their true size. The stage sits a little below the centre of the window, and the sheet band takes the space above it. Five presets are available: top, perform, front, side, and close. The front, side, and close views slide along the keys with the player, so the hands stay in frame.

A drag, a wheel zoom, or a pan holds the view that you reach. A preset button resets the pan, the tilt, and the zoom. A manual change also releases the follow until you pick a preset again. OrbitControls handles the drag, the wheel zoom, and the right-drag pan. Two circle arrows beside the zoom buttons turn the view angle about the vertical axis. They keep the distance and the target, so the picture turns and does not shift. The speed knob sets the tempo from 0.10x to 2.00x, and it holds 1.00x at the centre of its travel. The tempo changes when the drag ends: a change drops the notes that are already on the audio clock, so one change per pointer move made the music stutter. A seek slider moves to any point. A loop toggle repeats the piece.

### Backdrop scenes
The stage can sit over one of ten procedural scenes: a cloud deck at golden hour, open ocean at blue hour, a sunlit beach with sand on one side and gentle surf on the other, a golden-hour mirror salt lake (`Lake`), a snowing 3D pine forest fly-through (`Forest`), the Milky Way, a sand desert in the late afternoon, an oil-paint flow-field (`Impasto`), a black hole with a photon ring and accretion disc (`Blackhole`), and a dark concert void with light pillars over active keys (`Stage`). Each scene is drawn on a plate deep under the piano, 2000 units across and 31 units down (~730 mm real piano floor height), through the same camera, so it turns and zooms with the view. From every camera position the plate runs past the far clip and its far edge dissolves into the fog before the sky begins, so the ground reads as endless. The scene also recolours the fog, the lights, and the reflections, so the piano belongs in the picture: a low sun ahead and to the right at golden hour over the clouds, blue hour over the water with a silver path toward a rose dusk horizon, bright coastal afternoon light over the beach, golden-hour sunset reflections over the mirror lake, pastel winter twilight over the snowing forest, moonlight under the stars, a low sun from the left over the dunes, warm-to-cool gallery lighting over Impasto, deep-space glow under Blackhole, and crisp stage lighting over Stage. The sky textures carry a glow at the sun or moon for each scene, and the environment map aligns the reflections with it.

| Clouds | Ocean | Beach | Stars |
|---|---|---|---|
| ![Cloud deck at golden hour](docs/screenshots/backdrop-clouds.png) | ![Blue-hour ocean](docs/screenshots/backdrop-ocean.png) | ![Sunlit beach](docs/screenshots/backdrop-beach.png) | ![Milky Way](docs/screenshots/backdrop-stars.png) |

| Dunes | Impasto | Blackhole | Stage |
|---|---|---|---|
| ![Sand dunes](docs/screenshots/backdrop-dunes.png) | ![Oil-paint flow-field](docs/screenshots/backdrop-impasto.png) | ![Black hole with accretion disc](docs/screenshots/backdrops/blackhole.png) | ![Concert void with light pillars](docs/screenshots/backdrop-stage.png) |

The scenes move. The clouds drift with the wind and their shapes evolve as they go, the waves break on the beach and roll onto the sand, the snow-laden forest and wind-driven snowstorm rush backward beneath the piano, the stars turn once every six minutes, and the dunes blow sand along the wind. The motion costs no extra noise samples: the shaders read the same fields at a position that moves with the clock.

| Clouds drifting | Stars turning (one turn, sped up) | Sand blowing |
|---|---|---|
| ![Clouds drifting](docs/screenshots/backdrop-clouds.gif) | ![Stars turning](docs/screenshots/backdrop-stars.gif) | ![Sand blowing](docs/screenshots/backdrop-dunes.gif) |

The **Backdrop** buttons in the panel pick a scene, and **Off** returns to the plain stage. You can also load a local video file with **Choose video…** to project it onto the backdrop plate (`src/backdropvideo.js`). Press `B` to cycle through the eleven backdrop options, including **Off**. A change cross-fades over 0.6 seconds. Each procedural scene downloads nothing and stays the same size on every device, and every scene shader is precompiled at startup so switching themes mid-playback never stalls.

For per-world object lists, tier 0 / tier 2 triangle budgets, MIDI bindings, fog colours, and screenshots, see [docs/backdrops.md](docs/backdrops.md). The Blackhole world adapts the design of [ibra-kdbra/black-hole](https://github.com/ibra-kdbra/black-hole) (MIT License).

#### Backdrop system & WebGPU architecture
- **World contract (`src/backdrops/base.js`)**: Every backdrop subclasses `World`, owns a `THREE.Group` built headlessly inside `plateFrame()` (`+X` across keys, `+Y` toward the horizon, `+Z` up from `y = -31.0`), implements `build()`, zero-allocation `update(dt, ctx)`, `setTier(tier)`, `cost()`, `budget()`, and idempotent `dispose()`.
- **World registry (`src/backdrops/index.js`)**: Registers all eleven worlds (`off`, `clouds`, `ocean`, `beach`, `lake`, `forest`, `stars`, `dunes`, `impasto`, `blackhole`, `stage`) matching `BACKDROP_ORDER`. `Backdrop` (`src/backdrop.js`) mounts at most two worlds during a 0.6 s `uThemeMix` cross-fade and disposes the outgoing world on completion.
- **Runtime budget guard**: On a world's first build with a live renderer, `Backdrop` checks `world.budget()` against both `budgetFor(id)` and `MAX_BUDGET` (`40` objects, `120,000` triangles, `4,096` particles). Any violation logs one `console.warn` and is recorded in `backdrop.budgetWarnings()` without throwing or interrupting the fade.
- **WebGPU with WebGL2 fallback (`src/renderer.js`)**: `createRenderer()` boots Three.js r187's `WebGPURenderer` and automatically retries once with `{ forceWebGL: true }` if WebGPU initialisation fails, keeping ACES filmic tone mapping (`exposure = 1.06`) and sRGB output across both backends.
- **Opt-in selective bloom (`?bloom=1`)**: Disabled by default (`src/postfx.js` delegates directly to `renderer.render()`). Adding `?bloom=1` to the URL or calling `window.__piano.scene.postfx.enable('bloom')` enables a selective MRT `bloomEmissive` pass over bright backdrop elements (lamp lenses, sun glitter, accretion disc glow, star glow) while leaving the piano, hands, keys, sheet panel, and UI unbloomed. If MRT bloom cannot build on the current backend, `PostFx` logs one warning, stays off, and falls back to direct rendering.

The scene is drawn once into an offscreen target at a share of the window, and a quad at the far plane shows it. A desktop draws it at 75% of the window on every frame. A phone or tablet starts at 60% on every other frame, and a device with four cores or less, or 4 GB of memory or less, starts at 50% with three octaves of noise and reduced geometry work. The frame time then steps the tier: two slow seconds step it down, and five fast seconds step it back up, never above the tier the device started on. A recording draws the backdrop on every frame. A person who asks the system for reduced motion gets a nearly still scene.

### Key press effects
Each key can play a 3D effect when a note strikes it, in the style of a piano performance video. Five effects are available: **Fire**, **Sparkle**, **Lighting**, **Oil Painting**, and **Quantum**. **Off** draws none.

| Fire | Sparkle | Lighting |
|---|---|---|
| ![Fire on struck keys](docs/screenshots/fx-fire.png) | ![Sparkle on struck keys](docs/screenshots/fx-sparkle.png) | ![Lighting on struck keys](docs/screenshots/fx-lighting.png) |

| Oil Painting | Quantum |
|---|---|
| ![Oil Painting on struck keys](docs/screenshots/fx-oil.png) | ![Quantum on struck keys](docs/screenshots/fx-quantum.png) |

- **Fire** throws up 14 to 20 flame shards. Each shard tumbles in 3D and cools from near white to the main colour.
- **Sparkle** releases 7 to 11 faceted crystals. Each crystal wanders and blinks for up to 2 seconds.
- **Lighting** fires 8 to 13 electric bolts. Each bolt kinks along its length and flickers.
- **Oil Painting** lays 9 to 14 impasto strokes. Each stroke curls on its own and catches a clearcoat highlight.
- **Quantum** sets 8 to 12 orbital rings. Each ring breathes in and out for up to 2.1 seconds.

**Lighting** and **Quantum** also bridge two keys with a 3D arc. Lighting joins any two strikes within 0.16 seconds of each other. Quantum joins only an octave, a third, a fourth or a fifth, within 0.45 seconds.

The effect pools just above the top edge of the keyboard, right on top of the keys. It lines up across every struck key, white or black. A harder note makes more particles, and they rise faster. A quiet note makes fewer. Each strike also pools a soft glow of the main colour on the key top. The glow spreads over the struck key and its neighbours, so the effect reads from straight above. The strike light still sits where the finger meets the key.

Each effect has a main colour. The colour picker sets the colour of the current effect, and each effect keeps the colour you gave it. The light on the piano and the hands takes the same colour.

A strike also lights the piano. A pool of four point lights sits above the struck keys, 2.4 units up. Each light takes the main colour and the strength of the note, and fades in about 0.4 seconds. The light reaches the keys, the key bed, and the back of each hand.

The **Key FX** buttons in the panel pick an effect. Press F to cycle through off, fire, sparkle, lighting, oil painting, and quantum. The page opens with the effect off. The animations below show the close view.

| Fire | Sparkle | Lighting |
|---|---|---|
| ![Fire animation](docs/screenshots/fx-fire.gif) | ![Sparkle animation](docs/screenshots/fx-sparkle.gif) | ![Lighting animation](docs/screenshots/fx-lighting.gif) |

| Oil Painting | Quantum |
|---|---|
| ![Oil Painting animation](docs/screenshots/fx-oil.gif) | ![Quantum animation](docs/screenshots/fx-quantum.gif) |

Each effect draws one instanced 3D mesh. The mesh carries one primitive per effect: an octahedron for fire and sparkle, a cone for lighting, a subdivided box for oil, and a torus for quantum. A TSL node shader moves and turns each instance, and a node material shades it. Fire, sparkle, lighting and quantum use `MeshStandardNodeMaterial` with an emissive term, so the opt-in bloom can pick them up. Oil uses `MeshPhysicalNodeMaterial` with clearcoat and a bristle ridge. Nothing is downloaded, because the geometry and the shading are procedural.

A pool of 400 particles, 24 key-top glows and 48 bridges serves every strike. Each buffer takes its write once, at the birth of a particle, and a frame uploads only the slots that a strike wrote. A draw therefore makes no allocation on the CPU. The pools have a fixed size, so the shader program does not change at a press.

The effects draw over the keys and the hands, so an effect stays visible where a finger covers the key. They blend like paint, not like light, so their colour shows on a white key. `FX_SIZE_SCALE` in `src/fxpolicy.js` sets the size of every particle, glow and bridge from one value. The effects keep their world size at any zoom or pixel ratio, because the shader takes the scale from the instance data.

### Video recording
The recorder captures the canvas and the audio to a WebM file. It uses the browser MediaRecorder API at 60 frames per second. The file name records the shape, for example `piano-9x16-2026-11-18T09-12-44.webm`.

Choose a frame before the capture:

| Frame | Size | Use |
|---|---|---|
| 16:9 | 1920 by 1080 | Landscape video |
| 9:16 | 1080 by 1920 | Portrait video for a phone |

A click on a frame button shows that frame for 6 seconds. A dim scrim greys out the rest of the window, and the stage takes the shape of the video. The preview ends after 6 seconds, or as soon as a recording starts. The stage then holds the shape for the whole capture.

When the piece ends, the recording stops by itself. A click on Record starts the audio context, so the file carries sound whether you press Play first or last. A capture made with no gesture at all, such as one started from a script, holds video with no audio and says so in the console.

This app does not stream. For a live performance, use a third-party tool that captures the window or the screen, such as OBS Studio. Point that tool at the platform ingest.

The frame changes the shape of the stage, and nothing else. The camera stays where you put it, so a zoom, a pan, or an orbit survives a frame change. In a portrait frame the stage shows a narrow crop of the same view: about 21 of the 52 key widths from the top view.

A capture holds the keys in its frame. While a recording runs, the camera pulls back along its own view direction until every key under the hands sits inside the frame, and it returns to your view when the music no longer needs the wider shot. It never zooms in past the view you chose, and it keeps the target and the angle, so the picture grows smaller and does not drift.

The view holds still for most of a take. It widens only when a note that needs more room is three seconds away, and it comes back in only when nothing in the next ten seconds needs the wider view, with a second of agreement and a three percent margin before it moves. A passage that repeats one chord therefore keeps one frame. Measured on Für Elise in a 9:16 frame, the camera changed its mind six times in 51 seconds, and 99% of frames held the same view.

A 16:9 frame holds the whole keyboard from the default view, so a landscape capture usually never moves the camera. The 9:16 frame is the one that needs the pull-back. The fog range follows the camera distance, so a pulled-back view keeps the piano as clear as the default one.

A recording stops by itself when the piece ends. It keeps rolling for 2 seconds after the last note, so the final chord and its room tone stay in the file. Press Stop to end a recording early. The loop toggle cancels the automatic stop, because a looped piece never ends.

### Multilingual interface
The UI supports six languages — **English**, **中文**, **日本語**, **한국어**, **Français**, and **Deutsch** (`src/i18n.js`, `src/i18nui.js`) — covering all controls, dialogs, piano models, sound presets, backdrops, and status readouts.

## Screenshots

All images show the first piece at about 59 seconds. Both hands play a three-note chord at that moment.

| View | Image |
|---|---|
| Top (default) | ![Top view](docs/screenshots/top.png) |
| Perform | ![Perform view](docs/screenshots/perform.png) |
| Front | ![Front view](docs/screenshots/front.png) |
| Side | ![Side view](docs/screenshots/side.png) |
| Close (hands) | ![Close view](docs/screenshots/close.png) |
| Hands on the keys | ![Both hands on the keys](docs/screenshots/hands.png) |
| Hands from a low angle | ![Hands from a low angle](docs/screenshots/hands-side.png) |

### Phone and tablet

| Phone, 390 by 844 | Tablet, 768 by 1024 |
|---|---|
| <img src="docs/screenshots/phone.png" width="260" alt="Phone layout at 390 by 844" /> | <img src="docs/screenshots/tablet.png" width="360" alt="Tablet layout at 768 by 1024" /> |

On a phone the header takes three rows and the transport takes two, so the seek bar keeps a width of its own. On a tablet the panel stays in the right corner, and every control takes a 44px target.

## Stack

| Library | Version | Role |
|---|---|---|
| [Three.js](https://threejs.org/) | 0.187.0 | 3D rendering, materials, and controls |
| [Tone.js](https://tonejs.github.io/) | 15.1.22 | Multi-velocity sampler bank, DSP mastering chain, convolution reverb, and transport |
| [@tonejs/midi](https://github.com/Tonejs/Midi) | 2.0.28 | MIDI parsing |
| [Vite](https://vite.dev/) | 7 | Dev server and static build |

The renderer boots Three.js r187's `WebGPURenderer` (with automatic WebGL 2 fallback), ACES filmic tone mapping, and soft shadows. Piano surfaces, hand skin/nails, and Key FX use procedural WebGPU/TSL `MeshPhysicalNodeMaterial`, `MeshStandardNodeMaterial`, and `MeshBasicNodeMaterial` shaders with standard-material fallbacks. The build output is about 628 kB gzipped.

## Quick start

```bash
npm install
npm run dev
```

Open http://localhost:5173. The first piece loads automatically. Click Play to start.

To build the static site:

```bash
npm run build
npm run preview
```

## Deploy

The site is a Worker with one script. `wrangler.jsonc` publishes `dist/` as assets, and `worker/index.js` answers `/api/midi` for the remote search. Every other request reaches the assets, so the build output is still the whole site.

```bash
npm run deploy
```

That runs the build and then `wrangler deploy`, which pushes to https://piano-simulator.fuleinist.workers.dev. The first local deploy needs `wrangler login`.

`main` deploys itself. `.github/workflows/deploy.yml` runs on every push to `main` and on a manual dispatch: it installs from `package-lock.json`, runs `npm test`, builds, and deploys, so the live site always matches the branch. A push that fails a test never reaches the site.

The workflow needs two repository secrets. Create the token in the Cloudflare dashboard under **Account API tokens → Create Token → Edit Cloudflare Workers**, then store both values in GitHub:

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | The API token from the step above. |
| `CLOUDFLARE_ACCOUNT_ID` | The account ID, `e4b284aa77c8190001b991f21e15df11`. |

Add them with `gh secret set CLOUDFLARE_API_TOKEN` and `gh secret set CLOUDFLARE_ACCOUNT_ID`, or under **Settings → Secrets and variables → Actions**. Without them the deploy step fails at authentication, and the step log says which one is missing.

`npm run deploy` needs no token: it uses the local `wrangler` session.

## Controls

| Control | Action |
|---|---|
| Piece picker | Search the 21 built-in pieces by title or composer, then pick one. |
| Load MIDI | Open any standard MIDI file from your disk. The file stays in the library. |
| Library | List the stored files. Load, rename, or delete one. |
| Find music | Search the Internet Archive. Load a result, or save it to the library. |
| Play / Pause | Start or stop the performance. |
| Seek slider | Move to any point in the piece. |
| Speed knob | Set the tempo from 0.10x to 2.00x. The centre is 1.00x. |
| Loop | Repeat the piece when it ends. |
| Pedal lane | Show or hide the pedal lanes. Press P to toggle them. |
| Sheet music | Show or hide the score over the stage. Press M to toggle it. |
| Key labels | Show a note letter and a finger-number badge on each sounding key. Press K to toggle them. |
| View buttons | Switch between top, perform, front, side, and close views. |
| Piano model buttons | Switch live between **Grand**, **Upright**, and **Keys** (keys-only). Press `G` to cycle through them. |
| Piano finish swatches & colour | Pick one of six lacquer or wood-grain finishes, or choose any custom body colour. |
| Backdrop buttons | Pick the scene under the piano: off, clouds, ocean, beach, lake, forest, stars, dunes, impasto, blackhole, or stage. Press `B` to cycle through them. |
| Video backdrop | Choose a local video file to play on the backdrop plate, or clear it. |
| Key FX buttons | Pick the effect on a struck key: off, fire, sparkle, lighting, oil painting, or quantum. Press F to cycle through them. |
| FX colour | Set the main colour of the current effect. |
| Sound Voice & Room | Pick a piano voice (**Grand**, **Upright**, **Studio**), room acoustics (**Dry**, **Studio**, **Hall**, **Cathedral**), or enable **Match backdrop**. |
| Mouse drag | Rotate the camera. |
| Mouse wheel | Zoom in and out. |
| Right drag | Move the view left and right along the keys. |
| Pan arrows | Turn the view angle about the vertical axis. The camera keeps its distance, so the picture turns and does not shift. |
| Frame buttons (16:9, 9:16) | Set the shape of the video. The stage shows the frame for 6 seconds. |
| Record | Save a WebM video with audio. The recording stops when the piece ends. The camera pulls back to keep the pressed keys in frame. |
| `?hands=procedural` | Use the primitive hands instead of the rigged mesh. |
| `?hands=debug` | Draw the hand skeletons over the mesh. |
| `?bloom=1` | Enable opt-in selective MRT bloom on bright backdrop elements. |

### On a phone

A narrow screen shows the panel as a sheet, so every control stays reachable. **Controls** opens the sheet. A tap on the dimmed stage closes it, and so does Escape. The sheet scrolls, so the Record section stays reachable on a short screen.

The header stacks in three rows: the brand, the piece picker, and the file buttons. The transport takes two rows, so the seek bar keeps a width of its own. Every button is at least 44px tall, which is the size a thumb can hit.

A phone held sideways keeps the panel in the corner. The panel scrolls inside its own box, so the last section stays on the screen.

## Architecture

The code separates pure logic from rendering. You can test the logic in Node without a browser.

| File | Role |
|---|---|
| `src/layout.js` | Key geometry for all 88 keys. No Three.js import. |
| `src/chords.js` | Chord grouping (`25 ms` window) into per-hand finger maps. No Three.js import. |
| `src/fingering.js` | Hand split, `12 ms` cross-track deduplication, biomechanical crossing/span costs, fast repeated-note rotation, and beam-search finger assignment. No Three.js import. |
| `src/motion.js` | Tempo-adaptive Fritsch-Carlson cubic Hermite wrist splines, ballistic finger strike/release envelopes, and held-key anchoring. No Three.js import. |
| `src/renderer.js` | Three.js r187 `WebGPURenderer` bootstrap with automatic WebGL 2 fallback. |
| `src/postfx.js` | Opt-in selective MRT bloom (`?bloom=1`) via `RenderPipeline`. |
| `src/midibus.js`, `src/midibuspolicy.js` | 88×1 `DataTexture` MIDI state bus feeding shaders and backdrops. |
| `src/scene.js` | Renderer, warm-cool stage lighting, camera presets, keyboard-scoped shadows, camera anchor, and OrbitControls. |
| `src/backdroppolicy.js` | The backdrop scenes with their colours, plate depth/size, camera far plane, wind, sky turn, quality tiers, and tier step. No Three.js import. |
| `src/backdrop.js`, `src/backdropcommon.js`, `src/backdropsky.js` | Backdrop manager, shared TSL/sky helpers, 0.6 s cross-fade, budget guard, and tier clock. |
| `src/backdrops/` | Eleven procedural backdrop world modules (`off`, `clouds`, `ocean`, `beach`, `lake`, `forest`, `stars`, `dunes`, `impasto`, `blackhole`, `stage`). |
| `src/backdropvideo.js`, `src/videopolicy.js` | Local video file backdrop loader and playback policy. |
| `src/pianopolicy.js` | Piano body models (`grand`, `upright`, `keys`), finish presets, hex colour normalisation, opacity clamping, pure geometry proportions, and budget ceilings. No Three.js import. |
| `src/piano.js` | Procedural 3D piano controller: 88-key assembly, live Grand/Upright/Keys switching, finish/colour updates, hammer bank stepping, live 3-pedal animation, and disposal. |
| `src/piano/` | Procedural piano helpers: WebGPU/TSL wood, felt, and key materials (`materials.js`), key profiles and keybed (`keys.js`), Concert Grand body (`grand.js`), open-front Upright body (`upright.js`), sculpted hammer geometry (`hammers.js`), and escapement hammer physics (`hammerpolicy.js`). |
| `src/bars.js` | The depth-travelling note bars and the pedal lanes. |
| `src/fxpolicy.js` | The key press effects: the effect cycle, the colours, the size scale, the 3D descriptors of a strike and of a bridge, and the strike light. No Three.js import. |
| `src/fx.js` | The effect draw layer: the instanced 3D meshes, the TSL node materials, the key-top glows, the bridges, and the light pool. |
| `src/keylabelspolicy.js` | Key-label policy: the pitch-class names, the active-note selection, the anchor geometry, the colours, and the pool cap. No Three.js import. |
| `src/keylabels.js` | The key-label overlay: the cached glyph textures, the fixed mesh pool, and the visibility toggle. |
| `src/pedals.js` | Pedal parsing, the hold state, and the lane geometry. No Three.js import. |
| `src/hands.js` | The rigged hand models, forearm sleeve, and motion controller. |
| `src/handpolicy.js` | Hand ergonomics: shoulder-anchored wrist yaw, black-key pitch, phrase-level wrist-Z stabilization, damped forearm pronation/supination, and tailored suit sleeve/cuff policy. No Three.js import. |
| `src/handmaterial.js`, `src/handmaterialpolicy.js` | Procedural TSL skin/nail shading and keyboard shadow frustum policy. |
| `src/handprocedural.js` | The primitive fallback hands, built from capsules and boxes. |
| `src/handrig.js` | Rig math: bind-pose calibration, finger pose, and key contact. No Three.js import. |
| `src/audiopolicy.js` | Mastering DSP chain, procedural hall IR synthesis, non-linear velocity curve, 4 velocity layers, register zones, continuous CC64 half-pedaling, and Voice/Room presets. No Tone.js import. |
| `src/samplerbank.js` | Progressive multi-velocity Tone.js sampler bank and register-zone routing. |
| `src/clock.js`, `src/schedule.js` | Audio-clock timebase and 2-second lookahead note scheduler for hidden-tab playback. |
| `src/player.js` | MIDI parsing, sampler bank integration, pedal state, and transport. |
| `src/i18n.js`, `src/i18nui.js` | Six-language UI dictionaries (EN/ZH/JA/KO/FR/DE), locale resolution, and DOM bindings. |
| `src/speed.js` | The speed knob: the mapping from the knob to the tempo, the ends, and the clamp. No DOM import. |
| `src/frames.js` | The two recording shapes and the fit maths. No Three.js import. |
| `src/score.js` | Sheet layout: staff position, key signature, ledger lines, bar lines, and scroll speed. No DOM import. |
| `src/scoreui.js` | The paper: the SVG view, the scroll blocks, and the note highlight. |
| `src/recorder.js` | Canvas and audio capture to WebM. |
| `src/framepreview.js` | The timed frame preview and its scrim. |
| `src/songs.js` | The built-in piece catalog. |
| `src/songsearch.js` | Title and composer matching, ranking, and match ranges. No DOM import. |
| `src/songpicker.js` | The combobox: popup, keyboard, ARIA state, and selection. |
| `src/library.js` | Content hash, record shape, metadata, sort order, and quota test. No DOM import. |
| `src/librarystore.js` | The IndexedDB store for the local library. |
| `src/libraryui.js` | The My MIDI files dialog: rows, rename, and delete. |
| `src/midisources.js` | Licence labels, result shape, file choice, and the search fan-out. No DOM import. |
| `src/sources/internetarchive.js` | The Internet Archive provider: search, metadata, and download. |
| `src/searchui.js` | The Find music dialog: debounce, result rows, and load or save. |
| `worker/index.js` | The Worker entry: the `/api/midi` route, then the assets. |
| `worker/proxy.js` | The download proxy: allowlist, origin check, size cap, cache, and rate limit. |
| `src/main.js` | App wiring and UI events. |

## Tests

```bash
npm test
```

`npm test` runs 32 unit suites and the smoke test. The piano and hammer-policy tests check the pure piano policy, finish presets, colour normalisation, white/black key profiles (including high-angle satin-ebony reflectance), headless Grand, Upright, and Keys-only builds, triangle and draw-call budgets, escapement hammer physics, Grand open-lid/prop-stick and open-front Upright internal string/hammer bounds, procedural TSL materials, note-bar overlay rendering, live model/finish/colour/pedal updates, WGSL material compilation, and idempotent disposal. Additional suites cover the audio DSP chain, procedural hall IR, velocity layers, Voice/Room presets, and half-pedaling (`audio.test.mjs`), fast-passage fingering and Hermite/ballistic hand motion (`fingering.test.mjs`, `motion.test.mjs`, `handpolicy.test.mjs`, `handmaterial.test.mjs`), WebGPU renderer and selective PostFx (`renderer.test.mjs`, `postfx.test.mjs`), 88-key MidiBus (`midibus.test.mjs`), all eleven backdrop worlds (`backdrops.test.mjs`), and six-language i18n parity (`i18n.test.mjs`). The speed test checks the knob mapping: 1.00x at the centre, 0.10x and 2.00x at the ends, a steady step on each half, and the label format. The backdrop test checks the scene table, the horizon rule, the plate's depth and size against the camera's far plane, the sky's horizon share, the wind and the sky's turn, the tier choice per device, the tier step on frame time, the target size, the draw cadence, and the shader structure. The source test checks the licence labels, the result shape, the fan-out timeout, and the partial-failure rule. The proxy test checks the address allowlist, the origin check, the size cap, the rate limit, and the cache. The search test checks filtering, ranking, and the highlight ranges. The library test checks the content hash, the record shape, the sort order, and the quota-error test. The rig test checks the hand calibration, finger proportions, knuckle fan, and key contact against the bind pose in `tests/fixtures/`. The frames test checks the two video shapes and the fit maths. The key-light and chord tests check the key glow and the chord window. The bars test checks the length of a bar against its note, the stop at the next note on the same key, and the drawn instances in the scene. The fingering test checks the hand split against the staff rule, including a left-hand octave that sounds with the right hand. The pedal test checks the three control numbers, the span parsing, and the hold rule of each pedal. The score test checks the staff position of a pitch, the ledger-line rule, the chord grouping, and the bar-line times across a tempo change. It also checks the marks of a key signature, the spelling of a note in its key, and the key that a piece without a signature takes. The page wiring has its own check. It also checks that the speed knob spans a symmetric track and that a drag changes the tempo once, when the drag ends. The page test checks the pan pad, the view presets, and the camera anchor rule. The smoke test checks the key layout, reads the pedal spans of all 21 MIDIs, and runs the fingering engine on all 21 MIDIs. It asserts that no hand span exceeds 19 semitones. It also lays out the score of all 21 MIDIs and asserts that every note stays on the paper. It reads the key signature of every piece and asserts that the marks and the noteheads agree. It reads the bar length of every note and asserts that no bar runs past the next note on its key. All 21 pieces pass.

`node tools/key-report.mjs` holds a second reader for the key signature. It walks the MIDI chunks itself, takes the meta event as a signed byte pair, and pairs the note events from the running status. It then checks the sheet against that read. All 14 pieces that name a key pass.

Regenerate the rig fixtures after changing an asset:

```bash
npm run fixtures
```

## Assets and sources

- MIDI files: `public/midi/`, from the `zz85/midiviz` repository (gh-pages branch).
- Three files exercise every pedal lane: `bach_wtc1_04.mid`, `bach_wtc2_06.mid`, and `tchai_nutcracker.mid`. They came from the same archive, which holds live competition recordings with damper, sostenuto, and soft pedal events.
- `liszt_hr2.mid` comes from the same archive.
- `liszt_hr6.mid` is a MuseScore export of the CC0 score at https://musescore.com/user/76072891/scores/13787758. The file carries one tempo mark and no pedal event.
- `liszt_consolation3.mid` comes from the Mutopia Project, piece 1647, typeset by Ryan Prince under CC BY 3.0.
- `kiss_the_rain.mid` comes from freemidi.org. The archive copy of that piece carries no pedal event, and this copy carries 86 damper spans.
- Piano samples: `public/samples/piano/`, the Salamander grand piano set from tonejs.github.io.
- Hand meshes: `public/hands/`, the `generic-hand` profile of the WebXR Input Profiles, MIT licence, copyright 2019 Amazon. See `docs/hands-assets.md`.
- Key FX art: no file. Every effect draws a procedural 3D mesh and a TSL material, so the app downloads no effect texture. The old sprite sheet set came from bobbyroe's [Simple-Particle-Effects](https://github.com/bobbyroe/Simple-Particle-Effects), MIT licence, and the effects no longer use it.
- The pieces are public-domain compositions. The MIDI renditions and samples belong to their respective authors.

## Limitations

- A few orchestral-reduction MIDIs contain chords wider than two hands can span. The engine stretches the hands to reach them. These chords look extended.
- A MIDI track with no name in its title carries no staff evidence, so its notes split at middle C, chord by chord. A single-track file whose left-hand figure crosses middle C therefore changes hand more often than the score does. A track name such as "Piano left" or "Left hand" removes this limit. A LilyPond staff title counts too: "up" is the right hand and "down" is the left hand.
- The key signature comes from the MIDI file. A piece that changes key without a key-signature event keeps one signature, and the band prints the notes of the new key as accidentals. A note outside the key takes the direction of the key: a lowered note in a key with sharps prints as a sharp on the letter below.
- The rig cannot reach every chord with one curl set. About 11% of chords land more than 5 mm from their keys, and the worst land 56 mm away. The contact solve reports that gap rather than bending the hand further. A fan at the knuckle keeps the palm rigid, so it reaches less far than a metacarpal swing would.
- The rig hand spans about 158 mm, against about 193 mm for an adult hand. All 16 right-hand tenth stretches therefore miss their keys by more than 10 mm.
- The resting thumb dips up to 7 mm below the key top on some pinky-only chords. The wrist cannot rise further without lifting the playing pinky off its key.
- The remote search needs the Worker route for a download. A plain static host serves the search but not the files.
- The Internet Archive metadata is user-contributed. A result may be a poor rendition of the piece its title names.
- The local library depends on browser storage. A private window, or a browser under storage pressure, may remove it.
- Recording uses the browser MediaRecorder API. Output is WebM. Some browsers may record video only if the audio tap is unavailable.
- A phone that locks its screen keeps the audio only while the browser keeps its audio context. Safari may suspend that context anyway. The page declares playback audio through `navigator.audioSession` where the browser supports it, and the result on a locked iPhone needs a device check.
- The recording fit changes the zoom only. It keeps the camera's target and angle, so a passage far from the target pulls the whole keyboard small rather than sliding the view over to it. A following preset (front, side, or close) already slides along the keys, and the fit then needs less of a pull-back.
- The backdrop is a flat plate with a procedural shading, so it reads as ground seen from above and not as a volume. A near-horizontal view shows the horizon as a colour gradient behind the piano. The sky above the horizon is a texture, so the stars scene shows a static star map there while the plate's own stars turn. A fade that starts from the plain stage begins at the floor's average colour, so the piano's shadow is missing for the first few frames of the fade.
- The backdrop was measured on a desktop GPU only, an RTX 3090. After the cinematic pass the frame time added by the backdrop is 0.45 ms for the clouds and under 0.13 ms for the other scenes at the top tier, and it drops with each lower tier. The plate grew to 2000 units with no change in cost, because the shader cost follows the pixels on screen and not the plate's area. The phone tiers follow from the device profile, and the result on a real phone needs a device check.
