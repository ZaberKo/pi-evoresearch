import { lstatSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fail } from "./util.js";

// Also used inside the SQLite transactions that claim a project or create a fork.
// A symlink must not turn another checkout's files into a local research.
export function hasResearchDirectory(directory: string): boolean {
  const root = lstatSync(dirname(directory), { throwIfNoEntry: false });
  if (!root?.isDirectory()) return false;
  return (
    lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ?? false
  );
}

export async function localResearchIds(repo: string): Promise<string[]> {
  const root = join(repo, ".evoresearch");
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory())
    fail("Linked or unexpected research directory: " + root);
  const ids: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!/^[a-z0-9]{12}$/.test(entry.name)) continue;
    if (entry.isSymbolicLink())
      fail("Unexpected linked research directory: " + join(root, entry.name));
    if (entry.isDirectory()) ids.push(entry.name);
  }
  return ids;
}
