const test = require('node:test');
const { createQuitGate } = require('../main/quit-gate');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WidgetHost, WidgetWatcher, discoverWidgets, validateWidgetManifest, checkEngineApi, purgeModules, cleanTrayItems, ENGINE_API } = require('../main/widgets');

function fakeIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      if (handlers.has(channel)) throw new Error(`second handler for ${channel}`);
      handlers.set(channel, fn);
    },
    removeHandler: (channel) => handlers.delete(channel),
  };
}

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));

// Writes <dir>/<id>/widget.json; engineApi defaults to the engine's.
function writeWidget(dir, id, extra = {}) {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  const manifest = typeof extra === 'string' ? extra : JSON.stringify({ id, name: id.toUpperCase(), engineApi: ENGINE_API, version: '1.0.0', ...extra });
  fs.writeFileSync(path.join(dir, id, 'widget.json'), manifest);
}

// A widget module that logs its lifecycle and registers one IPC channel when started.
function fakeModule(log, id) {
  return {
    create(ctx) {
      log.push(`create:${id}`);
      return {
        start() {
          log.push(`start:${id}`);
          ctx.handle(`${id}:ping`, () => 'pong');
          ctx.onStop(() => log.push(`cleanup:${id}`));
        },
        stop: () => log.push(`stop:${id}`),
        focus: () => id === 'b',
        desktopWindows: () => [`win-${id}`],
        setPaused: (reason) => log.push(`paused:${id}:${reason}`),
        needsSetup: () => id === 'a',
        settings: { get: () => ({ id }), handlers: { echo: (x) => `${id}:${x}` } },
      };
    },
  };
}

function makeHost(dir, { enabled = {}, taskbar = {}, folders = [], load, onTrayChange, log: logFn, mcp = null } = {}) {
  const log = [];
  const ipc = fakeIpc();
  const purged = [];
  const host = new WidgetHost({
    sources: () => ({ dirs: [dir], folders }),
    dataDir: (id) => `/data/${id}`,
    getEnabledMap: () => enabled,
    getTaskbarMap: () => taskbar,
    services: (ctx) => ({ engine: `services for ${ctx.id}` }),
    ipc,
    load: load || ((file) => fakeModule(log, path.basename(path.dirname(file)))),
    purge: (d) => purged.push(path.basename(d)),
    log: logFn || (() => {}),
    onTrayChange,
    mcp,
  }).init();
  return { host, log, ipc, enabled, purged };
}

test('engine API: same major and an engine minor at least the widget\'s', () => {
  assert.equal(checkEngineApi('1.0', '1.0'), null);
  assert.equal(checkEngineApi('1.0', '1.3'), null);
  assert.match(checkEngineApi('1.4', '1.3'), /1\.4 이상.*Desk Widgets를 업데이트/);
  assert.match(checkEngineApi('2.0', '1.3'), /Desk Widgets를 업데이트/);
  assert.match(checkEngineApi('1.0', '2.0'), /위젯을 업데이트/);
  assert.match(checkEngineApi(undefined, '1.0'), /engineApi/);
  assert.match(checkEngineApi('1', '1.0'), /engineApi/);
});

test('widget manifest: id must match the folder, name required, files stay inside', () => {
  assert.ok(validateWidgetManifest({ id: 'clock', name: '시계' }, 'clock').manifest);
  assert.equal(validateWidgetManifest({ id: 'clock', name: '시계' }, 'other').manifest, null);
  assert.equal(validateWidgetManifest({ id: 'Clock', name: 'x' }).manifest, null);
  assert.equal(validateWidgetManifest({ id: 'clock' }).manifest, null);
  assert.equal(validateWidgetManifest({ id: 'clock', name: 'x', main: '../evil.js' }).manifest, null);
  assert.equal(validateWidgetManifest({ id: 'clock', name: 'x', settings: { html: 'a.html' } }).manifest, null);
  const m = validateWidgetManifest({ id: 'clock', name: 'x', engineApi: '1.0', settings: { html: 'p.html', script: 'p.js' } }).manifest;
  assert.deepEqual(m.settings, { html: 'p.html', script: 'p.js', style: null });
  assert.equal(m.defaultEnabled, true);
  assert.equal(m.engineApi, '1.0');
  assert.equal(m.main, 'index.js');
});

