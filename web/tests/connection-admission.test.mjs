import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { ConnectionAdmission, bridgeConnectionLane, bridgeHeartbeat } from '../server/connectionAdmission.mjs';

test('every registered host has independent Codex and DSH capacity, notifications have their own budget',()=>{
  const budget=new ConnectionAdmission();
  const blocked=bridgeConnectionLane(true,'/api/connect','6v');
  const releases=Array.from({length:8},()=>budget.acquire(blocked));
  assert.ok(releases.every(Boolean));
  assert.equal(budget.acquire(blocked),null);
  const hosts=['6v',...Array.from({length:15},(_,i)=>'peer-'+i)];
  for(const host of hosts)for(const route of ['/api/connect','/api/dsh']){
    if(host==='6v'&&route==='/api/connect')continue;
    const lane=bridgeConnectionLane(true,route,host);
    assert.ok(budget.acquire(lane));
  }
  assert.ok(budget.acquire(bridgeConnectionLane(true,'/api/notifications',null)));
  releases[0]();releases[0]();
  assert.ok(budget.acquire(blocked));assert.equal(budget.acquire(blocked),null);
  const codex=bridgeConnectionLane(false,'/peer',null),dsh=bridgeConnectionLane(false,'/peer/dsh',null);
  for(let i=0;i<12;i++)assert.ok(budget.acquire(codex));
  assert.equal(budget.acquire(codex),null);assert.ok(budget.acquire(dsh));
});

test('heartbeat terminates silent connections and releases their lane, responsive peers stay open',async()=>{
  class Socket extends EventEmitter {
    constructor(responsive){super();this.responsive=responsive;this.terminated=false;}
    ping(){if(this.responsive)this.emit('pong');}
    terminate(){this.terminated=true;this.emit('close');}
  }
  const heartbeat=bridgeHeartbeat(5), budget=new ConnectionAdmission(), lane={key:'test',limit:2};
  const silent=new Socket(false),responsive=new Socket(true);
  heartbeat.track(silent,budget.acquire(lane));heartbeat.track(responsive,budget.acquire(lane));
  const keepAlive=setTimeout(()=>{},1000);
  try{
    await once(silent,'close',{signal:AbortSignal.timeout(1000)});
    assert.equal(silent.terminated,true);assert.equal(responsive.terminated,false);
    assert.ok(budget.acquire(lane));assert.equal(budget.acquire(lane),null);
  }finally{clearTimeout(keepAlive);heartbeat.stop();responsive.terminate();}
});
