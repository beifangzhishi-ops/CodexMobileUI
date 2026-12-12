import { randomUUID } from 'node:crypto';
import { resolve, normalize } from 'node:path';
import { realpath, lstat } from 'node:fs/promises';
import { validDshProjectId, dshWorkspace } from './dshWorkspaces.mjs';

const record=v=>v&&typeof v==='object'&&!Array.isArray(v);
const text=(v,n)=>typeof v==='string'&&v.trim().length>0&&v.length<=n&&!v.includes('\0');
const id=v=>typeof v==='string'&&/^session-[a-f0-9-]{36}$/i.test(v);
const pathKey=v=>typeof v==='string'?normalize(v).toLowerCase():'';
const req=request=>({request});
export const scheduledDshSessions=new Set();
export function validDshScheduledInput(v){
  return record(v)&&Object.keys(v).every(k=>['action','projectId','taskId','workspaceMode','prompt','threadId','model','effort','permissionMode','timeZone'].includes(k))&&
    ['check','run'].includes(v.action)&&validDshProjectId(v.projectId)&&/^[a-f0-9-]{36}$/.test(v.taskId??'')&&['project','worktree'].includes(v.workspaceMode)&&text(v.prompt,12000)&&
    (v.threadId===null||id(v.threadId))&&(v.model===null||text(v.model,512))&&(v.effort===null||text(v.effort,80))&&
    ['read-only','workspace-write'].includes(v.permissionMode)&&text(v.timeZone,100);
}
function modelChoice(catalog,task){
  let selected;
  if(task.model!==null){try{selected=JSON.parse(task.model);}catch{throw Error('MODEL_NOT_FOUND');}}
  else selected=[catalog?.default?.provider,catalog?.default?.model];
  if(!Array.isArray(selected)||selected.length!==2||!selected.every(s=>typeof s==='string'&&s))throw Error('MODEL_NOT_FOUND');
  const [provider,model]=selected;
  const entry=catalog?.groups?.find(g=>g.id===provider)?.models?.find(m=>m.id===model);
  if(!entry)throw Error('MODEL_NOT_FOUND');
  if(task.effort&&!entry.reasoning?.efforts?.some(e=>e.id===task.effort))throw Error('EFFORT_NOT_SUPPORTED');
  return {provider,model,...(task.effort?{reasoningEffort:task.effort}:{})};
}
export async function checkDshScheduledSelection(peer,task){
  const model=modelChoice(await peer.call('session/modelCatalog'),task);
  const permissions=await peer.call('permissionPresets/catalog');
  if(!permissions?.options?.some(p=>p.value===task.permissionMode))throw Error('DSH_PERMISSION_UNAVAILABLE');
  if(task.threadId){
    const sessions=await peer.call('session/list',{_request:{}});
    const row=sessions?.items?.find(s=>s.sessionId===task.threadId&&s.origin!=='subagent');
    if(!row||row.formatStatus==='migration-required'||pathKey(row.cwd)!==pathKey(task.cwd))throw Error('THREAD_PROJECT_MISMATCH');
    if(task.action==='run'&&row.running)throw Error('DSH_SESSION_BUSY');
    const workspaces=await peer.first('workspace/follow');
    if(workspaces?.type!=='baseline'||workspaces.value?.archivedSessionIds?.includes(task.threadId))throw Error('DSH_SESSION_UNAVAILABLE');
  }
  return model;
}

/** A scheduler run is correlated to the native prompt source rpcId, not the
 * next arbitrary turn in a reused conversation. */
export function trackScheduledTurn(requestId,onTurn,onEnd){
  let active=null,awaiting=false,matched=null,done=false;
  return event=>{
    if(done)return;
    const data=event?.data??{};
    if(event?.type==='turn/start'&&Number.isSafeInteger(data.turn)){
      active=data.turn;
      if(awaiting){matched=active;awaiting=false;onTurn(matched);}
    }
    if(matched===null&&!awaiting&&event?.type==='user/message'&&data.source?.kind==='user'&&data.source.rpcId===requestId){
      if(active!==null){matched=active;onTurn(matched);}
      else awaiting=true;
    }
    if(event?.type==='turn/end'){
      if(matched!==null&&data.turn===matched){
        done=true;
        onEnd(data.reason?.kind==='completed'?null:Error('DSH_TURN_FAILED'));
      }
      if(active===data.turn)active=null;
    }
  };
}

