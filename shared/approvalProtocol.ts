export type ApprovalId = number | string;
export type NativeApprovalMethod = 'item/commandExecution/requestApproval' |
  'item/fileChange/requestApproval' | 'item/permissions/requestApproval' |
  'mcpServer/elicitation/request' | 'item/tool/requestUserInput';
export const isApprovalId = (v: unknown): v is ApprovalId => typeof v === 'number'
  ? Number.isSafeInteger(v) && v >= 0 : typeof v === 'string' && /^[\w.:-]{1,128}$/.test(v);
export const approvalObject = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;

type Fields = Record<string, unknown>;
const commandDecisions = ['accept', 'acceptForSession', 'decline', 'cancel'] as const;
export type Decision = typeof commandDecisions[number] | 'grantTurn' | 'grantStrictTurn' | 'grantSession' | 'deny';

export function commandApprovalDecisions(method: NativeApprovalMethod, params: Fields) {
  const offered = params.availableDecisions;
  if (Array.isArray(offered)) return commandDecisions.filter(value => offered.includes(value));
  if (offered != null) return [];
  return commandDecisions.filter(value => value !== 'acceptForSession' || method === 'item/fileChange/requestApproval');
}

export function mcpApprovalShape(params: Record<string, unknown>) {
  const schema = approvalObject(params.requestedSchema);
  const meta = approvalObject(params._meta);
  const kind = meta?.codex_approval_kind;
  const ordinary = (kind == null || kind === 'mcp_tool_call') &&
    !meta?.['openai/elicitation'] && !meta?._codex_apps;
  const url = typeof params.url === 'string' && params.url.length <= 2048 && /^https:\/\/[^\s]+$/i.test(params.url)
    ? params.url : null;
  let safeUrl = false;
  if (url) try { const parsed = new URL(url); safeUrl = !parsed.username && !parsed.password; } catch { /* invalid */ }
  const properties = approvalObject(schema?.properties);
  const required = schema?.required ?? [];
  const supportedFields = properties && Object.keys(properties).length <= 12 &&
    Array.isArray(required) && required.every(key => typeof key === 'string' && Object.hasOwn(properties, key)) &&
    Object.entries(properties).every(([name, raw]) => {
      const field = approvalObject(raw);
      if (!/^[\w.-]{1,80}$/.test(name) || !field) return false;
      const scalar = typeof field.type === 'string' && ['string', 'boolean', 'number', 'integer'].includes(field.type);
      if (field.enum === undefined) return scalar;
      return (scalar || field.type === undefined) && Array.isArray(field.enum) &&
        field.enum.length > 0 && field.enum.length <= 100 &&
        field.enum.every(v => ['string', 'number', 'boolean'].includes(typeof v));
    });
  const mode = !ordinary ? 'unsupported' : params.mode === 'url' && safeUrl ? 'url'
    : params.mode === 'form' && schema?.type === 'object' && supportedFields ? 'form' : 'unsupported';
  const offered = Array.isArray(meta?.persist) ? meta.persist : [meta?.persist];
  const persist = mode === 'form' && kind === 'mcp_tool_call' && meta?.riskLevel !== 'high' &&
    typeof meta?.connector_id === 'string' && meta.connector_id.trim() && meta.connector_id !== 'computer-use' &&
    approvalObject(meta?.tool_params) && Object.keys(properties ?? {}).length === 0
    ? offered.filter((v): v is 'session' | 'always' => v === 'session' || v === 'always') : [];
  return { mode, schema, properties, meta, url: safeUrl ? url : null, persist: [...new Set(persist)] } as const;
}

