// Opt-in, no model inference; does not use or modify the owner's DSH profile.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { DshHost } from '../web/server/dshHost.mjs';
import { DshAgentConnection } from '../web/server/dshBridge.mjs';

const dir = resolve('.tmp', 'dsh-probes');
await mkdir(dir, { recursive: true });
const root = await mkdtemp(join(dir, 'run-'));
const host = new DshHost({ root });
host.home = join(root, 'DshHome');
host.store = resolve('.tmp', 'dsh-probe-runtime');
let connection;
try {
  const peer = await host.connect();
  connection = new DshAgentConnection(peer, { send() {}, resolveProject: async () => root, home: host.home });
  await connection.start();
  console.log('Native host and authenticated event stream ready');
  const list = await connection.dispatch('list', {});
  assert.deepEqual(list.sessions.items, []);
  const permissions = await connection.dispatch('permissions', {});
  assert.ok(permissions.options.some(x => x.value === 'workspace-write'));
  const models = await connection.dispatch('models', {});
  console.log('Model catalog groups:', models.groups.map(g => g.id));
  const created = await connection.dispatch('create', { projectId:'probe-project' });
  const sessionId = created.sessionId;
  const snap = await connection.dispatch('follow', { sessionId });
  assert.equal(snap.header.id, sessionId);
  assert.ok(snap.projections.values.permissions.currentValue);
  const renamed = await connection.dispatch('rename', { sessionId, title:'Offline MobileUI probe' });
  assert.equal(renamed.title, 'Offline MobileUI probe');
  const permission = await connection.dispatch('permission', { sessionId, preset:'read-only' });
  console.log('Permission result:', JSON.stringify(permission));
  const skills = await connection.dispatch('skills', { sessionId });
  console.log('Skills response:', Array.isArray(skills) ? 'array' : Object.keys(skills ?? {}).join(','));
  const uploaded = await connection.dispatch('upload', { sessionId, name:'probe.txt', data:Buffer.from('probe').toString('base64') });
  assert.ok(uploaded.receiptId);
  const archived = await connection.dispatch('archive', { sessionId, archived:true });
  assert.ok(archived.archivedSessionIds.includes(sessionId));
  console.log('Native session creation, follow, rename, permission, upload, archive verified');
} finally {
  connection?.close();
  await host.stop();
  await rm(root, { recursive:true, force:true });
}

