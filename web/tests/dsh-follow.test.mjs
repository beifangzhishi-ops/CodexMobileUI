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
