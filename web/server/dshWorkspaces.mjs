/** Workspace identity is owned by DSH; the prefix is only a UI routing key. */
export const dshProjectId = workspaceId => 'dsh-' + workspaceId;
export const validDshProjectId = id => typeof id === 'string' && /^dsh-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
export function nativeWorkspaceId(projectId) {
  if (!validDshProjectId(projectId)) throw Error('DSH_PROJECT_INVALID');
  return projectId.slice(4);
}
export async function dshWorkspace(peer, projectId) {
  const workspaceId = nativeWorkspaceId(projectId);
  const frame = await peer.first('workspace/follow');
  if (frame?.type !== 'baseline' || !Array.isArray(frame.value?.items)) throw Error('DSH_LIST_INVALID');
  const row = frame.value.items.find(w => w.workspaceId === workspaceId);
  if (!row || typeof row.path !== 'string') throw Error('DSH_PROJECT_NOT_FOUND');
  return row;
}
