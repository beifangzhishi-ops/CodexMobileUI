import { useEffect, useState } from 'react';
import type { Task, TaskInput, TaskRun } from '../../shared/automation';
import { taskName } from '../../shared/automation.ts';
import type { HostId } from './types';

export type OwnedTask = Task & { hostId: HostId };
export type OwnedRun = TaskRun & { hostId: HostId };
export type HostRows = { tasks: OwnedTask[]; inbox: OwnedRun[] };
type Mutation = 'automation/create' | 'automation/update' | 'automation/toggle' | 'automation/delete';
export type PendingTask = {
  operationId: string; hostId: HostId; taskId: string; method: Mutation;
  params: Record<string, unknown>; task: OwnedTask; error?: string;
};
const prefix = 'mobileui:automation:pending:';
const cacheKey = 'mobileui:automation:rows';
const change = 'mobileui:automation-change';
const running = new Map<string, string>();
const lastAttempt = new Map<string, number>();
let attemptSequence = 0;
const laneOf = (item: PendingTask) => JSON.stringify([item.hostId, item.task.modelMode === 'none']);
const permanent = new Set(['INVALID_PARAMS', 'INVALID_TASK', 'INVALID_SCHEDULE', 'INVALID_TIME_ZONE',
  'SCHEDULE_IN_PAST', 'TASK_LIMIT', 'TASK_NOT_FOUND', 'TASK_CONFLICT', 'OPERATION_CONFLICT',
  'PROJECT_NOT_FOUND', 'MODEL_NOT_FOUND', 'EFFORT_NOT_SUPPORTED', 'THREAD_PROJECT_MISMATCH', 'PROJECT_ROOT_INVALID']);
