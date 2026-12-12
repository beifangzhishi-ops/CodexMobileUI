import { useEffect, useState } from 'react';
import { Save, RefreshCw } from 'lucide-react';
type Rule={state:string;text:string;stamp:string;offline?:{hostId:string;backend:string;reason?:string}[];files?:{target:{hostId:string;backend:string};text:string;path:string}[]};
type GlobalRulesSnapshot={revision:number;rules:Record<string,Rule>};
const labels:Record<string,string>={synced:'已同步',pending:'待同步',offline:'等待连接',conflict:'需要合并'};
export async function globalRulesRequest(body?:Record<string,unknown>):Promise<GlobalRulesSnapshot>{
  const res=await fetch('/api/global-rules',body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store'}:{cache:'no-store'});
  if(!res.ok)throw Error('RULES_UNAVAILABLE');
  const value=await res.json();
  if(value.error||!value.result||!value.result.rules)throw Error(value.error??'RULES_UNAVAILABLE');
  return value.result;
}
export function useGlobalRules(open:boolean){
  const [data,setData]=useState<GlobalRulesSnapshot>({revision:0,rules:{}});
  useEffect(()=>{
    if(!open)return;
    let active=true;
    const poll=async()=>{try{const next=await globalRulesRequest();if(active){setData(old=>next.revision>=old.revision?next:old);}}catch{}};
    void poll();const timer=setInterval(poll,5000);
    return()=>{active=false;clearInterval(timer);};
  },[open]);
  const mutate=async(body:Record<string,unknown>)=>{
    const next=await globalRulesRequest({...body,revision:data.revision});
    setData(old=>next.revision>=old.revision?next:old);return next;
  };
  return {data,mutate};
}
type Mutation=(body:Record<string,unknown>)=>Promise<GlobalRulesSnapshot>;
export function RuleEditor({ruleKey,snapshot,mutate}:{ruleKey:string;snapshot:GlobalRulesSnapshot;mutate:Mutation}){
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
  return <div className="global-rule">
    <div className="global-rule-header"><strong>AGENTS.md</strong><small>{labels[rule?.state??'']??'正在读取'} · {rule?.files?.length??0} 份物理文件</small></div>
    {rule?.offline?.map((o,i)=><p key={i} role="status">{o.hostId} · {o.backend} · 暂不可读取</p>)}
    {rule?.state==='conflict'&&<p>不同版本未能自动合并，请查看每份文件后编辑合并结果。</p>}
    {rule?.files?.map(f=><details key={f.target.hostId+':'+f.path}><summary>{f.target.hostId} · {f.path}</summary><pre>{f.text}</pre>
      {rule.state==='conflict'&&<button onClick={()=>setEdit({text:f.text,stamp:rule.stamp})}>以此版本开始合并</button>}</details>)}
    <textarea aria-label="AGENTS.md" value={text} disabled={!canEdit||busy} onChange={e=>setEdit({text:e.target.value,stamp:edit?.stamp??rule.stamp})} spellCheck={false}/>
    {edit&&edit.stamp!==rule?.stamp&&<p role="alert">规则已更新，请核对后重新编辑。</p>}
    {error&&<p role="alert">{error}</p>}
    <footer><button disabled={!edit||busy} onClick={()=>setEdit(null)}><RefreshCw size={16}/>重置</button><button disabled={!edit||!canEdit||busy||edit.stamp!==rule?.stamp} onClick={()=>void save()}><Save size={16}/>保存并同步</button></footer>
  </div>;
}
