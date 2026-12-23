import type { AgentManager, Info } from "./runtime-types.js";

export interface Row {
  agent: Info;
  prefix: string;
  depth: number;
}

// The dock and full-screen panel share one snapshot. Coalesce changes until
// the next render, but always re-read the tree before confirming a stop.
export function taskView(manager: Pick<AgentManager, "all" | "rootId">) {
  let snapshot: ReturnType<typeof taskTree> | undefined;
  return {
    get current() {
      return (snapshot ??= taskTree(manager.all(), manager.rootId));
    },
    invalidate() {
      snapshot = undefined;
    },
  };
}

function taskTree(agents: Info[], root: string) {
  const children = new Map<string, Info[]>();
  for (const agent of agents) {
    const group = children.get(agent.parent_id) ?? [];
    group.push(agent);
    children.set(agent.parent_id, group);
  }
  // Rank sibling branches by the most recent start anywhere in their subtree.
  // Finishing a task should not shuffle the list.
  const latest = new Map<string, number>();
  function rank(parent: string): number {
    const siblings = children.get(parent);
    if (!siblings) return 0;
    for (const agent of siblings)
      latest.set(agent.id, Math.max(agent.started, rank(agent.id)));
    siblings.sort((a, b) => latest.get(b.id)! - latest.get(a.id)!);
    return latest.get(siblings[0]!.id)!;
  }
  rank(root);
  const rows: Row[] = [];
  function visit(parent: string, indent: string, depth: number) {
    const group = children.get(parent) ?? [];
    for (const [i, agent] of group.entries()) {
      const last = i === group.length - 1;
      const prefix = depth ? indent + (last ? "└─ " : "├─ ") : "";
      const next = depth ? indent + (last ? "   " : "│  ") : "";
      rows.push({ agent, depth, prefix });
      visit(agent.id, next, depth + 1);
    }
  }
  visit(root, "", 0);
  // In display order. Work that may need attention comes first.
  const counts = { running: 0, failed: 0, interrupted: 0, idle: 0, stopped: 0 };
  for (const { agent } of rows) counts[agent.status]++;
  return {
    rows,
    compact: compactRows(rows),
    counts,
    running: counts.running,
  };
}

function compactRows(tree: Row[]) {
  const roots: (Row & { children: number })[] = [];
  for (const row of tree) {
    if (!row.depth) roots.push({ ...row, children: 0 });
    else roots.at(-1)!.children++;
  }
  return roots.filter((row) => row.agent.status === "running");
}
