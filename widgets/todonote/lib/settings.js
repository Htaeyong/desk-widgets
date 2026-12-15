// Settings of the 할 일 노트 widget (#111, from the sticky notes' #75): the widget's settings.json in its data folder. It holds only what the screen
// needs (window places, colors, which memos are open); the memos themselves live in the notes folder (Documents).
const path = require('path');
const { isInside } = require('./files');

const COLORS = ['yellow', 'pink', 'blue', 'green', 'purple', 'gray', 'dark'];
const LIST_VIEWS = ['memos', 'todo', 'done', 'archive'];
const AUTO_DELETE_DAYS = [0, 7, 14, 30, 90, 365]; // 0 = never
const COLOR_NAMES = { yellow: '노랑', pink: '분홍', blue: '파랑', green: '초록', purple: '보라', gray: '회색', dark: '어두운 색' };
// #141: "new note colour" may also be this value: each new note then gets a random colour from COLORS.
const RANDOM_COLOR = 'random';
const RANDOM_COLOR_NAME = '무작위';

const DEFAULTS = {
  notesDir: '', // empty: Documents\Desk Widgets\할 일 노트
  opacity: 94, // background only (#53-#55): 0..100
  defaultColor: 'yellow', // a COLORS entry or RANDOM_COLOR (#141)
  fontSize: 13,
  listOpen: true,
  listBounds: null,
  listAlwaysOnTop: false,
  listView: 'memos', // 'memos' | 'todo' | 'done' | 'archive'
  // id -> { color, noWrap (#137: long lines scroll sideways instead of wrapping; shared like color), bounds, open,
  //         alwaysOnTop, collapsed, expandedHeight, expandedWidth, collapsedRight (#150: shrinks toward the right edge),
  //         listPinned, autoTitle,
  //         remindedFor, snoozedUntil (reminder state, never in the file, design 3.4), reopen (a repeating note closed by 완료) }
  memos: {},
  pathIds: {}, // lower-case path -> id, for files without our front matter
  titleFormat: {}, // lower-case note folder -> format of its notes (#113 title tidy-up done); this PC only
  notice: '', // a one-time message for the list window
  // To-do notes (#111)
  snoozeMinutes: 10, // "N분 뒤" on a reminder card, 1..120
  allDayRemind: '09:00', // reminder time of all-day to-dos, '' = none
  reopenRepeat: true, // a repeating note closed by 완료 opens again at its next reminder
  resetChecks: true, // default of reset-checks for repeating notes
  autoDeleteDays: 30, // completed notes go to the Recycle Bin after this (0 = never)
  shareCalendar: false, // integrations (#94 rule: off until the user turns them on)
  receiveDooray: false,
  receiveMail: false,
};

const clamp = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
const validBounds = (b) => (b && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(b[k])) ? { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) } : null);

function sanitizeMemo(m) {
  const out = {};
  if (!m || typeof m !== 'object') return out;
  if (COLORS.includes(m.color)) out.color = m.color;
  // Only the non-default value is kept, so a note that wraps (the default) sends nothing to other PCs.
  if (m.noWrap === true) out.noWrap = true;
  const b = validBounds(m.bounds);
  if (b) out.bounds = b;
  for (const k of ['open', 'alwaysOnTop', 'collapsed', 'listPinned', 'autoTitle', 'reopen']) if (m[k] !== undefined) out[k] = Boolean(m[k]);
  if (Number.isFinite(m.expandedHeight)) out.expandedHeight = clamp(m.expandedHeight, 60, 4000, 240);
  if (Number.isFinite(m.expandedWidth)) out.expandedWidth = clamp(m.expandedWidth, 100, 4000, 260);
  if (m.collapsedRight !== undefined) out.collapsedRight = Boolean(m.collapsedRight);
  for (const k of ['remindedFor', 'snoozedUntil']) if (Number.isSafeInteger(m[k]) && m[k] > 0) out[k] = m[k];
  return out;
}

