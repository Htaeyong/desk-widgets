// Taskbar buttons for widget windows (#149).
//
// Widget windows are made without a taskbar button (skipTaskbar). For a widget the user (or its manifest default)
// shows in the taskbar, every window of that widget gets one. Each widget has its own AppUserModelID, so Windows
// groups a widget's windows under one button ("combine taskbar buttons"), like several Notepad windows, and shows
// the widget's icon (manifest "icon") instead of the engine's.
//
// Two Windows rules this has to work with (checked with real Win+D key presses, #149):
// - A window owned by another window loses its taskbar button when it gets the owner. The desktop anchor (desktop.js)
//   makes the desktop the owner of widget windows, so it leaves the windows with a button alone (isFree). They also
//   get WS_EX_APPWINDOW, which keeps the button of a window that is owned anyway.
// - "Show desktop" (Win+D, the corner of the taskbar) and "minimize all" (Win+M) minimize every window that has a
//   taskbar button, even one owned by the desktop, and widgets are meant to stay on the desktop. The shell minimizes
//   without WM_SYSCOMMAND, while the taskbar button, Win+Down, the window's own minimize and
//   BrowserWindow.minimize() send SC_MINIMIZE first (checked with real key presses, #153). So a minimize without
//   SC_MINIMIZE just before it is undone without activating the window (SW_SHOWNOACTIVATE). A minimize the user
//   asked for stays. The minimize itself cannot be stopped, so the widget blinks once; its minimize and restore
//   animations are turned off to keep that short.
// - "Show desktop" lifts the desktop window (Progman) over the other windows, so a widget window with a button
//   (restored as above, or one the shell did not minimize) ends up under it: "shown" but not visible (#153). While
//   the desktop is in front, such a window is put right above the desktop window, without activation. Leaving
//   "show desktop" by Win+D takes it back down with the desktop, but leaving by the taskbar corner left it over the
//   apps (checked, #153), so afterwards it is put right above the desktop again: under the apps, like the
//   desktop-owned widgets. The window the user clicked to leave stays in front.
// - Leaving "show desktop" (the second Win+D, or clicking an app) puts the windows back in their old z-order, and a
//   window put right under a topmost one (a pinned note, a notification card) becomes topmost itself. So once the
//   desktop is no longer in front, each window gets back the "always on top" state its widget last set.

const { DESKTOP_CLASSES } = require('./desktop');

const WM_SYSCOMMAND = 0x0112;
const SC_MINIMIZE = 0xf020;
const GWL_EXSTYLE = -20;
const WS_EX_APPWINDOW = 0x00040000;
const SW_SHOWNOACTIVATE = 4;
const GW_HWNDNEXT = 2;
const GW_HWNDPREV = 3;
const MAX_STACK = 2000; // windows looked at under the desktop window, at most
const SWP_KEEP = 0x0001 | 0x0002 | 0x0010; // NOSIZE | NOMOVE | NOACTIVATE
const SWP_NOOWNERZORDER = 0x0200;
const DWMWA_TRANSITIONS_FORCEDISABLED = 3;
// While a restored widget waits for the user to leave "show desktop": how often to look, and for how long at most.
const EXIT_POLL_MS = 250;
const EXIT_WATCH_MAX_MS = 30 * 60 * 1000;
// After leaving it: when to put the "always on top" states back (the shell reorders windows in steps).
// How long a restored widget waits for the desktop to come forward before it treats "show desktop" as over.
const DESKTOP_WAIT_MS = 2000;
const EXIT_FIX_MS = [300, 1000, 2500];
// A minimize this soon after SC_MINIMIZE was asked for (taskbar click, minimize button, code).
const ASKED_MS = 500;
// After a shell minimize the window is put back at these delays until it is back (the first try can be undone by
// the shell while it is still minimizing the other windows).
const RESTORE_CHECKS_MS = [0, 50, 150, 400, 1000, 2000];
// While the desktop is in front: how often widget windows under it are put back over it.
const KEEP_POLL_MS = 250;

