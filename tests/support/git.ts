import { execFileSync } from "node:child_process";

/** Run Git synchronously in a test repository. */
export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
