import test from 'node:test';
import assert from 'node:assert/strict';
import { DshFollow } from '../src/dshFollow.ts';

test('same-connection follow requests coalesce and a superseded reader cannot clear the new buffer', async () => {
  const follow = new DshFollow(), connection = {};
  let releaseA, releaseB;
  const old = follow.select('6v', 'session-a', connection, async ({ frames, assertCurrent }) => {
    await new Promise(resolve => { releaseA = resolve; });
    assertCurrent();
    return frames;
  });
  assert.equal(follow.select('6v', 'session-a', connection, async () => assert.fail('duplicate load')), old);
  assert.equal(follow.buffer('6v', 'session-a', 'old'), true);
  const rejected = assert.rejects(old, /DSH_SELECTION_SUPERSEDED/);
  const next = follow.select('6v', 'session-b', connection, async ({ previous, frames, assertCurrent }) => {
    assert.equal(previous, 'session-a');
    await new Promise(resolve => { releaseB = resolve; });
    assertCurrent();
    return frames;
  });
  releaseA(); await rejected;
  assert.equal(follow.buffer('6v', 'session-a', 'stale'), false);
  assert.equal(follow.buffer('6v', 'session-b', 'new'), true);
  releaseB(); assert.deepEqual(await next, ['new']);
  assert.equal(follow.buffer('6v', 'session-b', 'live'), false);
});

test('disconnect invalidates only the old connection and preserves the selected conversation', async () => {
  const follow = new DshFollow(), oldConnection = {}, newConnection = {};
  let release;
  const old = follow.select('6v', 'session-a', oldConnection, async ({ assertCurrent }) => {
    await new Promise(resolve => { release = resolve; }); assertCurrent();
  });
  const rejected = assert.rejects(old, /DSH_SELECTION_SUPERSEDED/);
  follow.disconnect('6v', oldConnection);
  assert.equal(follow.target('6v'), 'session-a');
  const next = follow.select('6v', 'session-a', newConnection, async ({ frames, assertCurrent }) => {
    await Promise.resolve(); assertCurrent(); return frames;
  });
  follow.disconnect('6v', oldConnection);
  assert.equal(follow.buffer('6v', 'session-a', 'new'), true);
  release(); await rejected;
  assert.deepEqual(await next, ['new']);
});

test('idle history can be released without touching an active, running or pending follow',async()=>{
  const follow=new DshFollow(),connection={};
  await follow.select('6v','idle',connection,async()=>[]);
  await follow.select('noha','running',connection,async()=>[]);
  let finish;
  const pending=follow.select('third','loading',connection,async()=>new Promise(resolve=>{finish=resolve;}));
  const retain=(host,id)=>id==='running';
  assert.deepEqual(follow.sweepIdle(retain,0,30),[]);
  assert.deepEqual(follow.sweepIdle(retain,29,30),[]);
  assert.deepEqual(follow.sweepIdle(retain,30,30),[['6v','idle']]);
  assert.equal(follow.target('6v'),undefined);
  assert.equal(follow.target('noha'),'running');
  assert.equal(follow.target('third'),'loading');
  finish([]);await pending;
  assert.deepEqual(follow.sweepIdle(retain,31,30),[]);
  await follow.select('third','loading',connection,async()=>[]);
  assert.deepEqual(follow.sweepIdle(retain,61,30),[]);
});

test('revisiting an idle-released or failed follow reacquires a native snapshot',async()=>{
  const follow=new DshFollow(),connection={};
  assert.equal(follow.needsSelection('6v','a',connection),true);
  await assert.rejects(follow.select('6v','a',connection,async()=>{throw Error('FAILED');}),/FAILED/);
  assert.equal(follow.needsSelection('6v','a',connection),true);
  await follow.select('6v','a',connection,async()=>[]);
  assert.equal(follow.needsSelection('6v','a',connection),false);
  follow.sweepIdle(()=>false,0,30);follow.sweepIdle(()=>false,30,30);
  assert.equal(follow.needsSelection('6v','a',connection),true);
  await follow.select('6v','a',connection,async()=>[]);
  follow.disconnect('6v',connection);
  assert.equal(follow.needsSelection('6v','a',connection),true);
});

test('ended stream invalidates its own session on the current connection only', async()=>{
  const follow=new DshFollow(),peer={},other={};
  await follow.select('6v','a',peer,async()=>[]);
  assert.equal(follow.isConfirmed('6v','a',peer),true);
  assert.equal(follow.ended('6v','old',peer),false);
  assert.equal(follow.ended('6v','a',other),false);
  assert.equal(follow.ended('6v','a',peer),true);
  assert.equal(follow.needsSelection('6v','a',peer),true);
  assert.equal(follow.target('6v'),'a');
  await follow.select('6v','a',peer,async()=>[]);
  assert.equal(follow.isConfirmed('6v','a',peer),true);
});
