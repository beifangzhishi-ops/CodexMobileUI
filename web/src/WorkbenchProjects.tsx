import { useEffect, useRef, useState } from 'react';
import { X, Plus, Trash2, ArrowUp, ArrowDown, Save, RefreshCw, Check, ChevronDown } from 'lucide-react';
import { projectAgents, type NativeProject } from './nativeProtocol';
import { isDshSession, type AgentBackend } from './dshProtocol';
import { PROJECT_THREAD_PREVIEW_LIMIT, nextProjectThreadLimit } from './projectThreadVisibility';
import { displayedProjectName, validProjectName } from './ProjectCreateDialog';

export type Member={hostId:string;projectId:string;backends:AgentBackend[]};
export type WorkbenchProject={id:string;name:string;members:Member[];defaultTarget:string|null};
type Rule={state:string;text:string;stamp:string;offline?:{hostId:string;projectId?:string;backend?:string;reason?:string}[];files?:{target:{hostId:string;projectId?:string;backend?:string};text:string;path:string}[]};
export type WorkbenchSnapshot={revision:number;projects:WorkbenchProject[];rules:Record<string,Rule>};
export const targetKey=(m:Member,b:AgentBackend)=>agentProjectKey(m.hostId,m.projectId,b);
export const belongs=(p:WorkbenchProject,host:string,project:string|null,b:AgentBackend)=>p.members.some(m=>m.hostId===host&&m.projectId===project&&m.backends.includes(b));
// Native directory records are shared by the two Harnesses. Membership is not.
export const agentProjectKey=(hostId:string,projectId:string,backend:AgentBackend)=>JSON.stringify([hostId,projectId,backend]);
const harnessLabel=(backend:AgentBackend)=>backend==='dsh'?'DSH':'Codex';
type ActivityRow={id:string;hostId:string;project:string|null;updatedAt:number};
export type ProjectActivity=ReadonlyMap<string,number>;
const noActivity:ProjectActivity=new Map();
export function projectActivity(conversations:readonly ActivityRow[]):ProjectActivity{
  const latest=new Map<string,number>();
  for(const item of conversations){
    if(!item.project||!Number.isFinite(item.updatedAt))continue;
    const key=agentProjectKey(item.hostId,item.project,isDshSession(item.id)?'dsh':'codex');
    latest.set(key,Math.max(latest.get(key)??0,item.updatedAt));
  }
  return latest;
}
function recentFirst<T extends {key:string}>(items:T[],activity:ProjectActivity):T[]{
  return items.sort((a,b)=>(activity.get(b.key)??0)-(activity.get(a.key)??0));
}
export function availableAgentProjects(projects:NativeProject[],groups:WorkbenchProject[],activity:ProjectActivity=noActivity){
  const occupied=new Set(groups.flatMap(p=>p.members.flatMap(m=>m.backends.map(b=>targetKey(m,b)))));
  return recentFirst(projects.flatMap(project=>projectAgents(project).map(backend=>({
    project,backend,key:agentProjectKey(project.hostId,project.id,backend),
  }))).filter(item=>!occupied.has(item.key)),activity);
}
type AgentChoice=ReturnType<typeof availableAgentProjects>[number];
const choiceLabel=({project,backend}:AgentChoice)=>project.hostId+' · '+harnessLabel(backend)+' · '+project.name;
function AgentProjectPicker({choices,value,onChange,disabled,label}:{choices:AgentChoice[];value:string;onChange:(key:string)=>void;disabled:boolean;label:string}){
  const [open,setOpen]=useState(false);
  const [limit,setLimit]=useState(PROJECT_THREAD_PREVIEW_LIMIT);
  const selected=choices.find(p=>p.key===value);
  return <div className="workbench-picker">
    <div className="workbench-picker-header"><span>{label}</span>
      <button type="button" className="workbench-picker-toggle" aria-label={label} aria-expanded={open&&!disabled} disabled={disabled||!choices.length}
        title={selected?choiceLabel(selected):'选择项目'} onClick={()=>{setOpen(v=>!v);setLimit(PROJECT_THREAD_PREVIEW_LIMIT);}}>
        <span>{selected?choiceLabel(selected):'选择项目'}</span><ChevronDown size={15}/>
      </button></div>
    {open&&!disabled&&<div className="workbench-picker-list">
      {choices.slice(0,limit).map(choice=><button type="button" className="workbench-picker-option" key={choice.key} data-project-key={choice.key}
        aria-pressed={choice.key===value} title={choiceLabel(choice)} onClick={()=>{onChange(choice.key);setOpen(false);}}>
        <span>{choiceLabel(choice)}</span>{choice.key===value&&<Check size={14}/>}
      </button>)}
      {choices.length>limit&&<button type="button" className="workbench-picker-more project-thread-toggle" onClick={()=>setLimit(n=>nextProjectThreadLimit(n,choices.length))}>加载更多（{choices.length-limit}）</button>}
    </div>}
  </div>;
}
export async function workbenchRequest(body?:Record<string,unknown>):Promise<WorkbenchSnapshot>{
  const res=await fetch('/api/workbench',body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store'}:{cache:'no-store'});
  if(!res.ok)throw Error('WORKBENCH_UNAVAILABLE');
  const value=await res.json();
  if(value.error||!value.result||!Array.isArray(value.result.projects))throw Error(value.error??'WORKBENCH_UNAVAILABLE');
  return value.result;
}
export function useWorkbench(){
  const [data,setData]=useState<WorkbenchSnapshot>({revision:0,projects:[],rules:{}});
  const [loaded,setLoaded]=useState(false);
  useEffect(()=>{
    let active=true;
    const poll=async()=>{try{const next=await workbenchRequest();if(active){setData(old=>next.revision>=old.revision?next:old);setLoaded(true);}}catch{}};
    void poll();const timer=setInterval(poll,5000);
    return()=>{active=false;clearInterval(timer);};
  },[]);
  const mutate=async(body:Record<string,unknown>)=>{
    const next=await workbenchRequest({...body,revision:data.revision});
    setData(old=>next.revision>=old.revision?next:old);return next;
  };
  return {data,loaded,mutate};
}
type Mutation=(body:Record<string,unknown>)=>Promise<WorkbenchSnapshot>;
export function WorkbenchCreateDialog({projects,snapshot,loaded,mutate,onCreated,onClose,activity=noActivity}:{
  projects:NativeProject[];snapshot:WorkbenchSnapshot;loaded:boolean;activity?:ProjectActivity;
  mutate:Mutation;onCreated:(id:string)=>void;onClose:()=>void;
}){
  const [selection,setSelection]=useState('');
  const [override,setOverride]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const id=useRef<string|null>(null);
  const inFlight=useRef(false);
  const available=availableAgentProjects(projects,snapshot.projects,activity);
  const selected=available.find(p=>p.key===selection);
  const name=displayedProjectName(selected?.project.name??'',override);
  const canCreate=loaded&&!!selected&&validProjectName(name)&&!busy;
  async function create(){
    if(!canCreate||!selected||inFlight.current)return;
    inFlight.current=true;setBusy(true);setError('');
    const projectId=id.current??(id.current='wb-'+crypto.randomUUID());
    const member:Member={hostId:selected.project.hostId,projectId:selected.project.id,backends:[selected.backend]};
    try{
      await mutate({action:'put',project:{id:projectId,name:name.trim(),members:[member],defaultTarget:targetKey(member,selected.backend)}});
      onCreated(projectId);
    }catch(e){setError(String(e));}
    finally{inFlight.current=false;setBusy(false);}
  }
  return <div className="modal-backdrop settings-backdrop"><section className="shared-settings workbench-create" role="dialog" aria-modal="true" aria-label="创建工作台项目">
    <header><strong>创建工作台项目</strong><button aria-label="关闭" disabled={busy} onClick={onClose}><X size={20}/></button></header>
    <AgentProjectPicker choices={available} value={selection} disabled={!loaded||busy} label="已有 Agent 项目"
      onChange={key=>{setSelection(key);setOverride(old=>old===''?null:old);setError('');}}/>
    {!loaded?<p role="status">正在读取项目关联…</p>:!available.length?<p role="status">没有可关联的已有项目，请先创建原生项目或解除已有的关联。</p>:null}
    {selected?.project.roots[0]&&<div className="shared-settings-path" title={selected.project.roots[0]}>{selected.project.roots[0]}</div>}
    <label>项目名称<input aria-label="项目名称" value={selected?name:''} disabled={busy||!selected} placeholder="选择项目后自动填充"
      aria-invalid={!!selected&&!validProjectName(name)} onChange={e=>setOverride(e.target.value)} onBlur={()=>setOverride(old=>old===''?null:old)}
      onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)void create();}}/></label>
    {selected&&name!==selected.project.name&&<button disabled={busy} onClick={()=>setOverride(null)}>恢复原项目名称</button>}
    {error&&<p role="alert">{error}</p>}
    <footer><button disabled={busy} onClick={onClose}>取消</button><button disabled={!canCreate} onClick={()=>void create()}><Check size={16}/>{busy?'创建中…':'创建'}</button></footer>
  </section></div>;
}
const labels:Record<string,string>={synced:'已同步',pending:'待同步',offline:'等待连接',conflict:'需要合并',duplicate:'规则文件被多个项目关联'};
export function RuleEditor({ruleKey,snapshot,mutate}:{ruleKey:string;snapshot:WorkbenchSnapshot;mutate:Mutation}){
  const rule=snapshot.rules[ruleKey];
  const [edit,setEdit]=useState<{text:string;stamp:string}|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  useEffect(()=>{setEdit(null);setError('');},[ruleKey]);
  const canEdit=!!rule&&['synced','conflict'].includes(rule.state)&&!!rule.files?.length;
  const text=edit?.text??rule?.text??'';
  const save=async()=>{
    if(!edit||!canEdit||busy)return;
    setBusy(true);setError('');
    try{await mutate({action:'resolve',key:ruleKey,text:edit.text,stamp:edit.stamp});setEdit(null);}
    catch(e){setError(String(e));}finally{setBusy(false);}
  };
  return <div className="workbench-rule">
    <div className="workbench-rule-header"><strong>AGENTS.md</strong><small>{labels[rule?.state??'']??'正在读取'} · {rule?.files?.length??0} 份物理文件</small></div>
    {rule?.offline?.map((o,i)=><p key={i} role="status">{o.hostId} · {o.backend??o.projectId} · {o.reason==='RULES_PROJECT_OVERRIDE'?'\u539f\u751f AGENTS.override.md \u4e0e\u5171\u4eab AGENTS.md \u4e0d\u4e00\u81f4': '\u6682\u4e0d\u53ef\u8bfb\u53d6'}</p>)}
    {rule?.state==='duplicate'&&<p role="status">此规则文件被不同工作台项目共用，已暂停自动同步。请调整项目关联，避免互相覆盖。</p>}
    {rule?.state==='conflict'&&<p>不同版本未能自动合并，请查看每份文件后编辑合并结果。</p>}
    {rule?.files?.map(f=><details key={f.target.hostId+':'+f.path}><summary>{f.target.hostId} · {f.path}</summary><pre>{f.text}</pre>
      {rule.state==='conflict'&&<button onClick={()=>setEdit({text:f.text,stamp:rule.stamp})}>以此版本开始合并</button>}</details>)}
    <textarea aria-label="AGENTS.md" value={text} disabled={!canEdit||busy} onChange={e=>setEdit({text:e.target.value,stamp:edit?.stamp??rule.stamp})} spellCheck={false}/>
    {edit&&edit.stamp!==rule?.stamp&&<p role="alert">规则已更新，请核对后重新编辑。</p>}
    {error&&<p role="alert">{error}</p>}
    <footer><button disabled={!edit||busy} onClick={()=>setEdit(null)}><RefreshCw size={16}/>重置</button><button disabled={!edit||!canEdit||busy||edit.stamp!==rule?.stamp} onClick={()=>void save()}><Save size={16}/>保存并同步</button></footer>
  </div>;
}
export function WorkbenchSettings({project,snapshot,projects,mutate,onClose,onCreateNative,onAssociationSaved,activity=noActivity}:{project:WorkbenchProject;snapshot:WorkbenchSnapshot;projects:NativeProject[];mutate:Mutation;onClose:()=>void;onCreateNative:(backend:AgentBackend)=>void;onAssociationSaved:()=>void;activity?:ProjectActivity}){
  const [draft,setDraft]=useState(project);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [selection,setSelection]=useState('');
  const [memberLimit,setMemberLimit]=useState(PROJECT_THREAD_PREVIEW_LIMIT);
  const base=useRef(project);
  const dirty=JSON.stringify(draft)!==JSON.stringify(base.current);
  const stale=JSON.stringify(project)!==JSON.stringify(base.current);
  useEffect(()=>{
    if(!dirty&&stale){base.current=project;setDraft(project);}
  },[project,dirty,stale]);
  const available=availableAgentProjects(projects,[...snapshot.projects.filter(p=>p.id!==project.id),draft],activity);
  const members=recentFirst(draft.members.flatMap(m=>m.backends.map(b=>({m,b,key:targetKey(m,b)}))),activity);
  const selected=available.find(p=>p.key===selection);
  const close=()=>{if(!dirty||window.confirm('放弃未保存的修改？'))onClose();};
  const save=async(body:Record<string,unknown>,closeAfter=false)=>{
    setBusy(true);setError('');
    try{
      const previousKeys=new Set(base.current.members.flatMap(m=>m.backends.map(b=>targetKey(m,b))));
      const next=await mutate(body);
      const saved=next.projects.find(p=>p.id===project.id);
      if(saved){
        const associated=body.action==='put'&&saved.members.some(m=>m.backends.some(b=>!previousKeys.has(targetKey(m,b))));
        base.current=saved;setDraft(saved);
        if(associated)onAssociationSaved();
      }
      if(closeAfter)onClose();
    }
    catch(e){setError(String(e));}finally{setBusy(false);}
  };
  const add=()=>{
    if(!selected)return;
    const {project:p,backend}=selected;
    setDraft(old=>({...old,members:old.members.some(m=>m.hostId===p.hostId&&m.projectId===p.id)?
      old.members.map(m=>m.hostId===p.hostId&&m.projectId===p.id?{...m,backends:[...new Set([...m.backends,backend])]}:m):
      [...old.members,{hostId:p.hostId,projectId:p.id,backends:[backend]}]}));
    setSelection('');
  };
  return <div className="modal-backdrop settings-backdrop"><section className="shared-settings" role="dialog" aria-modal="true">
    <header><strong>工作台项目设置</strong><button onClick={close}><X size={20}/></button></header>
    <label>项目名称<input value={draft.name} maxLength={80} onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
    <hr/><strong>Agent 项目</strong>
    <div className="workbench-member-list">
      {members.slice(0,memberLimit).map(({m,b,key})=>{
        const name=projects.find(p=>p.id===m.projectId&&p.hostId===m.hostId)?.name??m.projectId;
        const label=m.hostId+' · '+harnessLabel(b)+' · '+name;
        return <div className="workbench-member" key={key} data-project-key={key}>
          <span title={label}>{label}</span>
          <button title="解除关联" aria-label={'解除关联 '+label} disabled={busy} onClick={()=>setDraft({...draft,members:draft.members.map(x=>x===m?{...x,backends:x.backends.filter(y=>y!==b)}:x).filter(x=>x.backends.length)})}><Trash2 size={15}/></button>
        </div>;
      })}
      {members.length>memberLimit&&<button type="button" className="workbench-member-more project-thread-toggle" onClick={()=>setMemberLimit(n=>nextProjectThreadLimit(n,members.length))}>加载更多（{members.length-memberLimit}）</button>}
    </div>
    <AgentProjectPicker choices={available} value={selection} disabled={busy} label="关联已有 Agent 项目" onChange={setSelection}/>
    <div className="workbench-actions"><button className="workbench-add-member" disabled={!selected||busy} onClick={add}><Plus size={16}/>关联</button></div>
    <div className="workbench-actions"><button disabled={dirty||busy} onClick={()=>onCreateNative('codex')}><Plus size={16}/>新建 Codex 项目</button><button disabled={dirty||busy} onClick={()=>onCreateNative('dsh')}><Plus size={16}/>新建 DSH 项目</button></div>
    <label>无使用记录时的默认执行项目<select value={draft.defaultTarget??''} onChange={e=>setDraft({...draft,defaultTarget:e.target.value||null})}><option value="">首个关联项目</option>{draft.members.flatMap(m=>m.backends.map(b=><option key={targetKey(m,b)} value={targetKey(m,b)}>{m.hostId} · {b} · {projects.find(p=>p.id===m.projectId&&p.hostId===m.hostId)?.name??m.projectId}</option>))}</select></label>
    {dirty&&stale&&<p role="alert">\u9879\u76ee\u5df2\u7531\u5176\u4ed6\u5ba2\u6237\u7aef\u4fee\u6539\uff0c\u8bf7\u91cd\u65b0\u6253\u5f00\u8bbe\u7f6e\u3002</p>}
    <footer><button disabled={busy||dirty} onClick={()=>void save({action:'move',id:project.id,direction:-1})}><ArrowUp size={16}/></button><button disabled={busy||dirty} onClick={()=>void save({action:'move',id:project.id,direction:1})}><ArrowDown size={16}/></button><button disabled={!dirty||stale||busy||!draft.name.trim()} onClick={()=>void save({action:'put',project:draft})}><Save size={16}/>保存</button></footer>
    <hr/><strong>项目规则</strong>{dirty?<p>请先保存关联关系。</p>:<RuleEditor ruleKey={project.id} snapshot={snapshot} mutate={mutate}/>}
    <button disabled={busy} onClick={()=>{if(window.confirm('只解除关联，保留原生项目和对话。确定删除？'))void save({action:'delete',id:project.id},true);}}><Trash2 size={16}/>删除工作台项目</button>
    {error&&<p role="alert">{error}</p>}
  </section></div>;
}
