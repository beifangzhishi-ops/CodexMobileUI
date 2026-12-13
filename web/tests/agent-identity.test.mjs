import test from 'node:test';
import assert from 'node:assert/strict';
import { agentIdentity, sendBackend, conversationIdentityKey, nativeThreadState } from '../src/agentIdentity.ts';

test('native catalog owns the backend even when an ID looks like another harness', () => {
  const id='session-12345678-1234-1234-1234-123456789abc';
  const identity=agentIdentity([{hostId:'6v',id,backend:'codex'},{hostId:'noha',id,backend:'dsh'}], [
    {hostId:'6v',id:'project-1',agent:'codex'}, {hostId:'6v',id:'project-2',agent:'dsh'},
  ]);
  assert.equal(identity.conversation('6v',id),'codex');
  assert.equal(identity.conversation('noha',id),'dsh');
  assert.equal(sendBackend(identity,'6v',id,'project-1','codex'),'codex');
  assert.equal(sendBackend(identity,'6v',null,'project-2','dsh'),'dsh');
  assert.throws(()=>sendBackend(identity,'6v',id,null,'dsh'),/PROJECT_AGENT_MISMATCH/);
  assert.throws(()=>sendBackend(identity,'6v',null,'project-2','codex'),/PROJECT_AGENT_MISMATCH/);
  assert.throws(()=>identity.conversation('6v','unknown'),/AGENT_IDENTITY_UNKNOWN/);
  assert.throws(()=>identity.project('noha','project-1'),/AGENT_IDENTITY_UNKNOWN/);
});

test('an ambiguous native identity is never guessed',()=>{
  const codex={hostId:'6v',id:'same',backend:'codex'},dsh={...codex,backend:'dsh'};
  const identity=agentIdentity([codex,dsh],[]);
  assert.throws(()=>identity.conversation('6v','same'),/AGENT_IDENTITY_AMBIGUOUS/);
  assert.equal(sendBackend(identity,'6v','same',null,'codex'),'codex');
  assert.equal(sendBackend(identity,'6v','same',null,'dsh'),'dsh');
  assert.notEqual(conversationIdentityKey(codex),conversationIdentityKey(dsh));
  const sources={codex:{'6v:same':1},dsh:{'6v:same':2}};
  assert.equal(nativeThreadState(sources,codex)['6v:same'],1);
  assert.equal(nativeThreadState(sources,dsh)['6v:same'],2);
});
