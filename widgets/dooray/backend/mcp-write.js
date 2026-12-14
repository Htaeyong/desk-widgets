// Approved Dooray task and comment creation. Each request waits for a notification-card decision.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID = /^[A-Za-z0-9_-]{1,40}$/;
const JOB_ID = /^[a-f0-9]{16}$/;
const APPROVAL_MS = 120000;
const HISTORY_MAX = 500;

function validId(value) {
  const result = String(value || '').trim();
  if (!ID.test(result)) throw new Error('올바른 프로젝트·업무 id를 넣어 주세요.');
  return result;
}

function content(value, label, max) {
  const result = String(value || '').trim();
  if (!result || result.length > max) throw new Error(`${label}은 1~${max}자로 입력해 주세요.`);
  return result;
}

function snapshot(post) {
  return {
    title: String(post.subject || ''),
    body: String(post.body?.content || ''),
    mime_type: String(post.body?.mimeType || 'text/x-markdown'),
    workflow_id: String(post.workflow?.id || ''),
    workflow_name: String(post.workflow?.name || ''),
    workflow_class: String(post.workflowClass || ''),
    updated_at: String(post.updatedAt || ''),
  };
}

function sameSnapshot(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

class TaskWriter {
  constructor({ settings, projects, client, approve, expire = () => {}, historyFile, now = () => Date.now(), approvalMs = APPROVAL_MS }) {
    Object.assign(this, { settings, projects, client, approve, expire, historyFile, now, approvalMs });
    this.jobs = new Map();
    this.active = true;
    this.pending = new Set();
  }

  start() { this.active = true; }

  stop() {
    this.active = false;
    for (const settle of this.pending) settle('unavailable');
  }

  allowed(projectId) {
    if (!this.settings().aiWriteProjectIds.includes(projectId)) throw new Error('이 프로젝트는 AI 글쓰기가 허용되지 않았습니다. 두레이 위젯 설정에서 허용해 주세요.');
    const project = this.projects().find((p) => String(p.id) === projectId);
    if (!project) throw new Error('두레이 계정의 프로젝트 목록에서 찾을 수 없습니다.');
    return String(project.name || project.code || projectId);
  }

  async submit(kind, input, info = {}) {
    if (!this.active) throw new Error('두레이 위젯이 종료되었습니다.');
    const projectId = validId(input.project_id);
    const projectName = this.allowed(projectId);
    let title;
    let body;
    let taskId = null;
    let tag = null;
    let tagId = null;
    let before = null;
    let after = null;
    if (kind === 'task') {
      title = content(input.title, '제목', 200);
      body = content(input.body, '본문', 5000);
      if (input.tag) {
        tag = content(input.tag, '태그', 80);
        const tags = (await this.client().request(`/project/v1/projects/${projectId}/tags`, { page: 0, size: 100 }))?.result || [];
        const found = tags.find((item) => String(item.id) === tag || String(item.name) === tag);
        if (!found) throw new Error('이 프로젝트에서 태그를 찾지 못했습니다. 태그 이름을 확인해 주세요.');
        tagId = String(found.id);
        tag = String(found.name || tag);
      }
    } else {
      taskId = validId(input.task_id);
      const post = (await this.client().request(`/project/v1/posts/${taskId}`))?.result;
      if (!post || String(post.project?.id) !== projectId) throw new Error('업무가 허용된 프로젝트에 속하는지 확인할 수 없습니다.');
      title = String(post.subject || '').slice(0, 200);
      if (kind === 'comment') body = content(input.body, '댓글', 5000);
      else {
        before = snapshot(post);
        if (kind === 'edit') {
          if (input.title === undefined && input.body === undefined) throw new Error('바꿀 제목이나 본문을 넣어 주세요.');
          if (before.body.length > 5000) throw new Error('기존 본문이 길어 승인 카드에 전부 표시할 수 없습니다.');
          if (input.body !== undefined && before.mime_type !== 'text/x-markdown') throw new Error('Markdown 본문이 아닌 업무는 이 도구로 수정할 수 없습니다.');
          after = { ...before,
            title: input.title === undefined ? before.title : content(input.title, '제목', 200),
            body: input.body === undefined ? before.body : content(input.body, '본문', 5000) };
          if (after.title === before.title && after.body === before.body) throw new Error('바뀐 내용이 없습니다.');
        } else if (kind === 'workflow') {
          const workflowId = validId(input.workflow_id);
          const listed = (await this.client().request(`/project/v1/projects/${projectId}/workflows`))?.result;
          const workflows = Array.isArray(listed) ? listed : Array.isArray(listed?.contents) ? listed.contents : [];
          const workflow = workflows.find((item) => String(item.id) === workflowId);
          if (!workflow) throw new Error('프로젝트의 업무 상태 목록에서 찾지 못했습니다.');
          if (workflowId === before.workflow_id) throw new Error('이미 같은 상태입니다.');
          after = { ...before, workflow_id: workflowId, workflow_name: String(workflow.name || ''),
            workflow_class: String(workflow.workflowClass || workflow.class || workflow.workflow_class || '') };
        } else throw new Error('지원하지 않는 두레이 글쓰기 종류입니다.');
      }
    }
    const record = { kind, project_id: projectId, project: projectName, task_id: taskId, title, body, tag, tag_id: tagId,
      ...(before ? { before, after } : {}) };
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(record)).digest('hex');
    const existing = [...this.jobs.values()].find((job) => job.fingerprint === fingerprint && !['declined', 'failed'].includes(job.state) && this.now() - job.createdAt < 600000);
    if (existing) return this.result(existing);
    const id = crypto.randomBytes(8).toString('hex');
    const job = { id, fingerprint, createdAt: this.now(), state: 'waiting_approval', record, client: String(info.client || 'AI 도우미').slice(0, 80), result: null, error: null };
    this.jobs.set(id, job);
    while (this.jobs.size > HISTORY_MAX) this.jobs.delete(this.jobs.keys().next().value);
    job.promise = this.process(job).catch((error) => { job.state = 'failed'; job.error = error; });
    return this.result(job);
  }

  async process(job) {
    const answer = await this.ask(job);
    if (answer !== 'accept' || !this.active) {
      job.state = 'declined';
      job.result = { reason: answer === 'accept' ? 'unavailable' : answer };
      return;
    }
    try {
      this.allowed(job.record.project_id);
      if (job.record.before) {
        const current = (await this.client().request(`/project/v1/posts/${job.record.task_id}`))?.result;
        if (!current || String(current.project?.id) !== job.record.project_id || !sameSnapshot(snapshot(current), job.record.before)) {
          throw new Error('승인을 기다리는 동안 업무가 바뀌었습니다. 다시 읽고 요청해 주세요.');
        }
      }
      job.state = 'sending';
      const { kind, project_id: projectId, task_id: taskId, title, body, tag_id: tagId } = job.record;
      const route = kind === 'task' ? `/project/v1/projects/${projectId}/posts` : kind === 'comment' ? `/project/v1/projects/${projectId}/posts/${taskId}/logs` :
        kind === 'workflow' ? `/project/v1/projects/${projectId}/posts/${taskId}/set-workflow` : `/project/v1/projects/${projectId}/posts/${taskId}`;
      const payload = kind === 'task'
        ? { subject: title, body: { mimeType: 'text/x-markdown', content: body }, ...(tagId ? { tagIds: [tagId] } : {}) }
        : kind === 'comment' ? { body: { mimeType: 'text/x-markdown', content: body } }
          : kind === 'workflow' ? { workflowId: job.record.after.workflow_id }
            : { subject: job.record.after.title, body: { mimeType: job.record.after.mime_type, content: job.record.after.body } };
      this.record({ ...job.record, client: job.client, phase: 'approved', approved_at: new Date(this.now()).toISOString() });
      const response = kind === 'task' || kind === 'comment' ? await this.client().post(route, payload) : await this.client().put(route, payload);
      const createdId = String(response?.result?.id || '');
      let historySaved = true;
      try { this.record({ ...job.record, client: job.client, phase: 'sent', sent_at: new Date(this.now()).toISOString(), created_id: createdId }); }
      catch { historySaved = false; }
      job.result = { ...(kind === 'task' || kind === 'comment' ? { created_id: createdId } : {}), project_id: projectId, task_id: taskId, title, history_saved: historySaved };
      job.state = 'done';
    } catch (error) {
      job.state = 'failed';
      job.error = error;
    }
  }

  async ask(job) {
    let timer;
    let settle;
    const stopped = new Promise((resolve) => { settle = resolve; });
    this.pending.add(settle);
    try {
      const answer = await Promise.race([
        Promise.resolve().then(() => this.approve(job)).catch(() => 'unavailable'),
        new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), this.approvalMs); }),
        stopped,
      ]);
      if (answer === 'timeout') this.expire(job);
      return answer;
    } finally {
      clearTimeout(timer);
      this.pending.delete(settle);
    }
  }

  status(input) {
    const id = String(input.write_id || '');
    const job = JOB_ID.test(id) ? this.jobs.get(id) : null;
    if (!job) throw new Error('해당 글쓰기 요청을 찾을 수 없습니다.');
    return this.result(job);
  }

  result(job) {
    if (job.state === 'failed') throw job.error;
    return { status: job.state, write_id: job.id, ...(job.result || {}),
      ...(job.state === 'waiting_approval' ? { note: '알림 카드에서 대상과 변경 전·후 내용을 확인하고 올리기를 눌러야 전송됩니다. write_status로 결과를 확인하세요.' } : {}) };
  }

  record(entry) {
    fs.mkdirSync(path.dirname(this.historyFile), { recursive: true });
    fs.appendFileSync(this.historyFile, `${JSON.stringify(entry)}\n`, 'utf8');
  }
}

