import http from 'node:http';
import { createReadStream, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, join, extname, sep } from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { createImageStore, isValidImageRpc } from './imageStore.mjs';
import { validDocumentUploadRpc, documentUploadGatewayMethod } from './attachmentProtocol.mjs';
import { webContentSecurityPolicy } from './securityPolicy.mjs';
import { resolveUserTextDetailed, validatePathHosts } from './pathResolver.mjs';
import { PathSettingsStore } from './pathSettings.mjs';
import { PathOverlayStore } from './pathOverlays.mjs';
import { NotificationFeed, watchNativeCompletions } from './notificationFeed.mjs';
import { validModelIdentifier } from './modelIdentifier.mjs';
import {
  updatePermissionFromNativeConfig, updateThreadSettings, validThreadSettingsUpdate,
} from './threadSettingsPolicy.mjs';
import { projectSubAgentActivitySnapshot, SubAgentProofCache } from './subAgentActivity.mjs';
import {
  ISOLATED_MARKUP_CSP, parsePublicationRange, streamPublicationRange,
} from './publicationPreview.mjs';
import { VISUALIZE_FRAME_CSP, VISUALIZE_FRAME_VERSION, visualizeFrame } from './visualizeFrame.mjs';
import { createHostRegistry } from './hostRegistry.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WorkbenchStore } from './workbench.mjs';
import { readDshRules, writeDshRules } from './dshSettings.mjs';
import { DshHost } from './dshHost.mjs';
import { RuntimeManagement, validRuntimeRequest, codexRunningVersion } from './runtimeManagement.mjs';
import { DshCompletionMonitor } from './dshCompletionMonitor.mjs';
import { attachDshBrowser, relayDshPeer } from './dshBridge.mjs';
import { manageCodexPlugins, validPluginManagement } from './pluginManagement.mjs';
import { executeDshScheduled, validDshScheduledInput } from './dshScheduler.mjs';

// This file is copied unchanged to noha's host-only bundle for agent mode.
// Neither endpoint ever listens on a non-loopback interface.
const mode = process.argv[2];
if (!['coordinator', 'agent'].includes(mode)) throw Error('Expected coordinator or agent');
const scriptDir = dirname(fileURLToPath(import.meta.url));
process.chdir(mode === 'coordinator' ? resolve(scriptDir, '../..') : resolve(scriptDir, '..'));
const { WebTitleService } =
  await import(pathToFileURL(resolve('dist/gateway/webTitleService.js')).href);
const { ApprovalBridge } =
  await import(pathToFileURL(resolve('dist/gateway/approvalBridge.js')).href);
const { redactNativeDiffFrame } =
  await import(pathToFileURL(resolve('dist/gateway/redactDiff.js')).href);
const { QuotaGuardSettingStore, quotaGuardFileAdmission } =
  await import(pathToFileURL(resolve('dist/gateway/quotaGuardState.js')).href);
const { buildQuotaGuardState, isQuotaGuardThreshold, parseQuotaGuardRuntime, quotaGuardGuardedMethod } =
  await import(pathToFileURL(resolve('dist/shared/quotaGuard.js')).href);
const {
  handleQuotaGuardPeerSync, parseQuotaGuardPeerSyncRequest, synchronizeQuotaGuardPeer,
} = await import(pathToFileURL(resolve('dist/gateway/quotaGuardPeer.js')).href);
// The browser uses the same native config resolution and strict read-back
// verification as the mobile Gateway; no client-supplied policy or cwd.
const { settingsFromNativeDefault, verifyNativePermissionApplied } =
  await import(pathToFileURL(resolve('dist/gateway/nativePermission.js')).href);
const { listProjectDirectories, resolveProjectDirectory } =
  await import(pathToFileURL(resolve('dist/gateway/projectDirectories.js')).href);
const { createAttachmentUploader } =
  await import(pathToFileURL(resolve('dist/gateway/attachments.js')).href);
const { ScheduleTaskCalls, scheduleTaskTool, listScheduleModelsTool } =
  await import(pathToFileURL(resolve('dist/gateway/scheduleTaskTool.js')).href);
const {
  PUBLICATION_TEXT_PREVIEW_BYTES, isValidPublicationId, safePublicationFileName,
} = await import(pathToFileURL(resolve('dist/shared/publicationProtocol.js')).href);
const { trustedSideChatForkParams } =
  await import(pathToFileURL(resolve('dist/shared/sideChatPolicy.js')).href);
const { MAX_VISUALIZE_BYTES, validVisualizeSelection } =
  await import(pathToFileURL(resolve('dist/shared/visualizeReferences.js')).href);
const { SidebarPinsStore } = mode === 'coordinator'
  ? await import(pathToFileURL(resolve('dist/gateway/sidebarPins.js')).href)
  : { SidebarPinsStore: null };
const { ThreadCompletionStore } = mode === 'coordinator'
  ? await import(pathToFileURL(resolve('dist/gateway/threadCompletions.js')).href)
  : { ThreadCompletionStore: null };
const { handleThreadCompletionsHttp } = mode === 'coordinator'
  ? await import(pathToFileURL(resolve('dist/gateway/threadCompletionsHttp.js')).href)
  : { handleThreadCompletionsHttp: null };
const config = JSON.parse(readFileSync(resolve('.state/web-bridge.json'), 'utf8').replace(/^\uFEFF/, ''));
const coordinator = mode === 'coordinator';
const credential = coordinator ? null : readFileSync(resolve('.state/web-peer-token'), 'utf8').trim();
if (!coordinator && !/^[a-f0-9]{64}$/.test(credential)) throw Error('Missing strong peer credential');
const hostRegistry = coordinator ? createHostRegistry(config) : null;
const configuredLocalHostId = config.hostId ?? 'noha';
if (!coordinator && (typeof configuredLocalHostId !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{0,31}$/.test(configuredLocalHostId) ||
    ['all', '6v', 'constructor', 'prototype'].includes(configuredLocalHostId)))
  throw Error('Invalid local host identity');
const localHostId = coordinator ? '6v' : configuredLocalHostId;
const isKnownHost = (id) => coordinator ? hostRegistry.has(id) : id === localHostId;
const hasAdditionalPeers = () => coordinator && hostRegistry.list().some(({ id }) => id !== '6v' && id !== 'noha');
const quotaGuardStore = new QuotaGuardSettingStore(resolve('.state'));
const titleService = new WebTitleService(resolve('.state'), localHostId);
const sidebarPins = coordinator ? new SidebarPinsStore(resolve('.state'), isKnownHost) : null;
const threadCompletions = coordinator ? new ThreadCompletionStore(resolve('.state'), isKnownHost) : null;
const pathSettings = coordinator ? new PathSettingsStore(resolve('.state/file-path-hosts.json'), isKnownHost) : null;
const pathOverlays = coordinator ? new PathOverlayStore(resolve('.state/file-path-overlays.json'), isKnownHost) : null;
const notificationFeed = coordinator
  ? new NotificationFeed(resolve('.state/mobile-notification-events.json'), isKnownHost) : null;
const quotaGuardSubscribers = new Set();
let remoteQuotaGuardRuntime = null;
let remoteQuotaGuardReachable = false;
let remoteQuotaGuardSyncedAt = null;
let quotaGuardSyncPromise = null;
let quotaGuardSyncRequested = false;
let quotaGuardSyncTimer = null;
let lastQuotaGuardStateJson = '';
if (coordinator && !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net:4190$/.test(config.origin))
  throw Error('Invalid private IP configuration');
const port = coordinator ? 4190 : 4191;
// DSH is independently lazy-started and has no effect on Codex availability.
let dshHost;
let dshMonitor;
const dshNotices=notificationFeed??new NotificationFeed(resolve('.state/dsh-notification-events.json'),id=>id===localHostId);
const dshMonitorPath=resolve('.state/dsh-notification-monitor.json');
const runtimeManagement = new RuntimeManagement(process.cwd(), {
  runningVersion: engine => engine === 'dsh' ? dshHost?.version ?? null : codexRunningVersion(),
});
async function runtimeBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw Error('RUNTIME_REQUEST_INVALID');
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 4096) throw Error('RUNTIME_REQUEST_INVALID'); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function runtimeAccess(hostId, value) {
  if (!validRuntimeRequest(value)) throw Error('RUNTIME_REQUEST_INVALID');
  if (hostId === localHostId) return runtimeManagement.request(value);
  const peer = hostRegistry.get(hostId);
  if (!peer) throw Error('RUNTIME_HOST_INVALID');
  const url = new URL('/internal/runtime', peer.peerUrl); url.protocol = 'http:';
  const response = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + peer.credential, 'Content-Type':'application/json' },
    body: JSON.stringify(value), redirect:'error', signal: AbortSignal.timeout(value.action === 'check' ? 130000 : 10000) });
  if (!response.ok) throw Error('RUNTIME_HOST_UNAVAILABLE');
  const body = await response.json();
  if (body.error) throw Error(body.error);
  return body.result;
}
function enableDshHost(){
  dshHost??=new DshHost();
  dshMonitor??=new DshCompletionMonitor({host:dshHost,path:dshMonitorPath,emit:event=>dshNotices.observeDsh(localHostId,event)});
  try{dshMonitor.start();}catch{/* A damaged notification state must not disable chat. */}
  return dshHost;
}
async function dshProjectRoot(projectId) {
  const value = await requestLocalGateway('project/read', { projectId });
  const project = value?.project;
  if (project?.id !== projectId || !Array.isArray(project.roots)) throw Error('PROJECT_UNAVAILABLE');
  if (project.metadata?.['mobileui.agent'] === 'codex') throw Error('PROJECT_AGENT_MISMATCH');
  const first = project.roots[0];
  const path = typeof first === 'string' ? first : first?.path;
  if (typeof path !== 'string' || !/^[A-Za-z]:[\\/]/.test(path)) throw Error('PROJECT_ROOT_UNAVAILABLE');
  return path;
}
const automationMethods = new Set([
  'automation/list', 'automation/inbox', 'automation/runs', 'automation/read',
  'automation/create', 'automation/update', 'automation/toggle',
  'automation/delete', 'automation/run',
]);
/**
 * Scheduler is owned by the per-host private Gateway. The Web Bridge must
 * never open a competing SchedulerService / SQLite writer.
 */
