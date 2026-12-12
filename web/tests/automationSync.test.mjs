import test from 'node:test';
import assert from 'node:assert/strict';
import { enqueueTask, pendingTasks, flushTaskQueue, readTaskRows, projectTasks, discardRejectedTask } from '../src/automationSync.ts';

test('local reminder queue survives reload and retries the identical operation after a lost response', async () => {
  const data = new Map();
  const original = Object.fromEntries(['localStorage', 'window', 'fetch'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const setup = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  setup('localStorage', {
    get length() { return data.size; }, key: i => [...data.keys()][i] ?? null,
    getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
  });
  setup('window', new EventTarget());
  const input = { name: '', prompt: 'offline reminder', projectId: '', timeZone: 'UTC', modelMode: 'none',
    backend: 'codex', schedule: { kind: 'daily', hour: 9, minute: 0 },
    conversationMode: 'new', threadId: null, model: null, effort: null, permissionMode: 'read-only', workspaceMode: 'project' };
  try {
    enqueueTask('6v', 'automation/create', { task: input });
    const initial = pendingTasks()[0];
    assert.equal(projectTasks([], pendingTasks())[0].id, initial.operationId);
    const requests = [];
    setup('fetch', async (url, options) => {
      assert.equal(url, '/api/automation');
      const body = JSON.parse(options.body);
      if (body.method === 'automation/create') {
        requests.push(options.body);
        if (requests.length === 1) throw Error('lost response after commit');
        return Response.json({ result: { ok: true } });
      }
      assert.equal(body.method, 'automation/list');
      return Response.json({ result: { data: [initial.task] } });
    });
    await flushTaskQueue();
    assert.deepEqual(pendingTasks(), [initial]);
    await flushTaskQueue();
    assert.equal(requests.length, 2);
    assert.equal(requests[0], requests[1]);
    assert.deepEqual(pendingTasks(), []);
    const confirmed = readTaskRows()['6v'].tasks[0];
    assert.equal(confirmed.id, initial.operationId);
    enqueueTask('6v', 'automation/delete', { id: confirmed.id }, confirmed);
    setup('fetch', async () => Response.json({ error: 'TASK_CONFLICT' }));
    await flushTaskQueue();
    const rejected = pendingTasks()[0];
    assert.equal(rejected.error, 'TASK_CONFLICT');
    discardRejectedTask(rejected);
    assert.deepEqual(pendingTasks(), []);

    // Four offline entries used to occupy every global slot indefinitely.
    for (let i = 0; i < 4; i++) enqueueTask('noha', 'automation/create', { task: input });
    enqueueTask('6v', 'automation/create', { task: input });
    const online = pendingTasks().find(item => item.hostId === '6v');
    const offline = pendingTasks().filter(item => item.hostId === 'noha');
    let releaseOffline;
    const offlineResponse = new Promise(resolve => { releaseOffline = resolve; });
    let onlineSent = false;
    setup('fetch', async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.hostId === 'noha') return offlineResponse;
      if (body.method === 'automation/create') { onlineSent = true; return Response.json({ result: { ok: true } }); }
      return Response.json({ result: { data: [online.task] } });
    });
    const flushing = flushTaskQueue();
    assert.equal(onlineSent, true);
    releaseOffline(Response.json({ error: 'AUTOMATION_UNAVAILABLE' }));
    await flushing;
    assert.deepEqual(pendingTasks(), offline);

    const attempted = [];
    setup('fetch', async (_url, options) => {
      const body = JSON.parse(options.body);
      attempted.push(body.params.operationId);
      return Response.json({ error: 'AUTOMATION_UNAVAILABLE' });
    });
    for (let i = 0; i < 4; i++) await flushTaskQueue();
    assert.equal(new Set(attempted).size, 4, 'a transient failure cannot starve other entries in the same lane');
  } finally {
    for (const [key, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
});
