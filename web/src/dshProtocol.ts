import { obj, type NativeModel, type NativeGoal, type NativeQueueEntry } from './nativeProtocol.ts';
import type { Conversation, HostId, Message } from './types';
import type { NativeProject } from './nativeProtocol';
import type { ContextWindowUsage } from '../../shared/contextUsage';

const validDshSessionId = (id: string) => /^session-[0-9a-f-]{36}$/i.test(id);
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const str = (v: unknown) => typeof v === 'string' ? v : '';
const n = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const modelKey = (provider: string, model: string) => JSON.stringify([provider, model]);
export function dshModelSelection(id: string) {
  const parts: unknown = JSON.parse(id);
  if (!Array.isArray(parts) || parts.length !== 2 || !parts.every(p => typeof p === 'string' && p)) throw Error('DSH_MODEL_INVALID');
  return { provider: parts[0] as string, model: parts[1] as string };
}
export function dshModels(raw: unknown): NativeModel[] {
  const catalog = obj(raw), def = obj(catalog.default);
  return array(catalog.groups).flatMap(g => {
    const group = obj(g), provider = str(group.id);
    return array(group.models).flatMap(m => {
      const model = obj(m), id = str(model.id), reasoning = obj(model.reasoning);
      if (!provider || !id) return [];
      return [{ id: modelKey(provider, id), name: str(model.name) || id,
        isDefault: def.provider === provider && def.model === id,
        efforts: array(reasoning.efforts).map(e => str(obj(e).id)).filter(Boolean),
        defaultEffort: str(reasoning.defaultEffort) || null }];
    });
  });
}
function selection(values: Record<string, unknown>) {
  const s = obj(values.modelSelection), selected = obj(s.next ?? s.lastUsed);
  const provider = str(selected.provider), model = str(selected.model);
  return { model: provider && model ? modelKey(provider, model) : null, reasoningEffort: str(selected.reasoningEffort) || null };
}
export const dshProjectId = (workspaceId: string) => 'dsh-' + workspaceId;
export const isDshProjectId = (id: unknown) => typeof id === 'string' && /^dsh-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
export function dshProjects(raw: unknown, hostId: HostId): NativeProject[] {
  return array(obj(obj(raw).workspaces).items).flatMap((row,position) => {
    const w=obj(row), id=str(w.workspaceId), path=str(w.path), title=str(w.title);
    return isDshProjectId(dshProjectId(id)) && path && title ? [{id:dshProjectId(id),hostId,name:title,roots:[path],position,agent:'dsh'}] : [];
  });
}
export function dshConversations(raw: unknown, hostId: HostId): Conversation[] {
  const response = obj(raw), workspaces = obj(response.workspaces);
  const archived = new Set(array(workspaces.archivedSessionIds));
  const memberships = new Map<string, string>();
  for (const item of array(workspaces.items)) {
    const w = obj(item), workspaceId = str(w.workspaceId);
    if (isDshProjectId(dshProjectId(workspaceId))) for (const id of array(w.sessionIds)) if (typeof id === 'string') memberships.set(id,dshProjectId(workspaceId));
  }
  return array(obj(response.sessions).items).flatMap(row => {
    const r = obj(row), id = str(r.sessionId), values = obj(obj(r.projections).values);
    if (!validDshSessionId(id) || r.origin === 'subagent') return [];
    const running = r.running === true;
    return [{ id, hostId, backend:'dsh' as const, project: memberships.get(id) ?? null, cwd:str(r.cwd)||str(values.workingDirectory)||null,
      title:str(values.title)||'DSH 新对话', ...selection(values), updatedAt:n(r.updatedAt)??0,
      status:running?'running' as const:'idle' as const, archived:archived.has(id), running, messages:[] }];
  });
}
export type DshJournal = { records: Record<string, unknown>[]; cursor: number; hasMore: boolean;
  projections: Record<string, unknown>; attempt: { id:string; turn:number; step:number; revision:number; nextIndex:number; chunks:unknown[] } | null };
