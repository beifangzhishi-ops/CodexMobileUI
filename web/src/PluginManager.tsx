import { useCallback, useEffect, useRef, useState } from 'react';
import { Package, RefreshCw } from 'lucide-react';
import { obj } from './nativeProtocol';
import type { HostId } from './types';
type Action='install'|'uninstall'|'enable'|'disable';
type Item={id:string;title:string;description:string;group:string;version:string;installed:boolean;enabled:boolean;actions:Action[];notice:string};
type Request=(host:HostId,method:string,params:Record<string,unknown>,timeout?:number)=>Promise<unknown>;
const labels:Record<Action,string>={install:'安装',uninstall:'卸载',enable:'启用',disable:'停用'};
const statuses:Record<string,string>={applied:'操作已确认',overridden:'配置受到原生策略覆盖，请核对当前状态', 'restart-required':'已修改，需要重启该 DSH 内核生效',failed:'原生操作失败',cancelled:'操作已取消'};
function rows(value:unknown):Item[]{
  if(!Array.isArray(obj(value).items))throw Error('PLUGIN_CATALOG_INVALID');
  return (obj(value).items as unknown[]).map(obj).filter(r=>typeof r.id==='string'&&typeof r.title==='string'&&Array.isArray(r.actions)).map(r=>({
    id:String(r.id),title:String(r.title),description:typeof r.description==='string'?r.description:'',group:typeof r.group==='string'?r.group:'',version:typeof r.version==='string'?r.version:'',
    installed:r.installed===true,enabled:r.enabled===true,actions:(r.actions as unknown[]).filter((a):a is Action=>typeof a==='string'&&Object.hasOwn(labels,a)),notice:typeof r.notice==='string'?r.notice:'',
  }));
}
export function PluginManager({host,backend,online,request,dshRequest,onBusy}:{
  host:HostId;backend:'codex'|'dsh';online:boolean;request:Request;dshRequest:Request;onBusy:(busy:boolean)=>void;
}){
  const [items,setItems]=useState<Item[]>([]);
  const [query,setQuery]=useState('');
  const [page,setPage]=useState(0);
  const [market,setMarket]=useState<{items:Item[];total:number;page:number;pageSize:number;requestedPage:number;query:string;partial:boolean}|null>(null);
  const [marketLoading,setMarketLoading]=useState(false);
  const [marketError,setMarketError]=useState('');
  const marketSeq=useRef(0);
  const installedSeq=useRef(0);
  const [installedOnly,setInstalledOnly]=useState(false);
  const [spec,setSpec]=useState('');
  const [inspection,setInspection]=useState<{spec:string;name:string;version:string;description:string}|null>(null);
  const [busy,setBusy]=useState(false);
  const [loading,setLoading]=useState(false);
  const [partial,setPartial]=useState(false);
  const [notice,setNotice]=useState('');
  const [error,setError]=useState('');
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  useEffect(()=>{onBusy(busy);return()=>onBusy(false);},[busy,onBusy]);
  const call=useCallback((params:Record<string,unknown>,timeout=40000)=>backend==='dsh'?dshRequest(host,'pluginManage',params,timeout):request(host,'web/pluginManage',params,timeout),[backend,host,request,dshRequest]);
  const refresh=useCallback(async()=>{
    const seq=++installedSeq.current;
    setLoading(true);setError('');
    try{
      const result=await call({action:backend==='codex'?'listInstalled':'list'},backend==='dsh'?95_000:40_000);
      if(alive.current&&seq===installedSeq.current){setItems(rows(result));setPartial(obj(result).partial===true);}
    }catch{if(alive.current&&seq===installedSeq.current)setError('无法读取原生插件目录，请刷新重试。');}
    finally{if(alive.current&&seq===installedSeq.current)setLoading(false);}
  },[call,backend]);
  const refreshMarket=useCallback(async(q:string,p:number,force=false)=>{
    const seq=++marketSeq.current;
    setMarketLoading(true);setMarketError('');
    try{
      const result=await call({action:'listMarket',query:q,page:p,refresh:force});
      const value=obj(result), total=Number(value.total),current=Number(value.page),pageSize=Number(value.pageSize);
      if(!Number.isSafeInteger(total)||total<0||!Number.isSafeInteger(current)||current<0||pageSize!==50)throw Error('PLUGIN_CATALOG_INVALID');
      if(alive.current&&seq===marketSeq.current)setMarket({items:rows(result),total,page:current,pageSize,requestedPage:p,query:q,partial:value.partial===true});
    }catch{if(alive.current&&seq===marketSeq.current)setMarketError('无法读取插件市场，请刷新重试。');}
    finally{if(alive.current&&seq===marketSeq.current)setMarketLoading(false);}
  },[call]);
  useEffect(()=>{
    if(online)void refresh();else setLoading(false);
    return()=>{installedSeq.current++;};
  },[online,refresh]);
  useEffect(()=>{
    if(backend!=='codex'||!online||installedOnly){setMarketLoading(false);return;}
    setMarketLoading(true);
    const timer=window.setTimeout(()=>void refreshMarket(query,page),query?250:0);
    return()=>{window.clearTimeout(timer);marketSeq.current++;};
  },[backend,online,installedOnly,query,page,refreshMarket]);
  const refreshAll=()=>{
    void refresh();
    if(backend==='codex'&&!installedOnly)void refreshMarket(query,page,true);
  };
  async function mutate(params:Record<string,unknown>,name:string,action:Action){
    if(busy||loading||!online)return;
    if((action==='install'||action==='uninstall'||action==='enable')&&!window.confirm(labels[action]+'「'+name+'」？'))return;
    setBusy(true);setError('');setNotice('');
    try{
      const result=obj(await call(params,175000));
      if(!alive.current)return;
      const status=String(result.status);
      setNotice((statuses[status]??'结果未确认')+(result.needsAuth===true?'；部分关联应用需要在电脑上完成授权。':'')+(result.pendingBuilds===true?'；存在需要单独批准的构建脚本，请在电脑端处理。':''));
      setInspection(null);
      await refresh();
      if(alive.current&&backend==='codex'&&!installedOnly)void refreshMarket(query,page);
    }catch{if(alive.current){setError('操作未确认，请刷新核对实际插件状态。不会自动重试。');}}
    finally{if(alive.current)setBusy(false);}
  }
  async function inspect(){
    if(!online||loading||busy||!spec.trim())return;
    setBusy(true);setError('');setInspection(null);
    try{
      const value=obj(await call({action:'inspect',spec:spec.trim()}));
      if(typeof value.name!=='string'||typeof value.spec!=='string')throw Error('PLUGIN_SPEC_REFUSED');
      if(alive.current)setInspection({spec:value.spec,name:value.name,version:String(value.version??''),description:String(value.description??'')});
    }catch{if(alive.current)setError('该包未通过原生插件包检查，或目录暂时不可用。');}
    finally{if(alive.current)setBusy(false);}
  }
  const filter=query.trim().toLowerCase();
  const visible=items.filter(r=>(!installedOnly||r.installed)&&(!filter||[r.title,r.description,r.id,r.group].some(s=>s.toLowerCase().includes(filter))));
  const currentMarket=market?.query===query&&market.requestedPage===page?market:null;
  const installedIds=new Set(items.filter(r=>r.installed).map(r=>r.id));
  const marketRows=currentMarket?.items.filter(r=>!installedIds.has(r.id))??[];
  const renderItem=(item:Item,isMarket=false)=><div className="plugin-manager-row" key={item.id}>
      <div className="plugin-manager-detail"><strong>{item.title}</strong>
        <small>{[item.group,item.version,item.installed?(item.enabled?'已启用':'已停用'):'未安装'].filter(Boolean).join(' · ')}</small>
        {item.description&&<p>{item.description}</p>}{item.notice&&<small>{item.notice}</small>}
      </div>
      <div className="plugin-manager-actions">{item.actions.map(action=><button type="button" key={action} disabled={busy||loading||(isMarket&&marketLoading)||!online}
        onClick={()=>void mutate({action,id:item.id},item.title,action)}>{labels[action]}</button>)}</div>
    </div>;
  return <div className="plugin-manager">
    <div className="plugin-manager-header"><Package size={18}/><strong>{backend==='dsh'?'DSH':'Codex'} 插件管理</strong>
      <button type="button" disabled={!online||busy||loading} onClick={refreshAll}><RefreshCw size={15}/>刷新</button></div>
    {!online&&<p role="status">等待目标内核连接。</p>}
    <input aria-label="搜索插件" value={query} disabled={busy} maxLength={200} onChange={e=>{setQuery(e.target.value);setPage(0);}} placeholder="搜索插件"/>
    <label>仅显示已安装<input type="checkbox" checked={installedOnly} disabled={busy} onChange={e=>setInstalledOnly(e.target.checked)}/></label>
    {backend==='dsh'&&<div className="plugin-spec">
      <label>插件包<input value={spec} maxLength={214} disabled={busy||loading} onChange={e=>{setSpec(e.target.value);setInspection(null);}} placeholder="@scope/package"/></label>
      <button type="button" disabled={!online||busy||loading||!spec.trim()} onClick={()=>void inspect()}>检查插件包</button>
      {inspection&&<div><strong>{inspection.name} {inspection.version}</strong><p>{inspection.description}</p>
        <button type="button" disabled={busy||loading||!online} onClick={()=>void mutate({action:'installSpec',spec:inspection.spec},inspection.name,'install')}>安装（初始停用）</button></div>}
    </div>}
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    {partial&&<p role="status">部分原生插件市场未能加载。</p>}
    {loading&&<p role="status">读取中…</p>}
    {!loading&&!error&&online&&!visible.length&&<p>{backend==='codex'?'没有匹配的已安装插件。':'没有匹配的插件。'}</p>}
    {backend==='codex'&&<strong>已安装插件</strong>}
    {visible.map(item=>renderItem(item))}
    {backend==='codex'&&!installedOnly&&<>
      <div className="plugin-manager-header"><strong>插件市场</strong>
        {currentMarket&&<small>共 {currentMarket.total} 个</small>}</div>
      {marketError&&<p role="alert">{marketError}</p>}
      {currentMarket?.partial&&<p role="status">部分原生插件市场未能加载。</p>}
      {marketLoading&&<p role="status">加载插件市场…</p>}
      {!marketLoading&&!marketError&&currentMarket?.total===0&&<p>没有匹配的市场插件。</p>}
      {marketRows.map(item=>renderItem(item,true))}
      {currentMarket&&currentMarket.total>currentMarket.pageSize&&<div className="plugin-manager-header">
        <button type="button" disabled={marketLoading||busy||!online||currentMarket.page===0} onClick={()=>setPage(currentMarket.page-1)}>上一页</button>
        <small>{currentMarket.page+1} / {Math.ceil(currentMarket.total/currentMarket.pageSize)}</small>
        <button type="button" disabled={marketLoading||busy||!online||(currentMarket.page+1)*currentMarket.pageSize>=currentMarket.total} onClick={()=>setPage(currentMarket.page+1)}>下一页</button>
      </div>}
    </>}
  </div>;
}
