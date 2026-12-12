import type { Conversation } from './types';

export type SidebarConversation = Pick<Conversation, 'id' | 'hostId' | 'backend' | 'title' | 'status' | 'project' | 'archived' | 'updatedAt'>;

function equal(a: SidebarConversation, b: SidebarConversation): boolean {
  return a.id === b.id && a.hostId === b.hostId && a.backend === b.backend &&
    a.title === b.title && a.status === b.status && a.project === b.project &&
    a.archived === b.archived && a.updatedAt === b.updatedAt;
}

/** A message-only update must not invalidate sidebar sorting or navigation. */
export function reconcileSidebarConversations(previous: SidebarConversation[], conversations: readonly Conversation[]): SidebarConversation[] {
  let count = 0, unchanged = true;
  for (const row of conversations) {
    if (row.attachedToThreadId) continue;
    if (!previous[count] || !equal(previous[count], row)) unchanged = false;
    count++;
  }
  if (unchanged && count === previous.length) return previous;
  return conversations.filter(row => !row.attachedToThreadId).map(({
    id, hostId, backend, title, status, project, archived, updatedAt,
  }) => ({ id, hostId, backend, title, status, project, archived, updatedAt }));
}
