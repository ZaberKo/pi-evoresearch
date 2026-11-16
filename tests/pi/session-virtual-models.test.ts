import { expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { reference } from "../../src/pi/context.js";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig,
  createContextRuntime,
  createContextSource,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

async function fixture() {
  const root = directory(),
    agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 1024 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses(
    Array.from({ length: 20 }, () => fauxAssistantMessage("Compact summary")),
  );
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const model = runtime.getModel("faux", "test")!;
  const route = vi.fn((_request: ModelRouteRequest) => ({
    model,
    thinkingLevel: "off" as const,
  }));
  runtime.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Auto",
    route,
  });
  const config = structuredClone(contextConfig);
  for (const role of ["researcher", "worker", "reviewer"] as const) {
    config.roles[role].model = "router/auto";
    config.roles[role].compaction = {
      // A zero compaction trigger reserve must not erase summary output.
      reserveTokens: 0,
      keepRecentTokens: 64,
    };
  }
  return {
    fake,
    runtime,
    route,
    source: reference(createContextSource(root)),
    options: {
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      modelRuntime: runtime,
      initialPrompt: "Continue the assigned task.",
    },
  };
}

it.each(["refresh", "inheritance", "reviewer"] as const)(
  "uses a resolved physical model for %s before the first routed turn",
  async (mode) => {
    const { options, source, runtime, route, fake } = await fixture();
    const complete = vi.spyOn(runtime, "completeSimple");
    const handle = await createResearchSession({
      ...options,
      ...(mode === "refresh"
        ? {
            role: "researcher" as const,
            sessionRef: source,
            refreshSource: source,
          }
        : mode === "inheritance"
          ? { role: "worker" as const, parentRef: source }
          : { role: "reviewer" as const, researcherSessionSnapshot: source }),
    });
    try {
      expect(handle.session.model).toMatchObject({
        api: "pi-virtual",
        contextWindow: 0,
      });
      expect(handle.session.routedModel).toBeUndefined();
      expect(route).toHaveBeenCalledTimes(1);
      expect(route.mock.calls[0]![0]).toMatchObject({ reason: "direct" });
      if (mode === "inheritance") {
        expect(JSON.stringify(route.mock.calls[0]![0].messages)).toContain(
          "Recent important discussion",
        );
        expect(JSON.stringify(handle.manager.getEntries())).not.toContain(
          "Recent important discussion",
        );
      }
      expect(fake.state.callCount).toBeGreaterThan(0);
      for (const [model, , request] of complete.mock.calls) {
        expect(model).toMatchObject({ provider: "faux", id: "test" });
        expect(request?.maxTokens).toBeUndefined();
      }
      if (mode === "reviewer")
        expect(handle.initialPrompt).toContain("Compact summary");
      else
        expect(JSON.stringify(handle.session.messages)).toContain(
          "Compact summary",
        );
    } finally {
      await handle.dispose();
    }
  },
);

it("resolves the live selection for each Researcher compact without routing ordinary initialization", async () => {
  const { options, source, runtime, route } = await fixture();
  const complete = vi.spyOn(runtime, "completeSimple");
  const handle = await createResearchSession({
    ...options,
    role: "researcher",
    sessionRef: source,
  });
  try {
    expect(route).not.toHaveBeenCalled();
    await handle.compactWhenIdle();
    expect(route).toHaveBeenCalledTimes(1);
    expect(
      complete.mock.calls.every(([model]) => model.provider === "faux"),
    ).toBe(true);
    expect(handle.manager.getEntries().at(-1)).toMatchObject({
      type: "compaction",
    });
  } finally {
    await handle.dispose();
  }
});

