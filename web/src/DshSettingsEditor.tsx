import { useState, useEffect } from 'react';
import { obj } from './nativeProtocol';
import type { HostId } from './types';
type Scalar = string | number | boolean;
type Field = { path: string[]; value: Scalar };
const fields = (v: unknown, path: string[]=[]): Field[] =>
  typeof v==='string'||typeof v==='number'||typeof v==='boolean' ? [{path,value:v}] :
  Object.entries(obj(v)).flatMap(([k,x])=>path.length<8?fields(x,[...path,k]):[]);
export function DshSettingsEditor({host,online,request,onDirty}:{
  host:HostId; online:boolean; request:(host:HostId,method:string,params?:Record<string,unknown>)=>Promise<unknown>; onDirty:(dirty:boolean)=>void;
}){
  const [rows,setRows]=useState<Record<string,unknown>[]>([]);
  const [ns,setNs]=useState('');
  const [selected,setSelected]=useState('');
  const [draft,setDraft]=useState('');
  const [writable,setWritable]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const row=rows.find(r=>r.ns===ns);
  const secrets=Array.isArray(row?.secrets)?row.secrets.map(obj).map(s=>Array.isArray(s.path)?s.path:[]):[];
  const options=fields(row?.value).filter(f=>f.path.length>0&&!secrets.some(p=>p.every((k,i)=>f.path[i]===k)));
  const field=options.find(f=>JSON.stringify(f.path)===selected);
  const dirty=!!field&&draft!==String(field.value);
  useEffect(()=>{onDirty(dirty);},[dirty,onDirty]);
  useEffect(()=>{
    if(!online)return;
    let alive=true;
    setBusy(true);setRows([]);setNs('');setSelected('');setError('');
    void request(host,'settings').then(value=>{
      if(!alive)return;
      const data=obj(value);
      setRows(Array.isArray(data.namespaces)?data.namespaces.map(obj):[]);
      setWritable(data.writable===true);
    }).catch(()=>{if(alive)setError('读取 DSH 设置失败');}).finally(()=>{if(alive)setBusy(false);});
    return()=>{alive=false;};
  },[host,online,request]);
  const discard=()=>!dirty||window.confirm('放弃尚未保存的设置？');
  async function save(){
    if(!row||!field||!dirty||!writable||busy)return;
    let value:Scalar=draft;
    if(typeof field.value==='number'){value=Number(draft);if(!draft.trim()||!Number.isFinite(value)){setError('请输入有效数字');return;}}
    if(typeof field.value==='boolean')value=draft==='true';
    setBusy(true);setError('');
    try{
      const updated=obj(await request(host,'setting',{ns,path:field.path,value,revision:row.revision}));
      if(updated.ns!==ns)throw Error('DSH_SETTING_UNCONFIRMED');
      setRows(old=>old.map(r=>r.ns===ns?updated:r));
      const actual=fields(updated.value).find(f=>JSON.stringify(f.path)===selected);
      setDraft(actual?String(actual.value):'');
    }catch{setError('设置未保存；请刷新核对原生配置');}
    finally{setBusy(false);}
  }
  return <>
    {!online&&<p>等待 DSH Web Host 连接</p>}
    <label>配置模块<select value={ns} disabled={busy||!online} onChange={e=>{if(discard()){setNs(e.target.value);setSelected('');setDraft('');}}}>
      <option value="">选择模块</option>
      {rows.map(r=><option key={String(r.ns)} value={String(r.ns)}>{String(r.ns)}</option>)}
    </select></label>
    <label>字段<select value={selected} disabled={!row||busy} onChange={e=>{if(discard()){setSelected(e.target.value);setDraft(String(options.find(f=>JSON.stringify(f.path)===e.target.value)?.value??''));}}}>
      <option value="">选择字段</option>
      {options.map(f=><option key={JSON.stringify(f.path)} value={JSON.stringify(f.path)}>{f.path.join('.')}</option>)}
    </select></label>
    {field&&<label>值{typeof field.value==='boolean'?<select value={draft} disabled={!writable||busy} onChange={e=>setDraft(e.target.value)}><option value="true">true</option><option value="false">false</option></select>:<input value={draft} disabled={!writable||busy} onChange={e=>setDraft(e.target.value)}/>}</label>}
    {error&&<p role="alert">{error}</p>}
    <button type="button" disabled={!dirty||!writable||busy} onClick={()=>void save()}>保存 DSH 设置</button>
  </>;
}
