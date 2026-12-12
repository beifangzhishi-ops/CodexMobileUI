import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Task } from './scheduler.js';
import type { SchedulerRunCallbacks } from './schedulerRunner.js';

/** The Gateway retains all task state. Only a local bearer-authenticated bridge
 * may access the independently owned DSH Web Host. Never retry a submitted run. */
export async function callDshScheduler(port:4190|4191,stateDirectory:string,task:Task,
  action:'check'|'run',callbacks?:SchedulerRunCallbacks):Promise<void>{
  const token=readFileSync(resolve(stateDirectory,'reminder-feed-token'),'utf8').trim();
  if(!/^[a-f0-9]{64}$/.test(token))throw Error('DSH_SCHEDULE_TOKEN_INVALID');
  const response=await fetch('http://127.0.0.1:'+port+'/internal/dsh-schedule',{
    method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    redirect:'error',
    body:JSON.stringify({action,projectId:task.projectId,taskId:task.id,workspaceMode:task.workspaceMode,prompt:task.prompt,threadId:task.conversationMode==='resume'?task.threadId:null,
      model:task.model,effort:task.effort,permissionMode:task.permissionMode,timeZone:task.timeZone}),
    signal:AbortSignal.timeout(action==='check'?120000:33*60000),
  });
  if(!response.ok||!response.body||!response.headers.get('content-type')?.startsWith('application/x-ndjson'))throw Error('DSH_SCHEDULE_UNAVAILABLE');
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let buffer='',threadId:string|null=null,turnId:string|null=null,done=false;
  try{
    for(;;){
      const chunk=await reader.read();
      if(chunk.done)break;
      buffer+=decoder.decode(chunk.value,{stream:true});
      if(buffer.length>65536)throw Error('DSH_SCHEDULE_RESPONSE_INVALID');
      let next:number;
      while((next=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,next);buffer=buffer.slice(next+1);
        const event=JSON.parse(line);
        if(done)throw Error('DSH_SCHEDULE_RESPONSE_INVALID');
        if(event.type==='error')throw Error(typeof event.reason==='string'&&/^[A-Z_]+$/.test(event.reason)?event.reason:'DSH_SCHEDULE_UNCONFIRMED');
        if(event.type==='thread'&&action==='run'&&!threadId&&typeof event.threadId==='string'&&/^session-[a-f0-9-]{36}$/i.test(event.threadId)){
          threadId=event.threadId as string;callbacks?.onThread(threadId);continue;
        }
        if(event.type==='turn'&&action==='run'&&threadId&&event.threadId===threadId&&!turnId&&typeof event.turnId==='string'&&/^dsh-turn-\d+$/.test(event.turnId)){
          turnId=event.turnId as string;callbacks?.onTurn(threadId,turnId);continue;
        }
        if(event.type==='done'&&(action==='check'||threadId&&turnId)){done=true;continue;}
        throw Error('DSH_SCHEDULE_RESPONSE_INVALID');
      }
    }
    if(!done||buffer.trim())throw Error('DSH_SCHEDULE_UNCONFIRMED');
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
