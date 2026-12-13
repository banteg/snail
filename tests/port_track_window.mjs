// Probe the active track window in each profile on Pro 1, whose first
// segment the test turns into a plain platform.
import { LAYOUT, openMobileGame } from './port_mobile_runtime.mjs';
import assert from 'node:assert/strict';

// Count fogged geometry that survives clipping beyond the old far plane.
async function viewProbe() {
  let memory, far = 0, vertices = 0;
  const game = await openMobileGame(process.argv[2], {
    ready(e) { memory = e.memory; },
    draw(primitive, pointer, count, state) {
      if (!new Int32Array(memory.buffer, state, 28)[20]) return; // RenderState.fog
      vertices += count;
      const v = new Float32Array(memory.buffer, pointer, count * 8);
      for (let i = 0; i < v.length; i += 8) {
        const w = v[i + 3];
        if (w > 52 && v[i + 2] <= w && v[i + 7] > 0 && Math.abs(v[i]) <= w && Math.abs(v[i + 1]) <= w)
          ++far;
      }
    },
  });
  return {
    e: game.e,
    state: () => game.memory().subarray(game.root, game.root + LAYOUT.game_size),
    sample() {
      far = vertices = 0;
      game.step(3);
      return { far, vertices };
    },
  };
}

const stock = await viewProbe(), trial = await viewProbe();
for (const enabled of [false, true, false]) {
  trial.e.snail_set_long_view(Number(enabled));
  const a = stock.sample(), b = trial.sample();
  assert(stock.state().equals(trial.state()), 'view changed game state');
  assert.equal(a.far, 0);
  if (enabled) {
    assert(b.far > 0, 'distant track still clipped or fully fogged');
    assert(b.vertices > a.vertices, 'no extra meshes submitted');
  } else {
    assert.deepEqual(b, a);
  }
}

const samples = [];
for (const ultimate of [0, 1]) {
  const { e, sub, memory } = await openMobileGame(process.argv[2]);
  const player = sub + LAYOUT.player;
  const read = () => {
    const m = memory();
    return {
      z: m.readFloatLE(player + LAYOUT.player_z),
      window: m.readFloatLE(player + LAYOUT.active_window_min_z),
      scanEnd: m.readInt32LE(sub + LAYOUT.runtime_row_scan_end),
      finish: m.readInt32LE(sub + LAYOUT.completion_row_start),
    };
  };
  e.snail_set_profile(ultimate);
  // Run far enough that the scan has moved on under this profile's look-ahead.
  for (let i = 0; i < 3; ++i) e.snail_frame(0.4);
  const running = read();

  // The finish banner just under 48 rows ahead, and still over 46 once the snail has moved.
  memory().writeFloatLE(running.z + 47.5, sub + LAYOUT.finish_banner_z);
  e.snail_frame(1 / 60);
  const banner = (memory().readUInt32LE(sub + LAYOUT.finish_banner_flags) & 0x20) !== 0; // BOD_FLAG_RENDER_ENABLED

  // Move the finish line just behind the snail.
  memory().writeInt32LE(Math.floor(read().z) - 1, sub + LAYOUT.completion_row_start);
  e.snail_frame(1 / 60);
  samples.push({ ultimate, running, banner, finished: read() });
}
console.log(JSON.stringify(samples));