export function validFormContent(schema: Record<string, unknown>, content: unknown): boolean {
  const props = approvalObject(schema.properties);
  const values = approvalObject(content);
  if (schema.type !== 'object' || !props || !values ||
      Object.keys(props).length > 12 || JSON.stringify(values).length > 32768) return false;
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (required.some((name) => typeof name !== 'string' || !Object.hasOwn(values, name))) return false;
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(props, key)) return false;
    const field = approvalObject(props[key]);
    if (!field) return false;
    if (Array.isArray(field.enum)) {
      if (!field.enum.includes(value)) return false;
      if (field.type === undefined) continue;
    }
    if (field.type === 'string') {
      if (typeof value !== 'string' || value.length > 4096 ||
          (typeof field.minLength === 'number' && value.length < field.minLength) ||
          (typeof field.maxLength === 'number' && value.length > field.maxLength)) return false;
    } else if (field.type === 'boolean') {
      if (typeof value !== 'boolean') return false;
    } else if (field.type === 'integer' || field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value) ||
          (field.type === 'integer' && !Number.isInteger(value)) ||
          (typeof field.minimum === 'number' && value < field.minimum) ||
          (typeof field.maximum === 'number' && value > field.maximum)) return false;
    } else return false;
  }
  return true;
}

type ApprovalTarget = { id: ApprovalId; threadId: string; turnId: string | null; itemId: string | null };
type Question = { id: string; options?: string[]; allowOther: boolean };
export type PendingApproval = ApprovalTarget & {
  method: NativeApprovalMethod;
  allowed: Set<Decision>;
  requested?: Fields;
  elicitation?: { mode: 'url' | 'form' | 'unsupported'; schema: Fields | null; persist: Set<string> };
  questions?: Question[];
};

// The UI and both relay hops must agree on which requests can be answered.
// Keep only the native constraints in the relay's per-connection table.
export function approvalConstraints(id: unknown, method: unknown, params: Fields): PendingApproval | null {
  const { threadId, turnId, itemId } = params;
  if (!isApprovalId(id) || typeof threadId !== 'string' || !threadId) return null;
  if (method === 'mcpServer/elicitation/request') {
    if (typeof params.serverName !== 'string' || !params.serverName ||
        (turnId != null && (typeof turnId !== 'string' || !turnId))) return null;
    const { mode, schema, persist } = mcpApprovalShape(params);
    return { id, method, threadId, turnId: turnId ?? null, itemId: null,
      allowed: new Set(mode === 'unsupported' ? ['decline', 'cancel'] : ['accept', 'decline', 'cancel']),
      elicitation: { mode, schema: mode === 'form' ? schema : null, persist: new Set(persist) } };
  }
  if (typeof turnId !== 'string' || !turnId || typeof itemId !== 'string' || !itemId) return null;
  const target = { id, threadId, turnId, itemId };
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    return { ...target, method, allowed: new Set(commandApprovalDecisions(method, params)) };
  }
  if (method === 'item/permissions/requestApproval') {
    const requested = approvalObject(params.permissions);
    if (!requested || JSON.stringify(requested).length > 65536 ||
        Object.keys(requested).some(key => key !== 'network' && key !== 'fileSystem')) return null;
    return { ...target, method, requested, allowed: new Set(['grantTurn', 'grantStrictTurn', 'grantSession', 'deny']) };
  }
  if (method !== 'item/tool/requestUserInput' || !Array.isArray(params.questions) ||
      params.questions.length < 1 || params.questions.length > 8) return null;
  const questions: Question[] = [];
  for (const raw of params.questions) {
    const q = approvalObject(raw);
    if (typeof q?.id !== 'string' || !/^[\w.:-]{1,80}$/.test(q.id) || questions.some(v => v.id === q.id) ||
        typeof q.question !== 'string' || !q.question ||
        (q.options != null && (!Array.isArray(q.options) || q.options.length > 20))) return null;
    const options = Array.isArray(q.options) ? q.options.map(v => approvalObject(v)?.label) : [];
    if (!options.every((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 150)) return null;
    questions.push({ id: q.id, options: options.length ? options : undefined, allowOther: q.isOther === true });
  }
  return { ...target, method, allowed: new Set(), questions };
}

export function approvalResolved(request: ApprovalTarget, method: string, params: Fields) {
  if (params.threadId !== request.threadId) return false;
  if (method === 'serverRequest/resolved') return params.requestId === request.id;
  if (method === 'thread/closed' || method === 'thread/deleted') return true;
  const turnId = params.turnId ?? approvalObject(params.turn)?.id;
  if (method === 'turn/completed') return request.turnId === null || request.turnId === turnId;
  return method === 'item/completed' && request.turnId === turnId && request.itemId !== null &&
    request.itemId === (params.itemId ?? approvalObject(params.item)?.id);
}
