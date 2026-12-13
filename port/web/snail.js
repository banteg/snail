// Runs snail-web.wasm in the page: loads SnailMail.dat (served packed, see
// fetchArchive) into the in-memory file system, forwards keyboard and mouse input in DirectInput terms, and calls
// snail_frame once per animation frame with the elapsed time.
//
// The game's own loading screen covers the canvas while the page loads and
// starts the game, then waits for a click or key press: browsers allow sound only after a gesture,
// and taking that gesture here keeps it from reaching the game (where it would
// skip the intro).
//
// Files the game writes are kept in IndexedDB (storage.js). The game saved its
// score tables only when quitting, so the page saves when it is hidden.
//
// Enhancements over the original (settings.js) switch on and off in the page:
// rendering at the display's resolution, seeing further ahead, the game's Fullscreen option filling
// the screen, and trapping the mouse (pointer lock: the game's cursor then
// moves by relative motion, at the speed it had).
//
// URL parameters: ?warmup=N fixes the random warmup (the original used
// timeGetTime() % 1000, so by default every start differs); ?reset clears
// saved progress, scores and options; ?mute silences the game and ?mute=0
// brings sound back (both remembered).

import { AudioPresenter } from "./audio.js";
import { scheduleFrames } from "./frame-clock.js";
import { Renderer } from "./renderer.js";
import { Settings } from "./settings.js";
import { openSaves } from "./storage.js";
import { createWasi, ExitStatus, MemoryFileSystem } from "./wasi.js";

const canvas = document.getElementById("screen");
const status = document.getElementById("status");
const splash = document.getElementById("splash");
const bar = document.getElementById("bar");

// As cRLoadingBar::AI draws it: 92% of the progress until it is nearly done.
function showProgress(percent) {
  const shown = percent > 98 ? 100 : percent * 0.92;
  bar.style.clipPath = `inset(0 ${100 - shown}% 0 0)`;
}

function show(text, error = false) {
  status.textContent = text;
  status.classList.toggle("error", error);
}

// KeyboardEvent.code -> DirectInput scan code (DIK_*).
const SCAN_CODES = {
  Escape: 0x01, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06, Digit6: 0x07,
  Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b, Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e,
  Tab: 0x0f, KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15, KeyU: 0x16,
  KeyI: 0x17, KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1a, BracketRight: 0x1b, Enter: 0x1c,
  ControlLeft: 0x1d, KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23, KeyJ: 0x24,
  KeyK: 0x25, KeyL: 0x26, Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2a, Backslash: 0x2b,
  KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31, KeyM: 0x32, Comma: 0x33,
  Period: 0x34, Slash: 0x35, ShiftRight: 0x36, NumpadMultiply: 0x37, AltLeft: 0x38, Space: 0x39,
  CapsLock: 0x3a, F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41, F8: 0x42,
  F9: 0x43, F10: 0x44, Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4a, Numpad4: 0x4b,
  Numpad5: 0x4c, Numpad6: 0x4d, NumpadAdd: 0x4e, Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51,
  Numpad0: 0x52, NumpadDecimal: 0x53, F11: 0x57, F12: 0x58, NumpadEnter: 0x9c, ControlRight: 0x9d,
  NumpadDivide: 0xb5, AltRight: 0xb8, Home: 0xc7, ArrowUp: 0xc8, PageUp: 0xc9, ArrowLeft: 0xcb,
  ArrowRight: 0xcd, End: 0xcf, ArrowDown: 0xd0, PageDown: 0xd1, Insert: 0xd2, Delete: 0xd3,
};

// SnailMail.dat.gz is the archive without its XOR obfuscation, gzipped
// (src/snail/port_serve.py). The game's loader expects the original bytes, so
// the mask goes back on: it follows the file offset and repeats every 256 bytes.
const XOR_KEY = Uint8Array.from({ length: 256 }, (_, i) => ((i * i) & 0xff) ^ ((i * 3) & 0xff));

