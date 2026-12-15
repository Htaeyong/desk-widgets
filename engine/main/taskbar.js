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
// - "Show desktop" (Win+D) minimizes every window that has a taskbar button, and widgets are meant to stay on the
//   desktop. The shell minimizes without WM_SYSCOMMAND, while the taskbar button, the window's own minimize and
//   BrowserWindow.minimize() send SC_MINIMIZE first. So a minimize without SC_MINIMIZE just before it, after which
//   the desktop is in the foreground, is undone without activating the window (SW_SHOWNOACTIVATE). The second Win+D
//   still brings the other apps back (verified). A minimize the user asked for stays.
// - Leaving "show desktop" (the second Win+D, or clicking an app) puts the windows back in their old z-order, and a
//   window put right under a topmost one (a pinned note, a notification card) becomes topmost itself. So once the
//   desktop is no longer in front, each window gets back the "always on top" state its widget last set.

const { DESKTOP_CLASSES } = require('./desktop');

const WM_SYSCOMMAND = 0x0112;
const SC_MINIMIZE = 0xf020;
const GWL_EXSTYLE = -20;
const WS_EX_APPWINDOW = 0x00040000;
const SW_SHOWNOACTIVATE = 4;
// While a restored widget waits for the user to leave "show desktop": how often to look, and for how long at most.
const EXIT_POLL_MS = 250;
const EXIT_WATCH_MAX_MS = 30 * 60 * 1000;
// After leaving it: when to put the "always on top" states back (the shell reorders windows in steps).
const EXIT_FIX_MS = [300, 1000, 2500];
// A minimize this soon after SC_MINIMIZE was asked for (taskbar click, minimize button, code).
const ASKED_MS = 500;
// The shell brings the desktop to the foreground after its minimize, sooner or later (busier PCs later): checked at
// these delays until the window is back or the last check passed.
const RESTORE_CHECKS_MS = [100, 250, 500, 1000, 2000];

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
    };
  } catch {
    // Without FFI: buttons still come and go (Electron), but not for desktop-owned windows and Win+D minimizes them.
    return null;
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
 * Whether a minimize should be undone (pure, unit-tested): the window has a button, nobody asked for the minimize,
 * the widgets are kept on the desktop, and the desktop is in the foreground (Win+D, Win+M).
 */
function shouldRestore({ shows, askedAt, now, keepOnDesktop, foregroundClass, askedMs = ASKED_MS }) {
  if (!shows || !keepOnDesktop) return false;
  if (askedAt && now - askedAt < askedMs) return false;
  return DESKTOP_CLASSES.has(foregroundClass);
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
    if (typeof win.hookWindowMessage === 'function') {
      win.hookWindowMessage(WM_SYSCOMMAND, (wParam) => {
        if (syscommandOf(wParam) === SC_MINIMIZE) entry.askedAt = this.now();
      });
    }
    win.on('show', () => this.apply(win));
    win.on('minimize', () => this.minimized(win, entry));
    win.once('closed', () => this.entries.delete(win));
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
      } catch {
        // Electron's flag below still applies to windows without an owner.
      }
    }
    win.setSkipTaskbar(!on);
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
        let foregroundClass = '';
        try {
          foregroundClass = this.foregroundClass();
        } catch {
          return;
        }
        const restore = shouldRestore({
          shows: this.shows(entry.widgetId),
          askedAt: entry.askedAt,
          now: minimizedAt,
          keepOnDesktop: this.keepOnDesktop(),
          foregroundClass,
        });
        if (!restore) return;
        this.user32.ShowWindow(hwndOf(win), SW_SHOWNOACTIVATE);
        this.watchExit();
      }, ms);
    }
  }

  /** Waits until the desktop is no longer in front, then puts the "always on top" states back (see the top). */
  watchExit() {
    if (this.exitWatch) return;
    const started = this.now();
    this.exitWatch = setInterval(() => {
      let cls = '';
      try {
        cls = this.foregroundClass();
      } catch {
        // looked at again next time
      }
      if (cls && DESKTOP_CLASSES.has(cls) && this.now() - started < EXIT_WATCH_MAX_MS) return;
      clearInterval(this.exitWatch);
      this.exitWatch = null;
      for (const ms of EXIT_FIX_MS) setTimeout(() => this.fixTopmost(), ms);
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
