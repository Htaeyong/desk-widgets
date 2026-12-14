const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../backend/mcp-tasks');
const { mockLiveClient } = require('../backend/mock-live');

test('task reads include hidden projects, completed posts, matching tags, body and comments', async () => {
  const client = mockLiveClient();
  assert.equal(T.projects([{ id: 'p1', name: '개인 업무보고' }], ['p1']).items[0].hidden_on_dashboard, true);
  const tasks = await T.listPeriodTasks(client, { project_id: 'p1', from: '2026-12-07', to: '2026-12-11', tag: '일일보고' });
  assert.equal(tasks.items[0].done, true);
  assert.equal(tasks.items[0].tags[0], '일일보고');
  const body = await T.readTask(client, { task_id: 'task1' });
  assert.match(body.body, /월요일/);
  const comments = await T.readTaskComments(client, { project_id: 'p1', task_id: 'task1' });
  assert.equal(comments.items[0].body, '확인했습니다.');
  const workflows = await T.listProjectWorkflows(client, { project_id: 'p1' });
  assert.deepEqual(workflows.items.map((item) => item.id), ['w1', 'w2']);
});

test('task input ids and date range are validated before a request', async () => {
  const client = { request: () => { throw new Error('unexpected request'); } };
  await assert.rejects(T.readTask(client, { task_id: '../secret' }), /id/);
  await assert.rejects(T.listPeriodTasks(client, { project_id: 'p1', from: '2026-12-11', to: '2026-12-07' }), /앞/);
});