it("does not reject an intact Reviewer assignment using a smaller direct-summary route", async () => {
  const { options, source, runtime, fake } = await fixture();
  const small = {
    ...runtime.getModel("faux", "test")!,
    id: "summary",
    contextWindow: 4096,
  };
  // The same provider serves both sizes. The router uses a small summarizer and a
  // large model for the intact Reviewer turn, which cannot be predicted early.
  const original = runtime.getProvider("faux")!;
  runtime.registerNativeProvider({
    ...original,
    getModels: () => [...original.getModels(), small],
  });
  const route = vi.fn((request: ModelRouteRequest) => ({
    model: runtime.getModel(
      "faux",
      request.reason === "direct" ? "summary" : "test",
    )!,
    thinkingLevel: "off" as const,
  }));
  runtime.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Auto",
    route,
  });
  fake.setResponses(
    Array.from({ length: 20 }, () => fauxAssistantMessage("Reviewer response")),
  );
  const handle = await createResearchSession({
    ...options,
    role: "reviewer",
    initialPrompt: "Intact reviewer assignment. ".repeat(1000),
    researcherSessionSnapshot: source,
  });
  try {
    expect(route.mock.calls.map(([request]) => request.reason)).toEqual([
      "direct",
    ]);
    await handle.promptWhenReady(handle.initialPrompt);
    expect(handle.session.routedModel?.model.id).toBe("test");
    expect(route.mock.calls.map(([request]) => request.reason)).toEqual([
      "direct",
      "user",
    ]);
  } finally {
    await handle.dispose();
  }
});

it("routes an intact oversized refresh summary once", async () => {
  const { options, runtime, route } = await fixture();
  const large = createContextSource(options.cwd);
  large.appendMessage({
    role: "user",
    content: "Older research discussion. ".repeat(10000),
    timestamp: Date.now(),
  });
  large.appendMessage(fauxAssistantMessage("Latest conclusions"));
  const ref = reference(large);
  const complete = vi.spyOn(runtime, "completeSimple");
  const handle = await createResearchSession({
    ...options,
    role: "researcher",
    sessionRef: ref,
    refreshSource: ref,
  });
  try {
    expect(complete).toHaveBeenCalledOnce();
    expect(JSON.stringify(complete.mock.calls[0]![1])).toContain(
      "Older research discussion. ".repeat(10000),
    );
    expect(route).toHaveBeenCalledTimes(1);
    expect(
      complete.mock.calls.every(
        ([model]) => model.provider === "faux" && model.id === "test",
      ),
    ).toBe(true);
  } finally {
    await handle.dispose();
  }
});

it("does not constrain retained Researcher facts and dialogue to the direct-summary model", async () => {
  const { options, source, runtime } = await fixture();
  const original = runtime.getProvider("faux")!;
  runtime.registerNativeProvider({
    ...original,
    getModels: () => [
      ...original.getModels(),
      {
        ...runtime.getModel("faux", "test")!,
        id: "summary",
        contextWindow: 4096,
      },
    ],
  });
  const route = vi.fn((request: ModelRouteRequest) => ({
    model: runtime.getModel(
      "faux",
      request.reason === "direct" ? "summary" : "test",
    )!,
    thinkingLevel: "off" as const,
  }));
  runtime.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Auto",
    route,
  });
  const facts = "Protected exact research fact. ".repeat(1000);
  const handle = await createResearchSession({
    ...options,
    role: "researcher",
    sessionRef: source,
    continuationPrompt: () => facts,
  });
  try {
    await handle.compactWhenIdle();
    const compact = handle.manager
      .getEntries()
      .findLast((entry) => entry.type === "compaction");
    expect(compact).toMatchObject({ type: "compaction" });
    expect(
      compact?.type === "compaction" && compact.summary.includes(facts),
    ).toBe(false);
    expect(
      JSON.stringify(handle.manager.buildSessionContext().messages),
    ).toContain(facts);
    expect(route.mock.calls.map(([request]) => request.reason)).toEqual([
      "direct",
    ]);
    await handle.promptWhenReady("Continue.");
    expect(handle.session.routedModel?.model.id).toBe("test");
  } finally {
    await handle.dispose();
  }
});
