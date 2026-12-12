import test from 'node:test';
import assert from 'node:assert/strict';
import { collectTurnActivity, resolveRunningSince, turnActivityKey } from '../src/turnActivity.ts';
import { applyNotice, parseSnapshot, unixMs } from '../src/nativeProtocol.ts';

test('completed turns retain final answer, hide commentary and tools, and use native elapsed time', () => {
  const items = [
    { id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'question' }] },
    { id: 'p', type: 'agentMessage', phase: 'commentary', text: 'progress' },
    { id: 'tool', type: 'commandExecution', command: 'echo test', status: 'completed' },
    { id: 'a', type: 'agentMessage', phase: 'final_answer', text: 'answer' },
  ];
  const raw = (status) => ({ thread: { id: 'thread', turns: [{ id: 'turn', status, startedAt: 1700000000,
    ...(status === 'completed' ? { completedAt: 1700000125 } : {}), items }] } });
  const running = parseSnapshot(raw('inProgress'), 'thread');
  const live = collectTurnActivity(running.messages, 'turn').get('turn');
  assert.equal(live.terminal, false);
  assert.deepEqual(live.processIndices, [1, 2]);
  const completed = applyNotice(running.messages, { method: 'turn/completed', params: { turn: {
    id: 'turn', status: 'completed', startedAt: 1700000000, completedAt: 1700000125,
  } } });
  const turn = collectTurnActivity(completed).get('turn');
  assert.equal(turn.terminal, true);
  assert.deepEqual(turn.processIndices, [1, 2]);
  assert.deepEqual(turn.finalIndices, [3]);
  assert.equal(turn.completedAt - turn.startedAt, 125000);
  assert.deepEqual(turn, collectTurnActivity(parseSnapshot(raw('completed'), 'thread').messages).get('turn'));
  assert.notEqual(turnActivityKey('thread', live), turnActivityKey('thread', turn));
  assert.notEqual(turnActivityKey('thread', turn), turnActivityKey('other', turn));
});

test('phase-less final reply stays visible, explicit commentary is folded, and failure stays visible', () => {
  const messages = [
    { role: 'assistant', content: 'progress', turnId: 't', turnStatus: 'failed' },
    { role: 'assistant', content: 'partial answer', turnId: 't' },
    { role: 'assistant', kind: 'turnError', content: 'failed', turnId: 't' },
    { role: 'user', content: 'next', turnId: 'next' },
  ];
  const turn = collectTurnActivity(messages).get('t');
  assert.deepEqual(turn.processIndices, [0]);
  assert.deepEqual(turn.finalIndices, [1]);
  assert.equal(turn.processSet.has(2), false);
  assert.equal(turn.completedAt, undefined);
  assert.equal(collectTurnActivity(messages).get('next').terminal, false);
});

// Regression: the active label must not prefer a conflicting message timestamp.
test('live turn shares the running clock without changing historical turns', () => {
  const start = 1797085525000;
  const messages = [
    {id:'old', role:'assistant', kind:'tool', content:'old', turnId:'old', turnStatus:'completed',
      turnStartedAtMs:start-1600000, turnCompletedAtMs:start-1500000},
    {id:'live', role:'assistant', kind:'tool', content:'live', turnId:'live', turnStartedAtMs:start-1500000},
  ];
  const turns = collectTurnActivity(messages, 'live', start);
  assert.equal(turns.get('live').startedAt, start);
  assert.equal(turns.get('old').completedAt - turns.get('old').startedAt, 100000);
  assert.equal(collectTurnActivity(messages, 'live', null).get('live').startedAt, start-1500000);
  const ended = applyNotice(messages, {method:'turn/completed', params:{turn:{id:'live',
    status:'interrupted', startedAt:start/1000, completedAt:(start+128000)/1000}}});
  assert.equal(collectTurnActivity(ended).get('live').completedAt - collectTurnActivity(ended).get('live').startedAt, 128000);
});

test('native start replaces local fallback, reconnect retains same-turn fallback only, and end clears it', () => {
  const start = 1797085525000;
  const prior = {activeTurnId:'live',runningSinceMs:start+3000};
  assert.equal(unixMs(start/1000), start);
  assert.equal(unixMs(start), start);
  assert.equal(resolveRunningSince('live', start, prior, start+128000), start);
  assert.equal(resolveRunningSince('live', null, prior, null), start+3000);
  assert.equal(resolveRunningSince('live', null, prior, start+128000), start+3000);
  assert.equal(resolveRunningSince('new', null, prior, start+128000), start+128000);
  assert.equal(resolveRunningSince('new', null, prior, null), null);
  assert.equal(resolveRunningSince(null, start, prior, start+128000), null);
});
