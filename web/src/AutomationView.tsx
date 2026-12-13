import { useCallback, useEffect, useRef, useState } from 'react';
import { CalendarClock, Check, ChevronLeft, Clock3, Pause, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { taskName, type Task, type TaskInput, type NamedTaskInput, type TaskRun, type TaskSchedule } from '../../shared/automation';
import type { AgentBackend,Host, HostId } from './types';
import type { NativeProject, NativeModel } from './nativeProtocol';
import { cacheTaskRows, readTaskRows, taskRequest, enqueueTask, projectTasks, usePendingTasks, discardRejectedTask,
  type OwnedTask, type OwnedRun, type HostRows } from './automationSync';

type Props = {
  hosts: readonly Host[];
  initialHost: HostId;
  initialReminder?: { taskId: string; runId: string };
  projects: readonly NativeProject[];
  models: Record<HostId, NativeModel[]>;
  dshModels: Record<HostId, NativeModel[]>;
  dshStatus: Record<HostId, string>;

  onOpenThread: (host: HostId, threadId: string,backend?:AgentBackend) => void;
  onNewChat: () => void;
};

type Mode = 'list' | 'editor' | 'details';
type Tab = 'active' | 'paused' | 'done';
const effortLabels: Record<string, string> = {
  none: '无', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高',
  max: 'Max', ultra: 'Ultra',
};
const modelValue = (model: NativeModel) => model.model ?? model.id;
const reminderOption = 'reminder:without-model';
const zone = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; }
  catch { return 'UTC'; }
})();
const localDateTime = (iso: string) => {
  const value = new Date(iso);
  const local = new Date(value.getTime() - value.getTimezoneOffset() * 60_000);
  return Number.isFinite(local.getTime()) ? local.toISOString().slice(0, 16) : '';
};
const defaultInput = (projectId: string): NamedTaskInput => ({
  name: '', prompt: '', projectId, schedule: { kind: 'daily', hour: 9, minute: 0 },
  timeZone: zone, conversationMode: 'new', threadId: null,
  model: null, effort: null, permissionMode: 'workspace-write', workspaceMode: 'project',
});
function dataRows<T>(result: unknown): T[] {
  if (!result || typeof result !== 'object' || !('data' in result) ||
      !Array.isArray(result.data)) throw Error('INVALID_AUTOMATION_RESPONSE');
  return result.data as T[];
}
const scheduleLabel = (s: TaskSchedule) => {
  if (s.kind === 'once') return '单次 · ' + new Date(s.at).toLocaleString();
  if (s.kind === 'hourly') return '每小时 ' + String(s.minute).padStart(2, '0') + ' 分';
  if (s.kind === 'rrule') return '自定义 · ' + s.rule;
  const time = String(s.hour).padStart(2, '0') + ':' + String(s.minute).padStart(2, '0');
  if (s.kind === 'daily') return '每天 ' + time;
  if (s.kind === 'weekdays') return '工作日 ' + time;
  if (s.kind === 'weekly') return '每周 ' + s.days.join('、') + ' · ' + time;
  return time;
};

