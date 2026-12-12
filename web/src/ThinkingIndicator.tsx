import { useSyncExternalStore } from 'react';

const units = [
  { seconds: 86_400, format: new Intl.NumberFormat('zh-CN', { style: 'unit', unit: 'day', unitDisplay: 'narrow' }) },
  { seconds: 3_600, format: new Intl.NumberFormat('zh-CN', { style: 'unit', unit: 'hour', unitDisplay: 'narrow' }) },
  { seconds: 60, format: new Intl.NumberFormat('zh-CN', { style: 'unit', unit: 'minute', unitDisplay: 'narrow' }) },
  { seconds: 1, format: new Intl.NumberFormat('zh-CN', { style: 'unit', unit: 'second', unitDisplay: 'narrow' }) },
];

export function formatThinkingElapsed(milliseconds: number): string {
  let seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  const parts: string[] = [];
  for (const unit of units) {
    const value = Math.floor(seconds / unit.seconds);
    if (value > 0) parts.push(unit.format.format(value));
    seconds %= unit.seconds;
  }
  return parts.join(' ');
}

// Native timestamps and local fallbacks are Unix wall-clock milliseconds.
// Share a single ticking snapshot across all active turn labels.
let currentTime = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();
function tick() {
  currentTime = Date.now();
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === undefined) {
    tick();
    timer = setInterval(tick, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}
const noSubscribe = () => () => {};
const getClock = () => currentTime;
const getInactiveClock = () => 0;
export function useTurnClock(running: boolean): number {
  return useSyncExternalStore(running ? subscribe : noSubscribe, running ? getClock : getInactiveClock);
}

export function ThinkingIndicator({ startedAt }: { startedAt: number | null | undefined }) {
  const currentTime = useTurnClock(startedAt != null);
  const elapsed = startedAt == null || currentTime < startedAt ? '' : formatThinkingElapsed(currentTime - startedAt) || '0\u79d2';
  return <div className="thinking-row" aria-live="polite"><span className="activity-spinner"/>
    正在思考{elapsed && ' · 已进行 ' + elapsed}
  </div>;
}