function loadUser32() {
  if (process.platform !== 'win32') return null;
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    return {
      GetForegroundWindow: user32.func('intptr __stdcall GetForegroundWindow()'),
      GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr hwnd, _Out_ uint8_t *buf, int maxCount)'),
      GetWindowLongPtrW: user32.func('intptr __stdcall GetWindowLongPtrW(intptr hwnd, int index)'),
      SetWindowLongPtrW: user32.func('intptr __stdcall SetWindowLongPtrW(intptr hwnd, int index, intptr value)'),
      ShowWindow: user32.func('bool __stdcall ShowWindow(intptr hwnd, int cmd)'),
      SetWindowPos: user32.func('bool __stdcall SetWindowPos(intptr hwnd, intptr after, int x, int y, int cx, int cy, uint32 flags)'),
      FindWindowW: user32.func('intptr __stdcall FindWindowW(str16 cls, str16 name)'),
      GetWindow: user32.func('intptr __stdcall GetWindow(intptr hwnd, uint32 cmd)'),
      ...loadDwm(koffi),
    };
  } catch {
    // Without FFI: buttons still come and go (Electron), but not for desktop-owned windows and Win+D minimizes them.
    return null;
  }
}

function loadDwm(koffi) {
  try {
    const dwm = koffi.load('dwmapi.dll');
    return { DwmSetWindowAttribute: dwm.func('int __stdcall DwmSetWindowAttribute(intptr hwnd, uint32 attr, void *value, uint32 size)') };
  } catch {
    return {}; // the animations stay on
  }
}

function hwndOf(win) {
  const buf = win.getNativeWindowHandle();
  return Number(buf.length >= 8 ? buf.readBigUInt64LE(0) : buf.readUInt32LE(0));
}

function syscommandOf(wParam) {
  const value = Buffer.isBuffer(wParam) ? Number(wParam.length >= 8 ? wParam.readBigUInt64LE(0) : wParam.readUInt32LE(0)) : Number(wParam);
  return value & 0xfff0;
}

/** The extended window style with WS_EX_APPWINDOW set or cleared (pure, unit-tested). */
function withAppWindow(exStyle, on) {
  const value = Number(exStyle) >>> 0;
  return (on ? value | WS_EX_APPWINDOW : value & ~WS_EX_APPWINDOW) >>> 0;
}

/**
 * Whether a minimize should be undone (pure, unit-tested): the window has a button, nobody asked for the minimize
 * (so the shell did: Win+D, the taskbar corner, Win+M), and the widgets are kept on the desktop. Which window is in
 * front does not matter (#153: the desktop is not always in front yet when the check runs).
 */
function shouldRestore({ shows, askedAt, now, keepOnDesktop, askedMs = ASKED_MS }) {
  if (!shows || !keepOnDesktop) return false;
  return !(askedAt && now - askedAt < askedMs);
}

class TaskbarButtons {
  /**
   * @param {{ shows: (widgetId: string) => boolean, appIdOf: (widgetId: string) => string,
   *           relaunchOf?: (widgetId: string) => { command: string, name: string } | null,
   *           iconOf?: (widgetId: string) => object | null, keepOnDesktop: () => boolean,
   *           user32?: object | null, platform?: string, now?: () => number, restoreDelayMs?: number }} opts
   *   relaunchOf names the group (the widget's name instead of the app's) and what a pinned button starts.
   *   iconOf returns a NativeImage (or null for the engine icon); keepOnDesktop is false when Win+D handling is off.
   */
  constructor({ shows, appIdOf, relaunchOf = () => null, iconOf = () => null, keepOnDesktop, user32 = loadUser32(), platform = process.platform, now = Date.now, restoreChecksMs = RESTORE_CHECKS_MS }) {
    this.shows = shows;
    this.appIdOf = appIdOf;
    this.relaunchOf = relaunchOf;
    this.iconOf = iconOf;
    this.keepOnDesktop = keepOnDesktop;
    this.user32 = user32;
    this.platform = platform;
    this.now = now;
    this.restoreChecksMs = restoreChecksMs;
    this.entries = new Map(); // BrowserWindow -> { widgetId, askedAt, pinned }
    this.exitWatch = null;
    this.keeper = null;
    this.lifted = new Set(); // windows put over the desktop during "show desktop", put back under the apps after it
    this.buffer = Buffer.alloc(512);
  }

