import {
  approvalConstraints, approvalObject as object, approvalResolved, isApprovalId as isId, validFormContent,
  type PendingApproval, type Decision,
} from '../shared/approvalProtocol.js';

/**
 * One authenticated WebSocket owns one set of native approval callbacks.
 * An approval response is never a generic RPC: it must match an outstanding
 * server-originated request on this very connection, with an offered decision.
 */
export class ApprovalBridge {
  private readonly pending = new Map<number | string, PendingApproval>();

  /** False means the connection can no longer identify an approval unambiguously. */
  observeNativeFrame(message: unknown): boolean {
    if (typeof message === 'string') {
      try { message = JSON.parse(message); } catch { return true; }
    }
    const data = object(message);
    const params = object(data?.params);
    if (!data || typeof data.method !== 'string' || !params) return true;
    if (data.id !== undefined) {
      const request = approvalConstraints(data.id, data.method, params);
      if ((isId(data.id) && this.pending.has(data.id)) || (request && this.pending.size >= 64)) {
        this.pending.clear();
        return false;
      }
      if (request) this.pending.set(request.id, request);
      return true;
    }
    for (const [id, pending] of this.pending) {
      if (approvalResolved(pending, data.method, params)) this.pending.delete(id);
    }
    return true;
  }

  /** Distinguish an ordinary RPC request from a forged or valid approval reply. */
  consumeMobileReply(frame: string, binary: boolean):
    'not-reply' | 'allowed' | 'rejected' | { forwarded: string } {
    if (binary || frame.length > 65536) return 'not-reply';
    let parsed: unknown;
    try { parsed = JSON.parse(frame); } catch { return 'not-reply'; }
    const data = object(parsed);
    if (!data || !('result' in data) && !('error' in data)) return 'not-reply';
    if (!isId(data.id) || Object.keys(data).length !== 2 || !('result' in data)) return 'rejected';
    const result = object(data.result);
    const pending = this.pending.get(data.id);
    if (!pending || !result) return 'rejected';
    if (pending.method === 'item/tool/requestUserInput') {
      if (Object.keys(result).length !== 1) return 'rejected';
      const answers = object(result.answers);
      const questions = pending.questions ?? [];
      if (!answers || Object.keys(answers).length !== questions.length) return 'rejected';
      for (const question of questions) {
        const answer = object(answers[question.id]);
        if (!Object.hasOwn(answers, question.id) || !answer || Object.keys(answer).length !== 1 ||
            !Array.isArray(answer.answers) || answer.answers.length !== 1 ||
            typeof answer.answers[0] !== 'string' ||
            answer.answers[0].trim().length === 0 || answer.answers[0].length > 4096 ||
            (question.options && !question.options.includes(answer.answers[0]) &&
              !question.allowOther)) return 'rejected';
      }
      this.pending.delete(data.id);
      return 'allowed';
    }
    if (pending.method === 'mcpServer/elicitation/request') {
      if (typeof result.action !== 'string' ||
          !pending.allowed.has(result.action as Decision) ||
          Object.keys(result).some(key => !['action', 'content', '_meta'].includes(key))) return 'rejected';
      if (result._meta !== undefined && result._meta !== null) {
        const meta = object(result._meta);
        if (result.action !== 'accept' || !meta || Object.keys(meta).length !== 1 ||
            typeof meta.persist !== 'string' || !pending.elicitation?.persist.has(meta.persist)) return 'rejected';
      }
      if (result.action !== 'accept') {
        if (result.content !== undefined && result.content !== null) return 'rejected';
      } else if (pending.elicitation?.mode === 'url') {
        if (result.content !== undefined && result.content !== null &&
            (!object(result.content) || Object.keys(object(result.content)!).length !== 0)) return 'rejected';
      } else if (pending.elicitation?.mode !== 'form' ||
          !pending.elicitation.schema ||
          !validFormContent(pending.elicitation.schema, result.content)) return 'rejected';
      this.pending.delete(data.id);
      return 'allowed';
    }
    if (Object.keys(result).length !== 1 || typeof result.decision !== 'string' ||
        !pending.allowed.has(result.decision as Decision)) return 'rejected';
    this.pending.delete(data.id);
    if (pending.method === 'item/permissions/requestApproval') {
      const granted: Record<string, unknown> = {};
      if (result.decision !== 'deny') {
        const requested = pending.requested ?? {};
        for (const key of ['network', 'fileSystem']) {
          if (object(requested[key])) granted[key] = requested[key];
        }
      }
      return { forwarded: JSON.stringify({
        id: data.id, result: {
          permissions: granted,
          scope: result.decision === 'grantSession' ? 'session' : 'turn',
          ...(result.decision === 'grantStrictTurn' ? { strictAutoReview: true } : {}),
        },
      }) };
    }
    return 'allowed';
  }
}
