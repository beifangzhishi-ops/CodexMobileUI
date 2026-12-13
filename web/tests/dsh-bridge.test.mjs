import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { canRecoverDshLease, waitForDshAuth } from '../server/dshHost.mjs';
import { DshAgentConnection, validDshRequest, validQuestionAnswer, DSH_MAX_FRAME } from '../server/dshBridge.mjs';
import { readDshRules, writeDshRules, settingMutationAllowed } from '../server/dshSettings.mjs';

test('DSH replacement follow cancels only its own stream and ignores stale callbacks', async () => {
  const streams = [], frames = [];
  const peer = {
    stream(_method, _args, item, end) {
      const stream = { item, end, cancelled: false };
      streams.push(stream);
      return () => { stream.cancelled = true; };
    }, close() {},
  };
  const adapter = new DshAgentConnection(peer, { send: frame => frames.push(frame) });
  const p = { sessionId: 'session-1' };
  const old = adapter.dispatch('follow', p);
  const rejected = assert.rejects(old, /DSH_FOLLOW_CANCELLED/);
  const next = adapter.dispatch('follow', p);
  await rejected;
  assert.equal(streams[0].cancelled, true);
  streams[0].end(Error('stale callback'));
  const snapshot = { type: 'snapshot', header: { id: p.sessionId } };
  streams[1].item(snapshot);
  assert.deepEqual(await next, snapshot);
  streams[0].item({ type: 'stale' });
  streams[1].item({ type: 'delta' });
  assert.deepEqual(frames, [{ type: 'session', sessionId: p.sessionId, frame: { type: 'delta' } }]);
  adapter.close();
  assert.equal(streams[1].cancelled, true);
});

test('DSH frame budget contains the largest valid upload request', () => {
  const request = { id: 1, method: 'upload', params: { sessionId: 'session-1', name: 'file.bin', data: Buffer.alloc(8 * 1024 * 1024).toString('base64') } };
  assert.equal(validDshRequest(request), true);
  assert.ok(Buffer.byteLength(JSON.stringify(request)) < DSH_MAX_FRAME);
  assert.ok(Buffer.byteLength(JSON.stringify(request)) > 384 * 1024);
});

test('DSH cold boot retries loopback readiness but rejects an unprotected endpoint', async () => {
  let attempts = 0;
  const signal = AbortSignal.timeout(5000);
  await waitForDshAuth('http://127.0.0.1:1234', signal, async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:1234/');
    assert.equal(options.redirect, 'manual');
    if (++attempts === 1) throw new DOMException('slow profile', 'TimeoutError');
    return new Response(null, { status: 401 });
  });
  assert.equal(attempts, 2);
  for (const status of [200, 302, 403]) {
    await assert.rejects(waitForDshAuth('http://127.0.0.1:1234', signal,
      async () => new Response(null, { status })), /DSH_HOST_AUTH_NOT_ENFORCED/);
  }
  await assert.rejects(waitForDshAuth('http://127.0.0.1:1234', AbortSignal.abort(Error('stopped'))), /stopped/);
});
test('stale lease recovery requires two distinct verifiably dead PIDs',()=>{
  assert.equal(canRecoverDshLease({owner:1,pid:2},()=>false),true);
  assert.equal(canRecoverDshLease({owner:1,pid:2},pid=>pid===2),false);
  assert.equal(canRecoverDshLease({owner:1,pid:2},pid=>pid===1),false);
  assert.equal(canRecoverDshLease({owner:1},()=>false),false);
  assert.equal(canRecoverDshLease({owner:1,pid:1},()=>false),false);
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
  const adapter = new DshAgentConnection(peer, { send() {},  home:'unused' });
  await adapter.dispatch('list', {});
  assert.deepEqual(calls[0], ['session/list',{ _request:{} }]);
  await adapter.dispatch('archive', { sessionId: 'session-1', archived: true });
  assert.deepEqual(calls.at(-1), ['workspace/archiveSession',{ request:{ sessionId:'session-1' } }]);
  await assert.rejects(adapter.dispatch('prompt', { sessionId:'session-1', requestId:'req-1', mode:'queue',
    content:[{type:'file',receiptId:'unknown'}] }), /DSH_FILE_RECEIPT_INVALID/);
});

