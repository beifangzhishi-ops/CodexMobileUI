import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Download, RefreshCw } from 'lucide-react';
import type { HostId } from './types';

type Engine = 'codex' | 'dsh';
type Status = {
  engine: Engine; selected: string | null; running: string | null;
  available: string | null; updateAvailable: boolean; installing: boolean; error: string | null;
};
type Action = 'status' | 'check' | 'install';
const engines: Engine[] = ['codex', 'dsh'];
const key = (host: HostId, engine: Engine) => host + ':' + engine;
const errors: Record<string, string> = {
  RUNTIME_CHECK_FAILED: '无法查询官方版本，请检查这台电脑的网络。',
  RUNTIME_CHECK_REQUIRED: '请重新检查版本。',
  RUNTIME_SELECTION_CHANGED: '其他操作已更改启动版本，请重新检查。',
  RUNTIME_BUSY: '正在处理另一项安装，请稍后检查。',
  RUNTIME_INSTALL_FAILED: '安装失败，启动版本保持不变。',
  RUNTIME_VERSION_MISMATCH: '内核版本校验失败。',
  RUNTIME_NOT_READY: '安装目录不完整，请在对应电脑上检查。',
};

async function requestRuntime(hostId: HostId, engine: Engine, action: Action): Promise<Status> {
  const response = await fetch('/api/runtime', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostId, engine, action }),
    signal: AbortSignal.timeout(action === 'check' ? 140_000 : 15_000),
  });
  if (!response.ok) throw Error('RUNTIME_UNAVAILABLE');
  const body = await response.json();
  if (body.error || body.result?.engine !== engine) throw Error(body.error ?? 'RUNTIME_UNAVAILABLE');
  return body.result;
}

type Row = { info?: Status; busy?: Action; error?: string };

export function RuntimeManager({ hosts }: { hosts: readonly HostId[] }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Record<string, Row>>({});
  const requests = useRef(new Map<string, Action>());
  const roster = hosts.join(',');
  async function refresh(host: HostId, engine: Engine, action: Action) {
    const id = key(host, engine);
    const pending = requests.current.get(id);
    if (pending && (pending !== 'status' || action === 'status')) return;
    requests.current.set(id, action);
    const update = (value: Row) => setRows(old => ({ ...old, [id]: { ...old[id], ...value } }));
    if (action !== 'status') update({ busy: action, error: undefined });
    try {
      const info = await requestRuntime(host, engine, action);
      if (requests.current.get(id) === action) update({ info, error: info.error ?? undefined, busy: undefined });
    } catch (error) {
      if (requests.current.get(id) === action) update({
        busy: undefined, error: error instanceof Error ? error.message : 'RUNTIME_UNAVAILABLE',
      });
    } finally {
      if (requests.current.get(id) === action) requests.current.delete(id);
    }
  }

  useEffect(() => {
    if (!open) return;
    const sync = () => {
      for (const host of hosts) for (const engine of engines) void refresh(host, engine, 'status');
    };
    sync();
    window.addEventListener('focus', sync);
    return () => window.removeEventListener('focus', sync);
  }, [open, roster]);

  // Poll only running installations. Reopening the panel reattaches to
  // host-owned jobs even after a page reload.
  const installing = Object.keys(rows).filter(id => rows[id].info?.installing).join(',');
  useEffect(() => {
    if (!open || !installing) return;
    const pending = new Set(installing.split(','));
    const timer = window.setInterval(() => {
      for (const host of hosts) for (const engine of engines)
        if (pending.has(key(host, engine))) void refresh(host, engine, 'status');
    }, 3000);
    return () => window.clearInterval(timer);
  }, [open, roster, installing]);

  const checking = Object.values(rows).some(row => row.busy === 'check');
  return <details className="runtime-manager" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>内核管理<ChevronDown size={16}/></summary>
    <div className="runtime-toolbar">
      <p>从官方 npm 安装。下次启动时生效，当前任务继续运行。</p>
      <button type="button" disabled={checking || !hosts.length} onClick={() => {
        for (const host of hosts) for (const engine of engines)
          if (!rows[key(host, engine)]?.info?.installing) void refresh(host, engine, 'check');
      }}><RefreshCw size={14}/>{checking ? '正在检查' : '检查全部更新'}</button>
    </div>
    {hosts.map(host => <section key={host} className="runtime-host" aria-label={host + ' 内核'}>
      <strong>{host}</strong>
      {engines.map(engine => {
        const { info, busy, error } = rows[key(host, engine)] ?? {};
        const name = engine === 'codex' ? 'Codex' : 'DSH';
        const label = host + ' ' + name;
        const pending = info?.running && info.selected && info.running !== info.selected;
        const working = !!busy || info?.installing;
        return <div className="runtime-engine" key={engine}>
          <div className="runtime-actions">
            <strong>{name}</strong>
            <button type="button" disabled={working} aria-label={label + ' 检查更新'}
              onClick={() => void refresh(host, engine, 'check')}>{busy === 'check' ? '检查中…' : '检查'}</button>
            {info?.updateAvailable && <button type="button" className="runtime-install" disabled={working || (!!error && !info.error)}
              aria-label={label + ' 安装更新'} onClick={() => void refresh(host, engine, 'install')}>
              <Download size={14}/>安装更新</button>}
          </div>
          <dl>
            <div><dt>运行中</dt><dd>{info ? info.running ?? '未连接' : '—'}</dd></div>
            <div><dt>下次启动</dt><dd>{info ? info.selected ?? '未安装' : '—'}</dd></div>
            <div><dt>官方最新</dt><dd>{info?.available ?? '未检查'}</dd></div>
          </dl>
          {error ? <p role="alert">{errors[error] ?? '无法确认内核状态，请重新检查。'}</p>
            : <p role="status">{info?.installing || busy === 'install' ? '正在下载并校验…'
              : pending ? '等待下次启动切换版本' : info?.available === info?.selected && info?.selected ? '已是最新版本' : ''}</p>}
        </div>;
      })}
    </section>)}
  </details>;
}