test('widget discovery: installed folder plus dev folders (dev wins), sorted, broken reported', () => {
  const dir = tmp('widgets');
  writeWidget(dir, 'b', { order: 20 });
  writeWidget(dir, 'a', { order: 10 });
  writeWidget(dir, 'bad', '{ not json');
  const dev = path.join(tmp('dev'), 'b');
  writeWidget(path.dirname(dev), 'b', { order: 20, version: '9.9.9' });
  const found = discoverWidgets({ dirs: [dir, path.join(dir, 'missing')], folders: [dev] });
  assert.deepEqual(found.map((f) => f.manifest?.id ?? 'broken'), ['a', 'b', 'broken']);
  assert.equal(found[1].source, 'dev');
  assert.equal(found[1].manifest.version, '9.9.9');
  assert.match(found[2].errors[0], /widget\.json/);
});

test('widget host: creates every widget, starts the enabled ones (new widgets default to on)', async () => {
  const dir = tmp('widgets');
  writeWidget(dir, 'a', { order: 1 });
  writeWidget(dir, 'b', { order: 2 });
  const { host, log } = makeHost(dir, { enabled: { b: { enabled: false } } });
  assert.deepEqual(log, ['create:a', 'create:b']);
  await host.sync();
  assert.deepEqual(log.slice(2), ['start:a']);
  assert.deepEqual(host.list().map((w) => [w.id, w.enabled, w.status]), [
    ['a', true, 'running'],
    ['b', false, 'off'],
  ]);
  assert.equal(host.get('a').ctx.engine, 'services for a');
  assert.equal(host.get('a').ctx.dataDir, '/data/a');
  assert.equal(host.needsSetup('a'), true);
  assert.equal(host.needsSetup('b'), false); // not running
});

test('widget host: an incompatible widget is listed with the reason and never loaded', async () => {
  const dir = tmp('widgets');
  writeWidget(dir, 'old', { engineApi: '0.9' });
  writeWidget(dir, 'future', { engineApi: '1.99' });
  writeWidget(dir, 'ok');
  const { host, log } = makeHost(dir);
  await host.sync();
  assert.deepEqual(log, ['create:ok', 'start:ok']);
  const byId = Object.fromEntries(host.list().map((w) => [w.id, w]));
  assert.equal(byId.old.status, 'incompatible');
  assert.match(byId.old.message, /위젯을 업데이트/);
  assert.equal(byId.future.status, 'incompatible');
  assert.match(byId.future.message, /Desk Widgets를 업데이트/);
  assert.equal(byId.future.enabled, false);
});

test('widget host: rescan picks up installed, removed and reinstalled widgets', async () => {
  const dir = tmp('widgets');
  writeWidget(dir, 'a');
  const { host, log, ipc, purged } = makeHost(dir);
  await host.sync();
  assert.ok(ipc.handlers.has('a:ping'));

  // Installed while running
  writeWidget(dir, 'b');
  assert.deepEqual(host.rescan(), { added: ['b'], removed: [], updated: [] });
  await host.sync();
  assert.ok(log.includes('start:b'));

  // Nothing changed
  assert.deepEqual(host.rescan(), { added: [], removed: [], updated: [] });

  // Reinstalled (widget.json rewritten): stopped, modules purged, created and started again
  const file = path.join(dir, 'a', 'widget.json');
  const later = new Date(Date.now() + 5000);
  fs.writeFileSync(file, JSON.stringify({ id: 'a', name: 'A', engineApi: ENGINE_API, version: '2.0.0' }));
  fs.utimesSync(file, later, later);
  assert.deepEqual(host.rescan(), { added: [], removed: [], updated: ['a'] });
  assert.ok(purged.includes('a'));
  assert.ok(!ipc.handlers.has('a:ping'));
  await host.sync();
  assert.ok(ipc.handlers.has('a:ping'));
  assert.equal(host.get('a').manifest.version, '2.0.0');

  // Uninstalled: stopped, handlers gone, no longer listed
  fs.rmSync(path.join(dir, 'b'), { recursive: true });
  assert.deepEqual(host.rescan(), { added: [], removed: ['b'], updated: [] });
  assert.ok(log.includes('stop:b') && log.includes('cleanup:b'));
  assert.ok(!ipc.handlers.has('b:ping'));
  assert.deepEqual(host.list().map((w) => w.id), ['a']);
});

test('widget host: turning widgets on/off removes the stopped one\'s IPC and re-registers on start', async () => {
  const dir = tmp('widgets');
  writeWidget(dir, 'a', { order: 1 });
  writeWidget(dir, 'b', { order: 2 });
  const { host, log, ipc, enabled } = makeHost(dir, { enabled: { b: { enabled: false } } });
  await host.sync();
  enabled.a = { enabled: false };
  enabled.b = { enabled: true };
  await host.sync();
  assert.deepEqual(log.slice(3), ['start:b', 'stop:a', 'cleanup:a']);
  assert.ok(!ipc.handlers.has('a:ping'));
  enabled.a = { enabled: true };
  await host.sync();
  assert.ok(ipc.handlers.has('a:ping'));
});