test('DSH approval is scoped to its event and cannot be answered twice during dispatch', async () => {
  const frames = [], calls = [];
  let event;
  const peer = {
    stream(method, _params, publish) {
      if (method === '$events') { event = publish; publish({ type: 'ready', clientId: 'client' }); }
      return () => {};
    },
    async call(method, params) { calls.push({ method, params }); },
    close() {},
  };
  const adapter = new DshAgentConnection(peer, { send: frame => frames.push(frame), home: 'unused' });
  await adapter.start();
  const request = { type: 'waterfall', event: 'approval/request', eventId: 'a', agentId: 'session-1',
    request: { toolName: 'test', reason: 'example' } };
  event(request);
  event({ ...request, eventId: 'b', agentId: 'session-2' });
  assert.deepEqual(frames.map(f => [f.eventId, f.sessionId]), [['a', 'session-1'], ['b', 'session-2']]);
  const answer = () => adapter.dispatch('approval', { eventId: 'a', decision: 'allowed-once' });
  const first = answer();
  await assert.rejects(answer(), /DSH_APPROVAL_UNKNOWN/);
  await first;
  event({ type: 'cancel', eventId: 'b' });
  await assert.rejects(adapter.dispatch('approval', { eventId: 'b', decision: 'rejected' }), /DSH_APPROVAL_UNKNOWN/);
  assert.deepEqual(calls, [{ method: '$events/result', params: {
    clientId: 'client', eventId: 'a', outcome: { kind: 'result', value: 'allowed-once' },
  } }]);
  adapter.close();
});

test('DSH global rules use a fixed file and reject a stale revision', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mobileui-dsh-rules-'));
  try {
    const initial = await readDshRules(home);
    assert.equal(initial.revision, 'missing');
    const saved = await writeDshRules(home, { text: '# Test rules', revision: initial.revision });
    assert.equal(saved.text, '# Test rules');
    assert.equal(saved.path, join(home, 'AGENTS.md'));
    await assert.rejects(writeDshRules(home, { text: 'stale', revision: initial.revision }), /DSH_RULES_CONFLICT/);
    assert.equal((await readDshRules(home)).text, '# Test rules');
  } finally { await rm(home,{recursive:true,force:true}); }
});

test('native Settings editing only allows known non-secret scalar slots and matching revisions', () => {
  const description = {writable:true,namespaces:[{ns:'test',revision:3,value:{visible:true, nested:{limit:5},secret:'redacted'},secrets:[{path:['secret'],set:true}]}]};
  const p = {ns:'test',path:['visible'],revision:3,value:false};
  assert.equal(settingMutationAllowed(description,p),true);
  assert.equal(settingMutationAllowed(description,{...p,path:['secret'],value:'new'}),false);
  assert.equal(settingMutationAllowed(description,{...p,revision:2}),false);
  assert.equal(settingMutationAllowed(description,{...p,path:['constructor','prototype'],value:1}),false);
  assert.equal(settingMutationAllowed(description,{...p,path:['nested'],value:1}),false);
  assert.equal(settingMutationAllowed(description,{...p,value:'false'}),false);
  assert.equal(validDshRequest({id:1,method:'account/startSignIn',params:{}}),false);
  assert.equal(validDshRequest({id:1,method:'rulesWrite',params:{text:'test',revision:'missing',path:'C:\\Windows'}}),false);
});

test('DSH child reads verify the native parent catalog and never accept a client-supplied mode', async () => {
  const calls=[];
  const peer={
    call:async(method,args)=>{
      calls.push([method,args]);
      if(method==='session/projections')return {values:{subagentCatalog:[{id:'child-1',mode:'one-shot'},{id:'external',mode:'external'}]}};
      return {records:[],hasMore:false};
    },
  };
  const adapter=new DshAgentConnection(peer,{send(){},home:'unused'});
  const p={sessionId:'parent-1',childId:'child-1',beforeSeq:1,throughSeq:4};
  assert.equal(validDshRequest({id:1,method:'childPage',params:p}),true);
  assert.equal(validDshRequest({id:1,method:'childPage',params:{...p,mode:'continuable'}}),false);
  await adapter.dispatch('childPage',p);
  assert.deepEqual(calls.at(-1),['session/page',{request:{address:{kind:'subagent',parentSessionId:'parent-1',childSessionId:'child-1',mode:'one-shot'},throughSeq:4,beforeSeq:1,maxMessages:100}}]);
  await assert.rejects(adapter.dispatch('childPage',{...p,childId:'not-owned'}),/DSH_CHILD_UNAVAILABLE/);
  await assert.rejects(adapter.dispatch('childPage',{...p,childId:'external'}),/DSH_CHILD_UNAVAILABLE/);
});

