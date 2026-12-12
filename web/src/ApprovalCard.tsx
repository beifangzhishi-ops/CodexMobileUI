import { useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ShieldCheck } from 'lucide-react';
import { approvalObject, commandApprovalDecisions, mcpApprovalShape, validFormContent } from '../../shared/approvalProtocol';
import type { Approval } from './approvalState';
import type { Message } from './types';

type Fields = Record<string, unknown>;
type Choice = { label: string; result: Fields; positive?: boolean };
type Reply = (request: Approval, result: Fields) => Promise<void>;
const text = (value: unknown) => typeof value === 'string' ? value : '';
const pretty = (value: unknown) => value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
const record = (value: unknown) => approvalObject(value) ?? {};
const decision = (label: string, value: string, positive = false): Choice => ({ label, result: { decision: value }, positive });
const mcpReply = (action: string, content: Fields | null, persist?: string): Fields =>
  ({ action, content, _meta: persist ? { persist } : null });

export function ApprovalPanel({ title, source, hostId, submitted, busy, children }: {
  title: string; source: string; hostId: string; submitted?: boolean; busy: boolean; children: ReactNode;
}) {
  const heading = <>
    <ShieldCheck size={17} aria-hidden="true"/>
    <strong>{submitted ? '已提交，等待确认' : title}</strong>
    <span className="approval-origin">{source} · {hostId}</span>
  </>;
  if (submitted) return <section className="conversation-approval" role="status" aria-label={title}>
    <div className="approval-card-head">{heading}</div>
  </section>;
  return <details className="conversation-approval" aria-label={title} aria-busy={busy} open>
    <summary className="approval-card-head">{heading}<ChevronDown size={16} aria-hidden="true"/></summary>
    {children}
  </details>;
}

export function ApprovalStack({ requests, messages, reply, children }: {
  requests: Approval[]; messages: Message[]; reply: Reply; children?: ReactNode;
}) {
  return <div className="composer-approval-stack">
    {requests.map(request => {
      const item = request.source === 'codex' && request.itemId
        ? messages.find(m => m.id === request.turnId + ':' + request.itemId) : undefined;
      return <ApprovalCard key={request.key} request={request} item={item} reply={reply}/>;
    })}
    {children}
  </div>;
}

function FormField({ name, field, value, required, change }: {
  name: string; field: Fields; value: unknown; required: boolean; change: (value: unknown) => void;
}) {
  const options = Array.isArray(field.enum) ? field.enum : field.type === 'boolean' ? [true, false] : null;
  const numeric = field.type === 'number' || field.type === 'integer';
  const min = numeric ? field.minimum : field.minLength;
  const max = numeric ? field.maximum : field.maxLength;
  const bounds = [typeof min === 'number' && '≥ ' + min, typeof max === 'number' && '≤ ' + max].filter(Boolean);
  return <label className="approval-field">
    <span>{text(field.title) || name}{required && ' *'}</span>
    {text(field.description) && <small>{text(field.description)}</small>}
    {bounds.length > 0 && <small>{numeric ? (field.type === 'integer' ? '整数' : '数值') : '字符数'} {bounds.join('，')}</small>}
    {options ? <select required={required} value={value === undefined ? '' : String(options.indexOf(value))}
      onChange={e => change(e.target.value === '' ? undefined : options[Number(e.target.value)])}>
      <option value="">请选择</option>
      {options.map((v, i) => <option key={i} value={i}>{v === true ? '是' : v === false ? '否' : String(v)}</option>)}
    </select> : <input type={numeric ? 'number' : 'text'} required={required}
      step={numeric ? field.type === 'integer' ? 1 : 'any' : undefined}
      min={numeric && typeof min === 'number' ? min : undefined}
      max={numeric && typeof max === 'number' ? max : undefined}
      maxLength={numeric ? undefined : Math.min(4096, typeof max === 'number' ? max : 4096)}
      value={typeof value === 'string' || typeof value === 'number' ? value : ''}
      onChange={e => change(e.target.value === '' ? undefined : numeric ? e.target.valueAsNumber : e.target.value)}/>}
  </label>;
}