test('widget host: engine features reach only running widgets', async () => {
  const dir = tmp('widgets');
  writeWidget(dir, 'a', { order: 1 });
  writeWidget(dir, 'b', { order: 2 });
  const { host, log } = makeHost(dir, { enabled: { b: { enabled: false } } });
  await host.sync();
  assert.deepEqual(host.desktopWindows(), ['win-a']);
  host.setPaused('locked');
  assert.ok(log.includes('paused:a:locked'));
  assert.ok(!log.some((l) => l.startsWith('paused:b')));
  assert.equal(host.focusAny(), false);
  assert.equal(await host.callSettings('b', 'echo', ['hi']), 'b:hi'); // settings work while off
  await assert.rejects(host.callSettings('a', 'missing'), /Unknown settings call/);
});

test('widget integrations: only allowed running peers can exchange calls and events', async () => {
  const dir = tmp('integrations');
  for (const id of ['dooray', 'mail', 'todo', 'calendar', 'clock']) writeWidget(dir, id, {
    integrationCapabilities: id === 'todo' ? ['todo-receive-external', 'todo-calendar-share'] : [],
  });
  const contexts = {};
  const enabled = {};
  const { host } = makeHost(dir, {
    enabled,
    load: (file) => ({ create(ctx) {
      contexts[ctx.id] = ctx;
      return {
        start() {
          if (ctx.id === 'todo') {
            ctx.integrations.expose('tasks.addExternal', (payload, caller) => ({ ok: true, title: payload.title, caller: caller.sourceId }));
            ctx.integrations.expose('tasks.snapshot', () => ({ ok: true, tasks: [] }));
          }
        },
        stop() {},
      };
    } }),
  });
  await host.sync();
  const dooray = contexts.dooray.integrations;
  const todo = contexts.todo.integrations;
  const calendar = contexts.calendar.integrations;
  assert.equal(dooray.status('todo').running, true);
  assert.equal(dooray.status('todo').engineApi, ENGINE_API);
  assert.equal(dooray.status('todo').engineVersion, require('../../package.json').version);
  assert.ok(dooray.status('todo').capabilities.includes('todo-receive-external'));
  assert.equal(dooray.status('todo').peerEnabled, false);
  assert.equal(todo.setEnabled('dooray', true), true);
  assert.equal(dooray.status('todo').peerEnabled, true);
  assert.equal(calendar.status('todo').peerEnabled, false, 'consent is specific to the peer');
  assert.equal(todo.setEnabled('calendar', true), true);
  assert.equal(calendar.status('todo').peerEnabled, true);
  assert.equal(contexts.clock.integrations.setEnabled('todo', true), false, 'unrelated widgets cannot opt in');
  assert.deepEqual(await dooray.call('todo', 'tasks.addExternal', { title: 'A' }), { ok: true, title: 'A', caller: 'dooray' });
  assert.deepEqual(await calendar.call('todo', 'tasks.snapshot'), { ok: true, tasks: [] });
  assert.deepEqual(await dooray.call('todo', 'tasks.snapshot'), { ok: false, code: 'route-denied' });
  assert.deepEqual(await contexts.clock.integrations.call('todo', 'tasks.addExternal', {}), { ok: false, code: 'route-denied' });
  assert.equal(dooray.expose('tasks.updateDue', () => ({ ok: true })), false);

  const events = [];
  calendar.onEvent('todo', 'tasks.changed', (payload) => events.push(payload));
  const statuses = [];
  calendar.onStatus('todo', (status) => statuses.push(status.running));
  assert.equal(todo.publish('tasks.changed', { revision: 1 }), true);
  await Promise.resolve();
  assert.deepEqual(events, [{ revision: 1 }]);
  assert.equal(dooray.onEvent('todo', 'tasks.changed', () => events.push('wrong')) instanceof Function, true);
  todo.publish('tasks.changed', { revision: 2 });
  await Promise.resolve();
  assert.equal(events.length, 2);

  enabled.todo = { enabled: false };
  await host.sync();
  await Promise.resolve();
  assert.deepEqual(statuses, [false]);
  assert.equal(dooray.status('todo').running, false);
  assert.deepEqual(await dooray.call('todo', 'tasks.addExternal', {}), { ok: false, code: 'target-unavailable' });
  enabled.todo = { enabled: true };
  await host.sync();
  await Promise.resolve();
  assert.deepEqual(statuses, [false, true]);
  assert.deepEqual(await dooray.call('todo', 'tasks.addExternal', { title: 'B' }), { ok: true, title: 'B', caller: 'dooray' });
  enabled.calendar = { enabled: false };
  await host.sync();
  assert.equal(calendar.onStatus('todo', () => {} ) instanceof Function, true);
  todo.publish('tasks.changed', { revision: 3 });
  assert.equal(events.length, 2);
  assert.deepEqual(await calendar.call('todo', 'tasks.snapshot'), { ok: false, code: 'source-unavailable' });
});

