import React from 'react';
import { createRoot } from 'react-dom/client';
import { PluginManager } from '../../src/PluginManager';
import '../../src/desktop.css';

const installed={id:'installed@catalog',title:'Installed plugin',description:'Ready now',group:'catalog',version:'1',installed:true,enabled:true,actions:['disable','uninstall'],notice:''};
const market=Array.from({length:125},(_,i)=>({...installed,id:'p'+i+'@catalog',title:'Market plugin '+i,description:'',installed:false,enabled:false,actions:['install']}));
const calls:Record<string,unknown>[]=[];
let release!:()=>void;
const gate=new Promise<void>(resolve=>{release=resolve;});
Object.assign(window,{fixturePluginCalls:calls,fixtureReleaseMarket:release});
async function request(_host:string,_method:string,p:Record<string,unknown>){
  calls.push(p);
  if(p.action==='listInstalled')return {items:[installed],partial:false};
  if(p.action!=='listMarket')throw Error('Unexpected request');
  await gate;
  const q=String(p.query).toLowerCase();
  const matches=market.filter(x=>x.title.toLowerCase().includes(q));
  const page=Math.min(Number(p.page),Math.max(0,Math.ceil(matches.length/50)-1));
  return {items:matches.slice(page*50,page*50+50),total:matches.length,page,pageSize:50,partial:false};
}
const ignore=()=>{};
createRoot(document.getElementById('root')!).render(<div style={{maxWidth:650,padding:16,margin:'auto'}}><PluginManager host="6v" backend="codex" online request={request} dshRequest={request} onBusy={ignore}/></div>);
