import { isValidImageRpc } from './imageStore.mjs';
import { validDocumentUploadRpc } from './attachmentProtocol.mjs';
import { validPluginManagement } from './pluginManagement.mjs';
import { validModelIdentifier } from './modelIdentifier.mjs';
import { validThreadSettingsUpdate } from './threadSettingsPolicy.mjs';
import { validatePathHosts } from './pathResolver.mjs';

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
export function createBrowserRpcPolicy({coordinator,isKnownHost,automationMethods,isQuotaGuardThreshold,parseQuotaGuardPeerSyncRequest,validVisualizeSelection}) {
return function allowedFrame(msg) {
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
      Object.keys(p).length === 4 && p.agent === 'codex' &&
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
};
}
