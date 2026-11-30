import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { obj } from './nativeProtocol';
import { dshFrame, dshHistory, dshSnapshot, type DshJournal } from './dshProtocol';
import type { HostId } from './types';
import { MessageMarkdown } from './MessageMarkdown';
import { ReasoningActivity } from './ThreadActivity';

type Request=(host:HostId,method:string,params?:Record<string,unknown>)=>Promise<unknown>;
type Subscribe=(host:HostId,parent:string,child:string,listener:(frame:unknown)=>void)=>()=>void;

export function DshChildren({host,parent,catalog,online,request,subscribe,onCollapse}:{
  host:HostId;parent:string;catalog:unknown;online:boolean;request:Request;subscribe:Subscribe;onCollapse?:()=>void;
}){
  if(!Array.isArray(catalog))return null;
  return <>{catalog.map(obj).filter(c=>typeof c.id==='string'&&['one-shot','continuable','unknown'].includes(String(c.mode))).map(c=>
    <DshChild key={String(c.id)} host={host} parent={parent} child={String(c.id)} label={typeof c.label==='string'?c.label:'子 Agent'} online={online} request={request} subscribe={subscribe} onCollapse={onCollapse}/>)}</>;
}

function DshChild({host,parent,child,label,online,request,subscribe,onCollapse}:{
  host:HostId;parent:string;child:string;label:string;online:boolean;request:Request;subscribe:Subscribe;onCollapse?:()=>void;
}){
  const [expanded,setExpanded]=useState(false);
  const [journal,setJournal]=useState<DshJournal|null>(null);
  const [error,setError]=useState(false);
  const [retry,setRetry]=useState(0);
  const [busy,setBusy]=useState(false);
  const [loadingOlder,setLoadingOlder]=useState(false);
  const state=useRef<DshJournal|null>(null);
  const opening=useRef(-1);
  const generation=useRef(0);
  const bottom=useRef<HTMLDivElement>(null);
  const wasExpanded=useRef(false);
  useEffect(()=>{
    if(wasExpanded.current&&!expanded)onCollapse?.();
    wasExpanded.current=expanded;
  },[expanded,onCollapse]);
  useEffect(()=>{
    if(!online||!expanded)return;
    const current=++generation.current;
    let buffered:unknown[]=[];
    let live=false,ended=false;
    state.current=null;
    setBusy(true);setError(false);
    const stop=subscribe(host,parent,child,frame=>{
      if(generation.current!==current)return;
      if(obj(frame).type==='ended'){ended=true;setError(true);setBusy(false);return;}
      if(!live){if(buffered.length<10000)buffered.push(frame);else {ended=true;setError(true);}return;}
      if(state.current){state.current=dshFrame(state.current,frame);setJournal(state.current);}
    });
    void request(host,'childFollow',{sessionId:parent,childId:child}).then(raw=>{
      if(generation.current!==current)return;
      const initial=dshSnapshot(raw);
      opening.current=initial.cursor;
      let next=initial;
      for(const frame of buffered)next=dshFrame(next,frame);
      buffered=[];live=true;state.current=next;setJournal(next);
      if(ended)setError(true);
    }).catch(()=>{if(generation.current===current)setError(true);})
      .finally(()=>{if(generation.current===current)setBusy(false);});
    return()=>{generation.current++;stop();void request(host,'childUnfollow',{sessionId:parent,childId:child}).catch(()=>{});};
  },[host,parent,child,online,expanded,retry,request,subscribe]);
  useEffect(()=>{if(expanded)bottom.current?.scrollIntoView({block:'nearest'});},[journal?.cursor,journal?.attempt?.nextIndex,expanded]);
  async function older(){
    const current=generation.current,prev=state.current;
    const beforeSeq=Number(prev?.records[0]?.seq);
    if(!prev?.hasMore||!Number.isSafeInteger(beforeSeq)||loadingOlder)return;
    setLoadingOlder(true);
    try{
      const page=dshSnapshot(await request(host,'childPage',{sessionId:parent,childId:child,beforeSeq,throughSeq:opening.current}));
      if(generation.current!==current||!state.current)return;
      if(!page.records.length||Number(page.records[0].seq)>=beforeSeq)throw Error('DSH_CHILD_CURSOR');
      state.current={...state.current,records:[...page.records.filter(e=>Number(e.seq)<beforeSeq),...state.current.records],hasMore:page.hasMore};
      setJournal(state.current);
    }catch{setError(true);}
    finally{setLoadingOlder(false);}
  }
  const history=journal?dshHistory(journal):null;
  return <div className="activity-block dsh-child">
    <button className="activity-toggle" type="button" aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}>
      {expanded?<ChevronDown size={14}/>:<ChevronRight size={14}/>}<span>{label}</span>
      <small>{!online?'离线':error?'待同步':history?.running?'运行中':history?'已同步':'展开查看'}</small>
    </button>
    {expanded&&<div className="dsh-child-content">
      {busy&&<small>读取中</small>}
      {error&&<button type="button" onClick={()=>setRetry(v=>v+1)}>重新同步</button>}
      {journal?.hasMore&&<button type="button" disabled={loadingOlder} onClick={()=>void older()}>更早记录</button>}
      {history?.messages.map(m=><div className="dsh-child-message" key={m.id}>
        {m.kind==='reasoning'?<ReasoningActivity message={m}/>:<><small>{m.title??(m.role==='user'?'任务':'Agent')}</small><MessageMarkdown text={m.content}/>{m.detail&&<pre>{m.detail}</pre>}</>}
      </div>)}
      <div ref={bottom}/>
    </div>}
  </div>;
}
