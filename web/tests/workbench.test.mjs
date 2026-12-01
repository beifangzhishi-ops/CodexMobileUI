import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { WorkbenchStore, mergeRules } from '../server/workbench.mjs';

const rev = text=>'sha256:'+createHash('sha256').update(text).digest('hex');
const base='one\n\nthree\n\nfive\n';
const left='ONE\n\nthree\n\nfive\n';
const right='one\n\nthree\n\nFIVE\n';
const merged='ONE\n\nthree\n\nFIVE\n';
test('git merges independent edits and preserves conflicts', async()=>{
  assert.equal(await mergeRules(base,left,right),merged);
  assert.equal(await mergeRules(base,left,'OTHER\n\nthree\n\nfive\n'),null);
});
async function fixture(t){
  const dir=await mkdtemp(join(process.cwd(),'.workbench-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const files=new Map(), unavailable=new Set(), writes=[];
  const key=t=>t.hostId+':'+(t.projectId?'project':t.backend);
  const set=(k,text)=>files.set(k,text);
  for(const host of ['6v','noha'])for(const type of ['codex','dsh','project'])set(host+':'+type,base);
  const access=async(t,w)=>{
    if(unavailable.has(t.hostId))throw Error('offline');
    const k=key(t), old=files.get(k);
    if(w){assert.equal(w.revision,rev(old));writes.push(k);set(k,w.text);}
    const text=files.get(k);
    return {text,exists:true,revision:rev(text),filename:'AGENTS.md',path:'C:/'+k.split(':')[1]+'/AGENTS.md'};
  };
  const store=new WorkbenchStore(join(dir,'state.json'),()=>['6v','noha'],access);
  const project={id:'wb-test',name:'Test',members:[{hostId:'6v',projectId:'a',backends:['codex','dsh']},{hostId:'6v',projectId:'alias',backends:['codex']},{hostId:'noha',projectId:'b',backends:['codex']}],defaultTarget:null};
  await store.mutate({revision:0,action:'put',project});
  return {store,files,set,unavailable,writes,project,dir,access};
}
test('workbench synchronizes distinct physical files only and isolates global types',async t=>{
  const f=await fixture(t);
  await f.store.sync();
  f.set('6v:project',left);f.set('noha:project',right);
  f.set('6v:codex',left);
  const result=await f.store.sync();
  assert.equal(result.rules['wb-test'].state,'synced');
  assert.equal(result.rules['wb-test'].files.length,2);
  assert.equal(f.files.get('6v:project'),merged);
  assert.equal(f.files.get('noha:project'),merged);
  assert.equal(f.files.get('noha:codex'),left);
  assert.equal(f.files.get('noha:dsh'),base);
  assert.equal(f.writes.filter(x=>x==='6v:project').length,1);
});
test('offline changes are merged after reconnect; overlapping edits stay untouched',async t=>{
  const f=await fixture(t);await f.store.sync();
  f.unavailable.add('noha');f.set('6v:project',left);
  assert.equal((await f.store.sync()).rules['wb-test'].state,'offline');
  f.set('noha:project',right);f.unavailable.clear();
  assert.equal((await f.store.sync()).rules['wb-test'].text,merged);
  f.set('6v:project',merged.replace('ONE','a'));
  f.set('noha:project',merged.replace('ONE','b'));
  const state=await f.store.sync(),rule=state.rules['wb-test'];
  assert.equal(rule.state,'conflict');assert.match(f.files.get('6v:project'),/^a/);assert.match(f.files.get('noha:project'),/^b/);
  await f.store.mutate({revision:state.revision,action:'resolve',key:'wb-test',stamp:rule.stamp,text:merged});
  assert.equal(f.files.get('6v:project'),merged);assert.equal(f.files.get('noha:project'),merged);
});
test('first different files require explicit resolution; stale editor cannot overwrite',async t=>{
  const f=await fixture(t);f.set('6v:project',left);f.set('noha:project',right);
  const state=await f.store.sync(),rule=state.rules['wb-test'];
  assert.equal(rule.state,'conflict');assert.equal(f.writes.length,0);
  f.set('noha:project',base);
  await assert.rejects(f.store.mutate({revision:state.revision,action:'resolve',key:'wb-test',stamp:rule.stamp,text:merged}),/RULES_CHANGED/);
  assert.equal(f.writes.length,0);
});
test('project metadata persists and deletion never touches native files',async t=>{
  const f=await fixture(t);await f.store.sync();
  const restored=new WorkbenchStore(join(f.dir,'state.json'),()=>['6v','noha'],f.access);
  assert.deepEqual((await restored.read()).projects,[f.project]);
  await assert.rejects(restored.mutate({revision:1,action:'put',project:{...f.project,id:'wb-other'}}),/WORKBENCH_DUPLICATE/);
  await restored.mutate({revision:1,action:'delete',id:f.project.id});
  assert.deepEqual((await restored.read()).projects,[]);assert.equal(f.writes.length,0);
});

test('first project divergence merges from the verified common Git commit',async t=>{
  const f=await fixture(t);
  const commit='a'.repeat(40);
  const access=async(target,write,options)=>{
    if(options?.history)return {commits:[commit]};
    if(options?.baseCommit===commit)return {base};
    return f.access(target,write);
  };
  const store=new WorkbenchStore(join(f.dir,'state.json'),()=>['6v','noha'],access);
  f.set('6v:project',left);f.set('noha:project',right);
  assert.equal((await store.sync()).rules['wb-test'].state,'synced');
  assert.equal(f.files.get('6v:project'),merged);
  assert.equal(f.files.get('noha:project'),merged);
});
test('a failed write preserves its base and merges a subsequent independent change',async t=>{
  const f=await fixture(t);
  let fail=true;
  const access=async(target,write)=>{
    if(fail&&write&&target.hostId==='noha'&&target.projectId)throw Error('WRITE_FAILED');
    return f.access(target,write);
  };
  const store=new WorkbenchStore(join(f.dir,'state.json'),()=>['6v','noha'],access);
  await store.sync();
  f.set('6v:project',left);
  assert.equal((await store.sync()).rules['wb-test'].state,'pending');
  f.set('noha:project',right);fail=false;
  assert.equal((await store.sync()).rules['wb-test'].text,merged);
  assert.equal(f.files.get('noha:project'),merged);
});
test('physical alias across workbench groups blocks automatic and manual writes',async t=>{
  const f=await fixture(t);
  await f.store.mutate({revision:1,action:'put',project:{id:'wb-other',name:'Other',members:[{hostId:'6v',projectId:'alias2',backends:['dsh']}],defaultTarget:null}});
  const s=await f.store.sync();
  assert.equal(s.rules['wb-test'].state,'duplicate');
  assert.equal(s.rules['wb-other'].state,'duplicate');
  await assert.rejects(f.store.mutate({revision:s.revision,action:'resolve',key:'wb-test',stamp:s.rules['wb-test'].stamp,text:left}),/RULES_DUPLICATE/);
  assert.equal(f.writes.length,0);
});

test('a new workbench requires a native project; existing groups may be unlinked',async t=>{
  const f=await fixture(t);
  const empty={id:'wb-empty',name:'Empty',members:[],defaultTarget:null};
  await assert.rejects(f.store.mutate({revision:1,action:'put',project:empty}),/WORKBENCH_MEMBER_REQUIRED/);
  assert.equal((await f.store.read()).projects.length,1);
  await f.store.mutate({revision:1,action:'put',project:{...f.project,members:[],defaultTarget:null}});
  assert.deepEqual((await f.store.read()).projects[0].members,[]);
});

test('membership is harness-specific even when a native project shares a rule file',async t=>{
  const f=await fixture(t);
  const separate={id:'wb-dsh',name:'DSH',members:[{hostId:'noha',projectId:'b',backends:['dsh']}],defaultTarget:JSON.stringify(['noha','b','dsh'])};
  await f.store.mutate({revision:1,action:'put',project:separate});
  assert.deepEqual((await f.store.read()).projects,[f.project,separate]);
  await assert.rejects(f.store.mutate({revision:2,action:'put',project:{...separate,id:'wb-duplicate'}}),/WORKBENCH_DUPLICATE/);
  const result=await f.store.sync();
  assert.equal(result.rules['wb-test'].state,'duplicate');
  assert.equal(result.rules['wb-dsh'].state,'duplicate');
  f.unavailable.add('noha');
  const offline=await f.store.sync();
  assert.equal(offline.rules['wb-test'].state,'duplicate');
  assert.equal(offline.rules['wb-dsh'].state,'duplicate');
  await assert.rejects(f.store.mutate({revision:2,action:'resolve',key:'wb-dsh',stamp:offline.rules['wb-dsh'].stamp,text:left}),/RULES_DUPLICATE/);
  assert.equal(f.writes.length,0);
});
