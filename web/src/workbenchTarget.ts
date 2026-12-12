/** Select a linked execution target without changing its host or Agent identity. */
export function preferredWorkbenchTarget(
  targets: readonly string[],
  remembered: string | undefined,
  defaultTarget: string | null,
  activity: ReadonlyMap<string, number>,
): string | undefined {
  if (remembered && targets.includes(remembered)) return remembered;
  let latest: string | undefined;
  let latestAt = 0;
  for (const target of targets) {
    const at = activity.get(target) ?? 0;
    if (at > latestAt) {
      latest = target;
      latestAt = at;
    }
  }
  return latest ?? (defaultTarget && targets.includes(defaultTarget) ? defaultTarget : targets[0]);
}