async function fetchArchive(url, onProgress) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  const total = Number(response.headers.get("Content-Length"));
  let received = 0;
  const counter = new TransformStream({
    transform(chunk, controller) {
      received += chunk.length;
      onProgress(received, total);
      controller.enqueue(chunk);
    },
  });
  const unpacked = response.body.pipeThrough(counter).pipeThrough(new DecompressionStream("gzip"));
  const data = new Uint8Array(await new Response(unpacked).arrayBuffer());
  for (let i = 0; i < data.length; i++) data[i] ^= XOR_KEY[i & 0xff];
  return data;
}

// Resolves on the first click on the splash or key press, which the game never sees.
function waitForGesture() {
  showProgress(100);
  splash.classList.add("ready");
  return new Promise((resolve) => {
    const start = (event) => {
      event.preventDefault();
      splash.removeEventListener("pointerdown", start);
      window.removeEventListener("keydown", start);
      resolve();
    };
    splash.addEventListener("pointerdown", start);
    window.addEventListener("keydown", start);
  });
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function connectInput(exports, settings, cursor) {
  // The cursor in game pixels: from the pointer's position, or moved by its
  // motion while the pointer is locked.
  const heldByPointer = new Map();
  let lastClient = null;
  const buttons = (id, next, cancelled = false) => {
    const held = heldByPointer.get(id) || 0;
    // Chorded buttons arrive as pointermove until the last button is up.
    for (const [button, bit] of [[0, 1], [1, 2]]) {
      if ((next ^ held) & bit) exports.snail_button(button, cancelled ? -1 : Number((next & bit) !== 0), id);
    }
    if (next) heldByPointer.set(id, next);
    else heldByPointer.delete(id);
  };
  const locked = () => document.pointerLockElement === canvas;
  const pointer = (event) => {
    const box = canvas.getBoundingClientRect();
    if (locked()) {
      cursor.x = clamp(cursor.x + (event.movementX * 640) / box.width, 0, 639);
      cursor.y = clamp(cursor.y + (event.movementY * 480) / box.height, 0, 479);
    } else {
      const at = { x: ((event.clientX - box.left) / box.width) * 640, y: ((event.clientY - box.top) / box.height) * 480 };
      // The browser cannot warp the system pointer. After the game recenters
      // it, use the physical displacement until it leaves and re-enters.
      if (cursor.warped && lastClient) {
        cursor.x = clamp(cursor.x + at.x - lastClient.x, 0, 639);
        cursor.y = clamp(cursor.y + at.y - lastClient.y, 0, 479);
      } else {
        cursor.x = clamp(at.x, 0, 639);
        cursor.y = clamp(at.y, 0, 479);
        cursor.warped = false;
      }
      lastClient = at;
    }
    exports.snail_pointer(Math.floor(cursor.x), Math.floor(cursor.y));
    buttons(event.pointerId, event.buttons);
  };
  canvas.addEventListener("pointermove", pointer);
  canvas.addEventListener("pointerleave", () => { if (!locked()) lastClient = null; });
  canvas.addEventListener("pointerdown", (event) => {
    canvas.focus();
    pointer(event);
    if (locked()) return;
    if (settings.get("trapMouse") && canvas.requestPointerLock) lockPointer();
    else canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointerup", pointer);
  canvas.addEventListener("pointercancel", (event) => buttons(event.pointerId, 0, true));
  window.addEventListener("pointerup", (event) => {
    if (heldByPointer.has(event.pointerId)) buttons(event.pointerId, event.buttons);
  });
  canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    if (event.deltaY) exports.snail_wheel(event.deltaY < 0 ? 1 : -1);
  }, { passive: false });
  const key = (event, down) => {
    const code = SCAN_CODES[event.code];
    if (code === undefined || (down && (event.metaKey || settings.open))) return;
    if (!event.metaKey && !settings.open) event.preventDefault();
    exports.snail_key(code, down);
  };
  window.addEventListener("keydown", (event) => key(event, 1));
  window.addEventListener("keyup", (event) => key(event, 0));
  const syncWindowState = () => {
    exports.snail_window_state(
      document.visibilityState === "visible" ? 1 : 0,
      document.hasFocus() ? 1 : 0,
    );
  };
  // Keys held while the page loses focus would otherwise stay down.
  window.addEventListener("blur", () => {
    heldByPointer.clear();
    syncWindowState();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) heldByPointer.clear();
  });
  window.addEventListener("focus", syncWindowState);
}

