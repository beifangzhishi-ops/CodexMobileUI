import { useCallback, useMemo, useRef } from 'react';
import { useLiveCodex, type SendOptions } from './useLiveCodex';
import { useDshAgent } from './useDshAgent';
import { agentIdentity, nativeThreadState, sendBackend } from './agentIdentity';
import type { AgentBackend, ConversationRef, HostId } from './types';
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
  const requireThread=(ref:ConversationRef)=>{
    if(!identity.current.hasConversation(ref))throw Error('AGENT_IDENTITY_UNKNOWN');
    return ref;
  };
  const threadState=(ref:ConversationRef)=>{
    const source=nativeThreadState({codex,dsh},ref),k=ref.hostId+':'+ref.id;
    return {goal:source.goals[k],queue:source.queues[k]??[],contextUsage:source.contextUsages[k],
      compaction:source.compactions[k],permission:source.threadPermissions[k]};
  };
  const approvals=[...codex.approvals,...dsh.approvals];
  return {...codex,dsh,
    projects, conversations, sendSideChat: codex.send,
    approvals,
    threadState,
    archiveThread:async(ref:ConversationRef,archived:boolean)=>{const {hostId,id,backend}=requireThread(ref);return backend==='dsh'?native(hostId,'archive',id,{archived}):codex.request(hostId,archived?'thread/archive':'thread/unarchive',{threadId:id});},
    deleteThread:async(ref:ConversationRef)=>{const {hostId,id,backend}=requireThread(ref);if(backend!=='codex')throw Error('DSH_OPERATION_UNSUPPORTED');return codex.request(hostId,'thread/delete',{threadId:id});},
    compactThread:async(ref:ConversationRef)=>{const {hostId,id,backend}=requireThread(ref);return backend==='dsh'?dsh.compactThread(hostId,id):codex.compactThread(hostId,id);},
    recheckCompaction:async(ref:ConversationRef)=>{const {hostId,id,backend}=requireThread(ref);if(backend==='dsh'){await dsh.select(hostId,id);return;}return codex.recheckCompaction(hostId,id);},
    readImage:codex.readImage,
    setGoal:async(ref:ConversationRef,objective:string)=>{const {hostId,id,backend}=requireThread(ref);if(backend==='codex')return codex.setGoal(hostId,id,objective);await native(hostId,'goal',id,{action:'set',objective});},
    clearGoal:async(ref:ConversationRef)=>{const {hostId,id,backend}=requireThread(ref);if(backend==='codex')return codex.clearGoal(hostId,id);await native(hostId,'goal',id,{action:'clear'});},
    continueGoal:async(ref:ConversationRef)=>{const {hostId,id,backend}=requireThread(ref);if(backend==='codex')return codex.continueGoal(hostId,id);await native(hostId,'goal',id,{action:'resume'});},
    deleteQueued:async(ref:ConversationRef,itemId:string)=>{const {hostId,id,backend}=requireThread(ref);if(backend==='codex')return codex.deleteQueued(hostId,id,itemId);await native(hostId,'queue',id,{action:'remove',itemId});},
    select:async(ref:ConversationRef,hit?:Parameters<typeof codex.select>[2])=>{
      const {hostId,id,backend}=ref;
      if(!hit||hit.hostId!==hostId||hit.id!==id||hit.backend!==backend)requireThread(ref);
      return backend==='dsh'?dsh.select(hostId,id):codex.select(hostId,id,hit);
    },
    readThread:async(ref:ConversationRef)=>{const {hostId,id,backend}=requireThread(ref);return backend==='dsh'?dsh.select(hostId,id):codex.readThread(hostId,id);},
    refresh:async(host:HostId,agent?:'codex'|'dsh')=>{
      if(agent==='codex')return codex.refresh(host);
      if(agent==='dsh')return dsh.refresh(host);
      const results=await Promise.allSettled([codex.refresh(host),...(dsh.status[host]==='online'?[dsh.refresh(host)]:[])]);
      if(results.every(r=>r.status==='rejected'))throw (results[0] as PromiseRejectedResult).reason;
    },
    request,
    send:async(host:HostId,id:string|null,project:string|null,value:string,options:SendOptions&{backend:AgentBackend}):ReturnType<typeof codex.send>=>
      sendBackend(identity.current,host,id,project,options.backend)==='dsh'?dsh.send(host,id,project,value,options):codex.send(host,id,project,value,options),
    renameThread:async(ref:ConversationRef,title:string)=>{const {hostId,id,backend}=requireThread(ref);if(backend==='codex')return codex.renameThread(hostId,id,title);await native(hostId,'rename',id,{title});await dsh.refresh(hostId);},
    interrupt:async(ref:ConversationRef)=>{const {hostId,id,backend}=requireThread(ref);if(backend==='codex')return codex.interrupt(hostId,id);await native(hostId,'cancel',id);},
    setThreadModel:async(ref:ConversationRef,model:string,effort:string)=>{const {hostId,id,backend}=requireThread(ref);return backend==='dsh'?dsh.setThreadModel(hostId,id,model,effort):codex.setThreadModel(hostId,id,model,effort);},
    setThreadPermission:async(ref:ConversationRef,mode:Parameters<typeof codex.setThreadPermission>[2])=>{const {hostId,id,backend}=requireThread(ref);return backend==='dsh'?dsh.setThreadPermission(hostId,id,mode):codex.setThreadPermission(hostId,id,mode);},
    forkThread:async(ref:ConversationRef,turn:string)=>{
      const {hostId:host,id,backend}=requireThread(ref);
      if(backend==='codex')return codex.forkThread(host,id,turn);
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
