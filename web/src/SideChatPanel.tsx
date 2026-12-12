import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, ChevronDown, Plus, RefreshCw, Square, X } from 'lucide-react';
import type { Conversation } from './types';
import type { useLiveAgents } from './useLiveAgents';
import { ApprovalStack } from './ApprovalCard';
import type { PathHosts } from './pathHosts';
import { MessageMarkdown } from './MessageMarkdown';
import { groupSubAgentActivity, ReasoningActivity, SubAgentActivityFeed } from './ThreadActivity';
import { useFollowLatest } from './useFollowLatest';
import { collectTurnActivity } from './turnActivity';
import { TurnActivityHeader, useTurnActivityExpansion } from './TurnActivityHeader';

type Props = {
  source: Conversation;
  live: ReturnType<typeof useLiveAgents>;
  pathHosts: PathHosts;
  drafts: Record<string, string>;
  setDraft: (key: string, value: string, expected?: string) => void;
  onClose: () => void;
  initialSelection?: string;
};
export function SideChatPanel({ source, live, pathHosts, drafts, setDraft, onClose, initialSelection }: Props) {
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const [needsCheck, setNeedsCheck] = useState(false);
  const busy = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const hostId = source.hostId, sourceId = source.id;
  const online = live.status[hostId] === 'online';
  const sides = live.conversations.filter((c) => c.hostId === hostId && c.attachedToThreadId === sourceId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const hostApprovals = live.approvals.filter(a => a.source === 'codex' && a.hostId === hostId);
  const waiting = new Set(hostApprovals.filter(a => !a.submitted).map(a => a.threadId));
  const [selected, setSelected] = useState<string | null | undefined>(() =>
    initialSelection ? null : sides.find(c => waiting.has(c.id))?.id);
  const side = sides.find((c) => c.id === selected);
  const approvals = hostApprovals.filter(a => a.threadId === side?.id);
  const keyFor = (id: string | null | undefined) => hostId + ':' + sourceId + ':' + (id ?? 'new');
  const draftKey = keyFor(selected), draft = drafts[draftKey] ?? '';
  // The native attached-thread read contains its own turns only; inherited
  // context is server-owned and must not be duplicated or heuristically hidden.
  const messages = side?.messages ?? [];
  const turnActivity = useMemo(() => collectTurnActivity(messages, side?.running ? side.activeTurnId : null), [messages, side?.running, side?.activeTurnId]);
  const turnExpansion = useTurnActivityExpansion(keyFor(selected));
  const subAgentGroups = useMemo(() => groupSubAgentActivity(messages), [messages]);
  const subAgentRows = useMemo(() => new Map(subAgentGroups.map((group) => [group.childId, group])), [subAgentGroups]);
  const follow = useFollowLatest(selected ? `${hostId}:${sourceId}:${selected}` : null,
    messages, null, side?.running === true, live.agentActivityRevision);
  const { listSideChats, loadSideChat } = live;

  useEffect(() => {
    if (!online) { setLoading(false); return; }
    let current = true;
    setLoading(true); setError('');
    void listSideChats(hostId, sourceId).then((rows) => {
      if (!current) return;
      setSelected((old) => old === undefined ? rows[0]?.id ?? null : old);
    }).catch(() => { if (current) setError('旁路对话列表暂不可用，请刷新。'); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [hostId, sourceId, online, listSideChats]);
  useEffect(() => {
    if (!online || !selected) return;
    let current = true;
    void loadSideChat(hostId, selected).catch(() => {
      if (current) setError('旁路对话读取失败，请刷新。');
    });
    return () => { current = false; };
  }, [hostId, online, selected, loadSideChat]);
  useEffect(() => {
    if (initialSelection) input.current?.focus();
  }, [initialSelection]);

  async function refresh() {
    if (busy.current || !online) return;
    setLoading(true); setError('');
    try {
      const rows = await listSideChats(hostId, sourceId);
      if (selected) await loadSideChat(hostId, selected);
      else if (needsCheck && rows.length) setSelected(rows[0].id);
      setNeedsCheck(false);
    } catch { setError('刷新失败，请检查服务器连接。'); }
    finally { setLoading(false); }
  }
  async function send() {
    if (busy.current || !online || side?.running || needsCheck || loading || !draft.trim()) return;
    busy.current = true; setSending(true); setError('');
    let id = selected;
    const value = draft.trim();
    try {
      if (!id) {
        id = await live.createSideChat(hostId, sourceId);
        setSelected(id);
        setDraft(keyFor(id), draft);
        setDraft(draftKey, '', draft);
      }
      await live.send(hostId, id, source.project, value, { pathHosts });
      setDraft(keyFor(id), '', draft);
    } catch (e) {
      const ambiguous = /UNCONFIRMED|TIMEOUT|DISCONNECTED/i.test(String(e));
      if (ambiguous) setNeedsCheck(true);
      setError(ambiguous ? '操作未确认，请刷新记录后决定是否重试。' : '旁路对话操作失败，草稿已保留。');
    } finally { busy.current = false; setSending(false); }
  }
  async function stop() {
    if (busy.current || !selected || !side?.activeTurnId) return;
    busy.current = true; setStopping(true);
    try { await live.interrupt(hostId, selected); }
    catch { setError('停止未确认，请刷新记录。'); }
    finally { busy.current = false; setStopping(false); }
  }
  return <aside className="side-chat-panel" aria-label="旁路对话">
    <header className="side-chat-header">
      <strong>旁路对话</strong>
      <button type="button" title="刷新旁路对话" aria-label="刷新旁路对话" disabled={!online || loading || sending}
        onClick={() => void refresh()}><RefreshCw size={17}/></button>
      <button type="button" title="关闭旁路对话" aria-label="关闭旁路对话" onClick={onClose}><X size={19}/></button>
    </header>
    <div className="side-chat-parent">{source.title} · {source.running ? '主任务运行中' : '主对话空闲'}</div>
    <div className="side-chat-tabs" role="tablist" aria-label="旁路对话列表">
      {sides.map((item, index) => <button key={item.id} type="button" role="tab" aria-selected={selected === item.id}
        disabled={sending} title={item.title} onClick={() => { setSelected(item.id); setError(''); }}>
        {waiting.has(item.id) && <span className="approval-row-mark" role="img" aria-label="等待审批或回答">●</span>}
        {item.running && <span className="activity-spinner"/>}{item.title === '新对话' ? '旁路 ' + (index + 1) : item.title}
      </button>)}
      <button type="button" title="新建旁路对话" aria-label="新建旁路对话" disabled={sending}
        onClick={() => { setSelected(null); setError(''); input.current?.focus(); }}><Plus size={17}/></button>
    </div>
    <div className="side-chat-messages" ref={follow.scrollerRef} onScroll={follow.onScroll}>
      <div className="side-chat-message-content" ref={follow.contentRef}>
      {loading && <p className="side-status">正在读取旁路对话…</p>}
      {!online && <p className="side-status">服务器未连接</p>}
      {!loading && !messages.length && <p className="side-chat-empty">围绕当前对话单独提问，不打断主任务。</p>}
      {messages.map((message, index) => {
        const activity = turnActivity.get(message.turnId ?? '');
        const expanded = activity ? turnExpansion.expanded(activity) : true;
        const header = activity && (activity.processIndices[0] ?? (activity.terminal ? activity.finalIndices[0] : undefined)) === index ? <TurnActivityHeader turn={activity}
          expanded={expanded} onToggle={() => turnExpansion.setExpanded(activity, !expanded)}
          runningSinceMs={side?.activeTurnId === activity.id ? side?.runningSinceMs : undefined}/> : null;
        if (activity?.processSet.has(index) && !expanded) return <Fragment key={message.id}>{header}</Fragment>;
        const renderMessage = () => {
        if (message.activityType === 'subAgentActivity' && message.agentThreadId) {
          const group = subAgentRows.get(message.agentThreadId);
          if (!group || group.first.id !== message.id) return null;
          return <article className="side-message side-assistant side-subagent-activity">
            <SubAgentActivityFeed hostId={hostId} parentId={side?.id ?? sourceId} group={group} online={online}
              readActivity={live.readSubAgentActivity} readHistory={live.readSubAgent}
              onActivityChange={live.reportAgentActivity} subscribeNotices={live.subscribeSubAgentNotices}
              onCollapse={follow.resumeToLatest}/>
          </article>;
        }
        return <article className={'side-message side-' + message.role}>
        {message.kind === 'reasoning' ? <ReasoningActivity message={message}/> :
          message.kind ? <details className="activity-card native-activity">
            <summary>{message.title || '活动'}<ChevronDown size={15}/></summary>
            <div className="activity-native-body">
              {message.content && <MessageMarkdown text={message.content}/>}
              {message.detail && <pre>{message.detail}</pre>}
            </div>
          </details> : message.role === 'user' ? <div className="user-bubble">{message.content}</div> :
            <MessageMarkdown text={message.content} hostId={hostId} threadId={side?.id}
              itemId={message.id.slice(message.id.indexOf(':') + 1)} imageReady={message.complete !== false}/>}
      </article>;
        };
        return <Fragment key={message.id}>{header}{renderMessage()}</Fragment>;
      })}
      {side?.running && <p className="side-status"><span className="activity-spinner"/>旁路任务运行中</p>}
      </div>
      {follow.showJump && <button type="button" className="jump-to-latest side-chat-jump" title="跳转到旁路最新活动"
        aria-label="跳转到旁路最新活动" onClick={follow.jumpToLatest}><ChevronDown size={18}/></button>}
    </div>
    {error && <div className="side-chat-error" role="status">{error}</div>}
    <div className="side-chat-composer">
      {approvals.length > 0 && <ApprovalStack requests={approvals} messages={messages} reply={live.replyApproval}/>}
      {side?.model && <span className="side-status">{side.model}{side.reasoningEffort ? ' · ' + side.reasoningEffort : ''}</span>}
      <textarea ref={input} value={draft} maxLength={12000} placeholder="在旁路对话中提问"
        onChange={(e) => setDraft(draftKey, e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing &&
          window.matchMedia('(pointer: fine)').matches) { e.preventDefault(); void send(); } }}/>
      <div className="side-chat-actions">
        <button type="button" className={'send-button' + (side?.running ? ' stop-mode' : '')}
          title={side?.running ? '停止旁路任务' : '发送旁路消息'} aria-label={side?.running ? '停止旁路任务' : '发送旁路消息'}
          disabled={!online || sending || stopping || (side?.running ? !side.activeTurnId : loading || needsCheck || !draft.trim())}
          onClick={() => side?.running ? void stop() : void send()}>
          {sending || stopping ? <span className="activity-spinner"/> : side?.running ? <Square size={15} fill="currentColor"/> : <ArrowUp size={20}/>}
        </button>
      </div>
    </div>
  </aside>;
}
