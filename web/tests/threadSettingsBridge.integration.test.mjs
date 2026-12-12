import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { SchedulerService } from '../../dist/gateway/schedulerService.js';
import { handleAutomationHttp } from '../../dist/gateway/schedulerHttp.js';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const origin = 'https://node.example.ts.net:4190';
const threadId = '01a218cc-2c0e-7393-bb6a-bf4d152c0af1';

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => server.listen(0, '127.0.0.1', resolveListen).once('error', reject));
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

async function waitForReady(child, file) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (existsSync(file)) return JSON.parse(await readFile(file, 'utf8')).port;
    if (child.exitCode !== null) throw Error('Bridge exited before ready: ' + child.output());
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw Error('Bridge readiness timed out: ' + child.output());
}

function startBridge(fixture, mode, port, readyPath, preload, agentPort = 0, nativePort, schedulerPort) {
  const child = spawn(process.execPath, ['--require', preload,
    resolve(fixture, 'web/server/bridge.mjs'), mode], {
    cwd: fixture, windowsHide: true,
    env: { ...process.env,
      CODEX_BRIDGE_TEST_LISTEN_PORT: String(mode === 'coordinator' ? 4190 : 4191),
      CODEX_BRIDGE_TEST_ACTUAL_PORT: String(port),
      CODEX_BRIDGE_TEST_READY_FILE: readyPath,
      CODEX_BRIDGE_TEST_AGENT_PORT: String(agentPort),
      CODEX_BRIDGE_TEST_NATIVE_PORT: String(nativePort),
      CODEX_BRIDGE_TEST_SCHEDULER_PORT: String(schedulerPort),
    },
  });
  let output = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  child.output = () => output;
  return child;
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    new Promise((resolveWait) => setTimeout(resolveWait, 3000)),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function openBridge(port, hostId) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/connect?host=${hostId}`, {
    headers: { Host: 'node.example.ts.net:4190', Origin: origin },
  });
  await new Promise((resolveOpen, reject) => {
    socket.once('open', resolveOpen); socket.once('error', reject);
  });
  const ready = await new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => reject(Error('Coordinator/Agent never became ready')), 5000);
    const listener = (frame) => {
      const message = JSON.parse(String(frame));
      if (message.type === 'ready') { clearTimeout(timer); socket.off('message', listener); resolveReady(message); }
    };
    socket.on('message', listener); socket.once('error', reject);
  });
  assert.deepEqual(ready, { type: 'ready' });
  return socket;
}

function call(socket, id, method, params) {
  return new Promise((resolveCall, reject) => {
    const timer = setTimeout(() => reject(Error(`RPC timeout: ${method}`)), 7000);
    const listener = (frame) => {
      const message = JSON.parse(String(frame));
      if (message.id !== id) return;
      clearTimeout(timer); socket.off('message', listener); resolveCall(message);
    };
    socket.on('message', listener);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function checkApprovalRelay(browser, host) {
  const { threadId, browserPeer } = host;
  const send = (socket, value) => socket.send(JSON.stringify(value));
  const next = async socket => {
    const [frame] = await once(socket, 'message', { signal: AbortSignal.timeout(5000) });
    return JSON.parse(String(frame));
  };
  const params = { threadId, turnId: 'turn', itemId: 'item' };
  const permissions = { network: { enabled: true }, fileSystem: null };
  const permission = { id: 52, method: 'item/permissions/requestApproval', params: { ...params, permissions } };
  const mcp = { id: 'mcp-52', method: 'mcpServer/elicitation/request', params: {
    threadId, serverName: 'tools', mode: 'form', requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'test', tool_params: {}, persist: ['session'] },
  } };
  send(browserPeer, permission);
  assert.deepEqual(await next(browser), permission);
  send(browserPeer, mcp);
  assert.deepEqual(await next(browser), mcp);
  const answer = { id: mcp.id, result: { action: 'accept', content: {}, _meta: { persist: 'session' } } };
  send(browser, answer);
  assert.deepEqual(await next(browserPeer), answer);
  send(browser, { id: 52, result: { decision: 'grantStrictTurn' } });
  assert.deepEqual(await next(browserPeer), { id: 52, result: {
    permissions: { network: { enabled: true } }, scope: 'turn', strictAutoReview: true,
  } });
  send(browserPeer, { id: 53, method: 'item/fileChange/requestApproval', params: {
    ...params, changes: [{ path: 'README.md', kind: 'update', diff: 'private patch' }],
  } });
  assert.deepEqual((await next(browser)).params.changes, [{ path: 'README.md', kind: 'update' }]);
  send(browser, answer);
  const [code] = await once(browser, 'close', { signal: AbortSignal.timeout(5000) });
  assert.equal(code, 1008, 'a second answer for the consumed MCP request must be rejected');
}

test('isolated Coordinator and peer Agent validate approvals, thread settings and independent scheduler routing', async (t) => {
  const fixture = resolve(repo, '.tmp', 'thread-settings-bridge-' + randomUUID());
  const state = resolve(fixture, '.state');
  const agentState = resolve(fixture, 'web/.state');
  await mkdir(state, { recursive: true });
  await mkdir(agentState, { recursive: true });
  await cp(resolve(repo, 'dist/gateway'), resolve(fixture, 'dist/gateway'), { recursive: true });
  await cp(resolve(repo, 'dist/shared'), resolve(fixture, 'dist/shared'), { recursive: true });
  await cp(resolve(repo, 'web/server'), resolve(fixture, 'web/server'), { recursive: true });
  for (const root of [fixture, resolve(fixture, 'web')]) {
    await mkdir(resolve(root, 'scripts'), { recursive:true });
    await cp(resolve(repo, 'scripts/managed-runtime.mjs'), resolve(root, 'scripts/managed-runtime.mjs'));
  }
  await mkdir(resolve(fixture, 'web/.runtime/managed/dsh'), { recursive:true });
  await writeFile(resolve(fixture, 'web/.runtime/managed/dsh/.operation.lock'), 'test');
  await cp(resolve(repo, 'node_modules/ws'), resolve(fixture, 'node_modules/ws'), { recursive: true });
  await cp(resolve(fixture, 'dist'), resolve(fixture, 'web/dist'), { recursive: true });
  await cp(resolve(fixture, 'node_modules/ws'), resolve(fixture, 'web/node_modules/ws'), { recursive: true });

  const localNativePort = await freePort();
  const peerNativePort = await freePort();
  const coordinatorPort = await freePort();
  const agentPort = await freePort();
  const hostFixtures = [
    { hostId: '6v', port: localNativePort, threadId,
      cwd: 'C:\\fixture-6v', calls: [], defaults: {
        activePermissionProfile: { id: ':workspace' },
        sandbox: { type: 'workspaceWrite', writableRoots: ['C:\\fixture-6v'] },
        approvalPolicy: 'on-request', approvalsReviewer: 'user',
      } },
    { hostId: 'noha', port: peerNativePort, threadId: '01a218cc-2c0e-7393-bb6a-bf4d152c0af2',
      cwd: 'C:\\fixture-noha', calls: [], defaults: {
        activePermissionProfile: { id: ':workspace' },
        sandbox: { type: 'workspaceWrite', writableRoots: ['C:\\fixture-noha'] },
        approvalPolicy: 'on-request', approvalsReviewer: 'user',
      } },
  ];
  const nativeServers = hostFixtures.map((host) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: host.port });
    server.on('connection', (socket, request) => {
      if (request.url.startsWith('/connect?')) {
        let initialized = false;
        let initializeSeen = false;
        socket.on('message', (data) => {
          const message = JSON.parse(String(data));
          if (message.type === 'connect') {
            socket.send(JSON.stringify({ type: 'ready' }));
          } else if (message.method === 'initialize') {
            initializeSeen = message.params?.capabilities?.experimentalApi === true;
            socket.send(JSON.stringify({ id: message.id, result: {} }));
          } else if (message.method === 'initialized') {
            initialized = initializeSeen;
          } else if (['workspace/hostFileRead', 'workspace/hostFileWrite'].includes(message.method)) {
            const result = { kind: message.params.kind, text: host.hostId, initialized };
            const error = { code: -32602, message: 'NATIVE_NOT_INITIALIZED' };
            socket.send(JSON.stringify({ id: message.id, ...(
              message.params.kind === 'projectRules' && !initialized ? { error } : { result }
            ) }));
          }
        });
        return;
      }
      socket.send(JSON.stringify({ type: 'ready' }));
      socket.on('message', (data) => {
        const message = JSON.parse(String(data));
        if (typeof message.id !== 'number' || !message.method) return;
        host.calls.push(message);
        if (message.method === 'thread/goal/get') host.browserPeer = socket;
        let result = {};
        let error;
        if (message.method === 'model/list') result = { data: [{
          id: 'gpt-6-luna', supportedReasoningEfforts: [
            { reasoningEffort: 'low' }, { reasoningEffort: 'medium' },
          ],
        }] };
        if (message.method === 'permissionProfile/list') result = { data: [
          { id: ':workspace', allowed: true }, { id: ':read-only', allowed: false },
        ] };
        if (message.method === 'thread/read') {
          if (message.params?.threadId !== host.threadId) error = { code: -32000, message: 'THREAD_NOT_FOUND' };
          else result = { thread: {
            id: host.threadId, cwd: host.cwd, turns: [{ status: 'completed' }],
          } };
        }
        if (message.method === 'thread/start') result = host.defaults;
        if (message.method === 'thread/resume') result = host.defaults;
        socket.send(JSON.stringify({ id: message.id, ...(error ? { error } : { result }) }));
      });
    });
    return server;
  });

  const localToken = 'b'.repeat(64);
  const schedulerFixtures = await Promise.all([state, agentState].map(async dir => {
    const tokenFile = resolve(dir, 'reminder-feed-token');
    await writeFile(tokenFile, localToken);
    // This scheduler has no usable Codex App Server or model connection.
    const service = new SchedulerService(resolve(dir, 'scheduler-state.json'), 'ws://127.0.0.1:0');
    const server = createHttpServer((req, res) => {
      if (req.method === 'POST' && req.url === '/internal/automation') void handleAutomationHttp(req, res, service, tokenFile);
      else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ events: [] }));
    });
    await new Promise((ok, bad) => server.listen(0, '127.0.0.1', ok).once('error', bad));
    return { service, server, port: server.address().port };
  }));
  const preload = resolve(fixture, 'bind-fixture-ports.cjs');
  await writeFile(preload, [
    "const fs = require('node:fs');",
    "const http = require('node:http');",
    "const net = require('node:net');",
    'const originalListen = http.Server.prototype.listen;',
    'http.Server.prototype.listen = function (...args) {',
    '  if (args[0] === Number(process.env.CODEX_BRIDGE_TEST_LISTEN_PORT)) {',
    '    args[0] = Number(process.env.CODEX_BRIDGE_TEST_ACTUAL_PORT);',
    '    this.once("listening", () => fs.writeFileSync(process.env.CODEX_BRIDGE_TEST_READY_FILE,',
    '      JSON.stringify({ port: this.address().port }), "utf8"));',
    '  }',
    '  return originalListen.apply(this, args);',
    '};',
    'const originalFetch = globalThis.fetch;',
    'globalThis.fetch = (input, options = {}) => {',
    '  const url = new URL(input);',
    '  if (url.hostname === "127.0.0.1" && url.port === "48889") {',
    '    const headers = new Headers(options.headers); headers.set("host", "127.0.0.1:48889");',
    '    url.port = process.env.CODEX_BRIDGE_TEST_SCHEDULER_PORT;',
    '    return new Promise((resolve, reject) => {',
    '      const req = http.request(url, { method: options.method || "GET", headers: Object.fromEntries(headers) }, res => {',
    '        const parts = []; res.on("data", part => parts.push(part));',
    '        res.on("end", () => resolve(new Response(Buffer.concat(parts), { status: res.statusCode, headers: res.headers })));',
    '        res.on("error", reject);',
    '      }); req.on("error", reject); req.end(options.body);',
    '    });',
    '  }',
    '  if (url.port === "4191" && Number(process.env.CODEX_BRIDGE_TEST_AGENT_PORT)) {',
    '    url.hostname = "127.0.0.1"; url.port = process.env.CODEX_BRIDGE_TEST_AGENT_PORT;',
    '  }',
    '  return originalFetch(url, options);',
    '};',
    'const originalConnect = net.connect;',
    'net.connect = function (...args) {',
    '  const index = args.findIndex((arg) => arg && typeof arg === "object" && !Array.isArray(arg));',
    '  if (index >= 0) {',
    '    const options = { ...args[index] };',
    '    if ([45891, 48889].includes(Number(options.port))) { options.port = Number(process.env.CODEX_BRIDGE_TEST_NATIVE_PORT); options.host = "127.0.0.1"; }',
    '    if (Number(options.port) === 4191 && Number(process.env.CODEX_BRIDGE_TEST_AGENT_PORT)) { options.port = Number(process.env.CODEX_BRIDGE_TEST_AGENT_PORT); options.host = "127.0.0.1"; }',
    '    args[index] = options;',
    '  }',
    '  return originalConnect.apply(this, args);',
    '};',
    '',
  ].join('\n'));
  const credential = 'a'.repeat(64);
  await writeFile(resolve(state, 'web-bridge.json'), JSON.stringify({
    origin, peerUrl: 'ws://100.96.30.32:4191/peer',
  }));
  await writeFile(resolve(state, 'web-peer-token'), credential);
  await writeFile(resolve(state, 'sidebar-pins-primary'), '6v');
  await writeFile(resolve(state, 'mobile-tailnet-hosts.json'), JSON.stringify([
    { name: '6v', url: 'http://100.76.74.124:48889' },
    { name: 'noha', url: 'http://100.96.30.32:48889' },
  ]));
  await writeFile(resolve(agentState, 'web-bridge.json'), JSON.stringify({
    origin, peerUrl: 'ws://100.96.30.32:4191/peer',
  }));
  await writeFile(resolve(agentState, 'web-peer-token'), credential);
  await cp(resolve(state, 'mobile-tailnet-hosts.json'), resolve(agentState, 'mobile-tailnet-hosts.json'));

  let coordinator;
  let agent;
  const sockets = [];
  try {
    const agentReady = resolve(fixture, 'agent-ready.json');
    agent = startBridge(fixture, 'agent', agentPort, agentReady, preload, 0, peerNativePort, schedulerFixtures[1].port);
    await waitForReady(agent, agentReady);
    const coordinatorReady = resolve(fixture, 'coordinator-ready.json');
    coordinator = startBridge(fixture, 'coordinator', coordinatorPort, coordinatorReady, preload,
      agentPort, localNativePort, schedulerFixtures[0].port);
    await waitForReady(coordinator, coordinatorReady);

    const runtime = (body, site = origin) => new Promise((ok, fail) => {
      const req = httpRequest({ host:'127.0.0.1', port:coordinatorPort, path:'/api/runtime', method:'POST',
        headers:{ Host:'node.example.ts.net:4190', Origin:site, 'Content-Type':'application/json' } }, res => {
        let text = '';
        res.on('data', part => { text += part; });
        res.on('end', () => ok({ status:res.statusCode, body:text && JSON.parse(text) }));
        res.on('error', fail);
      });
      req.on('error', fail);
      req.end(JSON.stringify(body));
    });
    const query = { hostId:'6v', engine:'dsh', action:'status' };
    assert.equal((await runtime(query, 'https://untrusted.example')).status, 403);
    assert.equal((await fetch('http://127.0.0.1:' + agentPort + '/internal/runtime', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:'{}',
    })).status, 403);
    assert.equal((await runtime({ ...query, hostId:'unknown' })).body.error, 'RUNTIME_REQUEST_INVALID');
    assert.equal((await runtime({ ...query, version:'2.0.0' })).body.error, 'RUNTIME_REQUEST_INVALID');
    assert.equal((await runtime({ ...query, action:'install' })).body.error, 'RUNTIME_CHECK_REQUIRED');
    assert.equal((await runtime(query)).body.result.installing, false);
    assert.equal((await runtime({ ...query, hostId:'noha' })).body.result.installing, true);

    // No browser WebSocket is opened for any of these requests.
    const task = { name: 'fixture reminder', prompt: 'offline reminder', projectId: '', modelMode: 'none',
      schedule: { kind: 'daily', hour: 9, minute: 0 }, timeZone: 'UTC', conversationMode: 'new',
      threadId: null, model: null, effort: null, workspaceMode: 'project', permissionMode: 'read-only' };
    const automation = (hostId, method, params, suppliedOrigin = origin) => new Promise((ok, bad) => {
      const body = JSON.stringify({ hostId, method, params });
      const req = httpRequest({ host: '127.0.0.1', port: coordinatorPort, path: '/api/automation', method: 'POST',
        headers: { Host: 'node.example.ts.net:4190', Origin: suppliedOrigin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => {
        const chunks = []; res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => ok({ status: res.statusCode, json: () => {
          const text = Buffer.concat(chunks).toString('utf8');
          assert.equal(res.statusCode, 200, hostId + ' ' + method + ': ' + text);
          assert.ok(text, hostId + ' ' + method + ' empty response');
          return JSON.parse(text);
        } }));
        res.on('error', bad);
      });
      req.on('error', bad); req.end(body);
    });
    assert.equal((await automation('6v', 'automation/list', {}, 'https://untrusted.example')).status, 403);
    assert.equal((await fetch('http://127.0.0.1:' + agentPort + '/internal/automation', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method: 'automation/list', params: {} }),
    })).status, 403);
    for (const hostId of ['6v', 'noha']) {
      const params = { operationId: randomUUID(), queuedAt: new Date().toISOString(), task };
      for (let attempt = 0; attempt < 2; attempt++)
        assert.deepEqual(await (await automation(hostId, 'automation/create', params)).json(), { result: { ok: true } });
      const list = await (await automation(hostId, 'automation/list', {})).json();
      assert.equal(list.result.data.length, 1);
      assert.equal(list.result.data[0].id, params.operationId);
      const run = await (await automation(hostId, 'automation/run', { id: params.operationId })).json();
      assert.equal(run.result.state, 'completed');
      assert.equal(run.result.reminder.text, task.prompt);
    }
    for (const hostId of ['6v', 'noha']) {
      const nativeHost = hostFixtures.find((host) => host.hostId === hostId);
      assert.ok(nativeHost);
      const socket = await openBridge(coordinatorPort, hostId);
      sockets.push(socket);
      let id = hostId === '6v' ? 101 : 201;
      const globalRules = await call(socket, id++, 'web/hostFile', {
        method: 'workspace/hostFileRead', params: { kind: 'globalRules' },
      });
      assert.deepEqual(globalRules.result, { kind: 'globalRules', text: hostId, initialized: false });
      const projectSelection = { kind: 'projectRules', projectId: 'fixture-project', rootIndex: 0 };
      const projectRules = await call(socket, id++, 'web/hostFile', {
        method: 'workspace/hostFileRead', params: projectSelection,
      });
      assert.deepEqual(projectRules.result, { kind: 'projectRules', text: hostId, initialized: true });
      const savedRules = await call(socket, id++, 'web/hostFile', {
        method: 'workspace/hostFileWrite', params: { ...projectSelection,
          text: '# fixture', revision: 'missing', filename: 'AGENTS.md' },
      });
      assert.deepEqual(savedRules.result, { kind: 'projectRules', text: hostId, initialized: true });
      const model = await call(socket, id++, 'thread/settings/update', {
        threadId: nativeHost.threadId, model: 'gpt-6-luna', effort: 'medium',
      });
      assert.deepEqual(model.result, {});
      const profile = await call(socket, id++, 'thread/settings/update', {
        threadId: nativeHost.threadId, permissions: ':workspace', approvalsReviewer: 'user',
      });
      assert.deepEqual(profile.result, {});
      const custom = await call(socket, id++, 'web/permissionFromConfig', { threadId: nativeHost.threadId });
      assert.deepEqual(custom.result, { profile: ':workspace', reviewer: 'user' });

      const invalidRaw = await call(socket, id++, 'thread/settings/update', {
        threadId: nativeHost.threadId, permissions: ':workspace', approvalsReviewer: 'user', sandboxPolicy: {},
      });
      assert.deepEqual(invalidRaw.error, { code: -32602, message: 'RPC_NOT_ALLOWED' });
      const unsupportedReviewer = await call(socket, id++, 'thread/settings/update', {
        threadId: nativeHost.threadId, permissions: ':workspace', approvalsReviewer: 'guardian_subagent',
      });
      assert.deepEqual(unsupportedReviewer.error, { code: -32602, message: 'RPC_NOT_ALLOWED' });
      const unsupportedEffort = await call(socket, id++, 'thread/settings/update', {
        threadId: nativeHost.threadId, model: 'gpt-6-luna', effort: 'ultra',
      });
      assert.deepEqual(unsupportedEffort.error, { code: -32602, message: 'MODEL_UPDATE_REJECTED' });
      const deniedProfile = await call(socket, id++, 'thread/settings/update', {
        threadId: nativeHost.threadId, permissions: ':read-only', approvalsReviewer: 'user',
      });
      assert.deepEqual(deniedProfile.error, { code: -32602, message: 'PERMISSION_UPDATE_REJECTED' });
      await call(socket, id++, 'thread/goal/get', { threadId: nativeHost.threadId });
      await t.test(hostId + ' answers only its own outstanding native requests', () => checkApprovalRelay(socket, nativeHost));
    }

    await t.test('saturated host capacity leaves other hosts and notifications available', async () => {
      const local=[];
      for(let i=0;i<8;i++){
        const socket=await openBridge(coordinatorPort,'6v');local.push(socket);sockets.push(socket);
      }
      const headers={Host:'node.example.ts.net:4190',Origin:origin};
      const rejected=new WebSocket(`ws://127.0.0.1:${coordinatorPort}/api/connect?host=6v`,{headers});
      sockets.push(rejected);
      const denied=await new Promise((resolve,reject)=>{
        rejected.once('error',resolve);
        rejected.once('open',()=>reject(Error('Ninth same-lane socket was admitted')));
      });
      assert.match(denied.message,/429/);
      for(let i=0;i<8;i++)sockets.push(await openBridge(coordinatorPort,'noha'));
      const notifications=new WebSocket(`ws://127.0.0.1:${coordinatorPort}/api/notifications`,{headers});
      sockets.push(notifications);
      await once(notifications,'open',{signal:AbortSignal.timeout(5000)});
      const closed=once(local[0],'close',{signal:AbortSignal.timeout(5000)});local[0].close();await closed;
      sockets.push(await openBridge(coordinatorPort,'6v'));
    });

    for (const host of hostFixtures) {
      const customUpdates = host.calls.filter((item) => item.method === 'thread/settings/update' &&
        item.params.approvalPolicy === 'on-request');
      assert.deepEqual(customUpdates.map((item) => item.params), [{
        threadId: host.threadId, permissions: ':workspace', approvalPolicy: 'on-request', approvalsReviewer: 'user',
      }], `Custom update must stay on the ${host.hostId} native thread`);
      const starts = host.calls.filter((item) => item.method === 'thread/start');
      assert.deepEqual(starts.map((item) => item.params), [{ cwd: host.cwd, ephemeral: true }],
        'the effective config lookup is a native ephemeral start with no permission/model overrides');
      assert.equal(host.calls.filter((item) => item.method === 'thread/read' &&
        item.params.threadId === host.threadId).length, 1);
      assert.equal(host.calls.filter((item) => item.method === 'thread/read' &&
        item.params.threadId !== host.threadId).length, 0, 'host route must not read another host thread');
      assert.equal(host.calls.filter((item) => item.method === 'model/list').length, 2,
        'each host lists models for valid and unsupported effort choices');
      assert.equal(host.calls.filter((item) => item.method === 'permissionProfile/list').length, 2);
      assert.equal(host.calls.filter((item) => item.method === 'thread/resume').length, 1);
      const settingsThreads = host.calls.filter((item) => item.method === 'thread/settings/update')
        .map((item) => item.params.threadId);
      assert.ok(settingsThreads.every((id) => id === host.threadId), 'updates must stay on the host native thread');
    }
  } finally {
    for (const socket of sockets) socket.close();
    await stop(coordinator);
    await stop(agent);
    await Promise.all(nativeServers.map((server) => new Promise((resolveClose) => server.close(resolveClose))));
    for (const { server, service } of schedulerFixtures) {
      await new Promise(resolveClose => server.close(resolveClose));
      service.close();
    }
  }
});
