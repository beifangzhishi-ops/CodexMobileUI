import type { Message } from './types';

export type TurnActivity = {
  id: string;
  terminal: boolean;
  status?: string;
  startedAt?: number;
  completedAt?: number;
  processIndices: number[];
  finalIndices: number[];
  processSet: Set<number>;
};

/** Native start wins; observed wall time is only a fallback for the same turn. */
export function resolveRunningSince(turnId: string | null, nativeStartedAt: number | null | undefined,
  previous: { activeTurnId?: string | null; runningSinceMs?: number | null }, observedAt: number | null): number | null {
  if (!turnId) return null;
  return nativeStartedAt ?? (previous.activeTurnId === turnId ? previous.runningSinceMs ?? observedAt : observedAt);
}

const terminalStatuses = new Set(['completed', 'interrupted', 'failed', 'cancelled']);

/** Project native turns into display-only activity and answer rows. Never mutate history. */
export function collectTurnActivity(messages: readonly Message[], activeTurnId?: string | null, runningSinceMs?: number | null): Map<string, TurnActivity> {
  const turns = new Map<string, TurnActivity>();
  const answers = new Map<string, number[]>();
  messages.forEach((message, index) => {
    const id = message.turnId;
    if (!id) return;
    const turn = turns.get(id) ?? { id, terminal: false, processIndices: [], finalIndices: [], processSet: new Set<number>() };
    if (terminalStatuses.has(message.turnStatus ?? '') && id !== activeTurnId) {
      turn.terminal = true;
      turn.status = message.turnStatus;
    }
    turn.startedAt ??= message.turnStartedAtMs;
    turn.completedAt ??= message.turnCompletedAtMs;
    if (message.role === 'assistant' && message.kind !== 'turnError') {
      if (message.kind || message.phase === 'commentary') turn.processIndices.push(index);
      else {
        const rows = answers.get(id) ?? [];
        rows.push(index);
        answers.set(id, rows);
      }
    }
    turns.set(id, turn);
  });
  for (const turn of turns.values()) {
    if (turn.id === activeTurnId && runningSinceMs != null) turn.startedAt = runningSinceMs;
    const rows = answers.get(turn.id) ?? [];
    const explicit = rows.filter((index) => messages[index].phase === 'final_answer');
    // While streaming, phase-less answer chunks may still become the final reply.
    turn.finalIndices = turn.terminal ? (explicit.length ? explicit : rows.slice(-1)) : rows;
    const final = new Set(turn.finalIndices);
    turn.processIndices.push(...rows.filter((index) => !final.has(index)));
    turn.processIndices.sort((a, b) => a - b);
    turn.processSet = new Set(turn.processIndices);
  }
  return turns;
}

export function turnActivityKey(scope: string, turn: TurnActivity): string {
  return JSON.stringify([scope, turn.id, turn.terminal]);
}
