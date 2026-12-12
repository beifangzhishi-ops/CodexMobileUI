import test from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalBridge } from '../gateway/approvalBridge';

const native = (id = 41, decisions?: unknown[]) => JSON.stringify({
  id, method: 'item/commandExecution/requestApproval',
  params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1',
    command: 'echo hello', ...(decisions ? { availableDecisions: decisions } : {}) },
});
const reply = (id: number, decision: unknown) => JSON.stringify({ id, result: { decision } });

test('native approval response must match one outstanding request on the same connection', () => {
  const bridge = new ApprovalBridge();
  assert.equal(bridge.consumeMobileReply(reply(41, 'accept'), false), 'rejected');
  bridge.observeNativeFrame(native());
  assert.equal(bridge.consumeMobileReply(reply(41, 'accept'), false), 'allowed');
  assert.equal(bridge.consumeMobileReply(reply(41, 'accept'), false), 'rejected');
  assert.equal(new ApprovalBridge().consumeMobileReply(reply(41, 'accept'), false), 'rejected');
  assert.equal(bridge.consumeMobileReply(JSON.stringify({ id: 8, method: 'thread/list', params: {} }), false),
    'not-reply');
  bridge.observeNativeFrame(native().replace('"id":41', '"id":"approval-uuid-1"'));
  assert.equal(bridge.consumeMobileReply(JSON.stringify({
    id: 'approval-uuid-1', result: { decision: 'accept' },
  }), false), 'allowed');
});

test('only server-advertised literal decisions are forwarded, never arbitrary amendments', () => {
  const bridge = new ApprovalBridge();
  bridge.observeNativeFrame(native(42, ['decline', { acceptWithExecpolicyAmendment: {} }]));
  assert.equal(bridge.consumeMobileReply(reply(42, 'accept'), false), 'rejected');
  assert.equal(bridge.consumeMobileReply(JSON.stringify({
    id: 42, result: { decision: { acceptWithExecpolicyAmendment: {} } },
  }), false), 'rejected');
  assert.equal(bridge.consumeMobileReply(reply(42, 'decline'), false), 'allowed');
});

test('file changes are supported and terminal/resolved notices invalidate stale requests', () => {
  const bridge = new ApprovalBridge();
  bridge.observeNativeFrame(JSON.stringify({ id: 50, method: 'item/fileChange/requestApproval',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'file-1' } }));
  bridge.observeNativeFrame(JSON.stringify({ method: 'serverRequest/resolved',
    params: { threadId: 'thread-1', requestId: 50 } }));
  assert.equal(bridge.consumeMobileReply(reply(50, 'accept'), false), 'rejected');
  bridge.observeNativeFrame(native(51));
  bridge.observeNativeFrame(JSON.stringify({ method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'turn-1' } } }));
  assert.equal(bridge.consumeMobileReply(reply(51, 'accept'), false), 'rejected');
});

test('malformed or unsolicited responses are rejected without affecting a real request', () => {
  const bridge = new ApprovalBridge();
  bridge.observeNativeFrame(native(52));
  for (const frame of [
    JSON.stringify({ id: 52, result: { decision: 'accept' }, method: 'other' }),
    JSON.stringify({ id: 52, result: { decision: 'accept', extra: true } }),
    JSON.stringify({ id: 52, result: { decision: 'acceptForSession' } }),
    JSON.stringify({ id: 52, error: { code: 0 } }),
  ]) assert.equal(bridge.consumeMobileReply(frame, false), 'rejected');
  assert.equal(bridge.consumeMobileReply(reply(52, 'decline'), false), 'allowed');
});

