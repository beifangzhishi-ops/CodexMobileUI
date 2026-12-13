import { useCallback, useEffect, useRef, useState } from 'react';
import type { Host, HostId, Conversation, ConversationRef } from './types';
import type { NativeProject, NativeModel, NativePermission } from './nativeProtocol';
import { obj } from './nativeProtocol';
import { hasAbsolutePaths } from './pathHosts';
import { dshConversations, dshProjects, dshModels, dshSnapshot, dshFrame, dshHistory, prependDshPage, dshProjectionModel, dshModelSelection, dshContext, dshQueue, dshGoal, type DshJournal } from './dshProtocol';
import type { PermissionMode, SendOptions } from './useLiveCodex';
import { approvalKey, type DshApproval } from './approvalState';
import { DshFollow } from './dshFollow';
import { HostConnections } from './hostConnections';

type Status = 'connecting' | 'online' | 'offline';
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number };
type Peer = { ws: WebSocket; ready: boolean; pending: Map<number, Pending>; approvals: Map<string, DshApproval> };
const key = (host: string, id: string) => host + ':' + id;
async function encodeFile(file:File){
  const raw=new Uint8Array(await file.arrayBuffer());let bytes='';
  for(let i=0;i<raw.length;i+=48*1024)bytes+=String.fromCharCode(...raw.subarray(i,i+48*1024));
  return btoa(bytes);
}
const preset = (mode: PermissionMode) => ({ default:'workspace-write', 'read-only':'read-only', 'full-access':'danger-full-access', 'auto-review':'', custom:'' })[mode];

