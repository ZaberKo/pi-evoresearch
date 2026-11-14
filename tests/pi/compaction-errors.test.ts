import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { reference } from "../../src/pi/context.js";
import { ModelControl } from "../../src/pi/model-control.js";
import type { Role } from "../../src/protocol/index.js";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig,
  createContextRuntime,
  createContextSource,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

async function fixture(role: Role, withApiRecovery = true) {
  const root = directory();
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const controlErrors: unknown[] = [];
  const control = new ModelControl({
    signal: new AbortController().signal,
    waitBeforeRequest: async () => {},
    isRequestFailure: () => false,
    recover: async () => {
      throw new Error("Unexpected API recovery");
    },
    onError: (error) => controlErrors.push(error),
  });
  const handle = await createResearchSession({
    role,
    cwd: root,
    configRoot: root,
    agentDir,
    config: {
      ...contextConfig,
      roles: {
        ...contextConfig.roles,
        [role]: {
          ...contextConfig.roles[role],
          compaction: { reserveTokens: 640, keepRecentTokens: 64 },
        },
      },
    },
    modelRuntime: runtime,
    modelControl: withApiRecovery ? control : undefined,
    initialPrompt: "",
    sessionRef: reference(createContextSource(root)),
  });
  const native: AgentSessionEvent[] = [];
  const reported: AgentSessionEvent[] = [];
  handle.session.subscribe((event) => native.push(event));
  handle.subscribe((event) => reported.push(event));
  return { handle, fake, native, reported, controlErrors };
}

it.each(["researcher", "worker", "reviewer"] as const)(
  "%s returns the native summary failure without a fallback request or a stale error on the next compact",
  async (role) => {
    const f = await fixture(role);
    const original = structuredClone(f.handle.session.messages);
    f.fake.setResponses([
      ...Array.from({ length: 4 }, () =>
        fauxAssistantMessage("Truncated summary", { stopReason: "length" }),
      ),
    ]);
    try {
      await expect(f.handle.compactWhenIdle()).rejects.toThrow(
        "summary is incomplete",
      );
      expect(f.fake.state.callCount).toBe(4);
      expect(f.handle.session.messages).toEqual(original);
      expect(f.handle.session.isCompacting).toBe(false);
      expect(
        f.native.findLast((event) => event.type === "compaction_end"),
      ).toMatchObject({ aborted: true, errorMessage: undefined });
      expect(
        f.reported.findLast((event) => event.type === "compaction_end"),
      ).toMatchObject({
        reason: "manual",
        aborted: false,
        errorMessage: expect.stringContaining(
          "generation hit the token cap and the summary is incomplete",
        ),
      });
      expect(
        f.reported.findLast((event) => event.type === "compaction_end")
          ?.errorMessage,
      ).toMatch(/^Compaction failed: /);
      expect(
        f.handle.manager
          .getEntries()
          .some((entry) => entry.type === "compaction"),
      ).toBe(false);
      expect(f.controlErrors).toEqual([]);

      f.fake.setResponses(
        Array.from({ length: 3 }, () =>
          fauxAssistantMessage("Complete summary"),
        ),
      );
      await f.handle.compactWhenIdle();
      expect(
        f.reported.findLast((event) => event.type === "compaction_end"),
      ).toMatchObject({
        aborted: false,
        result: expect.any(Object),
      });
      expect(
        f.reported.findLast((event) => event.type === "compaction_end")
          ?.errorMessage,
      ).toBeUndefined();
      const requests = f.fake.state.callCount;
      await expect(f.handle.compactWhenIdle()).rejects.toThrow(
        "Already compacted",
      );
      expect(f.fake.state.callCount).toBe(requests);
      expect(
        f.reported.findLast((event) => event.type === "compaction_end"),
      ).toMatchObject({
        aborted: false,
        errorMessage: "Compaction failed: Already compacted",
      });
    } finally {
      await f.handle.dispose();
    }
  },
);

it.each(["researcher", "worker", "reviewer"] as const)(
  "%s publishes an automatic compact failure with its native reason, preserving the native event and conversation",
  async (role) => {
    const f = await fixture(role);
    f.fake.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "maximum context length exceeded",
      }),
      ...Array.from({ length: 4 }, () =>
        fauxAssistantMessage("Truncated summary", { stopReason: "length" }),
      ),
    ]);
    try {
      await f.handle.promptWhenReady("Continue the existing work");
      expect(f.fake.state.callCount).toBe(5);
      expect(
        f.native.findLast((event) => event.type === "compaction_end"),
      ).toMatchObject({
        reason: "overflow",
        aborted: true,
        errorMessage: undefined,
      });
      expect(
        f.reported.findLast((event) => event.type === "compaction_end"),
      ).toMatchObject({
        reason: "overflow",
        aborted: false,
        willRetry: false,
        errorMessage: expect.stringContaining(
          "Context overflow recovery failed: Summary generation failed after 4 responses: The generation hit the token cap",
        ),
      });
      expect(JSON.stringify(f.handle.session.messages)).toContain(
        "Recent important discussion",
      );
      expect(
        f.handle.manager
          .getEntries()
          .some((entry) => entry.type === "compaction"),
      ).toBe(false);
      expect(f.handle.session.isCompacting).toBe(false);
      expect(f.controlErrors).toEqual([]);
    } finally {
      await f.handle.dispose();
    }
  },
);

it.each(
  (["researcher", "worker", "reviewer"] as const).flatMap((role) =>
    [true, false].flatMap((withApiRecovery) =>
      [1, 3].map((corrections) => ({ role, corrections, withApiRecovery })),
    ),
  ),
)(
  "$role saves only a corrected complete summary and accounts for every attempt (corrections=$corrections, apiRecovery=$withApiRecovery)",
  async ({ role, corrections, withApiRecovery }) => {
    const f = await fixture(role, withApiRecovery);
    f.fake.setResponses([
      ...Array.from({ length: corrections }, () =>
        fauxAssistantMessage("PRIVATE_TRUNCATED_SUMMARY", {
          stopReason: "length",
        }),
      ),
      fauxAssistantMessage("Corrected complete summary"),
      fauxAssistantMessage("Complete turn prefix"),
    ]);
    try {
      await f.handle.compactWhenIdle();
      const entries = f.handle.manager.getEntries();
      const compactions = entries.filter(
        (entry) => entry.type === "compaction",
      );
      expect(compactions).toHaveLength(1);
      expect(compactions[0]!.summary).toContain("Corrected complete summary");
      expect(compactions[0]!.usage).toBeUndefined();
      expect(entries.filter((entry) => entry.type === "usage")).toHaveLength(
        f.fake.state.callCount,
      );
      expect(f.fake.state.callCount).toBeGreaterThanOrEqual(corrections + 1);
      expect(JSON.stringify(entries)).not.toContain(
        "PRIVATE_TRUNCATED_SUMMARY",
      );
      const event = f.reported.findLast(
        (event) => event.type === "compaction_end",
      );
      expect(event).toMatchObject({
        aborted: false,
        result: expect.any(Object),
      });
      expect(event?.errorMessage).toBeUndefined();
      expect(f.controlErrors).toEqual([]);
    } finally {
      await f.handle.dispose();
    }
  },
);
