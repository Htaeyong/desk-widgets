// Collapse (#150): a collapsed note is only its title row, as high and as wide as the page measured it (within limits),
// cannot be resized while collapsed, shrinks toward the right edge when it was there, gets its size back when
// expanded (on screen), and opens collapsed after a restart.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./fake-engine');

const ID = 'note00000150';
// fake-engine work area: 0,0 1920x1040

async function openNote(s) {
  await s.call(s.listWindow(), 'refresh');
  await s.call(s.listWindow(), 'open', { id: ID });
  await s.until(() => s.memoWindows().length === 1);
  const win = s.memoWindows()[0];
  await s.call(win, 'init');
  return win;
}

async function started(t) {
  const s = setup();
  t.after(() => s.w.stop());
  await s.w.start();
  s.writeNote('접기', { id: ID, body: '내용\n' });
  await s.w.focus();
  await s.until(() => s.listWindow());
  return s;
}

test('collapse: title row height and width, no resizing; expanding gives the size back', async (t) => {
  const s = await started(t);
  const win = await openNote(s);
  win.setBounds({ x: 10, y: 500, width: 300, height: 260 });
  await s.call(win, 'layout', { headHeight: 31.6 });

  await s.call(win, 'collapse');
  assert.deepEqual(win.getBounds(), { x: 10, y: 500, width: 180, height: 32 }, 'top-left kept; width not measured yet');
  assert.equal(win.resizable, false);
  assert.deepEqual(win.minSize, [110, 32]);
  assert.equal(s.state().memos[ID].expandedWidth, 300);
  assert.equal(s.state().memos[ID].collapsedRight, false);

  // The page measured the title row.
  await s.call(win, 'layout', { titleRowWidth: 142.4 });
  assert.deepEqual(win.getBounds(), { x: 10, y: 500, width: 142, height: 32 });
  await s.call(win, 'layout', { titleRowWidth: 40 });
  assert.equal(win.getBounds().width, 110, 'a very short title: the minimum');
  await s.call(win, 'layout', { titleRowWidth: 900 });
  assert.equal(win.getBounds().width, 300, 'a long title: never wider than the expanded note (max 320)');
  await s.call(win, 'layout', { headHeight: 40 });
  assert.equal(win.getBounds().height, 40, 'a bigger font: a taller row');

  await s.call(win, 'collapse');
  assert.deepEqual(win.getBounds(), { x: 10, y: 500, width: 300, height: 260 });
  assert.equal(win.resizable, true);
  assert.deepEqual(win.minSize, [160, 34]);
});

test('collapse: a note at the right edge shrinks toward it; expanding stays on screen', async (t) => {
  const s = await started(t);
  const win = await openNote(s);
  win.setBounds({ x: 1640, y: 20, width: 260, height: 300 }); // 20 px from the right edge
  await s.call(win, 'layout', { headHeight: 32, titleRowWidth: 150 });
  await s.call(win, 'collapse');
  assert.equal(s.state().memos[ID].collapsedRight, true);
  assert.deepEqual(win.getBounds(), { x: 1750, y: 20, width: 150, height: 32 }, 'right edge kept at 1900');

  // Dragged down to the bottom while collapsed, then expanded: moved up to stay on screen.
  win.setBounds({ x: 1750, y: 1000, width: 150, height: 32 });
  await s.call(win, 'collapse');
  assert.deepEqual(win.getBounds(), { x: 1640, y: 740, width: 260, height: 300 });
});

test('collapse: closed collapsed, it opens collapsed (not at its expanded size)', async (t) => {
  const s = await started(t);
  const win = await openNote(s);
  win.setBounds({ x: 10, y: 500, width: 300, height: 260 });
  await s.call(win, 'collapse');
  s.setState({ memos: { ...s.state().memos, [ID]: { ...s.state().memos[ID], bounds: { x: 10, y: 500, width: 300, height: 260 } } } });
  await s.call(win, 'close');
  const again = await openNote(s);
  assert.equal(again.getBounds().height, 32);
  assert.equal(again.resizable, false);
  await s.call(again, 'layout', { titleRowWidth: 130 });
  assert.deepEqual(again.getBounds(), { x: 10, y: 500, width: 130, height: 32 });
  await s.call(again, 'collapse');
  assert.deepEqual(again.getBounds(), { x: 10, y: 500, width: 300, height: 260 }, 'the size from before collapsing');
});
