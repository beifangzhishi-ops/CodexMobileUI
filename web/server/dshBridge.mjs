import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { readDshRules, writeDshRules, settingMutationAllowed } from './dshSettings.mjs';
import { manageDshPlugins, validPluginManagement } from './pluginManagement.mjs';
import { resolveUserTextDetailed, validatePathHosts } from './pathResolver.mjs';
import { readDshPublicationText } from './dshPublication.mjs';
import { dshProjectId, validDshProjectId, nativeWorkspaceId, dshWorkspace } from './dshWorkspaces.mjs';
import { scheduledDshSessions } from './dshScheduler.mjs';

export const DSH_MAX_FRAME = 16 * 1024 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const ident = value => typeof value === 'string' && ID.test(value);
const obj = value => value && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, max) => typeof value === 'string' && value.length <= max && value.trim().length > 0 && !value.includes('\0');
const exact = (value, keys) => obj(value) && Object.keys(value).every(key => keys.includes(key));
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const data = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= Math.ceil(max / 3) * 4 && value.length % 4 === 0 && BASE64.test(value);
const imgTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const request = value => ({ request: value });
const session = sessionId => request({ sessionId });
const known = new Set(['list', 'models', 'permissions', 'settings', 'setting', 'rulesRead', 'rulesWrite', 'patchRead', 'patchWrite', 'pluginManage', 'pathResolve', 'publication', 'create', 'projectDirectories', 'projectCreate', 'projectRename', 'projectDelete', 'projectRulesRead', 'projectRulesWrite',
  'follow', 'unfollow', 'page', 'prompt', 'upload', 'rename', 'archive', 'cancel',
  'model', 'permission', 'plan', 'compact', 'fork', 'queue', 'goal', 'search', 'approval', 'skills', 'attachment',
  'childFollow', 'childPage', 'childUnfollow', 'questionAnswer', 'questionContinue']);

const questionAnswers = value => Array.isArray(value) && value.length > 0 && value.length <= 20 &&
  value.every(a => exact(a,['id','selected','custom']) && bounded(a.id,256) &&
    Array.isArray(a.selected) && a.selected.length <= 20 && new Set(a.selected).size === a.selected.length &&
    a.selected.every(v=>bounded(v,2000)) && (a.custom===undefined||bounded(a.custom,4000)) &&
    (a.selected.length>0||a.custom!==undefined));

export function validQuestionAnswer(questions, answers) {
  return Array.isArray(questions) && questionAnswers(answers) && answers.length===questions.length &&
    new Set(answers.map(a=>a.id)).size===answers.length && questions.every(q=>{
      const a=answers.find(x=>x.id===q.id);
      return a && a.selected.every(v=>(q.options??[]).some(o=>o.label===v)) &&
        (q.multiSelect===true||a.selected.length+(a.custom?1:0)<=1);
    });
}

