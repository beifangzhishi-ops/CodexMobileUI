import { WebSocket } from 'ws';

// Shared management view of the two native catalogs. The browser never sends
// a filesystem path, config key, registry URL or package build approval.
const record=v=>v&&typeof v==='object'&&!Array.isArray(v)?v:{};
const list=v=>Array.isArray(v)?v:[];
const str=v=>typeof v==='string'?v:'';
const clip=(v,n=400)=>str(v).slice(0,n);
const safeId=v=>typeof v==='string'&&v.length>0&&v.length<=300&&!/[\x00-\x1f\x7f]/.test(v);
const packageSpec=v=>typeof v==='string'&&v.length<=214&&/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-zA-Z0-9][a-zA-Z0-9.+_-]*)?$/.test(v);
const codexId=v=>safeId(v)&&/^[\w.-]+@[\w.-]+$/.test(v);
const actions=['install','uninstall','enable','disable'];
export function validPluginManagement(p,backend){
  if(!p||typeof p!=='object'||Array.isArray(p))return false;
  const keys=Object.keys(p);
  if(p.action==='list')return backend==='dsh'&&keys.length===1;
  if(p.action==='listInstalled')return backend==='codex'&&keys.length===1;
  if(p.action==='listMarket')return backend==='codex'&&keys.length===4&&
    typeof p.query==='string'&&p.query.length<=200&&Number.isSafeInteger(p.page)&&p.page>=0&&p.page<=100000&&typeof p.refresh==='boolean';
  if(p.action==='inspect'||p.action==='installSpec')return backend==='dsh'&&keys.length===2&&packageSpec(p.spec);
  return actions.includes(p.action)&&keys.length===2&&safeId(p.id);
}
function localized(v){return typeof v==='string'?v: str(record(v)['zh-CN'])||str(record(v).zh)||str(record(v).en);}
function codexRows(result){
  return list(result?.marketplaces).flatMap(m=>list(m.plugins).filter(p=>safeId(p?.id)&&safeId(p.name)&&safeId(m.name)).map(p=>({p,m})));
}
function codexView(rows){
  return rows.map(({p,m})=>{
    const policy=p.availability==='AVAILABLE'&&p.installPolicy!=='NOT_AVAILABLE';
    const installed=p.installed===true,enabled=p.enabled===true;
    const allowed=[];
    if(installed&&policy&&codexId(p.id))allowed.push(enabled?'disable':'enable');
    if(installed&&p.installPolicy!=='INSTALLED_BY_DEFAULT')allowed.push('uninstall');
    if(!installed&&policy&&p.mustShowInstallationInterstitial!==true)allowed.push('install');
    return {id:p.id,title:clip(p.interface?.displayName||p.name,180),description:clip(p.interface?.shortDescription),group:clip(m.name,120),version:clip(p.localVersion||p.version,80),
      installed,enabled,actions:allowed,notice:p.mustShowInstallationInterstitial===true&&!installed?'安装需要原生客户端确认':p.availability==='DISABLED_BY_ADMIN'?'管理员已禁用':''};
  });
}
// Keep huge read-only native market frames off the interactive chat connection.
export const CODEX_MARKET_MAX_PAYLOAD=96*1024*1024;
export function readCodexMarket(){
  return new Promise((resolve,reject)=>{
    const socket=new WebSocket('ws://127.0.0.1:45891',{
      handshakeTimeout:5000,perMessageDeflate:false,maxPayload:CODEX_MARKET_MAX_PAYLOAD,
    });
    let settled=false;
    const finish=(error,value)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);socket.terminate();
      if(error)reject(error);else resolve(value);
    };
    const timer=setTimeout(()=>finish(Error('PLUGIN_CATALOG_TIMEOUT')),30000);
    const send=(frame)=>socket.send(JSON.stringify(frame));
    socket.on('open',()=>send({id:1,method:'initialize',params:{
      clientInfo:{name:'codexmobileui_plugin_catalog',version:'0.1.0'},capabilities:{experimentalApi:true},
    }}));
    socket.on('message',(raw,binary)=>{
      if(binary)return;
      let frame;try{frame=JSON.parse(String(raw));}catch{return finish(Error('PLUGIN_CATALOG_INVALID'));}
      if(frame.id===1){
        if(frame.error||!frame.result)return finish(Error('PLUGIN_CATALOG_INVALID'));
        send({method:'initialized',params:{}});
        send({id:2,method:'plugin/list',params:{forceRefetch:false}});
      }else if(frame.id===2){
        finish(frame.error?Error('PLUGIN_CATALOG_INVALID'):null,frame.result);
      }
    });
    socket.on('error',()=>finish(Error('PLUGIN_CATALOG_UNAVAILABLE')));
    socket.on('close',()=>finish(Error('PLUGIN_CATALOG_UNAVAILABLE')));
  });
}
const PAGE_SIZE=50,MARKET_TTL=120000;
function nativeCatalog(result){
  if(!Array.isArray(result?.marketplaces))throw Error('PLUGIN_CATALOG_INVALID');
  const rows=new Map();
  for(const row of codexRows(result)){
    const old=rows.get(row.p.id);
    if(old&&old.m.name!==row.m.name)throw Error('PLUGIN_CATALOG_INVALID');
    rows.set(row.p.id,row);
  }
  return {rows:[...rows.values()],partial:list(result.marketplaceLoadErrors).length>0};
}
function marketPage(items,query,page){
  const filter=query.trim().toLowerCase();
  const matches=filter?items.filter(r=>[r.title,r.description,r.id,r.group].some(v=>v.toLowerCase().includes(filter))):items;
  const total=matches.length;
  const current=Math.min(page,Math.max(0,Math.ceil(total/PAGE_SIZE)-1));
  return {items:matches.slice(current*PAGE_SIZE,(current+1)*PAGE_SIZE),total,page:current,pageSize:PAGE_SIZE};
}
// Each owning Web Coordinator/Agent process caches projected rows, never raw native metadata.
export function createCodexPluginManager(readMarket=readCodexMarket){
  let cache=null,pending=null,generation=0,mutation=false;
  const invalidate=()=>{generation++;cache=null;pending=null;};
  const market=async(refresh)=>{
    if(pending)return pending;
    if(!refresh&&cache&&cache.expires>Date.now())return cache;
    const epoch=generation;
    const task=Promise.resolve().then(readMarket).then(nativeCatalog).then(({rows,partial})=>{
      const value={items:codexView(rows),partial,expires:Date.now()+(partial?15000:MARKET_TTL)};
      if(epoch===generation)cache=value;
      return value;
    });
    pending=task;
    try{return await task;}finally{if(pending===task)pending=null;}
  };
  return async function manage(request,p){
  if(!validPluginManagement(p,'codex'))throw Error('PLUGIN_REQUEST_INVALID');
  const installed=async()=>nativeCatalog(await request('plugin/installed',{},30000));
  if(p.action==='listInstalled'){
    const {rows,partial}=await installed();
    return {items:codexView(rows).filter(r=>r.installed),partial};
  }
  if(p.action==='listMarket'){
    const [catalog,local]=await Promise.all([market(p.refresh),installed()]);
    const installedIds=new Set(local.rows.filter(({p})=>p.installed===true).map(({p})=>p.id));
    return {...marketPage(catalog.items.filter(r=>!r.installed&&!installedIds.has(r.id)),p.query,p.page),partial:catalog.partial||local.partial};
  }
  if(mutation)throw Error('PLUGIN_BUSY');mutation=true;
  try{
    // Mutations revalidate native state rather than cached presentation rows.
    const local=await installed();
    if(p.action==='install'&&local.rows.some(({p:plugin})=>plugin.id===p.id&&plugin.installed===true))throw Error('PLUGIN_ACTION_UNAVAILABLE');
    const {rows}=p.action==='install'?nativeCatalog(await readMarket()):local;
    const matches=rows.filter(({p:plugin})=>plugin.id===p.id);
    if(matches.length!==1||!codexView(matches)[0].actions.includes(p.action))throw Error('PLUGIN_ACTION_UNAVAILABLE');
    const {p:plugin,m}=matches[0];
    if(p.action==='install'){
      const target=typeof m.path==='string'&&/^[A-Za-z]:[\\/]/.test(m.path)?{marketplacePath:m.path}:m.path===null?{remoteMarketplaceName:m.name}:null;
      if(!target)throw Error('PLUGIN_SOURCE_INVALID');
      const result=await request('plugin/install',{...target,pluginName:plugin.name},120000);
      if(!Array.isArray(result?.appsNeedingAuth))throw Error('PLUGIN_UNCONFIRMED');
      return {status:'applied',needsAuth:result.appsNeedingAuth.length>0};
    }
    if(p.action==='uninstall'){
      const result=await request('plugin/uninstall',{pluginId:plugin.id},120000);
      if(!result||typeof result!=='object'||Array.isArray(result)||Object.keys(result).length!==0)throw Error('PLUGIN_UNCONFIRMED');
      return {status:'applied'};
    }
    const config=await request('config/read',{includeLayers:true});
    const layer=list(config?.layers).find(l=>l?.name?.type==='user'&&l.name.profile===null);
    if(!layer||!str(layer.version))throw Error('PLUGIN_CONFIG_VERSION_UNAVAILABLE');
    const result=await request('config/batchWrite',{edits:[{keyPath:'plugins.'+JSON.stringify(plugin.id)+'.enabled',value:p.action==='enable',mergeStrategy:'upsert'}],expectedVersion:layer.version,reloadUserConfig:true},30000);
    if(!['ok','okOverridden'].includes(result?.status))throw Error('PLUGIN_UNCONFIRMED');
    return {status:result.status==='ok'?'applied':'overridden'};
  }finally{invalidate();mutation=false;}
  };
}
export const manageCodexPlugins=createCodexPluginManager();
let dshMutation=false;
function dshRows(bundles,plugins){
  const entries=new Map(plugins.filter(x=>safeId(x?.entryId)).map(x=>[x.entryId,x]));
  const used=new Set();
  const child=(x,group)=>{
    const mutable=!x.readOnlyReason&&safeId(x.patchId);
    return {id:'plugin:'+x.entryId,title:clip(localized(x.meta?.title)||x.moduleName,180),description:clip(localized(x.meta?.description)),group:clip(group,120),version:'',installed:true,enabled:x.enabled===true,actions:mutable?[x.enabled?'disable':'enable']:[],notice:x.fiberPhase==='failed'?'原生插件加载失败':x.readOnlyReason?'原生只读':''};
  };
  const rows=[];
  for(const b of bundles){
    if(!safeId(b?.name))continue;
    const installed=b.installed===true,enabled=b.enabled===true;
    const mutable=!b.readOnlyReason,allowed=[];
    if(installed&&mutable)allowed.push(enabled?'disable':'enable');
    if(installed&&b.removable===true&&mutable)allowed.push('uninstall');
    if(!installed&&mutable&&packageSpec(b.installTarget?.spec))allowed.push('install');
    rows.push({id:'bundle:'+b.name,title:clip(localized(b.meta?.title)||b.name,180),description:clip(localized(b.meta?.description)||b.description),group:'',version:clip(b.version||b.installTarget?.version,80),installed,enabled,actions:allowed,notice:b.error?'原生插件包异常':b.readOnlyReason?'原生只读':''});
    for(const r of list(b.rows)){const x=entries.get(r.entryId);if(x&&!used.has(x.entryId)){used.add(x.entryId);rows.push(child(x,b.name));}}
  }
  for(const x of entries.values())if(!used.has(x.entryId))rows.push(child(x,''));
  return rows;
}
function changeResult(r){
  if(!['applied','restart-required','overridden','failed','cancelled'].includes(r?.application))throw Error('PLUGIN_UNCONFIRMED');
  return {status:r.application,code:clip(r.error?.code,80),pendingBuilds:list(r.pendingBuilds).length>0};
}
export async function manageDshPlugins(peer,p){
  if(!validPluginManagement(p,'dsh'))throw Error('PLUGIN_REQUEST_INVALID');
  // The first bundle scan can outlive an idle loopback connection. Retry
  // only the affected, read-only catalog call within the original budget.
  const catalog=async method=>{
    const signal=AbortSignal.timeout(90_000);
    try{return await peer.call(method,{}, {signal,timeout:90_000});}
    catch(error){
      if(signal.aborted||!['ECONNRESET','UND_ERR_SOCKET'].includes(error.cause?.code))throw error;
      return peer.call(method,{}, {signal,timeout:90_000});
    }
  };
  const read=async()=>{
    const [bundles,plugins]=await Promise.all([catalog('pluginManager/listBundles'),catalog('pluginManager/listPlugins')]);
    if(!Array.isArray(bundles)||!Array.isArray(plugins))throw Error('PLUGIN_CATALOG_INVALID');
    return {bundles,plugins,items:dshRows(bundles,plugins)};
  };
  if(p.action==='list'){const {items}=await read();return {items,partial:false};}
  const inspect=async(spec)=>{
    const result=await peer.call('pluginManager/inspect',{spec,options:{}},{timeout:30000});
    if(result?.status!=='accepted'||result.kind!=='registry'||result.bundle!==true||!packageSpec(result.name))throw Error('PLUGIN_SPEC_REFUSED');
    const name=clip(result.name,214),version=clip(result.version,80),resolved=name+'@'+version;
    if(!version||!packageSpec(resolved))throw Error('PLUGIN_SPEC_REFUSED');
    return {name,version,spec:resolved,description:clip(result.description)};
  };
  if(p.action==='inspect')return inspect(p.spec);
  if(dshMutation)throw Error('PLUGIN_BUSY');dshMutation=true;
  try{
    const install=async(spec)=>{
      const resolved=await inspect(spec);
      return changeResult(await peer.call('pluginManager/installBundle',{spec:resolved.spec,options:{enabled:false,saveExact:true}},{timeout:120000}));
    };
    if(p.action==='installSpec')return install(p.spec);
    const {bundles,plugins,items}=await read();
    const matches=items.filter(r=>r.id===p.id);
    if(matches.length!==1||!matches[0].actions.includes(p.action))throw Error('PLUGIN_ACTION_UNAVAILABLE');
    if(p.id.startsWith('bundle:')){
      const b=bundles.find(x=>'bundle:'+x.name===p.id);
      if(p.action==='install')return install(b.installTarget.spec);
      if(p.action==='uninstall')return changeResult(await peer.call('pluginManager/removeBundle',{name:b.name},{timeout:120000}));
      return changeResult(await peer.call('pluginManager/setBundleEnabled',{name:b.name,enabled:p.action==='enable'},{timeout:30000}));
    }
    const x=plugins.find(x=>'plugin:'+x.entryId===p.id);
    return changeResult(await peer.call('pluginManager/setPluginEnabled',{id:x.entryId,enabled:p.action==='enable'}));
  }finally{dshMutation=false;}
}
