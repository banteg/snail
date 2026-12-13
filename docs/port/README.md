# Modern port plan

Status (2026-10-18, v0.4.0): stages 1 and 2 done, stages 3 and 4 running.
The recovered source lives in [`decomp/`](../../decomp/README.md). `port/`
links it into a headless wasm32 program for scripts and oracles, and into a
build you can play in the browser, hosted at
[snail.banteg.xyz](https://snail.banteg.xyz), or natively on macOS: see
[Playing in the browser](#playing-in-the-browser) and
[Playing natively](#playing-natively-macos). The Original profile is checked
against Windows high-score replays and lockstep captures. Ultimate uses the
Android release’s content and rules, checked with the Android oracle.
See [gameplay profiles](#gameplay-profiles).
This page records the decisions and the order of work; update it as stages
land.

## Approach: build the port from the recovered source

The port compiles the matched C++ itself and replaces only the original's own
platform layer. It does not transcribe the game into another language.

The shelved Zig/raylib port (about 58k lines, March–June 2026, removed in
`570772c30`) transcribed gameplay by hand. Its invalidation ledger collected
about 25 invented models that later had to be overturned, such as score-bank
decryption, pose interpolation, and a struct taken for a global. Small errors
cascaded: one +0.27 z error at an attachment exit changed collisions and speed
downstream. Compiling the recovered source avoids this class of failure,
because no second copy of the game logic exists. The ledger and the replay
oracle are readable with `git show 570772c30^:<path>`.

What makes this practical:

- **785 functions** of recovered C++ (about 50k lines) in `decomp/` on 159
  shared headers (about 9k lines) in `decomp/include/`. There is no inline
  assembly. Only 9 scratches declare local compatibility types.
- **646 of 662** port-relevant functions are byte-proven. The remaining 16
  fuzzy-match at 77–100% (`tools/match/STATUS.md`).
- **The engine already has a seam.** Gameplay calls an `RShell` API (files,
  archive, memory, input, sound), a `G0` render facade and `cRSound`/voice/music
  calls, never Direct3D or BASS directly. The Android and iOS builds replaced
  D3D8, DirectInput and BASS with OpenGL ES 1.1 and OpenAL under the same API.
  `port_scope` in `analysis/symbols/gameplay-functions.json` marks it: 586
  `core`, 76 `boundary`, 120 `replaceable-platform`, 3 `third-party`.
- **The loop is already port-friendly.** The original runs fixed 1/60 s updates
  (`cRGame::AI`) separately from rendering, with no interpolation.
  `subgame_rate` is a gameplay speed scalar, not a timestep.

## Decisions

| Area | Choice | Why |
|---|---|---|
| Language | C++ for core and shell | the core is the recovered source; the shell implements C++ boundary types (`cRObject`, `cRViewport`) directly |
| Build | `zig build` (zig cc) | one host cross-compiles Windows, Linux and macOS. Explicit targets, including a 32-bit MSVC-layout target for bring-up |
| Platform | SDL3 | window, HiDPI, event pump, gamepads, timers and paths. We own the main loop, as `game_startup_and_main_loop` did |
| Renderer | the recovered `G0`/`GDX` renderer on an emulated Direct3D 8 subset; presenters on WebGL2 (now) and the SDL3 GPU API | the game's own render code runs unchanged. SDL3 GPU gives one native path to Metal, D3D12 and Vulkan, with explicit pipeline state and no hidden GL state to leak |
| Audio | the recovered `cRBass` on an emulated BASS 2.0 subset; presenters on Web Audio and SDL3_mixer | the game's own sample, music and voice code runs unchanged. Sounds stay the archive's OGG files, decoded by the presenter. SDL3_mixer replaced the planned miniaudio: it already has tagged buses, per-track gain, pan, rate and loops |
| Assets | the original `SnailMail.dat`, read in place | the game's own loaders (X2 meshes, animations, objects, segments, levels) are recovered code. The shell adds only TGA and OGG decoding |

**Why not raylib.** The game brings its own mesh loader, fonts, sprites, UI and
cameras, so raylib's high-level layer would go unused. Its `rlgl` batching
caches GL state behind the renderer; the shelved port hit state leaking into
sibling draws and the glyph atlas showing up as an albedo. By default,
`EndDrawing` also couples the buffer swap, frame wait and input polling, while
the original runs several fixed steps per rendered frame.

**Why no hand-written Metal or D3D12 backends.** The game is a 640x480 D3D8
title that draws a few thousand textured quads per frame. Writing a backend per
API buys nothing. SDL3 GPU gives native Metal on macOS (where OpenGL is
deprecated and frozen at 4.1), D3D12 on Windows and Vulkan on Linux from one
code path. A presenter needs one shader pair (the pixel half of the fixed
function pipeline), and the browser already has one on WebGL2.

## The renderer: an emulated Direct3D 8 device

The recovered renderer talks to Direct3D 8 through a small subset, so the
port emulates that subset and compiles the renderer unchanged: `G0` (camera,
objects, toon edges, sprites, texture refs) and `GDX` (device creation,
buffers, render states, overlays).

| Direct3D 8 use | Subset |
|---|---|
| vertex formats | `XYZ\|DIFFUSE\|TEX1` and `XYZ\|TEX1`; no pre-transformed vertices |
| draws | triangle lists and fans, line lists (toon edges), indexed and not |
| transforms | world, view, projection, texture 0 (`COUNT2`) |
| render states | z test and write, alpha blend and test, cull, linear vertex fog; lighting off |
| texture stage 0 | modulate or select, texture and diffuse arguments; wrap or clamp |
| D3DX | TGA textures from memory or file (colour key), `MatrixTranslation`, `MatrixOrthoLH`, `Vec3Normalize` |

`port/shell/d3d8_device.cpp` keeps the fixed-function state and runs the vertex
stage on the CPU (transforms, texture transform, fog factors). Every draw
reaches a presenter (`render_backend.h`) as clip-space triangles or lines with
a snapshot of the pixel state, still in Direct3D conventions. The WebGL2
presenter (`port/web/renderer.js`) applies texture stage 0, alpha test, fog,
blending, depth and culling, and Direct3D's viewport and pixel centres. The
SDL3 GPU presenter consumes the same draws.

Fog follows what the drivers did, not only the documented formula: vertex fog
takes the magnitude of the eye-space z (on every GPU, per Wine's d3d9
`test_negative_fixedfunction_fog`). The game's view is right-handed, so
everything ahead has negative z; with the signed value the 30-50 unit fog band
never showed. Captures from a modern Windows machine show no fog either, so
they are no reference for it.

## Audio: an emulated BASS 2.0

The game loads BASS at run time: `initialize_bass_audio_backend` extracts
`Bass.dll` from the archive to `tBass.dll`, loads it and binds 23 functions by
name. The shell's `LoadLibraryA` and `GetProcAddress` hand it an emulation
instead (`port/shell/bass_emu.cpp`), so the whole `cRBass` backend and the
voice manager compile unchanged. Samples (`BASS_SampleLoad` with
`max` instances and `OVER_POS` override), sample channels, OGG streams, the
two global volumes, pause and stop are emulated; the presenter
(`audio_backend.h`) decodes the archive's OGG files and plays channels on a
sample or stream bus (Web Audio in `port/web/audio.js`, nothing headless).
The extracted `tBass.dll` is written and deleted as the original did.

## Source layout

The recovered source is organised like crimson's: one file per function in
link-order units, with each scratch's `SOURCE=` pointing into the tree (see
[decomp/README.md](../../decomp/README.md)). Shared headers live in
`decomp/include/`.

```
decomp/
  layout.json            unit membership, link-order evidence and port_scope per function
  game/<Unit>/           Border, Cheat, Completion, … G0, Game, GDX, GL, Golb, Path, SubGame, …
  engine/<Unit>/         BassPlay, Font, … RMaths, RSound, RSprite, … Viewport
    <function>.cpp       one file per recovered function
  include/               shared recovered headers
port/
  build.zig              compiles sources.txt with cflags.txt, plus shell/ and generated/
  sources.txt            the recovered files the port compiles (`snail port sources --write`)
  patches/               diffs against decomp/ (divergences.md#patches)
  replaced.txt           boundary functions the shell reimplements
  portable.txt           platform functions whose recovered bodies are portable C
  compat/                POSIX stand-ins for MSVC CRT headers (direct.h, io.h)
  shell/                 the only new hand-written runtime code
    main.cpp             replaces game_startup_and_main_loop and the window procedure
    files.cpp            archive start-up and _findfirst over the file system
    input_script.cpp     scripted input for headless runs
    runtime.cpp          MSVC rand, debug output, C++-linkage CRT names
    abi_shims.cpp        calls whose recovered caller and callee disagree on a signature
    game_session.cpp     the startup and loop steps both programs share
    input_state.cpp      live keys, pointer and buttons, read by the recovered polling code
    d3d8_device.cpp      the emulated Direct3D 8 device; d3dx_*.cpp for D3DX
    backend_*.cpp        presenters: null (headless) and web (WebGL2 and Web Audio imports)
    main.cpp, web_main.cpp  the headless and browser entry points
    bass_emu.cpp         the emulated BASS 2.0 library the recovered audio code binds
  web/                   the browser page: WASI, WebGL2 and Web Audio presenters, input
  native/                the native host for snail-web.wasm via wasm2c: WASI, SDL3 GPU, SDL3_mixer
  scripts/               input scripts for headless runs
  generated/             local, never committed (holds the original's data bytes)
    image_data.s         the exe's .rdata and .data, with names and relocations
    link_aliases.s       forwarders from stand-in call names to recovered definitions
    patched/             the copies of decomp/ and the headers the port compiles, patches applied
tools/match/scratches/   matching configs, NOTES and experiments; SOURCE= points into decomp/
```

Units follow the alphabetical Windows link order in
`analysis/ownership/windows-link-order.json`. Game objects run from `Border.o`
to `Voice.o`, followed by the engine library from `BassPlay.o` to
`Viewport.o`, then d3dx8.lib's `d3dxmath.obj`. Note that `RObject` and `RShell` link within the game sequence. Name candidates
(`G0`, `GDX`, `GetDXVer`, `Joystick`) and functions placed without a mobile label carry their evidence in `layout.json`. Matching keeps working per function: the
matcher compiles the file `SOURCE=` names, so `decomp/` becomes the single
source of truth for both matching and the port.

Which functions the port compiles:

- `core`: always, unchanged.
- `boundary`: compiled, except the functions in `port/replaced.txt`, which
  the shell reimplements (now only `set_fullscreen_mode`). Direct3D 8 and
  DirectInput calls reach the shell's emulated devices; BASS calls reach the
  silent audio backend.
- `replaceable-platform` and `third-party`: compiled only when listed in
  `port/portable.txt`, because the recovered body is portable against the
  shell's devices (the tracked allocator, archive reader, error reporting,
  keyboard polling, the Direct3D renderer and D3DX matrix helpers).

## Correctness rules

- **No invented models.** If behaviour is unknown, match the function first.
  The port never carries its own guess at gameplay.
- **Core code changes only through the matcher.** A change must still match.
  The port changes what it compiles only in a patch (`port/patches/`) or, for
  x86 ABI and x87 leniency, behind a `SNAIL_PORT` guard; both are listed in
  the divergence ledger ([divergences.md](divergences.md)).
- **Exact `rand`.** Track generation reseeds with `RandSeed(runtime_build_seed)`,
  so the port implements the MSVC `rand` LCG exactly, and Original's `RAND`
  and `SRAND` draw from it. In Ultimate they draw from Android's
  `RandTable.bin` instead, through an index that `RandSeed` sets to
  `seed % 8191`. That file holds the LCG's first 8191 values from seed 1,
  which `RMathInit` copies into `g_math_random_table` before anything else
  draws. `gRMathRand2` and the sine tables are recovered code and come along
  unchanged.
- **Float sums in the binary's order.** VC6 reassociates float additions; clang
  evaluates the source exactly. When a matched function's float sum is
  written in another order than the object computes it, rewrite it in the
  object's order (the VC6 object stays byte-identical) so the port rounds the
  same. The session oracle finds these.
- **Floats.** The original's x87 runs at 24-bit precision once Direct3D 8
  creates its device (control word 0x7f, from the lockstep capture), so
  float arithmetic in registers rounds like the port's float32. Code that
  runs before that (`RMathInit`) ran at 53-bit precision; where VC6 keeps
  such a value in a register, the port declares it `double` under
  `SNAIL_PORT`. Any tick-level divergence is measured by the oracles, not
  assumed away.
- **PORT(verified)** means checked against native behaviour: multi-frame
  screenshot comparisons and oracle runs, not a single good frame.

## Oracles

- **Function level:** the existing native harnesses
  (`tools/match/compare_loaders_native.py` and the other `compare_*_native.py`)
  run recovered code against relocated original code.
- **Simulation level: the replay oracle.** `uv run snail port oracle` replays
  the high-score runs the original Windows game recorded
  (`tests/fixtures/replays`, 20 postal and challenge runs) in the headless
  port and compares the snail's z with the recording, tick by tick. A
  recording stores each tick's lateral position and input flags, which
  playback feeds back in, and the z the original's physics produced, which
  playback leaves to the port's simulation. The oracle flags nonfinite
  positions and differences greater than the recording's 1/32 quantum. The replay
  starts through the High Scores screen's Replay handler (the shipped game
  hides those buttons but keeps the handler), and playback runs to the run's
  end marker. Manual quit can append an empty marker after the final motion
  sample. The oracle checks the return to High Scores at that cursor and
  still compares the position on any marker that contains motion.
  All 20 Windows replays match, 57,817 ticks, every one
  within 0.0007 of the original. Next: more of the state per tick (lateral
  x, speed, score) and per-tick captures from the original through Frida
  (`tools/frida/`, `docs/re/frida-runtime-trace.md`) for what replays don't
  record.
- **Simulation level: the session oracle.** The lockstep capture
  ([docs/re/frida-lockstep-capture.md](../re/frida-lockstep-capture.md))
  records whole sessions of the original: the startup warmup, the input
  state before every tick, the render cadence, a snapshot after every tick,
  and frames. `uv run snail port lockstep <session dirs>` replays each in the
  headless port from the same save files and compares every tick. Results on
  the first five sessions (2026-10-08: menus, tutorial, postal, time trial,
  challenge with high-score entries; 43,050 ticks):
  - the RNG state after the startup warmup matches in every session;
  - every integer field (front-end and subgame state, level mode, score,
    lives, shooting tier, both RNG states, `cRGame::AI`'s result) matches on
    every tick;
  - floats drift by single-precision ULPs once the snail follows a path:
    at most 0.0005 in z after 9,600 ticks, without reaching any integer
    state.

  Every source of drift is now pinned:
  - **Trig tables (fixed):** the lockstep capture's `fpu` rows show the x87
    at 24-bit precision (control word 0x7f) from Direct3D 8's device
    creation on, which makes in-register float arithmetic round like the
    port's float32. `RMathInit` runs earlier, at the C runtime's default
    53-bit precision, and VC6 keeps each table angle in a register without
    rounding it to float, so the `Sin`/`Cos` tables were built from double
    angles: more than half of the 8,192 entries differ from float-angle
    tables by a ULP. Path orientation looks them up (`tMatrix::Interpolate`,
    the template builders), which is where the y drift came from. A
    `SNAIL_PORT` guard declares the angle `double` for the port
    ([divergences.md](divergences.md)); the VC6 object is unchanged.
  - **Float sum order (fixed):** VC6 reassociates float sums (no `/Op`).
    `base_position.z = p * dir.z + transform.z + anchor.z` compiles to
    `(p * dir.z + anchor.z) + transform.z`; written in that order, clang
    rounds the same and the VC6 object stays byte-identical. See
    [Correctness rules](#correctness-rules).
  - **Denormal stores (fixed):** an x87 register has a wider exponent
    range, so a float product that underflows is rounded to 24 bits first
    and to a denormal on store; wasm rounds once. The snail's lateral
    velocity decays into denormals when nothing steers it. At the two decay
    sites a `SNAIL_PORT` guard stores through `x87_store_float`
    (`decomp/include/x87_store.h`), which rounds twice the same way.

  With these fixes, all 10 captured sessions match the original bit for bit
  on every tick and field (56,977 ticks).
- **Render level:** `snail-native --frames N --screenshot` captures any frame
  deterministically; `snail screenshots compare` compares against original
  captures. A lockstep session's captured frames can be rendered by the port
  at the same tick: `snail port lockstep <session> --stage DIR` lays out the
  archive, the session's start files and `session.tape`, and `snail-native
  --no-hidpi --tape T --screenshot FILE DIR` replays T ticks with the recorded
  cadence and saves the last frame, where T is the frame row's `after`. The
  first such comparison found the wall2 turrets (the pillar meshes) missing:
  `cRBod::ApplyPos` calls `tVector::operator*` through a view that returns
  the hidden result pointer, and the generated forwarder passed `this` where
  wasm expects the result slot, zeroing every pillar vertex. A hand-written
  shim (`shell/abi_shims.cpp`) bridges it, and `snail port link` no longer
  forwards what the shims define.
- **The Ultimate profile: the Android oracle.** The oracles above check
  Original. For Ultimate, `snail android trace` runs the Android release's
  own `libsnailmail.so` (armeabi-v7a, symbols intact) headless under Unicorn
  (`src/snail/android_emu.py`, `src/snail/android_game.py`). The library
  loads at 0x10000, so its addresses are the Ghidra exports'. Its imports are
  Python stubs: libc, the host's libm, and GL ES calls that draw nothing.
  The Java side is replaced at the `JAVA*` bridge: the game reads `asm.mp3`
  and the APK's assets, writes saves to a sandbox, leaves images undecoded,
  records sounds by sample name, and reads a virtual clock that `appRender`
  steps one 16,666 us tick per frame. It boots in about a second and plays
  at roughly 9x real time. Touches go straight into `cRMouse`, in the
  640x480 frame the widgets use, so a script presses buttons by their text:

  ```
  uv run snail android trace --press Play --press Tutorial
  uv run snail android trace --tutorial-done --sliders 50,0.5,50 --seed 28745 \
    --press Play --press "Challenge Mode" --press Play --segments
  ```

  Each level build prints its rows, finish row, listed segments, the seed
  `BuildLevel` passed to `RandSeed`, and every `RAND`/`SRAND` draw up to the
  end of `cRSubGame::StartLevel`, counted by tag. `--segments` lists each
  laid piece's rows and mirror flag. `--seed` selects the same build in both engines.
  - the tutorial, and route I in Time Trial and postal, match Android row
    for row and draw for draw;
  - Challenge 0 showed that Android lays a random course's finish in pieces
    sized by the picks past the finish line; with
    `port/patches/22-challenge-finish.patch`, Ultimate matches its 147 draws
    and 72 pieces.
  - At 40% difficulty and speed, Challenge seed 318 finishes at row 1,739.
    Android divides each percentage by 100 before choosing the course length.

  The oracle does not draw, play audio, steer, or replay recorded Android
  sessions, and its libm is the host's.
  `tests/test_android_game.py` skips without the unpacked APK under
  `artifacts/android/unpacked/`.

## Playing in the browser

```
uv run snail port link && uv run snail port data
cd port && zig build
uv run snail port serve
```

Then open http://127.0.0.1:8017/. `snail-web.wasm` is the same program as the
headless one, built as a WASI reactor: the page loads `SnailMail.dat` from
`artifacts/bin/` into an in-memory file system (the server sends it gzipped
with its XOR obfuscation removed, 7.1 MB instead of 27.4 MB, and the page
restores the original bytes), forwards keys (as DirectInput
scan codes), pointer, buttons and wheel, and calls the game once per animation
frame with the elapsed time. The loop keeps the original's timing: whole 1/60 s
steps from an accumulator capped at 25 steps, then one rendered frame. While
it loads, the page shows the game's own loading screen (`Sprites/Loading.tga`
with `LoadingBarOn.tga` filled as `cRLoadingBar` fills it, both served from the
archive as AVIF, about 16 KB together); when the game has started it waits for
a click or key press, which unlocks sound (browsers require a gesture) without
reaching the game, so the intro plays from its start.
Files the game writes (`SnailMail.cfg` with progress and options, the
`ScoreA/B/C.dat` tables) persist in the browser's IndexedDB. Losing focus or
hiding the tab follows the profile's window rules: Ultimate opens the in-game
pause menu on any focus loss or tab hide and pauses sound when the tab is
hidden; Original opens the pause menu when the tab is hidden or fullscreen
loses focus, freezes AI in place when a windowed game loses focus, and pauses
sound on either. The game wrote its score tables only when quitting, so the
page also runs those saves when it is hidden or closed. `?reset` clears them,
and `?mute` silences the game until `?mute=0` (the page remembers either).
`?warmup=N` fixes Original's random warmup for a repeatable start; Ultimate,
like Android, makes no warmup draws.

### Gameplay profiles

The port plays one of two profiles, chosen at startup: the gear menu's
Gameplay buttons or `?profile=original|ultimate` in the browser (switching
reloads the page), `--profile original|ultimate` natively and headless. The
profile decides content, rules and saves together, so PC and mobile never mix
in one game.

- **Ultimate** (the default in the browser and natively): the latest content,
  backported from the Android release (#28): all mobile courses and segments,
  mobile rules and capacities, Pro-Challenge, separate saves, and the
  gameplay and presentation fixes in [Original bugs](original-bugs.md). It needs
  `SnailMailExtras.dat` and won't start without it.
- **Original** (the default headless, since both oracles check it): the 2004 PC
  release as shipped, its bugs included. Every Ultimate hook
  (`port/wrapped.txt`) delegates to the recovered function unchanged.

`uv run snail port extras` builds `artifacts/bin/SnailMailExtras.dat`
from the extracted Android assets and iPhone 1.9 HD surface atlases. The latter
provide native 256×256 `Track4`–`6.tga` and `Slide4`–`6.tga` tiles, matching the
PC textures' resolution; set 4 is colour-matched to Android's red palette.
The default iPhone source is
`artifacts/asset-scout/src/ios19/Payload/iSM103010_1.app` (`--ios-root` overrides it).
It also converts the Pro backgrounds (`SpacePro`, `SpacePro2`, `StarmapProbg`,
`SplashPro_A`/`_B`) and `Galaxy/*Pro.tga` overlays to PC TGA conventions, and
packs `Sprites/FringeColours.tga`, the Android `Objects/World00/Worm.tga`
tunnel texture, `Objects/TrampRing/`, `Galaxy/_GalaxyPro.txt`,
`Intro/Credits.txt` (the mobile staff and a 45 s crawl instead of 35 s),
`X/_Animation.txt` (the falling snail swings between its two poses every
second instead of curling once over six), all 65 mobile level files and all
176 segment definitions, including shared names whose layouts changed, and
the ramp sound `upramp.ogg` from the APK's loose assets as `sfx2/UpRamp.ogg`.
The combined catalog loads before any levels are parsed. Original uses only the
PC archive and catalog. The mobile
tutorial course keeps its own speed, segments and timing, but each line shows
the PC text for the voice clip it plays: the port plays the PC clips, which
say to steer with the mouse and hold its button to shoot, where the mobile
text says tilt and touch.

Both Pro skies retain their source 512×512 pixels. See
[asset upgrades](asset-upgrades.md) for source hashes, palette conversion,
and the other mobile textures checked for possible upgrades.

The narrow hooks (`port/wrapped.txt`, `port/shell/extras.cpp`,
`port/shell/extras_paths.cpp`, `port/shell/extras_pro.cpp`) select the mobile
level data, seven track sets, new path templates, mobile CAGE2/TWISTER2
geometry, trampoline effects and moving weapon rings. As on Android, every
course but Challenge (postal, Time Trial, Pro and the tutorial) lays the
four-row Padding segment before each segment its level lists, so
ArcadePro010, the longest, builds 3,407 rows rather than 3,231. The front end follows
Android: **Play** opens the New Game menu, which lists Postal Adventure,
**Pro-Challenge**, Time Trial and Challenge Mode, and route cards lead with the
level's numeral ("XVI: Planoribis rubrum"). Pro-Challenge opens the ten-level
Pro galaxy (Limax maximus and Ariolimax columbianus) on Android's Pro star map,
which has both galaxies painted in, and finishing it shows Android's Pro ending.
Mobile acceleration and power-up pacing apply in every game mode;
Original delegates to the PC rules. Patches at the native sites add the
other Android rules (divergences.md#patches): a new Pro-Challenge game starts
with 8 lives instead of 3, parcels are collected within 1.73 of the snail
instead of 1.24, `Random:` courses (Challenge) lay the four-row Padding
segment between each pair of random segments and lay their finish in pieces
as long as the random picks that carry on past the finish line, drawing those
picks and mirror flips as Android does, and only `Track: r` picks a
random space backdrop and fringe colour, so Pro 1-5 (`Track: 5`, a mobile
track set) keep their SpacePro sky. A path without a heading keeps
its own roll, so turnovers roll the camera, and the snail can leave a path
sideways while the jetpack is on. S-bends lift the camera linearly, to 0.55 of
the snail's height at the top, and off a lift path the lift eases out by 0.98 a
tick instead of dropping to 0. The shell's `j_rand` and
`RandSeed` make `RAND` and `SRAND` step Android's index through
`RandTable.bin`, and Ultimate makes no startup warmup draws, as Android's
`AppInit` makes none. Under `snail android trace` the tutorial, route I in
Time Trial and postal, and Challenge 0 build row for row and draw for draw as
on Android. A separate seeded check of all 50 Postal and 10 Pro routes
matched tile IDs, row flags, segment boundaries, finish rows and the next
random draw. Sixteen slugs can be alive at
once instead of 8, which the mobile Barrage and SlugLine formations need. The
active track window reaches two rows further: objects spawn 40 rows ahead
of the snail instead of 38, and the finish banner and shots reach 48 rows
ahead instead of 46. Each salt crystal fades in over those 48 rows.
Near the finish line the window's
trailing edge keeps following the snail instead of stopping 30 rows before
the line, and rows are scanned up to 40 past it instead of 20. A WALL2 cell
stops a shot only between heights -1 and 7. Ultimate also plays Android's
sound cues: the damage warning plays postalloop every 72 ticks, where the
PC restarts it at each 26-tick blink, and lets the last one run out instead
of cutting it off; invincibility starts silently; and the mobile ramp sound,
appended to the PC sound bank, plays on ramps and at the SuperTramp launch. A
ramp plays it only once the snail is more than a row past the last ramp that
did. Android never resets that mark, so after a long level the next level's
ramps stay silent until the snail passes it. Gameplay skies zoom with distance
and inside the WORM tunnel. Distortion animates the UVs across a fixed grid.
Pro uses the full converted image and retains its orientation for either value
of the level's flip flag, as in the Android renderer.

Patches also carry Android's rules on the track and at the finish:

- a health pickup scores 250 points, which count toward the extra life every
  50,000;
- the ring counter, which keeps the power-up voice playing and default ramp
  rings close together, stops at 8 rings instead of 10;
- a default ramp ring turns slow on a single roll, 7% of the time; the PC
  rolls again for every ring and, in Time Trial, turns about half of them
  slow;
- a wall turret fires with a chance of 4 − 3.5 × (1 − s) percent per tick,
  s being the level's salt frequency (`Salt:` / 100), where the PC fires at
  4 percent; most mobile courses set `Salt:10` or `Salt:20` (0.85 and 1.2
  percent);
- a segment's message (the tutorial's lines) starts 10 rows before its
  segment and clears the tip still showing;
- the replay cursor and sample count hold while the delivery summary waits
  for a click, so an idle summary never reaches Time's Up;
- skipping the delivery tally keeps the level bonus's extra life, a PC bug
  Android fixed ([Original bugs](original-bugs.md)).
- mid-air re-entry onto a path piece (HALFPIPE, ramps, loop exits) tests a
  gravity-adjusted swept segment against each sample's plane and XZ quad of
  half-width `width_cells / 2`, seeding progress and height from the pre-move
  position.

The front end follows Android's rules too. The typed cheats NEWTON (no score
records) and AUTUMN (no falling) do nothing. A last high-score name of
"Fluctuosa", in any case, opens all 50 postal and all 10 Pro routes. Ending a
Challenge or Time Trial run from the pause menu records no score. High Scores
cycles Postal, Challenge and Pro and reopens on the table last shown, also
after a Pro name entry and a restart; Challenge replays fade out before they
start, and all replays show Android's bottom-left caption, fade out when
dismissed, and leave 2 s after the delivery summary appears. A Time Trial
finish shows the continue prompt and, on a new best time
for the route, a blinking "NEW FASTEST TIME!" with the Perfect jingle.

Mobile campaign progress and scores use `SnailMailMobile.cfg` and
`ScoreMobileA/B/C-v5.dat`. A score table keeps each run's replay, which plays
back only on the courses and rules it was recorded under, so the table names
carry a version (`kUltimateScoreVersion` in `port/shell/extras.cpp`): a rule
change that would make stored replays drift bumps it, removes older Ultimate
score files, and starts fresh tables, while progress keeps its file. Version 2
began with the profile audit's rules (v0.4.0), and version 3 introduced
Android's swept path re-entry. Version 4 uses the mobile course arithmetic,
trigonometry and random draws, and records each fired shot in replay bit 0x40.
Version 5 starts fresh score tables for the corrected courses, parcel
placement, combat, pickup collisions and Time Trial finish times.
The first mobile launch copies the volumes and display
settings (fullscreen, render flags, display mode) from the PC config. The rest,
from campaign progress and the tutorial to the Challenge sliders and the
high-score name, starts at the defaults, which Android's match.
Pro keeps `SnailMailPro.cfg` and `ScorePro-v5.dat`. The Pro galaxy, progress and
scores stand in for the postal ones only during a Pro game and a replay from
the Pro High Scores, so the main menu and the Postal table always show postal
records. A Pro record replays on its Pro course; Android clears its Pro flag on
every replay launch (`cRHighScore::AI`), so it replays Pro records on the
postal courses. Switching to Original reloads the PC campaign and scores
without rewriting them.

Android differences Ultimate leaves out: tilt and touch steering, with their
camera roll (Tilt Mode), frustum shift (Touch Mode) and Touch Mode tutorial
line (`tut1b`); the touch-only menus and controls (the Tilt/Touch option in
place of Fullscreen, touch prompts, tap-to-dismiss Help, and the on-screen name
keypad and pause button); the galaxy step buttons (`<< < > >>`), 24-unit star
pick radius and no click-away card close; the camera's wider field of view (120
where the PC has 110); the slug hit's 300 ms vibration and its render-only
flattening of Android's track mesh (`cRWorld`) during the death cut-scene;
resuming a postal or Pro game, which Android saves when such a run is ended
from the pause menu (Ultimate records its score, as the PC does); the Options
screen's version label, in full for Fluctuosa; OpenFeint (35 achievements, 56
leaderboards, lifetime parcel and slug counters, and the main menu's OpenFeint
logo in place of Exit); the phone menu and help frames, the publisher loading
splashes, and the repacked 256×256 font with its wider metrics; and overlapping
voice lines (both mobile backends dropped BASS's active-sample check).
Both hands of the WORM, the SuperTramp warning stripes and the surface
materials on 18 track pieces were checked against the shipped Android meshes.
The slug voice lines play in both profiles: the PC's
`cRSlugVoiceManager` has Android's constants, call sites and clips.

Ultimate selects the mobile 3,500-row build limit; Original retains the PC
3,100-row limit. Port builds reserve 3,600 runtime rows, including the tail
margin, and 16 slug slots, of which Original fills the PC's 8. Matching
Windows builds retain the original layout.

### Comfort settings

Independent of the profile, the gear's Comfort options change only how the
game is shown and controlled. All except **See further ahead** start enabled
in a new browser. The browser remembers each choice across profiles.

- **Sharp rendering:** the presenter draws at the canvas's size in device
  pixels instead of 640x480. Viewports scale, while the half-pixel offset stays
  half an original pixel, so every draw lands where it did, only finer. The
  toon outlines are Direct3D lines, one pixel wide; GPUs draw lines one device
  pixel wide, so above 640x480 each line is drawn as a screen-facing quad one
  original pixel wide, and the outlines keep their weight.
- **Fullscreen:** the game's own Fullscreen option (`set_fullscreen_mode`, which
  the shell replaces) puts the page in fullscreen. Browsers allow that only
  after a gesture, so a saved fullscreen setting waits for the click that
  starts the game. Leaving fullscreen through the browser turns the option off,
  so the Options menu stays truthful. In fullscreen, Escape still reaches the
  game where the browser supports keyboard lock; holding it leaves fullscreen.
- **Trap the mouse:** a click locks the pointer to the game (pointer lock), and
  its motion moves the game's cursor at the speed it had. Escape lets it go
  and still reaches the game: browsers keep the Escape that releases a lock
  from the page, so a release the page did not ask for is passed on as an
  Escape press, and the in-game menu opens.
  The original trapped the pointer only by taking over the display in
  fullscreen.
- **See further ahead** extends the player camera's far plane from 52 to 78
  units (1.5×). Fixed track geometry keeps the usual fog through depth 40
  and fades out by 75. The renderer draws existing track meshes and fixed
  structures such as pillars until the game takes over drawing them.
  The row scan, collision and random draws stay on their usual schedule.
  Pickups and hazards can still pop into view on the distant track. The
  option also prevents background stars from obscuring the road in Original.

### Hosting

https://snail.banteg.xyz serves the same page as static files from Cloudflare
(a Worker with static assets, [`port/wrangler.jsonc`](../../port/wrangler.jsonc)):

```
uv run snail port pack
wrangler deploy -c port/wrangler.jsonc
```

`pack` writes `artifacts/web/`: the page, a stripped `ReleaseFast` build of
`snail-web.wasm` (4.1 MB, about 0.2 MB as sent compressed; the DWARF is 7 MB of
the development build), the packed archive and the loading screen images.
Release builds use the same [replay and lockstep checks](#oracles) as development builds.
The deploy also points the custom domain at the Worker and provisions its
certificate.

#### Deploying from GitHub Actions

Run **Actions → Deploy snail.banteg.xyz → Run workflow** from `master`.
Choose `master` or a version tag (`v0.3.0` and later). Keep **dry_run** checked
to build, test and download a complete site without changing production;
uncheck it to deploy. There is no automatic deployment on pushes or tags.

The workflow requires successful master CI for the selected commit, compiles
the recovered source with Zig 0.17.0, runs the port tests and replay oracle,
and includes both the original archive and the mobile extras pack. It uploads
the prepared site as the `snail-site` Actions artifact. Production deploys use
that artifact and run one at a time. Afterwards every live file is checked
against its prepared SHA-256. `/build.json` records the source commit, version,
selected ref and asset bundle identity.

Set these in the repository's **Settings → Secrets and variables → Actions**:

- Secret `CLOUDFLARE_API_TOKEN`: a scoped Cloudflare Workers deployment token
  for the account hosting `snail.banteg.xyz`. Follow
  [Cloudflare's GitHub Actions setup](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/).
- Variable `CLOUDFLARE_ACCOUNT_ID`: that Cloudflare account's ID.

Dry runs need neither credential. Production uses the `production` GitHub
environment, where deployment protection rules can be configured separately.

The untracked game archives come from the attachment pinned in the selected
revision’s [`port/deploy-assets.json`](../../port/deploy-assets.json).
The v0.3.0 tag predates this file and uses its original v1 bundle. The downloader
checks the bundle and both archives before writing any file; game binaries
remain outside Git. To publish an updated bundle after changing mobile assets:

```sh
uv run snail port extras
uv run tools/port/deploy.py package-assets \
  --out /tmp/snail-port-assets-v2.tar.gz \
  --url 'https://github.com/banteg/snail/releases/download/<tag>/snail-port-assets-v2.tar.gz'
gh release upload '<tag>' /tmp/snail-port-assets-v2.tar.gz
```

Commit the updated manifest with the asset change, using a new attachment name
so prior versions retain their original bundle.

## Playing natively (macOS)

```
brew install sdl3 sdl3_mixer wabt
cd port && zig build native -Doptimize=ReleaseFast
zig-out/bin/snail-native [--mute] <directory with SnailMail.dat and SnailMailExtras.dat>
```

Native builds can't compile the game for 64-bit yet (stage 5), so the native
host runs the same 32-bit `snail-web.wasm`: wasm2c translates it to C, and
`port/native/` implements its imports in an SDL3 window. WASI maps to the real
file system (the data directory is the root, paths match case-insensitively),
so saves land beside `SnailMail.dat` as they did on Windows. The presenters
are SDL3 GPU (Metal shaders for now; other platforms need SPIR-V or DXIL
versions of the same two shaders) and SDL3_mixer. The window scales the
640x480 frame with letterboxing. `--frames N --screenshot FILE` runs N fixed
frames in a hidden window and saves the last one; runs with the same
`--warmup` give byte-identical frames.

The native host plays the Ultimate profile by default (`--profile original`
for the PC release; `--tape` defaults to Original, the profile its recordings
come from). Use `--long-view` to see further ahead. The other comfort
settings are on by default: rendering at the
window's pixel resolution, the game's Fullscreen option making the window
fullscreen (the window's own controls turn the option off and on), a click
trapping the pointer (Escape in a window, or leaving it, frees it), and window
focus or minimize following the profile's pause, freeze and sound rules.
`--no-hidpi`, `--no-fullscreen` and `--no-trap-mouse` switch them off one by
one; compare screenshots with the original's at 640x480 with
`--profile original --no-hidpi`.

## Building the headless port

```
uv run snail port link && uv run snail port data
cd port && zig build
cd <dir with SnailMail.dat>
node <repo>/port/shell/run.mjs <repo>/port/zig-out/bin/snail.wasm --keys <repo>/port/scripts/tutorial.keys --trace
```

The headless loop is `game_startup_and_main_loop` at a fixed 1/60 s per tick:
poll input, run `cRGame::AI`, then render the scene through the emulated
device, with a presenter that shows nothing. Options:

- `--keys SCRIPT` replays keys, mouse buttons and pointer positions
  (`shell/input_script.cpp` documents the format; `port/scripts/` has
  examples). Keys go through the recovered `update_keyboard_input` via a
  DirectInput device; the mouse is a 640x480 window at the screen origin.
- `--trace` prints front-end state changes and, whenever the screen changes,
  each visible widget with its rectangle and text, which is what a script
  needs to click it.
- `--warmup N` sets the random draws before construction. The original made
  `timeGetTime() % 1000` of them; the port defaults to none, so runs repeat
  exactly.
- `--ticks N` runs that many ticks (default: until the script ends, or 600).
- `--long-view` exercises the optional 1.5× track view in either profile.

`port/scripts/tutorial.keys` goes through the main menu into the tutorial and
plays it. A fresh profile unlocks only the tutorial, as in the original.

When the program traps, pipe the stack trace through `uv run snail port
symbolize`, which adds the recovered `file:line` to every wasm frame from the
build's DWARF line table.

The target is `wasm32-wasi`, run under Node's WASI. It has the MSVC x86 data
layout the size asserts expect (4-byte pointers, 8-byte-aligned `double`, no
`long double` in the source) without a Windows runtime, and it runs anywhere.
Until stage 5, native builds run this same 32-bit program through wasm2c (see
[Playing natively](#playing-natively-macos)).

Wasm is strict where x86 was lenient, and that strictness is the useful part:
every call must agree with its definition's signature, at link time and in
indirect calls at run time. The build surfaced every recovered declaration that
disagreed with its definition; most were fixed in the source (all still match),
and the rest are listed in [divergences.md](divergences.md).

Memory accesses are strict too. x86 addressing wraps at 32 bits, so a matched
shape such as `p[(int_offset - size_t_offset) / sizeof(int)]` reaches `p[-2]`
through an unsigned index near 2^30. Wasm folds the constant into a load offset
that does not wrap, and traps. The fix is to keep that arithmetic signed in the
source; the VC6 output stays byte-identical, so the match is unchanged.

**Data comes from the original image.** Recovered code declares its globals,
strings, tables and vtables `extern`. `snail port data` emits the exe's
`.rdata` and `.data` as one contiguous block per section, with every known name
as a weak label at its original offset and every pointer as a relocation:

- a pointer to a recovered function becomes a function-table entry with the
  exact signature its compiled object defines;
- a word that reads as text counts as a pointer only if its target starts a
  string in initialized data (string tables do; `"txt\0"` reads as `0x747874`);
- callback slots whose recovered target has another signature get a generated
  adapter that passes `this` and drops the result;
- pointers into library code the port does not compile become zero, listed in
  `generated/image_data.json`.

The zero-filled tail of `.data` stays in the same section as the initialized
bytes. Arrays such as `g_animation_directory` run across that boundary, and a
separate `.bss` section is placed after libc's own state, which the game then
overwrote.

**Link names.** Matching compares call targets by address, so recovered code
sometimes calls a function under a stand-in owner (`RuntimeSlot::…`) or one of
several identical-code-folded owners. `snail port link` compiles every source,
resolves each undefined call through the function manifest, and emits a
forwarder when the signatures are compatible; `generated/link_report.json`
lists the rest for the shell.

**Compiler flags** (`cflags.txt`): `-fno-strict-return`, because matched
functions that fall off the end of a non-void body (VC6 returned `eax`) would
trap; sanitizers and the stack protector off, as the original had neither.

## Stages

1. **Organise the source.** Done: `decomp/` holds all 785 functions in 51
   link-order units, every scratch points at its file with `SOURCE=`, and every
   match is unchanged. Left over: fold the remaining scratch-local compatibility
   types (such as `SubgoldyFloorSamplerCallView`) into shared headers; meanwhile
   `port/shell/abi_shims.cpp` bridges the calls made through them.
2. **Headless link.** Done: 682 recovered files compile unchanged and link
   with the shell. The program constructs the 19.8 MB `cRGame`, loads every
   asset from `SnailMail.dat`, and a key script plays through the intro, main
   menu and new-game menu into the tutorial: level generation, render caches
   and gameplay with its prompts, deaths and restarts. Randomised 20,000-tick
   scripts through gameplay and the exit prompt run without a trap, and runs
   repeat exactly. See
   [Building the headless port](#building-the-headless-port).
3. **Oracles.** Running: the replay oracle passes on every recorded run, and
   the session oracle replays all 10 captured sessions of the original bit
   for bit (see [Oracles](#oracles)). Left: comparing the captured frames
   with the port's renders, and longer sessions. Fix divergences in the
   matcher, never only in the port.
4. **Shell.** Running: the recovered renderer draws through the emulated
   Direct3D 8 device and the recovered audio code through an emulated BASS
   2.0, and the browser build plays from the intro through the menus into
   gameplay with keyboard, mouse and sound, and saves persist; it is hosted at
   snail.banteg.xyz (see [Hosting](#hosting)). The native host runs the same
   build in an SDL3 window on macOS (SDL3 GPU, SDL3_mixer).
   Left: SPIR-V and DXIL shaders for Linux and Windows, and screenshot
   comparisons against the original.
5. **64-bit and platforms.** Turn absolute size asserts into field-offset
   checks and remove the byte-stride casts that assume 4-byte pointers (about a
   dozen scratches, mostly path builders). Then ship macOS arm64, Windows x64
   and Linux.
6. **Modern options.** Resolution, widescreen and frame interpolation live only
   in `shell/`, behind flags. They never change core behaviour.

Matching the remaining 16 partials continues in parallel. The port can include
them now, but `update_subgoldy`, `update_golb_ai` and
`update_track_attachment_follow_state` are where a wrong reading cascades, so
oracle divergences there are checked against their NOTES first.
