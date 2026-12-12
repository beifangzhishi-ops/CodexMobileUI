import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { formatThinkingElapsed, useTurnClock } from './ThinkingIndicator';
import { turnActivityKey, type TurnActivity } from './turnActivity';

export function useTurnActivityExpansion(scope: string) {
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const expanded = (turn: TurnActivity) => choices[turnActivityKey(scope, turn)] ?? !turn.terminal;
  const setExpanded = (turn: TurnActivity, open: boolean) => setChoices((old) => ({ ...old, [turnActivityKey(scope, turn)]: open }));
  return { expanded, setExpanded };
}

export function TurnActivityHeader({ turn, expanded, onToggle }: {
  turn: TurnActivity; expanded: boolean; onToggle: () => void;
}) {
  const started = turn.startedAt;
  const now = useTurnClock(!turn.terminal && started != null);
  const end = turn.terminal ? turn.completedAt : now;
  const elapsed = started != null && end != null && end >= started
    ? formatThinkingElapsed(end - started) || '0秒' : '';
  const label = turn.terminal ? (elapsed ? `工作了 ${elapsed}` : '工作过程') : (elapsed ? `工作中 · ${elapsed}` : '工作中');
  if (!turn.processIndices.length) return elapsed ? <div className="turn-activity-header turn-activity-label">{label}</div> : null;
  return <button type="button" className="turn-activity-header" aria-expanded={expanded} onClick={onToggle}>
    <ChevronRight size={15} className={expanded ? 'expanded' : ''}/><span>{label}</span>
  </button>;
}
