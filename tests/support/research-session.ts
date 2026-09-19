import { createRequire } from "node:module";
import { dirname } from "node:path";
import {
  createResearchSession as createSession,
  type ResearchSessionOptions,
} from "../../src/pi/session.js";
export * from "../../src/pi/session.js";
// Tests explicitly enable the unmodified development fixture as a Pi package.
// Production discovery never falls back to this development dependency.
export const subagentsPackagePath = dirname(
  createRequire(import.meta.url).resolve("pi-subagents"),
);
export function createResearchSession(options: ResearchSessionOptions) {
  return createSession({
    ...options,
    additionalExtensionPaths: [
      subagentsPackagePath,
      ...(options.additionalExtensionPaths ?? []),
    ],
  });
}
