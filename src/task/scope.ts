import path from "node:path";
import picomatch from "picomatch";
import type { TaskSpec } from "../protocol/index.js";
type Scope = TaskSpec["scope"];

export function validateScopePattern(pattern: string): void {
  if (
    !pattern ||
    pattern.includes("\\") ||
    pattern.includes("\0") ||
    path.posix.isAbsolute(pattern) ||
    /^[A-Za-z]:/.test(pattern) ||
    pattern.split("/").includes("..") ||
    pattern.startsWith("!")
  ) {
    throw new Error(`Invalid repository-relative scope pattern: ${pattern}`);
  }
}
export function isAllowedPath(relative: string, scope: Scope): boolean {
  if (
    !relative ||
    relative.includes("\\") ||
    relative.includes("\0") ||
    path.posix.isAbsolute(relative) ||
    /^[A-Za-z]:/.test(relative) ||
    relative.split("/").some((p) => p === ".." || p === ".")
  )
    return false;
  const matches = (pattern: string) => {
    validateScopePattern(pattern);
    return (
      picomatch(pattern, { dot: true, nonegate: true })(relative) ||
      (pattern.endsWith("/") && relative.startsWith(pattern))
    );
  };
  return scope.allow.some(matches) && !scope.deny.some(matches);
}
export function assertAllowedPaths(paths: string[], scope: Scope): void {
  const denied = paths.filter((p) => !isAllowedPath(p, scope));
  if (denied.length)
    throw new Error(`Changes outside modification scope: ${denied.join(", ")}`);
}
