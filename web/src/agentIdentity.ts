import type { AgentBackend, ConversationRef, HostId } from './types';

type ProjectRef = { hostId: HostId; id: string; agent: AgentBackend };
export const conversationIdentityKey = ({hostId,backend,id}:ConversationRef) => JSON.stringify([hostId,backend,id]);

/** The local host/id key is meaningful only inside one native adapter. */
export function nativeThreadState<C,D>(sources:{readonly codex:C;readonly dsh:D}, ref:ConversationRef):C|D {
  return sources[ref.backend];
}

export function agentIdentity(conversations: readonly ConversationRef[], projects: readonly ProjectRef[]) {
  const conversationKeys=new Set(conversations.map(conversationIdentityKey));
  const projectKeys=new Set(projects.map(({hostId,id,agent})=>conversationIdentityKey({hostId,id,backend:agent})));
  return {
    hasConversation:(ref:ConversationRef)=>conversationKeys.has(conversationIdentityKey(ref)),
    hasProject:(ref:ConversationRef)=>projectKeys.has(conversationIdentityKey(ref)),
  };
}

export function sendBackend(identity: ReturnType<typeof agentIdentity>, host: HostId, id: string | null,
  project: string | null, requested: AgentBackend): AgentBackend {
  // An existing native thread owns its project; the UI's project list can be stale.
  if (id ? !identity.hasConversation({hostId:host,id,backend:requested}) :
      project && !identity.hasProject({hostId:host,id:project,backend:requested})) throw Error('PROJECT_AGENT_MISMATCH');
  return requested;
}
