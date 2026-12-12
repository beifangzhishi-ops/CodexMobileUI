import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TurnActivityHeader } from '../../src/TurnActivityHeader';
import { ThinkingIndicator } from '../../src/ThinkingIndicator';
import { collectTurnActivity } from '../../src/turnActivity';
import type { Message } from '../../src/types';
import '../../src/desktop.css';

const originalNow = Date.now;
const start = originalNow() - 128000;
let offset = 0;
Date.now = () => originalNow() + offset;
const messages: Message[] = [{ id: 'tool', role: 'assistant', kind: 'tool', content: 'tool', turnId: 'live',
  turnStartedAtMs: start - 1500000 }];
function App() {
  const [done, setDone] = useState(false);
  Object.assign(window, { advanceClock: () => { offset += 25000; }, completeTurn: () => setDone(true) });
  const turn = collectTurnActivity(done ? messages.map(m => ({ ...m, turnStatus: 'completed',
    turnStartedAtMs: start, turnCompletedAtMs: start + 160000 })) : messages, done ? null : 'live', done ? null : start).get('live')!;
  return <main><TurnActivityHeader turn={turn} expanded={!done} onToggle={() => {}}/>
    {!done && <ThinkingIndicator startedAt={turn.startedAt}/>}</main>;
}
createRoot(document.getElementById('root')!).render(<App/>);
