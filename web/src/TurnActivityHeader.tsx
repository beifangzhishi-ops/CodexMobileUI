import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { formatThinkingElapsed } from './ThinkingIndicator';
import { turnActivityKey, type TurnActivity } from './turnActivity';

export function useTurnActivityExpansion(scope: string) {
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const expanded = (turn: TurnActivity) => choices[turnActivityKey(scope, turn)] ?? !turn.terminal;
  const setExpanded = (turn: TurnActivity, open: boolean) => setChoices((old) => ({ ...old, [turnActivityKey(scope, turn)]: open }));
  return { expanded, setExpanded };
}

export function TurnActivityHeader({ turn, expanded, onToggle, runningSinceMs }: {
  turn: TurnActivity; expanded: boolean; onToggle: () => void; runningSinceMs?: number | null;
}) {
  const started = turn.startedAt ?? runningSinceMs;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (turn.terminal || started == null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [turn.terminal, started]);
  const end = turn.terminal ? turn.completedAt : now;
  const elapsed = started != null && end != null && end >= started
    ? formatThinkingElapsed(end - started) || '0秒' : '';
  const label = turn.terminal ? (elapsed ? `工作了 ${elapsed}` : '工作过程') : (elapsed ? `工作中 · ${elapsed}` : '工作中');
  if (!turn.processIndices.length) return elapsed ? <div className="turn-activity-header turn-activity-label">{label}</div> : null;
  return <button type="button" className="turn-activity-header" aria-expanded={expanded} onClick={onToggle}>
    <ChevronRight size={15} className={expanded ? 'expanded' : ''}/><span>{label}</span>
  </button>;
}
