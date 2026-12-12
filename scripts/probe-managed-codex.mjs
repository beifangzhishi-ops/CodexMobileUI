import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { resolve, join, delimiter } from 'node:path';
import { WebSocket } from 'ws';
import assert from 'node:assert/strict';
import { selectedRuntime } from './managed-runtime.mjs';
const root=process.cwd();
const runtime=await selectedRuntime(root,'codex');
const parent=resolve(root,'.tmp');
await mkdir(parent,{recursive:true});
const home=await mkdtemp(join(parent,'codex-probe-'));
let child, socket;
try {
  const {createServer}=await import('node:net');
  const port=await new Promise((ok,fail)=>{
    const server=createServer();
    server.once('error',fail);
    server.listen(0,'127.0.0.1',()=>{const p=server.address().port;server.close(()=>ok(p));});
  });
  child=spawn(runtime.executable,['app-server','--listen','ws://127.0.0.1:'+port],{
    cwd:root,windowsHide:true,stdio:['ignore','ignore','ignore'],
    env:{...process.env,CODEX_HOME:home,PATH:runtime.pathPrefix+delimiter+process.env.PATH},
  });
  let ready=false;
  for(let i=0;i<100;i++){
    if(child.exitCode!==null)throw Error('CODEX_PROBE_EXITED');
    try {const r=await fetch('http://127.0.0.1:'+port+'/readyz',{signal:AbortSignal.timeout(500)});if(r.ok){ready=true;break;}}catch{}
    await new Promise(r=>setTimeout(r,200));
  }
  assert.ok(ready,'App Server readyz');
  socket=new WebSocket('ws://127.0.0.1:'+port,{handshakeTimeout:5000});
  await new Promise((ok,fail)=>{socket.once('open',ok);socket.once('error',fail);});
  let id=0;
  function request(method,params){
    return new Promise((ok,fail)=>{
      const n=++id;
      const timeout=setTimeout(()=>{socket.off('message',receive);fail(Error(method+' timeout'));},10000);
      const receive=raw=>{const v=JSON.parse(String(raw));if(v.id!==n)return;clearTimeout(timeout);socket.off('message',receive);if(v.error)fail(Error(method+' '+v.error.message));else ok(v.result);};
      socket.on('message',receive);
      socket.send(JSON.stringify({id:n,method,params}));
    });
  }
  await request('initialize',{clientInfo:{name:'mobileui_managed_probe',version:'1.0.0'},capabilities:{experimentalApi:true}});
  socket.send(JSON.stringify({method:'initialized',params:{}}));
  const projects=await request('project/list',{limit:100});
  const loaded=await request('thread/loaded/list',{limit:100});
  const threads=await request('thread/list',{limit:100,modelProviders:[],sortKey:'recency_at'});
  assert.ok(Array.isArray(projects.data));assert.ok(Array.isArray(threads.data));assert.ok(Array.isArray(loaded.data));
  console.log('Codex '+runtime.version+': isolated app-server and project/list, thread/list, thread/loaded/list passed');
}finally{
  socket?.terminate();
  if(child&&child.exitCode===null){await new Promise(r=>{child.once('exit',r);child.kill();});}
  await rm(home,{recursive:true,force:true,maxRetries:8,retryDelay:350});
}
