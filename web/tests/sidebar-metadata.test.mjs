import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileSidebarConversations } from '../src/sidebarConversationMetadata.ts';

const row=(id,extra={})=>({id,hostId:'6v',backend:'codex',title:id,status:'idle',project:null,updatedAt:1,messages:[],...extra});
test('streamed message changes retain sidebar metadata and ignore attached conversations',()=>{
  const first=row('a'), second=row('b',{backend:'dsh'});
  const metadata=reconcileSidebarConversations([],[first,second]);
  assert.equal(reconcileSidebarConversations(metadata,[{...first,messages:[{id:'m',role:'assistant',content:'stream'}]},second,row('child',{attachedToThreadId:'a'})]),metadata);
  const updated=reconcileSidebarConversations(metadata,[{...first,status:'running'},second]);
  assert.notEqual(updated,metadata);
  assert.equal(updated[0].status,'running');
  assert.equal(metadata[0].status,'idle');
  assert.notEqual(reconcileSidebarConversations(metadata,[second,first]),metadata);
  assert.notEqual(reconcileSidebarConversations(metadata,[first]),metadata);
  assert.notEqual(reconcileSidebarConversations(metadata,[first,{...second,backend:'codex'}]),metadata);
});