  /** Starts handling a widget window: its group, its icon, and its button from now on. */
  attach(win, widgetId) {
    if (!win || win.isDestroyed() || this.entries.has(win)) return win;
    const entry = { widgetId, askedAt: 0, pinned: Boolean(win.isAlwaysOnTop?.()) };
    this.entries.set(win, entry);
    // The "always on top" state the widget (or the engine) asked for, so that the shell's change can be undone.
    if (typeof win.setAlwaysOnTop === 'function') {
      const setAlwaysOnTop = win.setAlwaysOnTop.bind(win);
      entry.setAlwaysOnTop = setAlwaysOnTop;
      win.setAlwaysOnTop = (flag, ...rest) => {
        entry.pinned = Boolean(flag);
        return setAlwaysOnTop(flag, ...rest);
      };
    }
    if (this.platform === 'win32') {
      try {
        const relaunch = this.relaunchOf(widgetId);
        win.setAppDetails({
          appId: this.appIdOf(widgetId),
          ...(relaunch ? { relaunchCommand: relaunch.command, relaunchDisplayName: relaunch.name } : {}),
        });
      } catch {
        // stays in the engine's group
      }
    }
    const icon = this.iconOf(widgetId);
    if (icon && typeof win.setIcon === 'function') win.setIcon(icon);
    // A minimize from code (the widget's minimize button) counts as asked for, whatever Electron sends.
    if (typeof win.minimize === 'function') {
      const minimize = win.minimize.bind(win);
      win.minimize = (...args) => {
        entry.askedAt = this.now();
        return minimize(...args);
      };
    }
    if (typeof win.hookWindowMessage === 'function') {
      win.hookWindowMessage(WM_SYSCOMMAND, (wParam) => {
        if (syscommandOf(wParam) === SC_MINIMIZE) entry.askedAt = this.now();
      });
    }
    win.on('show', () => this.apply(win));
    win.on('minimize', () => this.minimized(win, entry));
    win.once('closed', () => {
      this.entries.delete(win);
      this.lifted.delete(win);
      if (!this.entries.size) this.stopKeeper();
    });
    this.apply(win);
    return win;
  }

