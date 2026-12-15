const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { TaskbarButtons, shouldRestore, withAppWindow, syscommandOf, WS_EX_APPWINDOW } = require('../main/taskbar');

const SC_MINIMIZE = 0xf020;

class FakeWindow extends EventEmitter {
  constructor(hwnd) {
    super();
    this.hwnd = hwnd;
    this.skip = true;
    this.minimized = false;
    this.destroyed = false;
    this.appDetails = null;
    this.icon = null;
    this.hooks = new Map();
    this.top = false;
  }
  isAlwaysOnTop() {
    return this.top;
  }
  setAlwaysOnTop(v) {
    this.top = Boolean(v);
  }
  isDestroyed() {
    return this.destroyed;
  }
  isMinimized() {
    return this.minimized;
  }
  getNativeWindowHandle() {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(this.hwnd));
    return b;
  }
  setSkipTaskbar(v) {
    this.skip = v;
  }
  setAppDetails(d) {
    this.appDetails = d;
  }
  setIcon(i) {
    this.icon = i;
  }
  hookWindowMessage(msg, fn) {
    this.hooks.set(msg, fn);
  }
  syscommand(cmd) {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(cmd));
    this.hooks.get(0x0112)?.(b, Buffer.alloc(8));
  }
}

function fakeUser32({ foreground = 'Progman' } = {}) {
  const exStyle = new Map();
  const shown = [];
  const state = { foreground };
  return {
    exStyle,
    shown,
    state,
    GetForegroundWindow: () => 1,
    GetClassNameW: (_h, buf) => {
      buf.write(state.foreground, 0, 'utf16le');
      return state.foreground.length;
    },
    GetWindowLongPtrW: (h) => exStyle.get(h) || 0x100,
    SetWindowLongPtrW: (h, _i, v) => exStyle.set(h, v),
    ShowWindow: (h, cmd) => shown.push([h, cmd]),
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('taskbar (#149): pure helpers', () => {
  assert.equal(withAppWindow(0x100, true), 0x100 | WS_EX_APPWINDOW);
  assert.equal(withAppWindow(0x100 | WS_EX_APPWINDOW, false), 0x100);
  assert.equal(syscommandOf(SC_MINIMIZE | 0x2), SC_MINIMIZE);
  const base = { shows: true, askedAt: 0, now: 10000, keepOnDesktop: true, foregroundClass: 'WorkerW' };
  assert.equal(shouldRestore(base), true);
  assert.equal(shouldRestore({ ...base, foregroundClass: 'Progman' }), true);
  assert.equal(shouldRestore({ ...base, foregroundClass: 'Chrome_WidgetWin_1' }), false, 'another app came forward');
  assert.equal(shouldRestore({ ...base, askedAt: 9800 }), false, 'the user asked for the minimize');
  assert.equal(shouldRestore({ ...base, askedAt: 1000 }), true, 'an old request does not count');
  assert.equal(shouldRestore({ ...base, shows: false }), false);
  assert.equal(shouldRestore({ ...base, keepOnDesktop: false }), false, 'Win+D handling off: stays minimized like an app');
});

test('taskbar (#149): a widget window gets its group, icon and the button its widget setting says', () => {
  const user32 = fakeUser32();
  const on = { note: true, clock: false };
  const tb = new TaskbarButtons({ shows: (id) => on[id], appIdOf: (id) => `app.widget.${id}`, iconOf: (id) => (id === 'note' ? 'ICON' : null), keepOnDesktop: () => true, user32, platform: 'win32' });
  const note = tb.attach(new FakeWindow(11), 'note');
  const clock = tb.attach(new FakeWindow(22), 'clock');
  assert.deepEqual(note.appDetails, { appId: 'app.widget.note' });
  assert.equal(note.icon, 'ICON');
  assert.equal(clock.icon, null);
  assert.equal(note.skip, false);
  assert.equal(clock.skip, true);
  assert.ok(user32.exStyle.get(11) & WS_EX_APPWINDOW, 'a desktop-owned window needs WS_EX_APPWINDOW for its button');
  assert.ok(!(user32.exStyle.get(22) & WS_EX_APPWINDOW));

  on.note = false;
  on.clock = true;
  tb.refresh('note');
  assert.equal(note.skip, true);
  assert.equal(clock.skip, true, 'only the named widget was refreshed');
  tb.refresh();
  assert.equal(clock.skip, false);
  assert.ok(!(user32.exStyle.get(11) & WS_EX_APPWINDOW));

  // Attaching twice does nothing; a closed window is forgotten.
  assert.equal(tb.attach(note, 'note'), note);
  note.emit('closed');
  assert.equal(tb.entries.has(note), false);
});

test('taskbar (#149): a shell minimize (Win+D) is undone without activation, one the user asked for stays', async () => {
  const user32 = fakeUser32({ foreground: 'WorkerW' });
  let keep = true;
  const tb = new TaskbarButtons({ shows: () => true, appIdOf: (id) => id, keepOnDesktop: () => keep, user32, platform: 'win32', restoreChecksMs: [5] });
  const win = tb.attach(new FakeWindow(33), 'note');

  // Win+D: no SC_MINIMIZE, the desktop comes forward.
  win.minimized = true;
  win.emit('minimize');
  await wait(20);
  assert.deepEqual(user32.shown, [[33, 4]], 'SW_SHOWNOACTIVATE');

  // Taskbar button / minimize button: SC_MINIMIZE first.
  user32.shown.length = 0;
  win.syscommand(SC_MINIMIZE);
  win.emit('minimize');
  await wait(20);
  assert.deepEqual(user32.shown, []);

  // Win+D handling off ("끔"): widgets behave like apps.
  keep = false;
  tb.entries.get(win).askedAt = 0;
  win.emit('minimize');
  await wait(20);
  assert.deepEqual(user32.shown, []);

  // Restored by someone else in the meantime: nothing to do.
  keep = true;
  win.minimized = false;
  win.emit('minimize');
  await wait(20);
  assert.deepEqual(user32.shown, []);
});

test('taskbar (#149): without FFI the Electron flag still follows the setting', () => {
  const tb = new TaskbarButtons({ shows: () => true, appIdOf: (id) => id, keepOnDesktop: () => true, user32: null, platform: 'linux' });
  const win = tb.attach(new FakeWindow(44), 'note');
  assert.equal(win.skip, false);
  assert.equal(win.appDetails, null, 'app ids are a Windows thing');
});

test('taskbar (#149): leaving "show desktop" puts back the always-on-top state the widget set', async () => {
  const user32 = fakeUser32({ foreground: 'WorkerW' });
  const tb = new TaskbarButtons({ shows: () => true, appIdOf: (id) => id, keepOnDesktop: () => true, user32, platform: 'win32', restoreChecksMs: [5] });
  const note = tb.attach(new FakeWindow(51), 'note');
  const pinned = tb.attach(new FakeWindow(52), 'note');
  pinned.setAlwaysOnTop(true);
  note.minimized = true;
  note.emit('minimize');
  await wait(20);
  assert.deepEqual(user32.shown, [[51, 4]]);
  // The shell restores the z-order: the note lands under the pinned one and becomes topmost.
  note.minimized = false;
  note.top = true;
  pinned.top = false;
  user32.state.foreground = 'Chrome_WidgetWin_1';
  await wait(700);
  assert.equal(note.top, false, 'the widget never pinned it');
  assert.equal(pinned.top, true, 'the widget pinned it');
  assert.equal(tb.exitWatch, null);
});

test('taskbar (#149): turning the buttons off brings a minimized window back without focus', () => {
  const user32 = fakeUser32();
  const on = { note: true };
  const tb = new TaskbarButtons({ shows: (id) => on[id], appIdOf: (id) => id, keepOnDesktop: () => true, user32, platform: 'win32' });
  const win = tb.attach(new FakeWindow(61), 'note');
  win.minimized = true;
  tb.refresh('note');
  assert.deepEqual(user32.shown, [], 'still on: stays minimized');
  on.note = false;
  tb.refresh('note');
  assert.deepEqual(user32.shown, [[61, 4]]);
});
