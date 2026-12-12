import test from 'node:test';
import assert from 'node:assert/strict';
import { dshSnapshot, dshFrame, dshHistory, dshConversations, dshProjects } from '../src/dshProtocol.ts';

const user=(seq,kind,text,parts)=>({type:'user/message',seq,time:1000+seq,data:{
  id:'input-'+seq,role:'user',source:{kind,...(kind==='user'?{rpcId:'request-'+seq}:{})},
  content:parts??[{type:'text',text}],
}});
const start={type:'turn/start',seq:0,time:1000,data:{turn:1}};
const assistant={type:'assistant/message',seq:5,time:1005,data:{turn:1,step:1,message:{id:'answer',content:[{type:'text',text:'Received'}]}}};
const end={type:'turn/end',seq:6,time:1006,data:{turn:1,reason:{kind:'completed'}}};
const record=event=>({type:'event',event});
const snapshot=events=>dshSnapshot({records:events.map(record),cursor:events.at(-1).seq,hasMore:false});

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
