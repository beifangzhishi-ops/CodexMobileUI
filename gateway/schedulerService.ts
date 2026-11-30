import { resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { SchedulerStore, type Task } from './scheduler.js';
import { executeScheduledTask, SchedulerNativeClient } from './schedulerRunner.js';
import { inspectGitProject, ensureTaskWorktree } from './schedulerWorktree.js';
import { callDshScheduler } from './dshSchedulerClient.js';
import type { QuotaGuardGate } from './quotaGuardState.js';

type Params = Record<string, unknown>;
const object = (value: unknown): value is Params =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);

export class SchedulerService {
  private readonly store: SchedulerStore;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly busy = new Set<string>();
  private closed = false;

  constructor(private readonly stateFile: string, private readonly upstream: string,
    private readonly quotaGuard: QuotaGuardGate | null = null,
    private readonly dshPort: 4190|4191|null = null) {
    this.store = new SchedulerStore(resolve(dirname(stateFile), 'scheduler.sqlite'));
  }

  start(): void {
    if (this.timer) return;
    this.store.skipOverdue();
    this.tick();
    this.timer = setInterval(() => this.tick(), 15_000);
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.store.close();
  }

  private tick(): void {
    if (this.closed) return;
    const now = new Date();
    for (const task of this.store.list()) {
      if (task.enabled && task.nextRunAt && Date.parse(task.nextRunAt) <= now.getTime()) {
        const admission = task.modelMode === 'none' || task.backend === 'dsh' ? undefined : this.quotaGuard?.admission(now.getTime());
        if (admission && !admission.allowed) {
          this.store.skipGuardedOccurrence(task.id, admission.reason ?? 'QUOTA_GUARD_BLOCKED', now);
        } else if (!this.busy.has(task.id)) this.launch(task.id, 'scheduled');
        else this.store.skipBusyOccurrence(task.id, now);
      }
    }
  }

  private launch(id: string, trigger: 'manual' | 'scheduled'): ReturnType<SchedulerStore['beginRun']> {
    if (this.closed || this.busy.has(id)) throw new Error('TASK_BUSY');
    const task = this.store.get(id);
    if (!task) throw new Error('TASK_NOT_FOUND');
    const admission = task.modelMode === 'none' || task.backend === 'dsh' ? undefined : this.quotaGuard?.admission();
    if (admission && !admission.allowed) {
      throw new Error(admission.reason ?? 'QUOTA_GUARD_BLOCKED');
    }
    const run = this.store.beginRun(id, trigger);
    if (run.reminder) return run;
    this.busy.add(id);
    const callbacks = {
      onThread: (threadId: string) => {
        if (this.closed) return;
        this.store.assignThread(run.id, threadId);
        this.store.updateResumeThread(id, threadId);
      },
      onTurn: (threadId: string, turnId: string) => {
        if (!this.closed) this.store.assignThread(run.id, threadId, turnId);
      },
    };
    const execution=task.backend==='dsh'?this.runDsh(task,callbacks):executeScheduledTask(task,this.upstream,callbacks,dirname(this.stateFile),this.quotaGuard);
    void execution.then(() => {
      if (!this.closed) this.store.finishRun(run.id, 'completed', null);
    }).catch((error: unknown) => {
      if (this.closed) return;
      const safe = error instanceof Error && /^[A-Z_]+$/.test(error.message)
        ? error.message : 'NATIVE_EXECUTION_FAILED';
      this.store.finishRun(run.id, 'failed', safe);
    }).finally(() => this.busy.delete(id));
    return run;
  }

  private async dshCwd(task:Task,run:boolean):Promise<string>{
    const client=new SchedulerNativeClient(this.upstream);
    try{
      await client.connect();
      const result=await client.request('project/read',{projectId:task.projectId});
      const project=(result.project??result) as Params;
      if(!object(project)||project.id!==task.projectId||!Array.isArray(project.roots)||!project.roots.length)throw Error('PROJECT_NOT_FOUND');
      const root=project.roots[0];const path=typeof root==='string'?root:object(root)?root.path:null;
      if(typeof path!=='string')throw Error('PROJECT_ROOT_INVALID');
      if(task.workspaceMode!=='worktree')return path;
      if(run)return ensureTaskWorktree(path,task.id,dirname(this.stateFile));
      const git=await inspectGitProject(path);
      return task.threadId?resolve(dirname(this.stateFile),'automation-worktrees',task.id,git.relativeProject):path;
    }finally{client.close();}
  }
  private async runDsh(task:Task,callbacks:Parameters<typeof executeScheduledTask>[2]):Promise<void>{
    if(!this.dshPort)throw Error('DSH_SCHEDULE_UNAVAILABLE');
    await callDshScheduler(this.dshPort,dirname(this.stateFile),task,await this.dshCwd(task,true),'run',callbacks);
  }
  private async checkNativeSelection(task: Task): Promise<void> {
    if(task.backend==='dsh'){
      if(!this.dshPort)throw Error('DSH_SCHEDULE_UNAVAILABLE');
      await callDshScheduler(this.dshPort,dirname(this.stateFile),task,await this.dshCwd(task,false),'check');return;
    }
    const client = new SchedulerNativeClient(this.upstream);
    try {
      await client.connect();
      const result = await client.request('project/read', { projectId: task.projectId });
      const project = (result.project ?? result) as Params;
      if (!object(project) || project.id !== task.projectId || !Array.isArray(project.roots)
          || !project.roots.length) throw new Error('PROJECT_NOT_FOUND');
      if (task.workspaceMode === 'worktree') {
        const first = project.roots[0];
        const path = typeof first === 'string' ? first : object(first) ? first.path : null;
        if (typeof path !== 'string') throw new Error('PROJECT_ROOT_INVALID');
        await inspectGitProject(path);
      }
      if (task.model || task.effort) {
        const models = await client.request('model/list', { limit: 100 });
        const options = Array.isArray(models.data) ? models.data : [];
        const choice = options.find((entry): entry is Params => object(entry) &&
          entry.model === task.model && entry.hidden !== true);
        if (!task.model || !choice) throw new Error('MODEL_NOT_FOUND');
        if (task.effort && (!Array.isArray(choice.supportedReasoningEfforts) ||
          !choice.supportedReasoningEfforts.some((effort) =>
            object(effort) && effort.reasoningEffort === task.effort))) {
          throw new Error('EFFORT_NOT_SUPPORTED');
        }
      }
      if (task.conversationMode === 'resume' && task.threadId) {
        const thread = await client.request('thread/read', { threadId: task.threadId, includeTurns: false });
        const current = (thread.thread ?? thread) as Params;
        if (!object(current) || current.projectId !== task.projectId) {
          throw new Error('THREAD_PROJECT_MISMATCH');
        }
      }
    } finally { client.close(); }
  }

