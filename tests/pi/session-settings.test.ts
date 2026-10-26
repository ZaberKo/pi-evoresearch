import { expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { reference, type SummaryRequest } from "../../src/pi/context.js";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig as config,
  createContextRuntime,
  createContextSource as source,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it.each(
  (["researcher", "worker", "reviewer"] as const).flatMap((role) =>
    [16000, 32768].map((maxTokens) => ({ role, maxTokens })),
  ),
)(
  "$role uses its merged Pi settings and model output limit $maxTokens for initialization",
  async ({ role, maxTokens }) => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    mkdirSync(join(root, ".pi"));
    const globalText = JSON.stringify({
      compaction: {
        enabled: false,
        reserveTokens: 1000,
        keepRecentTokens: 1000,
        modelOverrides: {
          "faux/test": { reserveTokens: 2000 },
          "faux/other": { reserveTokens: 3000 },
        },
      },
    });
    const projectText = JSON.stringify({
      compaction: {
        modelOverrides: { "faux/test": { keepRecentTokens: 64 } },
      },
    });
    writeFileSync(join(agentDir, "settings.json"), globalText);
    writeFileSync(join(root, ".pi/settings.json"), projectText);
    const roleConfig = structuredClone(config);
    const reserveTokens = { researcher: 640, worker: 960, reviewer: 12000 }[
      role
    ];
    roleConfig.roles[role].compaction = {
      reserveTokens: 50, // The inherited/overridden per-model field still wins.
      modelOverrides: { "faux/test": { reserveTokens } },
    };
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 32768, maxTokens }],
      tokensPerSecond: Infinity,
    });
    const runtime = await createContextRuntime(agentDir, fake.provider);
    const fixed = reference(source(root));
    const requests: SummaryRequest[] = [];
    const handle = await createResearchSession({
      role,
      cwd: root,
      configRoot: root,
      agentDir,
      config: roleConfig,
      modelRuntime: runtime,
      initialPrompt: "Current assignment",
      ...(role === "worker"
        ? { parentRef: fixed }
        : role === "reviewer"
          ? { researcherSessionSnapshot: fixed }
          : { refreshSource: fixed }),
      summarize: async (request) => {
        requests.push(request);
        return "Inherited findings";
      },
    });
    try {
      const settings = handle.session.settingsManager;
      expect(settings.getCompactionSettings(handle.session.model)).toEqual({
        enabled: false,
        reserveTokens,
        keepRecentTokens: 64,
      });
      expect(
        settings.getCompactionReserveTokens({
          provider: "faux",
          id: "other",
        }),
      ).toBe(3000);
      expect(requests).toHaveLength(1);
      const context =
        role === "reviewer"
          ? handle.initialPrompt
          : JSON.stringify(handle.manager.buildSessionContext().messages);
      expect(context).toContain("Inherited findings");
      if (role === "reviewer")
        expect(context).toContain("Recent decision retained verbatim");
      else expect(context).not.toContain("Recent decision retained verbatim");
      settings.setHideThinkingBlock(true);
      await settings.flush();
      await settings.reload();
      expect(settings.getCompactionSettings(handle.session.model)).toEqual({
        enabled: false,
        reserveTokens,
        keepRecentTokens: 64,
      });
      expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(
        globalText,
      );
      expect(readFileSync(join(root, ".pi/settings.json"), "utf8")).toBe(
        projectText,
      );
    } finally {
      await handle.dispose();
    }
  },
);