// Escape is the game's pause key, but a browser takes it to release a locked
// pointer and keeps it from the page. A release the page did not ask for while
// it has focus can only be that Escape, so the game gets it, held long enough
// for its per-tick poll to see.
let releasing = false;

function releasePointer() {
  if (!document.pointerLockElement) return;
  releasing = true;
  document.exitPointerLock();
}

function forwardEscapeOnRelease(exports) {
  document.addEventListener("pointerlockchange", () => {
    if (document.pointerLockElement === null && !releasing && document.hasFocus()) {
      exports.snail_key(SCAN_CODES.Escape, 1);
      setTimeout(() => exports.snail_key(SCAN_CODES.Escape, 0), 100);
    }
    releasing = false;
  });
}

function lockPointer() {
  // Safari returns nothing; others a promise that rejects when the page may not lock yet.
  canvas.requestPointerLock?.()?.catch?.(() => {});
}

// The game's Fullscreen option (set_fullscreen_mode) with the page as the
// screen. Browsers enter fullscreen only after a gesture: a request without
// one waits for the click that starts the game. Leaving fullscreen through the
// browser turns the game's option off, so its Options menu stays truthful.
class Fullscreen {
  constructor(settings) {
    this.settings = settings;
    this.wanted = false;
    this.exports = null;
    document.addEventListener("fullscreenchange", () => {
      const full = document.fullscreenElement !== null;
      if (full && this.settings.get("trapMouse")) lockPointer();
      if (full !== this.wanted && this.settings.get("fullscreen") && this.exports) {
        this.wanted = full;
        this.exports.snail_fullscreen_changed(full ? 1 : 0);
      }
    });
  }

  request(enabled) {
    this.wanted = enabled;
    this.apply();
  }

