import test from 'node:test';
import assert from 'node:assert/strict';
import { collectTurnActivity, turnActivityKey } from '../src/turnActivity.ts';
import { applyNotice, parseSnapshot } from '../src/nativeProtocol.ts';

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
