import test from 'node:test';
import assert from 'node:assert/strict';
import { RuntimeManagement, validRuntimeRequest, newerRuntime } from '../server/runtimeManagement.mjs';

test('latest must advance the installed version, including rc to stable', () => {
  assert.equal(newerRuntime('0.2.2-rc.10','0.2.2-rc.5'), true);
  assert.equal(newerRuntime('0.2.2','0.2.2-rc.5'), true);
  assert.equal(newerRuntime('0.2.2-rc.5','0.2.2'), false);
  assert.equal(newerRuntime('0.177.1','0.177.3'), false);
  assert.equal(newerRuntime('1.0.0',null), true);
});

test('a failed check clears the previous result and concurrent checks share one lookup',async()=>{
  let calls=0;
  const service=new RuntimeManagement('.', {manager:{
    runtimeInfo:async()=>({active:null,busy:false}),
    latestRuntime:async()=>{if(++calls===1)return '1.0.0';throw Error('private diagnostics');},
  }});
  const check=()=>service.request({engine:'codex',action:'check'});
  const values=await Promise.all([check(),check()]);
  assert.equal(calls,1);
  assert.ok(values.every(v=>v.available==='1.0.0'));
  const failed=await check();
  assert.equal(failed.available,null);
  assert.equal(failed.error,'RUNTIME_CHECK_FAILED');
  await assert.rejects(service.request({engine:'codex',action:'install'}),/RUNTIME_CHECK_REQUIRED/);
});

test('runtime endpoint accepts only fixed engines and actions', () => {
  assert.equal(validRuntimeRequest({engine:'codex',action:'status'}),true);
  for (const value of [null,[],{engine:'other',action:'install'},{engine:'dsh',action:'exec'},{engine:'codex',action:'install',version:'0.1.0'}]) {
    assert.ok(!validRuntimeRequest(value));
  }
});
test('install returns before download settles, and only selects on success',async()=>{
  let selected='0.1.0', release, done;
  const gate=new Promise(r=>{release=r;});
  const settled=new Promise(r=>{done=r;});
  const manager={
    runtimeInfo:async()=>({active:selected,busy:false}),
    latestRuntime:async()=> '0.2.0',
    stageRuntime:async()=>gate,
    selectRuntimeVersion:async(_root,_engine,version)=>{selected=version;done();},
  };
  const service=new RuntimeManagement('.', {manager,runningVersion:async()=> '0.1.0'});
  assert.equal((await service.request({engine:'codex',action:'check'})).updateAvailable,true);
  assert.equal((await service.request({engine:'codex',action:'install'})).installing,true);
  assert.equal((await service.request({engine:'codex',action:'status'})).selected,'0.1.0');
  release();await settled;
  await service.jobs.get('codex');
  const result=await service.request({engine:'codex',action:'status'});
  assert.equal(result.selected,'0.2.0');assert.equal(result.running,'0.1.0');
  assert.equal(result.installing,false);
});
test('failed stage leaves the previous selection and reports failure',async()=>{
  let selected=false;
  const service=new RuntimeManagement('.',{manager:{
    runtimeInfo:async()=>({active:'0.1.0',busy:false}),
    latestRuntime:async()=> '0.2.0',
    stageRuntime:async()=>{throw Error('RUNTIME_VERSION_MISMATCH');},
    selectRuntimeVersion:async()=>{selected=true;},
  }});
  await service.request({engine:'dsh',action:'check'});
  await service.request({engine:'dsh',action:'install'});
  await service.jobs.get('dsh');
  assert.equal(selected,false);
  assert.equal((await service.status('dsh')).error,'RUNTIME_VERSION_MISMATCH');
});