export async function executeDshScheduled(host,task,emit,signal,worktree){
  if(!validDshScheduledInput(task))throw Error('INVALID_TASK');
  const peer=await host.connect('none');
  let stop,ownedSession;
  try{
    const workspace=await dshWorkspace(peer,task.projectId);
    const root=await realpath(workspace.path);
    if(!(await lstat(root)).isDirectory())throw Error('PROJECT_ROOT_INVALID');
    let cwd=root;
    if(task.workspaceMode==='worktree'){
      if(!worktree)throw Error('WORKTREE_UNAVAILABLE');
      if(task.action==='run')cwd=await worktree.ensureTaskWorktree(root,task.taskId,worktree.stateDirectory);
      else {
        const git=await worktree.inspectGitProject(root);
        if(task.threadId)cwd=resolve(worktree.stateDirectory,'automation-worktrees',task.taskId,git.relativeProject);
      }
    }
    if(task.threadId&&task.workspaceMode==='project'&&!workspace.sessionIds?.includes(task.threadId))throw Error('THREAD_PROJECT_MISMATCH');
    const selection=await checkDshScheduledSelection(peer,{...task,cwd});
    if(task.action==='check')return;
    signal?.throwIfAborted();
    let sessionId=task.threadId;
    if(!sessionId){
      let workspaceId=workspace.workspaceId;
      if(task.workspaceMode==='worktree'){
        const value=await peer.call('workspace/create',req({path:cwd}));
        workspaceId=value?.workspace?.workspaceId;
        if(typeof workspaceId!=='string')throw Error('DSH_WORKSPACE_UNCONFIRMED');
      }
      const created=await peer.call('session/create',req({workspaceId}));
      sessionId=created?.sessionId;
      if(!id(sessionId))throw Error('DSH_CREATE_UNCONFIRMED');
    }
    if(scheduledDshSessions.has(sessionId))throw Error('DSH_SESSION_BUSY');
    scheduledDshSessions.add(sessionId);ownedSession=sessionId;
    if(task.threadId)await checkDshScheduledSelection(peer,{...task,cwd});
    emit({type:'thread',threadId:sessionId});
    await peer.call('session/selectModel',req({sessionId,...selection}));
    const permission=await peer.call('commands/execute',{agentId:sessionId,line:'/permission '+task.permissionMode,submittedAttachments:[]});
    if(permission?.result?.kind!=='success')throw Error('DSH_PERMISSION_UNCONFIRMED');
    const requestId=randomUUID();
    let readyResolve,readyReject,doneResolve,doneReject;
    const ready=new Promise((res,rej)=>{readyResolve=res;readyReject=rej;});
    const done=new Promise((res,rej)=>{doneResolve=res;doneReject=rej;});
    void ready.catch(()=>{});void done.catch(()=>{});
    let initial=true;
    const track=trackScheduledTurn(requestId,turn=>emit({type:'turn',threadId:sessionId,turnId:'dsh-turn-'+turn}),error=>error?doneReject(error):doneResolve());
    const fail=error=>{readyReject(error);doneReject(error);};
    stop=peer.stream('session/follow',req({address:{kind:'session',sessionId},maxMessages:30}),frame=>{
      if(initial){
        initial=false;
        if(frame?.type!=='snapshot'||frame.header?.id!==sessionId){fail(Error('DSH_SNAPSHOT_INVALID'));return;}
        if(frame.projections?.values?.permissions?.currentValue!==task.permissionMode){fail(Error('DSH_PERMISSION_UNCONFIRMED'));return;}
        const inbox=frame.projections?.values?.inbox;
        const values=frame.projections?.values;
        const goal=values?.goal?.goal??values?.goal;
        const lastBoundary=[...(frame.records??[])].reverse().find(r=>['turn/start','turn/end'].includes(r?.event?.type))?.event;
        if(lastBoundary?.type==='turn/start'||frame.assistantStream?.activeAttempt||values?.plan?.active||
          goal?.status==='active'||goal?.phase==='active'||(inbox?.['next-step']?.length??0)||(inbox?.['next-turn']?.length??0)){fail(Error('DSH_SESSION_BUSY'));return;}
        readyResolve();return;
      }
      if(frame?.type==='event')track(frame.event);
    },()=>fail(Error('DSH_STREAM_ENDED')));
    const timer=setTimeout(()=>fail(Error('DSH_TURN_COMPLETION_TIMEOUT')),30*60_000);
    const readyTimer=setTimeout(()=>fail(Error('DSH_SNAPSHOT_TIMEOUT')),15000);
    const abort=()=>fail(Error('DSH_SCHEDULE_DISCONNECTED'));
    signal?.addEventListener('abort',abort,{once:true});
    try{
      await ready;clearTimeout(readyTimer);
      signal?.throwIfAborted();
      const result=await peer.call('session/prompt',req({sessionId,requestId,mode:'queue',content:[{type:'text',text:task.prompt}],clientTimeZone:task.timeZone}),{timeout:60000});
      if(result?.accepted!==true)throw Error('DSH_PROMPT_UNCONFIRMED');
      await done;
    }finally{clearTimeout(timer);clearTimeout(readyTimer);signal?.removeEventListener('abort',abort);}
  }finally{if(ownedSession)scheduledDshSessions.delete(ownedSession);stop?.();peer.close();}
}
