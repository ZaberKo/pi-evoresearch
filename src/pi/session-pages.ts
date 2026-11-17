/** Keep a tool result with its assistant call when cutting a terminal page. */
export function recentSessionPage<T>(
  entries: readonly T[],
  limit: number,
  before = entries.length,
) {
  const role = (entry: T) =>
    (entry as { message?: { role?: unknown } }).message?.role;
  let start = Math.max(0, before - limit);
  for (let index = start; index < before; index++) {
    const firstRole = role(entries[index]!);
    if (!firstRole) continue;
    if (firstRole === "toolResult") {
      for (let owner = start - 1; owner >= 0; owner--) {
        if (role(entries[owner]!) === "assistant") {
          start = owner;
          break;
        }
      }
    }
    break;
  }
  return { entries: entries.slice(start, before), earlier: start };
}
