// 할 일 노트 widget (todonote, #111): a copy of the sticky notes widget (#75, widgets/memo) where a note with a due
// date is a to-do. Separate widget with its own folder (Documents\Desk Widgets\할 일 노트 by default), so both can be
// installed together; the sticky notes widget stays as it is. Windows are the widget's
// own pages (ctx.createWidgetWindow), not theme packages: a memo window needs the dropped files' paths, large pasted
// images and per-window close / pin calls, which the theme host's isolated pages and 64KB call limit do not offer.
// Since #109 all memo windows and the list share one renderer process (ctx.createSharedWidgetWindow, when the engine
// has it): one more note costs ~2 MB instead of ~16 MB. If that process crashes, every note is saved and reopened.
//
// The files are the truth: lib/library.js (folder, names, assets, archive), lib/session.js (saving, outside changes),
// lib/markdown.js + lib/html.js (Markdown <-> sanitized HTML). This file wires windows, menus and settings.
//
// To-do notes (#110 / #111, docs/todonote-design.md): a note with a "due" in its front matter is a to-do. The keys
// are read into the library's index (lib/frontmatter.js), dates and repeats are lib/dates.js, what they mean at a
// time lib/todo.js. Reminder state (shown, snoozed) stays in settings.json, never in the file (design 3.4).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const md = require('./lib/markdown');
const { sanitizeHtml, sanitizeTree } = require('./lib/html');
const { Library, IMAGE_TYPES } = require('./lib/library');
const { MemoSession } = require('./lib/session');
const F = require('./lib/files');
const { moveNotes } = require('./lib/move-notes');
const TM = require('./lib/title-migration');

const SUBFOLDERS = ['보관함', '완료']; // moved along with the notes when the note folder changes
const S = require('./lib/settings');
const D = require('./lib/dates');
const T = require('./lib/todo');
const FM = require('./lib/frontmatter');
const X = require('./lib/external');
const MT = require('./lib/mcp-tools');
const L = require('./lib/lock');

const CHANNEL = 'todonote-widget';
const MEMO_SIZE = { width: 260, height: 240, minWidth: 160, minHeight: 34 };
const LIST_SIZE = { width: 300, height: 420, minWidth: 220, minHeight: 200 };
// A collapsed note is its title row only (#150): the page reports the row's height ('layout'); this is the first guess.
const COLLAPSED_HEIGHT = 32;
const COLLAPSED_LIMITS = { min: 20, max: 80 };
// #150: a collapsed note is also only as wide as its title row (the page measures it), within these bounds and never
// wider than the expanded note. A note this close to the right edge of the screen shrinks toward that edge.
const COLLAPSED_WIDTH = { min: 110, max: 320, fallback: 180 };
const RIGHT_EDGE_GAP = 48;
const MAX_INLINE_IMAGE = 8 * 1024 * 1024; // shown in the window; larger images are kept but shown as a placeholder
const IMAGE_CACHE_BYTES = 48 * 1024 * 1024;
const MENU_DEDUPE_MS = 400;
// Reminders (#111, like the to-do widget): a timer up to the next reminder, at most this long; reminders missed for
// longer than LATE_MS (the PC was off) become one summary card instead.
const REMIND_CHECK_MS = 30000;
const LATE_MS = 12 * 60 * 60 * 1000;
// Completed notes older than the set period go to the Recycle Bin (design 6.2): at start and every 6 hours,
// at most AUTO_DELETE_BATCH at a time.
const AUTO_DELETE_EVERY_MS = 6 * 60 * 60 * 1000;
const AUTO_DELETE_BATCH = 50;
const KEEP_EVENT_TIMEOUT_MS = 10000; // how long "일정 유지" waits for the calendar's answer (#128)
// After the shared renderer crashed the windows come back after this delay, at most CRASH_LIMIT times a minute
// (a page that crashes on load must not loop).
const REOPEN_DELAY_MS = 500;
const CRASH_LIMIT = 3;
// Opening these runs a program: ask first.
const RISKY = /\.(exe|msi|msix|appx|bat|cmd|com|scr|pif|cpl|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|lnk|url|reg|jar|msc|inf|scf|application|appref-ms|gadget|iso|img|vhd|vhdx)$/i;