export function AutomationView({ hosts, initialHost, initialReminder, projects, models, dshModels,dshStatus,
  onOpenThread, onNewChat }: Props) {
  const [host, setHost] = useState<HostId>(initialHost);
  const [mode, setMode] = useState<Mode>('list');
  const [tab, setTab] = useState<Tab>('active');
  const [rows, setRows] = useState<Record<HostId, HostRows>>(readTaskRows);
  const [unavailable, setUnavailable] = useState<HostId[]>([]);
  const refreshVersion = useRef(0);
  const detailsVersion = useRef(0);
  const openedInitial = useRef(false);
  const [runs, setRuns] = useState<TaskRun[]>([]);
  const [openedReminder, setOpenedReminder] = useState<OwnedRun | null>(null);
  const [selected, setSelected] = useState<OwnedTask | null>(null);
  const [draft, setDraft] = useState<NamedTaskInput>(() => defaultInput(''));
  const [clock, setClock] = useState('09:00');
  const [once, setOnce] = useState(() => localDateTime(new Date(Date.now() + 86400000).toISOString()));
  const [weekday, setWeekday] = useState(1);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const refreshPending = useRef<() => void>(() => {});
  const onQueueChange = useCallback(() => refreshPending.current(), []);
  const pending = usePendingTasks(onQueueChange);
  const pendingFor = (task: OwnedTask) => pending.find(p => p.hostId === task.hostId && p.taskId === task.id);
  const syncLabel = (task: OwnedTask) => {
    const item = pendingFor(task);
    if (!item) return '';
    if (item.error) return '同步失败 · ' + (({
      TASK_CONFLICT: '任务在另一设备上发生变化', TASK_NOT_FOUND: '服务器任务已不存在',
      SCHEDULE_IN_PAST: '执行时间已过', PROJECT_NOT_FOUND: '项目不可用',
      MODEL_NOT_FOUND: '模型不可用', EFFORT_NOT_SUPPORTED: '思考强度不可用',
      INVALID_TASK: '任务内容不符合要求', INVALID_SCHEDULE: '时间规则无效',
    } as Record<string, string>)[item.error] || item.error);
    return '待同步' + (item.method === 'automation/delete' ? '删除' : item.method === 'automation/toggle' ? (item.task.enabled ? '启用' : '暂停') : '');
  };
  const online = !unavailable.includes(host);
  const hostName = (id: HostId) => hosts.find((item) => item.id === id)?.displayName ?? id;
  const tasks = projectTasks(Object.values(rows).flatMap(row => row.tasks), pending)
    .sort((a, b) => (a.nextRunAt ?? '\uffff').localeCompare(b.nextRunAt ?? '\uffff') ||
      b.updatedAt.localeCompare(a.updatedAt));
  const inbox = Object.values(rows).flatMap(row => row.inbox)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const ownerLabel = (task: OwnedTask) => [hostName(task.hostId),task.backend==='dsh'?'DSH':'Codex', task.projectId &&
    projects.find((p) => p.hostId === task.hostId && p.id === task.projectId)?.name]
    .filter(Boolean).join(' · ');
  const hostProjects = projects.filter((project) => project.hostId === host && project.agent === (draft.backend??'codex'));
  const hostModels = (draft.backend==='dsh'?dshModels:models)[host] ?? [];
  const draftModel = hostModels.find((model) => modelValue(model) === draft.model);
  const selectedModel = (selected?.backend==='dsh'?dshModels:models)[selected?.hostId??host]?.find((model) => modelValue(model) === selected?.model);
  const reminder = draft.modelMode === 'none';
  useEffect(() => {
    if (mode !== 'details' || !selected || pending.some(item => item.hostId === selected.hostId && item.taskId === selected.id)) return;
    const confirmed = rows[selected.hostId]?.tasks.find(task => task.id === selected.id);
    if (confirmed && confirmed.updatedAt !== selected.updatedAt) setSelected(confirmed);
  }, [mode, selected, pending, rows]);
  const call = taskRequest;

  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current;
    setLoading(true);
    const targets = new Set(['6v', ...hosts.map(({ id }) => id)]);
    const results = await Promise.all([...targets].map(async (id) => {

      try {
        const [tasksData, inboxData] = await Promise.all([
          call(id, 'automation/list'), call(id, 'automation/inbox'),
        ]);
        const value = {
          tasks: dataRows<Task>(tasksData).map((task) => ({ ...task, hostId: id })),
          inbox: dataRows<TaskRun>(inboxData).map((run) => ({ ...run, hostId: id })),
        };
        if (version === refreshVersion.current) {
          cacheTaskRows(id, value);
          setRows(previous => ({ ...previous, [id]: value }));
          setUnavailable(previous => previous.filter(host => host !== id));
        }
        return { id, rows: value };
      } catch { return { id, rows: null }; }
    }));
    if (version !== refreshVersion.current) return;

    setRows((previous) => {
      const next: Record<HostId, HostRows> = { ...previous };
      for (const result of results) {
        const value = result.rows ?? previous[result.id];
        if (value) next[result.id] = value;
      }
      return next;
    });
    setUnavailable(results.filter((result) => !result.rows).map(({ id }) => id));
    setLoading(false);
  }, [hosts]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 30_000);
    return () => { ++refreshVersion.current; window.clearInterval(timer); };
  }, [refresh]);

  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  refreshPending.current = () => {
    setRows(previous => ({ ...previous, ...readTaskRows() }));
    void refresh();
  };
  const reminderOnline = !unavailable.includes(initialHost);
  useEffect(() => {
    if (!initialReminder || !reminderOnline || openedInitial.current) return;
    let current = true;
    void call(initialHost, 'automation/runs', { taskId: initialReminder.taskId }).then((data) => {
      if (!current) return;
      const run = dataRows<TaskRun>(data).find((item) => item.id === initialReminder.runId);
      if (run?.reminder) {
        openedInitial.current = true;
        setOpenedReminder({ ...run, hostId: initialHost });
        return call(initialHost, 'automation/read', { runId: run.id }).then(() => latestRefresh.current());
      }
      setError('找不到这条提醒记录。');
    }).catch(() => { if (current) setError('无法读取这条提醒。'); });
    return () => { current = false; };
  }, [initialReminder, initialHost, reminderOnline, call]);

  async function mutate(target: HostId, method: string, params: Record<string, unknown>) {
    if (busy) return;
    if (method === 'automation/create' || method === 'automation/update' ||
        method === 'automation/toggle' || method === 'automation/delete') {
      try {
        const prior = method === 'automation/create' ? undefined :
          (selected?.hostId === target && selected.id === params.id ? selected : tasks.find(task => task.hostId === target && task.id === params.id));
        if (method !== 'automation/create' && !prior) throw Error('TASK_NOT_FOUND');
        enqueueTask(target, method, params, prior);
        setError(''); setTab('active'); setMode('list'); setSelected(null);
      } catch { setError('无法在本地保存任务，请检查存储空间或待同步状态。'); }
      return;
    }
    setBusy(true); setError('');
    try {
      await call(target, method, params);
      setMode('list'); setSelected(null);
      await latestRefresh.current();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      setError(message === 'MODEL_NOT_FOUND' ? '所选模型在目标电脑上不可用。' :
        message === 'EFFORT_NOT_SUPPORTED' ? '所选模型不支持此思考强度。' :
        method === 'automation/create' || method === 'automation/run'
        ? '操作结果尚未确认，请先刷新核对，避免重复创建或运行。'
        : '电脑未确认操作结果，请刷新后重试。');
    } finally { setBusy(false); }
  }
  function edit(task?: OwnedTask) {
    ++detailsVersion.current;
    const target = task?.hostId ?? initialHost;
    setHost(target);
    const value = task ?? defaultInput(projects.find((p) => p.hostId === target && p.agent === 'codex')?.id ?? '');
    const s = value.schedule;
    setSelected(task ?? null);
    setDraft({ name: value.name, prompt: value.prompt, projectId: value.projectId,
      schedule: s, timeZone: value.timeZone, conversationMode: value.conversationMode,
      threadId: value.threadId, model: value.model, modelMode: value.modelMode, backend:value.backend??'codex', effort: value.effort,
      permissionMode: value.permissionMode, workspaceMode: value.workspaceMode });
    if ('hour' in s) setClock(String(s.hour).padStart(2, '0') + ':' + String(s.minute).padStart(2, '0'));
    else if (s.kind === 'hourly') setClock('09:' + String(s.minute).padStart(2, '0'));
    if (s.kind === 'once') setOnce(localDateTime(s.at));
    if (s.kind === 'weekly') setWeekday(s.days[0] ?? 1);
    setError(''); setMode('editor');
  }
  async function details(task: OwnedTask) {
    const version = ++detailsVersion.current;
    setHost(task.hostId);
    setSelected(task); setMode('details'); setRuns([]); setError('');
    if (pendingFor(task)) return;
    try {
      const result = dataRows<TaskRun>(await call(task.hostId, 'automation/runs', { taskId: task.id }));
      if (version === detailsVersion.current) setRuns(result);
    } catch { if (version === detailsVersion.current) setError('无法读取执行历史'); }
  }
  const saveHost = selected?.hostId ?? (reminder ? '6v' : host);
  const save = () => {
    if (!draft.prompt.trim() ||
        (!reminder && !hostProjects.some((project) => project.id === draft.projectId))) {
      setError(reminder ? '请填写提醒内容。' :
        '请填写指令，并选择当前电脑上的项目。'); return;
    }
    let schedule: TaskSchedule = draft.schedule;
    const [hour, minute] = clock.split(':').map(Number);
    if (draft.schedule.kind === 'once') {
      const timestamp = new Date(once);
      if (!Number.isFinite(timestamp.getTime()) || timestamp.getTime() <= Date.now()) {
        setError('请选择未来的执行时间'); return;
      }
      schedule = draft.schedule.at && once === localDateTime(draft.schedule.at)
        ? draft.schedule : { kind: 'once', at: timestamp.toISOString() };
    } else if (draft.schedule.kind === 'hourly') {
      schedule = { kind: 'hourly', minute };
    } else if (draft.schedule.kind === 'daily' || draft.schedule.kind === 'weekdays') {
      schedule = { kind: draft.schedule.kind, hour, minute };
    } else if (draft.schedule.kind === 'weekly') {
      schedule = { kind: 'weekly', hour, minute,
        days: weekday === draft.schedule.days[0] ? draft.schedule.days : [weekday] };
    }
    const task: TaskInput = { ...draft, name: taskName(draft.name, draft.prompt), schedule, modelMode: 'default',
      prompt: draft.prompt.trim(), ...(reminder && {
        modelMode: 'none', backend:'codex', projectId: '', prompt: draft.prompt, threadId: null, model: null, effort: null,
        conversationMode: 'new', permissionMode: 'read-only', workspaceMode: 'project',
      }) };
    void mutate(saveHost, selected ? 'automation/update' : 'automation/create',
      selected ? { id: selected.id, patch: task } : { task });
  };
  const shown = tasks.filter((task) => pendingFor(task) ? tab === 'active' : tab === 'done' ? task.completed :
    tab === 'paused' ? !task.enabled && !task.completed : task.enabled && !task.completed);

  return <div className="automations-view">
    <div className="automations-toolbar">
      <strong><CalendarClock size={20}/>定时任务</strong>
      <button title="刷新" aria-label="刷新任务" disabled={loading} onClick={() => { void refresh(); }}>
        <RefreshCw size={18}/></button>
      <button className="automations-create" onClick={() => { setOpenedReminder(null); edit(); }}>
        <Plus size={17}/>新建
      </button>
    </div>
    {unavailable.length > 0 && mode === 'list' && <p role="status" className="automations-error">部分机器的任务暂时无法刷新：{unavailable.map(hostName).join('、')}（如有缓存则继续显示）</p>}
    {error && <p role="alert" className="automations-error">{error}</p>}
    {openedReminder?.reminder && <div className="automations-details">
      <button className="automations-back" onClick={() => setOpenedReminder(null)}>
        <ChevronLeft size={18}/>关闭提醒
      </button>
      <h2>{openedReminder.reminder.title}</h2>
      <p className="automations-prompt">{openedReminder.reminder.text}</p>
      <p>触发时间 {new Date(openedReminder.startedAt).toLocaleString()}</p>
      {openedReminder.reminder.scheduledAt && <p>
        原定时间 {new Date(openedReminder.reminder.scheduledAt).toLocaleString()}
      </p>}
    </div>}
    {mode === 'list' && <>
      {inbox.length > 0 && <div className="automations-inbox">
        {inbox.length} 条任务消息待查看
        {inbox.map((run) => <button key={JSON.stringify([run.hostId, run.id])} onClick={() => {
          if (run.reminder) setOpenedReminder(run);
          void call(run.hostId, 'automation/read', { runId: run.id }).then(refresh)
            .catch(() => setError('无法标记为已读。'));
          if (run.threadId) onOpenThread(run.hostId,run.threadId,tasks.find(t=>t.hostId===run.hostId&&t.id===run.taskId)?.backend);
        }}>{run.reminder?.title ?? [tasks.find((task) => task.hostId === run.hostId && task.id === run.taskId)?.name ?? run.state, hostName(run.hostId)].join(' · ')} · {new Date(run.startedAt).toLocaleString()}</button>)}
      </div>}
      <div className="automations-tabs">
        {(['active', 'paused', 'done'] as const).map((item) => <button key={item}
          aria-pressed={tab === item} onClick={() => setTab(item)}>
          {item === 'active' ? '运行中' : item === 'paused' ? '已暂停' : '已完成'}
        </button>)}
      </div>
      {shown.length === 0 && <p className="automations-empty">{loading ? '正在加载…' : '这里还没有任务'}</p>}
      <div className="automations-list">{shown.map((task) => <article key={JSON.stringify([task.hostId, task.id])}>
        <button className="automations-task" onClick={() => { void details(task); }}>
          <strong>{task.name}</strong>
          {pendingFor(task) && <span role="status">{syncLabel(task)}</span>}
          <span>{scheduleLabel(task.schedule)} · {task.modelMode === 'none' ? '仅提醒' :
            ownerLabel(task)}</span>
          <span>{task.nextRunAt ? '下次：' + new Date(task.nextRunAt).toLocaleString() : '暂无下次执行时间'}</span>
        </button>
        <button aria-label={task.enabled ? '暂停任务' : '启用任务'} disabled={busy || !!pendingFor(task)}
          onClick={() => { void mutate(task.hostId, 'automation/toggle', { id: task.id, enabled: !task.enabled }); }}>
          {task.enabled ? <Pause size={17}/> : <Play size={17}/>}</button>
      </article>)}</div>
    </>}
    {mode === 'editor' && <div className="automations-editor">
      <button className="automations-back" onClick={() => { ++detailsVersion.current; setMode('list'); }}><ChevronLeft size={18}/>返回列表</button>
      <label>任务名称（选填）<input value={draft.name} maxLength={80} disabled={busy}
        placeholder="留空则取内容前六个字"
        onChange={(event) => setDraft((old) => ({ ...old, name: event.target.value }))}/></label>
      {!reminder && <label>运行机器<select value={host} disabled={busy || !!selected}
        onChange={(event) => {
          const target = event.target.value as HostId;
          setHost(target);
          setDraft((old) => ({ ...old, projectId: projects.find((p) => p.hostId === target && p.agent === (old.backend??'codex'))?.id ?? '',
            model: null, effort: null, threadId: null }));
        }}>
        {hosts.map(({ id, displayName }) => <option key={id} value={id}>{displayName}</option>)}
      </select></label>}
      {!reminder&&<label>Agent<select value={draft.backend??'codex'} disabled={busy||!!draft.threadId} onChange={e=>{const backend=e.target.value as 'codex'|'dsh';setDraft(old=>({...old,backend,projectId:projects.find(p=>p.hostId===host&&p.agent===backend)?.id??'',model:null,effort:null,threadId:null}));}}><option value="codex">Codex</option><option value="dsh">DSH</option></select></label>}
      {draft.backend==='dsh'&&!reminder&&dshStatus[host]!=='online'&&<p role="status">DSH 尚未连接</p>}
      <label>模型<select value={reminder ? reminderOption : draft.model ?? ''} disabled={busy} onChange={(event) => {
        const value = event.target.value;
        setDraft((old) => ({ ...old, modelMode: value === reminderOption ? 'none' : 'default',
          ...(value===reminderOption?{backend:'codex' as const}:{}),
          model: value === reminderOption ? null : value || null, effort: null }));
      }}>
        <option value="">默认模型</option>
        <option value={reminderOption}>不使用模型（仅提醒）</option>
        {draft.model && !draftModel && <option value={draft.model}>{draft.model}（不可用）</option>}
        {hostModels.map((model) => <option key={model.id} value={modelValue(model)}>{model.name}</option>)}
      </select></label>
      <label>{reminder ? '提醒内容' : '执行指令'}<textarea value={draft.prompt} maxLength={12000} rows={5} disabled={busy}
        onChange={(event) => setDraft((old) => ({ ...old, prompt: event.target.value }))}/></label>
      {!reminder && <label>所属项目<select value={draft.projectId} disabled={busy || !!draft.threadId}
        onChange={(event) => setDraft((old) => ({ ...old, projectId: event.target.value }))}>
        <option value="">请选择</option>
        {hostProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>}
      <label>重复规则<select value={draft.schedule.kind} disabled={busy}
        onChange={(event) => {
          const kind = event.target.value as TaskSchedule['kind'];
          if (kind === 'rrule') return;
          const schedule: TaskSchedule = kind === 'once' ? { kind, at: new Date(Date.now() + 86400000).toISOString() } :
            kind === 'hourly' ? { kind, minute: 0 } :
            kind === 'weekly' ? { kind, hour: 9, minute: 0, days: [1] } :
            { kind, hour: 9, minute: 0 };
          setDraft((old) => ({ ...old, schedule }));
        }}>
        <option value="daily">每天</option><option value="weekdays">工作日</option>
        <option value="weekly">每周</option><option value="hourly">每小时</option>
        <option value="once">{reminder ? '仅提醒一次' : '仅执行一次'}</option>
        {draft.schedule.kind === 'rrule' && <option value="rrule">自定义 RRULE</option>}
      </select></label>
      {draft.schedule.kind === 'once' ? <label>{reminder ? '提醒时间' : '执行时间'}<input type="datetime-local" value={once}
        onChange={(event) => setOnce(event.target.value)}/></label> :
        draft.schedule.kind !== 'rrule' && <label>{reminder ? '提醒时间' : '执行时间'}
          <input type="time" value={clock} onChange={(event) => setClock(event.target.value)}/>
        </label>}
      {draft.schedule.kind === 'weekly' && <label>星期<select value={weekday}
        onChange={(event) => setWeekday(Number(event.target.value))}>
        {['日','一','二','三','四','五','六'].map((day, i) =>
          <option key={i} value={i}>周{day}</option>)}
      </select></label>}
      {!reminder && <>
      <label>权限<select value={draft.permissionMode}
        onChange={(event) => setDraft((old) => ({ ...old,
          permissionMode: event.target.value as TaskInput['permissionMode'] }))}>
        <option value="workspace-write">工作区写入</option>
        <option value="read-only">只读</option>
      </select></label>
      <label>工作区<select value={draft.workspaceMode}
        onChange={(event) => setDraft((old) => ({ ...old,
          workspaceMode: event.target.value as TaskInput['workspaceMode'] }))}>
        <option value="project">项目目录</option><option value="worktree">独立工作树</option>
      </select></label>
      <label>思考强度<select value={draft.effort ?? ''} disabled={busy || !draftModel?.efforts.length}
        onChange={(event) => setDraft((old) => ({ ...old, effort: event.target.value || null }))}>
        <option value="">默认</option>
        {draft.effort && !draftModel?.efforts.includes(draft.effort) &&
          <option value={draft.effort}>{effortLabels[draft.effort] ?? draft.effort}（不可用）</option>}
        {draftModel?.efforts.map((effort) =>
          <option key={effort} value={effort}>{effortLabels[effort] ?? effort}</option>)}
      </select></label>
      </>}
      <button className="automations-save" disabled={busy} onClick={save}>
        <Check size={17}/>{busy ? '保存中…' : selected ? '保存任务' : '创建任务'}
      </button>
    </div>}
    {mode === 'details' && selected && <div className="automations-details">
      <button className="automations-back" onClick={() => { ++detailsVersion.current; setMode('list'); }}><ChevronLeft size={18}/>返回列表</button>
      <h2>{selected.name}</h2>
      <p>{scheduleLabel(selected.schedule)} · {selected.timeZone}</p>
      {selected.modelMode === 'none' ? <p>仅提醒</p> : <p>
        模型 {selectedModel?.name ?? selected.model ?? '默认'} · 思考强度 {selected.effort
          ? effortLabels[selected.effort] ?? selected.effort : '默认'}</p>}
      {selected.modelMode !== 'none' && <p>{ownerLabel(selected)}</p>}
      <p className="automations-prompt">{selected.prompt}</p>
      {pendingFor(selected) && <p role="status">{syncLabel(selected)} · 服务器尚未确认</p>}
      {pendingFor(selected)?.error && <button onClick={() => { discardRejectedTask(pendingFor(selected)!); setMode('list'); }}>放弃失败的修改</button>}
      <div className="automations-buttons">
        <button disabled={!!pendingFor(selected)} onClick={() => edit(selected)}>编辑</button>
        <button disabled={busy || !online || !!pendingFor(selected)} onClick={() => { void mutate(selected.hostId, 'automation/run', { id: selected.id }); }}>
          <Play size={16}/>{selected.modelMode === 'none' ? '立即提醒' : '立即运行'}
        </button>
        <button disabled={busy || !!pendingFor(selected)} onClick={() => {
          if (window.confirm(selected.modelMode === 'none' ? '删除此提醒任务？' : '删除任务定义？已生成的聊天会保留。')) {
            void mutate(selected.hostId, 'automation/delete', { id: selected.id });
          }
        }}><Trash2 size={16}/>删除任务</button>
      </div>
      <strong className="automations-history-title"><Clock3 size={17}/>{selected.modelMode === 'none' ? '提醒历史' : '执行历史'}</strong>
      {runs.map((run) => <button key={run.id} className="automations-run"
        onClick={() => {
          if (run.reminder) {
            setOpenedReminder({ ...run, hostId: selected.hostId });
            if (!run.seen) void call(selected.hostId, 'automation/read', { runId: run.id }).then(refresh)
              .catch(() => setError('无法标记为已读。'));
          } else if (run.threadId) onOpenThread(selected.hostId,run.threadId,selected.backend??'codex');
        }}>
        {run.reminder ? '已触发' : run.state} · {new Date(run.startedAt).toLocaleString()}
        {run.reason && <span> · {run.reason}</span>}
      </button>)}
      {runs.length === 0 && <p>{selected.modelMode === 'none' ? '没有提醒记录' : '没有执行记录'}</p>}
    </div>}
    {mode === 'list' && <button className="automations-new-chat" onClick={onNewChat}>返回聊天</button>}
  </div>;
}
