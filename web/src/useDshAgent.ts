import { useCallback, useEffect, useRef, useState } from 'react';
import type { Host, HostId, Conversation } from './types';
import type { NativeProject, NativeModel, NativePermission } from './nativeProtocol';
import { obj } from './nativeProtocol';
import { dshConversations, dshModels, dshSnapshot, dshFrame, dshHistory, dshProjectionModel, dshModelSelection, type DshJournal } from './dshProtocol';
import type { PermissionMode, SendOptions } from './useLiveCodex';

type Status = 'connecting' | 'online' | 'offline';
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number };
type Peer = { ws: WebSocket; ready: boolean; pending: Map<number, Pending> };
const key = (host: string, id: string) => host + ':' + id;
const preset = (mode: PermissionMode) => ({ default:'workspace-write', 'read-only':'read-only', 'full-access':'danger-full-access', 'auto-review':'', custom:'' })[mode];

export function useDshAgent(hosts: Host[], projects: NativeProject[], enabled: boolean) {
  const peers = useRef(new Map<HostId, Peer>());
  const seq = useRef(0);
  const journals = useRef(new Map<string, DshJournal>());
  const buffered = useRef(new Map<string, unknown[]>());
  const followed = useRef(new Map<HostId, string>());
  const latestProjects = useRef(projects); latestProjects.current = projects;
  const [status,setStatus] = useState<Record<HostId,Status>>({});
  const [conversations,setConversations] = useState<Conversation[]>([]);
  const [models,setModels] = useState<Record<HostId,NativeModel[]>>({});
  const [permissions,setPermissions] = useState<Record<HostId,NativePermission[]>>({});
  const [approval,setApproval] = useState<{hostId:HostId; eventId:string; method:string; detail:string}|null>(null);
  const request = useCallback((host: HostId, method: string, params: Record<string,unknown> = {}, timeout=30_000):Promise<unknown> => {
    const p=peers.current.get(host);
    if(!p?.ready||p.ws.readyState!==WebSocket.OPEN) return Promise.reject(Error('DSH_OFFLINE'));
    const id=++seq.current;
    return new Promise((resolve,reject)=>{
      const timer=window.setTimeout(()=>{p.pending.delete(id);reject(Error('DSH_REQUEST_UNCONFIRMED'));},timeout);
      p.pending.set(id,{resolve,reject,timer});
      try {p.ws.send(JSON.stringify({id,method,params}));}
      catch {clearTimeout(timer);p.pending.delete(id);reject(Error('DSH_SEND_FAILED'));}
    });
  },[]);
  const apply = useCallback((host:HostId,id:string,journal:DshJournal)=>{
    journals.current.set(key(host,id),journal);
    const history=dshHistory(journal);
    setConversations(all=>all.map(c=>c.hostId===host&&c.id===id?{...c,...history,...dshProjectionModel(journal.projections),
      status:history.running?'running':'idle', title:typeof journal.projections.title==='string'?journal.projections.title:c.title}:c));
    return history.messages;
  },[]);
  const refresh = useCallback(async(host:HostId)=>{
    const raw=await request(host,'list');
    const next=dshConversations(raw,host,latestProjects.current);
    setConversations(all=>[...all.filter(c=>c.hostId!==host),...next.map(c=>{
      const prev=all.find(x=>x.hostId===host&&x.id===c.id);
      return prev?{...c,messages:prev.messages,activeTurnId:prev.activeTurnId,runningSinceMs:prev.runningSinceMs}:c;
    })]);
  },[request]);
  const select = useCallback(async(host:HostId,id:string)=>{
    const old=followed.current.get(host);
    if(old&&old!==id)await request(host,'unfollow',{sessionId:old}).catch(()=>{});
    followed.current.set(host,id);
    const k=key(host,id); buffered.current.set(k,[]);
    try{
      let journal=dshSnapshot(await request(host,'follow',{sessionId:id}));
      for(const f of buffered.current.get(k)??[])journal=dshFrame(journal,f);
      return apply(host,id,journal);
    }finally{buffered.current.delete(k);}
  },[request,apply]);
  const hostIds=hosts.map(h=>h.id).sort().join(',');
  useEffect(()=>{
    if(!enabled)return;
    let disposed=false;
    const timers:number[]=[];
    const refreshTimers=new Map<string,number>();
    const connect=(host:HostId)=>{
      if(disposed)return;
      setStatus(s=>({...s,[host]:'connecting'}));
      const url=new URL('/api/dsh',window.location.href);
      url.protocol=url.protocol==='https:'?'wss:':'ws:';url.searchParams.set('host',host);
      const ws=new WebSocket(url);const peer:Peer={ws,ready:false,pending:new Map()};peers.current.set(host,peer);
      ws.onmessage=ev=>{
        let f:Record<string,unknown>;try{f=obj(JSON.parse(ev.data));}catch{return;}
        if(typeof f.id==='number'){
          const p=peer.pending.get(f.id);if(!p)return;
          clearTimeout(p.timer);peer.pending.delete(f.id);
          if(f.error)p.reject(Error(String(f.error)));else p.resolve(f.result);return;
        }
        if(f.type==='ready'){
          peer.ready=true;setStatus(s=>({...s,[host]:'online'}));
          void refresh(host).then(()=>{const id=followed.current.get(host);if(id)return select(host,id);}).catch(()=>{});
          void request(host,'models').then(v=>setModels(s=>({...s,[host]:dshModels(v)}))).catch(()=>{});
          void request(host,'permissions').then(v=>{
            const options=obj(v).options;
            if(Array.isArray(options))setPermissions(s=>({...s,[host]:options.map(x=>obj(x)).filter(x=>typeof x.value==='string').map(x=>({id:':'+(x.value==='workspace-write'?'workspace':String(x.value)),allowed:true,description:String(x.name??x.value)}))}));
          }).catch(()=>{});
        }else if(f.type==='session'&&typeof f.sessionId==='string'){
          const k=key(host,f.sessionId),b=buffered.current.get(k),j=journals.current.get(k);
          if(b)b.push(f.frame);else if(j)apply(host,f.sessionId,dshFrame(j,f.frame));
        }else if(f.type==='listChanged'){
          const old=refreshTimers.get(host);if(old)clearTimeout(old);
          refreshTimers.set(host,window.setTimeout(()=>void refresh(host).catch(()=>{}),300));
        }else if(f.type==='approval'&&typeof f.eventId==='string'){
          const detail=obj(f.detail);
          setApproval({hostId:host,eventId:f.eventId,method:String(detail.toolName??'DSH'),detail:JSON.stringify(detail,null,2)});
        }else if(f.type==='approvalCancelled'){setApproval(a=>a?.eventId===f.eventId?null:a);}
        else if(f.type==='disconnected')ws.close();
      };
      ws.onclose=()=>{
        peer.ready=false;
        for(const p of peer.pending.values()){clearTimeout(p.timer);p.reject(Error('DSH_CONNECTION_LOST'));}
        peer.pending.clear();
        if(disposed)return;
        setStatus(s=>({...s,[host]:'offline'}));
        setApproval(a=>a?.hostId===host?null:a);
        timers.push(window.setTimeout(()=>connect(host),5000));
      };
    };
    for(const h of hostIds.split(',').filter(Boolean))connect(h);
    return()=>{disposed=true;timers.forEach(clearTimeout);refreshTimers.forEach(clearTimeout);peers.current.forEach(p=>p.ws.close());peers.current.clear();};
  },[enabled,hostIds,request,refresh,select,apply]);
  const setThreadPermission=async(host:HostId,id:string,mode:PermissionMode)=>{
    const p=preset(mode);if(!p)throw Error('DSH_PERMISSION_UNSUPPORTED');
    await request(host,'permission',{sessionId:id,preset:p});
  };
  const setThreadModel=async(host:HostId,id:string,model:string,effort:string)=>{
    await request(host,'model',{sessionId:id,...dshModelSelection(model),...(effort?{reasoningEffort:effort}:{})});
    setConversations(all=>all.map(c=>c.hostId===host&&c.id===id?{...c,model,reasoningEffort:effort}:c));
  };
  const send=async(host:HostId,id:string|null,projectId:string|null,value:string,options:SendOptions)=>{
    if(options.plan||options.goal||options.mentions?.length||options.images?.length||options.documents?.length)throw Error('DSH_FEATURE_NOT_CONNECTED');
    const message=value.trim();if(!message||message.length>12000)throw Error('DSH_MESSAGE_INVALID');
    const creating=!id;
    if(!id){
      const result=obj(await request(host,'create',{projectId},60_000));
      if(typeof result.sessionId!=='string')throw Error('DSH_CREATE_UNCONFIRMED');
      id=result.sessionId;
      const c:Conversation={id,hostId:host,backend:'dsh',project:projectId,title:'DSH',status:'idle',updatedAt:Date.now(),messages:[],localCreated:true};
      setConversations(all=>[c,...all.filter(x=>x.hostId!==host||x.id!==id)]);
      options.onCreated?.(id);
    }
    await select(host,id);
    if(creating&&options.model)await setThreadModel(host,id,options.model,options.effort??'');
    if(creating&&options.permissionMode&&preset(options.permissionMode))await setThreadPermission(host,id,options.permissionMode);
    if(options.nextPermission){await setThreadPermission(host,id,options.nextPermission);options.onPermissionApplied?.();}
    options.onUploadsDone?.();
    await request(host,'prompt',{sessionId:id,requestId:crypto.randomUUID(),mode:options.followUpMode==='queue'?'queue':'steer',content:[{type:'text',text:message}]});
    return {threadId:id,queued:options.followUpMode==='queue'};
  };
  return {status,conversations,models,permissions,approval,refresh,select,request,send,setThreadModel,setThreadPermission,
    replyApproval:(decision:'accept'|'decline')=>{
      if(!approval)return;
      void request(approval.hostId,'approval',{eventId:approval.eventId,decision:decision==='accept'?'allowed-once':'rejected'}).then(()=>setApproval(null)).catch(()=>{});
    }};
}