function ToolQuestion({ question, value, change }: {
  question: Fields; value: string; change: (value: string) => void;
}) {
  const group = useId();
  const options = Array.isArray(question.options) ? question.options.map(record) : [];
  const prompt = text(question.question);
  return <fieldset className="approval-question">
    <legend>{text(question.header) || prompt}</legend>
    {text(question.header) && <p>{prompt}</p>}
    {options.map((option, i) => <label key={i}>
      <input type="radio" name={group} checked={value === option.label} onChange={() => change(text(option.label))}/>
      <span>{text(option.label)}{text(option.description) && <small>{text(option.description)}</small>}</span>
    </label>)}
    {(question.isOther === true || !options.length) && <input placeholder="输入回答" aria-label={prompt}
      type={question.isSecret === true ? 'password' : 'text'} autoComplete="off" maxLength={4096}
      value={options.some(o => o.label === value) ? '' : value} onChange={e => change(e.target.value)}/>}
  </fieldset>;
}

function ApprovalCard({ request, item, reply }: { request: Approval; item?: Message; reply: Reply }) {
  const p = request.params;
  const [draft, setDraft] = useState<Fields>({});
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const value = (name: string) => Object.hasOwn(draft, name) ? draft[name] : undefined;
  const change = (name: string) => (v: unknown) => setDraft(old => ({ ...old, [name]: v }));
  async function send(result: Fields) {
    if (request.submitted || sending.current) return;
    sending.current = true;
    setBusy(true); setMenu(false); setError('');
    try { await reply(request, result); }
    catch (e) {
      setError(e instanceof Error && e.message === 'APPROVAL_TOO_LARGE'
        ? '回答过长，请精简后提交。' : '提交未确认，请检查连接和当前请求状态。');
    } finally { sending.current = false; setBusy(false); }
  }

  let source = request.source === 'dsh' ? 'DSH' : 'Codex';
  let title: string, choices: Choice[], extra: ReactNode;
  let reason = text(p.reason) || text(p.description);
  let detail = '', complete = true, unverified = false;
  if (request.method === 'dsh/approval') {
    title = text(p.toolName) || '工具调用';
    reason = text(p.displayReason) || text(p.reason);
    choices = [decision('拒绝', 'decline'), decision('允许一次', 'accept', true)];
    unverified = !reason && !text(p.toolName);
  } else if (request.method === 'mcpServer/elicitation/request') {
    const { mode, meta, properties, schema, url, persist } = mcpApprovalShape(p);
    source = text(meta?.connector_name) || text(p.serverName) || 'MCP';
    title = text(meta?.tool_title) || text(meta?.tool_name) || 'MCP 请求';
    reason = text(p.message) || text(meta?.subtitle) || reason;
    detail = pretty(meta?.tool_params);
    const content = Object.fromEntries(Object.entries(draft).filter(([, v]) => v !== undefined));
    const fields = Object.entries(properties ?? {});
    choices = [
      { label: '拒绝', result: mcpReply('decline', null) },
      { label: '取消', result: mcpReply('cancel', null) },
    ];
    if (mode === 'form' && schema) {
      const required = Array.isArray(schema.required) ? schema.required : [];
      complete = validFormContent(schema, content);
      extra = fields.map(([name, raw]) => <FormField key={name} name={name} field={record(raw)}
        required={required.includes(name)} value={value(name)} change={change(name)}/>);
      choices.push({ label: fields.length ? '提交' : '允许一次', result: mcpReply('accept', content), positive: true });
      for (const scope of persist) choices.push({
        label: scope === 'session' ? '本次对话允许' : '始终允许',
        result: mcpReply('accept', content, scope), positive: true,
      });
      unverified = !reason && !text(meta?.tool_name) && !fields.length;
    } else if (mode === 'url' && url) {
      extra = <a className="approval-link" href={url} target="_blank" rel="noreferrer noopener">
        前往 {new URL(url).host} 授权 ↗
      </a>;
      choices.push({ label: '已完成，继续', result: mcpReply('accept', {}), positive: true });
    } else {
      extra = <p>当前界面不支持此授权方式，可拒绝或取消请求。</p>;
    }
  } else if (request.method === 'item/tool/requestUserInput') {
    title = '需要你的回答';
    const questions = Array.isArray(p.questions) ? p.questions.map(record) : [];
    const answers = Object.fromEntries(questions.map(q => {
      const id = text(q.id);
      return [id, { answers: [text(value(id))] }];
    }));
    complete = questions.length > 0 && Object.values(answers).every(answer => answer.answers[0].trim());
    extra = questions.map(q => {
      const id = text(q.id);
      return <ToolQuestion key={id} question={q} value={answers[id].answers[0]} change={change(id)}/>;
    });
    choices = [{ label: '提交回答', result: { answers }, positive: true }];
  } else if (request.method === 'item/permissions/requestApproval') {
    title = '申请额外权限';
    detail = pretty(p.permissions);
    unverified = !Object.values(record(p.permissions)).some(v => approvalObject(v));
    choices = [decision('拒绝', 'deny'), decision('本轮允许', 'grantTurn', true),
      decision('本轮允许（严格自动审核）', 'grantStrictTurn', true), decision('本次对话允许', 'grantSession', true)];
  } else {
    const command = request.method === 'item/commandExecution/requestApproval';
    title = command ? '执行命令' : '修改文件';
    if (command) {
      const cmd = text(p.command) || text(record(p.item).command) || (item?.activityType === 'commandExecution' ? item.detail : '');
      detail = [cmd, pretty(p.networkApprovalContext), pretty(p.additionalPermissions)].filter(Boolean).join('\n\n');
      if (text(p.cwd)) reason = [reason, text(p.cwd)].filter(Boolean).join('\n');
    } else {
      const paths = Array.isArray(p.changes) ? p.changes.map(c => text(record(c).path)).filter(Boolean).join('\n') : '';
      detail = [paths || (item?.activityType === 'fileChange' ? item.detail : ''), text(p.grantRoot)].filter(Boolean).join('\n');
    }
    unverified = !detail.trim();
    const labels = { accept: '允许一次', acceptForSession: '本次对话允许', decline: '拒绝', cancel: '取消' };
    choices = commandApprovalDecisions(request.method, p).map(d => decision(labels[d], d, d === 'accept' || d === 'acceptForSession'));
    if (!choices.length) extra = <p>当前界面不支持服务端提供的审批选项。</p>;
  }

  const [primary, ...more] = choices.filter(c => c.positive);
  const disabled = busy || !complete || unverified;
  return <ApprovalPanel source={source} title={title} hostId={request.hostId} busy={busy} submitted={request.submitted}>
      <div className="approval-card-body">
        {reason && <p>{reason}</p>}
        {detail && <details className="approval-card-details" open>
          <summary>操作详情</summary><pre>{detail}</pre>
        </details>}
        {extra}
        {unverified && <p>没有可核对的操作详情，无法批准。</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      {choices.length > 0 && <div className="approval-card-actions">
        {choices.filter(c => !c.positive).map(c => <button type="button" key={c.label}
          disabled={busy} onClick={() => void send(c.result)}>{c.label}</button>)}
        {primary && <div className="approval-choice"
          onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false); }}
          onKeyDown={e => {
            if (menu && e.key === 'Escape') {
              e.stopPropagation(); setMenu(false); toggle.current?.focus();
            }
          }}>
          <button type="button" className="approval-primary" disabled={disabled}
            onClick={() => void send(primary.result)}>{primary.label}</button>
          {more.length > 0 && <>
            <button type="button" ref={toggle} className="approval-primary approval-dropdown"
              aria-label="更多审批范围" aria-expanded={menu && !disabled} disabled={disabled}
              onClick={() => setMenu(v => !v)}><ChevronDown size={16}/></button>
            {menu && !disabled && <div className="approval-choice-menu">
              {more.map(c => <button type="button" key={c.label} onClick={() => void send(c.result)}>{c.label}</button>)}
            </div>}
          </>}
        </div>}
      </div>}
  </ApprovalPanel>;
}
