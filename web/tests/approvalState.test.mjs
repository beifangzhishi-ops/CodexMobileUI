import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNativeApproval, settlesApproval } from '../src/approvalState.ts';
import { mcpApprovalShape, commandApprovalDecisions } from '../../shared/approvalProtocol.ts';

test('MCP and other native approvals retain request identity and conversation isolation',()=>{
  const frame={id:'mcp-abc',method:'mcpServer/elicitation/request',params:{threadId:'t',turnId:'turn',serverName:'codex_apps'}};
  const local=parseNativeApproval('6v',frame), peer=parseNativeApproval('noha',frame);
  assert.notEqual(local.key,peer.key);
  assert.equal(local.threadId,'t');
  assert.equal(parseNativeApproval('6v',{...frame,method:'unknown'}),null);
  assert.equal(parseNativeApproval('6v',{...frame,params:{}}),null);
  assert.equal(settlesApproval(local,'noha','serverRequest/resolved',{threadId:'t',requestId:'mcp-abc'}),false);
  assert.equal(settlesApproval(local,'6v','serverRequest/resolved',{threadId:'other',requestId:'mcp-abc'}),false);
  assert.equal(settlesApproval(local,'6v','serverRequest/resolved',{threadId:'t',requestId:'mcp-abc'}),true);
  assert.equal(settlesApproval(peer,'noha','turn/completed',{threadId:'t',turn:{id:'turn'}}),true);
});
test('approval controls expose only native offered options and supported form types',()=>{
  const params={mode:'form',requestedSchema:{type:'object',properties:{}},_meta:{codex_approval_kind:'mcp_tool_call',connector_id:'ccm',tool_params:{},persist:['session','always','arbitrary']}};
  assert.deepEqual(mcpApprovalShape(params).persist,['session','always']);
  assert.deepEqual(mcpApprovalShape({...params,_meta:{...params._meta,riskLevel:'high'}}).persist,[]);
  assert.equal(mcpApprovalShape({...params,mode:'openai/userVerification'}).mode,'unsupported');
  assert.equal(mcpApprovalShape({...params,mode:'url',url:'https://user:password@example.com'}).mode,'unsupported');
  assert.equal(mcpApprovalShape({...params,requestedSchema:{type:'object',properties:{nested:{type:'object'}}}}).mode,'unsupported');
  assert.equal(mcpApprovalShape({...params,requestedSchema:{type:'object',properties:{nested:{type:['string']}}}}).mode,'unsupported');
  assert.deepEqual(commandApprovalDecisions('item/commandExecution/requestApproval',{availableDecisions:['acceptForSession','decline',{acceptWithExecpolicyAmendment:{}}]}),['acceptForSession','decline']);
});

test('approval UI prefers a single grant even when the server lists a larger scope first', () => {
  assert.deepEqual(commandApprovalDecisions('item/commandExecution/requestApproval', {
    availableDecisions: ['acceptForSession', 'accept', 'accept', 'decline'],
  }), ['accept', 'acceptForSession', 'decline']);
});

test('malformed requests never offer a reply that the relay would reject', () => {
  const params = { threadId: 't', turnId: 'turn', itemId: 'item' };
  const question = { id: 'name', question: 'Name?' };
  const parse = (method, extra) => parseNativeApproval('6v', { id: 2, method, params: { ...params, ...extra } });
  assert.equal(parse('item/permissions/requestApproval', { permissions: { other: {} } }), null);
  assert.equal(parse('item/tool/requestUserInput', { questions: [question, question] }), null);
  assert.equal(parse('item/commandExecution/requestApproval', { itemId: '' }), null);
  assert.equal(parse('mcpServer/elicitation/request', {}), null);
});
