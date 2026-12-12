import { useCallback, useMemo, useRef } from 'react';
import { useLiveCodex, type SendOptions } from './useLiveCodex';
import { useDshAgent } from './useDshAgent';
import { agentIdentity, sendBackend } from './agentIdentity';
import type { AgentBackend, HostId } from './types';
import { obj } from './nativeProtocol';
import type { Approval } from './approvalState';

export function useLiveAgents(){
  const codex=useLiveCodex();
  const dsh=useDshAgent(codex.hosts);
  const projects=useMemo(()=>[...codex.projects,...dsh.projects],[codex.projects,dsh.projects]);
  const conversations=useMemo(()=>[...codex.conversations,...dsh.conversations],[codex.conversations,dsh.conversations]);
  const identity=useRef(agentIdentity([],[]));
  identity.current=useMemo(()=>agentIdentity(conversations,projects),[conversations,projects]);
  const owner=useCallback((host:HostId,id:string)=>identity.current.conversation(host,id),[]);
  const native=useCallback((host:HostId,method:string,id:string,extra:Record<string,unknown>={})=>dsh.request(host,method,{sessionId:id,...extra}),[dsh.request]);
  const request=useCallback(async(host:HostId,method:string,params:Record<string,unknown>={},timeout?:number)=>{
      if(method==='web/projectDirectories' && params.agent==='dsh'){
        const {agent,...directory}=params;return dsh.request(host,'projectDirectories',directory,timeout);
      }
      if(method==='web/projectCreate' && params.agent==='dsh'){
        const {agent,idempotencyKey,...project}=params;return dsh.request(host,'projectCreate',project,timeout);
      }
      if(typeof params.projectId==='string' && ['project/update','project/delete'].includes(method) && identity.current.project(host,params.projectId)==='dsh'){
        if(method==='project/update')return dsh.request(host,'projectRename',params,timeout);
        if(method==='project/delete')return dsh.request(host,'projectDelete',params,timeout);
      }
      if(method==='web/hostFile' && typeof obj(params.params).projectId==='string' && identity.current.project(host,String(obj(params.params).projectId))==='dsh'){
        const p=obj(params.params);
        if(params.method==='workspace/hostFileRead')return dsh.request(host,'projectRulesRead',{projectId:p.projectId},timeout);
        if(params.method==='workspace/hostFileWrite')return dsh.request(host,'projectRulesWrite',{projectId:p.projectId,text:p.text,revision:p.revision},timeout);
      }
      if(method==='web/projectDirectories' && params.agent==='codex'){
        const {agent,...directory}=params;return codex.request(host,method,directory,timeout);
      }
      if(method==='web/publication'&&params.method==='workspace/publication/publish'){
        const p=obj(params.params);if(typeof p.threadId==='string'&&owner(host,p.threadId)==='dsh')return native(host,'publication',p.threadId,{itemId:p.itemId,linkIndex:p.linkIndex});
      }
      if(typeof params.threadId==='string'&&owner(host,params.threadId)==='dsh'){
        if(method==='thread/archive'||method==='thread/unarchive')return native(host,'archive',params.threadId,{archived:method==='thread/archive'});
        return Promise.reject(Error('DSH_OPERATION_UNSUPPORTED'));
      }
      return codex.request(host,method,params,timeout);
    },[native,codex.request,dsh.request,owner]);
  const readImage=useCallback(async(...args:Parameters<typeof codex.readImage>)=>owner(args[0],args[1])==='dsh'?dsh.readImage(args[0],args[1],args[2]):codex.readImage(...args),[dsh.readImage,codex.readImage,owner]);
  const approvals=[...codex.approvals,...dsh.approvals];
  return {...codex,dsh,
    projects, conversations, sendSideChat: codex.send,
    approvals,
    contextUsages:{...codex.contextUsages,...dsh.contextUsages},queues:{...codex.queues,...dsh.queues},goals:{...codex.goals,...dsh.goals},threadPermissions:{...codex.threadPermissions,...dsh.threadPermissions},compactions:{...codex.compactions,...dsh.compactions},
    compactThread:async(host:HostId,id:string)=>owner(host,id)==='dsh'?dsh.compactThread(host,id):codex.compactThread(host,id),
    recheckCompaction:async(host:HostId,id:string)=>{if(owner(host,id)==='dsh'){await dsh.select(host,id);return;}return codex.recheckCompaction(host,id);},
    readImage,
    setGoal:async(host:HostId,id:string,objective:string)=>{if(owner(host,id)==='codex')return codex.setGoal(host,id,objective);await native(host,'goal',id,{action:'set',objective});},
    clearGoal:async(host:HostId,id:string)=>{if(owner(host,id)==='codex')return codex.clearGoal(host,id);await native(host,'goal',id,{action:'clear'});},
    continueGoal:async(host:HostId,id:string)=>{if(owner(host,id)==='codex')return codex.continueGoal(host,id);await native(host,'goal',id,{action:'resume'});},
    deleteQueued:async(host:HostId,id:string,itemId:string)=>{if(owner(host,id)==='codex')return codex.deleteQueued(host,id,itemId);await native(host,'queue',id,{action:'remove',itemId});},
    select:async(host:HostId,id:string,hit?:Parameters<typeof codex.select>[2])=>{
      const backend=hit?.hostId===host&&hit.id===id?hit.backend:owner(host,id);
      return backend==='dsh'?dsh.select(host,id):codex.select(host,id,hit);
    },
    readThread:async(host:HostId,id:string)=>owner(host,id)==='dsh'?dsh.select(host,id):codex.readThread(host,id),
    refresh:async(host:HostId,agent?:'codex'|'dsh')=>{
      if(agent==='codex')return codex.refresh(host);
      if(agent==='dsh')return dsh.refresh(host);
      const results=await Promise.allSettled([codex.refresh(host),...(dsh.status[host]==='online'?[dsh.refresh(host)]:[])]);
      if(results.every(r=>r.status==='rejected'))throw (results[0] as PromiseRejectedResult).reason;
    },
    request,
    send:async(host:HostId,id:string|null,project:string|null,value:string,options:SendOptions&{backend:AgentBackend}):ReturnType<typeof codex.send>=>
      sendBackend(identity.current,host,id,project,options.backend)==='dsh'?dsh.send(host,id,project,value,options):codex.send(host,id,project,value,options),
    renameThread:async(host:HostId,id:string,title:string)=>{if(owner(host,id)==='codex')return codex.renameThread(host,id,title);await native(host,'rename',id,{title});await dsh.refresh(host);},
    interrupt:async(host:HostId,id:string)=>{if(owner(host,id)==='codex')return codex.interrupt(host,id);await native(host,'cancel',id);},
    setThreadModel:async(host:HostId,id:string,model:string,effort:string)=>owner(host,id)==='dsh'?dsh.setThreadModel(host,id,model,effort):codex.setThreadModel(host,id,model,effort),
    setThreadPermission:async(host:HostId,id:string,mode:Parameters<typeof codex.setThreadPermission>[2])=>owner(host,id)==='dsh'?dsh.setThreadPermission(host,id,mode):codex.setThreadPermission(host,id,mode),
    forkThread:async(host:HostId,id:string,turn:string)=>{
      if(owner(host,id)==='codex')return codex.forkThread(host,id,turn);
      const boundary=dsh.conversations.find(c=>c.hostId===host&&c.id===id)?.messages.find(m=>m.turnId===turn&&m.nativeEndSeq!==undefined)?.nativeEndSeq;
      if(boundary===undefined)throw Error('DSH_FORK_BOUNDARY_UNKNOWN');
      const result=obj(await native(host,'fork',id,{atSeq:boundary}));
      if(typeof result.sessionId!=='string')throw Error('DSH_FORK_UNCONFIRMED');
      await dsh.refresh(host);await dsh.select(host,result.sessionId);return result.sessionId;
    },
    replyApproval: (approval: Approval, result: Record<string,unknown>) => approval.source === 'codex'
      ? codex.replyApproval(approval, result) : dsh.replyApproval(approval, result),
  };
}