async function requestLocalGateway(method, params) {
  if (automationMethods.has(method)) {
    const token = readFileSync(resolve('.state/reminder-feed-token'), 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw Error('AUTOMATION_UNAVAILABLE');
    return postAutomation('http://127.0.0.1:48889/internal/automation', token, { method, params });
  }
  const roster = JSON.parse(readFileSync(resolve('.state/mobile-tailnet-hosts.json'), 'utf8'));
  const machine = localHostId;
  const entry = Array.isArray(roster) && roster.find((item) => item?.name === machine);
  const target = new URL(entry?.url ?? '');
  const parts = target.hostname.split('.').map(Number);
  if (target.protocol !== 'http:' || target.port !== '48889' ||
      parts.length !== 4 || parts[0] !== 100 || parts[1] < 64 || parts[1] > 127 ||
      parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    throw Error('GATEWAY_NOT_CONFIGURED');
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket('ws://' + target.host + '/connect?host=' + machine, {
      handshakeTimeout: 10000, perMessageDeflate: false,
    });
    let settled = false;
    const needsNativeRead = ['project/read', 'workspace/publication/publish', 'workspace/visualize/read'].includes(method) ||
      (['workspace/hostFileRead', 'workspace/hostFileWrite'].includes(method) && params?.kind === 'projectRules');
    let phase = 'connecting';
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      if (error) rejectPromise(error);
      else resolvePromise(result);
    };
    const timer = setTimeout(() => finish(Error('GATEWAY_TIMEOUT')), ['automation/create','automation/update'].includes(method)?180000:45000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'connect' })));
    ws.on('message', (frame, binary) => {
      if (binary) return;
      let data;
      try { data = JSON.parse(String(frame)); } catch { return; }
      if (phase === 'connecting' && data?.type === 'ready') {
        phase = needsNativeRead ? 'initializing' : 'requesting';
        ws.send(JSON.stringify(needsNativeRead
          ? { id: 2, method: 'initialize', params: {
              clientInfo: { name: 'codex_multi_host_web', version: '0.1.0' },
              capabilities: { experimentalApi: true },
            } }
          : { id: 1, method, params }));
      } else if (phase === 'initializing' && data?.id === 2 && !data.method) {
        if (data.error || !data.result) return finish(Error('PUBLICATION_INITIALIZE_FAILED'));
        phase = 'requesting';
        ws.send(JSON.stringify({ method: 'initialized', params: {} }));
        ws.send(JSON.stringify({ id: 1, method, params }));
      } else if (phase === 'requesting' && data?.id === 1 && !data.method) {
        finish(data.error ? Error(data.error.message || 'AUTOMATION_REQUEST_FAILED') : null,
          data.result);
      }
    });
    ws.on('error', () => finish(Error('GATEWAY_UNAVAILABLE')));
    ws.on('close', () => finish(Error('GATEWAY_DISCONNECTED')));
  });
}

function gatewayTarget(hostId) {
  const roster = JSON.parse(readFileSync(resolve('.state/mobile-tailnet-hosts.json'), 'utf8'));
  const entry = Array.isArray(roster) && roster.find((item) => item?.name === hostId);
  const target = new URL(entry?.url ?? '');
  const parts = target.hostname.split('.').map(Number);
  if (target.protocol !== 'http:' || target.port !== '48889' ||
      parts.length !== 4 || parts[0] !== 100 || parts[1] < 64 || parts[1] > 127 ||
      parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    throw Error('GATEWAY_NOT_CONFIGURED');
  }
  return target;
}

function openGatewaySession(hostId) {
  const host = hostRegistry.get(hostId);
  if (!host) throw Error('UNKNOWN_HOST');
  const remote = !host.primary;
  const target = remote ? new URL(host.peerUrl) : gatewayTarget(hostId);
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(remote ? target.href : 'ws://' + target.host + '/connect?host=' + hostId, {
      headers: remote ? { Authorization: 'Bearer ' + host.credential } : {},
      handshakeTimeout: 10000, perMessageDeflate: false,
    });
    let sequence = 1;
    const pending = new Map();
    let resolved = false;
    let closing = false;
    const fail = (error) => {
      clearTimeout(timer);
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      pending.clear();
      if (!closing) {
        closing = true;
        ws.close();
      }
      if (!resolved) {
        resolved = true;
        rejectPromise(error);
      }
    };
    const timer = setTimeout(() => fail(Error('GATEWAY_TIMEOUT')), 15000);
    // A Web Agent sends ready once its native socket is open. Only the
    // Gateway transport expects a connect frame before sending ready.
    if (!remote) ws.on('open', () => ws.send(JSON.stringify({ type: 'connect' })));
    ws.on('message', (frame, binary) => {
      if (binary) return;
      let data;
      try { data = JSON.parse(String(frame)); } catch { return; }
      if (!resolved && data?.type === 'ready') {
        resolved = true;
        clearTimeout(timer);
        resolvePromise({
          request(method, params, timeoutMs = 45000, envelope = 'web/publication') {
            return new Promise((resolveRequest, rejectRequest) => {
              const id = sequence++;
              const requestTimeout = setTimeout(() => {
                pending.delete(id);
                rejectRequest(Error('GATEWAY_TIMEOUT'));
              }, timeoutMs);
              pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer: requestTimeout });
              ws.send(JSON.stringify(remote
                ? envelope === 'web/quotaGuard'
                  ? { id, method: 'web/quotaGuard', params }
                  : { id, method: 'web/publication', params: { method, params } }
                : { id, method, params }));
            });
          },
          close() {
            if (!closing) {
              closing = true;
              ws.close();
            }
          },
        });
        return;
      }
      if (!Number.isSafeInteger(data?.id) || data.method || !pending.has(data.id)) return;
      const request = pending.get(data.id);
      pending.delete(data.id);
      clearTimeout(request.timer);
      if (data.error) request.reject(Error(data.error.message || 'GATEWAY_REQUEST_FAILED'));
      else request.resolve(data.result);
    });
    ws.on('error', () => fail(Error('GATEWAY_UNAVAILABLE')));
    ws.on('close', () => fail(Error('GATEWAY_DISCONNECTED')));
  });
}

function currentQuotaGuardState() {
  if (!coordinator) throw Error('QUOTA_GUARD_PRIMARY_UNAVAILABLE');
  const setting = quotaGuardStore.readAuthoritativeSync();
  const localValue = quotaGuardStore.readRuntimeSync('6v');
  const persistedRemote = quotaGuardStore.readPeerRuntimeSync('noha')?.runtime ?? null;
  const remoteValue = persistedRemote ?? (remoteQuotaGuardReachable
    ? parseQuotaGuardRuntime(remoteQuotaGuardRuntime, 'noha') : remoteQuotaGuardRuntime);
  const local = localValue?.settingRevision === setting.revision ? localValue : null;
  const remote = remoteValue?.settingRevision === setting.revision ? remoteValue : null;
  const syncPending = !remoteQuotaGuardReachable || !remote;
  return buildQuotaGuardState(setting, syncPending,
    syncPending ? 'noha 离线或尚未确认共享设置' : null,
    remoteQuotaGuardSyncedAt, { '6v': local, noha: remote });
}

function publishQuotaGuardState(state) {
  const serialized = JSON.stringify(state);
  if (serialized === lastQuotaGuardStateJson) return;
  lastQuotaGuardStateJson = serialized;
  const frame = JSON.stringify({ method: 'quotaGuard/updated', params: { state } });
  for (const send of quotaGuardSubscribers) {
    try { send(frame); } catch { /* A disconnected browser is removed by its close handler. */ }
  }
}

async function syncPeerQuotaGuard() {
  if (!coordinator) return;
  quotaGuardSyncRequested = true;
  if (quotaGuardSyncPromise) return quotaGuardSyncPromise;
  quotaGuardSyncPromise = (async () => {
    do {
      quotaGuardSyncRequested = false;
      try {
        const peer = await openGatewaySession('noha');
        try {
          remoteQuotaGuardRuntime = await synchronizeQuotaGuardPeer(
            quotaGuardStore, '6v', 'noha',
            (params, timeoutMs) => peer.request('', params, timeoutMs, 'web/quotaGuard'));
          remoteQuotaGuardReachable = true;
          remoteQuotaGuardSyncedAt = Date.now();
        } finally { peer.close(); }
      } catch {
        remoteQuotaGuardReachable = false;
      }
    } while (quotaGuardSyncRequested);
  })().finally(() => {
    quotaGuardSyncPromise = null;
    try { publishQuotaGuardState(currentQuotaGuardState()); } catch { /* Invalid primary state is reported by the RPC. */ }
    if (quotaGuardSyncTimer) clearTimeout(quotaGuardSyncTimer);
    quotaGuardSyncTimer = setTimeout(() => {
      quotaGuardSyncTimer = null;
      void syncPeerQuotaGuard();
    }, 2_000);
  });
  return quotaGuardSyncPromise;
}

async function requestHostPublication(hostId, method, params, session) {
  if (!hostRegistry.has(hostId)) throw Error('UNKNOWN_HOST');
  if (session) return session.request(method, params);
  if (hostId === '6v') return requestLocalGateway(method, params);
  const peer = await openGatewaySession(hostId);
  try { return await peer.request(method, params); }
  finally { peer.close(); }
}

// Rules are synchronized only through verified native project IDs and dedicated homes.
const gitRules=promisify(execFile);
async function projectRuleHistory(file,options){
  if(!file.exists||file.filename!=='AGENTS.md')throw Error('RULES_HISTORY_UNAVAILABLE');
  const cwd=dirname(file.path);
  const git=async(args)=> (await gitRules('git',['-C',cwd,...args],{windowsHide:true,timeout:10000,maxBuffer:262144})).stdout;
  const commits=(await git(['log','-n','20','--format=%H','--','AGENTS.md'])).split(/\r?\n/).filter(c=>/^[a-f0-9]{40,64}$/.test(c));
  if(options.history===true)return {commits};
  if(!commits.includes(options.baseCommit))throw Error('RULES_HISTORY_UNAVAILABLE');
  const prefix=(await git(['rev-parse','--show-prefix'])).replace(/\r?\n$/,'');
  const base=await git(['show',options.baseCommit+':'+prefix+'AGENTS.md']);
  if(Buffer.byteLength(base)>131072||base.includes('\0'))throw Error('RULES_LIMIT');
  return {base};
}
async function localWorkbenchRules(target, write, options) {
  if (!target || target.hostId !== localHostId ||
      (target.projectId !== undefined ? typeof target.projectId!=='string'||!/^[\w-]{1,128}$/.test(target.projectId) : !['codex','dsh'].includes(target.backend)))
    throw Error('RULES_TARGET_INVALID');
  if (target.backend === 'dsh' && !target.projectId) {
    const home = join(process.env.LOCALAPPDATA, 'CodexMobileUI', 'DshHome');
    return write ? writeDshRules(home, write) : readDshRules(home);
  }
  const selection = target.projectId ? {kind:'projectRules',projectId:target.projectId,rootIndex:0} : {kind:'globalRules'};
  const current = await requestLocalGateway('workspace/hostFileRead',selection);
  // DSH and Codex share the plain project AGENTS.md. Do not silently treat a
  // Codex-only override as that common file.
  if (target.projectId && current.filename !== 'AGENTS.md') throw Error('RULES_PROJECT_OVERRIDE');
  if(options){if(!target.projectId||write)throw Error('RULES_TARGET_INVALID');return projectRuleHistory(current,options);}
  if (!write) return current;
  if (current.filename !== write.filename || current.revision !== write.revision) throw Error('RULES_CHANGED');
  return requestLocalGateway('workspace/hostFileWrite',{...selection,...write});
}
async function workbenchAccess(target, write, options) {
  if(target.hostId===localHostId)return localWorkbenchRules(target,write,options);
  const peer=hostRegistry.get(target.hostId);
  if(!peer)throw Error('RULES_TARGET_INVALID');
  const url=new URL('/internal/workbench-rules',peer.peerUrl);url.protocol='http:';
  const response=await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+peer.credential,'Content-Type':'application/json'},
    body:JSON.stringify({target,write,options}),redirect:'error',signal:AbortSignal.timeout(60000)});
  if(!response.ok)throw Error('RULES_UNAVAILABLE');
  const payload=await response.json();
  if(payload.error)throw Error(payload.error);
  return payload.result;
}
async function workbenchBody(req){
  if(!String(req.headers['content-type']??'').startsWith('application/json'))throw Error('INVALID_REQUEST');
  let length=0;const chunks=[];
  for await(const chunk of req){length+=chunk.length;if(length>850000)throw Error('INVALID_REQUEST');chunks.push(chunk);}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
const workbench=coordinator?new WorkbenchStore(resolve('.state/workbench-projects.json'),()=>hostRegistry.list().map(h=>h.id),workbenchAccess):null;

const wss = new WebSocketServer({ noServer: true, maxPayload: 384 * 1024, perMessageDeflate: false });
const assets = resolve('web/dist');
// Only the coordinator serves browser assets. The private noha agent does not
// configure a public browser origin and must not evaluate browser-only CSP.
const contentSecurityPolicy = coordinator ? webContentSecurityPolicy(config.origin) : null;
const allowedAssets = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'], ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'], ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'], ['.woff', 'font/woff'], ['.ttf', 'font/ttf'],
]);
let currentConnections = 0;
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
function browserAuthorized(req) {
  // The browser has no login. Restrict the HTTP Host to the chosen private
  // Tailscale Serve authority; the Coordinator itself stays on loopback.
  return coordinator && req.headers.host === new URL(config.origin).host;
}
function privatePeerAuthorized(req) {
  return req.socket.remoteAddress === '127.0.0.1' &&
    safeEqual(req.headers.authorization, 'Bearer ' + credential);
}
async function readReminderEvents(url, token, after) {
  url.searchParams.set('after', String(after));
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + token }, redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('REMINDER_FEED_UNAVAILABLE');
  }
  return (await response.json()).events;
}

