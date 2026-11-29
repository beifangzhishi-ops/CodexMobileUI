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
// For protocol-only retests use the installed carrier; the snapshot path is tested separately.
if (process.argv.includes('--protocol-only')) host.prepare = async source => ({ directory: source });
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
  const search=await connection.dispatch('search',{query:'Offline MobileUI probe'});
  assert.ok(Array.isArray(search.items));
  assert.equal(typeof search.hasMore,'boolean');
  console.log('Native search endpoint verified');
  await assert.rejects(connection.dispatch('childFollow',{sessionId,childId:'unowned-child'}),/DSH_CHILD_UNAVAILABLE/);
  console.log('Unowned child read rejected by native parent catalog');
  const permission = await connection.dispatch('permission', { sessionId, preset:'read-only' });
  console.log('Permission result:', JSON.stringify(permission));
  console.log('Native projection keys:', Object.keys(snap.projections.values));
  console.log('Control baseline:', JSON.stringify(await peer.first('session/control')).slice(0,2000));
  const settings = await connection.dispatch('settings',{});
  console.log('Settings namespace names:', settings.namespaces.map(x=>x.ns).join(','));
  const simple = settings.namespaces.find(n=>n.ns==='ui-theme');
  assert.ok(simple);
  const scalar=Object.entries(simple.value).find(([k,v])=>['string','number','boolean'].includes(typeof v)&&!simple.secrets.some(s=>s.path[0]===k));
  assert.ok(scalar);
  const updated=await connection.dispatch('setting',{ns:simple.ns,path:[scalar[0]],value:scalar[1],revision:simple.revision});
  assert.equal(updated.ns,simple.ns);
  const rules=await connection.dispatch('rulesRead',{});
  const saved=await connection.dispatch('rulesWrite',{text:'# Offline probe',revision:rules.revision});
  assert.equal(saved.text,'# Offline probe');
  console.log('Native Settings mutation and independent global rules verified');
  const command = await connection.dispatch('plan',{sessionId,active:true});
  console.log('Plan command:', JSON.stringify(command));
  await connection.dispatch('plan',{sessionId,active:false});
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

