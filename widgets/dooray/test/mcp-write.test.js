const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TaskWriter } = require('../backend/mcp-write');
const { TOOLS } = require('../backend/mcp-write');

test('write tools declare engine write gates and strict inputs', () => {
  const { cleanTools, checkInput } = require('../../../engine/main/mcp-host');
  const cleaned = cleanTools(TOOLS.map((tool) => ({ ...tool, run() {} })));
  assert.equal(cleaned.length, TOOLS.length);
  assert.equal(cleaned.find((tool) => tool.name === 'create_task').write, true);
  assert.equal(cleaned.find((tool) => tool.name === 'write_status').write, false);
  assert.match(checkInput(TOOLS[0].inputSchema, { project_id: 'p1', title: 'x', body: 'y', bad: 1 }), /알 수 없는 입력/);
});

test('approved API POST and PUT use the widget token only in its header and refuse redirects', async () => {
  const { createClient } = require('../backend/dooray');
  const before = global.fetch;
  const seen = [];
  global.fetch = async (url, options) => {
    seen.push({ url: String(url), options });
    return new Response(JSON.stringify({ result: { id: 'new1' } }), { status: 200 });
  };
  try {
    const client = createClient({ token: 'fake-private-token', timeoutMs: 1000, maxRetries: 0 });
    assert.equal((await client.post('/project/v1/projects/p1/posts', { subject: '제목' })).result.id, 'new1');
    assert.equal(seen[0].options.method, 'POST');
    assert.equal(seen[0].options.redirect, 'manual');
    assert.equal(seen[0].options.headers.Authorization, 'dooray-api fake-private-token');
    assert.ok(!seen[0].url.includes('fake-private-token'));
    assert.equal(JSON.parse(seen[0].options.body).subject, '제목');
    await client.put('/project/v1/projects/p1/posts/task1', { subject: '새 제목' });
    assert.equal(seen[1].options.method, 'PUT');
    assert.equal(seen[1].options.redirect, 'manual');
    assert.equal(seen[1].options.headers.Authorization, 'dooray-api fake-private-token');
  } finally { global.fetch = before; }
});

function setup(approve) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dooray-writer-'));
  const sent = [];
  const state = { aiWriteProjectIds: ['p1'] };
  const post = { id: 'task1', project: { id: 'p1' }, subject: '원래 업무', body: { mimeType: 'text/x-markdown', content: '예전 본문' }, workflow: { id: 'w1', name: '등록' }, workflowClass: 'registered', updatedAt: '2026-12-14T00:00:00Z' };
  const writer = new TaskWriter({
    settings: () => state,
    projects: () => [{ id: 'p1', name: '기술팀-업무보고' }],
    client: () => ({
      request: async (route) => route.endsWith('/tags') ? { result: [{ id: 'tag1', name: '주간보고' }] } :
        route.endsWith('/workflows') ? { result: [{ id: 'w1', name: '등록' }, { id: 'w2', name: '진행' }] } : { result: structuredClone(post) },
      post: async (route, payload) => { sent.push({ route, payload }); return { result: { id: 'new1' } }; },
      put: async (route, payload) => { sent.push({ route, payload }); return { result: {} }; },
    }),
    approve,
    historyFile: path.join(dir, 'history.jsonl'),
    approvalMs: 30,
  });
  return { writer, sent, state, post, dir };
}