test('widget host: a widget whose code fails to load is listed as an error, the others run', async () => {
  const dir = tmp('widgets');
  writeWidget(dir, 'a');
  writeWidget(dir, 'b');
  const log = [];
  const { host } = makeHost(dir, {
    load: (file) => {
      if (file.includes(`${path.sep}a${path.sep}`)) throw new Error('boom');
      return fakeModule(log, 'b');
    },
  });
  await host.sync();
  assert.deepEqual([...host.widgets.keys()], ['b']);
  const a = host.list().find((w) => w.id === 'a');
  assert.equal(a.status, 'error');
  assert.equal(a.message, 'boom');
});

test('purgeModules forgets only that widget folder', () => {
  const dir = path.resolve('/w/dooray');
  const cache = { [path.join(dir, 'index.js')]: 1, [path.join(dir, 'x', 'y.js')]: 1, [path.resolve('/w/dooray2/index.js')]: 1 };
  purgeModules(dir, cache);
  assert.deepEqual(Object.keys(cache), [path.resolve('/w/dooray2/index.js')]);
});

test('widget watcher: notices a widget folder added and removed (debounced), and a folder created later', async () => {
  const root = tmp('watch');
  const dir = path.join(root, 'widgets');
  let changes = 0;
  const watcher = new WidgetWatcher({ dirs: [dir], onChange: () => changes++, debounceMs: 100, pollMs: 100 });
  watcher.start();
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    await settle(150);
    assert.equal(changes, 0); // folder does not exist yet
    fs.mkdirSync(dir);
    await settle(400);
    assert.equal(changes, 1); // attached by the poller, one initial change
    writeWidget(dir, 'a');
    writeWidget(dir, 'b');
    await settle(400);
    assert.equal(changes, 2); // two installs inside the debounce window -> one change
    fs.rmSync(path.join(dir, 'a'), { recursive: true });
    await settle(400);
    assert.equal(changes, 3);
  } finally {
    watcher.stop();
  }
});

