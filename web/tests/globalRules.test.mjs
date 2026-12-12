import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { GlobalRulesStore, mergeRules } from '../server/globalRules.mjs';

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
  const dir=await mkdtemp(join(process.cwd(),'.global-rules-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const files=new Map(), unavailable=new Set(), writes=[];
  const key=t=>t.hostId+':'+t.backend;
  const set=(k,text)=>files.set(k,text);
  for(const host of ['6v','noha'])for(const type of ['codex','dsh'])set(host+':'+type,base);
  const access=async(t,w)=>{
    if(unavailable.has(t.hostId))throw Error('offline');
    const k=key(t), old=files.get(k);
    if(w){assert.equal(w.revision,rev(old));writes.push(k);set(k,w.text);}
    const text=files.get(k);
    return {text,exists:true,revision:rev(text),filename:'AGENTS.md',path:'C:/'+k.split(':')[1]+'/AGENTS.md'};
  };
  const store=new GlobalRulesStore(join(dir,'state.json'),()=>['6v','noha'],access);
  return {store,files,set,unavailable,writes,dir,access};
}

test('global rules synchronize only within each agent', async t=>{
  const f=await fixture(t);
  await f.store.sync();
  f.set('6v:codex',left); f.set('noha:codex',right);
  const result=await f.store.sync();
  assert.equal(result.rules['global:codex'].state,'synced');
  assert.equal(f.files.get('6v:codex'),merged);
  assert.equal(f.files.get('noha:codex'),merged);
  assert.equal(f.files.get('noha:dsh'),base);
});
test('offline edits merge on reconnection; conflicts require current stamp',async t=>{
  const f=await fixture(t);await f.store.sync();
  f.unavailable.add('noha');f.set('6v:codex',left);
  assert.equal((await f.store.sync()).rules['global:codex'].state,'offline');
  f.set('noha:codex',right);f.unavailable.clear();
  assert.equal((await f.store.sync()).rules['global:codex'].text,merged);
  f.set('6v:codex',merged.replace('ONE','a'));
  f.set('noha:codex',merged.replace('ONE','b'));
  const state=await f.store.sync(),rule=state.rules['global:codex'];
  assert.equal(rule.state,'conflict');
  await f.store.mutate({revision:state.revision,action:'resolve',key:'global:codex',stamp:rule.stamp,text:merged});
  assert.equal(f.files.get('noha:codex'),merged);
  await assert.rejects(f.store.mutate({revision:state.revision,action:'resolve',key:'global:codex',stamp:rule.stamp,text:left}),/RULES_CHANGED/);
});
test('initial divergence is not overwritten',async t=>{
  const f=await fixture(t);f.set('6v:codex',left);f.set('noha:codex',right);
  assert.equal((await f.store.sync()).rules['global:codex'].state,'conflict');
  assert.equal(f.writes.length,0);
});
