import { useCallback } from 'react';
import { useLiveCodex, type SendOptions } from './useLiveCodex';
import { useDshAgent } from './useDshAgent';
import { isDshSession, isDshProjectId } from './dshProtocol';
import type { HostId } from './types';
import { obj } from './nativeProtocol';
import type { Approval } from './approvalState';

export function useLiveAgents(){
  const codex=useLiveCodex();
  const dsh=useDshAgent(codex.hosts);
  const native=useCallback((host:HostId,method:string,id:string,extra:Record<string,unknown>={})=>dsh.request(host,method,{sessionId:id,...extra}),[dsh.request]);
  const request=useCallback((host:HostId,method:string,params:Record<string,unknown>={},timeout?:number)=>{
      if(method==='web/projectDirectories' && params.agent==='dsh'){
        const {agent,...directory}=params;return dsh.request(host,'projectDirectories',directory,timeout);
      }
      if(method==='web/projectCreate' && params.agent==='dsh'){
        const {agent,idempotencyKey,...project}=params;return dsh.request(host,'projectCreate',project,timeout);
      }
      if(isDshProjectId(params.projectId)){
        if(method==='project/update')return dsh.request(host,'projectRename',params,timeout);
        if(method==='project/delete')return dsh.request(host,'projectDelete',params,timeout);
      }
      if(method==='web/hostFile' && isDshProjectId(obj(params.params).projectId)){
        const p=obj(params.params);
        if(params.method==='workspace/hostFileRead')return dsh.request(host,'projectRulesRead',{projectId:p.projectId},timeout);
        if(params.method==='workspace/hostFileWrite')return dsh.request(host,'projectRulesWrite',{projectId:p.projectId,text:p.text,revision:p.revision},timeout);
      }
      if(method==='web/projectDirectories' && params.agent==='codex'){
        const {agent,...directory}=params;return codex.request(host,method,directory,timeout);
      }
      if(method==='web/publication'&&params.method==='workspace/publication/publish'){
        const p=obj(params.params);if(typeof p.threadId==='string'&&isDshSession(p.threadId))return native(host,'publication',p.threadId,{itemId:p.itemId,linkIndex:p.linkIndex});
      }
      if(typeof params.threadId==='string'&&isDshSession(params.threadId)){
        if(method==='thread/archive'||method==='thread/unarchive')return native(host,'archive',params.threadId,{archived:method==='thread/archive'});
        return Promise.reject(Error('DSH_OPERATION_UNSUPPORTED'));
      }
      return codex.request(host,method,params,timeout);
    },[native,codex.request,dsh.request]);
  const readImage=useCallback((...args:Parameters<typeof codex.readImage>)=>isDshSession(args[1])?dsh.readImage(args[0],args[1],args[2]):codex.readImage(...args),[dsh.readImage,codex.readImage]);
  const approvals=[...codex.approvals,...dsh.approvals];
  return {...codex,dsh,
    projects:[...codex.projects,...dsh.projects],
    conversations:[...codex.conversations,...dsh.conversations],
    approvals,
    contextUsages:{...codex.contextUsages,...dsh.contextUsages},queues:{...codex.queues,...dsh.queues},goals:{...codex.goals,...dsh.goals},threadPermissions:{...codex.threadPermissions,...dsh.threadPermissions},compactions:{...codex.compactions,...dsh.compactions},
    compactThread:(host:HostId,id:string)=>isDshSession(id)?dsh.compactThread(host,id):codex.compactThread(host,id),
    recheckCompaction:async(host:HostId,id:string)=>{if(isDshSession(id)){await dsh.select(host,id);return;}return codex.recheckCompaction(host,id);},
    readImage,
    setGoal:async(host:HostId,id:string,objective:string)=>{if(!isDshSession(id))return codex.setGoal(host,id,objective);await native(host,'goal',id,{action:'set',objective});},
    clearGoal:async(host:HostId,id:string)=>{if(!isDshSession(id))return codex.clearGoal(host,id);await native(host,'goal',id,{action:'clear'});},
    continueGoal:async(host:HostId,id:string)=>{if(!isDshSession(id))return codex.continueGoal(host,id);await native(host,'goal',id,{action:'resume'});},
    deleteQueued:async(host:HostId,id:string,itemId:string)=>{if(!isDshSession(id))return codex.deleteQueued(host,id,itemId);await native(host,'queue',id,{action:'remove',itemId});},
    select:(host:HostId,id:string,hit?:Parameters<typeof codex.select>[2])=>isDshSession(id)?dsh.select(host,id):codex.select(host,id,hit),
    readThread:(host:HostId,id:string)=>isDshSession(id)?dsh.select(host,id):codex.readThread(host,id),
    refresh:async(host:HostId,agent?:'codex'|'dsh')=>{
      if(agent==='codex')return codex.refresh(host);
      if(agent==='dsh')return dsh.refresh(host);
      const results=await Promise.allSettled([codex.refresh(host),...(dsh.status[host]==='online'?[dsh.refresh(host)]:[])]);
      if(results.every(r=>r.status==='rejected'))throw (results[0] as PromiseRejectedResult).reason;
    },
    request,
    send:(host:HostId,id:string|null,project:string|null,value:string,options:SendOptions&{backend?:'codex'|'dsh'}):ReturnType<typeof codex.send>=>
      id && options.backend && options.backend !== (isDshSession(id)?'dsh':'codex')
        ? Promise.reject(Error('PROJECT_AGENT_MISMATCH'))
        : (isDshSession(id)||(!id&&options.backend==='dsh'))?dsh.send(host,id,project,value,options):codex.send(host,id,project,value,options),
    renameThread:async(host:HostId,id:string,title:string)=>{if(!isDshSession(id))return codex.renameThread(host,id,title);await native(host,'rename',id,{title});await dsh.refresh(host);},
    interrupt:async(host:HostId,id:string)=>{if(!isDshSession(id))return codex.interrupt(host,id);await native(host,'cancel',id);},
    setThreadModel:(host:HostId,id:string,model:string,effort:string)=>isDshSession(id)?dsh.setThreadModel(host,id,model,effort):codex.setThreadModel(host,id,model,effort),
    setThreadPermission:(host:HostId,id:string,mode:Parameters<typeof codex.setThreadPermission>[2])=>isDshSession(id)?dsh.setThreadPermission(host,id,mode):codex.setThreadPermission(host,id,mode),
    forkThread:async(host:HostId,id:string,turn:string)=>{
      if(!isDshSession(id))return codex.forkThread(host,id,turn);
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