test('the widgets in this repository have valid, compatible manifests and package info', () => {
  const found = discoverWidgets({ dirs: [path.join(__dirname, '..', '..', 'widgets')] });
  const byId = Object.fromEntries(found.map((f) => [f.manifest?.id, f]));
  assert.ok(byId.dooray && byId.clock, JSON.stringify(found.map((f) => f.errors)));
  for (const f of found) {
    assert.equal(checkEngineApi(f.manifest.engineApi), null, f.manifest.id);
    assert.ok(fs.existsSync(path.join(f.dir, f.manifest.main)), f.manifest.id);
    if (f.manifest.settings) for (const k of ['html', 'script']) assert.ok(fs.existsSync(path.join(f.dir, f.manifest.settings[k])), `${f.manifest.id} ${k}`);
    const raw = JSON.parse(fs.readFileSync(path.join(f.dir, 'widget.json'), 'utf8'));
    assert.match(raw.package?.productName || '', /^[A-Za-z][A-Za-z0-9]*$/, `${f.manifest.id} package.productName`);
  }
  // Widget code must not reach into the engine: it is installed in another folder.
  for (const f of found) {
    for (const file of fs.readdirSync(f.dir, { recursive: true })) {
      if (!String(file).endsWith('.js') || String(file).startsWith(`test${path.sep}`) || String(file).startsWith(`scripts${path.sep}`)) continue;
      const src = fs.readFileSync(path.join(f.dir, file), 'utf8');
      assert.ok(!/require\(['"][./]*engine\//.test(src) && !src.includes("'../../engine"), `${f.manifest.id}/${file} requires engine files`);
    }
  }
});

test('widget host: ctx.onStop returns a function that takes the cleanup back (#109)', async () => {
  const dir = tmp('widgets');
  writeWidget(dir, 'a');
  const log = [];
  let ctxA = null;
  const { host, enabled } = makeHost(dir, {
    load: () => ({
      create(ctx) {
        ctxA = ctx;
        return { start() {}, stop() {} };
      },
    }),
  });
  await host.sync();
  const off = ctxA.onStop(() => log.push('closed window'));
  ctxA.onStop(() => log.push('kept'));
  off();
  off(); // twice is harmless
  enabled.a = { enabled: false };
  await host.sync();
  assert.deepEqual(log, ['kept']);
});

test('API 1.8 (#108): the to-do notes widget still takes the to-do side next to the to-do widget', async () => {
  const dir = tmp('integrations-todonote');
  for (const id of ['dooray', 'mail', 'todo', 'calendar', 'todonote', 'memo', 'clock']) writeWidget(dir, id, {});
  const contexts = {};
  const { host } = makeHost(dir, {
    enabled: {},
    load: () => ({ create(ctx) {
      contexts[ctx.id] = ctx;
      return {
        start() {
          if (ctx.id === 'todonote') {
            for (const m of ['notes.addExternal', 'notes.snapshot', 'notes.updateDue', 'notes.open']) {
              assert.equal(ctx.integrations.expose(m, (_p, caller) => ({ ok: true, method: m, caller: caller.sourceId })), true, m);
            }
            assert.equal(ctx.integrations.expose('tasks.addExternal', () => ({})), false, 'the old method names stay the to-do widget\'s');
          }
          if (ctx.id === 'todo') ctx.integrations.expose('tasks.addExternal', () => ({ ok: true, todo: true }));
        },
        stop() {},
      };
    } }),
  });
  await host.sync();
  const { dooray, mail, calendar, clock, todonote } = Object.fromEntries(Object.entries(contexts).map(([id, c]) => [id, c.integrations]));
  assert.deepEqual(await dooray.call('todonote', 'notes.addExternal', {}), { ok: true, method: 'notes.addExternal', caller: 'dooray' });
  assert.deepEqual(await mail.call('todonote', 'notes.open', {}), { ok: true, method: 'notes.open', caller: 'mail' });
  for (const m of ['notes.snapshot', 'notes.updateDue', 'notes.open']) assert.equal((await calendar.call('todonote', m, {})).ok, true, m);
  // The frozen to-do widget's routes stay.
  assert.deepEqual(await dooray.call('todo', 'tasks.addExternal', {}), { ok: true, todo: true });
  // Not allowed: other methods, other callers, the notes calling out.
  assert.deepEqual(await dooray.call('todonote', 'notes.snapshot', {}), { ok: false, code: 'route-denied' });
  assert.deepEqual(await mail.call('todonote', 'notes.updateDue', {}), { ok: false, code: 'route-denied' });
  assert.deepEqual(await clock.call('todonote', 'notes.open', {}), { ok: false, code: 'route-denied' });
  // The sticky notes widget (memo) stays a plain notes widget: no routes to it.
  assert.deepEqual(await dooray.call('memo', 'notes.addExternal', {}), { ok: false, code: 'route-denied' });
  assert.equal(contexts.memo.integrations.expose('notes.addExternal', () => ({})), false);
  assert.deepEqual(await contexts.memo.integrations.importLegacy('todo'), { ok: false, code: 'route-denied' });
  assert.deepEqual(await todonote.call('calendar', 'events.list', {}), { ok: false, code: 'route-denied' });
  // notes.changed reaches the calendar only.
  const got = [];
  calendar.onEvent('todonote', 'notes.changed', () => got.push('calendar'));
  dooray.onEvent('todonote', 'notes.changed', () => got.push('dooray'));
  assert.equal(todonote.publish('notes.changed', {}), true);
  assert.equal(todonote.publish('tasks.changed', {}), false);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(got, ['calendar']);
  assert.equal(todonote.setEnabled('dooray', true), true);
  assert.equal(dooray.status('todonote').peerEnabled, true);
  assert.equal(clock.status('todonote').installed, false, 'unrelated widgets do not see the notes');
});

test('importLegacy (#111): only the notes read the frozen to-do widget, read only and cleaned', async () => {
  const dir = tmp('import-legacy');
  const data = tmp('import-legacy-data');
  for (const id of ['todonote', 'todo', 'dooray']) writeWidget(dir, id, {});
  const contexts = {};
  const host = new WidgetHost({
    sources: () => ({ dirs: [dir], folders: [] }),
    dataDir: (id) => path.join(data, id),
    getEnabledMap: () => ({}),
    ipc: fakeIpc(),
    load: () => ({ create: (ctx) => ((contexts[ctx.id] = ctx), { start() {}, stop() {} }) }),
    purge: () => {},
    log: () => {},
  }).init();
  await host.sync();
  // No to-do data yet: nothing to import.
  assert.deepEqual(await contexts.todonote.integrations.importLegacy('todo'), { ok: true, result: { lists: [], tasks: [] }, installed: false });
  fs.mkdirSync(path.join(data, 'todo'), { recursive: true });
  const file = path.join(data, 'todo', 'settings.json');
  const raw = {
    alwaysOnTop: true,
    themeOpacity: { default: 80 },
    lists: [{ id: 'inbox', name: '' }, { id: 'work', name: '업무' }, { id: 'BAD ID', name: 'x' }],
    tasks: [
      { id: 't1', listId: 'work', title: ' 보고서 ', dueAt: 1790000000000, dateOnly: false, repeatWeekday: 5, remindedFor: 1, completedAt: null, source: { widgetId: 'dooray', itemId: '9', url: 'https://x.dooray.com/9' } },
      { id: 't2', listId: 'inbox', title: '우유', dueAt: null, repeatWeekday: 3, completedAt: 1780000000000, source: { widgetId: 'clock', itemId: '1' } },
      { id: 't3', listId: 'gone', title: '목록 없음' },
      { id: 't4', listId: 'inbox', title: '' },
    ],
  };
  fs.writeFileSync(file, JSON.stringify(raw));
  const before = fs.readFileSync(file, 'utf8');
  const r = await contexts.todonote.integrations.importLegacy('todo');
  assert.deepEqual(r, {
    ok: true,
    result: {
      lists: [{ id: 'inbox', name: '' }, { id: 'work', name: '업무' }],
      tasks: [
        { id: 't1', listId: 'work', title: '보고서', dueAt: 1790000000000, dateOnly: false, repeatWeekday: 5, completedAt: null, source: { widgetId: 'dooray', itemId: '9', url: 'https://x.dooray.com/9' } },
        { id: 't2', listId: 'inbox', title: '우유', dueAt: null, dateOnly: false, repeatWeekday: null, completedAt: 1780000000000, source: null },
      ],
    },
  });
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the to-do widget\'s file is never changed');
  assert.deepEqual(await contexts.dooray.integrations.importLegacy('todo'), { ok: false, code: 'route-denied' });
  assert.deepEqual(await contexts.todonote.integrations.importLegacy('dooray'), { ok: false, code: 'route-denied' });
  fs.writeFileSync(file, '{ broken');
  assert.deepEqual(await contexts.todonote.integrations.importLegacy('todo'), { ok: false, code: 'unreadable' });
});

test('tray items (#118): cleaned to a few unique, short, clickable items', () => {
  const click = () => {};
  assert.deepEqual(cleanTrayItems(null), []);
  assert.deepEqual(cleanTrayItems([
    { id: 'new', label: '  새 \n 노트 ', click },
    { id: 'new', label: '같은 id', click },
    { id: '', label: 'id 없음', click },
    { id: 'nolabel', label: '   ', click },
    { id: 'noclick', label: '클릭 없음' },
    { id: 'long', label: '가'.repeat(40), click },
    { id: 'c', label: 'C', click },
    { id: 'd', label: 'D', click },
  ]), [
    { id: 'new', label: '새 노트', click },
    { id: 'long', label: '가'.repeat(24), click },
    { id: 'c', label: 'C', click },
  ]);
});

test('API 1.9 (#118): a running widget sets tray items; they change the tray and go away when it stops', async () => {
  assert.equal(checkEngineApi('1.9'), null, 'the engine still provides API 1.9');
  const dir = tmp('tray');
  writeWidget(dir, 'a', { order: 2 });
  writeWidget(dir, 'b', { order: 1 });
  const contexts = {};
  const clicks = [];
  const logged = [];
  let changes = 0;
  const { host, enabled } = makeHost(dir, {
    onTrayChange: () => changes++,
    log: (m) => logged.push(m),
    load: () => ({ create(ctx) {
      contexts[ctx.id] = ctx;
      return { start() {}, stop() {} };
    } }),
  });
  assert.equal(contexts.a.setTrayItems([{ id: 'x', label: 'X', click() {} }]), false, 'not before it starts');
  await host.sync();
  assert.equal(changes, 0);
  assert.equal(contexts.a.setTrayItems([{ id: 'new', label: '새 노트', click: () => clicks.push('a:new') }]), true);
  assert.equal(contexts.b.setTrayItems([{ id: 'boom', label: '실패', click: () => { throw new Error('boom'); } }]), true);
  assert.equal(changes, 2);
  // Widget order (b before a), with the widget id for the tray menu.
  assert.deepEqual(host.trayItems().map(({ widgetId, id, label }) => ({ widgetId, id, label })), [
    { widgetId: 'b', id: 'boom', label: '실패' },
    { widgetId: 'a', id: 'new', label: '새 노트' },
  ]);
  for (const item of host.trayItems()) item.click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(clicks, ['a:new']);
  assert.match(logged.join('\n'), /widget b tray boom: .*boom/, 'a failing click is logged, not thrown');
  // Stopping removes the items and refreshes the tray; a stopped widget cannot add them back.
  enabled.a = { enabled: false };
  await host.sync();
  assert.equal(changes, 3);
  assert.deepEqual(host.trayItems().map((i) => i.id), ['boom']);
  assert.equal(contexts.a.setTrayItems([{ id: 'new', label: '새 노트', click() {} }]), false);
  // [] clears; a widget without items does not refresh the tray when it stops.
  assert.equal(contexts.b.setTrayItems([]), true);
  assert.equal(changes, 4);
  enabled.b = { enabled: false };
  await host.sync();
  assert.equal(changes, 4);
  assert.deepEqual(host.trayItems(), []);
});

test('#118 a widget can leave its "<name> 설정" tray item out; stopping brings the default back', async () => {
  const dir = tmp('tray-settings');
  writeWidget(dir, 'a');
  let ctxA;
  let changes = 0;
  const { host, enabled } = makeHost(dir, {
    onTrayChange: () => changes++,
    load: () => ({ create(ctx) {
      ctxA = ctx;
      return { start() {}, stop() {} };
    } }),
  });
  await host.sync();
  assert.equal(host.traySettings('a'), true, 'shown by default');
  assert.equal(ctxA.setTrayItems([{ id: 'list', label: '목록', click() {} }], { settings: false }), true);
  assert.equal(host.traySettings('a'), false);
  assert.equal(ctxA.setTrayItems([{ id: 'list', label: '목록', click() {} }]), true);
  assert.equal(host.traySettings('a'), true, 'each call states it again');
  ctxA.setTrayItems([], { settings: false });
  assert.equal(host.traySettings('a'), false, 'no items, settings still left out');
  const before = changes;
  enabled.a = { enabled: false };
  await host.sync();
  assert.equal(changes, before + 1, 'the tray is rebuilt when it stops');
  assert.equal(host.traySettings('a'), true);
});

test('API 1.10 (#120): a running widget registers MCP tools; the engine drops them when it stops', async () => {
  assert.equal(ENGINE_API, '1.12');
  assert.equal(checkEngineApi('1.10'), null);
  assert.match(checkEngineApi('1.10', '1.9'), /1\.10 이상/, '1.10 is newer than 1.9 (numeric minor)');
  const dir = tmp('mcp-tools');
  writeWidget(dir, 'a');
  let ctxA;
  const calls = [];
  const mcp = {
    register: (id, info, tools) => (calls.push(['register', id, info.name, tools.length, info.active()]), tools.length),
    unregister: (id) => calls.push(['unregister', id]),
  };
  const { host, enabled } = makeHost(dir, {
    mcp,
    load: () => ({ create(ctx) {
      ctxA = ctx;
      return { start() {}, stop() {} };
    } }),
  });
  assert.equal(ctxA.mcp.registerTools([{ name: 'x', run() {} }]), false, 'not before it starts');
  await host.sync();
  assert.equal(ctxA.mcp.registerTools([{ name: 'x', run() {} }]), true);
  assert.equal(ctxA.mcp.userInteraction, true, '#131: tools may ask for the user approval on every call');
  assert.deepEqual(calls, [['register', 'a', 'A', 1, true]]);
  enabled.a = { enabled: false };
  await host.sync();
  assert.deepEqual(calls.at(-1), ['unregister', 'a']);
  assert.equal(ctxA.mcp.registerTools([{ name: 'x', run() {} }]), false);
});

test('without an MCP host the context has no ctx.mcp (widgets check ctx.mcp?.registerTools)', async () => {
  const dir = tmp('mcp-none');
  writeWidget(dir, 'a');
  let ctxA;
  const { host } = makeHost(dir, { load: () => ({ create(ctx) { ctxA = ctx; return { start() {}, stop() {} }; } }) });
  await host.sync();
  assert.equal(ctxA.mcp, undefined);
});

test('confirmQuit: a running widget can keep the app open; a failing one cannot block quitting (#129)', async () => {
  const dir = tmp('dw-quit');
  const ask = { a: true, b: false, off: false, broken: null };
  for (const id of Object.keys(ask)) writeWidget(dir, id);
  const log = [];
  const instance = (id) => ({ start() {}, stop() {}, confirmQuit: id === 'plain' ? undefined : () => { log.push(id); if (ask[id] === null) throw new Error('boom'); return ask[id]; } });
  const dataRoot = tmp('dw-quit-data');
  const host = new WidgetHost({ sources: () => ({ dirs: [dir], folders: [] }), dataDir: (id) => path.join(dataRoot, id), getEnabledMap: () => ({ a: { enabled: true }, b: { enabled: true }, off: { enabled: false }, broken: { enabled: true } }), ipc: fakeIpc(), load: (file) => ({ create: () => instance(path.basename(path.dirname(file))) }), purge: () => {}, log: () => {} });
  host.rescan();
  await host.sync();
  assert.equal(host.confirmQuit(), false);
  assert.ok(!log.includes('off'), 'a widget that is off is not asked');
  ask.b = true;
  assert.equal(host.confirmQuit(), true);
  assert.ok(log.includes('broken'));
});

test('quit gate: a person can be asked; the engine quitting for its installer never is (#129)', () => {
  let asked = 0;
  let answer = false;
  const gate = createQuitGate(() => { asked++; return answer; });
  assert.equal(gate.allows(), false);
  answer = true;
  assert.equal(gate.allows(), true);
  assert.equal(asked, 2);
  answer = false;
  gate.unattended();
  assert.equal(gate.allows(), true);
  assert.equal(asked, 2, 'no question once unattended');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.js'), 'utf8');
  assert.match(main, /item\.kind === 'engine'\) \{\s*quitGate\.unattended\(\);[^\n]*\s*setTimeout\(\(\) => app\.quit\(\), 1500\)/, 'the update path quits unattended');
  assert.match(main, /app\.on\('before-quit', \(event\) => \{[\s\S]{0,200}if \(!quitGate\.allows\(\)\) \{\s*event\.preventDefault\(\);\s*return;/, 'and nothing has stopped when the quit is held');
  assert.doesNotMatch(main, /showMessageBoxSync/, 'nothing blocks the main process on a question');
});

test('widget manifest (#149): taskbar default and icon (a PNG inside the widget folder)', () => {
  const ok = validateWidgetManifest({ id: 'x', name: 'X', engineApi: ENGINE_API, taskbar: true, icon: 'img/icon.png' }, 'x').manifest;
  assert.equal(ok.taskbar, true);
  assert.equal(ok.icon, 'img/icon.png');
  const plain = validateWidgetManifest({ id: 'x', name: 'X', engineApi: ENGINE_API }, 'x').manifest;
  assert.equal(plain.taskbar, false);
  assert.equal(plain.icon, null);
  for (const icon of ['../icon.png', 'icon.ico', 'C:\\icon.png', 'a b.png', 7]) {
    assert.equal(validateWidgetManifest({ id: 'x', name: 'X', engineApi: ENGINE_API, icon }, 'x').manifest.icon, null, String(icon));
  }
  assert.equal(validateWidgetManifest({ id: 'x', name: 'X', engineApi: ENGINE_API, taskbar: 'yes' }, 'x').manifest.taskbar, false);
});

test('widget host (#149): taskbar buttons follow the user\'s choice, else the manifest default', () => {
  const dir = tmp('widgets-taskbar');
  writeWidget(dir, 'note', { taskbar: true, icon: 'icon.png' });
  writeWidget(dir, 'clock');
  const taskbar = {};
  const { host } = makeHost(dir, { taskbar });
  assert.equal(host.showsInTaskbar('note'), true);
  assert.equal(host.showsInTaskbar('clock'), false);
  assert.equal(host.showsInTaskbar('missing'), false);
  taskbar.note = false;
  taskbar.clock = true;
  assert.equal(host.showsInTaskbar('note'), false);
  assert.equal(host.showsInTaskbar('clock'), true);
  const listed = Object.fromEntries(host.list().map((w) => [w.id, w.taskbar]));
  assert.deepEqual(listed, { clock: true, note: false });
  assert.equal(host.iconPath('note'), path.join(dir, 'note', 'icon.png'));
  assert.equal(host.iconPath('clock'), null);
});
