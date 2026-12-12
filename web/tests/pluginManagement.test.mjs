import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexPluginManager,manageDshPlugins,validPluginManagement } from '../server/pluginManagement.mjs';
import { validDshRequest } from '../server/dshBridge.mjs';

const plugin={id:'probe.example@catalog',name:'probe.example',installed:true,enabled:true,availability:'AVAILABLE',installPolicy:'AVAILABLE',interface:{displayName:'Example'}};
function codexFixture(p=plugin,m={name:'catalog',path:'C:\\owned\\marketplace.json'}){
  const calls=[];
  const request=async(method,args)=>{
    calls.push([method,args]);
    if(['plugin/list','plugin/installed'].includes(method))return {marketplaces:[{...m,plugins:[p]}],marketplaceLoadErrors:[]};
    if(method==='config/read')return {layers:[{name:{type:'user',profile:null},version:'v1'}]};
    if(method==='config/batchWrite')return {status:'ok'};
    if(method==='plugin/install')return {appsNeedingAuth:[{}]};
    if(method==='plugin/uninstall')return {};
    throw Error('unknown');
  };
  const manage=createCodexPluginManager(()=>request('plugin/list',{forceRefetch:false}));
  return {calls,request,manage:p=>manage(request,p)};
}
test('Codex plugin toggle uses native version and exactly one quoted plugin enabled key',async()=>{
  const f=codexFixture();
  const list=await f.manage({action:'listInstalled'});
  assert.deepEqual(list.items[0].actions,['disable','uninstall']);
  assert.equal(list.items.length,1);
  assert.deepEqual(await f.manage({action:'disable',id:plugin.id}),{status:'applied'});
  assert.deepEqual(f.calls.at(-1),['config/batchWrite',{edits:[{keyPath:'plugins."probe.example@catalog".enabled',value:false,mergeStrategy:'upsert'}],expectedVersion:'v1',reloadUserConfig:true}]);
  await assert.rejects(f.manage({action:'enable',id:'other@catalog'}),/PLUGIN_ACTION_UNAVAILABLE/);
});
test('Codex install target comes from the native catalog, uninstall accepts only actual installed IDs',async()=>{
  const f=codexFixture({...plugin,installed:false,enabled:false});
  assert.deepEqual(await f.manage({action:'install',id:plugin.id}),{status:'applied',needsAuth:true});
  assert.deepEqual(f.calls.at(-1),['plugin/install',{marketplacePath:'C:\\owned\\marketplace.json',pluginName:'probe.example'}]);
  const blocked=codexFixture({...plugin,installed:false,mustShowInstallationInterstitial:true});
  await assert.rejects(blocked.manage({action:'install',id:plugin.id}),/PLUGIN_ACTION_UNAVAILABLE/);
  const installed=codexFixture();
  await installed.manage({action:'uninstall',id:plugin.id});
  assert.deepEqual(installed.calls.at(-1),['plugin/uninstall',{pluginId:plugin.id}]);
});
test('plugin management rejects arbitrary native config, local paths, registry URLs and build approvals',()=>{
  for(const p of [
    {action:'install',id:plugin.id,marketplacePath:'C:\\Windows'},
    {action:'enable',id:plugin.id,keyPath:'sandbox_mode'},
    {action:'installSpec',spec:'file:C:\\secret'},
    {action:'installSpec',spec:'https://example.test/plugin.tgz'},
    {action:'installSpec',spec:'@scope/plugin',approvedBuilds:['malicious']},
    {action:'inspect',spec:'@scope/plugin',registry:'http://localhost'},
  ]){
    assert.equal(validPluginManagement(p,'dsh'),false);
    assert.equal(validPluginManagement(p,'codex'),false);
    assert.equal(validDshRequest({id:1,method:'pluginManage',params:p}),false);
  }
  assert.equal(validPluginManagement({action:'inspect',spec:'@scope/plugin@1.2.3'},'dsh'),true);
  assert.equal(validPluginManagement({action:'inspect',spec:'@scope/plugin'},'codex'),false);
});
function dshFixture(){
  const calls=[];
  const peer={call:async(method,args)=>{
    calls.push([method,args]);
    if(method==='pluginManager/listBundles')return [{name:'@scope/bundle',installed:true,enabled:true,removable:true,rows:[{entryId:'entry-1'}]},{name:'builtin',installed:true,enabled:true,readOnlyReason:'management-required',rows:[]}];
    if(method==='pluginManager/listPlugins')return [{entryId:'entry-1',moduleName:'child',patchId:'patch-1',enabled:true},{entryId:'core',moduleName:'core',readOnlyReason:'management-required',enabled:true}];
    if(method==='pluginManager/inspect')return {status:'accepted',kind:'registry',bundle:true,name:'@scope/new',version:'1.2.3'};
    if(method==='pluginManager/installBundle')return {application:'restart-required'};
    if(method==='pluginManager/setPluginEnabled'||method==='pluginManager/setBundleEnabled'||method==='pluginManager/removeBundle')return {application:'applied'};
    throw Error('unknown');
  }};
  return {calls,peer};
}
test('DSH retries a reset catalog query once and never retries a mutation',async()=>{
  const {peer}=dshFixture();
  const native=peer.call;
  const counts={};
  peer.call=async(method,args)=>{
    counts[method]=(counts[method]??0)+1;
    if(method==='pluginManager/setBundleEnabled'||(method==='pluginManager/listBundles'&&counts[method]===1))
      throw Error('fetch failed',{cause:{code:'ECONNRESET'}});
    return native(method,args);
  };
  await assert.rejects(manageDshPlugins(peer,{action:'disable',id:'bundle:@scope/bundle'}),/fetch failed/);
  assert.equal(counts['pluginManager/listBundles'],2);
  assert.equal(counts['pluginManager/listPlugins'],1);
  assert.equal(counts['pluginManager/setBundleEnabled'],1);
});
test('DSH manages actual bundles and grouped child plugins and refuses read-only entries',async()=>{
  const {calls,peer}=dshFixture();
  const value=await manageDshPlugins(peer,{action:'list'});
  assert.equal(value.items.find(x=>x.id==='plugin:entry-1').group,'@scope/bundle');
  assert.deepEqual(value.items.find(x=>x.id==='plugin:core').actions,[]);
  await manageDshPlugins(peer,{action:'disable',id:'plugin:entry-1'});
  assert.deepEqual(calls.at(-1),['pluginManager/setPluginEnabled',{id:'entry-1',enabled:false}]);
  await manageDshPlugins(peer,{action:'uninstall',id:'bundle:@scope/bundle'});
  assert.deepEqual(calls.at(-1),['pluginManager/removeBundle',{name:'@scope/bundle'}]);
  await assert.rejects(manageDshPlugins(peer,{action:'disable',id:'bundle:builtin'}),/PLUGIN_ACTION_UNAVAILABLE/);
});
test('DSH registry installs use a native-inspected exact version, no build approvals and disabled by default',async()=>{
  const {calls,peer}=dshFixture();
  assert.equal((await manageDshPlugins(peer,{action:'inspect',spec:'@scope/new'})).spec,'@scope/new@1.2.3');
  assert.equal((await manageDshPlugins(peer,{action:'installSpec',spec:'@scope/new@1.2.3'})).status,'restart-required');
  assert.deepEqual(calls.at(-1),['pluginManager/installBundle',{spec:'@scope/new@1.2.3',options:{enabled:false,saveExact:true}}]);
  const refused={call:async()=>({status:'accepted',kind:'git',bundle:true,name:'test',version:'1.0.0'})};
  await assert.rejects(manageDshPlugins(refused,{action:'installSpec',spec:'test'}),/PLUGIN_SPEC_REFUSED/);
});