test('approval lifetime follows the owning thread and a colliding request cannot take its place', () => {
  const bridge = new ApprovalBridge();
  const notice = (method: string, threadId: string, requestId: number) =>
    bridge.observeNativeFrame(JSON.stringify({ method, params: { threadId, requestId } }));
  bridge.observeNativeFrame(native(60));
  notice('serverRequest/resolved', 'other', 60);
  assert.equal(bridge.consumeMobileReply(reply(60, 'accept'), false), 'allowed');
  for (const method of ['thread/closed', 'thread/deleted']) {
    bridge.observeNativeFrame(native(61));
    notice(method, 'thread-1', 61);
    assert.equal(bridge.consumeMobileReply(reply(61, 'accept'), false), 'rejected');
  }
  bridge.observeNativeFrame(native(62, ['decline']));
  assert.equal(bridge.observeNativeFrame(native(62).replace('thread-1', 'other')), false);
  assert.equal(bridge.consumeMobileReply(reply(62, 'accept'), false), 'rejected');
});

test('extra-permission approval grants only the native requested scope, or denies all', () => {
  const bridge = new ApprovalBridge();
  const permissionRequest = (id: number) => JSON.stringify({
    id, method: 'item/permissions/requestApproval',
    params: { threadId: 't', turnId: 'turn', itemId: 'permission-item',
      permissions: { network: { enabled: true }, fileSystem: null } },
  });
  bridge.observeNativeFrame(permissionRequest(78));
  assert.equal(bridge.consumeMobileReply(reply(78, 'accept'), false), 'rejected');
  const granted = bridge.consumeMobileReply(reply(78, 'grantSession'), false);
  assert.deepEqual(typeof granted === 'object' ? JSON.parse(granted.forwarded) : null, {
    id: 78, result: { permissions: { network: { enabled: true } }, scope: 'session' },
  });
  bridge.observeNativeFrame(permissionRequest(79));
  const denied = bridge.consumeMobileReply(reply(79, 'deny'), false);
  assert.deepEqual(typeof denied === 'object' ? JSON.parse(denied.forwarded) : null, {
    id: 79, result: { permissions: {}, scope: 'turn' },
  });
});

test('native MCP elicitation on a running tool is actionable and only its own reply is accepted', () => {
  const bridge = new ApprovalBridge();
  const id = 1_234_567_890;
  bridge.observeNativeFrame(JSON.stringify({ id, method: 'mcpServer/elicitation/request',
    params: { threadId: 't', serverName: 'codex_apps', turnId: null,
      mode: 'url', url: 'https://example.com/authorize', elicitationId: 'e1', message: 'Connect app' } }));
  assert.equal(bridge.consumeMobileReply(JSON.stringify({ id, result: { decision: 'accept' } }), false),
    'rejected');
  assert.equal(bridge.consumeMobileReply(JSON.stringify({ id,
    result: { action: 'accept', content: { secret: 'forged' } } }), false), 'rejected');
  assert.equal(bridge.consumeMobileReply(JSON.stringify({ id, result: { action: 'accept' } }), false),
    'allowed');
  assert.equal(bridge.consumeMobileReply(JSON.stringify({ id, result: { action: 'accept' } }), false),
    'rejected');
});

test('MCP form accepts only explicitly requested typed values', () => {
  const bridge = new ApprovalBridge();
  bridge.observeNativeFrame(JSON.stringify({ id: 'mcp-42', method: 'mcpServer/elicitation/request',
    params: { threadId: 't', serverName: 'tools', mode: 'form', message: 'Choose',
      requestedSchema: { type: 'object', properties: {
        choice: { type: 'string', enum: ['yes', 'no'] }, count: { type: 'integer', minimum: 1 },
      }, required: ['choice'] },
    } }));
  const reply = (content: unknown) => JSON.stringify({ id: 'mcp-42',
    result: { action: 'accept', content } });
  assert.equal(bridge.consumeMobileReply(reply({ choice: 'maybe' }), false), 'rejected');
  assert.equal(bridge.consumeMobileReply(reply({ choice: 'yes', extra: true }), false), 'rejected');
  assert.equal(bridge.consumeMobileReply(reply({ choice: 'yes', count: 0 }), false), 'rejected');
  assert.equal(bridge.consumeMobileReply(reply({ choice: 'yes', count: 2 }), false), 'allowed');
});