async function postAutomation(url, token, body) {
  const response = await fetch(url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error',
    signal: AbortSignal.timeout(['automation/create', 'automation/update'].includes(body.method) &&
      (body.params.task ?? body.params.patch)?.modelMode !== 'none' ? 180000 : 15000),
  });
  if (!response.ok) { await response.body?.cancel(); throw Error('AUTOMATION_UNAVAILABLE'); }
  const value = await response.json();
  if (typeof value?.error === 'string') throw Error(value.error);
  if (!value || !('result' in value)) throw Error('AUTOMATION_UNAVAILABLE');
  return value.result;
}
async function automationBody(req) {
  const chunks = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length; if (bytes > 65536) throw Error('INVALID_PARAMS'); chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!body || typeof body !== 'object' || !automationMethods.has(body.method) ||
      !body.params || typeof body.params !== 'object' || Array.isArray(body.params) ||
      JSON.stringify(body.params).length > 32000) throw Error('INVALID_PARAMS');
  return body;
}
function automationReply(res, value) {
  if (!res.destroyed) res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(value));
}
const automationError = error => /^[A-Z][A-Z_]{2,80}$/.test(error?.message) ? error.message : 'AUTOMATION_UNAVAILABLE';

async function readLocalReminderEvents(after) {
  const token = readFileSync(resolve('.state/reminder-feed-token'), 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error('REMINDER_FEED_UNAVAILABLE');
  return readReminderEvents(new URL('http://127.0.0.1:48889/internal/reminder-events'), token, after);
}

async function publishDshVerified(payload){
  const token=readFileSync(resolve('.state/reminder-feed-token'),'utf8').trim();
  if(!/^[a-f0-9]{64}$/.test(token))throw Error('PUBLICATION_UNAVAILABLE');
  const response=await fetch('http://127.0.0.1:48889/internal/dsh-publication',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(120000),redirect:'error'});
  if(!response.ok)throw Error('PUBLICATION_UNAVAILABLE');
  return response.json();
}
function reject(socket, code = 403) {
  socket.end('HTTP/1.1 ' + code + ' Forbidden\r\nConnection: close\r\n\r\n');
}

