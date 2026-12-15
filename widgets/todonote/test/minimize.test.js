// Minimize button of a note (#149): shown only while the note has a taskbar button (engine API 1.12, ctx.taskbar);
// opening the note again brings it back; turning the taskbar off brings minimized notes back.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./fake-engine');

const ID = 'note00000149';

async function openNote(t, opts) {
  const s = setup(opts);
  t.after(() => s.w.stop());
  await s.w.start();
  s.writeNote('작업표시줄', { id: ID, body: '내용\n' });
  await s.w.focus();
  await s.until(() => s.listWindow());
  await s.call(s.listWindow(), 'refresh');
  await s.call(s.listWindow(), 'open', { id: ID });
  await s.until(() => s.memoWindows().length === 1);
  const win = s.memoWindows()[0];
  const init = await s.call(win, 'init');
  return { s, win, init };
}

const lastMeta = (win) => win.sent.filter(([n]) => n === 'meta').map(([, p]) => p).pop();

test('minimize: offered and done only while the note has a taskbar button', async (t) => {
  const taskbar = { on: true };
  const { s, win, init } = await openNote(t, { taskbar });
  assert.equal(init.meta.minimizable, true);
  await s.call(win, 'minimize');
  assert.equal(win.minimized, true);

  // Opening it from the list brings it back.
  await s.call(s.listWindow(), 'open', { id: ID });
  assert.equal(win.minimized, false);

  // Taskbar turned off: the button goes, a minimized note comes back, and minimize does nothing.
  await s.call(win, 'minimize');
  taskbar.set(false);
  assert.equal(win.minimized, false);
  assert.equal(lastMeta(win).minimizable, false);
  await s.call(win, 'minimize');
  assert.equal(win.minimized, false);
  taskbar.set(true);
  assert.equal(lastMeta(win).minimizable, true);
  assert.equal(s.state().memos[ID].minimized, undefined, 'not remembered');
});

test('minimize: an engine without ctx.taskbar (before 1.12) shows no button', async (t) => {
  const { s, win, init } = await openNote(t, {});
  assert.equal(init.meta.minimizable, false);
  await s.call(win, 'minimize');
  assert.equal(win.minimized, false);
});

test('minimize: the list window too; the tray item (showList) brings it back; taskbar off brings it back', async (t) => {
  const taskbar = { on: true };
  const s = setup({ taskbar });
  t.after(() => s.w.stop());
  await s.w.start();
  await s.w.focus();
  await s.until(() => s.listWindow());
  const list = s.listWindow();
  const view = await s.call(list, 'refresh');
  assert.equal(view.minimizable, true);
  await s.call(list, 'minimize');
  assert.equal(list.minimized, true);
  await s.w.focus(); // what the tray's "할 일 노트 목록" does
  assert.equal(list.minimized, false);
  await s.call(list, 'minimize');
  taskbar.set(false);
  assert.equal(list.minimized, false);
  const last = list.sent.filter(([n]) => n === 'list').map(([, p]) => p).pop();
  assert.equal(last.minimizable, false);
  await s.call(list, 'minimize');
  assert.equal(list.minimized, false, 'no taskbar button: no minimize');
});
