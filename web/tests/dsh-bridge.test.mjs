import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareDshRuntime, pruneDshRuntimes, canRecoverDshLease } from '../server/dshHost.mjs';
import { DshAgentConnection, validDshRequest, validQuestionAnswer } from '../server/dshBridge.mjs';
import { readDshRules, writeDshRules, settingMutationAllowed } from '../server/dshSettings.mjs';

test('DSH runtime reuses metadata-keyed snapshots and rejects incomplete copies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobileui-dsh-'));
  try {
    const source = join(root, 'source'), store = join(root, 'store');
    for (const file of ['DeepSeek Harness.exe', 'resources/app.asar', 'resources/app.asar.unpacked/native.dll',
      'resources/runtime/primary-runtime/runtime.json', 'resources/runtime/cli/bin/dsh.cmd']) {
      const path = join(source, file);
      await mkdir(dirname(path), { recursive: true }); await writeFile(path, file);
    }
    const phases=[];
    const first = await prepareDshRuntime(source, store, e=>phases.push(e));
    assert.deepEqual(phases.filter(e=>e.status==='done').map(e=>e.phase),
      ['installed runtime metadata','file copy','copied runtime check','source metadata recheck','mark snapshot ready']);
    assert.ok(phases.filter(e=>e.status==='done').every(e=>Number.isFinite(e.ms)&&e.ms>=0));
    phases.length=0;
    assert.deepEqual(await prepareDshRuntime(source, store, e=>phases.push(e)), first);
    assert.deepEqual(phases.filter(e=>e.status==='done').map(e=>e.phase),
      ['installed runtime metadata','existing snapshot check']);
    await writeFile(join(first.directory, 'resources', 'app.asar'), 'corrupt');
    await assert.rejects(prepareDshRuntime(source, store), /DSH_RUNTIME_INTEGRITY/);
    assert.equal(await readFile(join(source,'resources','app.asar'),'utf8'), 'resources/app.asar');
    await writeFile(join(source,'resources','app.asar'),'new installed version');
    const updated=await prepareDshRuntime(source,store);
    assert.notEqual(updated.snapshotId,first.snapshotId);
    assert.equal(await readFile(join(updated.directory,'resources','app.asar'),'utf8'),'new installed version');
    assert.equal(await readFile(join(updated.directory,'.mobileui-ready'),'utf8'),updated.snapshotId);
    await rm(join(updated.directory,'.mobileui-ready'));
    await writeFile(join(updated.directory,'incomplete.txt'),'partial');
    assert.deepEqual(await prepareDshRuntime(source,store),updated);
    await assert.rejects(readFile(join(updated.directory,'incomplete.txt')), {code:'ENOENT'});
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('DSH runtime cleanup preserves current plus rollback and never touches non-runtime entries',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dsh-cleanup-'));
  try{
    const ids=['a','b','c','d'].map(x=>x.repeat(64));
    for(const id of [...ids,'.stage-pending','notes'])await mkdir(join(root,id));
    for(const id of ids.slice(0,3))await writeFile(join(root,id,'.mobileui-ready'),id);
    const removed=await pruneDshRuntimes(root,ids[0]);
    assert.equal(removed.length,2);
    assert.ok(!removed.includes(ids[0]));
    assert.ok(removed.every(id=>ids.slice(1).includes(id)));
    assert.ok(removed.includes(ids[3]));
    assert.deepEqual(await readFile(join(root,'notes','test')).catch(e=>e.code),'ENOENT');
    await writeFile(join(root,'notes','test'),'safe');
    await writeFile(join(root,'.stage-pending','test'),'safe');
    assert.equal(await readFile(join(root,'notes','test'),'utf8'),'safe');
    await assert.rejects(pruneDshRuntimes(root,'invalid'),/DSH_RUNTIME_SNAPSHOT_ID/);
  }finally{await rm(root,{recursive:true,force:true});}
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
  const adapter = new DshAgentConnection(peer, { send() {}, resolveProject() {}, home:'unused' });
  await adapter.dispatch('list', {});
  assert.deepEqual(calls[0], ['session/list',{ _request:{} }]);
  await adapter.dispatch('archive', { sessionId: 'session-1', archived: true });
  assert.deepEqual(calls.at(-1), ['workspace/archiveSession',{ request:{ sessionId:'session-1' } }]);
  await assert.rejects(adapter.dispatch('prompt', { sessionId:'session-1', requestId:'req-1', mode:'queue',
    content:[{type:'file',receiptId:'unknown'}] }), /DSH_FILE_RECEIPT_INVALID/);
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