function sanitize(s) {
  const memos = {};
  for (const [id, m] of Object.entries(s.memos || {})) if (/^[\w-]{4,80}$/.test(id)) memos[id] = sanitizeMemo(m);
  const pathIds = {};
  for (const [p, id] of Object.entries(s.pathIds || {})) if (typeof p === 'string' && /^[\w-]{4,80}$/.test(String(id))) pathIds[p] = String(id);
  return {
    ...s,
    notesDir: typeof s.notesDir === 'string' ? s.notesDir.trim() : '',
    opacity: clamp(s.opacity, 0, 100, DEFAULTS.opacity),
    defaultColor: COLORS.includes(s.defaultColor) || s.defaultColor === RANDOM_COLOR ? s.defaultColor : DEFAULTS.defaultColor,
    fontSize: clamp(s.fontSize, 10, 24, DEFAULTS.fontSize),
    listOpen: s.listOpen !== false,
    listBounds: validBounds(s.listBounds),
    listAlwaysOnTop: Boolean(s.listAlwaysOnTop),
    listView: LIST_VIEWS.includes(s.listView) ? s.listView : 'memos',
    memos,
    pathIds,
    titleFormat: Object.fromEntries(Object.entries(s.titleFormat && typeof s.titleFormat === 'object' ? s.titleFormat : {}).filter(([p, v]) => typeof p === 'string' && Number.isSafeInteger(v) && v > 0)),
    notice: typeof s.notice === 'string' ? s.notice.slice(0, 1000) : '',
    snoozeMinutes: clamp(s.snoozeMinutes, 1, 120, DEFAULTS.snoozeMinutes),
    allDayRemind: s.allDayRemind === '' ? '' : /^([01]\d|2[0-3]):[0-5]\d$/.test(s.allDayRemind) ? s.allDayRemind : DEFAULTS.allDayRemind,
    reopenRepeat: s.reopenRepeat !== false,
    resetChecks: s.resetChecks !== false,
    autoDeleteDays: AUTO_DELETE_DAYS.includes(Number(s.autoDeleteDays)) ? Number(s.autoDeleteDays) : DEFAULTS.autoDeleteDays,
    shareCalendar: Boolean(s.shareCalendar),
    receiveDooray: Boolean(s.receiveDooray),
    receiveMail: Boolean(s.receiveMail),
  };
}

/** The default notes folder: Documents\Desk Widgets\할 일 노트. */
const defaultNotesDir = (documents) => path.join(documents, 'Desk Widgets', '할 일 노트');

/**
 * Folders the uninstallers delete (or may delete), so notes must never live there:
 * the widget's install folder and the engine's install root, the widget's data folder and the engine's data root
 * (%APPDATA%\chilgong88\desk-widgets, deleted when the user removes the app with its settings).
 */
function protectedDirs({ widgetDir, dataDir }) {
  const dirs = [];
  if (widgetDir) dirs.push(path.resolve(widgetDir), path.resolve(widgetDir, '..', '..'));
  if (dataDir) dirs.push(path.resolve(dataDir), path.resolve(dataDir, '..', '..'));
  return dirs;
}

/** null when the folder may hold notes, else a message for the settings window. */
function checkNotesDir(dir, where) {
  if (!dir) return null;
  if (!path.isAbsolute(dir) || /^\\\\[?.]\\/.test(dir)) return '노트 폴더는 전체 경로로 적어 주세요 (예: C:\\Users\\이름\\Documents\\할 일 노트).';
  for (const p of protectedDirs(where)) {
    if (isInside(p, dir, { orSame: true })) {
      return '노트 폴더를 프로그램·설정 폴더 안에 둘 수 없습니다. 제거할 때 지워질 수 있습니다. 문서 폴더 같은 곳을 골라 주세요.';
    }
  }
  return null;
}

// The colour shown for a note that has none stored (e.g. a file someone else put in the folder): the setting,
// or the default colour when the setting is random, so such a note does not change colour on every look.
const fallbackColor = (setting) => (COLORS.includes(setting) ? setting : DEFAULTS.defaultColor);

// The colour of a note being created (#141). With RANDOM_COLOR it picks from COLORS, avoiding `previous`
// (the colour of the note made just before) so two new notes in a row look different. `random` returns [0, 1).
function newNoteColor(setting, previous = null, random = Math.random) {
  if (setting !== RANDOM_COLOR) return fallbackColor(setting);
  const pool = COLORS.filter((c) => c !== previous);
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
}

module.exports = { DEFAULTS, COLORS, COLOR_NAMES, RANDOM_COLOR, RANDOM_COLOR_NAME, fallbackColor, newNoteColor, LIST_VIEWS, AUTO_DELETE_DAYS, sanitize, sanitizeMemo, defaultNotesDir, protectedDirs, checkNotesDir };
