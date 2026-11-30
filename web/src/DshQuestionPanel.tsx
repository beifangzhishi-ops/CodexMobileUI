import { useState } from 'react';
import { obj } from './nativeProtocol';
export type DshAnswer={id:string;selected:string[];custom?:string};
type Question={id:string;question:string;detail?:string;header?:string;options:{label:string;description?:string}[];multiSelect:boolean};
export function DshQuestionPanel({questions,answer,onClose}:{
  questions:unknown[];answer:(answers:DshAnswer[])=>Promise<unknown>;onClose:()=>void;
}){
  const rows=questions.map(obj).filter(q=>typeof q.id==='string'&&typeof q.question==='string').map(q=>({
    id:String(q.id),question:String(q.question),detail:typeof q.detail==='string'?q.detail:undefined,header:typeof q.header==='string'?q.header:undefined,
    options:Array.isArray(q.options)?q.options.map(obj).filter(o=>typeof o.label==='string').map(o=>({label:String(o.label),description:typeof o.description==='string'?o.description:undefined})):[],
    multiSelect:q.multiSelect===true,
  } satisfies Question));
  const [draft,setDraft]=useState<Record<string,{selected:string[];custom:string}>>({});
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const value=(id:string)=>draft[id]??{selected:[],custom:''};
  const complete=rows.length===questions.length&&rows.length>0&&rows.every(q=>value(q.id).selected.length>0||value(q.id).custom.trim());
  const choose=(q:Question,label:string)=>setDraft(old=>{
    const v=old[q.id]??{selected:[],custom:''};
    const selected=q.multiSelect?(v.selected.includes(label)?v.selected.filter(x=>x!==label):[...v.selected,label]):[label];
    return {...old,[q.id]:{selected,custom:q.multiSelect?v.custom:''}};
  });
  const custom=(q:Question,text:string)=>setDraft(old=>({...old,[q.id]:{selected:q.multiSelect?(old[q.id]?.selected??[]):[],custom:text}}));
  async function send(){
    if(!complete||busy)return;
    setBusy(true);setError('');
    try{await answer(rows.map(q=>({id:q.id,selected:value(q.id).selected,...(value(q.id).custom.trim()?{custom:value(q.id).custom.trim()}:{})})));onClose();}
    catch{setError('回复未确认，请核对当前原生问答状态。');}
    finally{setBusy(false);}
  }
  return <div className="approval-overlay"><section className="approval-dialog dsh-question" role="dialog" aria-modal="true" aria-label="DSH 问答">
    <h2>DSH 需要你的回答</h2>
    {rows.map(q=><fieldset key={q.id} disabled={busy}><legend>{q.header??q.question}</legend>
      {q.header&&<p>{q.question}</p>}{q.detail&&<pre className="approval-details">{q.detail}</pre>}
      {q.options.map(o=><label key={o.label}><input type={q.multiSelect?'checkbox':'radio'} name={q.id} checked={value(q.id).selected.includes(o.label)} onChange={()=>choose(q,o.label)}/><span>{o.label}{o.description&&<small>{o.description}</small>}</span></label>)}
      <label>自定义回答<input value={value(q.id).custom} maxLength={4000} onChange={e=>custom(q,e.target.value)}/></label>
    </fieldset>)}
    {error&&<p role="alert">{error}</p>}
    <div className="approval-actions"><button type="button" disabled={busy} onClick={onClose}>稍后回答</button><button type="button" disabled={!complete||busy} onClick={()=>void send()}>提交回答</button></div>
  </section></div>;
}
