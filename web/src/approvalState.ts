import {
  approvalConstraints, approvalObject, approvalResolved, type ApprovalId, type PendingApproval,
} from '../../shared/approvalProtocol.ts';
import type { HostId } from './types';

type Card = { hostId: HostId; key: string; params: Record<string, unknown>; submitted?: boolean };
export type NativeApproval = Card & Pick<PendingApproval, 'id' | 'method' | 'threadId' | 'itemId' | 'turnId'> & {
  source: 'codex';
};
export type DshApproval = Card & { source: 'dsh'; threadId: string; id: string; method: 'dsh/approval' };
export type Approval = NativeApproval | DshApproval;

export const approvalKey = (source: Approval['source'], hostId: HostId, id: ApprovalId) =>
  JSON.stringify([source, hostId, id]);

export function parseNativeApproval(hostId: HostId, frame: { id?: unknown; method?: string; params?: unknown }): NativeApproval | null {
  const params = approvalObject(frame.params);
  if (!params) return null;
  const request = approvalConstraints(frame.id, frame.method, params);
  if (!request) return null;
  const { id, threadId, turnId, itemId, method } = request;
  return { source: 'codex', hostId, id, threadId, turnId, itemId, method, params, key: approvalKey('codex', hostId, id) };
}

export function settlesApproval(request: NativeApproval, hostId: HostId, method: string, params: Record<string, unknown>) {
  return request.hostId === hostId && approvalResolved(request, method, params);
}
