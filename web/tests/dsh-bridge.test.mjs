import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareDshRuntime } from '../server/dshHost.mjs';
import { DshAgentConnection, validDshRequest } from '../server/dshBridge.mjs';

test('immutable DSH runtime reuses the exact fingerprint and rejects corrupted copies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobileui-dsh-'));
  try {
    const source = join(root, 'source'), store = join(root, 'store');
    for (const file of ['DeepSeek Harness.exe', 'resources/app.asar', 'resources/app.asar.unpacked/native.dll',
      'resources/runtime/primary-runtime/runtime.json', 'resources/runtime/cli/bin/dsh.cmd']) {
      const path = join(source, file);
      await mkdir(dirname(path), { recursive: true }); await writeFile(path, file);
    }
    const first = await prepareDshRuntime(source, store);
    assert.deepEqual(await prepareDshRuntime(source, store), first);
    await writeFile(join(first.directory, 'resources', 'app.asar'), 'corrupt');
    await assert.rejects(prepareDshRuntime(source, store), /DSH_RUNTIME_INTEGRITY/);
    assert.equal(await readFile(join(source,'resources','app.asar'),'utf8'), 'resources/app.asar');
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('DSH boundary rejects raw RPC and arbitrary project paths, approvals and input variants', () => {
  const check = (method, params) => validDshRequest({ id: 1, method, params });
  assert.equal(check('create', { projectId: null }), true);
  assert.equal(check('create', { projectId: 'project-1', cwd: 'C:\\Windows' }), false);
  assert.equal(check('credentials/set', {}), false);
  assert.equal(check('approval', { eventId: 'event', decision: 'allow-always' }), false);
  assert.equal(check('prompt', { sessionId: 'session-1', requestId: 'req-1', mode: 'steer',
    content: [{ type: 'text', text: 'test' }] }), true);
  assert.equal(check('prompt', { sessionId: 'session-1', requestId: 'req-1', mode: 'steer',
    content: [{ type: 'localImage', path: 'C:\\secret' }] }), false);
});
test('DSH adapter uses explicit original API envelopes and refuses receipts not issued for a session', async () => {
  const calls = [];
  const peer = { call: async (method, args) => { calls.push([method,args]); return method === 'session/list' ? { items: [] } : { accepted: true }; },
    first: async () => ({ type:'baseline', value:{ items:[], archivedSessionIds:[] } }) };
  const adapter = new DshAgentConnection(peer, { send() {}, resolveProject() {}, home:'unused' });
  await adapter.dispatch('list', {});
  assert.deepEqual(calls[0], ['session/list',{ _request:{} }]);
  await adapter.dispatch('archive', { sessionId: 'session-1', archived: true });
  assert.deepEqual(calls.at(-1), ['workspace/archiveSession',{ request:{ sessionId:'session-1' } }]);
  await assert.rejects(adapter.dispatch('prompt', { sessionId:'session-1', requestId:'req-1', mode:'queue',
    content:[{type:'file',receiptId:'unknown'}] }), /DSH_FILE_RECEIPT_INVALID/);
});

