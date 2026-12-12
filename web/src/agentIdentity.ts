import type { AgentBackend, ConversationRef, HostId } from './types';

type ProjectRef = { hostId: HostId; id: string; agent: AgentBackend };
type Identity = Pick<ConversationRef, 'hostId' | 'id'>;
const key = ({ hostId, id }: Identity) => JSON.stringify([hostId, id]);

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
  return { conversation: index(conversations, row => row.backend), project: index(projects, row => row.agent) };
}

export function sendBackend(identity: ReturnType<typeof agentIdentity>, host: HostId, id: string | null,
  project: string | null, requested: AgentBackend): AgentBackend {
  // An existing native thread owns its project; the UI's project list can be stale.
  if (id ? identity.conversation(host, id) !== requested :
      project && identity.project(host, project) !== requested) throw Error('PROJECT_AGENT_MISMATCH');
  return requested;
}