/** @param {object} ctx  the engine context; deps.electron replaces the electron module in tests */
function create(ctx, deps = {}) {
  const E = () => deps.electron || require('electron');
  const store = ctx.createStore({
    file: path.join(ctx.dataDir, 'settings.json'), defaults: S.DEFAULTS, sanitize: S.sanitize,
    sync: {
      name: 'settings',
      // Window state, open and pinned flags stay on this PC; a note's colour and word wrap (#137) are shared.
      collections: { memos: { map: true, shared: ['color', 'noWrap'] } },
      // Deletion policy is specific to this PC; a remote setting must not discard local notes.
      shared: ['opacity', 'defaultColor', 'fontSize', 'snoozeMinutes', 'allDayRemind', 'reopenRepeat',
        'resetChecks'],
    },
  });
  let running = false;
  let stopping = false;
  let library = null;
  let listWin = null;
  const open = new Map(); // id -> { win, wc, session, focus }; win is null while the window is being opened
  const byContents = new Map(); // webContents id -> { kind: 'memo', id } | { kind: 'list' }
  const created = new Set(); // memos made by "새 노트" in this run (an empty one is removed when closed)
  const imageCache = new Map(); // path -> { mtimeMs, url }
  let imageBytes = 0;
  let watchers = [];
  let scanTimer = null;
  let pollTimer = null;
  let scanning = null;
  let lastMenuAt = 0;
  let searchQuery = '';
  let crashes = []; // times the shared renderer was lost (#109)
  let listOpening = null;
  let remindTimer = null;
  let autoDeleteTimer = null;
  let changedTimer = null;
  const pendingKeeps = new Map(); // "일정 유지" waiting for the calendar: request id -> answer (#128)
  let chipSign = ''; // what the due chips said at the last check (they change with the clock)

  const log = (msg) => console.error(`memo widget: ${msg}`);
  const settings = () => store.load();
  const memoState = (id) => settings().memos[id] || {};
  const setMemoState = (id, patch) => {
    const all = settings().memos;
    store.save({ memos: { ...all, [id]: { ...(all[id] || {}), ...patch } } });
  };
  // The note folder is always on this PC (the user's choice or the default); sync never moves it (#108).
  const notesDir = () => settings().notesDir || S.defaultNotesDir(E().app.getPath('documents'));
  const colorOf = (id) => memoState(id).color || S.fallbackColor(settings().defaultColor);
  // #141: every note this widget creates takes its colour from here, so "random" applies to all ways of making one.
  let lastNewColor = null;
  const nextNewColor = () => (lastNewColor = S.newNoteColor(settings().defaultColor, lastNewColor));
  const alive = (win) => win && !win.isDestroyed();
  const send = (win, name, payload) => alive(win) && win.webContents.send(`${CHANNEL}:event`, name, payload);

  function newLibrary() {
    library = new Library({
      dir: notesDir(),
      ids: { load: () => settings().pathIds, save: (map) => store.save({ pathIds: map }) },
      trash: (file) => E().shell.trashItem(file),
      kdf: deps.kdf,
    });
  }

  // ---- rendering a memo for its window ----

  function imageUrl(file) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return null;
    }
    const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (!type || st.size > MAX_INLINE_IMAGE) return null;
    const hit = imageCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.url;
    const url = `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
    imageCache.set(file, { mtimeMs: st.mtimeMs, url });
    imageBytes += url.length;
    for (const [k, v] of imageCache) {
      if (imageBytes <= IMAGE_CACHE_BYTES) break;
      imageCache.delete(k);
      imageBytes -= v.url.length;
    }
    return url;
  }

  /** An image of an open locked note, decrypted for its window: never cached, never written (#124). */
  function lockedImageUrl(id, name) {
    const type = IMAGE_TYPES[path.extname(String(name)).toLowerCase()];
    if (!type) return null;
    try {
      const asset = library.readLockedAsset(id, name);
      return asset && asset.bytes.length <= MAX_INLINE_IMAGE ? `data:${type};base64,${asset.bytes.toString('base64')}` : null;
    } catch (err) {
      log(`locked image ${id}: ${err.code || err.message}`);
      return null;
    }
  }

  /** The URL of an attachment just added to a note. */
  function assetUrl(id, name) {
    if (library.get(id)?.locked) return lockedImageUrl(id, name);
    const file = library.resolveAsset(id, name);
    return file ? imageUrl(file) : null;
  }

  /** What the window shows of a body: sanitized HTML (Markdown) or the text (.txt). */
  function view(id, body) {
    const m = library.get(id);
    if (!m) return { text: '' };
    if (m.ext !== 'md') return { text: body };
    const assetsDir = library.assetsName(m);
    const ast = md.parse(body);
    const images = new Map();
    for (const ref of md.imageRefs(ast, assetsDir)) {
      let url;
      if (ref.kind === 'asset' && m.locked) url = lockedImageUrl(id, ref.value);
      else {
        const file = ref.kind === 'asset' ? library.resolveAsset(id, ref.value) : library.resolveRelative(id, ref.value);
        url = file && imageUrl(file);
      }
      if (url) images.set(ref.key, url);
    }
    const wikiExists = (target) => Boolean(library.findByTitle(target));
    return { html: sanitizeHtml(md.renderHtml(ast, { assetsDir, images, wikiExists })) };
  }

  const todoView = (m) => T.viewOf(m, Date.now(), { allDayRemind: settings().allDayRemind });

  function meta(id) {
    const m = library.get(id);
    const st = memoState(id);
    return {
      id,
      title: m.title,
      ext: m.ext,
      archived: m.archived,
      done: Boolean(m.done),
      todo: todoView(m),
      autoTitle: Boolean(st.autoTitle),
      locked: Boolean(m.locked),
      unlocked: library.isUnlocked(id),
      lockable: lockable(m),
      lockIcon: lockIconOf(m),
      todoDefaults: { resetChecks: settings().resetChecks, allDayRemind: settings().allDayRemind },
      assetsDir: library.assetsName(m),
      color: colorOf(id),
      wrap: !st.noWrap,
      alwaysOnTop: Boolean(st.alwaysOnTop),
      collapsed: Boolean(st.collapsed),
      conflictCopy: Boolean(m.conflictOf),
      // #149: a minimize button only while the window has a taskbar button to bring it back (engine API 1.12)
      minimizable: taskbarShown(),
    };
  }

  const taskbarShown = () => Boolean(ctx.taskbar?.shows?.());

  /** #149: the setting changed: the buttons follow, and a note minimized before comes back (nothing to restore it from). */
  function taskbarChanged(on) {
    for (const [id, entry] of open) {
      if (!alive(entry.win) || !library.get(id)) continue;
      if (!on && entry.win.isMinimized?.()) entry.win.restore();
      send(entry.win, 'meta', meta(id));
    }
    if (!on && alive(listWin) && listWin.isMinimized?.()) listWin.restore();
    if (alive(listWin) && library) send(listWin, 'list', listView());
  }

  const style = () => ({ opacity: settings().opacity, fontSize: settings().fontSize });
  const lockable = (m) => m.ext === 'md' && !m.locked && !m.archived && !m.done && !m.conflictOf;
  const lockIconOf = (m) => L.lockIcon({ locked: Boolean(m.locked), unlocked: library.isUnlocked(m.id), lockable: lockable(m) });

  // ---- memo windows ----

  function newBounds(near) {
    const { screen } = E();
    if (alive(near)) {
      const b = near.getBounds();
      const wa = screen.getDisplayMatching(b).workArea;
      const x = Math.min(b.x + 28, wa.x + wa.width - MEMO_SIZE.width);
      const y = Math.min(b.y + 28, wa.y + wa.height - MEMO_SIZE.height);
      return { x, y, width: MEMO_SIZE.width, height: MEMO_SIZE.height };
    }
    const wa = screen.getPrimaryDisplay().workArea;
    const n = open.size % 8;
    return { x: Math.round(wa.x + wa.width / 2 - MEMO_SIZE.width / 2 + n * 28), y: Math.round(wa.y + wa.height / 3 + n * 28), width: MEMO_SIZE.width, height: MEMO_SIZE.height };
  }

  /** A window of this widget: in the shared renderer process when the engine offers it (#109), else on its own. */
  function widgetWindow(opts) {
    if (typeof ctx.createSharedWidgetWindow === 'function') return ctx.createSharedWidgetWindow(opts);
    return Promise.resolve(ctx.createWidgetWindow(opts));
  }

  /**
   * Opens a memo's window (or focuses it). The window arrives a moment later; until then entry.win is null and
   * what is sent to it is dropped (the page asks for its content with 'init' once loaded).
   */
  function openMemo(id, { focus = false, near = null } = {}) {
    const m = library.get(id);
    if (!m || m.archived) return null;
    const existing = open.get(id);
    if (existing) {
      if (focus) {
        if (alive(existing.win)) focusWindow(existing.win);
        else existing.focus = true;
      }
      return existing;
    }
    if (!memoState(id).bounds) setMemoState(id, { bounds: newBounds(near) });
    const entry = { win: null, wc: null, session: null, focus };
    entry.session = new MemoSession({
      library,
      id,
      // The session sends Markdown bodies; the window gets them as sanitized HTML.
      send: (name, payload) => send(entry.win, name, name === 'reload' ? view(id, payload.body) : payload),
      onError: (err) => log(`save ${id}: ${err.message}`),
    });
    open.set(id, entry);
    if (!stopping) setMemoState(id, { open: true });
    widgetWindow({
      html: path.join(ctx.dir, 'memo', 'memo.html'),
      preload: path.join(ctx.dir, 'preload.js'),
      size: MEMO_SIZE,
      // #150: a note closed while collapsed opens collapsed: its title row, not its expanded height.
      getBounds: () => {
        const st = memoState(id);
        return st.bounds && st.collapsed ? { ...st.bounds, height: COLLAPSED_HEIGHT } : st.bounds || null;
      },
      saveBounds: (bounds) => setMemoState(id, { bounds }),
    })
      .then((win) => attachMemo(id, entry, win))
      .catch((err) => {
        log(`open ${id}: ${err.message}`);
        if (alive(entry.win)) entry.win.destroy();
        if (open.get(id) !== entry) return;
        open.delete(id);
        entry.session.dispose();
        pushList();
      });
    pushList();
    return entry;
  }

  function attachMemo(id, entry, win) {
    if (open.get(id) !== entry || !running) {
      // Closed, archived or stopped while the window was on its way.
      if (alive(win)) win.destroy();
      return;
    }
    win.setMaximizable(false); // a double click on the title bar must not fill the screen
    const wc = win.webContents;
    entry.win = win;
    entry.wc = wc;
    const { session } = entry;
    byContents.set(wc.id, { kind: 'memo', id });
    if (memoState(id).alwaysOnTop) win.setAlwaysOnTop(true);
    if (memoState(id).collapsed) fitCollapsed(id, entry, true);
    if (entry.focus) win.once('ready-to-show', () => focusWindow(win));
    win.on('system-context-menu', (event) => {
      event.preventDefault();
      memoMenu(id, false);
    });
    win.on('blur', () => autoTitle(id).catch((err) => log(`title ${id}: ${err.message}`)));
    wc.on('render-process-gone', (_event, details) => open.get(id) === entry && rendererGone(details));
    // The shared process died between making this window and here: its crash report came before this listener.
    if (wc.isCrashed?.()) setImmediate(() => open.get(id) === entry && rendererGone({ reason: 'crashed' }));
    win.on('closed', () => {
      byContents.delete(wc.id);
      if (open.get(id) === entry) open.delete(id);
      session.flushSync();
      session.dispose();
      library.forget(id); // a locked note asks for its password again when it opens again (#124)
      if (!stopping) pushList();
    });
    pushList();
  }

  /**
   * The shared renderer crashed (#109): every memo window and the list show nothing. What the pages sent is saved,
   * the windows close and open again in a new process at the same place ("open" in the settings stays true). Keys
   * typed in the last moment before the crash that the page had not sent yet are lost, as with any crashed page.
   * Every window reports the crash; the first report closes all of them, so the others are no longer current.
   */
  function rendererGone(details) {
    if (!running || stopping || details?.reason === 'clean-exit') return; // a normal end (quitting) reopens nothing
    const now = Date.now();
    crashes = [...crashes.filter((t) => now - t < 60000), now];
    const giveUp = crashes.length > CRASH_LIMIT;
    log(`renderer gone (${details?.reason || 'unknown'}); ${giveUp ? 'not reopening again' : 'reopening the notes'}`);
    const ids = [...open.keys()];
    const hadList = alive(listWin);
    stopping = true; // closing for the restart: "open" stays as it is
    try {
      for (const entry of [...open.values()]) {
        entry.session.flushSync();
        stoppingOne(entry);
      }
      if (hadList) {
        listWin.destroy();
        listWin = null;
      }
    } finally {
      stopping = false;
    }
    if (giveUp) return; // they come back with the next start of the widget
    setTimeout(() => {
      if (!running) return;
      for (const id of ids) openMemo(id);
      if (hadList) showList();
    }, REOPEN_DELAY_MS).unref?.();
  }

  function focusWindow(win) {
    if (!alive(win)) return;
    ctx.beforeFocus?.(win);
    if (win.isMinimized?.()) win.restore(); // #149: minimized from its taskbar button or the note's own button
    win.show();
    win.focus();
  }

  /** The user closed a memo window: save, rename from the first line if still automatic, forget an empty new memo. */
  async function closeMemo(id) {
    const entry = open.get(id);
    setMemoState(id, { open: false });
    if (!entry) return;
    await entry.session.flush().catch(() => {});
    await autoTitle(id).catch(() => {});
    const m = library.get(id);
    // Only a body the window has read counts as empty: a window closed before its page loaded removes nothing.
    if (m && !m.locked && created.has(id) && !entry.session.pending && entry.session.diskBody !== null && !entry.session.diskBody.trim() && !library.hasAssets(id)) {
      try {
        fs.unlinkSync(m.file); // an untouched new memo: nothing to keep
        library.memos.delete(id);
        publishChanged(); // it may have had a due (#128)
      } catch {}
    }
    if (alive(entry.win)) entry.win.close();
    else if (open.get(id) === entry) {
      stoppingOne(entry); // closed before its window arrived
      pushList();
    }
  }

  /** A memo still named automatically takes the title of its first line (when the window loses focus or closes). */
  async function autoTitle(id) {
    const entry = open.get(id);
    const m = library.get(id);
    // A locked note never takes a title from its text: the title is plain in the file (#124).
    if (!entry || !m || m.ext !== 'md' || m.locked || !memoState(id).autoTitle || entry.session.conflict || entry.session.missing) return;
    await entry.session.flush();
    const title = F.titleFromText(md.toPlainText(entry.session.diskBody || ''));
    if (title === F.DEFAULT_TITLE || title === m.title || title.toLowerCase() === m.title.replace(/ \(\d+\)$/, '').toLowerCase()) return;
    const before = linkNames(id);
    await library.rename(id, title);
    entry.session.diskHash = (await library.read(id)).hash;
    send(entry.win, 'meta', meta(id));
    await afterRename(id, before);
  }

  /**
   * How other memos link to a memo: its title (null when [[title]] means another memo of the same title, #113) and
   * its file name without extension (relative links; [[file name]] as Obsidian writes it, when it means this memo).
   */
  function linkNames(id) {
    const m = library.get(id);
    if (!m) return null;
    const file = path.basename(m.file, path.extname(m.file));
    const means = (name) => library.findByTitle(name)?.id === id;
    return { title: means(m.title) ? m.title : null, file, wikiFile: means(file) };
  }

  /** After a memo got a new name: links to it in other memos follow ([[옛 이름]] -> [[새 이름]]), the list updates. */
  async function afterRename(id, before) {
    const m = library.get(id);
    const now = m && { title: m.title, file: path.basename(m.file, path.extname(m.file)) };
    if (!m || !before || (now.title === before.title && now.file === before.file)) return pushList();
    const changed = await relinkOthers(before, now, id);
    const entry = open.get(id);
    if (entry && changed) send(entry.win, 'notice', { message: `다른 노트 ${changed}개의 링크를 새 이름으로 고쳤습니다.` });
    pushList();
  }

  /**
   * Rewrites links to a renamed memo in every other Markdown memo (from / to: linkNames()). An open memo is changed
   * through its session (saved first, then shown again); one with keys typed but not sent yet is left alone so nothing
   * typed is lost. Returns how many memos were changed.
   */
  async function relinkOthers(from, to, exceptId) {
    const keys = [from.title, from.file].filter(Boolean).map(md.wikiKey);
    const relink = (body) => md.relinkTitle(body, from.title, to.title, from.file, to.file, from.wikiFile);
    let changed = 0;
    for (const other of library.list()) {
      if (other.id === exceptId || other.ext !== 'md' || other.tooBig || !(other.links || []).some((k) => keys.includes(k))) continue;
      try {
        const entry = open.get(other.id);
        if (entry) {
          await entry.session.flush();
          if (entry.session.hasLocalEdits() || entry.session.conflict || entry.session.missing) continue;
          const before = entry.session.diskBody ?? (await library.read(other.id)).body;
          const after = relink(before);
          if (after === before) continue;
          entry.session.diskHash = await library.write(other.id, after);
          entry.session.diskBody = after;
          send(entry.win, 'reload', view(other.id, after));
        } else {
          const { body } = await library.read(other.id);
          const after = relink(body);
          if (after === body) continue;
          await library.write(other.id, after);
        }
        changed++;
      } catch (err) {
        log(`relink ${other.id}: ${err.message}`);
      }
    }
    return changed;
  }

  async function newMemo(near = null) {
    const m = await library.create({ title: F.DEFAULT_TITLE });
    created.add(m.id);
    setMemoState(m.id, { autoTitle: true, color: nextNewColor() });
    openMemo(m.id, { focus: true, near });
    pushList();
    return m.id;
  }

  async function renameMemo(id, title) {
    const entry = open.get(id);
    if (entry) await entry.session.flush();
    const before = linkNames(id);
    await library.rename(id, title);
    setMemoState(id, { autoTitle: false });
    if (entry) {
      entry.session.diskHash = (await library.read(id)).hash;
      send(entry.win, 'meta', meta(id));
    }
    await afterRename(id, before);
    return meta(id);
  }

  function setColor(id, color) {
    if (!S.COLORS.includes(color)) return;
    setMemoState(id, { color });
    const entry = open.get(id);
    if (entry) send(entry.win, 'meta', meta(id));
    pushList();
  }

  /** Word wrap of one note (#137): off shows long lines in full with a sideways scroll bar. */
  function setWrap(id, on) {
    setMemoState(id, { noWrap: !on });
    const entry = open.get(id);
    if (entry && library.get(id)) send(entry.win, 'meta', meta(id));
  }

  function setPinned(id, on) {
    setMemoState(id, { alwaysOnTop: Boolean(on) });
    const entry = open.get(id);
    if (entry && alive(entry.win)) {
      entry.win.setAlwaysOnTop(Boolean(on));
      send(entry.win, 'meta', meta(id));
    }
  }

  /** The height of a collapsed note: its title row as the page measured it (#150). */
  function collapsedHeight(entry) {
    const h = Math.round(Number(entry?.headHeight));
    return Number.isFinite(h) && h > 0 ? Math.min(COLLAPSED_LIMITS.max, Math.max(COLLAPSED_LIMITS.min, h)) : COLLAPSED_HEIGHT;
  }

  /** The width of a collapsed note: its title row as the page measured it (#150). */
  function collapsedWidth(entry, st) {
    const w = Math.round(Number(entry?.titleRowWidth));
    const max = Math.min(COLLAPSED_WIDTH.max, st.expandedWidth || COLLAPSED_WIDTH.max);
    const want = Number.isFinite(w) && w > 0 ? w : COLLAPSED_WIDTH.fallback;
    return Math.max(COLLAPSED_WIDTH.min, Math.min(max, want));
  }

  /** Bounds moved fully onto the work area of their display (an expanded note must not leave the screen). */
  function onScreen(b) {
    const wa = E().screen.getDisplayMatching(b).workArea;
    const width = Math.min(b.width, wa.width);
    const height = Math.min(b.height, wa.height);
    return {
      x: Math.min(Math.max(b.x, wa.x), wa.x + wa.width - width),
      y: Math.min(Math.max(b.y, wa.y), wa.y + wa.height - height),
      width,
      height,
    };
  }

  /**
   * #150: a collapsed note is only its title row: the title, its due dot and the expand button, as high and as wide as
   * the page measured that row. It keeps its top-left corner, or its top-right one when it was at the right edge of the
   * screen. It cannot be resized while collapsed (a resizable frameless window is kept at least about 39 px high by
   * Windows, which left a strip under the title); it can still be dragged. Expanding gives back the size from before.
   */
  function fitCollapsed(id, entry, on) {
    if (!alive(entry.win)) return;
    const st = memoState(id);
    const b = entry.win.getBounds();
    if (on) {
      const h = collapsedHeight(entry);
      const w = collapsedWidth(entry, st);
      entry.win.setResizable(false);
      entry.win.setMinimumSize(COLLAPSED_WIDTH.min, h);
      entry.win.setBounds({ x: st.collapsedRight ? b.x + b.width - w : b.x, y: b.y, width: w, height: h });
    } else {
      entry.win.setMinimumSize(MEMO_SIZE.minWidth, MEMO_SIZE.minHeight);
      entry.win.setResizable(true);
    }
  }

  function setCollapsed(id, on) {
    const entry = open.get(id);
    const st = memoState(id);
    if (!entry || !alive(entry.win) || Boolean(st.collapsed) === Boolean(on)) return;
    const b = entry.win.getBounds();
    if (on) {
      const wa = E().screen.getDisplayMatching(b).workArea;
      const collapsedRight = wa.x + wa.width - (b.x + b.width) <= RIGHT_EDGE_GAP;
      setMemoState(id, { collapsed: true, expandedHeight: b.height, expandedWidth: b.width, collapsedRight });
      fitCollapsed(id, entry, true);
    } else {
      setMemoState(id, { collapsed: false });
      fitCollapsed(id, entry, false);
      const width = Math.max(st.expandedWidth || MEMO_SIZE.width, MEMO_SIZE.minWidth);
      const height = Math.max(st.expandedHeight || MEMO_SIZE.height, 80);
      const x = st.collapsedRight ? b.x + b.width - width : b.x;
      entry.win.setBounds(onScreen({ x, y: b.y, width, height }));
    }
    send(entry.win, 'meta', meta(id));
  }

  async function archiveMemo(id) {
    const entry = open.get(id);
    if (entry) {
      await entry.session.flush();
      setMemoState(id, { open: false });
      stoppingOne(entry);
    }
    await library.archive(id);
    todosChanged(); // its own move: the folder scan sees nothing new, so the calendar has to be told here (#128)
  }

  // Closes a window without the "user closed it" steps (already saved).
  function stoppingOne(entry) {
    const id = [...open.entries()].find(([, e]) => e === entry)?.[0];
    open.delete(id);
    if (entry.wc) byContents.delete(entry.wc.id);
    entry.session.dispose();
    if (id) library.forget(id);
    if (alive(entry.win)) entry.win.destroy();
  }

  async function restoreMemo(id) {
    await library.restore(id);
    todosChanged(); // (#128) see archiveMemo
  }

  /**
   * What deleting this note means for the calendar (#128):
   * "" no deadline shown or shared, "keep" the calendar can copy it, "old" a calendar without the copy,
   * "unavailable" the user shares but no calendar is there to take a copy right now.
   */
  function calendarLinkOf(m) {
    const shown = m.todo?.due && !m.todo.completedAt && !m.done && !m.archived && !m.conflictOf;
    if (!shown || !settings().shareCalendar || !ctx.integrations?.status) return '';
    const st = ctx.integrations.status('calendar');
    if (!st?.running || !st.peerEnabled) return 'unavailable';
    return st.capabilities?.includes('note-keep-event') ? 'keep' : 'old';
  }

  /**
   * "일정 유지" (#128): asks the calendar to copy the note's title and due into 내 캘린더. No engine route goes from
   * here to the calendar (engines 1.1.1+ have to work), so the request rides on notes.changed and the answer comes
   * back through notes.snapshot. Only the plain front matter is sent, never the body. Resolves { ok, message? }.
   */
  function keepOnCalendar(m) {
    return new Promise((resolve) => {
      const requestId = crypto.randomBytes(12).toString('hex');
      const timer = setTimeout(() => settleKeep(requestId, { ok: false, message: '캘린더가 응답하지 않습니다.' }), KEEP_EVENT_TIMEOUT_MS);
      timer.unref?.();
      pendingKeeps.set(requestId, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      const { id, title, dueAt, dateOnly } = T.snapshotItem(m);
      const sent = ctx.integrations.publish?.('notes.changed', { keep: { requestId, task: { id, title, dueAt, dateOnly } } });
      if (!sent) settleKeep(requestId, { ok: false, message: '캘린더에 요청을 보내지 못했습니다.' });
    });
  }

  function settleKeep(requestId, answer) {
    const done = pendingKeeps.get(requestId);
    if (!done) return;
    pendingKeeps.delete(requestId);
    done(answer);
  }

  /** A message on the window the user acted in: the note's status line, or the list's notice. */
  function tellUser(win, message) {
    if (win && win !== listWin && alive(win)) send(win, 'save-error', { message });
    else listNotice(message);
  }

  async function trashMemo(id, parent) {
    const m = library.get(id);
    if (!m) return false;
    const link = calendarLinkOf(m);
    const assets = library.hasAssets(id) ? '노트 파일과 이미지·첨부 폴더를 휴지통으로 옮깁니다. 휴지통에서 되살릴 수 있습니다.' : '휴지통에서 되살릴 수 있습니다.';
    const about = {
      '': assets,
      keep: `이 노트의 마감이 캘린더에 표시되어 있습니다.\n일정도 지우기: 노트를 휴지통으로 옮기면 캘린더의 표시도 사라집니다.\n일정 유지: 같은 제목과 날짜의 일정을 내 캘린더에 복사한 뒤 노트를 휴지통으로 옮깁니다. 본문은 복사하지 않습니다.${m.todo?.rule ? ' 반복 노트는 지금 회차만 복사합니다.' : ''}\n${assets}`,
      old: `캘린더의 마감 표시도 함께 사라집니다. 일정으로 남기려면 캘린더 위젯을 업데이트한 뒤 지우세요.\n${assets}`,
      unavailable: `캘린더 위젯이 없거나 꺼져 있어 일정으로 남길 수 없습니다. 남기려면 캘린더를 켠 뒤 지우세요.\n${assets}`,
    }[link];
    const buttons = link === 'keep' ? ['일정도 지우기', '일정 유지', '취소'] : ['휴지통으로', '취소'];
    const cancel = buttons.length - 1;
    const answer = await ctx.confirm(parent, {
      type: 'warning',
      title: '할 일 노트',
      message: `"${m.title}" 노트를 휴지통으로 옮길까요?`,
      detail: about,
      buttons,
      defaultId: cancel,
      cancelId: cancel,
      noLink: true,
    });
    if (answer === cancel || !Number.isInteger(answer)) return false;
    const entry = open.get(id);
    if (entry) await entry.session.flush().catch(() => {});
    const keep = link === 'keep' && answer === 1;
    if (keep) {
      // The copy comes first: when it fails the note stays and nothing is lost.
      const latest = library.get(id) || m;
      const copied = latest.todo?.due ? await keepOnCalendar(latest) : { ok: true };
      if (!copied.ok) {
        tellUser(parent, `일정을 복사하지 못해 노트를 지우지 않았습니다. ${copied.message || ''}`.trim());
        return false;
      }
    }
    if (!library.get(id)) {
      pushList();
      return false;
    }
    try {
      if (open.get(id)) stoppingOne(open.get(id));
      await library.trash(id);
    } catch (err) {
      if (!keep) throw err;
      tellUser(listWin, '일정은 내 캘린더에 복사했지만 노트를 휴지통으로 옮기지 못했습니다.');
      pushList();
      return false;
    }
    const all = { ...settings().memos };
    delete all[id];
    store.save({ memos: all });
    todosChanged(); // (#128) see archiveMemo; the calendar drops the deadline right away
    return true;
  }

  async function convertToMd(id) {
    const entry = open.get(id);
    if (entry) await entry.session.flush();
    await library.convertToMd(id);
    setMemoState(id, { autoTitle: false });
    if (entry) {
      const { body } = await entry.session.load();
      send(entry.win, 'meta', meta(id));
      send(entry.win, 'reload', view(id, body));
    }
    pushList();
  }

  // ---- password-locked notes (#124, docs/todonote-lock-design.md) ----
  // The file is always encrypted; the window shows the text from memory until it closes. Front matter (title, due) is
  // plain, so the list, [[links]], reminders and the calendar keep working on a locked note.

  const lockFailure = (err) => {
    if (err instanceof L.LockError) return { ok: false, code: err.code, message: err.message };
    throw err;
  };

  /** The window's text is on disk and nothing is waiting for a decision. */
  async function windowSettled(entry) {
    await entry.session.flush();
    return !(entry.session.hasLocalEdits() || entry.session.conflict || entry.session.missing);
  }

  /** "암호로 잠그기": the file becomes ciphertext, the window keeps showing the text. */
  async function lockMemo(id, entry, password) {
    const m = library.get(id);
    if (!m || !lockable(m)) return { ok: false, message: '이 노트는 잠글 수 없습니다.' };
    const problem = L.passwordProblem(password);
    if (problem) return { ok: false, message: problem };
    if (!(await windowSettled(entry))) return { ok: false, message: '저장하지 않은 내용이 있어 잠그지 못했습니다. 잠시 뒤 다시 해 주세요.' };
    const r = await library.lock(id, password);
    entry.session.diskHash = r.hash;
    imageCache.clear(); // it may hold this note's images, decoded from the plain files
    imageBytes = 0;
    setMemoState(id, { autoTitle: false }); // the first line must not become the plain title
    created.delete(id);
    await library.purgePlainBackups().catch((err) => log(`backups: ${err.message}`));
    todosChanged(id);
    const copies = library.conflictCopies(id);
    const notes = [
      r.left.length ? `다른 프로그램이 쓰고 있어 평문 첨부를 지우지 못했습니다: ${r.left.join(', ')}. 다음에 열 때 다시 암호화합니다.` : '',
      copies ? `이 노트의 충돌 사본 ${copies}개는 평문으로 남아 있습니다. 필요 없으면 지워 주세요.` : '',
    ].filter(Boolean);
    return { ok: true, meta: meta(id), notice: notes.join(' ') };
  }

  /** The password of a locked window: the text comes back to the window. */
  async function unlockMemo(id, entry, password) {
    if (typeof password !== 'string' || !password) return { ok: false, code: 'wrong-password', message: '암호를 넣어 주세요.' };
    try {
      await library.unlock(id, password);
      const { body } = await entry.session.load();
      entry.ready = true;
      return { ok: true, meta: meta(id), ...view(id, body) };
    } catch (err) {
      library.forget(id);
      return lockFailure(err);
    }
  }

  async function changeLockPassword(id, entry, current, next) {
    const problem = L.passwordProblem(next);
    if (problem) return { ok: false, message: problem };
    if (!(await windowSettled(entry))) return { ok: false, message: '저장하지 않은 내용이 있어 바꾸지 못했습니다. 잠시 뒤 다시 해 주세요.' };
    try {
      entry.session.diskHash = await library.changePassword(id, String(current), next);
      return { ok: true, meta: meta(id) };
    } catch (err) {
      return lockFailure(err);
    }
  }

  /** "잠금 풀기": asks the password again even though the window is open; the note is plain again for good. */
  async function removeLock(id, entry, password) {
    if (!(await windowSettled(entry))) return { ok: false, message: '저장하지 않은 내용이 있어 풀지 못했습니다. 잠시 뒤 다시 해 주세요.' };
    try {
      const r = await library.removeLock(id, String(password));
      entry.session.diskHash = r.hash;
      entry.session.diskBody = r.body;
      todosChanged(id);
      return { ok: true, meta: meta(id), ...view(id, r.body) };
    } catch (err) {
      return lockFailure(err);
    }
  }

  /**
   * The window's key no longer fits the file, or a window showing plain text finds the note locked (done on another
   * PC): text not on disk yet goes to a copy, the window closes and opens again asking for the password.
   */
  function reopenLocked(id, entry) {
    entry.session.conflict = entry.session.conflict || {};
    entry.session.flushSync();
    stoppingOne(entry);
    openMemo(id);
    listNotice('다른 PC에서 노트의 잠금이 바뀌어 창을 다시 열었습니다.');
  }

  /** A locked note's attachment leaves only where the user chooses: no plain temporary file for another program. */
  async function exportLockedAsset(id, name, win) {
    const asset = library.readLockedAsset(id, name);
    if (!asset) return { ok: false, message: '첨부 파일을 찾을 수 없습니다.' };
    const res = await E().dialog.showSaveDialog(win, { title: '첨부 파일을 평문으로 저장', defaultPath: path.join(E().app.getPath('documents'), path.basename(asset.name)) });
    if (!res || res.canceled || !res.filePath) return { ok: false };
    await F.writeFileAtomic(res.filePath, asset.bytes);
    return { ok: true, saved: path.basename(res.filePath) };
  }

  // ---- to-do notes (#111) ----

  /** After a note's to-do changed (here or outside): the window, the list, reminders and the calendar follow. */
  function todosChanged(id = null) {
    const entry = id && open.get(id);
    if (entry && library.get(id)) send(entry.win, 'meta', meta(id));
    pushList();
    schedule();
    publishChanged();
  }

  // ---- integrations (#111, design 8; engine API 1.7, the routes in engine/main/widgets.js) ----

  /** The calendar reads the whole snapshot again on "notes.changed" (coalesced; only when the user shares). */
  function publishChanged() {
    if (!running || !settings().shareCalendar || changedTimer) return;
    changedTimer = setTimeout(() => {
      changedTimer = null;
      if (running) ctx.integrations?.publish?.('notes.changed', {});
    }, 300);
    changedTimer.unref?.();
  }

  const RECEIVE = { dooray: 'receiveDooray', mail: 'receiveMail' };
  const integrationOff = { ok: false, message: '할 일 노트 설정에서 이 연동을 켜 주세요.' };

  /** notes.addExternal: a note with the Dooray task / mail (design 8.2); an item already noted opens that note. */
  async function addExternal(input, info) {
    const sourceId = info?.sourceId;
    if (!RECEIVE[sourceId]) return { ok: false, message: '알 수 없는 출처입니다.' };
    if (!settings()[RECEIVE[sourceId]]) return integrationOff;
    const n = X.externalNote(sourceId, input);
    if (n.error) return { ok: false, message: n.error };
    const existing = library.list().find((m) => m.todo?.source === sourceId && m.todo.sourceId === n.fm['source-id'] && !m.conflictOf);
    if (existing) {
      if (!existing.archived) openMemo(existing.id, { focus: true });
      return { ok: true, result: { existing: true, id: existing.id, title: existing.title } };
    }
    const m = await library.create({ title: n.title, body: n.body, fm: n.fm });
    setMemoState(m.id, { autoTitle: false, color: nextNewColor() });
    openMemo(m.id, { focus: true });
    todosChanged(m.id);
    return { ok: true, result: { existing: false, id: m.id, title: m.title } };
  }

  /** notes.snapshot for the calendar: every note with a due (done ones too, the calendar hides them or not). */
  function snapshot(input, info) {
    if (info?.sourceId !== 'calendar' || !settings().shareCalendar) return integrationOff;
    // The calendar's answer to "일정 유지" (#128): the one call back that every engine since 1.1.1 allows.
    const kept = input?.keepResult;
    if (typeof kept?.requestId === 'string') settleKeep(kept.requestId, { ok: kept.ok === true, message: typeof kept.message === 'string' ? kept.message : '' });
    const tasks = library.list().filter((m) => m.todo?.due && !m.archived && !m.conflictOf).map(T.snapshotItem);
    return { ok: true, result: { tasks } };
  }

  /** notes.updateDue from the calendar: only the due line changes (through the open window's session, if any). */
  async function updateDueExternal(input, info) {
    if (info?.sourceId !== 'calendar' || !settings().shareCalendar) return integrationOff;
    const id = typeof input?.taskId === 'string' ? input.taskId : '';
    const m = library.get(id);
    if (!m || m.ext !== 'md' || !m.todo?.due) return { ok: false, message: '노트를 찾을 수 없습니다.' };
    const due = X.dueFromMs(input?.dueAt, input?.dateOnly === true);
    if (!due) return { ok: false, message: '날짜가 올바르지 않습니다.' };
    await changeTodo(id, { due: D.formatDueValue(due) });
    setMemoState(id, { remindedFor: undefined, snoozedUntil: undefined });
    todosChanged(id);
    return { ok: true, result: { task: T.snapshotItem(library.get(id)) } };
  }

  /** notes.open: the calendar's "노트 열기", Dooray / Mail opening a note they made. */
  function openFromPartner(input, info) {
    if (!['calendar', 'dooray', 'mail'].includes(info?.sourceId)) return { ok: false };
    const m = library.get(typeof input?.id === 'string' ? input.id : '');
    if (!m || m.archived) return { ok: false, message: '노트를 찾을 수 없습니다.' };
    openMemo(m.id, { focus: true });
    return { ok: true };
  }

  /** What each partner needs for the settings window (installed, running, its own setting). */
  function integrationStatus() {
    const peer = (id) => {
      const st = ctx.integrations?.status?.(id);
      return { brokerAvailable: Boolean(ctx.integrations?.expose && st?.brokerAvailable), installed: Boolean(st?.installed), running: Boolean(st?.running), peerEnabled: Boolean(st?.peerEnabled), engineApi: st?.engineApi || '' };
    };
    return { dooray: peer('dooray'), mail: peer('mail'), calendar: peer('calendar') };
  }

  /**
   * "가져오기" in the settings (design 9.4): the engine reads the frozen to-do widget's data (read only) and hands
   * it over; the notes are made here. The to-do widget's data stays as it was.
   */
  async function importTodo({ includeDone = false } = {}) {
    if (typeof ctx.integrations?.importLegacy !== 'function') return { ok: false, message: '가져오려면 Desk Widgets를 업데이트하세요(엔진 API 1.7 이상).' };
    if (!library) return { ok: false, message: '할 일 노트 위젯을 켠 뒤 다시 해 주세요.' };
    const r = await ctx.integrations.importLegacy('todo');
    if (!r?.ok) return { ok: false, message: '할 일 목록 위젯의 데이터를 읽지 못했습니다.' };
    const done = new Set(library.list().filter((m) => m.todo?.source === 'todo' && m.todo.sourceId).map((m) => m.todo.sourceId));
    const plan = X.importPlan(r.result, { includeDone: Boolean(includeDone), has: (key) => done.has(key) });
    let notes = 0;
    let lists = 0;
    for (const n of plan) {
      const m = await library.create({ title: n.title, body: n.body, fm: n.fm, folder: n.folder });
      setMemoState(m.id, { autoTitle: false, color: nextNewColor() });
      if (n.kind === 'list') lists++;
      else notes++;
    }
    if (plan.length) todosChanged();
    if (!plan.length) return { ok: true, notes, lists, message: r.result.tasks.length ? '가져올 새 할 일이 없습니다(이미 가져왔거나 완료한 할 일뿐입니다).' : '할 일 목록 위젯에 할 일이 없습니다.' };
    return { ok: true, notes, lists, message: `노트 ${notes}개, 체크 목록 노트 ${lists}개를 만들었습니다 · 할 일 목록 위젯은 위젯 관리에서 끌 수 있습니다.` };
  }

  function applyIntegrationSettings() {
    const s = settings();
    ctx.integrations?.setEnabled?.('dooray', s.receiveDooray);
    ctx.integrations?.setEnabled?.('mail', s.receiveMail);
    ctx.integrations?.setEnabled?.('calendar', s.shareCalendar);
  }

  function startIntegrations() {
    const broker = ctx.integrations;
    if (!broker?.expose) return;
    applyIntegrationSettings();
    broker.expose('notes.addExternal', addExternal);
    broker.expose('notes.snapshot', snapshot);
    broker.expose('notes.updateDue', updateDueExternal);
    broker.expose('notes.open', openFromPartner);
    for (const peer of ['dooray', 'mail', 'calendar']) broker.onStatus?.(peer, () => ctx.sendToSettings?.('integration-status', integrationStatus()));
  }

  // ---- "AI 도우미 연결 (MCP)" (#120, docs/claude-mcp-design.md 5; engine API 1.10) ----
  // The engine decides which tools the user's MCP client sees (writes only when allowed), checks inputs, queues
  // writes, shows a card per write with "되돌리기" and keeps the log. Here every write goes through the same functions
  // as the note windows (changeTodo, setDue, completeMemo, ...); there is no tool that deletes, archives or rewrites.

  const MCP_BUSY = '노트 창에 저장하지 않은 내용이 있거나 바깥 변경을 정리하는 중이라 바꾸지 않았습니다. 잠시 뒤 다시 하거나 노트 창의 안내대로 정리해 주세요.';
  const UNDO_KEYS = ['due', 'repeat', 'remind', 'reset-checks', 'completed'];

  function mcpNote(id, { write = false } = {}) {
    const m = library?.get(typeof id === 'string' ? id : '');
    if (!m || !MT.readable(m)) throw new Error('노트를 찾을 수 없습니다. 목록·검색 결과의 id를 써 주세요.');
    if (write && !MT.writable(m)) throw new Error(m.archived ? '보관함의 노트는 바꿀 수 없습니다.' : 'Markdown(.md) 노트만 바꿀 수 있습니다.');
    return m;
  }

  /** An open window first saves what it has; typing not saved yet or an outside change to decide: refuse (design 5.4). */
  async function mcpWindowSettled(id) {
    const entry = open.get(id);
    if (!entry) return;
    await entry.session.flush();
    if (entry.session.hasLocalEdits() || entry.session.conflict || entry.session.missing) throw new Error(MCP_BUSY);
  }

  async function mcpKeys(id) {
    const r = await library.read(id);
    return Object.fromEntries(UNDO_KEYS.map((k) => [k, FM.getValue(r.fmLines || [], k) ?? null]));
  }

  /** The undo of set_due / postpone / clear_due / reopen: the old to-do keys and the old folder. */
  async function mcpRestoreKeys(id, keys, wasDone) {
    if (!library.get(id)) throw new Error('노트가 없어졌습니다.');
    await mcpWindowSettled(id);
    await changeTodo(id, keys);
    const m = library.get(id);
    if (wasDone && !m.done) {
      const entry = open.get(id);
      if (entry) {
        setMemoState(id, { open: false });
        stoppingOne(entry);
      }
      await library.complete(id);
    } else if (!wasDone && m.done) await library.restore(id);
    setMemoState(id, { remindedFor: undefined, snoozedUntil: undefined, reopen: false });
    todosChanged(id);
  }

  const mcpItem = (id) => MT.itemOf(library.get(id), Date.now());
  const mcpOpen = (id) => () => {
    const m = library.get(id);
    if (m && !m.archived) openMemo(id, { focus: true });
  };
  const dueText = (due) => D.describeDue(due, Date.now());

  /** A body write (append, check_item): only when the file is still what read_note saw. */
  async function mcpBodyWrite(id, expectHash, change) {
    await mcpWindowSettled(id);
    const before = await library.read(id);
    if (before.hash !== expectHash) throw new Error('노트가 읽은 뒤 바뀌었습니다. read_note로 다시 읽은 뒤 해 주세요.');
    const next = change(before.body);
    if (next === null) return null;
    const r = await changeTodo(id, {}, next);
    todosChanged(id);
    return {
      hash: r.hash,
      undo: async () => {
        if (!library.get(id)) throw new Error('노트가 없어졌습니다.');
        await mcpWindowSettled(id);
        const now = await library.read(id);
        if (now.body !== next) throw new Error('그 뒤 노트가 바뀌어 되돌리지 않았습니다.');
        await changeTodo(id, {}, before.body);
        todosChanged(id);
      },
    };
  }

  const MCP_RUN = {
    list_todos: (input) => ({ data: MT.listTodos(library.list(), input, Date.now()) }),
    search_notes: (input) => ({ data: MT.searchNotes(library.list(), input, Date.now()) }),
    read_note: async (input) => {
      const m = mcpNote(input.id);
      return { data: MT.readNote(m, await library.read(m.id), input, Date.now()) };
    },
    parse_date: (input) => {
      const r = MT.parseWhen(input.text, Date.now());
      if (!r) return { data: { ok: false, message: '읽을 수 없는 날짜입니다.' } };
      return { data: { ok: true, due: D.formatDueValue(r.due), repeat: r.rule ? D.formatRepeat(r.rule) : null, preview: dueText(r.due) } };
    },
    set_due: async (input) => {
      const m = mcpNote(input.id, { write: true });
      const r = MT.parseWhen(input.when, Date.now());
      if (!r) throw new Error(`"${input.when}"을(를) 날짜로 읽을 수 없습니다.`);
      const repeat = input.repeat !== undefined ? input.repeat : r.rule ? D.formatRepeat(r.rule) : undefined;
      await mcpWindowSettled(m.id);
      const old = await mcpKeys(m.id);
      const wasDone = Boolean(m.done);
      const res = await setDue(m.id, { due: D.formatDueValue(r.due), repeat, remind: input.remind });
      if (!res.ok) throw new Error(res.message);
      const item = mcpItem(m.id);
      return {
        data: { ok: true, note: item },
        summary: `${item.title} 마감 → ${dueText(r.due)}${item.repeat ? ` · ↻ ${item.repeat}` : ''}`,
        undo: () => mcpRestoreKeys(m.id, old, wasDone),
        open: mcpOpen(m.id),
      };
    },
    postpone: async (input) => {
      const m = mcpNote(input.id, { write: true });
      if (!m.todo?.due) throw new Error('마감이 없는 노트입니다. set_due를 써 주세요.');
      if (m.done || m.todo.completedAt) throw new Error('이미 완료한 노트입니다.');
      const days = (input.days || 0) + (input.weeks || 0) * 7;
      if (!days) throw new Error('days 또는 weeks가 필요합니다.');
      const due = { ...m.todo.due, date: D.addDays(m.todo.due.date, days) };
      await mcpWindowSettled(m.id);
      const old = await mcpKeys(m.id);
      const res = await setDue(m.id, { due: D.formatDueValue(due) });
      if (!res.ok) throw new Error(res.message);
      const item = mcpItem(m.id);
      return {
        data: { ok: true, note: item },
        summary: `${item.title} ${days % 7 === 0 ? `${days / 7}주` : `${days}일`} 미룸 → ${dueText(due)}`,
        undo: () => mcpRestoreKeys(m.id, old, false),
        open: mcpOpen(m.id),
      };
    },
    clear_due: async (input) => {
      const m = mcpNote(input.id, { write: true });
      if (!m.todo?.due) throw new Error('마감이 없는 노트입니다.');
      await mcpWindowSettled(m.id);
      const old = await mcpKeys(m.id);
      const wasDone = Boolean(m.done);
      await clearDue(m.id);
      return { data: { ok: true, note: mcpItem(m.id) }, summary: `${m.title} 마감 지움`, undo: () => mcpRestoreKeys(m.id, old, wasDone), open: mcpOpen(m.id) };
    },
    complete: async (input) => {
      const m = mcpNote(input.id, { write: true });
      await mcpWindowSettled(m.id);
      const r = await completeMemo(m.id, { announce: false });
      if (!r.ok) throw new Error(r.message);
      const u = undos.get(m.id);
      return {
        data: { ok: true, repeat: r.repeat, next: r.repeat ? r.nextText : null, checks_cleared: r.reset, note: mcpItem(m.id) },
        summary: r.repeat ? `${r.title} 완료 · 다음 ${r.nextText}` : `${r.title} 완료 (완료 폴더로)`,
        undo: u ? async () => {
          if (!library.get(m.id)) throw new Error('노트가 없어졌습니다.');
          await mcpWindowSettled(m.id);
          await applyCompletionUndo(m.id, u);
          todosChanged(m.id);
        } : null,
        open: mcpOpen(m.id),
      };
    },
    reopen: async (input) => {
      const m = mcpNote(input.id, { write: true });
      if (!m.done && !m.todo?.completedAt) throw new Error('완료한 노트가 아닙니다.');
      await mcpWindowSettled(m.id);
      const old = await mcpKeys(m.id);
      const wasDone = Boolean(m.done);
      const r = await uncompleteMemo(m.id, { openWindow: false });
      if (!r.ok) throw new Error(r.message);
      return { data: { ok: true, note: mcpItem(m.id) }, summary: `${m.title} 완료 취소`, undo: () => mcpRestoreKeys(m.id, old, wasDone), open: mcpOpen(m.id) };
    },
    create_note: async (input) => {
      let fm = null;
      let due = null;
      if (input.when) {
        const r = MT.parseWhen(input.when, Date.now());
        if (!r) throw new Error(`"${input.when}"을(를) 날짜로 읽을 수 없습니다.`);
        due = r.due;
        fm = T.duePatch({ due: D.formatDueValue(r.due), repeat: r.rule ? D.formatRepeat(r.rule) : undefined });
      }
      const m = await library.create({ title: input.title, body: input.body ? `${String(input.body).replace(/\r\n?/g, '\n').replace(/\s+$/, '')}\n` : '', fm });
      setMemoState(m.id, { autoTitle: false, color: nextNewColor() });
      todosChanged(m.id);
      return {
        data: { ok: true, note: mcpItem(m.id) },
        summary: `새 노트 "${m.title}"${due ? ` · 마감 ${dueText(due)}` : ''}`,
        // Not deleted: the new note goes to the archive (보관함).
        undo: async () => {
          if (!library.get(m.id)) throw new Error('노트가 없어졌습니다.');
          await archiveMemo(m.id);
        },
        open: mcpOpen(m.id),
      };
    },
    append: async (input) => {
      const m = mcpNote(input.id, { write: true });
      const r = await mcpBodyWrite(m.id, input.expect_hash, (body) => MT.appendTo(body, input.text));
      const line = String(input.text).split('\n')[0].slice(0, 60);
      return { data: { ok: true, hash: r.hash }, summary: `${m.title}에 덧붙임: ${line}`, undo: r.undo, open: mcpOpen(m.id) };
    },
    check_item: async (input) => {
      const m = mcpNote(input.id, { write: true });
      let item = null;
      const r = await mcpBodyWrite(m.id, input.expect_hash, (body) => {
        item = MT.checklistOf(body)[input.index];
        if (!item) throw new Error(`${input.index}번 체크 항목이 없습니다. read_note의 checklist index를 써 주세요.`);
        if (item.done === input.done) return null;
        return MT.setCheck(body, input.index, input.done);
      });
      if (!r) return { data: { ok: true, changed: false }, unchanged: true };
      return { data: { ok: true, changed: true, hash: r.hash }, summary: `${m.title}: "${item.text.slice(0, 40)}" ${input.done ? '체크' : '체크 해제'}`, undo: r.undo, open: mcpOpen(m.id) };
    },
  };

  /** Engines before API 1.10 have no ctx.mcp: nothing to do (the widget works as before). The engine drops them on stop. */
  function startMcp() {
    ctx.mcp?.registerTools?.(MT.TOOLS.map((tool) => ({ ...tool, run: (input) => MCP_RUN[tool.name](input) })));
  }

  // ---- reminders (design 2.3, 7) ----

  const remindOptions = () => ({ allDayRemind: settings().allDayRemind, lateMs: LATE_MS, state: memoState });

  /** The timer up to the next reminder (at most REMIND_CHECK_MS, so chips and a changed clock are seen). */
  function schedule() {
    clearTimeout(remindTimer);
    remindTimer = null;
    if (!running || !library) return;
    const now = Date.now();
    const { next } = T.dueReminders(library.list(), now, remindOptions());
    const wait = next === null ? REMIND_CHECK_MS : Math.max(20, Math.min(REMIND_CHECK_MS, next - now));
    remindTimer = setTimeout(() => {
      remindTimer = null;
      checkReminders();
      schedule();
    }, wait);
    remindTimer.unref?.();
  }

  const reminderBody = (m) => {
    const v = todoView(m);
    return [v?.chip, v?.repeat ? `↻ ${v.repeat}` : ''].filter(Boolean).join(' · ');
  };

  /** Shows the reminders that are due; each is marked as shown first, so a second check never repeats a card. */
  function checkReminders(now = Date.now()) {
    if (!running || !library) return;
    const { due, missed } = T.dueReminders(library.list(), now, remindOptions());
    for (const { id, at } of [...due, ...missed]) setMemoState(id, { remindedFor: at, snoozedUntil: undefined });
    for (const { id } of due) {
      const m = library.get(id);
      if (!m) continue;
      // A repeating note closed by 완료 comes back at its place with its reminder (design 2.5).
      if (memoState(id).reopen) {
        setMemoState(id, { reopen: false });
        if (settings().reopenRepeat) openMemo(id);
      }
      remindCard(m);
    }
    if (missed.length && ctx.notify) {
      ctx.notify([{ type: 'card', title: `지난 할 일 ${missed.length}개`, body: missed.slice(0, 3).map(({ id }) => library.get(id)?.title).filter(Boolean).join(', '), icon: 'alarm', sticky: true, tag: 'memo-missed', actions: [{ id: 'list', label: '목록 보기' }] }], {
        onAction: (_event, action) => {
          if (action === 'list') showTodoList();
        },
      });
    }
    // Reopen a repeating note whose date came although it has no reminder time (all-day reminders off).
    for (const m of library.list()) {
      if (!memoState(m.id).reopen || !m.todo?.due || T.reminderTime(m, remindOptions()) !== null || D.dueMs(m.todo.due) > now) continue;
      setMemoState(m.id, { reopen: false });
      if (settings().reopenRepeat) openMemo(m.id);
    }
    refreshChips(now);
  }

  /** The chips say "오늘", "지남 · 2시간" ...: open windows and the list follow the clock. */
  function refreshChips(now = Date.now()) {
    const views = library.list().filter((m) => m.todo).map((m) => `${m.id}:${T.chipText(m.todo, now, { done: m.done })}`);
    const sign = views.join('|');
    if (sign === chipSign) return;
    chipSign = sign;
    for (const [id, entry] of open) if (library.get(id)?.todo) send(entry.win, 'meta', meta(id));
    pushList();
  }

  /**
   * The reminder card (design 2.3): 완료 / 노트 열기, and "다시 알림" (N분 뒤 from the settings first, then 10분 ...
   * 내일 아침) in the card menu (API 1.4). Deviation from the design's three buttons: with the engine's own menu
   * and 확인 buttons a card had five and their labels were cut off.
   */
  function remindCard(m) {
    if (!ctx.notify) return;
    const id = m.id;
    ctx.notify(
      [{ type: 'card', title: m.title, body: reminderBody(m), icon: 'check', sticky: true, sound: true, tag: `memo-${id}`, actions: [{ id: 'done', label: '완료' }, { id: 'open', label: '노트 열기' }] }],
      {
        onAction: (_event, action) => {
          if (!running) return undefined;
          if (action === 'done') completeFromCard(id);
          else if (action === 'snooze') snooze(id, Date.now() + settings().snoozeMinutes * 60000);
          else if (action === 'open') openMemo(id, { focus: true });
          return undefined;
        },
        menu: {
          label: '다시 알림',
          items: () => snoozeItems(id),
          toggle: (_event, choice) => {
            const at = snoozeTime(choice, Date.now());
            if (at) snooze(id, at);
            return snoozeItems(id);
          },
        },
      },
    );
  }

  const SNOOZES = [
    ['10', '10분 뒤'],
    ['30', '30분 뒤'],
    ['60', '1시간 뒤'],
    ['evening', '오늘 저녁 (18시)'],
    ['morning', '내일 아침 (9시)'],
  ];

  function snoozeTime(choice, now) {
    const d = new Date(now);
    if (choice === 'evening') return d.getHours() < 18 ? new Date(d.getFullYear(), d.getMonth(), d.getDate(), 18).getTime() : null;
    if (choice === 'morning') return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9).getTime();
    const minutes = Number(choice);
    return Number.isInteger(minutes) && minutes > 0 ? now + minutes * 60000 : null;
  }

  function snoozeItems(id) {
    const until = memoState(id).snoozedUntil;
    const now = Date.now();
    const own = String(settings().snoozeMinutes);
    const choices = [[own, `${own}분 뒤`], ...SNOOZES.filter(([c]) => c !== own)];
    return choices.filter(([c]) => snoozeTime(c, now) !== null).map(([c, label]) => ({ id: c, label: until && until > now && Math.abs(until - snoozeTime(c, now)) < 60000 ? `${label} ✓` : label, checked: false }));
  }

  /** Reminds again later; the file is not changed (design 3.4). */
  function snooze(id, at) {
    setMemoState(id, { snoozedUntil: at, remindedFor: undefined });
    schedule();
  }

  async function completeFromCard(id) {
    try {
      const r = await completeMemo(id);
      if (!r.ok) log(`complete ${id}: ${r.message}`);
    } catch (err) {
      log(`complete ${id}: ${err.message}`);
    }
  }

  /** "월간 보고 완료 · 되돌리기" (design 2.1): in the list when it is open, else one short card replacing the reminder. */
  function announceDone(r) {
    const text = r.repeat ? `다음: ${r.nextText}${r.reset ? ` · 체크 ${r.reset}개를 비웠습니다` : ''}` : '완료 폴더로 옮겼습니다';
    if (alive(listWin)) {
      send(listWin, 'done', { id: r.id, title: r.title, text });
      return;
    }
    if (!ctx.notify) return;
    ctx.notify([{ type: 'card', title: `${r.title} 완료`, body: text, icon: 'check', tag: `memo-${r.id}`, actions: [{ id: 'undo', label: '되돌리기' }] }], {
      onAction: (_event, action) => {
        if (action === 'undo' && running) undoComplete(r.id).catch((err) => log(`undo ${r.id}: ${err.message}`));
      },
    });
  }

  function showTodoList() {
    store.save({ listView: 'todo' });
    pushList();
    showList();
  }

  /**
   * Writes to-do keys of a note's front matter (and a new body when given). An open note is saved first and its
   * session learns the new file, so the window's own save never looks like an outside change.
   */
  async function changeTodo(id, patch, body = undefined) {
    const entry = open.get(id);
    if (entry) {
      await entry.session.flush();
      if (entry.session.conflict || entry.session.missing) throw new Error('노트 파일이 바깥에서 바뀌었거나 없어졌습니다. 먼저 창의 안내대로 정리해 주세요.');
      if (body !== undefined && entry.session.hasLocalEdits()) throw new Error('저장하지 않은 내용이 있습니다. 잠시 뒤 다시 해 주세요.');
    }
    const r = await library.updateFrontMatter(id, patch, body);
    if (entry) {
      entry.session.diskHash = r.hash;
      if (r.body !== undefined) entry.session.diskBody = r.body; // undefined: a locked window, nothing read yet
      if (body !== undefined) send(entry.win, 'reload', view(id, r.body));
    }
    return r;
  }

  /** The date box / "/" command: { due, repeat?, remind?, resetChecks? } -> front matter. */
  async function setDue(id, input) {
    const m = library.get(id);
    if (!m || m.ext !== 'md') return { ok: false, message: '날짜는 Markdown 노트에만 걸 수 있습니다.' };
    let patch;
    try {
      patch = T.duePatch({ due: input?.due, repeat: input?.repeat, remind: input?.remind, resetChecks: input?.resetChecks });
    } catch (err) {
      return { ok: false, message: err.message };
    }
    const wasDone = Boolean(m.done);
    await changeTodo(id, patch);
    setMemoState(id, { remindedFor: undefined, snoozedUntil: undefined, reopen: false });
    if (wasDone) await library.restore(id);
    todosChanged(id);
    return { ok: true, meta: meta(id) };
  }

  async function clearDue(id) {
    const m = library.get(id);
    if (!m?.todo) return { ok: true, meta: meta(id) };
    await changeTodo(id, T.CLEAR_PATCH);
    setMemoState(id, { remindedFor: undefined, snoozedUntil: undefined, reopen: false });
    todosChanged(id);
    return { ok: true, meta: meta(id) };
  }

  const undos = new Map(); // id -> { patch, body, moved, at } for 8 seconds after 완료 (design 2.1, 5.2)
  const UNDO_MS = 8000;

  /**
   * "완료" (design 2.1 / 5.2 / 6.1). A repeating note gets its next due (and an emptied checklist) and its window
   * closes until the next reminder; any other note gets "completed" and moves to the done folder. Returns
   * { ok, repeat, nextText, reset } for the message with "되돌리기".
   */
  async function completeMemo(id, { announce = true } = {}) {
    const m = library.get(id);
    if (!m || !m.todo?.due) return { ok: false, message: '날짜가 걸린 노트만 완료할 수 있습니다.' };
    if (m.done || m.todo.completedAt) return { ok: false, message: '이미 완료한 노트입니다.' };
    const entry = open.get(id);
    if (entry) {
      await entry.session.flush();
      if (entry.session.hasLocalEdits() || entry.session.conflict || entry.session.missing) return { ok: false, message: '저장하지 않은 내용이 있어 완료하지 못했습니다. 잠시 뒤 다시 눌러 주세요.' };
    }
    const now = Date.now();
    const c = T.completion(m.todo, now, { resetDefault: settings().resetChecks });
    if (!c) return { ok: false, message: '반복의 다음 날짜를 찾지 못했습니다. 반복 규칙을 확인해 주세요.' };
    // A locked note: its due is plain, its checklist is not, and the window (with the key) closes first: not emptied (#124).
    const sealed = Boolean(m.locked);
    const current = sealed ? { fmLines: md.splitFrontMatter(await fs.promises.readFile(m.file, 'utf8')).lines } : await library.read(id);
    const old = Object.fromEntries(Object.keys(c.patch).map((k) => [k, FM.getValue(current.fmLines, k) ?? null]));
    let body;
    let reset = 0;
    if (c.reset && !sealed) {
      const r = T.resetChecks(current.body);
      if (r.count) {
        body = r.body;
        reset = r.count;
      }
    }
    // The window closes first (its text is saved), so moving the file never races its saves.
    if (entry) stoppingOne(entry);
    setMemoState(id, { open: false, remindedFor: undefined, snoozedUntil: undefined, reopen: Boolean(c.nextDue && settings().reopenRepeat) });
    await library.updateFrontMatter(id, c.patch, body);
    if (c.move) await library.complete(id);
    undos.set(id, { patch: old, body: body === undefined ? undefined : current.body, moved: Boolean(c.move), at: now });
    setTimeout(() => undos.get(id)?.at === now && undos.delete(id), UNDO_MS + 2000).unref?.();
    todosChanged(id);
    const title = library.get(id)?.title || m.title;
    const result = { ok: true, id, title, repeat: Boolean(c.nextDue), nextText: c.nextDue ? T.chipText({ due: c.nextDue, rule: null }, now) : '', reset };
    if (announce) announceDone(result);
    return result;
  }

  /** Puts back what 완료 changed (an undos record): the old keys, the checklist and the folder. */
  async function applyCompletionUndo(id, u) {
    if (u.moved) await library.restore(id);
    await library.updateFrontMatter(id, u.patch, u.body);
    setMemoState(id, { reopen: false });
  }

  /** "되돌리기" within a few seconds of 완료: the old keys (and checklist) come back, the window opens again. */
  async function undoComplete(id) {
    const u = undos.get(id);
    if (!u || Date.now() - u.at > UNDO_MS + 2000 || !library.get(id)) return { ok: false, message: '되돌릴 수 있는 시간이 지났습니다.' };
    undos.delete(id);
    await applyCompletionUndo(id, u);
    openMemo(id, { focus: true });
    todosChanged(id);
    return { ok: true };
  }

  /** A completed note back to the notes (the done list's ↩, the window's "되살리기"): its window opens. */
  async function uncompleteMemo(id, { openWindow = true } = {}) {
    const m = library.get(id);
    if (!m) return { ok: false, message: '노트를 찾을 수 없습니다.' };
    const entry = open.get(id);
    if (entry) {
      await entry.session.flush();
      stoppingOne(entry);
    }
    if (m.ext === 'md' && m.todo?.completedAt) await library.updateFrontMatter(id, { completed: null });
    if (m.done) await library.restore(id);
    setMemoState(id, { remindedFor: undefined, snoozedUntil: undefined });
    if (openWindow) openMemo(id, { focus: true });
    todosChanged(id);
    return { ok: true };
  }

  /** The date box: what a phrase means. */
  function parsePhrase(text) {
    const r = D.parseWhen(String(text || '').slice(0, 200));
    if (!r) return { ok: true, empty: true };
    if (r.error) return { ok: true, invalid: true };
    const repeat = r.rule ? D.formatRepeat(r.rule) : '';
    return { ok: true, due: D.formatDueValue(r.due), repeat, preview: D.describeDue(r.due) + (repeat ? ` · ↻ ${repeat}` : '') };
  }

  /** Repeat choices for the date box, made from the due date (design 2.2). */
  function repeatOptions(dueValue) {
    const due = D.parseDueValue(dueValue);
    const items = ['매일', '평일'];
    if (due) {
      const [, mo, d] = due.date.split('-').map(Number);
      items.push(`매주 ${D.WD[D.weekdayOf(due.date)]}`, `매월 ${d}일`, `매년 ${mo}월 ${d}일`);
    } else items.push('매주', '매월', '매년');
    items.push('완료 후 1주', '완료 후 30일');
    return items;
  }

  /** Does the due fit the chosen rule? If not, the date the rule would give ("다음 날짜를 맞출까요?", design 5.4). */
  function ruleFit(dueValue, repeat) {
    const due = D.parseDueValue(dueValue);
    const rule = repeat ? D.parseRepeat(repeat) : null;
    if (!due || !rule || D.fitsRule(rule, due)) return { ok: true, fits: true };
    const aligned = D.alignDue(rule, due);
    return { ok: true, fits: false, aligned: D.formatDueValue(aligned), alignedText: D.describeDue(aligned) };
  }

  /** The first line of a new note ends with a date phrase: the suggestion chip (never applied by itself). */
  function suggestDue(id, line) {
    const m = library.get(id);
    if (!m || m.ext !== 'md' || m.todo?.due || !memoState(id).autoTitle) return { ok: true, suggestion: null };
    const r = D.parseSuffix(String(line || '').slice(0, 200));
    if (!r) return { ok: true, suggestion: null };
    return { ok: true, suggestion: { phrase: r.phrase, due: D.formatDueValue(r.due), repeat: r.rule ? D.formatRepeat(r.rule) : '', chip: T.chipText({ due: r.due, rule: r.rule }, Date.now()) + (r.rule ? ' ↻' : '') } };
  }

  /**
   * What the "정보…" panel of a note shows (#113): its title, where its file is, when it was made (front matter
   * "created:", else the file's own creation time), last changed and its size in bytes.
   */
  function noteInfo(id) {
    const m = library.get(id);
    if (!m) return null;
    let st = null;
    try {
      st = fs.statSync(m.file);
    } catch {}
    return { title: m.title, file: m.file, created: m.created ?? (st ? Math.round(st.birthtimeMs) : null), modified: st ? Math.round(st.mtimeMs) : m.mtimeMs, size: st ? st.size : m.size ?? null };
  }

  // ---- right-click menus ----

  function dedupe() {
    if (Date.now() - lastMenuAt < MENU_DEDUPE_MS) return false;
    lastMenuAt = Date.now();
    return true;
  }

  function memoMenu(id, editing) {
    const entry = open.get(id);
    const m = library.get(id);
    if (!entry || !m || !dedupe()) return;
    const st = memoState(id);
    const items = [
      ...(editing
        ? [
            { label: '잘라내기', role: 'cut' },
            { label: '복사', role: 'copy' },
            { label: '붙여넣기', role: 'paste' },
            { label: '모두 선택', role: 'selectAll' },
            { type: 'separator' },
          ]
        : []),
      { label: '새 노트', click: () => newMemo(entry.win).catch((err) => log(err.message)) },
      { label: '노트 목록', click: () => showList() },
      { type: 'separator' },
      { label: '항상 위에 표시', type: 'checkbox', checked: Boolean(st.alwaysOnTop), click: (item) => setPinned(id, item.checked) },
      { label: '색', submenu: S.COLORS.map((c) => ({ label: S.COLOR_NAMES[c], type: 'radio', checked: colorOf(id) === c, click: () => setColor(id, c) })) },
      { label: '자동 줄바꿈', type: 'checkbox', checked: !st.noWrap, accelerator: 'Alt+Z', registerAccelerator: false, click: (item) => setWrap(id, item.checked) },
      { label: st.collapsed ? '펼치기' : '접기', click: () => setCollapsed(id, !st.collapsed) },
      { label: '이름 바꾸기…', click: () => send(entry.win, 'rename', {}) },
      ...todoMenu(id, entry, m),
      ...lockMenu(id, entry, m),
      ...(m.ext === 'txt' ? [{ label: 'Markdown 노트로 바꾸기', click: () => convertToMd(id).catch((err) => send(entry.win, 'save-error', { message: err.message })) }] : []),
      { label: '정보…', click: () => send(entry.win, 'info', noteInfo(id)) },
      { label: '탐색기에서 보기', click: () => E().shell.showItemInFolder(m.file) },
      { type: 'separator' },
      { label: '보관함으로 옮기기', click: () => archiveMemo(id).catch((err) => send(entry.win, 'save-error', { message: err.message })) },
      { label: '휴지통으로 옮기기…', click: () => trashMemo(id, entry.win).catch((err) => send(entry.win, 'save-error', { message: err.message })) },
      { label: '노트 닫기', click: () => closeMemo(id) },
    ];
    ctx.popupMenu(entry.win, items);
  }

  /** The lock items of a note's menu (#124). */
  function lockMenu(id, entry, m) {
    if (lockable(m)) return [{ label: '암호로 잠그기…', click: () => send(entry.win, 'lockBox', { mode: 'set' }) }];
    if (!m.locked || !library.isUnlocked(id)) return [];
    return [
      { label: '암호 바꾸기…', click: () => send(entry.win, 'lockBox', { mode: 'change' }) },
      { label: '잠금 풀기 (평문으로 되돌리기)…', click: () => send(entry.win, 'lockBox', { mode: 'clear' }) },
    ];
  }

  /** The to-do items of a note's menu (design 2.1). */
  function todoMenu(id, entry, m) {
    if (m.ext !== 'md') return [];
    const fail = (err) => send(entry.win, 'save-error', { message: err.message });
    if (m.done) return [{ type: 'separator' }, { label: '되살리기 (완료 취소)', click: () => uncompleteMemo(id).catch(fail) }];
    const hasDue = Boolean(m.todo?.due);
    return [
      { type: 'separator' },
      { label: hasDue ? '날짜 바꾸기…' : '날짜 정하기…', click: () => send(entry.win, 'dueBox', {}) },
      { label: '반복…', click: () => send(entry.win, 'dueBox', { focus: 'repeat' }) },
      ...(hasDue
        ? [
            { label: '완료', click: () => send(entry.win, 'complete', {}) },
            { label: '날짜 지우기 (노트로 되돌리기)', click: () => clearDue(id).catch(fail) },
          ]
        : []),
    ];
  }

  /** Right-click on an item of the to-do list (design 2.4): 완료 / 날짜 바꾸기 / 노트 열기. */
  function todoItemMenu(id) {
    const m = library.get(id);
    if (!alive(listWin) || !m || !dedupe()) return;
    const fail = (err) => log(`list ${id}: ${err.message}`);
    ctx.popupMenu(listWin, [
      ...(m.todo?.due && !m.done ? [{ label: '완료', click: () => completeMemo(id).catch(fail) }] : []),
      ...(m.done ? [{ label: '되살리기 (완료 취소)', click: () => uncompleteMemo(id).catch(fail) }] : []),
      ...(!m.archived && !m.done ? [{ label: '날짜 바꾸기…', click: () => openWithDueBox(id) }] : []),
      { label: '노트 열기', click: () => openMemo(id, { focus: true, near: listWin }) },
      { label: '정보…', click: () => openWithInfo(id) },
    ]);
  }

  /** Opens a note and its "정보…" panel (from the list). */
  function openWithInfo(id) {
    const entry = openMemo(id, { focus: true, near: listWin });
    if (!entry) return;
    if (alive(entry.win) && entry.ready) send(entry.win, 'info', noteInfo(id));
    else entry.pendingInfo = true;
  }

  /** Opens a note and its date box (from the list); the box opens once the page asks for its content. */
  function openWithDueBox(id) {
    const entry = openMemo(id, { focus: true, near: listWin });
    if (!entry) return;
    if (alive(entry.win) && entry.ready) send(entry.win, 'dueBox', {});
    else entry.pendingDueBox = true;
  }

  // ---- auto-delete of completed notes (design 6.2) ----

  /** Moves completed notes past the set period to the Recycle Bin; returns how many. Never deletes for good. */
  async function autoDelete(now = Date.now()) {
    if (!running || !library) return 0;
    const days = settings().autoDeleteDays;
    const items = T.autoDeleteCandidates(library.list(), now, { days, openIds: new Set(open.keys()), limit: AUTO_DELETE_BATCH });
    let moved = 0;
    for (const m of items) {
      try {
        await library.trash(m.id);
      } catch (err) {
        log(`auto-delete ${m.id}: ${err.message}`);
        listNotice('자동 삭제를 하지 못했습니다(휴지통으로 옮길 수 없음). 완료 노트는 그대로 있습니다.');
        break;
      }
      moved++;
      const all = { ...settings().memos };
      delete all[m.id];
      store.save({ memos: all });
    }
    if (moved) {
      listNotice(`자동 삭제: 완료 노트 ${moved}개를 휴지통으로 옮겼습니다.`);
      todosChanged();
    }
    return moved;
  }

  function scheduleAutoDelete() {
    clearInterval(autoDeleteTimer);
    autoDeleteTimer = setInterval(() => autoDelete().catch((err) => log(`auto-delete: ${err.message}`)), AUTO_DELETE_EVERY_MS);
    autoDeleteTimer.unref?.();
  }

  /** A one-line message at the top of the list: now when it is open, else the next time it opens. */
  function listNotice(text) {
    if (alive(listWin)) send(listWin, 'notice', { message: text });
    else store.save({ notice: [settings().notice, text].filter(Boolean).join(' ') }); // several before it opens: all of them
  }

  function listMenu() {
    if (!alive(listWin) || !dedupe()) return;
    ctx.popupMenu(listWin, [
      { label: '새 노트', click: () => newMemo(listWin).catch((err) => log(err.message)) },
      { label: '항상 위에 표시', type: 'checkbox', checked: settings().listAlwaysOnTop, click: (item) => setListPinned(item.checked) },
      { label: '노트 폴더 열기', click: () => openNotesFolder() },
      { type: 'separator' },
      { label: '목록 닫기', click: () => closeList() },
    ]);
  }

  // ---- list window ----

  function listItems() {
    const q = searchQuery.trim().toLowerCase();
    const now = Date.now();
    const days = settings().autoDeleteDays;
    return library
      .list()
      .filter((m) => !q || m.title.toLowerCase().includes(q) || (m.search || '').includes(q))
      .map((m) => {
        const st = memoState(m.id);
        const todo = todoView(m);
        return {
          id: m.id,
          title: m.title,
          ext: m.ext,
          archived: m.archived,
          done: Boolean(m.done),
          todo,
          dueAt: m.todo?.due ? D.dueMs(m.todo.due) : null,
          completedAt: m.todo?.completedAt || null,
          deleteText: m.done ? T.deleteText(m, now, days) : '',
          preview: m.preview,
          mtimeMs: m.mtimeMs,
          open: open.has(m.id),
          color: colorOf(m.id),
          listPinned: Boolean(st.listPinned),
          conflictCopy: Boolean(m.conflictOf),
          tooBig: Boolean(m.tooBig),
          locked: Boolean(m.locked),
          lockIcon: lockIconOf(m),
          backlinks: library.backlinks(m.id).map((o) => ({ id: o.id, title: o.title, archived: o.archived })),
        };
      })
      .sort((a, b) => Number(b.listPinned) - Number(a.listPinned) || b.mtimeMs - a.mtimeMs);
  }

  const listView = () => ({ items: listItems(), view: settings().listView, dir: notesDir(), query: searchQuery, alwaysOnTop: settings().listAlwaysOnTop, autoDeleteDays: settings().autoDeleteDays, minimizable: taskbarShown() });

  function pushList() {
    if (alive(listWin) && library) send(listWin, 'list', listView());
  }

  /** Shows the list window (the first time it arrives a moment later); resolves to the window. */
  function showList() {
    store.save({ listOpen: true });
    if (alive(listWin)) {
      focusWindow(listWin);
      return Promise.resolve(listWin);
    }
    if (listOpening) return listOpening;
    listOpening = widgetWindow({
      html: path.join(ctx.dir, 'list', 'list.html'),
      preload: path.join(ctx.dir, 'preload.js'),
      size: LIST_SIZE,
      getBounds: () => settings().listBounds,
      saveBounds: (bounds) => store.save({ listBounds: bounds }),
    })
      .then((win) => {
        if (!running || !settings().listOpen) {
          // Stopped, or the list was closed again while its window was on its way.
          if (alive(win)) win.destroy();
          return null;
        }
        listWin = win;
        win.setMaximizable(false);
        const wcId = win.webContents.id;
        byContents.set(wcId, { kind: 'list' });
        if (settings().listAlwaysOnTop) win.setAlwaysOnTop(true);
        win.on('system-context-menu', (event) => {
          event.preventDefault();
          listMenu();
        });
        win.webContents.on('render-process-gone', (_event, details) => listWin === win && rendererGone(details));
        win.on('closed', () => {
          byContents.delete(wcId);
          if (listWin === win) listWin = null;
        });
        return win;
      })
      .catch((err) => {
        log(`list window: ${err.message}`);
        return null;
      })
      .finally(() => {
        listOpening = null;
      });
    return listOpening;
  }

  function closeList() {
    store.save({ listOpen: false });
    if (alive(listWin)) listWin.close();
  }

  function setListPinned(on) {
    store.save({ listAlwaysOnTop: Boolean(on) });
    if (alive(listWin)) listWin.setAlwaysOnTop(Boolean(on));
    pushList();
  }

  function openNotesFolder() {
    fs.mkdirSync(notesDir(), { recursive: true });
    return E().shell.openPath(notesDir());
  }

  // ---- watching the folder ----

  function watch() {
    unwatch();
    // The engine's file store watches the note folder (#108); its own writes from other PCs arrive here too.
    if (notesStore) {
      watchers.push({ close: notesStore.onChange(() => scheduleScan()) });
      return;
    }
    for (const dir of [library.dir, library.archiveDir, library.doneDir]) {
      try {
        const w = fs.watch(dir, { persistent: false }, (_type, name) => {
          if (name && String(name).startsWith('.')) return; // our temporary files
          scheduleScan();
        });
        w.on('error', () => scheduleScan());
        watchers.push(w);
      } catch {
        // the archive / done folder does not exist yet; the periodic scan sees it later
      }
    }
  }

  function unwatch() {
    for (const w of watchers) w.close();
    watchers = [];
  }

  function scheduleScan(delay = 300) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => scan().catch((err) => log(`scan: ${err.message}`)), delay);
  }

  /** Reads the folder and passes outside changes to the open memos. */
  async function scan() {
    if (scanning) return scanning;
    scanning = (async () => {
      const had = [library.archiveDir, library.doneDir].map((d) => fs.existsSync(d)).join();
      const changes = await library.scan();
      if (had !== [library.archiveDir, library.doneDir].map((d) => fs.existsSync(d)).join()) watch();
      const touched = new Set([...changes.changed, ...changes.moved, ...changes.removed, ...changes.added]);
      for (const id of touched) {
        const entry = open.get(id);
        if (!entry) continue;
        const m = library.get(id);
        if (m && m.archived) {
          // Moved into the archive folder from outside: the window closes, the text is there.
          await entry.session.flush().catch(() => {});
          stoppingOne(entry);
          continue;
        }
        // Locked or re-keyed on another PC while this window shows the text (#124).
        const shows = entry.session.diskBody !== null;
        if (m?.locked && shows && !(await library.keyStillFits(id).catch(() => false))) {
          reopenLocked(id, entry);
          continue;
        }
        if (m) send(entry.win, 'meta', meta(id)); // a new name, folder or to-do keys from outside
        if (m?.locked && !shows) continue; // a window asking for the password has nothing to reload
        await entry.session.external();
      }
      pushList();
      if (touched.size) {
        schedule();
        publishChanged();
      }
    })();
    try {
      await scanning;
    } finally {
      scanning = null;
    }
  }

  // ---- calls from the pages ----

  function senderOf(event) {
    return byContents.get(event.sender.id) || null;
  }

  async function addFiles(id, paths) {
    const added = [];
    const errors = [];
    for (const p of (Array.isArray(paths) ? paths : []).slice(0, 50)) {
      if (typeof p !== 'string' || !p) continue;
      try {
        const r = await library.addAssetFile(id, p);
        added.push({ name: r.name, image: r.image, src: r.image ? assetUrl(id, r.name) : null });
      } catch (err) {
        errors.push(err.code === 'ENOENT' ? `${path.basename(p)}: 파일을 찾을 수 없습니다.` : err.message);
      }
    }
    return { added, errors };
  }

  async function openAsset(id, name, win) {
    if (library.get(id)?.locked) return exportLockedAsset(id, name, win);
    const file = library.resolveAsset(id, name);
    if (!file) return { ok: false, message: '첨부 파일을 찾을 수 없습니다.' };
    if (RISKY.test(file)) {
      const answer = await ctx.confirm(win, {
        type: 'warning',
        title: '첨부 파일 열기',
        message: `"${path.basename(file)}"을(를) 열까요?`,
        detail: '프로그램을 실행하는 파일입니다. 믿을 수 있는 파일만 여세요.',
        buttons: ['열기', '취소'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (answer !== 0) return { ok: false };
    }
    const error = await E().shell.openPath(file);
    return error ? { ok: false, message: error } : { ok: true };
  }

  function openLocalLink(id, href) {
    // A link to another memo in the notes folder opens that memo; anything else stays closed.
    const file = library.resolveRelative(id, href);
    const target = file && library.list().find((m) => path.resolve(m.file).toLowerCase() === path.resolve(file).toLowerCase());
    if (target && !target.archived) {
      openMemo(target.id, { focus: true });
      return { ok: true };
    }
    return { ok: false, message: '노트 안의 링크는 웹 주소(http·https)·메일 주소·다른 노트·첨부 파일만 열 수 있습니다.' };
  }

  /** Memo titles for the [[ autocomplete: titles starting with the text first, then containing it; newest first. */
  function suggestions(selfId, q) {
    const key = q.trim().normalize('NFC').toLowerCase();
    const items = library
      .list()
      .filter((m) => m.id !== selfId && !m.archived && !m.conflictOf)
      .map((m) => ({ m, t: m.title.normalize('NFC').toLowerCase() }))
      .filter(({ t }) => !key || t.includes(key))
      .sort((a, b) => Number(!a.t.startsWith(key)) - Number(!b.t.startsWith(key)) || b.m.mtimeMs - a.m.mtimeMs)
      .slice(0, 8)
      .map(({ m }) => ({ title: m.title, preview: (m.preview || '').slice(0, 60) }));
    const exact = library.findByTitle(q);
    const name = F.sanitizeTitle(q, '');
    if (name && !exact) items.push({ title: name, create: true });
    return items;
  }

  /** Ctrl+click on [[제목]]: open that memo; a missing one is created (like Obsidian); an archived one is not opened. */
  async function openWiki(target, win) {
    if (!md.wikiKey(target)) return { ok: false, message: '링크에 노트 이름이 없습니다.' };
    const m = library.findByTitle(target);
    if (m && m.archived) return { ok: false, message: `"${m.title}" 노트는 보관함에 있습니다. 목록의 보관함에서 꺼내 주세요.` };
    if (m) {
      openMemo(m.id, { focus: true, near: win });
      return { ok: true };
    }
    // "[[폴더/새 노트.md#소제목]]" creates "새 노트" (keeping the case the link was written in).
    const title = F.sanitizeTitle(
      target
        .split('#')[0]
        .split(/[\\/]/)
        .pop()
        .replace(/\.(md|txt)\s*$/i, ''),
    );
    const created = await library.create({ title });
    setMemoState(created.id, { autoTitle: false, color: nextNewColor() });
    openMemo(created.id, { focus: true, near: win });
    pushList();
    return { ok: true, created: true };
  }

  function bodyFrom(id, arg) {
    const m = library.get(id);
    if (!m) return null;
    if (m.ext !== 'md') return typeof arg?.text === 'string' ? arg.text.replace(/\r\n?/g, '\n') : null;
    if (!arg?.tree) return null;
    return md.toMarkdown(sanitizeTree(arg.tree), { assetsDir: library.assetsName(m) });
  }

  const TEXT_CALLS = new Set(['dirty', 'update', 'flush', 'resolve', 'addImage', 'addFiles', 'pickFiles', 'openAsset', 'openLink', 'suggest', 'openWiki', 'suggestDue', 'changePassword', 'removeLock', 'lock']);

  async function memoCall(id, name, arg, win) {
    const entry = open.get(id);
    if (!entry) return { ok: false, message: '노트 창이 닫혔습니다.' };
    const { session } = entry;
    const current = library.get(id);
    // A locked window can only ask for its password (and be moved, closed, ...): nothing here reads or writes the text.
    if (current?.locked && !library.isUnlocked(id) && TEXT_CALLS.has(name)) return { ok: false, code: 'locked', message: '노트가 잠겨 있습니다.' };
    switch (name) {
      case 'lockButton': {
        const action = current && lockIconOf(current)?.action;
        if (action === 'set') send(entry.win, 'lockBox', { mode: 'set' });
        // Not ctx.popupMenu: that is the right-click menu and adds 설정, 위젯 관리, 종료 to whatever it shows.
        else if (action === 'menu') E().Menu.buildFromTemplate(lockMenu(id, entry, current)).popup({ window: entry.win });
        return { ok: true };
      }
      case 'unlock':
        return unlockMemo(id, entry, arg?.password);
      case 'lock':
        return lockMemo(id, entry, arg?.password);
      case 'changePassword':
        return changeLockPassword(id, entry, arg?.current, arg?.next);
      case 'removeLock':
        return removeLock(id, entry, arg?.password);
      case 'init': {
        if (!library.get(id)) return { ok: false, message: '노트 파일이 없습니다.' };
        if (current.locked && !library.isUnlocked(id)) {
          entry.ready = true;
          return { ok: true, meta: meta(id), style: style(), locked: true, damaged: Boolean(current.lockDamaged) };
        }
        const { body } = await session.load();
        entry.ready = true;
        if (entry.pendingDueBox) {
          entry.pendingDueBox = false;
          setTimeout(() => send(entry.win, 'dueBox', {}), 50);
        }
        if (entry.pendingInfo) {
          entry.pendingInfo = false;
          setTimeout(() => send(entry.win, 'info', noteInfo(id)), 50);
        }
        return { ok: true, meta: meta(id), style: style(), ...view(id, body) };
      }
      case 'dirty':
        session.markDirty();
        return { ok: true };
      case 'update': {
        const body = bodyFrom(id, arg);
        if (body !== null) session.update(body);
        return { ok: true };
      }
      case 'flush':
        await session.flush().catch(() => {});
        return { ok: true };
      case 'resolve': {
        const body = bodyFrom(id, arg);
        const r = await session.resolve(String(arg?.choice || ''), body ?? undefined, {
          createCopy: async (text) => {
            const m = library.get(id);
            const copy = await library.create({ title: `${m.title} (내 사본)`, body: text, lockedLike: m.locked ? id : null });
            setMemoState(copy.id, { color: colorOf(id) });
            openMemo(copy.id, { near: win });
            return copy.id;
          },
        });
        pushList();
        return { ok: true, copyId: r.copyId || null };
      }
      case 'addImage': {
        const type = String(arg?.type || '');
        const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }[type];
        if (!ext || !arg?.bytes) return { ok: false, message: '붙여넣을 수 있는 이미지는 PNG·JPEG·GIF·WebP입니다.' };
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
        const wanted = arg.name && IMAGE_TYPES[path.extname(String(arg.name)).toLowerCase()] ? String(arg.name) : `image-${stamp}${ext}`;
        const assetName = await library.addAssetBytes(id, wanted, arg.bytes);
        return { ok: true, name: assetName, src: assetUrl(id, assetName) };
      }
      case 'addFiles':
        return { ok: true, ...(await addFiles(id, arg?.paths)) };
      case 'pickFiles': {
        const res = await E().dialog.showOpenDialog(win, { title: '노트에 넣을 파일', properties: ['openFile', 'multiSelections'] });
        if (!res || res.canceled) return { ok: true, added: [], errors: [] };
        return { ok: true, ...(await addFiles(id, res.filePaths)) };
      }
      case 'openAsset':
        return openAsset(id, String(arg?.name || ''), win);
      case 'openLink': {
        const href = String(arg?.href || '').trim();
        if (/^(https?:\/\/|mailto:)/i.test(href) && !/[\s\u0000-\u001f]/.test(href)) {
          await ctx.openExternal(href);
          return { ok: true };
        }
        return openLocalLink(id, href);
      }
      case 'suggest':
        return { ok: true, items: suggestions(id, String(arg?.q || '')) };
      case 'openWiki':
        return openWiki(String(arg?.target || ''), win);
      case 'rename':
        return { ok: true, meta: await renameMemo(id, String(arg?.title || '')) };
      case 'info':
        return { ok: true, info: noteInfo(id) };
      case 'copyPath': {
        const m = library.get(id);
        if (!m) return { ok: false, message: '노트 파일이 없습니다.' };
        E().clipboard.writeText(m.file);
        return { ok: true };
      }
      case 'menu':
        memoMenu(id, Boolean(arg?.editing));
        return { ok: true };
      case 'close':
        await closeMemo(id);
        return { ok: true };
      case 'collapse':
        setCollapsed(id, !memoState(id).collapsed);
        return { ok: true };
      case 'layout': {
        // #150: the page's title row height (measured expanded) and width (measured collapsed)
        const h = Number(arg?.headHeight);
        if (Number.isFinite(h) && h > 0) entry.headHeight = h;
        const w = Number(arg?.titleRowWidth);
        if (Number.isFinite(w) && w > 0) entry.titleRowWidth = w;
        if (memoState(id).collapsed) fitCollapsed(id, entry, true);
        return { ok: true };
      }
      case 'minimize':
        // #149: only while the note has a taskbar button; not remembered (a restart shows the note again).
        if (alive(entry.win) && taskbarShown()) entry.win.minimize();
        return { ok: true };
      case 'toggleWrap':
        setWrap(id, Boolean(memoState(id).noWrap));
        return { ok: true };
      case 'moveTo': {
        // Dragging the title moves the window (the title itself is a button, so it is not a drag region).
        const x = Math.round(Number(arg?.x));
        const y = Math.round(Number(arg?.y));
        if (!alive(entry.win) || !Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 100000 || Math.abs(y) > 100000) return { ok: false };
        entry.win.setPosition(x, y);
        return { ok: true };
      }
      case 'pin':
        setPinned(id, !memoState(id).alwaysOnTop);
        return { ok: true };
      case 'new':
        await newMemo(win);
        return { ok: true };
      case 'list':
        showList();
        return { ok: true };
      case 'parseWhen':
        return parsePhrase(arg?.text);
      case 'repeatOptions':
        return { ok: true, items: repeatOptions(String(arg?.due || '')) };
      case 'ruleFit':
        return ruleFit(String(arg?.due || ''), String(arg?.repeat || ''));
      case 'suggestDue':
        return suggestDue(id, arg?.line);
      case 'setDue':
        return setDue(id, arg || {});
      case 'clearDue':
        return clearDue(id);
      case 'complete':
        return completeMemo(id);
      case 'uncomplete':
        return uncompleteMemo(id);
      default:
        return { ok: false, message: `unknown call ${name}` };
    }
  }

  async function listCall(name, arg, win) {
    const id = typeof arg?.id === 'string' ? arg.id : null;
    switch (name) {
      case 'init': {
        // A one-time message (e.g. auto-delete results) is shown once in the list.
        const notice = settings().notice || null;
        if (notice) store.save({ notice: '' });
        return { ok: true, style: style(), notice, ...listView() };
      }
      case 'search':
        searchQuery = String(arg?.q || '').slice(0, 200);
        return { ok: true, ...listView() };
      case 'view':
        store.save({ listView: S.LIST_VIEWS.includes(arg?.view) ? arg.view : 'memos' });
        return { ok: true, ...listView() };
      case 'complete':
        return id ? completeMemo(id) : { ok: false };
      case 'uncomplete':
        return id ? uncompleteMemo(id) : { ok: false };
      case 'todoMenu':
        if (id) todoItemMenu(id);
        return { ok: true };
      case 'openTrash':
        await E().shell.openPath('shell:RecycleBinFolder');
        return { ok: true };
      case 'new':
        await newMemo(win);
        return { ok: true };
      case 'open':
        if (id) openMemo(id, { focus: true, near: win });
        return { ok: true };
      case 'hide':
        if (id) await closeMemo(id);
        pushList();
        return { ok: true };
      case 'pin':
        if (id) setMemoState(id, { listPinned: !memoState(id).listPinned });
        pushList();
        return { ok: true };
      case 'archive':
        if (id) await archiveMemo(id);
        return { ok: true };
      case 'restore':
        if (id) await restoreMemo(id);
        return { ok: true };
      case 'trash':
        if (id) await trashMemo(id, win);
        return { ok: true };
      case 'undoComplete':
        return id ? undoComplete(id) : { ok: false };
      case 'openFolder':
        await openNotesFolder();
        return { ok: true };
      case 'refresh':
        await scan();
        return { ok: true, ...listView() };
      case 'settings':
        ctx.openSettings();
        return { ok: true };
      case 'menu':
        listMenu();
        return { ok: true };
      case 'close':
        closeList();
        return { ok: true };
      case 'minimize':
        // #149: like a note: only while the list has a taskbar button; the tray's "할 일 노트 목록" brings it back.
        if (alive(listWin) && taskbarShown()) listWin.minimize();
        return { ok: true };
      default:
        return { ok: false, message: `unknown call ${name}` };
    }
  }

  async function handle(event, name, arg) {
    const who = senderOf(event);
    if (!who || !library) return { ok: false, message: '알 수 없는 창입니다.' };
    const win = E().BrowserWindow.fromWebContents(event.sender);
    try {
      return who.kind === 'memo' ? await memoCall(who.id, String(name), arg, win) : await listCall(String(name), arg, win);
    } catch (err) {
      log(`${who.kind} ${name}: ${err.stack || err.message}`);
      return { ok: false, message: err.message };
    }
  }

  // ---- start / stop / switching folders ----

  async function startLibrary() {
    newLibrary();
    try {
      await library.ensureDir();
    } catch (err) {
      log(`notes folder ${library.dir}: ${err.message}`);
    }
    await library.scan();
    await migrateTitles().catch((err) => log(`title tidy-up: ${err.message}`));
    await library.purgePlainBackups().catch((err) => log(`backups: ${err.message}`));
    watch();
    for (const m of library.list()) if (memoState(m.id).open && !m.archived) openMemo(m.id);
  }

  /**
   * #113: a note folder from before notes had id file names (or titles in front matter) is tidied once
   * (lib/title-migration.js), before any window opens; the list tells what was done. The folder is marked on this PC only when nothing failed, so a
   * locked note is tried again at the next start. A missing folder (a drive not there yet) is not marked.
   */
  async function migrateTitles() {
    const key = library.dir.toLowerCase();
    if ((settings().titleFormat || {})[key] >= TM.FORMAT || !fs.existsSync(library.dir)) return;
    const items = TM.plan(library);
    let failed = 0;
    if (items.length) {
      const result = await TM.apply(items);
      failed = result.failed.length;
      log(`title tidy-up: ${result.changed} changed, ${failed} failed`);
      await library.scan();
      listNotice(TM.noticeText(result));
    }
    if (!failed) store.save({ titleFormat: { ...settings().titleFormat, [key]: TM.FORMAT } });
  }

  function flushAll() {
    for (const { session } of open.values()) session.flushSync();
  }

  function closeAllMemos() {
    stopping = true;
    try {
      for (const entry of [...open.values()]) stoppingOne(entry);
    } finally {
      stopping = false;
    }
  }

  async function switchFolder() {
    flushAll();
    closeAllMemos();
    unwatch();
    imageCache.clear();
    imageBytes = 0;
    library.forgetAll();
    await startLibrary();
    pushList();
  }

  function settingsView() {
    const s = settings();
    return {
      notesDir: notesDir(),
      defaultNotesDir: S.defaultNotesDir(E().app.getPath('documents')),
      opacity: s.opacity,
      defaultColor: s.defaultColor,
      fontSize: s.fontSize,
      colors: [...S.COLORS.map((c) => ({ id: c, name: S.COLOR_NAMES[c] })), { id: S.RANDOM_COLOR, name: S.RANDOM_COLOR_NAME }],
      snoozeMinutes: s.snoozeMinutes,
      allDayRemind: s.allDayRemind,
      reopenRepeat: s.reopenRepeat,
      resetChecks: s.resetChecks,
      autoDeleteDays: s.autoDeleteDays,
      autoDeleteChoices: S.AUTO_DELETE_DAYS,
      receiveDooray: s.receiveDooray,
      receiveMail: s.receiveMail,
      shareCalendar: s.shareCalendar,
      integrationStatus: integrationStatus(),
    };
  }

  /** "지금 기준 N개가 휴지통으로 갑니다" for a period chosen in the settings (design 6.2). */
  function autoDeletePreview(days) {
    if (!library || !S.AUTO_DELETE_DAYS.includes(Number(days))) return 0;
    return T.autoDeleteCandidates(library.list(), Date.now(), { days: Number(days), openIds: new Set(open.keys()), limit: Infinity }).length;
  }

  async function saveSettings(values = {}) {
    const before = settings();
    const wanted = typeof values.notesDir === 'string' ? values.notesDir.trim() : notesDir();
    const where = { widgetDir: ctx.dir, dataDir: ctx.dataDir };
    const problem = S.checkNotesDir(wanted, where);
    if (problem) return { ok: false, message: problem };
    const isDefault = !wanted || path.resolve(wanted).toLowerCase() === S.defaultNotesDir(E().app.getPath('documents')).toLowerCase();
    const fromDir = notesDir();
    const toDir = isDefault ? S.defaultNotesDir(E().app.getPath('documents')) : path.resolve(wanted);
    // #108: "기존 노트를 새 폴더로 옮길까요?" -> 옮기기. Copy, check, then the originals go to the Recycle Bin
    // (or stay, when the user keeps them); the folder is switched only after that worked (lib/move-notes.js).
    let pathIds = before.pathIds;
    let moveNotice = '';
    if (values.moveNotes && fromDir.toLowerCase() !== toDir.toLowerCase()) {
      if (running) {
        flushAll();
        closeAllMemos();
        unwatch();
      }
      let moved;
      try {
        moved = await moveNotes({ from: fromDir, to: toDir, subfolders: SUBFOLDERS, keepOriginals: Boolean(values.keepOriginals),
          trash: (file) => E().shell.trashItem(file) });
      } catch (error) {
        if (running) await switchFolder().catch((err) => log(`reopen folder: ${err.message}`));
        return { ok: false, message: error.message };
      }
      pathIds = Object.fromEntries(Object.entries(before.pathIds || {}).map(([file, id]) => [moved.pathMap[file] || file, id]));
      moveNotice = [
        `노트 ${moved.moved}개를 새 폴더로 옮겼습니다.`,
        moved.renamed.length ? `같은 이름이 있어 이름을 바꾼 노트: ${moved.renamed.map((r) => r.to).join(', ')}.` : '',
        values.keepOriginals ? '원래 폴더의 파일은 그대로 두었습니다.' : '원래 파일은 휴지통으로 보냈습니다.',
        moved.leftBehind.length ? `휴지통으로 보내지 못해 원래 폴더에 남은 파일: ${moved.leftBehind.join(', ')}.` : '',
      ].filter(Boolean).join(' ');
    }
    store.save({
      notesDir: isDefault ? '' : path.resolve(wanted),
      pathIds,
      ...(moveNotice ? { notice: moveNotice } : {}),
      opacity: values.opacity ?? before.opacity,
      defaultColor: values.defaultColor ?? before.defaultColor,
      fontSize: values.fontSize ?? before.fontSize,
      ...Object.fromEntries(['snoozeMinutes', 'allDayRemind', 'reopenRepeat', 'resetChecks', 'autoDeleteDays', 'receiveDooray', 'receiveMail', 'shareCalendar'].filter((k) => values[k] !== undefined).map((k) => [k, values[k]])),
    });
    const after = settings();
    if (running) applyIntegrationSettings();
    if (running && after.shareCalendar !== before.shareCalendar) ctx.integrations?.publish?.('notes.changed', {});
    if (running && (after.allDayRemind !== before.allDayRemind || after.snoozeMinutes !== before.snoozeMinutes)) todosChanged();
    if (running && after.autoDeleteDays !== before.autoDeleteDays) autoDelete().catch((err) => log(`auto-delete: ${err.message}`));
    if (running) {
      for (const { win } of open.values()) send(win, 'style', style());
      send(listWin, 'style', style());
      if (after.notesDir !== before.notesDir) switchFolder().catch((err) => log(`switch folder: ${err.message}`));
    }
    return { ok: true };
  }

  store.onRemoteChange?.(() => {
    if (!running) return;
    for (const { win } of open.values()) send(win, 'style', style());
    // A note's shared fields (colour, word wrap #137) may have changed on another PC.
    for (const [id, { win }] of open) if (library?.get(id)) send(win, 'meta', meta(id));
    send(listWin, 'style', style());
    pushList();
    checkReminders();
    schedule();
  });

  // Notes and attachments: the engine's file store (#108). The engine reads this folder and exchanges it with
  // the user's other PCs; the widget keeps editing the files here and never sees the sync folder.
  const notesStore = ctx.files?.open?.({
    name: 'notes',
    dir: notesDir,
    include: (rel) => /^(?:(?:보관함|완료)[\\/])?[^\\/]+\.(?:md|txt)$/i.test(rel)
      || /^(?:(?:보관함|완료)[\\/])?[^\\/]+\.assets[\\/][^\\/]+$/i.test(rel),
    idOf: (rel, text) => {
      const file = path.resolve(notesDir(), rel);
      return (/\.md$/i.test(rel) ? md.splitFrontMatter(text).id : null)
        || settings().pathIds[file.toLowerCase()] || rel.replace(/\\/g, '/');
    },
    beforeSync: flushAll,
    // A note locked on another PC leaves its plain version in the engine's backups here (#124).
    onRemoteChange: () => library && scan().then(() => library.purgePlainBackups()),
    maxFileBytes: 20 * 1024 * 1024,
  }) || null;

  return {
    async start() {
      running = true;
      stopping = false;
      crashes = [];
      ctx.handle(CHANNEL, handle);
      ctx.taskbar?.onChange?.(taskbarChanged);
      await startLibrary();
      // #118: "새 노트" and the list from the tray menu, without "할 일 노트 설정" there (the list's right-click has it).
      // Engines before API 1.9 have no tray items. The engine removes them on stop.
      ctx.setTrayItems?.([
        { id: 'new-note', label: '새 할 일 노트', click: () => newMemo().catch((err) => log(err.message)) },
        { id: 'list', label: '할 일 노트 목록', click: () => showList().catch((err) => log(err.message)) },
      ], { settings: false });
      if (settings().listOpen || settings().notice || !library.list().some((m) => open.has(m.id))) showList();
      pollTimer = setInterval(() => scheduleScan(0), 30000);
      pollTimer.unref?.();
      startIntegrations();
      startMcp();
      checkReminders();
      schedule();
      autoDelete().catch((err) => log(`auto-delete: ${err.message}`));
      scheduleAutoDelete();
    },
    stop() {
      clearInterval(autoDeleteTimer);
      autoDeleteTimer = null;
      stopping = true;
      running = false;
      clearTimeout(scanTimer);
      clearInterval(pollTimer);
      clearTimeout(remindTimer);
      remindTimer = null;
      clearTimeout(changedTimer);
      changedTimer = null;
      for (const requestId of [...pendingKeeps.keys()]) settleKeep(requestId, { ok: false, message: '할 일 노트가 꺼졌습니다.' });
      unwatch();
      flushAll();
      for (const { session } of open.values()) session.dispose();
      library?.forgetAll();
      // The engine closes the windows (ctx.onStop); "open" stays as it is so they come back next time.
    },
    focus() {
      if (!running) return false;
      showList().then((win) => win && focusWindow(win));
      return true;
    },
    // Back from away / sleep: reminders that came meanwhile show right away (design 7).
    setPaused(reason) {
      if (!running || reason) return;
      checkReminders();
      schedule();
    },
    desktopWindows: () => [...[...open.values()].map((e) => e.win), listWin].filter(alive),
    needsSetup: () => false,
    settings: {
      get: settingsView,
      save: saveSettings,
      handlers: {
        pickFolder: async () => {
          const res = await E().dialog.showOpenDialog({ title: '노트 폴더 고르기', defaultPath: notesDir(), properties: ['openDirectory', 'createDirectory'] });
          return res.canceled ? null : res.filePaths[0] || null;
        },
        openFolder: () => openNotesFolder(),
        check: (dir) => S.checkNotesDir(String(dir || '').trim(), { widgetDir: ctx.dir, dataDir: ctx.dataDir }),
        autoDeletePreview: (days) => autoDeletePreview(days),
        integrationStatus: () => integrationStatus(),
        importTodo: (opts) => importTodo(opts || {}),
      },
    },
  };
}

module.exports = { create };