const marketRequest=(query='',page=0,refresh=false)=>({action:'listMarket',query,page,refresh});
test('installed reads finish independently of the pending marketplace and concurrent pages share one fetch',async()=>{
  let reads=0,release;
  const local={marketplaces:[{name:'catalog',plugins:[plugin]}]};
  const plugins=Array.from({length:125},(_,i)=>({...plugin,id:'p'+i+'@catalog',name:'p'+i,installed:false,enabled:false,interface:{displayName:'Item '+i}}));
  const remote={marketplaces:[{name:'catalog',plugins:[plugin,...plugins]}]};
  const manage=createCodexPluginManager(()=>{reads++;return new Promise(r=>{release=r;});});
  const request=async(method)=>{assert.equal(method,'plugin/installed');return local;};
  const first=manage(request,marketRequest());
  const second=manage(request,marketRequest('',1));
  assert.deepEqual((await manage(request,{action:'listInstalled'})).items.map(x=>x.id),[plugin.id]);
  assert.equal(reads,1);
  release(remote);
  const [p0,p1]=await Promise.all([first,second]);
  assert.equal(p0.total,125);
  assert.equal(p0.items.length,50);
  assert.equal(p1.items[0].id,'p50@catalog');
  assert.equal((await manage(request,marketRequest('',99))).page,2);
  assert.equal((await manage(request,marketRequest('ITEM 124'))).items[0].id,'p124@catalog');
  assert.equal(reads,1);
  const refresh=manage(request,marketRequest('',0,true));
  await Promise.resolve();
  assert.equal(reads,2);
  release(remote);
  await refresh;
});
test('market failures do not block installed reads and cache is isolated and invalidated by mutation',async()=>{
  let calls=0;
  const local={marketplaces:[{name:'catalog',plugins:[plugin]}]};
  const remote={marketplaces:[{name:'catalog',plugins:[{...plugin,id:'new@catalog',name:'new',installed:false,enabled:false}]}]};
  const request=async(method)=>{
    if(method==='plugin/installed')return local;
    if(method==='plugin/uninstall')return {};
    throw Error('unexpected');
  };
  const manage=createCodexPluginManager(async()=>{calls++;if(calls===1)throw Error('offline');return remote;});
  await assert.rejects(manage(request,marketRequest()),/offline/);
  assert.equal((await manage(request,{action:'listInstalled'})).items.length,1);
  assert.equal((await manage(request,marketRequest())).total,1);
  assert.equal((await manage(request,marketRequest())).total,1);
  assert.equal(calls,2);
  const other=createCodexPluginManager(async()=>({marketplaces:[]}));
  assert.equal((await other(request,marketRequest())).total,0);
  await manage(request,{action:'uninstall',id:plugin.id});
  await manage(request,marketRequest());
  assert.equal(calls,3);
});
test('catalog page RPC only accepts bounded explicit read parameters',()=>{
  assert.equal(validPluginManagement(marketRequest(),'codex'),true);
  assert.equal(validPluginManagement({action:'listInstalled'},'codex'),true);
  assert.equal(validPluginManagement(marketRequest(),'dsh'),false);
  for(const p of [marketRequest('',-1),marketRequest('x'.repeat(201)),marketRequest('',0.5),marketRequest('',0,'yes'),{...marketRequest(),limit:50000},{action:'list'}])
    assert.equal(validPluginManagement(p,'codex'),false);
});
