import { expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  createResearchSession,
  type ResearchSession,
} from "./support/research-session.js";

it("routes concurrent asynchronous console logs without capturing host output", async () => {
  // Use a real console, independent of Vitest's own console interception.
  const result = await promisify(execFile)(process.execPath, [
    "--import",
    "tsx",
    "--input-type=module",
    "-e",
    `
    import { withSessionConsole } from './src/pi/session-console.ts';
    const records = { worker: [], reviewer: [] };
    const run = (role) => withSessionConsole(d => records[role].push(d), async () => {
      console.warn('[plugin] %s startup\\nRequire stack: example.js', role);
      await new Promise(r => setTimeout(r, 5));
      console.info('%s ready', role);
      withSessionConsole(d => records.reviewer.push(d), () => console.error('nested'));
      console.debug('%s restored', role);
    });
    const pending = Promise.all([run('worker'), run('reviewer')]);
    console.warn('host warning');
    await pending;
    console.log(JSON.stringify(records));
    `,
  ]);
  expect(result.stderr).toBe("host warning\n");
  const records = JSON.parse(result.stdout);
  expect(records.worker.map((d: { message: string }) => d.message)).toEqual([
    "[plugin] worker startup\nRequire stack: example.js",
    "worker ready",
    "worker restored",
  ]);
  expect(records.reviewer.map((d: { message: string }) => d.message)).toEqual([
    "[plugin] reviewer startup\nRequire stack: example.js",
    "nested",
    "reviewer ready",
    "nested",
    "reviewer restored",
  ]);
});

it("records extension startup, turn and shutdown diagnostics in each native session, outside model context", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-session-console-"));
  const handles: ResearchSession[] = [];
  try {
    await Promise.all(
      (["worker", "reviewer"] as const).map(async (role) => {
        const agentDir = join(root, role);
        mkdirSync(agentDir);
        const runtime = await ModelRuntime.create({
          modelsPath: null,
          authPath: join(agentDir, "auth.json"),
          refreshOnCreate: false,
        });
        const fake = fauxProvider({
          provider: "faux",
          models: [{ id: "test", contextWindow: 32768, maxTokens: 4096 }],
          tokensPerSecond: Infinity,
        });
        fake.setResponses([fauxAssistantMessage("Ready")]);
        runtime.registerNativeProvider(fake.provider);
        const handle = await createResearchSession({
          role,
          cwd: root,
          configRoot: root,
          agentDir,
          modelRuntime: runtime,
          config: {
            dashboard_ip: "127.0.0.1",
            dashboard_port: 0,
            llm: { max_concurrent_requests: 2, request_timeout_seconds: 30 },
            roles: {
              researcher: { model: "faux/test", thinkingLevel: "off" },
              worker: { model: "faux/test", thinkingLevel: "off" },
              reviewer: { model: "faux/test", thinkingLevel: "off" },
            },
          },
          initialPrompt: "Assignment",
          extensionFactories: [
            (pi) => {
              console.warn("diagnostic:%s:load", role);
              pi.on("session_start", async () => {
                await new Promise<void>((resolve) =>
                  setTimeout(() => {
                    console.warn(
                      "diagnostic:%s:start\nRequire stack: example.js",
                      role,
                    );
                    resolve();
                  }, 5),
                );
              });
              pi.on("before_agent_start", () => {
                console.info("diagnostic:%s:turn", role);
              });
              pi.on("session_shutdown", () => {
                console.error("diagnostic:%s:shutdown", role);
              });
            },
          ],
        });
        handles.push(handle);
        const dispose = handle.session.dispose.bind(handle.session);
        handle.session.dispose = () => {
          console.debug("diagnostic:%s:dispose", role);
          dispose();
        };
        await handle.promptWhenReady("Begin");
        await handle.dispose();
        const restored = SessionManager.open(handle.manager.getSessionFile()!);
        const diagnostics = restored
          .getEntries()
          .filter(
            (e) =>
              e.type === "custom" && e.customType === "evoresearch.diagnostic",
          );
        expect(
          diagnostics.map((e) => (e.type === "custom" ? e.data : null)),
        ).toEqual([
          { level: "warn", message: `diagnostic:${role}:load` },
          {
            level: "warn",
            message: `diagnostic:${role}:start\nRequire stack: example.js`,
          },
          { level: "info", message: `diagnostic:${role}:turn` },
          { level: "error", message: `diagnostic:${role}:shutdown` },
          { level: "debug", message: `diagnostic:${role}:dispose` },
        ]);
        expect(
          JSON.stringify(restored.buildSessionContext().messages),
        ).not.toContain("diagnostic:");
      }),
    );
  } finally {
    await Promise.all(handles.map((handle) => handle.dispose()));
    rmSync(root, { recursive: true, force: true });
  }
});