// A live append knows its immediate predecessor; full snapshots and prepended
// pages deliberately have no predecessor and rebuild the canonical projection.
const recordParents = new WeakMap<DshJournal['records'], DshJournal['records']>();
export function dshSnapshot(value: unknown): DshJournal {
  const v = obj(value), a = obj(obj(v.assistantStream).activeAttempt);
  return { records:array(v.records).map(r=>obj(obj(r).event)).filter(e=>n(e.seq)!==undefined), cursor:n(v.cursor)??-1,
    hasMore:v.hasMore===true, projections:obj(obj(v.projections).values),
    attempt:str(a.attemptId)?{id:str(a.attemptId),turn:n(a.turn)??0,step:n(a.step)??0,revision:n(obj(v.assistantStream).revision)??0,nextIndex:n(a.nextIndex)??0,chunks:array(a.stream)}:null };
}
/** Merge a strictly older native page into the latest journal, retaining live deltas. */
export function prependDshPage(journal:DshJournal,older:DshJournal):DshJournal {
  const before=n(journal.records[0]?.seq);
  if(before===undefined||!journal.hasMore)throw Error('DSH_HISTORY_CURSOR');
  const records=older.records.filter(e=>Number(e.seq)<before);
  if(!records.length||records.some((e,i)=>i>0&&Number(e.seq)<=Number(records[i-1].seq)))throw Error('DSH_HISTORY_CURSOR');
  return {...journal,records:[...records,...journal.records],hasMore:older.hasMore};
}
export function dshFrame(journal: DshJournal, value: unknown): DshJournal {
  const v=obj(value);
  if(v.type==='event'){
    const event=obj(v.event), seq=n(event.seq);
    if(seq===undefined||seq<=journal.cursor)return journal;
    const a=journal.attempt;
    const d=obj(event.data);
    const settle=a && ['assistant/message','assistant/attempt'].includes(str(event.type)) && d.turn===a.turn && d.step===a.step;
    const records = [...journal.records,event];
    if (canonicalHistory.has(journal.records)) recordParents.set(records, journal.records);
    return {...journal, cursor:seq, records, attempt:settle?null:a};
  }
  if(v.type==='assistant-stream'){
    const f=obj(v.frame), id=str(f.attemptId);
    if(!id)return journal;
    if(f.type==='start')return {...journal,attempt:{id,turn:n(f.turn)??0,step:n(f.step)??0,revision:n(f.revision)??0,nextIndex:0,chunks:[]}};
    const a=journal.attempt;
    if(!a||a.id!==id||n(f.revision)===undefined||Number(f.revision)<a.revision)return journal;
    if(f.type==='chunk'&&f.index===a.nextIndex)return {...journal,attempt:{...a,nextIndex:a.nextIndex+1,revision:Number(f.revision),chunks:[...a.chunks,f.chunk]}};
    if(f.type==='end'&&obj(f.outcome).kind==='abandoned')return {...journal,attempt:null};
  }
  return journal;
}
function renderBlocks(blocks: unknown[], key: string, turnId: string, time: number|undefined, complete: boolean): Message[] {
  const messages:Message[]=[];
  for(const [i,raw] of blocks.entries()){
    const b=obj(raw), content=str(b.text);
    if(b.type==='image'&&str(obj(b.attachment).attachmentId)){messages.push({id:key+'-'+i,role:'assistant',content:'',turnId,timestampMs:time,complete,images:[{itemId:str(obj(b.attachment).attachmentId),imageIndex:0}]});continue;}
    if(!content||!['text','reasoning'].includes(str(b.type)))continue;
    messages.push({ id:key+'-'+i,role:'assistant',content,turnId,timestampMs:time,complete,
      ...(b.type==='reasoning'?{kind:'reasoning' as const,reasoningText:content}:{}) });
  }
  return messages;
}
function liveBlocks(chunks: unknown[]): unknown[] {
  const blocks:Record<string,unknown>[]=[];
  for(const raw of chunks){
    const c=obj(raw), i=n(c.index);
    if(i===undefined||!Number.isInteger(i)||i<0||i>1024)continue;
    if(c.type==='block-start')blocks[i]={type:c.blockType,text:''};
    else if(c.type==='text-delta'||c.type==='reasoning-delta'){
      const type=c.type==='text-delta'?'text':'reasoning';
      blocks[i]={type,text:(blocks[i]?.type===type?str(blocks[i]?.text):'')+str(c.text)};
    }else if(c.type==='block-end'&&c.block)blocks[i]=obj(c.block);
  }
  return blocks.filter(Boolean);
}
type CanonicalHistory = { turn:number; activeTurnId:string|null; runningSinceMs:number|null; messages:Message[]; tools:Map<string,number> };
const canonicalHistory = new WeakMap<DshJournal['records'], CanonicalHistory>();
function projectRecords(records: DshJournal['records']): CanonicalHistory {
  const cached=canonicalHistory.get(records);
  if(cached)return cached;
  const parent=recordParents.get(records), previous=parent&&canonicalHistory.get(parent);
  // A page may start within a turn, before the first explicit turn/start.
  let firstTurn=0;
  if(!previous)for(const e of records){if(e.type==='turn/start')break;const t=n(obj(e.data).turn);if(t!==undefined){firstTurn=t;break;}}
  let turn=previous?.turn??firstTurn, activeTurnId=previous?.activeTurnId??null, runningSinceMs=previous?.runningSinceMs??null;
  const messages:Message[]=previous?[...previous.messages]:[];
  let tools=previous?.tools??new Map<string,number>();
  for(let offset=previous?parent!.length:0;offset<records.length;offset++){
    const e=records[offset];
    const d=obj(e.data), type=str(e.type), seq=n(e.seq), time=n(e.time);
    if(seq===undefined)continue;
    const turnId='dsh-turn-'+(n(d.turn)??turn), id='dsh-event-'+seq;
    if(type==='turn/start'){turn=n(d.turn)??turn;activeTurnId='dsh-turn-'+turn;runningSinceMs=time??null;continue;}
    if(type==='turn/end'){
      const reason=obj(d.reason), kind=str(reason.kind)||str(d.reason);
      const status=['error','failed'].includes(kind)?'failed':['cancelled','interrupted','aborted'].includes(kind)?'interrupted':'completed';
      let last=true;
      // Replace only this turn's objects; a previous rendered snapshot is immutable.
      for(let i=messages.length-1;i>=0;i--){
        const m=messages[i];if(m.turnId!==turnId)continue;
        messages[i]={...m,turnStatus:status,complete:true,...(last?{nativeEndSeq:seq}:{})};last=false;
      }
      activeTurnId=null;runningSinceMs=null;
      if(status==='failed')messages.push({id,role:'assistant',content:str(reason.message)||str(reason.error)||'DSH turn failed',kind:'turnError',turnId,turnStatus:status,complete:true,timestampMs:time,nativeEndSeq:seq});
      continue;
    }
    if(type==='user/message'){
      // Native DSH uses user-role events for model-facing context as well as
      // real input. Only an actual user source belongs in the user transcript.
      // Keep every event in the journal for paging, turn boundaries and Fork.
      if(obj(d.source).kind!=='user')continue;
      const parts=array(d.content).map(obj);
      const images=parts.flatMap(b=>b.type==='image'&&str(obj(b.attachment).attachmentId)?[{itemId:str(obj(b.attachment).attachmentId),imageIndex:0}]:[]);
      const files=parts.flatMap((b,i)=>b.type==='file'?[{itemId:id,fileIndex:i,name:str(b.name)||str(obj(b.file).name)||'file',path:''}]:[]);
      messages.push({id:str(d.id)||id,nativeEventSeq:seq,role:'user',content:parts.filter(b=>b.type==='text').map(b=>str(b.text)).join('\n'),turnId,timestampMs:time,complete:true,...(images.length?{images}:{}),...(files.length?{files}:{})});
    }else if(type==='assistant/message'){
      messages.push(...renderBlocks(array(obj(d.message).content),str(obj(d.message).id)||id,turnId,time,true));
    }else if(type==='tool/call'){
      const call=str(d.callId);
      if(call){if(tools===previous?.tools)tools=new Map(tools);tools.set(call,messages.length);}
      messages.push({id,role:'assistant',kind:'tool',activityType:'dynamicToolCall',title:str(d.name)||'Tool',toolName:str(d.name),
        content:str(d.name)||'Tool',detail:typeof d.arguments==='string'?d.arguments:JSON.stringify(d.arguments??{}),turnId,timestampMs:time,status:'inProgress',complete:false});
    }else if(type==='tool/result'){
      const at=tools.get(str(d.callId));
      if(at!==undefined){const old=messages[at];messages[at]={...old,detail:JSON.stringify(d.result??d).slice(0,20000),status:'completed',complete:true};}
    }
  }
  const state={turn,activeTurnId,runningSinceMs,messages,tools};
  canonicalHistory.set(records,state);
  recordParents.delete(records);
  return state;
}
/** Native journal events, not fabricated Codex items. Streaming chunks reuse the canonical history. */
export function dshHistory(journal: DshJournal): { messages:Message[]; running:boolean; activeTurnId:string|null; runningSinceMs:number|null } {
  const {messages,activeTurnId,runningSinceMs}=projectRecords(journal.records);
  const a=journal.attempt;
  const live=a?renderBlocks(liveBlocks(a.chunks),'dsh-live-'+a.id,'dsh-turn-'+a.turn,undefined,false):[];
  const active=activeTurnId??(a?'dsh-turn-'+a.turn:null);
  return {messages:live.length?[...messages,...live]:messages,running:active!==null,activeTurnId:active,runningSinceMs};
}
export function dshContext(values:Record<string,unknown>):ContextWindowUsage|null{
  const p=obj(values.contextPressure),used=n(p.pressureTokens)??n(p.projectedTokens),capacity=n(p.contextWindow);
  return used!==undefined&&used>=0&&capacity!==undefined&&capacity>0?{usedTokens:used,windowTokens:capacity}:null;
}
export function dshQueue(values:Record<string,unknown>):NativeQueueEntry[]{
  return [...array(obj(values.inbox)['next-turn']),...array(obj(values.inbox)['next-step'])].flatMap(row=>{
    const r=obj(row), id=str(r.id)||str(r.itemId), content=array(r.content).map(obj).filter(b=>b.type==='text').map(b=>str(b.text)).join('\n');
    return id&&content?[{id,text:content}]:[];
  });
}
export function dshGoal(values:Record<string,unknown>):NativeGoal|null{
  const view=obj(values.goal), goal=obj(view.goal), objective=str(goal.objective), phase=str(goal.phase);
  return objective?{objective,status:phase==='complete'?'complete':phase,tokenBudget:null,tokensUsed:0,timeUsedSeconds:0}:null;
}
export function dshProjectionModel(values:Record<string,unknown>){return selection(values);}
