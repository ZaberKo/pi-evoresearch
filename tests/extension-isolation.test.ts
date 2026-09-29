import { expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createResearchSession,
  type ResearchSession,
} from "./support/research-session.js";
import { mergeConfig } from "../src/config/index.js";

it.each(["typescript", "web-access-esm"])(
  "isolates %s plugin state across all three roles and resolves pi-ai public subpaths",
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "evo-extension-isolation-"));
    const handles: ResearchSession[] = [];
    try {
      const agentDir = join(root, "agent");
      await mkdir(agentDir);
      const esm = kind === "web-access-esm";
      if (esm)
        await writeFile(
          join(root, "package.json"),
          JSON.stringify({ name: "pi-web-access", type: "module" }),
        );
      const extension = esm ? "js" : "ts";
      const plugin = join(root, "plugin." + extension);
      const state = join(root, "state." + extension);
      await writeFile(state, "export const values = new Map();\n");
      await writeFile(
        plugin,
        `
      import { Type } from '@sinclair/typebox';
      import { Value } from '@sinclair/typebox/value';
      import { truncateToWidth } from '@mariozechner/pi-tui';
      import { values } from './state.${extension}';
      export default function(pi) {
        pi.on('session_start', async () => {
          const { getCurrentTools } = await import('@earendil-works/pi-ai/utils/transcript');
          if (getCurrentTools([]).length !== 0) throw new Error('Unexpected transcript tools');
          if (!Value.Check(Type.String(), truncateToWidth('ok', 4))) throw new Error('Pi aliases failed');
          values.clear();
        });
        pi.on('session_shutdown', () => values.clear());
        pi.registerTool({ name:'probe_state', label:'Probe', description:'Test state',
          parameters:Type.Object({ value:Type.Optional(Type.String()) }),
          async execute(id, args) {
            if (args.value) values.set('value', args.value);
            return { content:[{type:'text',text:values.get('value') ?? 'missing'}],details:{} };
          }
        });
      }
    `,
      );
      for (const role of ["researcher", "worker", "reviewer"] as const) {
        const runtime = await ModelRuntime.create({
          modelsPath: null,
          authPath: join(agentDir, "auth.json"),
          refreshOnCreate: false,
        });
        const provider = fauxProvider({
          provider: "fixture",
          models: [{ id: "test", contextWindow: 32768, maxTokens: 4096 }],
          tokensPerSecond: Infinity,
        });
        provider.setResponses([
          fauxAssistantMessage(fauxToolCall("probe_state", { value: role }), {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage("Stored"),
          fauxAssistantMessage(fauxToolCall("probe_state", {}), {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage("Read"),
        ]);
        runtime.registerNativeProvider(provider.provider);
        const h = await createResearchSession({
          role,
          cwd: root,
          configRoot: root,
          agentDir,
          modelRuntime: runtime,
          config: mergeConfig({
            roles: { [role]: { model: "fixture/test", thinkingLevel: "off" } },
          }).effective,
          initialPrompt: "Test",
          additionalExtensionPaths: [plugin],
        });
        handles.push(h);
        await h.promptWhenReady("Store state");
      }
      await handles[1]!.dispose();
      await handles[2]!.dispose();
      await handles[0]!.promptWhenReady("Read preserved state");
      const results = handles[0]!.session.messages.filter(
        (m) => m.role === "toolResult" && m.toolName === "probe_state",
      );
      expect(JSON.stringify(results.at(-1))).toContain('"text":"researcher"');
      expect(JSON.stringify(handles[0]!.manager.getEntries())).not.toContain(
        "activation setup failed",
      );
    } finally {
      for (const handle of handles) await handle.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
);
