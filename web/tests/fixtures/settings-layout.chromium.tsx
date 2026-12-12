import React from 'react';
import { createRoot } from 'react-dom/client';
import { SettingsView } from '../../src/SettingsView';
import '../../src/desktop.css';

const hosts = ['6v', 'noha'];
const status = { '6v': 'online', noha: 'online' };
const ignore = () => {};
const request = async () => ({kind:'config', filename:'config.toml', path:'C:/config.toml', text:'', revision:'1', exists:true});
Object.assign(window, { ReactNativeWebView: { postMessage: ignore } });
const calls: string[] = [];
Object.assign(window, {fixtureRuntimeCalls: calls});
window.fetch = async (_url, options) => {
  const {engine, hostId, action} = JSON.parse(String(options?.body));
  calls.push(action);
  const codex = engine === 'codex';
  const selected = codex ? '0.177.3' : '0.2.2-rc.5';
  const available = action === 'check' ? (codex ? selected : '0.2.2-rc.6') : null;
  return Response.json({result:{engine, selected, running:codex?'0.177.1':selected, available,
    updateAvailable: !!available && available !== selected, installing:false, error:null}});
};
createRoot(document.getElementById('root')!).render(<SettingsView hosts={hosts} initialHost="6v" projects={[]}
  theme="dark" onTheme={ignore} followUpMode="steer" onFollowUpMode={ignore} request={request}
  dshRequest={request} dshStatus={status} codexStatus={status} onClose={ignore}
  browserNotifications={{available:false, enabled:false, error:'', toggle:async()=>{}}}
  pathHosts={{'6v':{ip:'192.0.2.10',share:'6v1f'},noha:{ip:'192.0.2.20',share:'noha'}}}
  onSavePathHosts={async()=>{}} viewerHost="@mobile" nativeViewer onViewerHost={ignore}/>);