  /** Puts the window's button in line with the widget's setting. */
  apply(win) {
    const entry = this.entries.get(win);
    if (!entry || win.isDestroyed()) return;
    const on = Boolean(this.shows(entry.widgetId));
    if (this.user32) {
      try {
        const hwnd = hwndOf(win);
        const before = Number(this.user32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) >>> 0;
        const after = withAppWindow(before, on);
        if (after !== before) this.user32.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, after);
        // The shell's minimize cannot be stopped (see the top): without the animations the blink is shorter.
        const flag = Buffer.alloc(4);
        flag.writeInt32LE(on ? 1 : 0);
        this.user32.DwmSetWindowAttribute?.(hwnd, DWMWA_TRANSITIONS_FORCEDISABLED, flag, 4);
      } catch {
        // Electron's flag below still applies to windows without an owner.
      }
    }
    win.setSkipTaskbar(!on);
    if (on) this.startKeeper();
  }

  /** Watches for "show desktop" while a widget window has a button (see the top); cheap while it is not on. */
  startKeeper() {
    if (this.keeper || !this.user32 || typeof this.user32.SetWindowPos !== 'function') return;
    this.keeper = setInterval(() => this.keepOverDesktop(), KEEP_POLL_MS);
    this.keeper.unref?.();
  }

  stopKeeper() {
    if (this.keeper) clearInterval(this.keeper);
    this.keeper = null;
  }

  /** The desktop is in front: windows with a button that are under the desktop window go right above it. */
  keepOverDesktop() {
    const u = this.user32;
    if (!u || typeof u.SetWindowPos !== 'function' || !this.keepOnDesktop()) return;
    try {
      if (!DESKTOP_CLASSES.has(this.foregroundClass())) return;
      const desktop = Number(u.FindWindowW('Progman', null)) || 0;
      if (!desktop) return;
      const below = new Set();
      let h = Number(u.GetWindow(desktop, GW_HWNDNEXT)) || 0;
      for (let n = 0; h && n < MAX_STACK; n++) {
        below.add(h);
        h = Number(u.GetWindow(h, GW_HWNDNEXT)) || 0;
      }
      if (!below.size) return;
      for (const [win, entry] of this.entries) {
        if (win.isDestroyed() || entry.pinned || !this.shows(entry.widgetId) || win.isMinimized()) continue;
        const hwnd = hwndOf(win);
        if (!below.has(hwnd)) continue;
        const above = Number(u.GetWindow(desktop, GW_HWNDPREV)) || 0;
        if (above && above !== hwnd) u.SetWindowPos(hwnd, above, 0, 0, 0, 0, SWP_KEEP | SWP_NOOWNERZORDER);
        this.lifted.add(win);
      }
      if (this.lifted.size) this.watchExit();
    } catch {
      // looked at again next time
    }
  }

  /** After "show desktop": the lifted windows go right above the desktop window, under the apps (see the top). */
  lower() {
    const u = this.user32;
    try {
      const desktop = Number(u.FindWindowW('Progman', null)) || 0;
      const foreground = Number(u.GetForegroundWindow()) || 0;
      if (!desktop) return;
      for (const win of this.lifted) {
        const entry = this.entries.get(win);
        if (!entry || win.isDestroyed() || entry.pinned || win.isMinimized()) continue;
        const hwnd = hwndOf(win);
        if (hwnd === foreground) continue; // clicked to leave "show desktop": stays in front
        const above = Number(u.GetWindow(desktop, GW_HWNDPREV)) || 0;
        if (above && above !== hwnd) u.SetWindowPos(hwnd, above, 0, 0, 0, 0, SWP_KEEP | SWP_NOOWNERZORDER);
      }
    } catch {
      // stays where it is
    }
  }

  /** Whether this window has (or gets) a taskbar button. */
  hasButton(win) {
    const entry = this.entries.get(win);
    return Boolean(entry && this.shows(entry.widgetId));
  }

  /** After the setting changed: every window of that widget (or of every widget). */
  refresh(widgetId = null) {
    for (const [win, entry] of this.entries) {
      if (widgetId && entry.widgetId !== widgetId) continue;
      this.apply(win);
      // Turned off: a minimized window has no button left to bring it back, so it comes back now (without focus).
      if (!win.isDestroyed() && !this.shows(entry.widgetId) && win.isMinimized?.()) {
        if (this.user32) this.user32.ShowWindow(hwndOf(win), SW_SHOWNOACTIVATE);
        else win.restore();
      }
    }
  }

  foregroundClass() {
    const hwnd = Number(this.user32.GetForegroundWindow()) || 0;
    if (!hwnd) return '';
    const n = this.user32.GetClassNameW(hwnd, this.buffer, this.buffer.length / 2);
    return n > 0 ? this.buffer.toString('utf16le', 0, n * 2) : '';
  }

  minimized(win, entry) {
    if (!this.user32) return;
    if (entry.askedAt && this.now() - entry.askedAt < ASKED_MS) return;
    const minimizedAt = this.now();
    for (const ms of this.restoreChecksMs) {
      setTimeout(() => {
        if (win.isDestroyed() || !win.isMinimized()) return;
        // A later minimize the user asked for wins over this one.
        if (entry.askedAt > minimizedAt) return;
        const restore = shouldRestore({
          shows: this.shows(entry.widgetId),
          askedAt: entry.askedAt,
          now: minimizedAt,
          keepOnDesktop: this.keepOnDesktop(),
        });
        if (!restore) return;
        try {
          const hwnd = hwndOf(win);
          this.user32.ShowWindow(hwnd, SW_SHOWNOACTIVATE);
          this.keepOverDesktop();
        } catch {
          return;
        }
        this.watchExit();
      }, ms);
    }
  }

  /**
   * Waits until the user leaves "show desktop", then puts the lifted windows back under the apps and the "always on
   * top" states back (see the top). The desktop may come forward only after the widgets are back, so "left" means:
   * the desktop was in front and no longer is, or it never came forward within DESKTOP_WAIT_MS.
   */
  watchExit() {
    if (this.exitWatch) return;
    const started = this.now();
    let sawDesktop = false;
    const desktopInFront = () => {
      let cls = '';
      try {
        cls = this.foregroundClass();
      } catch {
        // looked at again next time
      }
      const onDesktop = Boolean(cls) && DESKTOP_CLASSES.has(cls);
      if (onDesktop) sawDesktop = true;
      return onDesktop;
    };
    desktopInFront();
    this.exitWatch = setInterval(() => {
      const onDesktop = desktopInFront();
      const elapsed = this.now() - started;
      if (elapsed < EXIT_WATCH_MAX_MS && (onDesktop || (!sawDesktop && elapsed < DESKTOP_WAIT_MS))) return;
      clearInterval(this.exitWatch);
      this.exitWatch = null;
      const last = EXIT_FIX_MS[EXIT_FIX_MS.length - 1];
      for (const ms of EXIT_FIX_MS) {
        setTimeout(() => {
          if (this.exitWatch) return; // "show desktop" again: the next exit does this
          this.lower();
          this.fixTopmost();
          if (ms === last) this.lifted.clear();
        }, ms);
      }
    }, EXIT_POLL_MS);
    this.exitWatch.unref?.();
  }

  fixTopmost() {
    for (const [win, entry] of this.entries) {
      if (win.isDestroyed() || !entry.setAlwaysOnTop) continue;
      if (Boolean(win.isAlwaysOnTop()) !== entry.pinned) entry.setAlwaysOnTop(entry.pinned);
    }
  }
}

module.exports = { TaskbarButtons, shouldRestore, withAppWindow, syscommandOf, WS_EX_APPWINDOW };
