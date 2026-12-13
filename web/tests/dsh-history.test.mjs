import test from 'node:test';
import assert from 'node:assert/strict';
import { dshSnapshot, dshFrame, dshHistory, dshConversations, dshProjects, prependDshPage } from '../src/dshProtocol.ts';

const user=(seq,kind,text,parts)=>({type:'user/message',seq,time:1000+seq,data:{
  id:'input-'+seq,role:'user',source:{kind,...(kind==='user'?{rpcId:'request-'+seq}:{})},
  content:parts??[{type:'text',text}],
}});
const start={type:'turn/start',seq:0,time:1000,data:{turn:1}};
const assistant={type:'assistant/message',seq:5,time:1005,data:{turn:1,step:1,message:{id:'answer',content:[{type:'text',text:'Received'}]}}};
const end={type:'turn/end',seq:6,time:1006,data:{turn:1,reason:{kind:'completed'}}};
const record=event=>({type:'event',event});
const snapshot=events=>dshSnapshot({records:events.map(record),cursor:events.at(-1).seq,hasMore:false});

test('older history loads on demand without discarding live events or changing the cursor',()=>{
  const recent={...snapshot([assistant]),hasMore:true};
  const live=dshFrame(recent,record(end));
  const older=snapshot([start,user(1,'user','question')]);
  assert.equal(dshHistory(live).messages.length,1);
  const full=prependDshPage(live,older);
  assert.equal(full.cursor,end.seq);assert.equal(full.hasMore,false);
  assert.deepEqual(dshHistory(full),dshHistory(snapshot([start,user(1,'user','question'),assistant,end])));
  assert.throws(()=>prependDshPage(recent,snapshot([assistant])),/DSH_HISTORY_CURSOR/);
});

test('DSH history hides native runtime, skill and time context while retaining real user and assistant messages',()=>{
  const events=[start,user(1,'user','Reply received'),user(2,'runtime-context','runtime'),
    user(3,'skill-catalog','skills'),user(4,'time-context','clock'),assistant,end];
  const journal=snapshot(events);
  const history=dshHistory(journal);
  assert.deepEqual(history.messages.map(m=>[m.role,m.content]),[['user','Reply received'],['assistant','Received']]);
  assert.equal(history.messages.at(-1).nativeEndSeq,6);
  assert.equal(history.running,false);
  assert.equal(journal.records.length,events.length);
});

test('DSH live updates and history share the source filter without suppressing real text or attachments',()=>{
  let journal=snapshot([start]);
  const parts=[{type:'text',text:'Current runtime context. This is my own text.'},
    {type:'image',attachment:{attachmentId:'image-1'}},{type:'file',name:'notes.txt'}];
  for(const event of [user(1,'user','',parts),user(2,'skill-invocation','injected skill'),
    user(3,'user-approval','internal approval'),user(4,'future-context','unknown context')]){
    journal=dshFrame(journal,record(event));
  }
  const history=dshHistory(journal);
  assert.equal(history.messages.length,1);
  assert.equal(history.messages[0].content,parts[0].text);
  assert.equal(history.messages[0].images[0].itemId,'image-1');
  assert.equal(history.messages[0].files[0].name,'notes.txt');
  assert.equal(history.running,true);
});

test('DSH projects and session membership come only from native workspace records', () => {
  const id='session-12345678-1234-1234-1234-123456789abc';
  const ungrouped='session-abcdef01-1234-1234-1234-123456789abc';
  const workspaceId='12345678-1234-1234-1234-123456789abc';
  const raw={sessions:{items:[{sessionId:id,cwd:'C:/repo'},{sessionId:ungrouped,cwd:'C:/repo'}]},workspaces:{items:[{workspaceId,title:'Repo',path:'C:/repo',sessionIds:[id]}]}};
  assert.deepEqual(dshProjects(raw,'6v'),[{id:'dsh-'+workspaceId,hostId:'6v',agent:'dsh',name:'Repo',roots:['C:/repo'],position:0}]);
  assert.equal(dshConversations(raw,'6v')[0].project,'dsh-'+workspaceId);
  assert.equal(dshConversations(raw,'6v')[1].project,null);
});

test('streaming reuses canonical messages; settling a turn does not mutate old snapshots',()=>{
  let journal=snapshot([start,user(1,'user','first'),assistant]);
  const initial=dshHistory(journal);
  const stream=frame=>({type:'assistant-stream',frame});
  journal=dshFrame(journal,stream({type:'start',attemptId:'a',turn:1,step:2,revision:1}));
  journal=dshFrame(journal,stream({type:'chunk',attemptId:'a',revision:1,index:0,chunk:{type:'block-start',index:0,blockType:'text'}}));
  journal=dshFrame(journal,stream({type:'chunk',attemptId:'a',revision:1,index:1,chunk:{type:'text-delta',index:0,text:'a'}}));
  const partial=dshHistory(journal);
  journal=dshFrame(journal,stream({type:'chunk',attemptId:'a',revision:1,index:2,chunk:{type:'text-delta',index:0,text:'b'}}));
  const next=dshHistory(journal);
  assert.equal(partial.messages[0],initial.messages[0]);
  assert.equal(next.messages[1],initial.messages[1]);
  assert.equal(partial.messages.at(-1).content,'a');
  assert.equal(next.messages.at(-1).content,'ab');
  journal=dshFrame(journal,record({type:'assistant/message',seq:6,data:{turn:1,step:2,message:{id:'settled',content:[{type:'text',text:'ab'}]}}}));
  const settled=dshHistory(journal);
  assert.equal(settled.messages[0],initial.messages[0]);
  journal=dshFrame(journal,record({...end,seq:7}));
  const completed=dshHistory(journal);
  assert.equal(initial.messages[0].turnStatus,undefined);
  assert.equal(settled.messages.at(-1).nativeEndSeq,undefined);
  assert.equal(completed.messages.at(-1).nativeEndSeq,7);
  assert.equal(completed.running,false);
  // A full replay of the same journal must be identical to the incremental path.
  assert.deepEqual(completed,dshHistory({...journal,records:[...journal.records]}));
});

test('incremental tool result and prepended pages preserve full replay semantics',()=>{
  const call={type:'tool/call',seq:2,data:{turn:1,callId:'c',name:'read',arguments:{file:'x'}}};
  const result={type:'tool/result',seq:3,data:{turn:1,callId:'c',result:'ok'}};
  let journal=snapshot([start,user(1,'user','first'),call]);
  const pending=dshHistory(journal);
  journal=dshFrame(journal,record(result));
  const finished=dshHistory(journal);
  assert.equal(pending.messages.at(-1).status,'inProgress');
  assert.equal(finished.messages.at(-1).status,'completed');
  assert.equal(pending.messages[0],finished.messages[0]);
  assert.deepEqual(finished,dshHistory({...journal,records:[...journal.records]}));
  const recent=snapshot([call,result]);
  dshHistory(recent);
  const paged={...recent,records:[start,user(1,'user','first'),...recent.records]};
  assert.deepEqual(dshHistory(paged),finished);
});