  apply() {
    if (!this.exports) return; // the startup preference waits for the splash gesture
    const want = this.wanted && this.settings.get("fullscreen");
    if (want && !document.fullscreenElement && document.documentElement.requestFullscreen
        && (navigator.userActivation?.isActive ?? true)) {
      document.documentElement
        .requestFullscreen({ navigationUI: "hide" })
        // Escape belongs to the game; holding it still leaves fullscreen.
        .then(() => navigator.keyboard?.lock?.(["Escape"]))
        .catch(() => {});
    } else if (!want && document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
  }
}

// Sharp rendering draws at the canvas's size in device pixels; otherwise at
// 640x480, scaled up by the page as before.
function connectResolution(renderer, settings) {
  let devicePixels = 640;
  const update = () => renderer.setResolution(settings.get("hidpi") ? Math.max(640, devicePixels) : 640);
  const observer = new ResizeObserver(([entry]) => {
    devicePixels = Math.round(entry.devicePixelContentBoxSize?.[0].inlineSize ?? entry.contentRect.width * devicePixelRatio);
    update();
  });
  try {
    observer.observe(canvas, { box: "device-pixel-content-box" });
  } catch {
    observer.observe(canvas);
  }
  return update;
}

async function main() {
  const renderer = new Renderer(canvas);
  const params = new URLSearchParams(location.search);
  if (params.has("mute")) {
    try {
      localStorage.setItem("snail-mail-mute", params.get("mute") === "0" ? "0" : "1");
    } catch {}
  }
  let muted = false;
  try {
    muted = localStorage.getItem("snail-mail-mute") === "1";
  } catch {}
  const audio = new AudioPresenter({ muted });
  let exports;
  const settings = new Settings((changes) => {
    if ("longView" in changes) exports?.snail_set_long_view(Number(changes.longView));
    if ("hidpi" in changes) updateResolution();
    if ("fullscreen" in changes) fullscreen.apply();
    if (changes.trapMouse === false) releasePointer();
    if ("profile" in changes) {
      const url = new URL(location.href);
      if (url.searchParams.has("profile")) {
        url.searchParams.set("profile", changes.profile);
        history.replaceState(history.state, "", url);
      }
      location.reload();
    }
  }, releasePointer, params.get("profile"));
  const fullscreen = new Fullscreen(settings);
  const updateResolution = connectResolution(renderer, settings);
  const fs = new MemoryFileSystem();
  const [archive, module] = await Promise.all([
    fetchArchive("SnailMail.dat.gz", (received, total) => showProgress(Math.min(98, (100 * received) / total))),
    WebAssembly.compileStreaming(fetch("snail-web.wasm")),
  ]);
  fs.write("SnailMail.dat", archive);
  const ultimate = settings.get("profile") === "ultimate";
  if (ultimate) fs.write("SnailMailExtras.dat", await fetchArchive("SnailMailExtras.dat.gz", () => {}));
  const saves = await openSaves(settings.get("profile"), params.has("reset"), (error) => show(`Game could not save: ${error.message}`, true));
  for (const [name, bytes] of saves.files) fs.write(name, bytes.slice());
  if (params.has("reset")) {
    const url = new URL(location.href);
    url.searchParams.delete("reset");
    history.replaceState(history.state, "", url);
  }

  const wasi = createWasi(fs, {
    log: (line, fd) => (fd === 2 ? console.warn : console.log)(line),
    onClose: (path, data) => {
      // The extracted BASS library is a temporary file, deleted on a clean quit.
      if (!/(^|\/)tbass\.dll$/i.test(path)) saves.write(path, data);
    },
    onUnlink: (path) => {
      if (!/(^|\/)tbass\.dll$/i.test(path)) saves.write(path);
    },
  });
  const cursor = { x: 320, y: 240, warped: false };
  const instance = await WebAssembly.instantiate(module, {
    wasi_snapshot_preview1: wasi.imports,
    snail: {
      ...renderer.imports(), ...audio.imports(),
      set_fullscreen: (enabled) => fullscreen.request(enabled !== 0),
      pointer_warp: (x, y) => { cursor.x = x; cursor.y = y; cursor.warped = true; },
    },
  });
  exports = instance.exports;
  wasi.bind(exports.memory);
  renderer.bind(exports.memory);
  audio.bind(exports.memory);

  exports._initialize();
  exports.snail_set_profile(ultimate ? 1 : 0);
  exports.snail_set_long_view(Number(settings.get("longView")));
  const warmup = new URLSearchParams(location.search).get("warmup");
  if (!exports.snail_start(warmup === null ? Date.now() % 1000 : Number(warmup))) {
    throw new Error("startup failed (see the console)");
  }
  await waitForGesture();
  audio.unlock();
  fullscreen.exports = exports;
  fullscreen.apply(); // a fullscreen request at startup waited for this gesture
  splash.classList.add("gone");
  connectInput(exports, settings, cursor);
  forwardEscapeOnRelease(exports);
  const save = () => {
    exports.snail_save();
    saves.flush(); // queue the transaction before pagehide returns
  };
  document.addEventListener("visibilitychange", () => {
    const visible = document.visibilityState === "visible";
    exports.snail_window_state(visible ? 1 : 0, document.hasFocus() ? 1 : 0);
    if (!visible) {
      // Run one tick before rAF stops so cRSubGame::AI enters the pause menu.
      exports.snail_frame(1 / 60);
      save();
    } else {
      resetFrameClock();
    }
  });
  window.addEventListener("pagehide", save);
  window.snail = { exports, renderer, audio, fs, settings }; // for the console
  canvas.focus();
  const resetFrameClock = scheduleFrames((elapsed) => {
    let quit;
    try {
      quit = exports.snail_frame(elapsed);
    } catch (error) {
      console.error(error);
      show(`Snail Mail stopped: ${error.stack || error}`, true);
      return false;
    }
    if (quit) {
      save();
      show(`The game quit (code ${quit}). Reload to play again.`);
      return false;
    }
    return true;
  });
}

main().catch((error) => {
  console.error(error);
  const detail = error instanceof ExitStatus ? `exited with status ${error.code}` : error.stack || String(error);
  show(`Snail Mail stopped: ${detail}`, true);
});