export function useDshAgent(hosts: Host[]) {
  const peers = useRef(new Map<HostId, Peer>());
  const poolRef = useRef<HostConnections | null>(null);
  const seq = useRef(0);
  const journals = useRef(new Map<string, DshJournal>());
  const followed = useRef(new DshFollow<ReturnType<typeof dshHistory>['messages']>());
  const controls = useRef(new Map<string,{values:Record<string,unknown>; seqs:Map<string,number>}>());
  const [projections,setProjections] = useState<Record<string,Record<string,unknown>>>({});
  const [status,setStatus] = useState<Record<HostId,Status>>({});
  const [catalogReady,setCatalogReady]=useState<Record<HostId,boolean>>({});
  const [projects,setProjects] = useState<NativeProject[]>([]);
  const [conversations,setConversations] = useState<Conversation[]>([]);
  const [models,setModels] = useState<Record<HostId,NativeModel[]>>({});
  const [permissions,setPermissions] = useState<Record<HostId,NativePermission[]>>({});
  const [compactions,setCompactions] = useState<Record<string,import('./compaction').CompactionPhase>>({});
  const [questions,setQuestions]=useState<Record<string,{hostId:HostId;sessionId:string;eventId:string;callId?:string;questions:unknown[]}>>({});
  const childListeners=useRef(new Map<string,(frame:unknown)=>void>());
  const subscribeChild=useCallback((host:HostId,parent:string,child:string,listener:(frame:unknown)=>void)=>{const k=key(host,parent)+':'+child;childListeners.current.set(k,listener);return()=>{if(childListeners.current.get(k)===listener)childListeners.current.delete(k);};},[]);
  const [approvals,setApprovals] = useState<DshApproval[]>([]);
  const retention = useRef<{visible:ConversationRef|null;busy:boolean}>({visible:null,busy:false});
  const followState = useRef({conversations,approvals,questions});
  followState.current={conversations,approvals,questions};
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
  const control = useCallback((host:HostId,id:string,values:Record<string,unknown>,seq:number)=>{
    const k=key(host,id), state=controls.current.get(k)??{values:{},seqs:new Map<string,number>()};
    let changed=false; const next={...state.values};
    for(const [name,value] of Object.entries(values)){if(seq<(state.seqs.get(name)??-1))continue;state.seqs.set(name,seq);next[name]=value;changed=true;}
    if(!changed)return;state.values=next;controls.current.set(k,state);
    setProjections(all=>({...all,[k]:next}));
    setConversations(all=>all.map(c=>c.hostId===host&&c.id===id?{...c,...dshProjectionModel(next),title:typeof next.title==='string'?next.title:c.title}:c));
  },[]);
  const apply = useCallback((host:HostId,id:string,journal:DshJournal)=>{
    journals.current.set(key(host,id),journal);
    const history=dshHistory(journal);
    setConversations(all=>all.map(c=>c.hostId===host&&c.id===id?{...c,...history,syncPending:false,historyHasMore:journal.hasMore,
      status:history.running?'running':'idle'}:c));
    return history.messages;
  },[]);
  const refresh = useCallback(async(host:HostId)=>{
    const source=peers.current.get(host);
    const raw=await request(host,'list');
    if(!source?.ready||peers.current.get(host)!==source)throw Error('DSH_CONNECTION_LOST');
    if(!Array.isArray(obj(obj(raw).sessions).items)||!Array.isArray(obj(obj(raw).workspaces).items))throw Error('DSH_CATALOG_INVALID');
    const next=dshConversations(raw,host);
    setProjects(all=>[...all.filter(p=>p.hostId!==host),...dshProjects(raw,host)]);
    setConversations(all=>[...all.filter(c=>c.hostId!==host),...next.map(c=>{
      const prev=all.find(x=>x.hostId===host&&x.id===c.id);
      const latest=controls.current.get(key(host,c.id))?.values;
      const canonical=latest?{...c,...dshProjectionModel(latest),title:typeof latest.title==='string'?latest.title:c.title}:c;
      return prev?{...canonical,messages:prev.messages,activeTurnId:prev.activeTurnId,runningSinceMs:prev.runningSinceMs,syncPending:prev.syncPending,historyHasMore:prev.historyHasMore}:canonical;
    })]);
    setCatalogReady(all=>({...all,[host]:true}));
  },[request]);
  const select = useCallback((host:HostId,id:string,force=false)=>{
    const peer=peers.current.get(host);
    const current=journals.current.get(key(host,id));
    if(!force&&peer?.ready&&current&&followed.current.isConfirmed(host,id,peer))return Promise.resolve(dshHistory(current).messages);
    return followed.current.select(host,id,peer,async({previous,frames,assertCurrent})=>{
      const check=()=>{
        assertCurrent();
        if(!peer?.ready||peers.current.get(host)!==peer)throw Error('DSH_CONNECTION_LOST');
      };
      if(previous&&previous!==id)await request(host,'unfollow',{sessionId:previous}).catch(()=>{});
      check();
      const snap=obj(await request(host,'follow',{sessionId:id}));
      check();
      let journal=dshSnapshot(snap);
      control(host,id,journal.projections,Number(obj(snap.projections).asOfSeq??journal.cursor));
      // Only fetch additional pages eagerly when the latest page contains no
      // turn boundary at all, so a long currently active turn remains correct.
      for(let page=0;journal.hasMore&&!journal.records.some(e=>e.type==='turn/start'||e.type==='turn/end')&&page<100;page++){
        const beforeSeq=Number(journal.records[0]?.seq);
        if(!Number.isSafeInteger(beforeSeq)||beforeSeq<0)throw Error('DSH_HISTORY_CURSOR');
        const older=dshSnapshot(await request(host,'page',{sessionId:id,beforeSeq,throughSeq:journal.cursor}));
        check();
        journal=prependDshPage(journal,older);
      }
      if(journal.hasMore&&!journal.records.some(e=>e.type==='turn/start'||e.type==='turn/end'))throw Error('DSH_HISTORY_LIMIT');
      // Reconnect snapshots may overlap already loaded older pages. Keep
      // that prefix only when the native journal proves continuity.
      const cached=journals.current.get(key(host,id));
      if(cached&&journal.hasMore&&journal.records.length&&cached.records.some(e=>e.seq===journal.records[0].seq)&&Number(cached.records[0]?.seq)<Number(journal.records[0].seq))
        journal=prependDshPage(journal,cached);
      for(const f of frames)journal=dshFrame(journal,f);
      return apply(host,id,journal);
    });
  },[request,apply,control]);
  const setFollowVisibility=useCallback((visible:ConversationRef|null,busy:boolean)=>{
    retention.current={visible,busy};
    if(visible?.backend!=='dsh')return;
    const {hostId,id}=visible,peer=peers.current.get(hostId);
    if(peer?.ready&&followed.current.needsSelection(hostId,id,peer))void select(hostId,id).catch(()=>{
      setConversations(all=>all.map(c=>c.hostId===hostId&&c.id===id?{...c,syncPending:true}:c));
    });
  },[select]);
  const loadOlder=useCallback(async(host:HostId,id:string)=>{
    const k=key(host,id),base=journals.current.get(k),peer=peers.current.get(host);
    if(!base?.hasMore||!peer?.ready||followed.current.target(host)!==id)return;
    const first=base.records[0];
    const older=dshSnapshot(await request(host,'page',{sessionId:id,beforeSeq:first.seq,throughSeq:base.cursor}));
    const current=journals.current.get(k);
    // Appended live records keep the same first event; a reselect, another
    // page or a replaced connection does not. Never overwrite new deltas.
    if(!current||current.records[0]!==first||peers.current.get(host)!==peer||followed.current.target(host)!==id)return;
    apply(host,id,prependDshPage(current,older));
  },[request,apply]);
  const hostIds=hosts.map(h=>h.id).sort().join(',');
  useEffect(()=>{
    const timer=window.setInterval(()=>{
      const {visible,busy}=retention.current;
      const state=followState.current;
      for(const [host,peer] of peers.current){
        const id=followed.current.target(host);
        if(!id||!peer.ready||!followed.current.needsSelection(host,id,peer))continue;
        const c=state.conversations.find(row=>row.hostId===host&&row.id===id);
        if((visible?.backend==='dsh'&&visible.hostId===host&&visible.id===id)||c?.running||c?.status==='running')
          void select(host,id).catch(()=>{});
      }
      const released=followed.current.sweepIdle((host,id)=>{
        if(busy||(visible?.backend==='dsh'&&visible.hostId===host&&visible.id===id)||!peers.current.get(host)?.ready)return true;
        const c=state.conversations.find(row=>row.hostId===host&&row.id===id);
        return !c||!!c.running||c.status==='running'||!!c.syncPending||state.approvals.some(a=>a.hostId===host&&a.threadId===id)||
          Object.values(state.questions).some(q=>q.hostId===host&&q.sessionId===id);
      },Date.now(),30_000);
      for(const [host,id] of released){
        journals.current.delete(key(host,id));
        void request(host,'unfollow',{sessionId:id}).catch(()=>{});
      }
    },5000);
    return()=>clearInterval(timer);
  },[request,select]);
  useEffect(()=>{
    setApprovals([]);
    setQuestions({});
    let disposed=false;
    const refreshTimers=new Map<string,number>();
    const pool=new HostConnections({
      url:host=>{
        const url=new URL('/api/dsh',window.location.href);
        url.protocol=url.protocol==='https:'?'wss:':'ws:';url.searchParams.set('host',host);return url;
      },
      connect(host,ws,attempt,lease){
      setStatus(s=>({...s,[host]:attempt?'offline':'connecting'}));
      const peer:Peer={ws,ready:false,pending:new Map(),approvals:new Map()};peers.current.set(host,peer);
      ws.onmessage=ev=>{
        if (!lease.current() || peers.current.get(host) !== peer) return;
        let f:Record<string,unknown>;try{f=obj(JSON.parse(ev.data));}catch{return;}
        if(typeof f.id==='number'){
          const p=peer.pending.get(f.id);if(!p)return;
          clearTimeout(p.timer);peer.pending.delete(f.id);
          if(f.error)p.reject(Error(String(f.error)));else p.resolve(f.result);return;
        }
        if(f.type==='ready'){
          peer.ready=true;lease.ready();setStatus(s=>({...s,[host]:'online'}));
          void refresh(host).then(()=>{
            if(!lease.current())return;
            const visible=retention.current.visible;
            const id=visible?.backend==='dsh'&&visible.hostId===host?visible.id:followed.current.target(host);
            if(id&&followed.current.needsSelection(host,id,peer))return select(host,id);
          }).catch(()=>{});
          void request(host,'models').then(v=>setModels(s=>({...s,[host]:dshModels(v)}))).catch(()=>{});
          void request(host,'permissions').then(v=>{
            const options=obj(v).options;
            if(Array.isArray(options))setPermissions(s=>({...s,[host]:options.map(x=>obj(x)).filter(x=>typeof x.value==='string').map(x=>({id:':'+(x.value==='workspace-write'?'workspace':String(x.value)),allowed:true,description:String(x.name??x.value)}))}));
          }).catch(()=>{});
        }else if(f.type==='control'){
          const frame=obj(f.frame);
          if(frame.type==='baseline'){for(const [id,raw] of Object.entries(obj(obj(frame.value).projections))){const b=obj(raw);control(host,id,obj(b.values),Number(b.asOfSeq??-1));}}
          else if(frame.type==='projection'&&typeof frame.sessionId==='string'&&typeof frame.key==='string'&&typeof frame.seq==='number')control(host,frame.sessionId,{[frame.key]:frame.value},frame.seq);
        }else if((f.type==='childSession'||f.type==='childEnded')&&typeof f.sessionId==='string'&&typeof f.childId==='string'){
          childListeners.current.get(key(host,f.sessionId)+':'+f.childId)?.(f.type==='childSession'?f.frame:{type:'ended'});
        }else if(f.type==='question'&&typeof f.eventId==='string'&&typeof f.sessionId==='string'&&Array.isArray(f.questions)){
          const eventId=f.eventId,sessionId=f.sessionId,questionList=f.questions,callId=typeof f.callId==='string'?f.callId:undefined;
          setQuestions(q=>({...q,[key(host,eventId)]:{hostId:host,sessionId,eventId,callId,questions:questionList}}));
        }else if(f.type==='questionCancelled'&&typeof f.eventId==='string'){
          const k=key(host,f.eventId);setQuestions(q=>{const next={...q};delete next[k];return next;});
        }else if(f.type==='sessionEnded'&&typeof f.sessionId==='string'){
          const id=f.sessionId;
          if(followed.current.ended(host,id,peer))
            setConversations(all=>all.map(c=>c.hostId===host&&c.id===id?{...c,syncPending:true}:c));
        }else if(f.type==='session'&&typeof f.sessionId==='string'){
          if(followed.current.target(host)!==f.sessionId)return;
          const j=journals.current.get(key(host,f.sessionId));
          if(!followed.current.buffer(host,f.sessionId,f.frame)&&j)apply(host,f.sessionId,dshFrame(j,f.frame));
        }else if(f.type==='listChanged'){
          const old=refreshTimers.get(host);if(old)clearTimeout(old);
          refreshTimers.set(host,window.setTimeout(()=>void refresh(host).catch(()=>{}),300));
        } else if (f.type === 'approval' && typeof f.eventId === 'string' && typeof f.sessionId === 'string') {
          if (peer.approvals.has(f.eventId)) return;
          const approval: DshApproval = {
            source: 'dsh', hostId: host, threadId: f.sessionId, id: f.eventId,
            key: approvalKey('dsh', host, f.eventId), method: 'dsh/approval', params: obj(f.detail),
          };
          peer.approvals.set(approval.id, approval);
          setApprovals(all => [...all, approval]);
        } else if (f.type === 'approvalCancelled' && typeof f.eventId === 'string') {
          peer.approvals.delete(f.eventId);
          setApprovals(all => all.filter(a => a.hostId !== host || a.id !== f.eventId));
        } else if(f.type==='disconnected')ws.close();
      };
      },
      disconnect(host,ws,retry){
        const peer=peers.current.get(host);
        if(ws&&peer?.ws!==ws)return;
        if(!peer){if(retry&&!disposed)setStatus(s=>({...s,[host]:'offline'}));return;}
        peers.current.delete(host);
        peer.ready=false;
        followed.current.disconnect(host,peer);
        for(const p of peer.pending.values()){clearTimeout(p.timer);p.reject(Error('DSH_CONNECTION_LOST'));}
        peer.pending.clear();
        const timer=refreshTimers.get(host);if(timer!==undefined)clearTimeout(timer);refreshTimers.delete(host);
        if(disposed)return;
        setConversations(all=>all.map(c=>c.hostId===host?{...c,syncPending:true}:c));
        setCatalogReady(all=>({...all,[host]:false}));
        setStatus(s=>({...s,[host]:'offline'}));
        setApprovals(all=>all.filter(a=>a.hostId!==host));
        setQuestions(q=>Object.fromEntries(Object.entries(q).filter(([,v])=>v.hostId!==host)));
      },
      retryDelay:()=>5000,
    });
    poolRef.current=pool;
    return()=>{disposed=true;poolRef.current=null;refreshTimers.forEach(clearTimeout);pool.dispose();peers.current.clear();};
  },[request,refresh,select,apply,control]);
  useEffect(()=>{poolRef.current?.setHosts(hostIds.split(',').filter(Boolean));},[hostIds,request,refresh,select,apply,control]);
  const setThreadPermission=async(host:HostId,id:string,mode:PermissionMode)=>{
    const p=preset(mode);if(!p)throw Error('DSH_PERMISSION_UNSUPPORTED');
    await request(host,'permission',{sessionId:id,preset:p});
  };
  const setThreadModel=async(host:HostId,id:string,model:string,effort:string)=>{
    await request(host,'model',{sessionId:id,...dshModelSelection(model),...(effort?{reasoningEffort:effort}:{})});
    setConversations(all=>all.map(c=>c.hostId===host&&c.id===id?{...c,model,reasoningEffort:effort}:c));
  };
  const send=async(host:HostId,id:string|null,projectId:string|null,value:string,options:SendOptions)=>{
    if(options.mentions?.length)throw Error('DSH_MENTIONS_UNSUPPORTED');
    const images=options.images??[],docs=options.documents??[];
    let message=value.trim();
    if(hasAbsolutePaths(message)){
      if(!options.pathHosts)throw Error('PATH_HOSTS_UNAVAILABLE');
      const result=obj(await request(host,'pathResolve',{text:message,hosts:options.pathHosts},30000));
      if(typeof result.text!=='string')throw Error('PATH_RESOLVE_UNCONFIRMED');
      if(Array.isArray(result.ambiguities)&&result.ambiguities.length)throw Error('PATH_AMBIGUOUS');
      message=result.text;
    }
    if((!message&&!images.length&&!docs.length&&!options.goal)||message.length>12000||images.length+docs.length>4)throw Error('DSH_MESSAGE_INVALID');
    if(images.some(f=>f.size<1||f.size>4*1024*1024||!['image/png','image/jpeg','image/webp','image/gif'].includes(f.type))||docs.some(f=>f.size<1||f.size>8*1024*1024)||images.reduce((sum,f)=>sum+Math.ceil(f.size/3)*4,0)>12*1024*1024)throw Error('DSH_ATTACHMENT_LIMIT');
    if(options.signal?.aborted)throw Error('UPLOAD_CANCELLED');
    const creating=!id;
    if(creating&&!options.model&&!(models[host]?.length))throw Error('DSH_MODEL_NOT_CONFIGURED');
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
    if(options.plan&&!obj(controls.current.get(key(host,id))?.values.plan).active)await request(host,'plan',{sessionId:id,active:true});
    if(options.nextPermission){await setThreadPermission(host,id,options.nextPermission);options.onPermissionApplied?.();}
    const parts:Record<string,unknown>[]=[];
    const total=[...images,...docs].reduce((sum,f)=>sum+f.size,0);let received=0;
    if(message)parts.push({type:'text',text:message});
    for(const file of docs){if(options.signal?.aborted)throw Error('UPLOAD_CANCELLED');
      const upload=obj(await request(host,'upload',{sessionId:id,name:file.name,data:await encodeFile(file)},60_000));
      if(typeof upload.receiptId!=='string')throw Error('DSH_UPLOAD_UNCONFIRMED');parts.push({type:'file',receiptId:upload.receiptId});received+=file.size;options.onUploadProgress?.(received,total);}
    for(const file of images){if(options.signal?.aborted)throw Error('UPLOAD_CANCELLED');parts.push({type:'image',mediaType:file.type,data:await encodeFile(file),name:file.name||'image'});received+=file.size;options.onUploadProgress?.(received,total);}
    if(options.signal?.aborted)throw Error('UPLOAD_CANCELLED');
    options.onUploadsDone?.();
    let wasRunning=false;
    if(parts.length){
      // Uploads may outlast the initial follow; capture the actual journal
      // boundary immediately before the one native prompt mutation.
      await select(host,id);
      const journal=journals.current.get(key(host,id));
      if(!journal)throw Error('DSH_HISTORY_UNAVAILABLE');
      wasRunning=dshHistory(journal).running;
      options.onDshPrompt?.(journal.cursor,message);
      await request(host,'prompt',{sessionId:id,requestId:crypto.randomUUID(),mode:options.followUpMode==='queue'?'queue':'steer',content:parts},60_000);
    }
    if(options.goal){try{await request(host,'goal',{sessionId:id,action:'set',objective:options.goal});}catch(e){if(!parts.length)throw e;return {threadId:id,queued:false,goalFailed:true};}}
    return {threadId:id,queued:wasRunning&&options.followUpMode==='queue'};
  };
  const compactThread=async(host:HostId,id:string)=>{const k=key(host,id);setCompactions(all=>({...all,[k]:'starting'}));
    try{await request(host,'compact',{sessionId:id},125_000);setCompactions(all=>({...all,[k]:'completed'}));await select(host,id,true);}
    catch(e){setCompactions(all=>({...all,[k]:'unconfirmed'}));throw e;}};
  const readImage=useCallback(async(host:HostId,id:string,attachmentId:string):Promise<Blob>=>{
    const result=obj(await request(host,'attachment',{sessionId:id,attachmentId})),a=obj(result.attachment);
    if(typeof result.data!=='string'||result.data.length>12*1024*1024||a.attachmentId!==attachmentId||!['image/png','image/jpeg','image/webp','image/gif'].includes(String(a.mediaType)))throw Error('DSH_ATTACHMENT_INVALID');
    const bytes=Uint8Array.from(atob(result.data),c=>c.charCodeAt(0));if(bytes.length!==a.bytes)throw Error('DSH_ATTACHMENT_INVALID');
    return new Blob([bytes],{type:String(a.mediaType)});
  },[request]);
  const contextUsages=Object.fromEntries(Object.entries(projections).flatMap(([k,v])=>{const usage=dshContext(v);return usage?[[k,usage]]:[];}));
  const queues=Object.fromEntries(Object.entries(projections).map(([k,v])=>[k,dshQueue(v)]));
  const goals=Object.fromEntries(Object.entries(projections).map(([k,v])=>[k,dshGoal(v)]));
  const threadPermissions=Object.fromEntries(Object.entries(projections).map(([k,v])=>{const value=obj(v.permissions).currentValue;const mode:PermissionMode=value==='workspace-write'?'default':value==='read-only'?'read-only':value==='danger-full-access'?'full-access':'custom';return [k,mode];}));
  return {status,catalogReady,projects,conversations,models,permissions,approvals,refresh,select,loadOlder,request,send,setThreadModel,setThreadPermission,contextUsages,queues,goals,threadPermissions,projections,compactThread,compactions,readImage,questions,subscribeChild,setFollowVisibility,
    answerQuestion:async(host:HostId,eventId:string,answers:unknown[])=>{await request(host,'questionAnswer',{eventId,answers});setQuestions(q=>{const next={...q};delete next[key(host,eventId)];return next;});},
    replyApproval: async (approval: DshApproval, result: Record<string,unknown>) => {
      const { hostId, id } = approval;
      const peer = peers.current.get(hostId);
      if (!peer || approval.submitted || peer.approvals.get(id) !== approval ||
          (result.decision !== 'accept' && result.decision !== 'decline')) throw Error('APPROVAL_NOT_PENDING');
      const submitted = { ...approval, submitted: true };
      peer.approvals.set(id, submitted);
      setApprovals(all => all.map(a => a === approval ? submitted : a));
      try {
        await request(hostId, 'approval', { eventId: id, decision: result.decision === 'accept' ? 'allowed-once' : 'rejected' });
        if (peer.approvals.get(id) === submitted) peer.approvals.delete(id);
        setApprovals(all => all.filter(a => a !== submitted));
      } catch (error) {
        if (peer.approvals.get(id) === submitted) peer.approvals.set(id, approval);
        setApprovals(all => all.map(a => a === submitted ? approval : a));
        throw error;
      }
    }};
}