  reminderEvents(after: number) {
    return this.store.reminderEvents(after).map(({ cursor, run }) => ({
      cursor, taskId: run.taskId, runId: run.id, at: Date.parse(run.startedAt),
      title: run.reminder!.title, preview: [...run.reminder!.text.slice(0, 720)].slice(0, 360).join(''),
    }));
  }

  async handle(method: string, raw: unknown): Promise<unknown> {
    if (!object(raw)) throw new Error('INVALID_PARAMS');
    const { operationId, expectedUpdatedAt, queuedAt, ...params } = raw;
    const mutation = ['automation/create', 'automation/update', 'automation/toggle', 'automation/delete'].includes(method);
    if (operationId !== undefined && (!mutation || typeof operationId !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(operationId))) throw Error('INVALID_PARAMS');
    if (queuedAt !== undefined && (!operationId || typeof queuedAt !== 'string' ||
        !Number.isFinite(Date.parse(queuedAt)))) throw Error('INVALID_PARAMS');
    const queued = typeof queuedAt === 'string' ? queuedAt : undefined;
    if (expectedUpdatedAt !== undefined && (!operationId || method === 'automation/create' ||
        typeof expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(expectedUpdatedAt)))) throw Error('INVALID_PARAMS');
    const signature = operationId ? createHash('sha256').update(JSON.stringify([method, raw])).digest('hex') : '';
    const prior = operationId ? this.store.operation(operationId as string, signature) : null;
    if (prior) return prior.result;
    const checkRevision = () => {
      if (expectedUpdatedAt !== undefined && this.store.get(String(params.id))?.updatedAt !== expectedUpdatedAt)
        throw Error('TASK_CONFLICT');
    };
    const commit = (fn: () => unknown) => {
      const apply = () => { checkRevision(); return fn(); };
      return operationId ? this.store.commitOperation(operationId as string, signature, () => { apply(); return { ok: true }; }) : apply();
    };
    const only = (...keys: string[]) => {
      if (Object.keys(params).some((key) => !keys.includes(key))) throw new Error('INVALID_PARAMS');
    };
    checkRevision();
    switch (method) {
      case 'automation/list': only(); return { data: this.store.list() };
      case 'automation/inbox': only(); return { data: this.store.unseen() };
      case 'automation/runs':
        only('taskId');
        if (!identifier(params.taskId)) throw new Error('INVALID_PARAMS');
        return { data: this.store.runs(params.taskId) };
      case 'automation/read':
        only('runId');
        if (!identifier(params.runId)) throw new Error('INVALID_PARAMS');
        this.store.markSeen(params.runId); return { ok: true };
      case 'automation/create': {
        only('task');
        // Validate and inspect the authoritative native catalog before persistence.
        const task = this.store.createDraft(params.task, new Date(), queued);
        if (task.modelMode !== 'none') await this.checkNativeSelection(task);
        return commit(() => this.store.create(params.task, new Date(), operationId as string | undefined, queued));
      }
      case 'automation/update': {
        only('id', 'patch');
        if (!identifier(params.id) || this.busy.has(params.id)) throw new Error('TASK_BUSY');
        const task = this.store.previewUpdate(params.id, params.patch, new Date(), queued);
        if (task.modelMode !== 'none') await this.checkNativeSelection(task);
        return commit(() => {
          if (this.busy.has(params.id as string)) throw Error('TASK_BUSY');
          return this.store.update(params.id as string, params.patch, new Date(), queued);
        });
      }
      case 'automation/toggle':
        only('id', 'enabled');
        if (!identifier(params.id) || typeof params.enabled !== 'boolean') throw new Error('INVALID_PARAMS');
        return commit(() => this.store.toggle(params.id as string, params.enabled as boolean));
      case 'automation/delete':
        only('id');
        if (!identifier(params.id)) throw new Error('INVALID_PARAMS');
        if (this.busy.has(params.id)) throw new Error('TASK_BUSY');
        return commit(() => { this.store.remove(params.id as string); return { ok: true }; });
      case 'automation/run':
        only('id');
        if (!identifier(params.id)) throw new Error('INVALID_PARAMS');
        return this.launch(params.id, 'manual');
      default: throw new Error('UNKNOWN_METHOD');
    }
  }
}
