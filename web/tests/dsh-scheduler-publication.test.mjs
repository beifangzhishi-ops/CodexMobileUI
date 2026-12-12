import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkDshScheduledSelection, executeDshScheduled, trackScheduledTurn,validDshScheduledInput } from '../server/dshScheduler.mjs';
import { dshPublicationText,readDshPublicationText } from '../server/dshPublication.mjs';
import { readDshRules,writeDshRules } from '../server/dshSettings.mjs';
import { validDshRequest } from '../server/dshBridge.mjs';

const sessionId='session-12345678-1234-1234-1234-123456789abc';
const event=(type,data,seq=1)=>({type,data,seq});
const row=(type,data,seq=1)=>({type:'event',event:event(type,data,seq)});
const workspaceId='12345678-1234-1234-1234-123456789abc';
const task=cwd=>({action:'run',projectId:'dsh-'+workspaceId,taskId:'23456789-1234-1234-1234-123456789abc',workspaceMode:'project',prompt:'offline fixture',threadId:null,model:JSON.stringify(['provider','model']),effort:'high',permissionMode:'read-only',timeZone:'UTC'});
function fakePeer(cwd){
 const calls=[];let subscriber,closed=false;
 const catalog={default:{provider:'provider',model:'model'},groups:[{id:'provider',models:[{id:'model',reasoning:{efforts:[{id:'high'}]}}]}]};
 const peer={call:async(method,args)=>{
  calls.push([method,args]);
  if(method==='session/modelCatalog')return catalog;
  if(method==='permissionPresets/catalog')return {options:[{value:'read-only'},{value:'workspace-write'}]};
  if(method==='session/list')return {items:[{sessionId,cwd,running:false}]};
  if(method==='workspace/create')return {workspace:{workspaceId:'workspace-1'}};
  if(method==='session/create')return {sessionId};
  if(method==='session/selectModel')return {};
  if(method==='commands/execute')return {result:{kind:'success'}};
  if(method==='session/prompt'){
    const id=args.request.requestId;
    subscriber(row('turn/start',{turn:1},2));
    subscriber(row('user/message',{source:{kind:'user',rpcId:id}},3));
    subscriber(row('turn/end',{turn:1,reason:{kind:'completed'}},4));
    return {accepted:true};
  }
  throw Error(method);
 },first:async()=>({type:'baseline',value:{archivedSessionIds:[],items:[{workspaceId,path:cwd,title:'Repo',sessionIds:[sessionId]}]}}),
 stream:(endpoint,args,callback)=>{subscriber=callback;queueMicrotask(()=>callback({type:'snapshot',header:{id:sessionId,cwd},cursor:1,records:[],projections:{values:{permissions:{currentValue:'read-only'},inbox:{}}}}));return()=>{};},close:()=>{closed=true;}};
 return {peer,calls,get closed(){return closed;}};
}
test('DSH scheduled execution validates model and scope, subscribes before prompt, reports the matched native turn',async()=>{
 const cwd=await mkdtemp(join(tmpdir(),'dsh-scheduler-'));
 try{
  const f=fakePeer(cwd),frames=[];
  assert.equal(validDshScheduledInput(task(cwd)),true);
  assert.equal(validDshScheduledInput({...task(cwd),permissionMode:'danger-full-access'}),false);
  assert.equal(validDshScheduledInput({...task(cwd),threadId:'codex-thread'}),false);
  await executeDshScheduled({connect:async mode=>{assert.equal(mode,'none');return f.peer;}},task(cwd),v=>frames.push(v));
  assert.deepEqual(frames,[{type:'thread',threadId:sessionId},{type:'turn',threadId:sessionId,turnId:'dsh-turn-1'}]);
  assert.equal(f.calls.at(-1)[0],'session/prompt');
  assert.equal(f.calls.at(-1)[1].request.content[0].text,'offline fixture');
  assert.equal(f.closed,true);
  await assert.rejects(checkDshScheduledSelection(f.peer,{...task(cwd),cwd,effort:'other'}),/EFFORT_NOT_SUPPORTED/);
  await assert.rejects(checkDshScheduledSelection(f.peer,{...task(cwd),threadId:sessionId,cwd:join(cwd,'other')}),/THREAD_PROJECT_MISMATCH/);
 }finally{await rm(cwd,{recursive:true,force:true});}
});
test('DSH scheduler correlates only the submitted native request',()=>{
 const turns=[],results=[];
 const track=trackScheduledTurn('scheduled',n=>turns.push(n),e=>results.push(e?.message??'done'));
 track(event('turn/start',{turn:1}));
 track(event('user/message',{source:{kind:'user',rpcId:'other'}}));
 track(event('turn/end',{turn:1,reason:{kind:'completed'}}));
 assert.deepEqual(results,[]);
 track(event('user/message',{source:{kind:'user',rpcId:'scheduled'}}));
 track(event('turn/start',{turn:2}));
 track(event('turn/end',{turn:2,reason:{kind:'error'}}));
 assert.deepEqual(turns,[2]);assert.deepEqual(results,['DSH_TURN_FAILED']);
});
test('DSH publication selects a durable assistant text block by exact native item id, not user text',async()=>{
 const records=[row('user/message',{id:'user',content:[{type:'text',text:'user'}]},1),row('assistant/message',{message:{id:'answer',content:[{type:'reasoning',text:'reasoning'},{type:'text',text:'[file](C:/report.txt)'}]}},2)];
 assert.equal(dshPublicationText(records,'user-0'),null);
 assert.equal(dshPublicationText(records,'answer-0'),null);
 assert.equal(dshPublicationText(records,'answer-1'),'[file](C:/report.txt)');
 const peer={first:async()=>({type:'snapshot',header:{id:sessionId},cursor:2,records,hasMore:false})};
 assert.equal(await readDshPublicationText(peer,sessionId,'answer-1'),'[file](C:/report.txt)');
 await assert.rejects(readDshPublicationText(peer,sessionId,'user-0'),/PUBLICATION_SELECTION_NOT_FOUND/);
 assert.equal(validDshRequest({id:1,method:'publication',params:{sessionId,itemId:'answer-1',linkIndex:0,path:'C:/secret'}}),false);
});
test('DSH advanced patch is confined to the dedicated web profile and uses revision checks',async()=>{
 const home=await mkdtemp(join(tmpdir(),'dsh-patch-'));
 try{
  await mkdir(join(home,'profiles','web'),{recursive:true});
  const old=await readDshRules(home,'profilePatch');
  assert.equal(old.filename,'cordis.patch.yml');assert.equal(old.exists,false);
  const updated=await writeDshRules(home,{text:'# offline patch\n[]\n',revision:old.revision},'profilePatch');
  assert.equal(updated.kind,'profilePatch');
  assert.equal(await readFile(join(home,'profiles','web','cordis.patch.yml'),'utf8'),'# offline patch\n[]\n');
  await assert.rejects(writeDshRules(home,{text:'stale',revision:old.revision},'profilePatch'),/DSH_RULES_CONFLICT/);
  assert.equal(validDshRequest({id:1,method:'patchRead',params:{path:'C:/other'}}),false);
 }finally{await rm(home,{recursive:true,force:true});}
});
