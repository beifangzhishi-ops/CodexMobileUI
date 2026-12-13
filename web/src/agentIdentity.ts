import type { AgentBackend, ConversationRef, HostId } from './types';

type ProjectRef = { hostId: HostId; id: string; agent: AgentBackend };
type Identity = Pick<ConversationRef, 'hostId' | 'id'>;
const key = ({ hostId, id }: Identity) => JSON.stringify([hostId, id]);
export const conversationIdentityKey = ({hostId,backend,id}:ConversationRef) => JSON.stringify([hostId,backend,id]);

/** The local host/id key is meaningful only inside one native adapter. */
export function nativeThreadState<C,D>(sources:{readonly codex:C;readonly dsh:D}, ref:ConversationRef):C|D {
  return sources[ref.backend];
}

// The owner is assigned by the native catalog, never inferred from ID spelling.
function index<T extends Identity>(rows: readonly T[], backend: (row: T) => AgentBackend) {
  const owners = new Map<string, AgentBackend | null>();
  for (const row of rows) {
    const k = key(row), agent = backend(row);
    if (!owners.has(k)) owners.set(k, agent);
    else if (owners.get(k) !== agent) owners.set(k, null);
  }
  return (hostId: HostId, id: string): AgentBackend => {
    const owner = owners.get(key({ hostId, id }));
    if (!owner) throw Error(owner === null ? 'AGENT_IDENTITY_AMBIGUOUS' : 'AGENT_IDENTITY_UNKNOWN');
    return owner;
  };
}

export function agentIdentity(conversations: readonly ConversationRef[], projects: readonly ProjectRef[]) {
  const conversationKeys=new Set(conversations.map(conversationIdentityKey));
  const projectKeys=new Set(projects.map(({hostId,id,agent})=>conversationIdentityKey({hostId,id,backend:agent})));
  return {
    conversation: index(conversations, row => row.backend), project: index(projects, row => row.agent),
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