const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/healthz' && req.socket.remoteAddress === '127.0.0.1') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return;
  }
  if(req.url==='/internal/dsh-schedule'&&req.method==='POST'){
    const header=req.headers.authorization??'';
    let authorized=false;
    if(req.socket.remoteAddress==='127.0.0.1'&&req.headers.host==='127.0.0.1:'+port&&!req.headers.origin&&/^Bearer [a-f0-9]{64}$/.test(header)){
      try{const token=readFileSync(resolve('.state/reminder-feed-token'),'utf8').trim();authorized=/^[a-f0-9]{64}$/.test(token)&&timingSafeEqual(Buffer.from(header),Buffer.from('Bearer '+token));}catch{}
    }
    if(!authorized){res.writeHead(403).end();return;}
    void (async()=>{
      const abort=new AbortController();
      res.once('close',()=>abort.abort());
      try{
        const chunks=[];let bytes=0;
        for await(const chunk of req){bytes+=chunk.length;if(bytes>65536)throw Error('INVALID_TASK');chunks.push(chunk);}
        const task=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(!validDshScheduledInput(task))throw Error('INVALID_TASK');
        res.writeHead(200,{'Content-Type':'application/x-ndjson','Cache-Control':'no-store'});
        res.flushHeaders();
        const emit=event=>{if(!abort.signal.aborted)res.write(JSON.stringify(event)+'\n');};
        await executeDshScheduled(enableDshHost(),task,emit,abort.signal);
        emit({type:'done'});
      }catch(error){
        if(!abort.signal.aborted){
          if(!res.headersSent)res.writeHead(400,{'Content-Type':'application/x-ndjson'});
          res.write(JSON.stringify({type:'error',reason:/^[A-Z_]+$/.test(error?.message)?error.message:'DSH_SCHEDULE_UNCONFIRMED'})+'\n');
        }
      }finally{if(!res.destroyed)res.end();}
    })();
    return;
  }
  if (!coordinator && req.method==='POST' && req.url==='/internal/workbench-rules') {
    if(req.headers.origin||!privatePeerAuthorized(req)){res.writeHead(403).end();return;}
    void (async()=>{
      const body=await workbenchBody(req);
      if(!body||Object.keys(body).some(k=>!['target','write','options'].includes(k)))throw Error('INVALID_REQUEST');
      const t=body.target,w=body.write,o=body.options;
      if(o!==undefined&&(!o||Object.keys(o).length!==1||!(o.history===true||/^[a-f0-9]{40,64}$/.test(o.baseCommit??''))))throw Error('INVALID_REQUEST');
      if(!t||Object.keys(t).some(k=>!['hostId','backend','projectId'].includes(k))||
         (w!==undefined&&(!w||Object.keys(w).sort().join(',')!=='filename,revision,text'||typeof w.text!=='string'||
          Buffer.byteLength(w.text)>131072||!['AGENTS.md','AGENTS.override.md'].includes(w.filename)||
          typeof w.revision!=='string'||!/^(missing|sha256:[a-f0-9]{64})$/.test(w.revision))))throw Error('INVALID_REQUEST');
      return localWorkbenchRules(t,w,o);
    })().then(result=>automationReply(res,{result})).catch(e=>automationReply(res,{error:/^[A-Z_]+$/.test(e.message)?e.message:'RULES_UNAVAILABLE'}));
    return;
  }
  if (!coordinator && req.method === 'POST' && req.url === '/internal/runtime') {
    if (req.headers.origin || !privatePeerAuthorized(req)) { res.writeHead(403).end(); return; }
    void runtimeBody(req).then(body => runtimeManagement.request(body))
      .then(result => automationReply(res, { result }))
      .catch(error => automationReply(res, { error: /^RUNTIME_[A-Z_]+$/.test(error?.message) ? error.message : 'RUNTIME_UNAVAILABLE' }));
    return;
  }
  if (!coordinator && req.method === 'POST' && req.url === '/internal/automation') {
    if (req.headers.origin || !privatePeerAuthorized(req)) { res.writeHead(403).end(); return; }
    void (async () => {
      const body = await automationBody(req);
      if (Object.keys(body).sort().join(',') !== 'method,params') throw Error('INVALID_PARAMS');
      return requestLocalGateway(body.method, body.params);
    })().then(result => automationReply(res, { result })).catch(error => automationReply(res, { error: automationError(error) }));
    return;
  }
  const reminderRequest = !coordinator && req.method === 'GET' &&
    /^\/internal\/reminder-events\?after=(0|[1-9]\d{0,15})$/.exec(req.url ?? '');
  if (reminderRequest) {
    const after = Number(reminderRequest[1]);
    if (req.headers.origin || !privatePeerAuthorized(req) || !Number.isSafeInteger(after)) {
      res.writeHead(403).end();
      return;
    }
    void readLocalReminderEvents(after).then((events) => {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ events }));
    }).catch(() => res.writeHead(503).end());
    return;
  }
  const dshRequest=!coordinator&&req.method==='GET'&&/^\/internal\/dsh-events\?after=(0|[1-9]\d{0,15})$/.exec(req.url??'');
  if(dshRequest){
    const after=Number(dshRequest[1]);
    if(req.headers.origin||!privatePeerAuthorized(req)||!Number.isSafeInteger(after)){res.writeHead(403).end();return;}
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({events:dshNotices.events.filter(e=>e.seq>after).slice(0,100)}));
    return;
  }
  if (!coordinator || !browserAuthorized(req)) {
    res.writeHead(403); res.end(); return;
  }
  const requestUrl = new URL(req.url ?? '/', 'http://localhost');
  const name = requestUrl.pathname;
  if (name === '/api/runtime' && req.method === 'POST' && requestUrl.search === '') {
    if (req.headers.origin !== config.origin || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      res.writeHead(403).end(); return;
    }
    void runtimeBody(req).then(body => {
      if (!body || Object.keys(body).sort().join(',') !== 'action,engine,hostId' || !hostRegistry.has(body.hostId)) throw Error('RUNTIME_REQUEST_INVALID');
      return runtimeAccess(body.hostId, { action: body.action, engine: body.engine });
    }).then(result => automationReply(res, { result }))
      .catch(error => automationReply(res, { error: /^RUNTIME_[A-Z_]+$/.test(error?.message) ? error.message : 'RUNTIME_UNAVAILABLE' }));
    return;
  }
  if (name === '/api/automation' && req.method === 'POST' && requestUrl.search === '') {
    if (req.headers.origin !== config.origin || !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      res.writeHead(403).end(); return;
    }
    void (async () => {
      const body = await automationBody(req);
      if (Object.keys(body).sort().join(',') !== 'hostId,method,params' || !hostRegistry.has(body.hostId)) throw Error('INVALID_PARAMS');
      if (body.hostId === '6v') return requestLocalGateway(body.method, body.params);
      if (body.hostId !== 'noha' && ['automation/create', 'automation/update', 'automation/run', 'automation/toggle'].includes(body.method)) {
        const setting = quotaGuardStore.readAuthoritativeSync();
        if (setting.enabled || setting.pending) throw Error('QUOTA_GUARD_ADDITIONAL_PEERS');
      }
      const peer = hostRegistry.get(body.hostId);
      const url = new URL('/internal/automation', peer.peerUrl);
      url.protocol = 'http:';
      return postAutomation(url, peer.credential, { method: body.method, params: body.params });
    })().then(result => automationReply(res, { result })).catch(error => automationReply(res, { error: automationError(error) }));
    return;
  }
  if (name === '/api/hosts' && req.method === 'GET' && requestUrl.search === '') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ primaryHostId: hostRegistry.primaryHostId, hosts: hostRegistry.list() }));
    return;
  }
  if (name === '/api/visualize' && req.method === 'GET') {
    const hostId = requestUrl.searchParams.get('host');
    const selection = {
      threadId: requestUrl.searchParams.get('thread'),
      itemId: requestUrl.searchParams.get('item'),
      index: Number(requestUrl.searchParams.get('index')),
    };
    if (!hostRegistry.has(hostId) || requestUrl.searchParams.size !== 4 ||
        !/^[0-7]$/.test(requestUrl.searchParams.get('index') ?? '') ||
        !validVisualizeSelection(selection)) {
      res.writeHead(400); res.end(); return;
    }
    void (async () => {
      let session;
      res.setHeader('Content-Security-Policy', VISUALIZE_FRAME_CSP);
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      try {
        const known = new RegExp('^"v' + VISUALIZE_FRAME_VERSION + '-([a-f0-9]{64})"$')
          .exec(typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : '');
        const params = known ? { ...selection, etag: '"' + known[1] + '"' } : selection;
        if (hostId !== '6v') session = await openGatewaySession(hostId);
        const method = 'workspace/visualize/read';
        const result = await (session ? session.request(method, params) : requestLocalGateway(method, params));
        if (!/^"[a-f0-9]{64}"$/.test(result?.etag)) throw Error('VISUALIZE_UNAVAILABLE');
        const etag = '"v' + VISUALIZE_FRAME_VERSION + '-' + result.etag.slice(1);
        if (known && etag === known[0]) {
          res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, max-age=300' });
          res.end(); return;
        }
        if (typeof result.data !== 'string' || result.data.length > Math.ceil(MAX_VISUALIZE_BYTES / 3) * 4) {
          throw Error('VISUALIZE_UNAVAILABLE');
        }
        const bytes = Buffer.from(result.data, 'base64');
        if (!bytes.length || bytes.length >= MAX_VISUALIZE_BYTES) throw Error('VISUALIZE_UNAVAILABLE');
        const html = visualizeFrame(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        res.writeHead(200, { ETag: etag, 'Cache-Control': 'private, max-age=300' });
        res.end(html);
      } catch {
        res.writeHead(404);
        res.end(visualizeFrame('<p role="status">互动组件暂时无法打开。</p>'));
      } finally { session?.close(); }
    })();
    return;
  }
  if (name === '/api/publication' && ['GET', 'HEAD'].includes(req.method ?? '')) {
    void (async () => {
      const hostId = requestUrl.searchParams.get('host');
      const id = requestUrl.searchParams.get('id');
      const mode = requestUrl.searchParams.get('mode') ?? 'download';
      if (!hostRegistry.has(hostId) || !isValidPublicationId(id) ||
          !['download', 'preview'].includes(mode) || requestUrl.searchParams.size !== 3) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Invalid publication request');
        return;
      }
      let session;
      try {
        session = await openGatewaySession(hostId);
        const file = await session.request('workspace/publication/stat', { id }, 45000);
        if (!file || file.status !== 'ready' || !Number.isSafeInteger(file.size) || file.size < 1 ||
            typeof file.name !== 'string') throw Error('PUBLICATION_UNAVAILABLE');
        const preview = mode === 'preview';
        const kind = preview ? file.previewKind : null;
        if (preview && !kind) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('No inline preview is available for this file');
          return;
        }
        const textPreview = preview && (kind === 'text' || kind === 'markdown');
        let range = parsePublicationRange(req.headers.range, file.size);
        if (range === false) {
          res.writeHead(416, {
            'Content-Range': `bytes */${file.size}`,
            'Accept-Ranges': 'bytes',
          });
          res.end();
          return;
        }
        if (textPreview) {
          const start = range?.start ?? 0;
          const end = Math.min(range?.end ?? file.size - 1, start + PUBLICATION_TEXT_PREVIEW_BYTES - 1);
          range = req.headers.range || end + 1 < file.size ? { start, end } : null;
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? file.size - 1;
        const length = end - start + 1;
        const mime = preview && (textPreview || kind === 'text')
          ? 'text/plain; charset=utf-8'
          : /^[\w.+-]+\/[\w.+-]+$/.test(String(file.mime ?? ''))
            ? file.mime : 'application/octet-stream';
        const filename = safePublicationFileName(file.name);
        const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/[%\\"]/g, '_');
        res.statusCode = range ? 206 : 200;
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Length', length);
        if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${file.size}`);
        res.setHeader('Content-Disposition', preview
          ? `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
          : `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
        if (textPreview && end + 1 < file.size) {
          res.setHeader('X-Codex-Preview-Truncated', 'true');
        }
        if (preview && kind === 'markup') {
          res.setHeader('Content-Security-Policy', ISOLATED_MARKUP_CSP);
        }
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        await streamPublicationRange(session, id, start, end, res);
        res.end();
      } catch {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Publication unavailable or expired');
        } else if (!res.writableEnded) res.destroy();
      } finally {
        session?.close();
      }
    })();
    return;
  }
  if(name==='/api/workbench'&&(req.method==='GET'||req.method==='POST')){
    if(req.method==='POST'&&req.headers.origin!==config.origin){res.writeHead(403).end();return;}
    void (async()=>{
      if(req.method==='GET')return workbench.read();
      const result=await workbench.mutate(await workbenchBody(req));
      void workbench.sync().catch(()=>{});
      return result;
    })().then(result=>automationReply(res,{result})).catch(e=>automationReply(res,{error:/^[A-Z_]+$/.test(e.message)?e.message:'WORKBENCH_UNAVAILABLE'}));
    return;
  }
  if (name === '/api/sidebar-pins' && (req.method === 'GET' || req.method === 'POST')) {
    const reply = (status, result) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
    };
    void (async () => {
      if (req.method === 'GET') return sidebarPins.list();
      if (req.headers.origin !== config.origin ||
          !String(req.headers['content-type'] ?? '').startsWith('application/json'))
        throw Error('INVALID_REQUEST');
      let raw = '';
      for await (const chunk of req) {
        raw += chunk.toString('utf8');
        if (raw.length > 2048) throw Error('INVALID_REQUEST');
      }
      const body = JSON.parse(raw);
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).length !== 2 || !('pin' in body) || !('pinned' in body))
        throw Error('INVALID_REQUEST');
      return sidebarPins.set(body.pin, body.pinned);
    })().then((result) => reply(200, result)).catch(() => reply(400, { error: 'PINS_REQUEST_FAILED' }));
    return;
  }
  if (name === '/api/thread-completions' && (req.method === 'GET' || req.method === 'POST')) {
    void handleThreadCompletionsHttp(req, res, threadCompletions, config.origin);
    return;
  }
  if (name === '/api/file-path-hosts' && (req.method === 'GET' || req.method === 'POST')) {
    const reply = (status, result) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    };
    void (async () => {
      if (req.method === 'GET') return pathSettings.read();
      if (req.headers.origin !== config.origin ||
          !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        throw Error('INVALID_REQUEST');
      }
      let raw = '';
      for await (const chunk of req) {
        raw += chunk.toString('utf8');
        if (raw.length > 4096) throw Error('INVALID_REQUEST');
      }
      return pathSettings.save(JSON.parse(raw));
    })().then((result) => reply(200, result))
      .catch(() => reply(400, { error: 'PATH_HOSTS_REQUEST_FAILED' }));
    return;
  }
  if (name === '/api/file-path-overlays' && (req.method === 'GET' || req.method === 'POST')) {
    const reply = (status, result) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    };
    void (async () => {
      if (req.method === 'GET') {
        const query = new URL(req.url, config.origin);
        return pathOverlays.read(query.searchParams.get('host'),
          query.searchParams.get('thread'));
      }
      if (req.headers.origin !== config.origin ||
          !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        throw Error('INVALID_REQUEST');
      }
      let raw = '';
      for await (const chunk of req) {
        raw += chunk.toString('utf8');
        if (raw.length > 20000) throw Error('INVALID_REQUEST');
      }
      return pathOverlays.save(JSON.parse(raw));
    })().then((result) => reply(200, result))
      .catch(() => reply(400, { error: 'PATH_OVERLAY_REQUEST_FAILED' }));
    return;
  }
  if (req.method !== 'GET') { res.writeHead(403); res.end(); return; }
  const relative = name === '/' ? '/index.html' : name;
  let decoded;
  try { decoded = decodeURIComponent(relative); } catch { res.writeHead(400); res.end(); return; }
  const target = resolve(assets, '.' + decoded);
  if (!target.startsWith(assets + sep) || !allowedAssets.has(extname(target)) || !existsSync(target)) {
    res.writeHead(404); res.end(); return;
  }
  res.setHeader('Content-Type', allowedAssets.get(extname(target)));
  res.setHeader('Content-Security-Policy', contentSecurityPolicy);
  createReadStream(target).on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); }).pipe(res);
});

// Browser may only make these bounded RPC calls. In particular, no cwd, arbitrary
// native filesystem operations, full access, or unbounded sandbox overrides.
function validId(x) { return typeof x === 'string' && x.length > 0 && x.length <= 128; }
function subset(p, keys) { return Object.keys(p).every((key) => keys.includes(key)); }
function validPermissions(p) {
  if (!subset(p, ['permissions','approvalsReviewer'])) return false;
  if (p.permissions === undefined) return p.approvalsReviewer === undefined;
  if (![':workspace', ':read-only', ':danger-full-access'].includes(p.permissions)) return false;
  if (p.approvalsReviewer !== undefined && !['user','auto_review'].includes(p.approvalsReviewer)) return false;
  return p.permissions !== ':danger-full-access' || p.approvalsReviewer !== 'auto_review';
}
function validTextInput(input, withImages = false) {
  return Array.isArray(input) && input.length >= 1 &&
    input.length <= (withImages ? 13 : 9) && input[0]?.type === 'text' &&
    typeof input[0]?.text === 'string' && (input[0].text.trim().length > 0 || input.length > 1) &&
    input[0].text.length <= 12_000 && subset(input[0], ['type','text']) &&
    input.filter((item) => item?.type === 'localImage').length <= (withImages ? 4 : 0) &&
    input.filter((item) => ['mention', 'skill'].includes(item?.type)).length <= 8 &&
    input.slice(1).every((item) => {
      if (!item || typeof item !== 'object') return false;
      if (item.type === 'localImage') return withImages && subset(item, ['type','path']) &&
        typeof item.path === 'string' && item.path.length > 0 && item.path.length <= 400;
      if (!['mention','skill'].includes(item.type) || !subset(item, ['type','name','path']) ||
        typeof item.name !== 'string' || item.name.length < 1 || item.name.length > 100 ||
        typeof item.path !== 'string' || item.path.length > 4096) return false;
      return item.type === 'mention' ? /^(app|plugin):\/\/[^\s]+$/.test(item.path)
        : /^(?:[A-Za-z]:[\\/]|\/).+[/\\]SKILL\.md$/i.test(item.path);
    });
}
/** Query-only RPCs share one minimal policy instead of per-feature bridge handlers. */
function catalogFrame(method, p) {
  if (!/^(skills|app|plugin)\/(list|installed)$/.test(method)) return false;
  return Object.entries(p).every(([key, value]) => {
    if (key === 'cwds') return Array.isArray(value) && value.length <= 1 &&
      value.every((cwd) => typeof cwd === 'string' && cwd.length <= 4096 &&
        (/^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('/')));
    if (key === 'threadId') return validId(value);
    if (key === 'cursor') return typeof value === 'string' && value.length > 0 && value.length <= 1024;
    if (key === 'limit') return Number.isInteger(value) && value >= 1 && value <= 100;
    return (key === 'forceReload' || key === 'forceRefetch') && typeof value === 'boolean';
  });
}
function validCollaborationMode(mode, model) {
  if (mode === undefined) return true;
  if (!mode || typeof mode !== 'object' || !subset(mode, ['mode','settings']) ||
      !['default','plan'].includes(mode.mode)) return false;
  const settings = mode.settings;
  return settings && typeof settings === 'object' &&
    subset(settings, ['model','reasoning_effort','developer_instructions']) &&
    validModelIdentifier(settings.model) &&
    settings.model === model &&
    (settings.reasoning_effort === null ||
      ['minimal','low','medium','high','xhigh','max','ultra','persistent'].includes(settings.reasoning_effort)) &&
    settings.developer_instructions === null;
}
function allowedFrame(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  if (msg.method === 'initialized') return msg.id === undefined && subset(msg, ['method', 'params']);
  if (!Number.isSafeInteger(msg.id) || msg.id < 1 || msg.id > 999999999 ||
      typeof msg.method !== 'string' || !msg.params || typeof msg.params !== 'object' ||
      Array.isArray(msg.params) || !subset(msg, ['id', 'method', 'params'])) return false;
  const p = msg.params;
  if (msg.method === 'quotaGuard/state') return coordinator && Object.keys(p).length === 0;
  if (msg.method === 'quotaGuard/set') return coordinator &&
    subset(p, ['enabled', 'expectedRevision', 'thresholdPercent']) &&
    (!('thresholdPercent' in p) || isQuotaGuardThreshold(p.thresholdPercent)) &&
    typeof p.enabled === 'boolean' && Number.isSafeInteger(p.expectedRevision) &&
    p.expectedRevision >= 0;
  if (msg.method === 'web/quotaGuard') return !coordinator &&
    parseQuotaGuardPeerSyncRequest(p, '6v') !== null;
  if (msg.method.startsWith('web/image/')) return isValidImageRpc(msg.method, p);
  if (msg.method.startsWith('web/attachment/')) return validDocumentUploadRpc(msg.method, p);
  if (msg.method === 'web/pluginManage') return validPluginManagement(p,'codex');
  if (msg.method === 'web/pathResolve') return subset(p, ['text', 'hosts']) &&
    Object.keys(p).length === 2 && typeof p.text === 'string' &&
    p.text.length <= 12000 && p.hosts && typeof p.hosts === 'object' &&
    !Array.isArray(p.hosts) && JSON.stringify(p.hosts).length <= 4096 &&
    (() => { try { const hosts = validatePathHosts(p.hosts); return !coordinator || Object.keys(hosts).every(isKnownHost); } catch { return false; } })();
  if (msg.method === 'web/automation') {
    return subset(p, ['method', 'params']) && Object.keys(p).length === 2 &&
      automationMethods.has(p.method) && p.params && typeof p.params === 'object' &&
      !Array.isArray(p.params) && JSON.stringify(p.params).length <= 32000;
  }
  if (msg.method === 'web/hostFile') {
    if (!subset(p, ['method', 'params']) || Object.keys(p).length !== 2 ||
        !['workspace/hostFileRead', 'workspace/hostFileWrite'].includes(p.method) ||
        !p.params || typeof p.params !== 'object' || Array.isArray(p.params)) return false;
    const f = p.params;
    if (!['globalRules', 'projectRules', 'config'].includes(f.kind) ||
        Object.keys(f).some((key) => ![
          'kind', 'projectId', 'rootIndex', 'text', 'revision', 'filename',
        ].includes(key))) return false;
    if (f.kind === 'projectRules') {
      if (typeof f.projectId !== 'string' || !/^[\w-]{1,128}$/.test(f.projectId) ||
          (f.rootIndex !== undefined && (!Number.isInteger(f.rootIndex) ||
          f.rootIndex < 0 || f.rootIndex > 31))) return false;
    } else if (f.projectId !== undefined || f.rootIndex !== undefined) return false;
    if (p.method === 'workspace/hostFileRead') return subset(f, ['kind','projectId','rootIndex']);
    return typeof f.text === 'string' && Buffer.byteLength(f.text, 'utf8') <= 262144 &&
      !f.text.includes(String.fromCharCode(0)) && typeof f.revision === 'string' &&
      /^(missing|sha256:[a-f0-9]{64})$/.test(f.revision) &&
      ['AGENTS.md', 'AGENTS.override.md', 'config.toml'].includes(f.filename);
  }
  if (msg.method === 'web/publication') {
    if (!subset(p, ['method','params']) || Object.keys(p).length !== 2) return false;
    if (p.method === 'workspace/visualize/read') return !coordinator && validVisualizeSelection(p.params);
    if (!['workspace/publication/list','workspace/publication/publish',
          'workspace/publication/stat','workspace/publication/read'].includes(p.method) ||
        !p.params || typeof p.params !== 'object' || Array.isArray(p.params)) return false;
    const f = p.params;
    if (p.method === 'workspace/publication/list') return subset(f,['threadId']) &&
      typeof f.threadId === 'string' && /^[a-f\d-]{36}$/i.test(f.threadId);
    if (p.method === 'workspace/publication/publish') return subset(f,['threadId','itemId','linkIndex']) &&
      Object.keys(f).length === 3 && typeof f.threadId === 'string' &&
      /^[a-f\d-]{36}$/i.test(f.threadId) &&
      typeof f.itemId === 'string' && /^[\w.:-]{1,200}$/.test(f.itemId) &&
      Number.isSafeInteger(f.linkIndex) && f.linkIndex >= 0 && f.linkIndex < 20;
    if (p.method === 'workspace/publication/stat') return subset(f,['id']) &&
      Object.keys(f).length === 1 && typeof f.id === 'string' && /^[a-f0-9]{64}$/.test(f.id);
    return subset(f,['id','offset']) && Object.keys(f).length === 2 &&
      typeof f.id === 'string' && /^[a-f0-9]{64}$/.test(f.id) &&
      Number.isSafeInteger(f.offset) && f.offset >= 0;
  }
  if (msg.method === 'web/projectDirectories') {
    return subset(p, ['locator']) &&
      (p.locator === undefined || typeof p.locator === 'string' &&
        /^r\d{1,2}(?:\/[\w%.-]+){0,13}$/.test(p.locator) && p.locator.length <= 1600);
  }
  if (msg.method === 'web/projectCreate') {
    return subset(p, ['name', 'locator', 'idempotencyKey', 'agent']) &&
      Object.keys(p).length === 4 && ['codex','dsh'].includes(p.agent) &&
      typeof p.name === 'string' && [...p.name.trim()].length >= 1 &&
      [...p.name].length <= 80 && !/[\x00-\x1f]/.test(p.name) &&
      typeof p.locator === 'string' && /^r\d{1,2}(?:\/[\w%.-]+){0,13}$/.test(p.locator) &&
      p.locator.length <= 1600 &&
      typeof p.idempotencyKey === 'string' &&
      /^\d{13}-[a-f0-9]{16,40}$/.test(p.idempotencyKey);
  }
  if (catalogFrame(msg.method, p)) return true;
  if (msg.method === 'web/start') return subset(p, ['projectId','permissions','approvalsReviewer','model','effort']) &&
    (p.projectId === null || validId(p.projectId)) &&
    (p.model === undefined || validModelIdentifier(p.model)) &&
    (p.effort === undefined || ['minimal','low','medium','high','xhigh','max','ultra','persistent'].includes(p.effort)) &&
    (p.effort === undefined || p.model !== undefined) &&
    validPermissions(Object.fromEntries(Object.entries(p).filter(([key]) => ['permissions','approvalsReviewer'].includes(key))));
  if (msg.method === 'initialize') return subset(p, ['clientInfo', 'capabilities']) &&
    p.clientInfo?.name === 'codex_multi_host_web' && p.clientInfo?.version === '0.1.0';
  if (msg.method === 'project/list') return subset(p, ['limit', 'cursor']) &&
    (p.limit === undefined || Number.isInteger(p.limit) && p.limit >= 1 && p.limit <= 100) &&
    (p.cursor === undefined || validId(p.cursor));
  if (msg.method === 'thread/search' || (msg.method === 'thread/list' && p.searchTerm !== undefined)) {
    const keys = ['searchTerm', 'limit', 'cursor', 'archived', 'sortKey', 'sourceKinds'];
    const titlesOnly = msg.method === 'thread/list';
    return subset(p, titlesOnly ? [...keys, 'modelProviders', 'useStateDbOnly'] : keys) &&
      typeof p.searchTerm === 'string' && p.searchTerm.trim().length > 0 &&
      p.searchTerm.length <= 200 && !/[\x00-\x1f\x7f]/.test(p.searchTerm) &&
      Number.isInteger(p.limit) && p.limit >= 1 && p.limit <= 50 &&
      p.archived === false && p.sortKey === 'recency_at' &&
      Array.isArray(p.sourceKinds) && p.sourceKinds.length === 0 &&
      (p.cursor === undefined || validId(p.cursor)) &&
      (!titlesOnly || p.useStateDbOnly === true && Array.isArray(p.modelProviders) && p.modelProviders.length === 0);
  }
  if (msg.method === 'thread/list' && p.attachedToThreadId !== undefined)
    return subset(p, ['attachedToThreadId', 'limit', 'cursor', 'archived', 'sortKey', 'modelProviders', 'useStateDbOnly']) &&
      validId(p.attachedToThreadId) && p.limit === 100 && p.archived === false && p.useStateDbOnly === true &&
      p.sortKey === 'recency_at' && Array.isArray(p.modelProviders) && p.modelProviders.length === 0 &&
      (p.cursor === undefined || validId(p.cursor));
  if (msg.method === 'thread/list') return subset(p, ['limit', 'cursor', 'archived', 'sortKey', 'modelProviders']) &&
    p.limit === 100 && p.sortKey === 'recency_at' && Array.isArray(p.modelProviders) && p.modelProviders.length === 0 &&
    (p.archived === undefined || p.archived === true) && (p.cursor === undefined || validId(p.cursor));
  if (msg.method === 'thread/read') return subset(p, ['threadId', 'includeTurns']) &&
    validId(p.threadId) && p.includeTurns === true;
  if (msg.method === 'thread/resume') return subset(p, ['threadId']) && validId(p.threadId);
  if (msg.method === 'web/permissionFromConfig') return subset(p, ['threadId']) &&
    typeof p.threadId === 'string' && /^[0-9a-f-]{36}$/i.test(p.threadId);
  if (msg.method === 'web/subAgent/read') return subset(p, ['threadId', 'agentThreadId']) &&
    validId(p.threadId) && validId(p.agentThreadId) && p.threadId !== p.agentThreadId;
  if (msg.method === 'web/subAgent/activity') return subset(p, ['threadId', 'agentThreadId']) &&
    validId(p.threadId) && validId(p.agentThreadId) && p.threadId !== p.agentThreadId;
  if (msg.method === 'thread/compact/start') return subset(p, ['threadId']) && validId(p.threadId);
  if (msg.method === 'thread/fork' && p.attachToSource === true)
    return subset(p, ['threadId', 'attachToSource', 'excludeTurns']) &&
      validId(p.threadId) && p.excludeTurns === true;
  if (msg.method === 'thread/fork') return subset(p, ['threadId','lastTurnId','excludeTurns']) &&
    validId(p.threadId) && validId(p.lastTurnId) && p.excludeTurns === true;
  if (msg.method === 'thread/settings/update') {
    return validThreadSettingsUpdate(p, {
      subset, validId, validModelIdentifier, validPermissions,
    });
  }
  if (msg.method === 'project/read') return subset(p, ['projectId']) && validId(p.projectId);
  if (msg.method === 'model/list') return subset(p, ['limit', 'cursor']) &&
    (p.limit === undefined || p.limit === 100) && (p.cursor === undefined || validId(p.cursor));
  if (msg.method === 'permissionProfile/list') return Object.keys(p).length === 0;
  if (msg.method === 'account/rateLimits/read') return Object.keys(p).length === 0;
  if (msg.method === 'turn/start') return subset(p, ['threadId','input','model','effort',
    'permissions','approvalsReviewer','collaborationMode']) &&
    validId(p.threadId) && validTextInput(p.input, true) &&
    (p.model === undefined || validModelIdentifier(p.model)) &&
    (p.effort === undefined || ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(p.effort)) &&
    validPermissions(Object.fromEntries(Object.entries(p).filter(([key]) => ['permissions','approvalsReviewer'].includes(key)))) &&
    validCollaborationMode(p.collaborationMode, p.model);
  if (msg.method === 'turn/steer') return subset(p, ['threadId','input','expectedTurnId']) &&
    validId(p.threadId) && validId(p.expectedTurnId) && validTextInput(p.input, true);
  if (msg.method === 'thread/queue/list') return subset(p, ['threadId','limit','cursor']) &&
    validId(p.threadId) && p.limit === 100 && (p.cursor === undefined || validId(p.cursor));
  if (msg.method === 'thread/queue/add') return subset(p, ['threadId','clientUserMessageId','input']) &&
    validId(p.threadId) && validId(p.clientUserMessageId) && validTextInput(p.input);
  if (msg.method === 'thread/queue/delete' || msg.method === 'thread/queue/start') {
    return subset(p, ['threadId','queuedSubmissionId']) && validId(p.threadId) && validId(p.queuedSubmissionId);
  }
  if (msg.method === 'thread/goal/get') return subset(p, ['threadId']) && validId(p.threadId);
  if (msg.method === 'thread/goal/clear') return subset(p, ['threadId','origin']) &&
    validId(p.threadId) && p.origin === 'user';
  if (msg.method === 'thread/goal/set') return subset(p, ['threadId','origin','objective','status']) &&
    validId(p.threadId) && p.origin === 'user' &&
    ((p.status === 'active' && p.objective === undefined) ||
      (p.status === undefined && typeof p.objective === 'string' &&
      p.objective.trim().length > 0 && [...p.objective].length <= 4000 && !p.objective.includes('\0')));
  if (msg.method === 'turn/interrupt') return subset(p, ['threadId', 'turnId']) &&
    validId(p.threadId) && validId(p.turnId);
  if (msg.method === 'thread/archive' || msg.method === 'thread/unarchive') {
    return subset(p, ['threadId']) && validId(p.threadId);
  }
  if (msg.method === 'thread/delete') return subset(p, ['threadId']) && validId(p.threadId);
  if (msg.method === 'thread/metadata/update') return subset(p, ['threadId','projectId']) &&
    validId(p.threadId) && (p.projectId === '' || validId(p.projectId));
  if (msg.method === 'thread/name/set') return subset(p, ['threadId','name']) &&
    validId(p.threadId) && typeof p.name === 'string' &&
    [...p.name.trim()].length >= 1 && [...p.name.trim()].length <= 80 &&
    !/[\x00-\x1f]/.test(p.name);
  return false;
}

function attachRelay(browser, upstreamUrl, headers = {}, targetHostId = localHostId) {
  // Headers identify the Coordinator's outbound relay to an Agent. The Agent's
  // inner relay to its own native App Server omits them and owns mobile transforms.
  const remotePeer = typeof headers.Authorization === 'string';
  const relayHostId = remotePeer ? null : targetHostId;
  const upstream = new WebSocket(upstreamUrl, { headers, perMessageDeflate: false, handshakeTimeout: 10000, maxPayload: 16 * 1024 * 1024 });
  let upstreamReady = false;
  const approvalBridge = new ApprovalBridge();
  const pendingInternal = new Map();
  // Once a parent snapshot proves this native child attachment, retain that
  // bounded proof for this browser connection so live child polling does not
  // reread the parent's complete history for every child refresh.
  const subAgentReadProofs = new SubAgentProofCache();
  // Only proven, currently active children are resumed to attach this native
  // connection to their turn/item events. Keep subscriptions connection-scoped.
  const subAgentSubscriptions = new Map();
  const createdHere = new Map();
  const firstTurnRequests = new Map();
  let internalId = 1_000_000_000;
  const internalRequest = (method, params, timeoutMs = 15000) => new Promise((resolvePromise, rejectPromise) => {
    if (!upstreamReady) { rejectPromise(Error('HOST_OFFLINE')); return; }
    const id = internalId++;
    const timer = setTimeout(() => { pendingInternal.delete(id); rejectPromise(Error('NATIVE_TIMEOUT')); }, timeoutMs);
    pendingInternal.set(id, { resolvePromise, rejectPromise, timer });
    upstream.send(JSON.stringify({ id, method, params }));
  });
  // On a noha route the Coordinator merely forwards validated frames. The
  // noha Agent validates uploaded-file ownership on its own local connection.
  const scheduleCalls = remotePeer ? null : new ScheduleTaskCalls(internalRequest, requestLocalGateway);
  const interactiveRequests = new Map();
  const interactiveTurns = new Map();
  const images = remotePeer ? null : createImageStore(resolve('.state'), (threadId) =>
    internalRequest('thread/read', { threadId, includeTurns: true }));
  const documents = remotePeer ? null : createAttachmentUploader();
  const safeSend = (frame) => {
    if (browser.readyState === WebSocket.OPEN) browser.send(String(frame), { binary: false });
  };
  if (coordinator && !remotePeer) {
    const sendQuotaGuardState = (frame) => {
      if (browser.readyState === WebSocket.OPEN) browser.send(frame, { binary: false });
    };
    quotaGuardSubscribers.add(sendQuotaGuardState);
    browser.once('close', () => quotaGuardSubscribers.delete(sendQuotaGuardState));
  }
  function titleInput(input) {
    const raw = Array.isArray(input) && typeof input[0]?.text === 'string' ? input[0].text : '';
    const delimiter = '\n\n## My request for Codex:\n\n';
    const visible = raw.startsWith('# Files mentioned by the user:\n\n')
      ? raw.split(delimiter).slice(1).join(delimiter) : raw;
    return /^请查看我附带的图片[。]?$/.test(visible.trim()) ? '' : visible.trim();
  }
  async function verifyModelChoice(model, effort) {
    if (model === undefined) return;
    const listed = await internalRequest('model/list', { limit: 100 });
    const match = listed?.data?.find((item) => item.id === model || item.model === model);
    if (!match) throw Error('MODEL_NOT_AVAILABLE');
    if (effort !== undefined && !match.supportedReasoningEfforts?.some((item) => item.reasoningEffort === effort))
      throw Error('EFFORT_NOT_AVAILABLE');
  }
  async function prepareStart(request) {
    await verifyModelChoice(request.params.model, request.params.effort);
    const projectId = request.params.projectId;
    let cwd;
    if (projectId === null) {
      // Host-owned generated directory; browser cannot provide or choose a path.
      const local = process.env.LOCALAPPDATA;
      if (!local) throw Error('LOCAL_PROFILE_MISSING');
      cwd = join(local, 'CodexMobileUI', 'CodexHome', 'web-workspaces', 'web-' + randomUUID());
      mkdirSync(cwd, { recursive: true });
    } else {
      const result = await internalRequest('project/read', { projectId });
      const project = result?.project;
      if (!project || project.id !== projectId || !Array.isArray(project.roots)) throw Error('PROJECT_UNAVAILABLE');
      if (project.metadata?.['mobileui.agent'] === 'dsh') throw Error('PROJECT_AGENT_MISMATCH');
      const root = project.roots.map((r) => typeof r === 'string' ? r : r?.path)
        .find((r) => typeof r === 'string' && /^[A-Za-z]:[\\/]/.test(r));
      if (!root) throw Error('PROJECT_ROOT_UNAVAILABLE');
      cwd = root;
    }
    const requested = { ...(request.params.permissions ? { permissions: request.params.permissions } : {}),
      ...(request.params.approvalsReviewer ? { approvalsReviewer: request.params.approvalsReviewer } : {}) };
    if (requested.permissions) {
      const profiles = await internalRequest('permissionProfile/list', {});
      if (!Array.isArray(profiles?.data) ||
          !profiles.data.some((profile) => profile?.id === requested.permissions && profile.allowed === true))
        throw Error('PERMISSION_NOT_ALLOWED');
    }
    // Omitted permission fields always mean the effective native config.toml,
    // including for a new chat without a named project.
    const started = await internalRequest('thread/start', { cwd,
      ...(projectId ? { projectId, dynamicTools: [scheduleTaskTool, listScheduleModelsTool] } : {}),
      ...(request.params.model ? { model: request.params.model } : {}),
      ...(request.params.effort ? { config: { model_reasoning_effort: request.params.effort } } : {}),
      ...requested });
    if (started?.thread?.id) createdHere.set(started.thread.id, { cwd });
    return started;
  }
  upstream.on('open', () => {
    upstreamReady = !remotePeer;
    if (!remotePeer) safeSend(JSON.stringify({ type: 'ready' }));
  });
  upstream.on('message', (data, binary) => {
    if (binary) return;
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!remotePeer && msg?.method === 'thread/deleted' && typeof msg.params?.threadId === 'string') {
      subAgentReadProofs.invalidateParent(msg.params.threadId);
    }
    if (['thread/deleted', 'thread/closed'].includes(msg?.method)) subAgentSubscriptions.delete(msg.params?.threadId);
    if (scheduleCalls && msg?.method === 'item/tool/call' &&
        (Number.isSafeInteger(msg.id) || typeof msg.id === 'string') &&
        msg.params?.namespace == null &&
        [scheduleTaskTool.name, listScheduleModelsTool.name].includes(msg.params?.tool)) {
      const { threadId, turnId } = msg.params;
      const result = typeof threadId === 'string' && interactiveTurns.get(turnId) === threadId
        ? scheduleCalls.handle(msg.params)
        : Promise.resolve({ success: false, contentItems: [
          { type: 'inputText', text: 'Scheduling requires a turn started in the interactive MobileUI chat.' },
        ] });
      void result.then((output) => {
        if (upstream.readyState === WebSocket.OPEN) {
          upstream.send(JSON.stringify({ id: msg.id, result: output }));
        }
      });
      return;
    }
    if (scheduleCalls && !msg?.method && interactiveRequests.has(msg?.id)) {
      const threadId = interactiveRequests.get(msg.id);
      interactiveRequests.delete(msg.id);
      if (typeof msg.result?.turn?.id === 'string' && msg.result.turn.status === 'inProgress') {
        interactiveTurns.set(msg.result.turn.id, threadId);
      }
    }
    if (scheduleCalls && msg?.method === 'turn/completed') {
      const turnId = msg.params?.turn?.id;
      interactiveTurns.delete(turnId);
      scheduleCalls.finish(msg.params?.threadId, turnId);
    }
    if (notificationFeed && msg?.method === 'turn/completed' &&
        isKnownHost(targetHostId)) {
      const hostId = targetHostId;
      void notificationFeed.observe(hostId, msg.params,
        (host, thread, turnId) => notificationFeed.titleReaders.get(host)?.(host, thread, turnId)
          ?? internalRequest('thread/read', { threadId: thread, includeTurns: true }))
        .catch(() => undefined);
    }
    if (remotePeer && msg.type === 'ready') upstreamReady = true;
    if (!approvalBridge.observeNativeFrame(msg)) {
      browser.close(1011, 'ambiguous native approval');
      return;
    }
    if (typeof msg.id === 'number' && !msg.method && pendingInternal.has(msg.id)) {
      const pending = pendingInternal.get(msg.id);
      clearTimeout(pending.timer); pendingInternal.delete(msg.id);
      if (msg.error) pending.rejectPromise(Error('NATIVE_RPC_FAILED'));
      else pending.resolvePromise(msg.result);
      return;
    }
    if (typeof msg.id === 'number' && !msg.method && firstTurnRequests.has(msg.id)) {
      const pending = firstTurnRequests.get(msg.id);
      firstTurnRequests.delete(msg.id);
      if (!msg.error && (msg.result?.turn?.id || pending.goal && msg.result)) {
        try { if (pending.message) titleService.enqueue(pending.threadId, pending.cwd, pending.message); }
        catch { /* Title is optional; an accepted turn must remain accepted. */ }
        createdHere.delete(pending.threadId);
      }
    }
    safeSend(redactNativeDiffFrame(data.toString()));
  });
  browser.on('message', (data, binary) => {
    if (binary || data.length > 384 * 1024) { browser.close(1008); return; }
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { browser.close(1008); return; }
    const approvalReply = msg && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))
      ? approvalBridge.consumeMobileReply(data.toString(), binary) : 'not-reply';
    if (approvalReply === 'rejected') { browser.close(1008, 'invalid approval response'); return; }
    if (approvalReply === 'allowed' || typeof approvalReply === 'object') {
      if (upstreamReady && upstream.readyState === WebSocket.OPEN) {
        // Only the native-facing relay translates the validated permission decision.
        upstream.send(remotePeer || approvalReply === 'allowed' ? data.toString() : approvalReply.forwarded,
          { binary: false }, error => { if (error) browser.close(1011, 'approval transport failed'); });
      } else browser.close(1011, 'approval upstream unavailable');
      return;
    }
    if (!allowedFrame(msg)) {
      if (Number.isSafeInteger(msg?.id)) safeSend(JSON.stringify({ id: msg.id, error: { code: -32602, message: 'RPC_NOT_ALLOWED' } }));
      else browser.close(1008);
      return;
    }
    if (msg.method === 'quotaGuard/state' || msg.method === 'quotaGuard/set') {
      if (!coordinator || remotePeer) {
        safeSend(JSON.stringify({ id: msg.id, error: { code: -32000,
          message: 'QUOTA_GUARD_PRIMARY_UNAVAILABLE' } }));
        return;
      }
      void (async () => {
        let state;
        if (msg.method === 'quotaGuard/set') {
          if (msg.params.enabled && hasAdditionalPeers()) throw Error('QUOTA_GUARD_ADDITIONAL_PEERS');
          await quotaGuardStore.setEnabled(msg.params.enabled, msg.params.expectedRevision,
            Date.now(), msg.params.thresholdPercent);
          await syncPeerQuotaGuard();
        }
        state = currentQuotaGuardState();
        publishQuotaGuardState(state);
        safeSend(JSON.stringify({ id: msg.id, result: { state } }));
      })().catch((error) => {
        const known = new Set(['QUOTA_GUARD_CONFLICT', 'QUOTA_GUARD_BUSY',
          'QUOTA_GUARD_STATE_INVALID', 'QUOTA_GUARD_INVALID_PARAMS', 'QUOTA_GUARD_ADDITIONAL_PEERS']);
        safeSend(JSON.stringify({ id: msg.id, error: { code: -32000,
          message: known.has(error?.message) ? error.message : 'QUOTA_GUARD_UNAVAILABLE' } }));
      });
      return;
    }
    if (msg.method === 'web/quotaGuard') {
      if (coordinator || localHostId !== 'noha') {
        safeSend(JSON.stringify({ id: msg.id, error: { code: -32000,
          message: 'QUOTA_GUARD_PEER_ONLY' } }));
        return;
      }
      try {
        const result = handleQuotaGuardPeerSync(
          quotaGuardStore, msg.params, '6v', 'noha');
        safeSend(JSON.stringify({ id: msg.id, result }));
      } catch {
        safeSend(JSON.stringify({ id: msg.id, error: { code: -32000,
          message: 'QUOTA_GUARD_SYNC_FAILED' } }));
      }
      return;
    }
    if (!upstreamReady) { safeSend(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'HOST_OFFLINE' } })); return; }
    // Direct relay bypasses the per-host Gateway. Gate every model-work method
    // here too, after upload/path/preparation branches and immediately before
    // the final native send below.
    // The existing shared quota monitor is a two-host protocol. Never allow an
    // additional peer to silently bypass the active authoritative protection.
    if (remotePeer && targetHostId !== 'noha' &&
        (quotaGuardGuardedMethod(msg.method) || (msg.method === 'web/automation' &&
          ['automation/create', 'automation/update', 'automation/run', 'automation/toggle'].includes(msg.params.method)))) {
      let protectedMode = true;
      try { const setting = quotaGuardStore.readAuthoritativeSync(); protectedMode = setting.enabled || setting.pending; }
      catch { /* Fail closed on unverified protection state. */ }
      if (protectedMode) {
        safeSend(JSON.stringify({ id: msg.id, error: { code: -32000,
          message: 'QUOTA_GUARD_ADDITIONAL_PEERS' } }));
        return;
      }
    }
    if (relayHostId && quotaGuardGuardedMethod(msg.method)) {
      const admission = quotaGuardFileAdmission(quotaGuardStore, relayHostId, 135_000);
      if (!admission.allowed) {
        safeSend(JSON.stringify({ id: msg.id, error: { code: -32000,
          message: admission.reason ?? 'QUOTA_GUARD_BLOCKED' } }));
        return;
      }
    }
    if (!remotePeer && msg.method === 'thread/name/set') {
      // A requested manual rename takes precedence even if an independent
      // background title generation is already in flight.
      titleService.cancel(msg.params.threadId);
    }
    if (!remotePeer && (msg.method === 'turn/start' || msg.method === 'thread/goal/set')) {
      const owned = createdHere.get(msg.params.threadId);
      if (owned && msg.method === 'turn/start') {
        const firstMessage = titleInput(msg.params.input);
        firstTurnRequests.set(msg.id, {
          threadId: msg.params.threadId, cwd: owned.cwd, message: firstMessage, goal: false,
        });
      } else if (owned && msg.method === 'thread/goal/set' && msg.params.objective) {
        firstTurnRequests.set(msg.id, {
          threadId: msg.params.threadId, cwd: owned.cwd, message: msg.params.objective, goal: true,
        });
      }
    }
    if (msg.method === 'web/pluginManage' && !remotePeer) {
      void manageCodexPlugins(internalRequest,msg.params)
        .then(result=>safeSend(JSON.stringify({id:msg.id,result})))
        .catch(error=>safeSend(JSON.stringify({id:msg.id,error:{code:-32000,message:/^PLUGIN_[A-Z_]+$/.test(error?.message)?error.message:'PLUGIN_UNCONFIRMED'}})));
    } else if (msg.method.startsWith('web/attachment/') && !remotePeer) {
      const method = documentUploadGatewayMethod(msg.method);
      void documents.handle(method, method === 'workspace/attachmentStart'
        ? { ...msg.params, kind: 'file' } : msg.params)
        .then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch(() => safeSend(JSON.stringify({ id: msg.id, error: {
          code: -32602, message: 'DOCUMENT_UPLOAD_REJECTED',
        } })));
    } else if (msg.method === 'web/pathResolve' && !remotePeer) {
      void resolveUserTextDetailed(msg.params.text, targetHostId,
        validatePathHosts(msg.params.hosts))
        .then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch(() => safeSend(JSON.stringify({ id: msg.id, error: {
          code: -32602, message: 'PATH_RESOLVE_FAILED',
        } })));
    } else if (msg.method === 'web/publication' && !remotePeer) {
      void requestLocalGateway(msg.params.method, msg.params.params)
        .then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch((error) => safeSend(JSON.stringify({ id: msg.id, error: {
          code: -32000, message: error.message || 'PUBLICATION_UNAVAILABLE',
        } })));
    } else if (['web/automation', 'web/hostFile'].includes(msg.method) && !remotePeer) {
      void requestLocalGateway(msg.params.method, msg.params.params)
        .then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch((error) => safeSend(JSON.stringify({ id: msg.id, error: {
          code: -32000, message: error.message || 'AUTOMATION_UNCONFIRMED',
        } })));
    } else if (msg.method === 'web/projectDirectories' && !remotePeer) {
      void listProjectDirectories(msg.params.locator)
        .then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch(() => safeSend(JSON.stringify({ id: msg.id, error: {
          code: -32602, message: 'PROJECT_DIRECTORIES_UNAVAILABLE',
        } })));
    } else if (msg.method === 'web/projectCreate' && !remotePeer) {
      void (async () => {
        const cwd = await resolveProjectDirectory(msg.params.locator);
        return internalRequest('project/create', {
          name: msg.params.name.trim(), roots: [{ path: cwd }],
          idempotencyKey: msg.params.idempotencyKey, metadata: {'mobileui.agent': msg.params.agent},
        });
      })().then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch(() => safeSend(JSON.stringify({ id: msg.id, error: {
          code: -32000, message: 'PROJECT_CREATE_UNCONFIRMED',
        } })));
    } else if (msg.method.startsWith('web/image/') && !remotePeer) {
      void images.handle(msg.method, msg.params)
        .then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch(() => safeSend(JSON.stringify({ id: msg.id, error: { code: -32602, message: 'IMAGE_REQUEST_REJECTED' } })));
    } else if ((msg.method === 'turn/start' || msg.method === 'turn/steer') && !remotePeer &&
      msg.params.input.some((item) => item.type === 'localImage' && !images.owns(item.path))) {
      safeSend(JSON.stringify({ id: msg.id, error: { code: -32602, message: 'IMAGE_NOT_UPLOADED_ON_THIS_CONNECTION' } }));
    } else if (['web/subAgent/read', 'web/subAgent/activity'].includes(msg.method) && !remotePeer) {
      void (async () => {
        const { threadId, agentThreadId } = msg.params;
        const proven = subAgentReadProofs.has(threadId, agentThreadId);
        if (!proven) {
          const parent = (await internalRequest('thread/read', { threadId, includeTurns: true }))?.thread;
          if (parent?.id !== threadId || !parent.turns?.some((turn) => Array.isArray(turn.items) &&
            turn.items.some((item) => item.type === 'subAgentActivity' && item.agentThreadId === agentThreadId))) {
            throw Error('AGENT_NOT_ATTACHED');
          }
        }
        const child = await internalRequest('thread/read', { threadId: agentThreadId, includeTurns: true });
        if (child?.thread?.id !== agentThreadId) throw Error('AGENT_NOT_FOUND');
        if (!proven) subAgentReadProofs.remember(threadId, agentThreadId);
        if (msg.method === 'web/subAgent/activity' &&
            (child.thread.status?.type === 'active' || ['inProgress', 'in_progress', 'running'].includes(child.thread.turns?.at(-1)?.status)) &&
            subAgentSubscriptions.size < 64 && !subAgentSubscriptions.has(agentThreadId)) {
          subAgentSubscriptions.set(agentThreadId, true);
          // Native thread/read does not subscribe. Resume without history or
          // settings overrides; never start a turn or send user input here.
          void internalRequest('thread/resume', { threadId: agentThreadId, excludeTurns: true }).then((result) => {
            if (result?.thread?.id !== agentThreadId) throw Error('AGENT_NOT_FOUND');
          }).catch(() => {
            const retry = setTimeout(() => subAgentSubscriptions.delete(agentThreadId), 30_000);
            retry.unref?.();
          });
        }
        return msg.method === 'web/subAgent/activity'
          ? projectSubAgentActivitySnapshot(child, agentThreadId) : child;
      })().then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch(() => safeSend(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'AGENT_NOT_AVAILABLE' } })));
    } else if (msg.method === 'thread/fork' && msg.params.attachToSource === true && !remotePeer) {
      void (async () => {
        const { threadId } = msg.params;
        const parent = (await internalRequest('thread/read', { threadId, includeTurns: false }))?.thread;
        if (parent?.id !== threadId || parent.historyMode !== 'paginated' || parent.ephemeral === true)
          throw Error('SIDE_CHAT_UNAVAILABLE');
        const params = trustedSideChatForkParams(msg.params);
        if (!params) throw Error('SIDE_CHAT_INVALID');
        const result = await internalRequest('thread/fork', params, 60000);
        if (!result?.thread?.id || result.thread.id === threadId) throw Error('SIDE_CHAT_UNCONFIRMED');
        return result;
      })().then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch(() => safeSend(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'SIDE_CHAT_UNCONFIRMED' } })));
    } else if (msg.method === 'web/permissionFromConfig' && !remotePeer) {
      void updatePermissionFromNativeConfig(msg.params.threadId, {
        internalRequest, settingsFromNativeDefault, verifyNativePermissionApplied,
      }).then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch((error) => {
          const known = new Set(['THREAD_NOT_FOUND', 'THREAD_BUSY',
            'NATIVE_DEFAULT_UNAVAILABLE', 'NATIVE_PERMISSION_NOT_CONFIRMED']);
          const message = known.has(error?.message) ? error.message : 'CUSTOM_PERMISSION_UPDATE_FAILED';
          safeSend(JSON.stringify({ id: msg.id, error: { code: -32000, message } }));
        });
    } else if (msg.method === 'thread/settings/update' && !remotePeer) {
      const modelChange = msg.params.model !== undefined;
      void updateThreadSettings(msg.params, { verifyModelChoice, internalRequest })
        .then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch(() => safeSend(JSON.stringify({ id: msg.id, error: { code: -32602,
          message: modelChange ? 'MODEL_UPDATE_REJECTED' : 'PERMISSION_UPDATE_REJECTED' } })));
    } else if (msg.method === 'web/start' && !remotePeer) {
      void prepareStart(msg).then((result) => safeSend(JSON.stringify({ id: msg.id, result })))
        .catch(error => safeSend(JSON.stringify({ id: msg.id, error: { code: -32000, message: ['PROJECT_AGENT_MISMATCH','PROJECT_UNAVAILABLE','PROJECT_ROOT_UNAVAILABLE','MODEL_NOT_AVAILABLE','EFFORT_NOT_AVAILABLE','PERMISSION_NOT_ALLOWED'].includes(error?.message) ? error.message : 'THREAD_START_UNCONFIRMED' } })));
    } else {
      if (scheduleCalls && msg.method === 'turn/start' && interactiveRequests.size < 128) {
        interactiveRequests.set(msg.id, msg.params.threadId);
      }
      upstream.send(data.toString(), { binary: false });
    }
  });
  const close = () => {
    upstreamReady = false;
    images?.dispose();
    documents?.dispose();
    for (const pending of pendingInternal.values()) { clearTimeout(pending.timer); pending.rejectPromise(Error('DISCONNECTED')); }
    pendingInternal.clear();
    if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close();
  };
  browser.on('close', close);
  upstream.on('close', () => { upstreamReady = false; if (browser.readyState === WebSocket.OPEN) browser.close(1011, 'host disconnected'); });
  upstream.on('error', () => { upstreamReady = false; if (browser.readyState === WebSocket.OPEN) browser.close(1011, 'host offline'); });
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (currentConnections >= 12) { reject(socket, 429); return; }
  if (coordinator) {
    if (!browserAuthorized(req) || req.headers.origin !== config.origin ||
        (['/api/connect', '/api/dsh'].includes(url.pathname)
          ? !hostRegistry.has(url.searchParams.get('host')) || url.searchParams.size !== 1
          : url.pathname !== '/api/notifications')) { reject(socket); return; }
  } else if (!['/peer', '/peer/dsh'].includes(url.pathname) || url.searchParams.size !== 0 || !privatePeerAuthorized(req)) { reject(socket); return; }
  wss.handleUpgrade(req, socket, head, (client) => {
    currentConnections++;
    client.once('close', () => { currentConnections--; });
    if (coordinator && url.pathname === '/api/notifications') {
      notificationFeed.subscribe(client);
      return;
    }
    if (url.pathname === '/api/dsh' || url.pathname === '/peer/dsh') {
      const id = coordinator ? url.searchParams.get('host') : localHostId;
      if (id !== localHostId) {
        const host = hostRegistry.get(id);
        const peerUrl = new URL(host.peerUrl);
        peerUrl.pathname = '/peer/dsh';
        relayDshPeer(client, peerUrl.href, host.credential);
      } else {
        try { void attachDshBrowser(client, enableDshHost(), dshProjectRoot, localHostId, publishDshVerified); }
        catch { client.close(1011, 'DSH unavailable'); }
      }
      return;
    }
    if (coordinator && url.pathname === '/api/connect' && url.searchParams.get('host') !== '6v') {
      const host = hostRegistry.get(url.searchParams.get('host'));
      attachRelay(client, host.peerUrl, { Authorization: 'Bearer ' + host.credential }, host.id);
    } else attachRelay(client, 'ws://127.0.0.1:45891', {}, localHostId);
  });
});

server.listen(port, '127.0.0.1', () => { console.log('Web bridge mode=' + mode + ' listening on loopback port ' + port); });
// Once opted in, the read-only monitor resumes independently of browser clients.
if(existsSync(dshMonitorPath)){try{enableDshHost();}catch{/* Native Codex remains independent. */}}
let dshStopping=false;
async function stopBridge(){
  if(dshStopping)return;
  dshStopping=true;
  await dshMonitor?.stop().catch(()=>{});
  await dshHost?.stop().catch(()=>{});
  process.exit(0);
}
process.once('SIGINT',()=>void stopBridge());
process.once('SIGTERM',()=>void stopBridge());
if (notificationFeed) {
  watchNativeCompletions(notificationFeed, '6v', 'ws://127.0.0.1:45891');
  for (const { id } of hostRegistry.list()) {
    if (id === localHostId) continue;
    const peer = hostRegistry.get(id);
    watchNativeCompletions(notificationFeed, id, peer.peerUrl, {
      Authorization: 'Bearer ' + peer.credential,
    });
  }
}
if (coordinator) void syncPeerQuotaGuard();

if (notificationFeed) {
  for (const { id } of hostRegistry.list()) {
    const peer = hostRegistry.get(id);
    const poll = async () => {
      try {
        const after = notificationFeed.reminderCursors[id] ?? 0;
        let events;
        if (peer.primary) events = await readLocalReminderEvents(after);
        else {
          const url = new URL('/internal/reminder-events', peer.peerUrl);
          url.protocol = 'http:';
          events = await readReminderEvents(url, peer.credential, after);
        }
        notificationFeed.observeReminders(id, events);
      } catch { /* The persisted cursor lets a reconnect resume from the last event. */ }
      finally {
        if(!peer.primary)try{
          const url=new URL('/internal/dsh-events',peer.peerUrl);url.protocol='http:';
          const events=await readReminderEvents(url,peer.credential,notificationFeed.dshCursors[id]??0);
          notificationFeed.observeDshBatch(id,events);
        }catch{/* The DSH cursor is separate from reminders. */}
        setTimeout(poll, 5000).unref();
      }
    };
    void poll();
  }
}

if(workbench){
  const poll=async()=>{try{await workbench.sync();}catch{}finally{setTimeout(poll,15000).unref();}};
  void poll();
}
