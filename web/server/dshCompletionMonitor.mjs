import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const DAY=86400000;
const validSession = id => typeof id==='string' && /^session-[0-9a-f-]{36}$/i.test(id);
const validSeq = n => Number.isSafeInteger(n)&&n>=0;
const recordsOf = page => Array.isArray(page?.records)?page.records.map(r=>r?.event).filter(e=>validSeq(e?.seq)):[];
const visibleText = content => Array.isArray(content)?content.filter(b=>b?.type==='text'&&typeof b.text==='string').map(b=>b.text.slice(0,2000)).join(' ').slice(0,4000):'';

/** Only native, root-owned durable turn/end records can publish a completion.
 * A fresh session fork must not replay its inherited parent's old turns. */
export function dshCompletionRecords(header, records, title, after, since) {
  if(!validSession(header?.id)||header.origin==='subagent'||!Number.isFinite(header.createdAt))return [];
  const output=[];
  let turn=null,preview='';
  for(const e of records){
    const d=e.data??{};
    if(e.type==='turn/start'){turn=d.turn;preview='';}
    if(e.type==='assistant/message'&&d.turn===turn&&e.surfaceOp==='append'){
      const text=visibleText(d.message?.content);if(text.trim())preview=text;
    }
    if(e.type!=='turn/end')continue;
    if(validSeq(e.seq)&&e.seq>after&&Number.isFinite(e.time)&&e.time>=Math.max(since,header.createdAt)&&e.time>Date.now()-7*DAY){
      const reason=d.reason?.kind;
      const status=reason==='completed'?'completed':['aborted','interrupted'].includes(reason)?'interrupted':['blocked','error','max-tokens'].includes(reason)?'failed':null;
      if(status)output.push({threadId:header.id,turnId:header.id+'-end-'+e.seq,status,title:typeof title==='string'?title:'DSH',preview:turn===d.turn?preview:'',at:e.time});
    }
    turn=null;preview='';
  }
  return output;
}

