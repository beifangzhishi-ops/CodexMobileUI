import test from 'node:test';
import assert from 'node:assert/strict';
import { manageCodexPlugins,manageDshPlugins,validPluginManagement } from '../server/pluginManagement.mjs';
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
  return {calls,request};
}
test('Codex plugin toggle uses native version and exactly one quoted plugin enabled key',async()=>{
  const f=codexFixture();
  const list=await manageCodexPlugins(f.request,{action:'list'});
  assert.deepEqual(list.items[0].actions,['disable','uninstall']);
  assert.equal(list.items.length,1);
  assert.deepEqual(await manageCodexPlugins(f.request,{action:'disable',id:plugin.id}),{status:'applied'});
  assert.deepEqual(f.calls.at(-1),['config/batchWrite',{edits:[{keyPath:'plugins."probe.example@catalog".enabled',value:false,mergeStrategy:'upsert'}],expectedVersion:'v1',reloadUserConfig:true}]);
  await assert.rejects(manageCodexPlugins(f.request,{action:'enable',id:'other@catalog'}),/PLUGIN_ACTION_UNAVAILABLE/);
});
test('Codex install target comes from the native catalog, uninstall accepts only actual installed IDs',async()=>{
  const f=codexFixture({...plugin,installed:false,enabled:false});
  assert.deepEqual(await manageCodexPlugins(f.request,{action:'install',id:plugin.id}),{status:'applied',needsAuth:true});
  assert.deepEqual(f.calls.at(-1),['plugin/install',{marketplacePath:'C:\\owned\\marketplace.json',pluginName:'probe.example'}]);
  const blocked=codexFixture({...plugin,installed:false,mustShowInstallationInterstitial:true});
  await assert.rejects(manageCodexPlugins(blocked.request,{action:'install',id:plugin.id}),/PLUGIN_ACTION_UNAVAILABLE/);
  const installed=codexFixture();
  await manageCodexPlugins(installed.request,{action:'uninstall',id:plugin.id});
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
