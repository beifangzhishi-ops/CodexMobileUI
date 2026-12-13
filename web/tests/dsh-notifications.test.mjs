import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DshCompletionMonitor,dshCompletionRecords } from '../server/dshCompletionMonitor.mjs';
import { NotificationFeed } from '../server/notificationFeed.mjs';

const id='session-12345678-1234-1234-1234-123456789abc';
const now=Date.now();
const header={id,createdAt:now-10000};
const rec=(seq,type,data,time=now-100)=>({seq,type,data,time,surfaceOp:'append'});
const records=[
 rec(1,'turn/start',{turn:1}),rec(2,'assistant/message',{turn:1,message:{content:[{type:'text',text:'First response'},{type:'reasoning',text:'private'}]}}),
 rec(3,'tool/result',{turn:1,result:'tool output'}),rec(4,'turn/end',{turn:1,reason:{kind:'completed'}}),
 rec(5,'turn/start',{turn:2}),rec(6,'turn/end',{turn:2,reason:{kind:'error'}}),
];
test('DSH completion extraction never includes reasoning, tool text, old answers or child/fork history',()=>{
 const found=dshCompletionRecords(header,records,'Title',0,now-1000);
 assert.deepEqual(found.map(e=>[e.turnId,e.status,e.preview]),[[id+'-end-4','completed','First response'],[id+'-end-6','failed','']]);
 assert.deepEqual(dshCompletionRecords({...header,origin:'subagent'},records,'Title',0,now-1000),[]);
 assert.deepEqual(dshCompletionRecords({...header,createdAt:now},records,'Title',0,now-1000),[]);
 assert.deepEqual(dshCompletionRecords(header,records,'Title',4,now-1000).map(e=>e.turnId),[id+'-end-6']);
 assert.deepEqual(dshCompletionRecords(header,[rec(7,'turn/end',{turn:3,reason:{kind:'forked'}})],'Title',0,now-1000),[]);
});
test('native DSH notification feed persists and deduplicates remote cursor without changing reminder cursor',()=>{
 const dir=mkdtempSync(join(tmpdir(),'dsh-notice-'));
 try{
   const path=join(dir,'feed.json'),feed=new NotificationFeed(path);
   const [event]=dshCompletionRecords(header,records,'Title',0,now-1000);
   feed.observeDsh('6v',event);feed.observeDsh('6v',event);
   feed.observeDshBatch('noha',[{...event,hostId:'6v',seq:1},{...event,hostId:'noha',seq:2}]);
   assert.equal(feed.events.length,2);
   assert.equal(feed.dshCursors.noha,2);
   assert.equal(feed.reminderCursors.noha,undefined);
   const restored=new NotificationFeed(path);
   restored.observeDshBatch('noha',[{...event,hostId:'noha',seq:2}]);
   assert.equal(restored.events.length,2);
   assert.equal(restored.events[1].preview,'First response');
   assert.equal(restored.events[1].backend,'dsh');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('monitor scans real journal pages, persists cursor only after publication and resumes without replay',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'dsh-monitor-'));
 try{
   const path=join(dir,'monitor.json');
   const emitted=[];
   const calls=[];
   const peer={
     first:async()=>({type:'snapshot',header,cursor:6,records:records.slice(3).map(event=>({event})),hasMore:true,projections:{values:{title:'Title'}}}),
     call:async(method,args)=>{calls.push([method,args]);return {records:records.slice(0,3).map(event=>({event})),hasMore:false};}
   };
   const monitor=new DshCompletionMonitor({host:{},path,emit:e=>emitted.push(e)});
   monitor.enable();monitor.state.since=now-1000;
   await monitor.scan(peer,id,monitor.state.since);
   assert.equal(calls.length,1);
   assert.equal(emitted.length,2);
   assert.equal(JSON.parse(readFileSync(path,'utf8')).cursors[id],6);
   const restored=new DshCompletionMonitor({host:{},path,emit:e=>emitted.push(e)});
   restored.enable();await restored.scan(peer,id,restored.state.since);
   assert.equal(emitted.length,2);
   const failing=new DshCompletionMonitor({host:{},path:join(dir,'fail.json'),emit:()=>{throw Error('write failed');}});
   failing.enable();failing.state.since=now-1000;
   await assert.rejects(failing.scan(peer,id,failing.state.since),/write failed/);
   assert.equal(failing.state.cursors[id],undefined);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