test('DSH questions accept only native question IDs, labels and cardinalities', async () => {
  const questions=[{id:'q1',question:'Select one',options:[{label:'A'},{label:'B'}]},{id:'q2',question:'Select several',multiSelect:true,options:[{label:'X'},{label:'Y'}]}];
  const answers=[{id:'q1',selected:['A']},{id:'q2',selected:['X','Y']}];
  assert.equal(validQuestionAnswer(questions,answers),true);
  assert.equal(validQuestionAnswer(questions,[{id:'q1',selected:['A','B']},answers[1]]),false);
  assert.equal(validQuestionAnswer(questions,[{id:'q1',selected:['unknown']},answers[1]]),false);
  assert.equal(validQuestionAnswer(questions,[{id:'q1',selected:['A'],custom:'extra'},answers[1]]),false);
  assert.equal(validQuestionAnswer(questions,[answers[0],answers[0]]),false);
  assert.equal(validQuestionAnswer(questions,[{id:'q1',selected:[],custom:'own answer'},answers[1]]),true);
  assert.equal(validQuestionAnswer(questions,[answers[0]]),false);
  let queued=false, answered=0;
  const peer={call:async(method,args)=>{
    if(method==='session/projections')return {values:{userQuestions:{active:[{callId:'call-1',state:'continued',questions}]},inbox:{'next-step':queued?[{source:{kind:'user-question-reply',callId:'call-1'}}]:[]}}};
    assert.equal(method,'userQuestions/answer');
    assert.deepEqual(args,{agentId:'parent-1',callId:'call-1',answer:{answers}});
    answered++;queued=true;return true;
  }};
  const adapter=new DshAgentConnection(peer,{send(){},home:'unused'});
  await adapter.dispatch('questionContinue',{sessionId:'parent-1',callId:'call-1',answers});
  await assert.rejects(adapter.dispatch('questionContinue',{sessionId:'parent-1',callId:'call-1',answers}),/DSH_QUESTION_UNKNOWN/);
  assert.equal(answered,1);
  await assert.rejects(adapter.dispatch('questionAnswer',{eventId:'not-pending',answers}),/DSH_QUESTION_UNKNOWN/);
});


test('DSH project operations use the native workspace ID, never a Codex project or client path', async()=>{
  const workspaceId='12345678-1234-1234-1234-123456789abc', projectId='dsh-'+workspaceId;
  const workspace={workspaceId,path:'C:/repo',title:'Repo',sessionIds:[]};
  const calls=[];
  const peer={first:async()=>({type:'baseline',value:{items:[workspace]}}),call:async(method,args)=>{
    calls.push([method,args]);
    if(method==='workspace/create')return {workspace,created:true};
    if(method==='workspace/rename')return {workspace:{...workspace,title:args.request.title}};
    if(method==='workspace/delete')return {deleted:true};
    if(method==='session/create')return {sessionId:'session-1'};
    throw Error(method);
  }};
  const adapter=new DshAgentConnection(peer,{send(){},directories:{list:async()=>({directories:[]}),resolve:async()=>workspace.path},home:'unused'});
  assert.equal(validDshRequest({id:1,method:'create',params:{projectId:workspaceId}}),false);
  assert.equal(validDshRequest({id:1,method:'create',params:{projectId}}),true);
  assert.equal(validDshRequest({id:1,method:'projectCreate',params:{name:'Repo',locator:'C:/repo'}}),false);
  assert.deepEqual(await adapter.dispatch('projectCreate',{name:'Repo',locator:'r0/Repo'}),{project:{id:projectId,name:'Repo'}});
  await adapter.dispatch('create',{projectId});
  assert.deepEqual(calls.at(-1),['session/create',{request:{workspaceId}}]);
  await adapter.dispatch('projectRename',{projectId,name:'Changed'});
  assert.deepEqual(calls.at(-1),['workspace/rename',{request:{workspaceId,title:'Changed'}}]);
  await adapter.dispatch('projectDelete',{projectId});
  assert.deepEqual(calls.at(-1),['workspace/delete',{request:{workspaceId}}]);
  await assert.rejects(adapter.dispatch('create',{projectId:'dsh-00000000-0000-0000-0000-000000000000'}),/DSH_PROJECT_NOT_FOUND/);
});

test('confirmed DSH workspace creation survives rename failure and reopening never renames an existing workspace',async()=>{
  const workspace={workspaceId:'12345678-1234-1234-1234-123456789abc',path:'C:/repo',title:'repo',sessionIds:[]};
  let created=false,renames=0;
  const peer={first:async()=>({type:'baseline',value:{items:created?[workspace]:[]}}),call:async(method)=>{
    if(method==='workspace/create'){const first=!created;created=true;return {workspace,created:first};}
    if(method==='workspace/rename'){renames++;throw Error('rename disconnected');}
    throw Error(method);
  }};
  const adapter=new DshAgentConnection(peer,{send(){},directories:{resolve:async()=>workspace.path},home:'unused'});
  const expected={project:{id:'dsh-'+workspace.workspaceId,name:'repo'},nameUnconfirmed:true};
  assert.deepEqual(await adapter.dispatch('projectCreate',{name:'Custom',locator:'r0/Repo'}),expected);
  assert.deepEqual(await adapter.dispatch('projectCreate',{name:'Custom',locator:'r0/Repo'}),{...expected,existing:true});
  assert.equal(renames,1);
});
