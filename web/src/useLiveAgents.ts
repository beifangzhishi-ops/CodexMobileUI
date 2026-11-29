import { useCallback, useState } from 'react';
import { useLiveCodex, type SendOptions } from './useLiveCodex';
import { useDshAgent } from './useDshAgent';
import { isDshSession } from './dshProtocol';
import type { HostId } from './types';
import { obj } from './nativeProtocol';

export function useLiveAgents(){
  const codex=useLiveCodex();
  const [enabled,setEnabled]=useState(false);
  const dsh=useDshAgent(codex.hosts,codex.projects,enabled);
  const native=useCallback((host:HostId,method:string,id:string,extra:Record<string,unknown>={})=>dsh.request(host,method,{sessionId:id,...extra}),[dsh.request]);
  const request=useCallback((host:HostId,method:string,params:Record<string,unknown>={},timeout?:number)=>{
      if(typeof params.threadId==='string'&&isDshSession(params.threadId)){
        if(method==='thread/archive'||method==='thread/unarchive')return native(host,'archive',params.threadId,{archived:method==='thread/archive'});
        return Promise.reject(Error('DSH_OPERATION_UNSUPPORTED'));
      }
      return codex.request(host,method,params,timeout);
    },[native,codex.request]);
  const approval=codex.approval??(dsh.approval?{...dsh.approval,id:0}:null);
  return {...codex,dsh,enableDsh:()=>setEnabled(true),
    conversations:[...codex.conversations,...dsh.conversations],
    approval,
    select:(host:HostId,id:string,hit?:Parameters<typeof codex.select>[2])=>isDshSession(id)?dsh.select(host,id):codex.select(host,id,hit),
    readThread:(host:HostId,id:string)=>isDshSession(id)?dsh.select(host,id):codex.readThread(host,id),
    refresh:async(host:HostId)=>{await codex.refresh(host);if(dsh.status[host]==='online')await dsh.refresh(host);},
    request,
    send:(host:HostId,id:string|null,project:string|null,value:string,options:SendOptions&{backend?:'codex'|'dsh'}):ReturnType<typeof codex.send>=>
      (isDshSession(id)||(!id&&options.backend==='dsh'))?dsh.send(host,id,project,value,options):codex.send(host,id,project,value,options),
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
    replyApproval:(decision:'accept'|'decline')=>codex.approval?codex.replyApproval(decision):dsh.replyApproval(decision),
  };
}