/** Explicit MobileUI operations, not a native RPC proxy. */
export function validDshRequest(message) {
  if (!obj(message) || !integer(message.id, 1, Number.MAX_SAFE_INTEGER) || !known.has(message.method) ||
      !exact(message, ['id','method','params']) || !obj(message.params)) return false;
  const p = message.params;
  switch (message.method) {
    case 'list': case 'models': case 'permissions': case 'settings': case 'rulesRead': case 'patchRead':
      return exact(p, []);
    case 'pluginManage': return validPluginManagement(p,'dsh');
    case 'publication': return exact(p,['sessionId','itemId','linkIndex'])&&/^session-[a-f0-9-]{36}$/i.test(p.sessionId??'')&&bounded(p.itemId,200)&&integer(p.linkIndex,0,19);
    case 'pathResolve': return exact(p,['text','hosts'])&&bounded(p.text,12000)&&obj(p.hosts)&&JSON.stringify(p.hosts).length<=4096&&(()=>{try{validatePathHosts(p.hosts);return true;}catch{return false;}})();
    case 'setting': return exact(p,['ns','path','value','revision']) && bounded(p.ns,128) && Array.isArray(p.path) && p.path.length<=8 && p.path.every(k=>bounded(k,128)) && Number.isSafeInteger(p.revision) && (typeof p.value==='string'&&p.value.length<=4096||typeof p.value==='boolean'||typeof p.value==='number'&&Number.isFinite(p.value));
    case 'rulesWrite': case 'patchWrite': return exact(p,['text','revision']) && typeof p.text==='string' && Buffer.byteLength(p.text)<=131072 && !p.text.includes('\0') && typeof p.revision==='string' && /^(missing|sha256:[a-f0-9]{64})$/.test(p.revision);
    case 'projectDirectories':
      return exact(p,['locator']) && (p.locator===undefined || bounded(p.locator,1600) && /^r\d{1,2}(?:\/[\w%.-]+){0,13}$/.test(p.locator));
    case 'projectCreate':
      return exact(p,['name','locator']) && bounded(p.name,80) && !/[\x00-\x1f]/.test(p.name) &&
        bounded(p.locator,1600) && /^r\d{1,2}(?:\/[\w%.-]+){0,13}$/.test(p.locator);
    case 'projectRename':
      return exact(p,['projectId','name']) && validDshProjectId(p.projectId) && bounded(p.name,80) && !/[\x00-\x1f]/.test(p.name);
    case 'projectDelete': case 'projectRulesRead':
      return exact(p,['projectId']) && validDshProjectId(p.projectId);
    case 'projectRulesWrite':
      return exact(p,['projectId','text','revision']) && validDshProjectId(p.projectId) &&
        typeof p.text==='string' && Buffer.byteLength(p.text)<=131072 && !p.text.includes('\0') &&
        typeof p.revision==='string' && /^(missing|sha256:[a-f0-9]{64})$/.test(p.revision);
    case 'create':
      return exact(p, ['projectId']) && (p.projectId === null || validDshProjectId(p.projectId));
    case 'follow': case 'unfollow': case 'cancel': case 'compact': case 'skills':
      return exact(p, ['sessionId']) && ident(p.sessionId);
    case 'plan': return exact(p, ['sessionId','active']) && ident(p.sessionId) && typeof p.active === 'boolean';
    case 'page':
      return exact(p, ['sessionId','beforeSeq','throughSeq']) && ident(p.sessionId) &&
        integer(p.beforeSeq, 0, Number.MAX_SAFE_INTEGER) && integer(p.throughSeq, p.beforeSeq, Number.MAX_SAFE_INTEGER);
    case 'childFollow': case 'childUnfollow':
      return exact(p,['sessionId','childId']) && ident(p.sessionId) && ident(p.childId) && p.sessionId!==p.childId;
    case 'childPage':
      return exact(p,['sessionId','childId','beforeSeq','throughSeq']) && ident(p.sessionId) && ident(p.childId) &&
        p.sessionId!==p.childId && integer(p.beforeSeq,0,Number.MAX_SAFE_INTEGER) && integer(p.throughSeq,p.beforeSeq,Number.MAX_SAFE_INTEGER);
    case 'questionAnswer':
      return exact(p,['eventId','answers']) && bounded(p.eventId,256) && questionAnswers(p.answers);
    case 'questionContinue':
      return exact(p,['sessionId','callId','answers']) && ident(p.sessionId) && bounded(p.callId,256) && questionAnswers(p.answers);
    case 'rename':
      return exact(p, ['sessionId','title']) && ident(p.sessionId) && bounded(p.title, 80) && !/[\r\n]/.test(p.title);
    case 'archive':
      return exact(p, ['sessionId','archived']) && ident(p.sessionId) && typeof p.archived === 'boolean';
    case 'search': return exact(p, ['query']) && bounded(p.query, 200);
    case 'model':
      return exact(p, ['sessionId','provider','model','reasoningEffort']) && ident(p.sessionId) &&
        bounded(p.provider, 128) && bounded(p.model, 256) &&
        (p.reasoningEffort === undefined || bounded(p.reasoningEffort, 128));
    case 'permission':
      return exact(p, ['sessionId','preset']) && ident(p.sessionId) && bounded(p.preset, 64) && /^[\w-]+$/.test(p.preset);
    case 'fork':
      return exact(p, ['sessionId','atSeq']) && ident(p.sessionId) &&
        (p.atSeq === undefined || integer(p.atSeq, 0, Number.MAX_SAFE_INTEGER));
    case 'queue':
      return exact(p, ['sessionId','itemId','action']) && ident(p.sessionId) && ident(p.itemId) && ['remove','steer'].includes(p.action);
    case 'goal':
      return exact(p, ['sessionId','action','objective']) && ident(p.sessionId) &&
        (p.action === 'set' ? bounded(p.objective, 4000) : ['clear','resume','pause'].includes(p.action) && p.objective === undefined);
    case 'approval':
      return exact(p, ['eventId','decision']) && bounded(p.eventId, 256) && ['allowed-once','rejected','cancelled'].includes(p.decision);
    case 'upload':
      return exact(p, ['sessionId','data','name']) && ident(p.sessionId) && bounded(p.name, 255) && data(p.data, 8 * 1024 * 1024);
    case 'attachment':
      return exact(p, ['sessionId','attachmentId']) && ident(p.sessionId) && bounded(p.attachmentId, 256);
    case 'prompt':
      return exact(p, ['sessionId','requestId','mode','content']) && ident(p.sessionId) && ident(p.requestId) &&
        ['queue','steer'].includes(p.mode) && Array.isArray(p.content) && p.content.length >= 1 && p.content.length <= 5 &&
        p.content.filter(x => x?.type === 'text').length <= 1 && p.content.reduce((sum,x) => sum + (typeof x?.data === 'string' ? x.data.length : 0),0) <= 12 * 1024 * 1024 && p.content.every(x => {
          if (x?.type === 'text') return exact(x, ['type','text']) && bounded(x.text, 12000);
          if (x?.type === 'image') return exact(x, ['type','data','mediaType','name']) && imgTypes.has(x.mediaType) &&
            data(x.data, 4 * 1024 * 1024) && (x.name === undefined || bounded(x.name, 255));
          return x?.type === 'file' && exact(x, ['type','receiptId']) && bounded(x.receiptId, 256);
        });
    default: return false;
  }
}