test('no Dooray POST before approval; approved task records exact content', async () => {
  let accept;
  const t = setup(() => new Promise((resolve) => { accept = resolve; }));
  try {
    const pending = await t.writer.submit('task', { project_id: 'p1', title: '주간보고', body: '월요일\n화요일', tag: '주간보고' }, { client: 'AI Widgets' });
    assert.equal(pending.status, 'waiting_approval');
    assert.equal(t.sent.length, 0);
    await new Promise((resolve) => setImmediate(resolve));
    accept('accept');
    await t.writer.jobs.get(pending.write_id).promise;
    assert.equal(t.writer.status({ write_id: pending.write_id }).status, 'done');
    assert.deepEqual(t.sent[0], { route: '/project/v1/projects/p1/posts', payload: { subject: '주간보고', body: { mimeType: 'text/x-markdown', content: '월요일\n화요일' }, tagIds: ['tag1'] } });
    const history = fs.readFileSync(path.join(t.dir, 'history.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(history[1].body, '월요일\n화요일');
    assert.equal(history[1].project, '기술팀-업무보고');
  } finally { t.writer.stop(); fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('rejected or timed-out approval never sends; unlisted project is refused', async () => {
  const t = setup(() => Promise.resolve('rejected'));
  try {
    await assert.rejects(t.writer.submit('task', { project_id: 'p2', title: 'X', body: 'Y' }), /허용/);
    const pending = await t.writer.submit('comment', { project_id: 'p1', task_id: 'task1', body: '댓글' });
    await t.writer.jobs.get(pending.write_id).promise;
    assert.equal(t.writer.status({ write_id: pending.write_id }).status, 'declined');
    assert.equal(t.sent.length, 0);
    const timeout = setup(() => new Promise(() => {}));
    try {
      const waiting = await timeout.writer.submit('task', { project_id: 'p1', title: 'X', body: 'Y' });
      await timeout.writer.jobs.get(waiting.write_id).promise;
      assert.equal(timeout.sent.length, 0);
      assert.equal(timeout.writer.status({ write_id: waiting.write_id }).status, 'declined');
    } finally { timeout.writer.stop(); fs.rmSync(timeout.dir, { recursive: true, force: true }); }
  } finally { t.writer.stop(); fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('approved edit records the original and new full text and sends one PUT', async () => {
  let accept;
  const t = setup(() => new Promise((resolve) => { accept = resolve; }));
  try {
    const pending = await t.writer.submit('edit', { project_id: 'p1', task_id: 'task1', title: '새 업무', body: '새 본문' });
    assert.equal(t.sent.length, 0);
    await new Promise((resolve) => setImmediate(resolve));
    accept('accept');
    await t.writer.jobs.get(pending.write_id).promise;
    assert.equal(t.writer.status({ write_id: pending.write_id }).status, 'done');
    assert.deepEqual(t.sent, [{ route: '/project/v1/projects/p1/posts/task1', payload: { subject: '새 업무', body: { mimeType: 'text/x-markdown', content: '새 본문' } } }]);
    const history = fs.readFileSync(path.join(t.dir, 'history.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(history[0].before.body, '예전 본문');
    assert.equal(history[0].after.body, '새 본문');
    assert.equal(history[1].phase, 'sent');
  } finally { t.writer.stop(); fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('status change checks the workflow list and blocks writes after a concurrent edit', async () => {
  let accept;
  const t = setup(() => new Promise((resolve) => { accept = resolve; }));
  try {
    await assert.rejects(t.writer.submit('workflow', { project_id: 'p1', task_id: 'task1', workflow_id: 'missing' }), /상태 목록/);
    const pending = await t.writer.submit('workflow', { project_id: 'p1', task_id: 'task1', workflow_id: 'w2' });
    assert.equal(t.writer.jobs.get(pending.write_id).record.before.workflow_name, '등록');
    assert.equal(t.writer.jobs.get(pending.write_id).record.after.workflow_name, '진행');
    t.post.subject = '다른 사람이 바꿈';
    await new Promise((resolve) => setImmediate(resolve));
    accept('accept');
    await t.writer.jobs.get(pending.write_id).promise;
    assert.throws(() => t.writer.status({ write_id: pending.write_id }), /다시 읽고/);
    assert.equal(t.sent.length, 0);
  } finally { t.writer.stop(); fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('approved workflow change sends its id, while rejection sends nothing', async () => {
  const t = setup(() => Promise.resolve('accept'));
  try {
    const pending = await t.writer.submit('workflow', { project_id: 'p1', task_id: 'task1', workflow_id: 'w2' });
    await t.writer.jobs.get(pending.write_id).promise;
    assert.deepEqual(t.sent, [{ route: '/project/v1/projects/p1/posts/task1/set-workflow', payload: { workflowId: 'w2' } }]);
    const rejected = setup(() => Promise.resolve('rejected'));
    try {
      const wait = await rejected.writer.submit('edit', { project_id: 'p1', task_id: 'task1', title: '다른 제목' });
      await rejected.writer.jobs.get(wait.write_id).promise;
      assert.equal(rejected.sent.length, 0);
    } finally { rejected.writer.stop(); fs.rmSync(rejected.dir, { recursive: true, force: true }); }
  } finally { t.writer.stop(); fs.rmSync(t.dir, { recursive: true, force: true }); }
});
