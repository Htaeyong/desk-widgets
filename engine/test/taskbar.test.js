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

// With the z-order calls (#153): a desktop window 900, the window right above it 901.
function fakeUser32Z(opts) {
  const user32 = fakeUser32(opts);
  user32.positions = [];
  user32.dwm = new Map();
  user32.state.foregroundHwnd = 1;
  user32.GetForegroundWindow = () => user32.state.foregroundHwnd;
  user32.SetWindowPos = (h, after) => user32.positions.push([h, after]);
  user32.FindWindowW = (cls) => (cls === 'Progman' ? 900 : 0);
  user32.GetWindow = (h, cmd) => (h === 900 && cmd === 3 ? 901 : 0);
  user32.DwmSetWindowAttribute = (h, attr, value) => user32.dwm.set(h, [attr, value.readInt32LE(0)]);
  return user32;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('taskbar (#149): pure helpers', () => {
  assert.equal(withAppWindow(0x100, true), 0x100 | WS_EX_APPWINDOW);
  assert.equal(withAppWindow(0x100 | WS_EX_APPWINDOW, false), 0x100);
  assert.equal(syscommandOf(SC_MINIMIZE | 0x2), SC_MINIMIZE);
  const base = { shows: true, askedAt: 0, now: 10000, keepOnDesktop: true };
  assert.equal(shouldRestore(base), true);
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

test('taskbar (#153): a shell minimize is undone whichever window is in front', async () => {
  // The taskbar corner or Win+D with another window still in front when the check runs.
  const user32 = fakeUser32Z({ foreground: 'Shell_TrayWnd' });
  const tb = new TaskbarButtons({ shows: () => true, appIdOf: (id) => id, keepOnDesktop: () => true, user32, platform: 'win32', restoreChecksMs: [5] });
  const note = tb.attach(new FakeWindow(71), 'note');
  assert.deepEqual(user32.dwm.get(71), [3, 1], 'minimize/restore animations off: a shorter blink');
  note.minimized = true;
  note.emit('minimize');
  await wait(20);
  assert.deepEqual(user32.shown, [[71, 4]], 'SW_SHOWNOACTIVATE, the tray in front does not matter');
  assert.deepEqual(user32.positions, [], 'the desktop is not in front: the z-order is left alone');
  tb.stopKeeper();
  if (tb.exitWatch) clearInterval(tb.exitWatch);
});

test('taskbar (#153): while the desktop is in front, widget windows under the desktop window go right above it', () => {
  // z-order, top first: 901 (right above the desktop), 900 desktop, then 81 82 83 under it.
  const user32 = fakeUser32Z({ foreground: 'WorkerW' });
  const next = { 900: 81, 81: 82, 82: 83 };
  user32.GetWindow = (h, cmd) => (cmd === 3 ? (h === 900 ? 901 : 0) : next[h] || 0);
  const on = { note: true, clock: false };
  const tb = new TaskbarButtons({ shows: (id) => on[id], appIdOf: (id) => id, keepOnDesktop: () => true, user32, platform: 'win32' });
  const note = tb.attach(new FakeWindow(81), 'note');
  const pinned = tb.attach(new FakeWindow(82), 'note');
  const clock = tb.attach(new FakeWindow(83), 'clock');
  const other = tb.attach(new FakeWindow(84), 'note'); // above the desktop already
  pinned.setAlwaysOnTop(true);
  tb.stopKeeper();
  tb.keepOverDesktop();
  assert.deepEqual(user32.positions, [[81, 901]], 'only the window with a button, not pinned, under the desktop');
  assert.deepEqual([...tb.lifted], [note]);
  // Not "show desktop": nothing moves.
  user32.positions.length = 0;
  user32.state.foreground = 'Chrome_WidgetWin_1';
  tb.keepOverDesktop();
  assert.deepEqual(user32.positions, []);
  void clock;
  void other;
  if (tb.exitWatch) clearInterval(tb.exitWatch);
});

test('taskbar (#153): after "show desktop" a lifted window goes back right above the desktop, the clicked one stays', async () => {
  const user32 = fakeUser32Z({ foreground: 'WorkerW' });
  const tb = new TaskbarButtons({ shows: () => true, appIdOf: (id) => id, keepOnDesktop: () => true, user32, platform: 'win32' });
  const note = tb.attach(new FakeWindow(86), 'note');
  const clicked = tb.attach(new FakeWindow(87), 'note');
  tb.stopKeeper();
  tb.lifted.add(note);
  tb.lifted.add(clicked);
  tb.watchExit();
  await wait(300);
  assert.deepEqual(user32.positions, [], 'still on the desktop');
  user32.state.foreground = 'Chrome_WidgetWin_1';
  user32.state.foregroundHwnd = 87;
  await wait(700);
  assert.deepEqual(user32.positions[0], [86, 901], 'under the apps, right above the desktop');
  assert.ok(!user32.positions.some(([h]) => h === 87), 'the clicked widget stays in front');
  assert.equal(tb.exitWatch, null);
});

test('taskbar (#153): the "show desktop" watch runs only while a window has a button', () => {
  const user32 = fakeUser32Z();
  const on = { note: false };
  const tb = new TaskbarButtons({ shows: (id) => on[id], appIdOf: (id) => id, keepOnDesktop: () => true, user32, platform: 'win32' });
  const win = tb.attach(new FakeWindow(95), 'note');
  assert.equal(tb.keeper, null);
  on.note = true;
  tb.refresh('note');
  assert.ok(tb.keeper);
  win.emit('closed');
  assert.equal(tb.keeper, null, 'stops with the last window');
});

test('taskbar (#153): a minimize from code counts as asked for', async () => {
  const user32 = fakeUser32Z({ foreground: 'WorkerW' });
  const tb = new TaskbarButtons({ shows: () => true, appIdOf: (id) => id, keepOnDesktop: () => true, user32, platform: 'win32', restoreChecksMs: [5] });
  const win = new FakeWindow(91);
  win.minimize = function minimize() {
    this.minimized = true;
    this.emit('minimize');
  };
  tb.attach(win, 'note');
  win.minimize();
  await wait(20);
  assert.deepEqual(user32.shown, [], 'the widget\'s own minimize button: stays minimized');
});