const IDENT = { type: 'string', minLength: 1, maxLength: 40 };
const TOOLS = [
  { name: 'create_task', title: '두레이 업무 등록', write: true, idempotent: false,
    description: 'Propose a new Dooray task in a project the user allowed. Nothing is sent until the user clicks 올리기 on the Desk Widgets notification card. Call write_status with write_id until done or declined.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id', 'title', 'body'], properties: { project_id: IDENT, title: { type: 'string', minLength: 1, maxLength: 200 }, body: { type: 'string', minLength: 1, maxLength: 5000 }, tag: { type: 'string', minLength: 1, maxLength: 80 } } } },
  { name: 'add_task_comment', title: '두레이 업무 댓글 등록', write: true, idempotent: false,
    description: 'Propose a comment on a task in an allowed project. Nothing is sent until the user clicks 올리기 on the notification card. Call write_status with write_id until done or declined.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id', 'task_id', 'body'], properties: { project_id: IDENT, task_id: IDENT, body: { type: 'string', minLength: 1, maxLength: 5000 } } } },
  { name: 'edit_task', title: '두레이 업무 글 수정', write: true, idempotent: false,
    description: 'Propose a change to the title or Markdown body of a task in an allowed project. The card shows the full before and after content; nothing is sent until the user clicks 올리기. Call write_status until done or declined.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id', 'task_id'], properties: { project_id: IDENT, task_id: IDENT, title: { type: 'string', minLength: 1, maxLength: 200 }, body: { type: 'string', minLength: 1, maxLength: 5000 } } } },
  { name: 'change_task_workflow', title: '두레이 업무 상태 변경', write: true, idempotent: false,
    description: 'Propose a workflow change for a task in an allowed project. First call list_project_workflows and use its workflow id. The card shows the before and after states; nothing is sent until the user clicks 올리기. Call write_status until done or declined.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id', 'task_id', 'workflow_id'], properties: { project_id: IDENT, task_id: IDENT, workflow_id: IDENT } } },
  { name: 'write_status', title: '두레이 글쓰기 결과', description: 'Check whether a proposed Dooray task creation, comment, edit, or workflow change was approved, declined, sent, or failed.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['write_id'], properties: { write_id: { type: 'string', minLength: 16, maxLength: 16 } } } },
];

module.exports = { TaskWriter, TOOLS };
