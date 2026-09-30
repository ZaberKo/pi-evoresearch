import { expect, it } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig as config,
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it("loads the actual SDK and enabled subagents package and runs a request through the provider decorator", async () => {
  const root = directory(),
    agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses([fauxAssistantMessage("Ready")]);
  const runtime = await createContextRuntime(agentDir, fake.provider);
  let calls = 0;
  const decorated = new WeakSet<object>();
  const handle = await createResearchSession({
    role: "worker",
    cwd: root,
    configRoot: root,
    agentDir,
    config,
    initialPrompt: "Current assignment",
    modelRuntime: runtime,
    providerGate: (p) => {
      if (decorated.has(p)) return p;
      const wrapper = {
        ...p,
        stream: p.stream.bind(p),
        streamSimple: (...args: Parameters<typeof p.streamSimple>) => {
          calls++;
          return p.streamSimple(...args);
        },
      };
      decorated.add(wrapper);
      return wrapper;
    },
  });
  try {
    expect(
      handle.session.getAllTools().some((t) => t.name === "subagent"),
    ).toBe(true);
    await handle.session.prompt("Proceed with the current assignment.");
    expect(calls).toBe(1);
    const promptEntry = handle.manager
      .getBranch()
      .findLast(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "evoresearch.system_prompt",
      );
    expect(promptEntry).toMatchObject({ data: handle.session.systemPrompt });
    expect(
      JSON.stringify(handle.manager.buildSessionContext().messages),
    ).not.toContain("evoresearch.system_prompt");

    expect(
      handle.manager.getEntries().filter((e) => e.type === "compaction"),
    ).toHaveLength(0);
    expect(readFileSync(handle.sessionRef().file_path, "utf8")).toContain(
      "Current assignment",
    );
  } finally {
    await handle.dispose();
  }
});
