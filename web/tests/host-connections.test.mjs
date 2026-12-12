import test from 'node:test';
import assert from 'node:assert/strict';
import { HostConnections } from '../src/hostConnections.ts';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate){for(let i=0;i<100;i++){if(predicate())return;await delay(5);}throw Error('condition timed out');}
class FakeSocket {
  constructor(url){this.url=url;this.closed=0;}
  close(){this.closed++;this.onclose?.();}
}

test('roster changes and stale callbacks never tear down other hosts or reconnect removed hosts',async()=>{
  const opens=[],closes=[];
  const pool=new HostConnections({url:host=>host,open:url=>new FakeSocket(url),retryDelay:()=>5,
    connect:(host,socket,attempt,lease)=>{opens.push({host,socket,attempt,lease});lease.ready();},
    disconnect:(host,socket,retry)=>closes.push({host,socket,retry})});
  try{
    pool.setHosts(['6v','noha']);const [a,b]=opens;
    const stale=b.socket.onclose;b.socket.close();
    pool.setHosts(['6v','third']);
    await delay(25);
    assert.deepEqual(opens.map(x=>x.host),['6v','noha','third']);
    assert.equal(a.socket.closed,0);assert.equal(a.lease.current(),true);
    stale();assert.equal(closes.length,1);
    a.socket.close();await until(()=>opens.length===4);
    assert.equal(opens[3].host,'6v');assert.equal(opens[3].attempt,1);
    assert.equal(a.lease.current(),false);
    const before=opens.length;pool.dispose();await delay(25);assert.equal(opens.length,before);
  }finally{pool.dispose();}
});

test('handshake timeout rejects the stale generation and retry backoff resets after native readiness',async()=>{
  const opens=[],closes=[],delays=[];
  const pool=new HostConnections({url:host=>host,open:url=>new FakeSocket(url),handshakeTimeout:10,
    retryDelay:attempt=>{delays.push(attempt);return 5;},
    connect:(host,socket,attempt,lease)=>{opens.push({host,socket,attempt,lease});if(attempt)lease.ready();},
    disconnect:(host,socket,retry)=>closes.push({host,socket,retry})});
  try{
    pool.setHosts(['6v']);await until(()=>opens.length===2);
    assert.equal(opens[0].lease.current(),false);assert.equal(opens[0].socket.closed,1);
    opens[0].lease.ready();assert.equal(opens[1].lease.current(),true);
    opens[1].socket.close();await until(()=>opens.length===3);
    assert.deepEqual(delays,[0,0]);assert.deepEqual(opens.map(x=>x.attempt),[0,1,1]);
    assert.equal(closes.filter(x=>x.retry).length,2);
  }finally{pool.dispose();}
});