test('MCP form validation respects own properties, enum types and bounds together', () => {
  const bridge = new ApprovalBridge();
  const schema = { type: 'object', properties: {
    constructor: { type: 'string' }, count: { type: 'integer', minimum: 1, enum: [0, 1, 2] },
  }, required: ['constructor'] };
  bridge.observeNativeFrame(JSON.stringify({ id: 40, method: 'mcpServer/elicitation/request',
    params: { threadId: 't', serverName: 'tools', mode: 'form', requestedSchema: schema } }));
  const send = (content: unknown) => bridge.consumeMobileReply(JSON.stringify({
    id: 40, result: { action: 'accept', content },
  }), false);
  assert.equal(send({}), 'rejected');
  assert.equal(send({ constructor: 'yes', count: 0 }), 'rejected');
  assert.equal(send({ constructor: 'yes', count: 1 }), 'allowed');
});

test('native requestUserInput accepts only answers to the outstanding tool questions', () => {
  const bridge = new ApprovalBridge();
  const id = 1000000005;
  bridge.observeNativeFrame(JSON.stringify({ id, method: 'item/tool/requestUserInput',
    params: { threadId: 't', turnId: 'turn', itemId: 'item', isBlocking: true, questions: [
      { id: 'choice', header: 'Choose', question: 'Proceed?',
        options: [{ label: 'Yes', description: 'Yes' }, { label: 'No', description: 'No' }] },
    ] } }));
  const reply = (answers: unknown) => JSON.stringify({ id, result: { answers } });
  assert.equal(bridge.consumeMobileReply(reply({ choice: { answers: ['unoffered'] } }), false), 'rejected');
  assert.equal(bridge.consumeMobileReply(reply({ other: { answers: ['Yes'] } }), false), 'rejected');
  assert.equal(bridge.consumeMobileReply(reply({ choice: { answers: ['Yes'] } }), false), 'allowed');
  assert.equal(bridge.consumeMobileReply(reply({ choice: { answers: ['No'] } }), false), 'rejected');
});

test('Desktop MCP approval envelope and explicitly offered persistence are validated', () => {
  const bridge = new ApprovalBridge();
  const params = { threadId:'t', turnId:'turn', serverName:'codex_apps', mode:'form',
    message:'Allow tool call?', requestedSchema:{type:'object',properties:{}},
    _meta:{codex_approval_kind:'mcp_tool_call',connector_id:'ccm',tool_name:'conversation',
      tool_params:{action:'import'},persist:['session']} };
  const observe = (id: string, p: unknown = params) => bridge.observeNativeFrame(JSON.stringify({id,method:'mcpServer/elicitation/request',params:p}));
  const send = (id: string, result: unknown) => bridge.consumeMobileReply(JSON.stringify({id,result}),false);
  observe('mcp-a'); observe('mcp-b');
  assert.equal(send('mcp-a',{action:'accept',content:{},_meta:{persist:'always'}}),'rejected');
  assert.equal(send('mcp-a',{action:'accept',content:{},_meta:{persist:'session',arbitrary:true}}),'rejected');
  assert.equal(send('mcp-a',{action:'accept',content:{},_meta:{persist:'session'}}),'allowed');
  assert.equal(send('mcp-b',{action:'decline',content:null,_meta:null}),'allowed');
  observe('mcp-c',{...params,_meta:{...params._meta,riskLevel:'high'}});
  assert.equal(send('mcp-c',{action:'accept',content:{},_meta:{persist:'session'}}),'rejected');
  assert.equal(send('mcp-c',{action:'accept',content:{},_meta:null}),'allowed');
  observe('mcp-d',{...params,mode:'openai/userVerification'});
  assert.equal(send('mcp-d',{action:'accept',content:{},_meta:null}),'rejected');
  assert.equal(send('mcp-d',{action:'cancel',content:null,_meta:null}),'allowed');
  observe('mcp-e',{...params,turnId:null});
  bridge.observeNativeFrame(JSON.stringify({method:'turn/completed',params:{threadId:'t',turn:{id:'turn'}}}));
  assert.equal(send('mcp-e',{action:'accept',content:{},_meta:null}),'rejected');
});