const notify = () => window.dispatchEvent(new Event(change));
export function pendingTasks(): PendingTask[] {
  const result: PendingTask[] = [];
  let length = 0;
  try { length = localStorage.length; } catch { return result; }
  for (let i = 0; i < length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    try { const item = JSON.parse(localStorage.getItem(key) ?? 'null') as PendingTask | null; if (item) result.push(item); }
    catch { /* Ignore malformed local records. */ }
  }
  return result;
}
export function readTaskRows(): Record<HostId, HostRows> {
  try { return JSON.parse(localStorage.getItem(cacheKey) ?? '{}'); } catch { return {}; }
}
export function cacheTaskRows(host: HostId, value: HostRows): void {
  try { localStorage.setItem(cacheKey, JSON.stringify({ ...readTaskRows(), [host]: value })); }
  catch { /* A cache failure does not invalidate the server response. */ }
}
export async function taskRequest(hostId: HostId, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const response = await fetch('/api/automation', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
    body: JSON.stringify({ hostId, method, params }),
    signal: AbortSignal.timeout(['automation/create', 'automation/update'].includes(method) &&
      (params.task as TaskInput | undefined ?? params.patch as TaskInput | undefined)?.modelMode !== 'none' ? 190000 : 20000),
  });
  if (!response.ok) throw Error('AUTOMATION_UNAVAILABLE');
  const value = await response.json();
  if (typeof value?.error === 'string') throw Error(value.error);
  if (!value || !('result' in value)) throw Error('AUTOMATION_UNAVAILABLE');
  return value.result;
}
export function enqueueTask(hostId: HostId, method: Mutation, params: Record<string, unknown>, prior?: OwnedTask): void {
  if (prior && pendingTasks().some(p => p.hostId === hostId && p.taskId === prior.id)) throw Error('TASK_PENDING');
  const operationId = crypto.randomUUID(), now = new Date().toISOString();
  const input = (params.task ?? params.patch) as TaskInput | undefined;
  const task = prior ? { ...prior, ...(input ?? {}), ...(method === 'automation/toggle' ? { enabled: !!params.enabled } : {}) } :
    { ...input!, name: taskName(input!.name, input!.prompt), id: operationId, hostId, enabled: true,
      completed: false, nextRunAt: input!.schedule.kind === 'once' ? input!.schedule.at : null,
      createdAt: now, updatedAt: now };
  const item: PendingTask = { operationId, hostId, taskId: task.id, method, task: { ...task, name: taskName(task.name, task.prompt) },
    params: { ...params, operationId, queuedAt: now, ...(prior ? { expectedUpdatedAt: prior.updatedAt } : {}) } };
  const data = JSON.stringify(item);
  try { localStorage.setItem(prefix + operationId, data); }
  catch {
    // The queue is more important than a refreshable server-list cache.
    localStorage.removeItem(cacheKey);
    localStorage.setItem(prefix + operationId, data);
  }
  notify();
}
export function discardRejectedTask(item: PendingTask): void {
  if (!item.error || running.get(laneOf(item)) === item.operationId) return;
  localStorage.removeItem(prefix + item.operationId); notify();
}
export async function flushTaskQueue(): Promise<void> {
  const queue = pendingTasks();
  const present = new Set(queue.map(item => item.operationId));
  for (const id of lastAttempt.keys()) if (!present.has(id)) lastAttempt.delete(id);
  const items = queue.filter(item => !item.error)
    .sort((a, b) => (lastAttempt.get(a.operationId) ?? 0) - (lastAttempt.get(b.operationId) ?? 0));
  // Keep offline hosts and slow model validation from blocking independent reminders.
  const selected = items.filter(item => {
    const lane = laneOf(item);
    if (running.has(lane)) return false;
    running.set(lane, item.operationId);
    lastAttempt.set(item.operationId, ++attemptSequence);
    return true;
  });
  await Promise.all(selected.map(async item => {
      try {
        const result = await taskRequest(item.hostId, item.method, item.params) as { ok?: boolean };
        if (!result?.ok) throw Error('AUTOMATION_UNAVAILABLE');
        // Retain the pending entry until a confirmed response. The server records
        // the operation receipt in the same transaction as its mutation.
        // Read the confirmed list before removing the optimistic entry, so a
        // delayed refresh cannot briefly make a newly created task disappear.
        const list = await taskRequest(item.hostId, 'automation/list') as { data?: Task[] };
        if (!Array.isArray(list?.data)) throw Error('AUTOMATION_UNAVAILABLE');
        const cached = readTaskRows()[item.hostId];
        cacheTaskRows(item.hostId, { tasks: list.data.map(task => ({ ...task, hostId: item.hostId })), inbox: cached?.inbox ?? [] });
        localStorage.removeItem(prefix + item.operationId);
        notify();
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (permanent.has(message)) {
          localStorage.setItem(prefix + item.operationId, JSON.stringify({ ...item, error: message })); notify();
        }
      } finally { running.delete(laneOf(item)); }
  }));
}
export function useAutomationSync(): void {
  useEffect(() => {
    const tick = (event?: Event) => {
      if (event instanceof StorageEvent && event.key && !event.key.startsWith(prefix)) return;
      void flushTaskQueue().catch(() => {});
    };
    tick();
    const timer = window.setInterval(tick, 5000);
    window.addEventListener(change, tick); window.addEventListener('online', tick); window.addEventListener('storage', tick);
    return () => { window.clearInterval(timer); window.removeEventListener(change, tick); window.removeEventListener('online', tick); window.removeEventListener('storage', tick); };
  }, []);
}
export function usePendingTasks(onChange: () => void): PendingTask[] {
  const [items, setItems] = useState(pendingTasks);
  useEffect(() => {
    const refresh = (event: Event) => {
      if (event instanceof StorageEvent && event.key && !event.key.startsWith(prefix)) return;
      setItems(pendingTasks()); onChange();
    };
    window.addEventListener(change, refresh); window.addEventListener('storage', refresh);
    return () => { window.removeEventListener(change, refresh); window.removeEventListener('storage', refresh); };
  }, [onChange]);
  return items;
}
export function projectTasks(rows: OwnedTask[], pending: PendingTask[]): OwnedTask[] {
  const result = new Map(rows.map(task => [task.hostId + ':' + task.id, task]));
  for (const item of pending) result.set(item.hostId + ':' + item.taskId, item.task);
  return [...result.values()];
}