export class DshCompletionMonitor {
  constructor({host,path,emit,interval=5000}){
    this.host=host;this.path=path;this.emit=emit;this.interval=interval;
    this.peer=null;this.timer=null;this.inFlight=null;this.closed=false;this.dirty=new Set();this.observed=new Map();
    this.state=null;
  }
  enabled(){return existsSync(this.path);}
  enable(){
    if(this.state)return;
    if(this.enabled()){
      const v=JSON.parse(readFileSync(this.path,'utf8'));
      if(!Number.isFinite(v.since)||!v.cursors||typeof v.cursors!=='object'||Array.isArray(v.cursors))throw Error('DSH_NOTICE_STATE_INVALID');
      this.state={since:v.since,cursors:Object.fromEntries(Object.entries(v.cursors).filter(([id,seq])=>validSession(id)&&validSeq(seq)))};
    }else{this.state={since:Date.now(),cursors:{}};this.save();}
  }
  save(){
    mkdirSync(dirname(this.path),{recursive:true});
    const temp=this.path+'.partial';
    writeFileSync(temp,JSON.stringify(this.state),{mode:0o600});
    renameSync(temp,this.path);
  }
  start(){
    if(this.closed)return;
    this.enable();
    if(!this.inFlight&&!this.timer)this.schedule(0);
  }
  schedule(ms){
    if(this.closed)return;
    this.timer=setTimeout(()=>{this.timer=null;void this.run();},ms);this.timer.unref();
  }
  async run(){
    if(this.closed||this.inFlight)return;
    this.inFlight=this.tick();
    try{await this.inFlight;}catch{this.peer?.close();this.peer=null;this.observed.clear();}
    finally{this.inFlight=null;this.schedule(this.interval);}
  }
  async connect(){
    if(this.peer)return this.peer;
    const peer=await this.host.connect('none');
    if(this.closed){peer.close();throw Error('DSH_NOTICE_STOPPED');}
    this.peer=peer;
    peer.socket.once('close',()=>{if(this.peer===peer){this.peer=null;this.observed.clear();}});
    peer.stream('$events',{},frame=>{
      if(frame?.type==='emit'&&/^api-session\/(status|activity|added|error)$/.test(frame.event)){
        const id=typeof frame.args?.[0]==='string'?frame.args[0]:frame.args?.[0]?.sessionId;
        if(validSession(id))this.dirty.add(id);
      }
    },()=>{if(this.peer===peer){this.peer=null;peer.close();this.observed.clear();}});
    return peer;
  }
  async tick(){
    if(!this.state)throw Error('DSH_NOTICE_DISABLED');
    const peer=await this.connect();
    const list=await peer.call('session/list',{_request:{}},{timeout:10000});
    if(!Array.isArray(list?.items))throw Error('DSH_NOTICE_LIST');
    const now=Date.now(),since=Math.max(this.state.since,now-7*DAY);
    const rows=list.items.filter(r=>validSession(r.sessionId)&&r.origin!=='subagent'&&r.formatStatus!=='migration-required');
    const roots=new Set(rows.map(r=>r.sessionId));
    for(const id of this.dirty)if(!roots.has(id))this.dirty.delete(id);
    for(const id of this.observed.keys())if(!roots.has(id))this.observed.delete(id);
    const eligible=rows.filter(r=>{
      const id=r.sessionId,old=this.observed.get(id);
      return r.running===true||old?.running||this.dirty.has(id)||
        (!old&&Object.hasOwn(this.state.cursors,id))||
        (r.updatedAt>=since&&(!old||old.updatedAt!==r.updatedAt||now-old.checked>=60000));
    }).sort((a,b)=>(this.dirty.has(b.sessionId)?1:0)-(this.dirty.has(a.sessionId)?1:0)||(this.observed.get(a.sessionId)?.checked??0)-(this.observed.get(b.sessionId)?.checked??0));
    for(const row of eligible.slice(0,16)){
      if(this.closed||this.peer!==peer)return;
      const id=row.sessionId;
      this.dirty.delete(id);
      try{
        await this.scan(peer,id,since);
        this.observed.set(id,{running:row.running===true,updatedAt:row.updatedAt,checked:now});
      }catch{this.dirty.add(id);}
    }
  }
  async scan(peer,id,since){
    const after=this.state.cursors[id]??-1;
    const address={kind:'session',sessionId:id};
    const snapshot=await peer.first('session/follow',{request:{address,maxMessages:30}},10000);
    if(snapshot?.type!=='snapshot'||snapshot.header?.id!==id||snapshot.header.origin==='subagent'||!Number.isSafeInteger(snapshot.cursor))throw Error('DSH_NOTICE_SNAPSHOT');
    if(snapshot.cursor<=after)return;
    let records=recordsOf(snapshot),more=snapshot.hasMore===true;
    // Fetch earlier pages when a turn began before the last cursor, so its
    // final text can be attributed without reading unrelated older replies.
    const covered=()=>records.length>0&&(
      records[0].seq<=after&&records.some(e=>e.type==='turn/start'&&e.seq<=after)||
      records.some(e=>e.type==='turn/start'&&Number.isFinite(e.time)&&e.time<since));
    for(let i=0;more&&!covered()&&i<40;i++){
      const beforeSeq=records[0]?.seq;
      if(!validSeq(beforeSeq))throw Error('DSH_NOTICE_CURSOR');
      const page=await peer.call('session/page',{request:{address,throughSeq:snapshot.cursor,beforeSeq,maxMessages:100}},{timeout:10000});
      const older=recordsOf(page);
      if(!older.length||older[0].seq>=beforeSeq)throw Error('DSH_NOTICE_CURSOR');
      records=[...older.filter(e=>e.seq<beforeSeq),...records];more=page.hasMore===true;
    }
    if(more&&!covered())throw Error('DSH_NOTICE_HISTORY_LIMIT');
    for(const event of dshCompletionRecords(snapshot.header,records,snapshot.projections?.values?.title,after,since))await this.emit(event);
    this.state.cursors[id]=snapshot.cursor;
    try{this.save();}catch(error){if(after<0)delete this.state.cursors[id];else this.state.cursors[id]=after;throw error;}
  }
  async stop(){
    this.closed=true;clearTimeout(this.timer);this.timer=null;this.peer?.close();this.peer=null;
    await this.inFlight?.catch(()=>{});
  }
}