export class DshAgentConnection {
  #streams = new Map();
  #receipts = new Map();
  #pending = new Map();
  #eventClient = null;
  #eventReady = null;
  #eventCancel = null;
  #controlCancel = null;
  #workspaceCancel = null;
  #questionClaims = new Map();
  #answering = new Set();
  constructor(peer, { send, directories, home, hostId, publishVerified }) {
    this.peer = peer; this.send = send; this.directories = directories; this.home = home; this.hostId=hostId;this.publishVerified=publishVerified;
  }
  async start() {
    this.#eventReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('DSH_EVENTS_TIMEOUT')), 10_000);
      this.#eventCancel = this.peer.stream('$events', {}, event => {
        if (!this.#eventClient) {
          if (event?.type !== 'ready' || typeof event.clientId !== 'string') return;
          this.#eventClient = event.clientId;
          clearTimeout(timer); resolve();
          return;
        }
        if (event.type === 'waterfall') {
          if (this.#pending.has(event.eventId)) return;
          if (event.event === 'approval/request' && this.#pending.size < 64) {
            this.#pending.set(event.eventId, event);
            this.send({ type: 'approval', eventId: event.eventId, sessionId: event.agentId,
              detail: { toolName: event.request?.toolName, reason: event.request?.reason, displayReason: event.request?.displayReason } });
          } else if(event.event==='user-questions/request' && this.#pending.size<64 && Array.isArray(event.request?.questions)) {
            this.#pending.set(event.eventId,event);
            const publish=()=>this.send({type:'question',eventId:event.eventId,sessionId:event.agentId,
              callId:event.request.wait?.callId,questions:event.request.questions});
            if(event.request.wait?.timed===true && typeof event.request.wait.callId==='string'){
              // Claim the native foreground wait, just as the desktop client does.
              let opened=false;
              const stop=this.peer.stream('userQuestions/attachWait',{agentId:event.agentId,callId:event.request.wait.callId},()=>{
                if(!opened){opened=true;publish();}
              },()=>{
                this.#questionClaims.delete(event.eventId);
                this.#pending.delete(event.eventId);
                this.send({type:'questionCancelled',eventId:event.eventId});
                void this.#answer(event.eventId,{kind:'next'}).catch(()=>{});
              });
              this.#questionClaims.set(event.eventId,stop);
            }else publish();
          } else {
            // Other waterfalls (including unsupported interactive features)
            // remain under native control; never synthesize acceptance.
            void this.#answer(event.eventId, { kind: 'next' }).catch(() => {});
          }
        } else if (event.type === 'cancel') {
          this.#pending.delete(event.eventId); this.#questionClaims.get(event.eventId)?.(); this.#questionClaims.delete(event.eventId);
          this.send({ type: 'approvalCancelled', eventId: event.eventId });
          this.send({ type: 'questionCancelled', eventId: event.eventId });
        } else if (event.type === 'emit' && /^api-session\/(activity|added|removed|status|error)$/.test(event.event))
          this.send({ type: 'listChanged' });
      }, error => { clearTimeout(timer); reject(error || Error('DSH_EVENTS_ENDED')); this.send({ type: 'disconnected' }); });
    });
    await this.#eventReady;
    this.#controlCancel = this.peer.stream('session/control', {}, frame => {
      if (frame?.type === 'baseline' || frame?.type === 'projection') this.send({ type: 'control', frame });
    }, () => this.send({ type: 'disconnected' }));
    this.#workspaceCancel = this.peer.stream('workspace/follow', {}, frame => {
      if (frame?.type && frame.type !== 'baseline') this.send({type:'listChanged'});
    }, () => this.send({type:'disconnected'}));
  }
  #answer(eventId, outcome) {
    return this.peer.call('$events/result', { clientId: this.#eventClient, eventId, outcome });
  }
  async #answerPending(event, value) {
    const { eventId } = event;
    this.#answering.add(event);
    try {
      await this.#answer(eventId, { kind: 'result', value });
      if (this.#pending.get(eventId) !== event) return;
      this.#pending.delete(eventId);
      this.#questionClaims.get(eventId)?.();
      this.#questionClaims.delete(eventId);
    } finally {
      this.#answering.delete(event);
    }
  }
  async #childAddress(p) {
    const baseline=await this.peer.call('session/projections',session(p.sessionId));
    const child=baseline?.values?.subagentCatalog?.find(x=>x.id===p.childId);
    if(!child||!['one-shot','continuable','unknown'].includes(child.mode))throw Error('DSH_CHILD_UNAVAILABLE');
    return {kind:'subagent',parentSessionId:p.sessionId,childSessionId:p.childId,mode:child.mode};
  }
  async dispatch(method, p) {
    const peer = this.peer;
    if(scheduledDshSessions.has(p.sessionId)&&['prompt','model','permission','plan','compact','goal','queue','archive'].includes(method))throw Error('DSH_SESSION_BUSY');
    switch (method) {
      case 'list': {
        const [sessions, workspaces] = await Promise.all([
          peer.call('session/list', { _request: {} }), peer.first('workspace/follow'),
        ]);
        if (!Array.isArray(sessions?.items) || workspaces?.type !== 'baseline') throw Error('DSH_LIST_INVALID');
        return { sessions, workspaces: workspaces.value };
      }
      case 'models': return peer.call('session/modelCatalog');
      case 'permissions': return peer.call('permissionPresets/catalog');
      case 'settings': return peer.call('settings/describe');
      case 'setting': {
        if(!settingMutationAllowed(await peer.call('settings/describe'),p))throw Error('DSH_SETTING_REJECTED');
        return peer.call('settings/mutate',{ns:p.ns,ops:[{op:'set',path:p.path,value:p.value}],expectedRevision:p.revision});
      }
      case 'rulesRead': return readDshRules(this.home);
      case 'rulesWrite': return writeDshRules(this.home,p);
      case 'patchRead': return readDshRules(this.home,'profilePatch');
      case 'patchWrite': return writeDshRules(this.home,p,'profilePatch');
      case 'pluginManage': return manageDshPlugins(peer,p);
      case 'publication': {
        if(!this.publishVerified)throw Error('PUBLICATION_UNAVAILABLE');
        const text=await readDshPublicationText(peer,p.sessionId,p.itemId);
        return this.publishVerified({threadId:p.sessionId,itemId:p.itemId,linkIndex:p.linkIndex,text});
      }
      case 'pathResolve': return resolveUserTextDetailed(p.text,this.hostId,validatePathHosts(p.hosts));
      case 'projectDirectories':
        return this.directories.list(p.locator);
      case 'projectCreate': {
        const path = await this.directories.resolve(p.locator);
        const frame=await peer.first('workspace/follow');
        if(frame?.type!=='baseline'||!Array.isArray(frame.value?.items))throw Error('DSH_LIST_INVALID');
        const title=p.name.trim();
        const existing=frame.value.items.find(w=>w.title===title);
        if(existing && existing.path.replace(/\\/g,'/').toLowerCase()!==path.replace(/\\/g,'/').toLowerCase())throw Error('DSH_PROJECT_NAME_CONFLICT');
        const result = await peer.call('workspace/create', request({path}));
        let workspace = result?.workspace;
        if (!workspace || !validDshProjectId(dshProjectId(workspace.workspaceId))) throw Error('DSH_WORKSPACE_UNCONFIRMED');
        if (result.created && workspace.title !== title) {
          try {
            const renamed = await peer.call('workspace/rename', request({workspaceId:workspace.workspaceId,title}));
            if (renamed?.workspace?.workspaceId === workspace.workspaceId && renamed.workspace.title === title) workspace = renamed.workspace;
          } catch { /* Creation is already confirmed; never represent it as a failed create. */ }
        }
        return {project:{id:dshProjectId(workspace.workspaceId),name:workspace.title},
          ...(workspace.title!==title?{nameUnconfirmed:true}:{}), ...(result.created?{}:{existing:true})};
      }
      case 'projectRename':
        return peer.call('workspace/rename',request({workspaceId:nativeWorkspaceId(p.projectId),title:p.name.trim()}));
      case 'projectDelete':
        return peer.call('workspace/delete',request({workspaceId:nativeWorkspaceId(p.projectId)}));
      case 'projectRulesRead':
        return readDshRules((await dshWorkspace(peer,p.projectId)).path,'projectRules');
      case 'projectRulesWrite':
        return writeDshRules((await dshWorkspace(peer,p.projectId)).path,p,'projectRules');
      case 'create': {
        if (p.projectId !== null) {
          const workspace = await dshWorkspace(peer,p.projectId);
          return peer.call('session/create',request({workspaceId:workspace.workspaceId}));
        }
        const cwd = join(this.home,'workspaces',randomUUID());
        await mkdir(cwd,{recursive:true});
        return peer.call('session/create',request({cwd}));
      }
      case 'follow': case 'childFollow': {
        const address=method==='childFollow'?await this.#childAddress(p):{kind:'session',sessionId:p.sessionId};
        const id=method==='childFollow'?p.childId:p.sessionId;
        const key=method==='childFollow'?p.sessionId+':'+id:id;
        this.#streams.get(key)?.();
        if (this.#streams.size >= 8) throw Error('DSH_FOLLOW_LIMIT');
        return new Promise((resolve, reject) => {
          let first = true, stopped = false, stop;
          const current = () => this.#streams.get(key) === cancel;
          const cancel = (reason = 'DSH_FOLLOW_CANCELLED') => {
            if (stopped) return;
            stopped = true;
            clearTimeout(timer);
            if (current()) this.#streams.delete(key);
            stop?.();
            if (first) reject(Error(reason));
          };
          const timer = setTimeout(() => cancel('DSH_FOLLOW_TIMEOUT'), 15_000);
          this.#streams.set(key, cancel);
          try {
            stop = peer.stream('session/follow', request({ address, assistantStream: true, maxMessages: 100 }), frame => {
              if (stopped || !current()) return;
              if (first) {
                if (frame?.type !== 'snapshot' || frame.header?.id !== id || (method==='childFollow'&&frame.header.parentSession!==p.sessionId)) {
                  cancel('DSH_SNAPSHOT_INVALID'); return;
                }
                first = false; clearTimeout(timer); resolve(frame);
              } else this.send({ type: method==='childFollow'?'childSession':'session', sessionId:p.sessionId, ...(method==='childFollow'?{childId:id}:{}), frame });
            }, error => {
              if (stopped || !current()) return;
              stopped = true; clearTimeout(timer); this.#streams.delete(key);
              if (first) reject(error || Error('DSH_FOLLOW_ENDED'));
              else this.send({ type: method==='childFollow'?'childEnded':'sessionEnded', sessionId:p.sessionId, ...(method==='childFollow'?{childId:id}:{}) });
            });
            if (stopped) stop();
          } catch (error) {
            cancel(error?.message || 'DSH_FOLLOW_FAILED');
          }
        });
      }
      case 'unfollow': this.#streams.get(p.sessionId)?.(); this.#streams.delete(p.sessionId); return {};
      case 'childUnfollow': {const key=p.sessionId+':'+p.childId;this.#streams.get(key)?.();this.#streams.delete(key);return {};}
      case 'childPage': return peer.call('session/page', request({address:await this.#childAddress(p),throughSeq:p.throughSeq,beforeSeq:p.beforeSeq,maxMessages:100}));
      case 'page': return peer.call('session/page', request({ address: { kind: 'session', sessionId: p.sessionId }, throughSeq: p.throughSeq, beforeSeq: p.beforeSeq, maxMessages: 100 }));
      case 'prompt': {
        for (const part of p.content) if (part.type === 'file' && this.#receipts.get(part.receiptId) !== p.sessionId) throw Error('DSH_FILE_RECEIPT_INVALID');
        const result = await peer.call('session/prompt', request(p));
        if (result?.accepted !== true) throw Error('DSH_PROMPT_UNCONFIRMED');
        for (const part of p.content) if (part.type === 'file') this.#receipts.delete(part.receiptId);
        return result;
      }
      case 'upload': {
        if (this.#receipts.size >= 32) throw Error('DSH_UPLOAD_LIMIT');
        const result = await peer.call('fileUploads/upload', { agentId: p.sessionId, request: { name: p.name, data: p.data } });
        if (typeof result?.receiptId !== 'string') throw Error('DSH_UPLOAD_UNCONFIRMED');
        this.#receipts.set(result.receiptId, p.sessionId);
        return { receiptId: result.receiptId };
      }
      case 'rename': return peer.call('session/rename', request(p));
      case 'archive': return peer.call(p.archived ? 'workspace/archiveSession' : 'workspace/unarchiveSession', session(p.sessionId));
      case 'cancel': return peer.call('session/cancel', session(p.sessionId));
      case 'search': return peer.call('session/search', request(p));
      case 'model': {
        const catalog = await peer.call('session/modelCatalog');
        const model = catalog?.groups?.find(g => g.id === p.provider)?.models?.find(m => m.id === p.model);
        if (!model || (p.reasoningEffort !== undefined && !model.reasoning?.efforts?.some(e => e.id === p.reasoningEffort))) throw Error('DSH_MODEL_UNAVAILABLE');
        return peer.call('session/selectModel', request(p));
      }
      case 'permission': {
        const catalog = await peer.call('permissionPresets/catalog');
        if (!catalog?.options?.some(o => o.value === p.preset)) throw Error('DSH_PERMISSION_UNAVAILABLE');
        const value = await peer.call('commands/execute', { agentId: p.sessionId, line: '/permission ' + p.preset, submittedAttachments: [] });
        if (value?.result?.kind !== 'success') throw Error('DSH_PERMISSION_UNCONFIRMED');
        return value;
      }
      case 'plan': case 'compact': {
        const line = method === 'compact' ? '/compact' : p.active ? '/plan' : '/plan off';
        const value = await peer.call('commands/execute', { agentId: p.sessionId, line, submittedAttachments: [] }, { timeout: 120_000 });
        if (value?.result?.kind !== 'success') throw Error('DSH_COMMAND_UNCONFIRMED');
        return value;
      }
      case 'fork': return peer.call('session/fork', request({ ...p, allowMigration: false }));
      case 'queue': return peer.call('session/updateQueue', request({ sessionId: p.sessionId, itemId: p.itemId, action: { kind: p.action } }));
      case 'goal': {
        const current = await peer.call('goals/get', { agentId: p.sessionId });
        const agentId = p.sessionId;
        if (p.action === 'set' && !current) return peer.call('goals/create', { agentId, request: { objective: p.objective } });
        if (!current) throw Error('DSH_GOAL_NOT_FOUND');
        const ref = { id: current.id, revision: current.revision };
        return p.action === 'set' ? peer.call('goals/edit', { agentId, ref, request: { objective: p.objective } })
          : peer.call('goals/' + p.action, { agentId, ref });
      }
      case 'approval': {
        const event = this.#pending.get(p.eventId);
        if (event?.event !== 'approval/request' || this.#answering.has(event)) throw Error('DSH_APPROVAL_UNKNOWN');
        await this.#answerPending(event, p.decision);
        return {};
      }
      case 'questionAnswer': {
        const pending=this.#pending.get(p.eventId);
        if (pending?.event !== 'user-questions/request' || this.#answering.has(pending) ||
            !validQuestionAnswer(pending.request.questions, p.answers)) throw Error('DSH_QUESTION_UNKNOWN');
        await this.#answerPending(pending, { answers: p.answers });
        return {};
      }
      case 'questionContinue': {
        const baseline=await peer.call('session/projections',session(p.sessionId));
        const pending=baseline?.values?.userQuestions?.active?.find(q=>q.callId===p.callId&&q.state==='continued');
        const inbox=baseline?.values?.inbox??{};
        if(!pending||!validQuestionAnswer(pending.questions,p.answers)||[...(inbox['next-step']??[]),...(inbox['next-turn']??[])].some(m=>m.source?.kind==='user-question-reply'&&m.source.callId===p.callId))throw Error('DSH_QUESTION_UNKNOWN');
        if(await peer.call('userQuestions/answer',{agentId:p.sessionId,callId:p.callId,answer:{answers:p.answers}})!==true)throw Error('DSH_QUESTION_UNCONFIRMED');
        return {};
      }
      case 'skills': return peer.call('skills/list', session(p.sessionId));
      case 'attachment': return peer.call('session/attachment', request(p));
      default: throw Error('DSH_METHOD_UNAVAILABLE');
    }
  }
  close() {
    for(const stop of this.#questionClaims.values())stop();
    this.#questionClaims.clear();
    for (const stop of this.#streams.values()) stop();
    this.#streams.clear(); this.#receipts.clear(); this.#pending.clear();
    this.#workspaceCancel?.(); this.#controlCancel?.(); this.#eventCancel?.(); this.peer.close();
  }
}

export async function attachDshBrowser(browser, host, directories, hostId, publishVerified) {
  let connection;
  const safeSend = value => { if (browser.readyState === WebSocket.OPEN) browser.send(JSON.stringify(value)); };
  const close = () => connection?.close();
  browser.once('close', close);
  try {
    const peer = await host.connect();
    connection = new DshAgentConnection(peer, { send: safeSend, directories, home: host.home, hostId, publishVerified });
    if (browser.readyState !== WebSocket.OPEN) return close();
    peer.socket.once('close', () => browser.close(1011, 'DSH disconnected'));
    await connection.start();
    safeSend({ type: 'ready' });
  } catch {
    close(); browser.close(1011, 'DSH unavailable'); return;
  }
  const pending = new Set();
  browser.on('message', (bytes, binary) => {
    if (binary || bytes.length > DSH_MAX_FRAME) return browser.close(1009);
    let message;
    try { message = JSON.parse(bytes.toString()); } catch { return browser.close(1003); }
    if (!validDshRequest(message) || pending.has(message.id) || pending.size >= 16) {
      if (Number.isSafeInteger(message?.id)) safeSend({ id: message.id, error: 'DSH_REQUEST_REJECTED' });
      return;
    }
    pending.add(message.id);
    void connection.dispatch(message.method, message.params)
      .then(result => safeSend({ id: message.id, result: result ?? null }))
      .catch(error => safeSend({ id: message.id, error: /^([A-Z0-9_]+|[\w-]+\/[\w-]+)$/.test(error?.message) ? error.message : 'DSH_REQUEST_UNCONFIRMED' }))
      .finally(() => pending.delete(message.id));
  });
}

/** Coordinator forwards a DSH connection only to the registered private peer. */
export function relayDshPeer(browser, url, credential) {
  const upstream = new WebSocket(url, { headers: { Authorization: 'Bearer ' + credential }, handshakeTimeout: 10_000, maxPayload: DSH_MAX_FRAME, perMessageDeflate: false });
  upstream.on('message', (data, binary) => { if (browser.readyState === WebSocket.OPEN && !binary) browser.send(data, { binary: false }); });
  browser.on('message', (data, binary) => {
    if (upstream.readyState !== WebSocket.OPEN || binary) return browser.close(1008);
    upstream.send(data, { binary: false });
  });
  browser.once('close', () => upstream.close());
  upstream.once('close', () => browser.close(1011, 'DSH peer disconnected'));
  upstream.once('error', () => browser.close(1011, 'DSH peer unavailable'));
}
