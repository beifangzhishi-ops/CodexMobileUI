import { useEffect, useMemo, useState } from 'react';
import { FileText, RefreshCw, Save, X } from 'lucide-react';
import type { HostId } from './types';
import type { NativeProject } from './nativeProtocol';
import type { PathHosts } from './pathHosts';
import { MOBILE_VIEWER, type ViewerDevice } from './viewerDevice';
import { DshSettingsEditor } from './DshSettingsEditor';
import { PluginManager } from './PluginManager';
import { RuntimeManager } from './RuntimeManager';

type Kind = 'globalRules' | 'projectRules' | 'config' | 'plugins' | 'profilePatch';
type Snapshot = {
  kind: Kind;
  filename: 'AGENTS.md' | 'AGENTS.override.md' | 'config.toml' | 'cordis.patch.yml';
  path: string;
  text: string;
  revision: string;
  exists: boolean;
};
type Props = {
  onGlobalRules?: () => void;
  initialBackend?: 'codex'|'dsh';
  dshStatus: Record<HostId,string>;
  codexStatus: Record<HostId,string>;
  dshRequest: (host:HostId,method:string,params?:Record<string,unknown>,timeout?:number)=>Promise<unknown>;
  browserNotifications: { available: boolean; enabled: boolean; error: string; toggle: (enabled: boolean) => Promise<void> };
  pathHosts: PathHosts;
  onSavePathHosts: (hosts: PathHosts) => Promise<void>;
  viewerHost: ViewerDevice;
  nativeViewer: boolean;
  onViewerHost: (host: ViewerDevice) => void;
  hosts: readonly HostId[];
  initialHost: HostId;
  initialProjectId?: string;
  projects: readonly NativeProject[];
  theme: 'light' | 'dark';
  onTheme: (theme: 'light' | 'dark') => void;
  followUpMode: 'steer' | 'queue';
  onFollowUpMode: (mode: 'steer' | 'queue') => void;
  request: (host: HostId, method: string, params: Record<string, unknown>, timeout?:number) => Promise<unknown>;
  onClose: () => void;
};
function snapshot(value: unknown): Snapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('INVALID_SNAPSHOT');
  const data = value as Partial<Snapshot>;
  if (!['config', 'globalRules', 'projectRules','profilePatch'].includes(data.kind ?? '') ||
      !['AGENTS.md','AGENTS.override.md','config.toml','cordis.patch.yml'].includes(data.filename ?? '') ||
      typeof data.path !== 'string' || typeof data.text !== 'string' ||
      typeof data.revision !== 'string' || typeof data.exists !== 'boolean') {
    throw Error('INVALID_SNAPSHOT');
  }
  return data as Snapshot;
}
export function SettingsView({ hosts, initialHost, initialProjectId, projects, theme, onTheme,
  followUpMode, onFollowUpMode, request, onClose, onGlobalRules, initialBackend, dshStatus, codexStatus, dshRequest,
  pathHosts, onSavePathHosts, viewerHost, nativeViewer, onViewerHost, browserNotifications }: Props) {
  const [network, setNetwork] = useState<PathHosts>(() => structuredClone(pathHosts));
  const nativeNotifications = (window as Window & {
    ReactNativeWebView?: { postMessage: (message: string) => void }
  }).ReactNativeWebView;
  const [taskNotifications, setTaskNotifications] = useState(true);
  useEffect(() => {
    if (!nativeNotifications) return;
    const update = (event: Event) => {
      setTaskNotifications((event as CustomEvent<boolean>).detail === true);
    };
    window.addEventListener('codexmobileui:notifications-state', update);
    nativeNotifications.postMessage('codexmobileui:notifications:query');
    return () => window.removeEventListener('codexmobileui:notifications-state', update);
  }, []);
  const [networkBusy, setNetworkBusy] = useState(false);
  const [networkError, setNetworkError] = useState('');
  const networkDirty = JSON.stringify(network) !== JSON.stringify(pathHosts);
  const saveNetwork = async () => {
    if (!networkDirty || networkBusy) return;
    setNetworkBusy(true); setNetworkError('');
    try { await onSavePathHosts(network); }
    catch { setNetworkError('网络位置保存失败，请检查 IP 和共享名称'); }
    finally { setNetworkBusy(false); }
  };
  const [backend,setBackend]=useState<'codex'|'dsh'>(initialBackend??'codex');
  const [dshDirty,setDshDirty]=useState(false);
  const [pluginBusy,setPluginBusy]=useState(false);
  const [host, setHost] = useState<HostId>(initialHost);
  const [kind, setKind] = useState<Kind>(initialProjectId ? 'projectRules' : 'config');
  const dshNative=backend==='dsh'&&kind==='config';
  const pluginMode=kind==='plugins';
  const dshRules=backend==='dsh'&&(kind==='globalRules'||kind==='profilePatch'||kind==='projectRules');
  const patchMode=backend==='dsh'&&kind==='profilePatch';
  const dshOnline=dshStatus[host]==='online';
  const [projectId, setProjectId] = useState(initialProjectId ?? '');
  const [source, setSource] = useState<Snapshot | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const dirty = source !== null && draft !== source.text;
  const selection = useMemo(() => kind === 'projectRules'
    ? { kind, projectId, rootIndex: 0 } : { kind }, [kind, projectId]);
  const fileAllowed = kind !== 'projectRules' || !!projectId &&
    projects.some((project) => project.hostId === host && project.id === projectId && project.agent === backend);
  const askDiscard = () => !pluginBusy && ((!dirty && !networkDirty && !dshDirty) ||
    window.confirm('\u6709\u672a\u4fdd\u5b58\u7684\u8bbe\u7f6e\uff0c\u786e\u5b9a\u653e\u5f03\uff1f'));
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (askDiscard()) onClose();
    };
    const back = () => { if (askDiscard()) onClose(); };
    window.addEventListener('keydown', escape);
    window.addEventListener('codexmobileui:back', back);
    return () => {
      window.removeEventListener('keydown', escape);
      window.removeEventListener('codexmobileui:back', back);
    };
  }, [dirty, networkDirty, dshDirty, pluginBusy, onClose]);
  const changeTarget = (nextHost: HostId, nextKind: Kind, nextProjectId: string) => {
    if (!askDiscard()) return;
    setDshDirty(false);setHost(nextHost); setKind(nextKind); setProjectId(nextProjectId);
    setSource(null); setDraft(''); setError('');
  };

  const refresh = async (discard: boolean) => {
    if (pluginMode || dshNative || (dshRules&&!dshOnline) || !fileAllowed || loading || busy) return;
    if (dirty && !discard && !askDiscard()) return;
    setLoading(true); setError('');
    try {
      const value = snapshot(dshRules?await dshRequest(host,kind==='projectRules'?'projectRulesRead':patchMode?'patchRead':'rulesRead',kind==='projectRules'?{projectId}:{}):await request(host, 'web/hostFile', {
        method: 'workspace/hostFileRead', params: selection,
      }));
      setSource(value); setDraft(value.text);
    } catch {
      setError('无法读取目标电脑上的文件，请检查连接和权限。');
    } finally { setLoading(false); }
  };
  useEffect(() => {
    let active = true;
    if (!fileAllowed || pluginMode || dshNative || (dshRules&&!dshOnline)) {setLoading(false);return;}
    setLoading(true); setError('');
    void (dshRules?dshRequest(host,kind==='projectRules'?'projectRulesRead':patchMode?'patchRead':'rulesRead',kind==='projectRules'?{projectId}:{}):request(host, 'web/hostFile', {
      method: 'workspace/hostFileRead', params: selection,
    })).then((value) => {
      if (!active) return;
      const next = snapshot(value); setSource(next); setDraft(next.text);
    }).catch(() => { if (active) setError('无法读取电脑文件'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [request, dshRequest, host, backend, kind, projectId, fileAllowed, dshRules, dshNative, dshOnline, pluginMode]);

  const save = async () => {
    if (!source || !dirty || loading || busy) return;
    setBusy(true); setError('');
    const text = draft;
    try {
      const next = snapshot(dshRules?await dshRequest(host,kind==='projectRules'?'projectRulesWrite':patchMode?'patchWrite':'rulesWrite',{text,revision:source.revision,...(kind==='projectRules'?{projectId}:{})}):await request(host, 'web/hostFile', {
        method: 'workspace/hostFileWrite', params: {
          ...selection, text, revision: source.revision, filename: source.filename,
        },
      }));
      setSource(next);
      setDraft((current) => current === text ? next.text : current);
    } catch {
      setError('保存未确认或文件已在电脑上改变；请核对内容后刷新。');
    } finally { setBusy(false); }
  };
  return <div className="modal-backdrop settings-backdrop" onMouseDown={(event) => {
    if (event.target === event.currentTarget && askDiscard()) onClose();
  }}>
    <section role="dialog" aria-modal="true" aria-label="设置" className="shared-settings">
      <header><strong>设置</strong>
        <button aria-label="关闭设置" onClick={() => { if (askDiscard()) onClose(); }}><X size={20}/></button>
      </header>
      <label>主题<select value={theme} onChange={(event) =>
        onTheme(event.target.value as 'dark' | 'light')}>
        <option value="dark">深色</option><option value="light">浅色</option>
      </select></label>
      {browserNotifications.available && <>
        <label>浏览器任务完成通知
          <input type="checkbox" checked={browserNotifications.enabled}
            onChange={(event) => void browserNotifications.toggle(event.target.checked)} />
        </label>
        {browserNotifications.error && <p role="status">{browserNotifications.error}</p>}
      </>}
      {nativeNotifications && <label>后台任务完成通知
        <input type="checkbox" aria-label="后台任务完成通知" checked={taskNotifications}
          onChange={(event) => {
            const enabled = event.target.checked;
            setTaskNotifications(enabled);
            nativeNotifications.postMessage('codexmobileui:notifications:' +
              (enabled ? 'enable' : 'disable'));
          }}/>
      </label>}
      {nativeNotifications && <button type="button" className="shared-settings-log-link"
        onClick={() => nativeNotifications.postMessage('codexmobileui:diagnostics:open')}>
        <FileText size={17}/>查看与导出诊断日志
      </button>}
      <label>后续消息处理<select value={followUpMode} onChange={(event) =>
        onFollowUpMode(event.target.value as 'steer' | 'queue')}>
        <option value="steer">引导当前任务</option><option value="queue">排队到下一轮</option>
      </select></label>
      <hr/>
      <RuntimeManager hosts={hosts}/>
      <hr/>
      <strong className="shared-settings-heading">电脑文件路径映射</strong>
      <p>每台电脑的共享名对应 C 盘。发送绝对路径时会逐台确认文件位置。</p>
      {hosts.map((id) => <div key={id} className="path-host-settings">
        <strong>{id}</strong>
        <label>IP 地址<input aria-label={id + ' IP'} value={network[id]?.ip ?? ''}
          onChange={(event) => setNetwork((old) => ({
            ...old, [id]: { share: old[id]?.share ?? '', ip: event.target.value.trim() },
          }))}/></label>
        <label>共享名<input aria-label={id + ' 共享名'} value={network[id]?.share ?? ''}
          onChange={(event) => setNetwork((old) => ({
            ...old, [id]: { ip: old[id]?.ip ?? '', share: event.target.value.trim() },
          }))}/></label>
      </div>)}
      <label>当前设备
        <select value={viewerHost} disabled={nativeViewer} onChange={(event) =>
          onViewerHost(event.target.value)}>
          {(hosts.includes('6v') ? hosts : ['6v', ...hosts]).map((id) =>
            <option key={id} value={id}>{id}{id === '6v' ? '（主服务器）' : ''}</option>)}
          <option value={MOBILE_VIEWER}>手机 App</option>
        </select>
      </label>
      <small>{nativeViewer ? '手机 App 使用系统保存' : '仅保存在当前浏览器，手机 App 模式使用文件下载'}</small>
      {networkError && <p role="alert">{networkError}</p>}
      <button type="button" disabled={!networkDirty || networkBusy}
        onClick={() => { void saveNetwork(); }}>
        <Save size={16}/>{networkBusy ? '保存中' : '保存文件网络位置'}
      </button>
      <hr/>
      <strong className="shared-settings-heading">电脑上的规则与配置</strong>
      {onGlobalRules&&<button onClick={()=>{if(askDiscard())onGlobalRules();}}>全局规则（按 Agent 自动同步）</button>}
      <label>电脑<select value={host} disabled={loading || busy || pluginBusy}
        onChange={(event) => changeTarget(event.target.value as HostId, kind, '')}>
        {hosts.map((id) => <option key={id} value={id}>{id}</option>)}
      </select></label>
      <label>Agent<select value={backend} disabled={busy||loading||pluginBusy} onChange={e=>{if(!askDiscard())return;const value=e.target.value as 'codex'|'dsh';setBackend(value);setProjectId('');if(value==='codex'&&kind==='profilePatch')setKind('config');setDshDirty(false);setSource(null);setDraft('');setError('');}}><option value="codex">Codex</option><option value="dsh">DSH</option></select></label>
      <label>文件<select value={kind} disabled={loading || busy || pluginBusy}
        onChange={(event) => changeTarget(host, event.target.value as Kind, projectId)}>
        {!onGlobalRules&&<option value="globalRules">全局 AGENTS.md</option>}
        <option value="plugins">插件管理</option>
        <option value="config">{backend==='dsh'?'DSH Settings':'config.toml'}</option>
        {backend==='dsh'&&<option value="profilePatch">cordis.patch.yml (YAML)</option>}
        <option value="projectRules">项目 AGENTS.md</option>
      </select></label>
      {kind === 'projectRules' && <label>项目<select value={projectId} disabled={loading || busy || pluginBusy}
        onChange={(event) => changeTarget(host, kind, event.target.value)}>
        <option value="">选择项目</option>
        {projects.filter((project) => project.hostId === host && project.agent === backend).map((project) =>
          <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>}
      {pluginMode?<PluginManager key={backend+':'+host} backend={backend} host={host} online={backend==='dsh'?dshOnline:codexStatus[host]==='online'} request={request} dshRequest={dshRequest} onBusy={setPluginBusy}/>:dshNative?<DshSettingsEditor key={host} host={host} online={dshOnline} request={dshRequest} onDirty={setDshDirty}/>:<>
      <div className="shared-settings-path" title={source?.path ?? ''}>
        {source ? source.path + (source.exists ? '' : '（尚未创建）') : '等待读取电脑文件'}
      </div>
      {patchMode&&<p role="status">高级 YAML 配置由 DSH 原生内核加载，请勿在此写入登录凭据。保存后需核对内核状态。</p>}
      <textarea aria-label="电脑文件内容" value={draft} disabled={!source || loading || busy}
        onChange={(event) => setDraft(event.target.value)} spellCheck={false} rows={11}/>
      {error && <p role="alert">{error}</p>}
      <footer>
        <span>{loading ? '读取中…' : busy ? '保存中…' : dirty ? '未保存' : source ? '已同步' : '未连接'}</span>
        <button disabled={!source || loading || busy} onClick={() => { void refresh(false); }}>
          <RefreshCw size={16}/>刷新
        </button>
        <button disabled={!source || !dirty || loading || busy} onClick={() => { void save(); }}>
          <Save size={16}/>保存
        </button>
      </footer></>}
    </section>
  </div>;
}
