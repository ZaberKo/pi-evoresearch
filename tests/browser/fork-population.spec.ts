import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startServer } from "../../src/server/index.js";
import { ResearchService } from "../../src/supervisor/service.js";
import { workerFixture } from "../support/research.js";
import { writeSessionFile } from "../support/session-file.js";
import { connectionFixture } from "./connection-fixture.js";

test("a fork loads its inherited Population once and keeps it on historical frames", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const parent = fixture.research;
    const inherited = workerFixture(parent, "oldworker123");
    inherited.description = "Inherited proposal";
    inherited.status = "failed";
    inherited.session = writeSessionFile(
      join(fixture.root, "inherited.jsonl"),
      [
        {
          type: "message",
          id: "first-message",
          parentId: null,
          timestamp: new Date().toISOString(),
          message: {
            role: "user",
            content: "Original Worker conversation",
            timestamp: Date.now(),
          },
        },
      ],
    );
    fixture.store.mutate(parent.research_id, "old_worker", (m) =>
      fixture.store.saveWorker(m, inherited),
    );
    const logPath = join(fixture.root, "old-run.log");
    await writeFile(logPath, "Preserved output from an interrupted experiment");
    fixture.store.mutate(parent.research_id, "old_run", (m) =>
      fixture.store.saveEvaluation(m, {
        evaluation_id: "old-run",
        research_id: parent.research_id,
        worker_id: inherited.worker_id,
        run_number: 1,
        code_commit: inherited.parent_commit,
        output_commit: null,
        output_directory: fixture.root,
        archive_error: null,
        status: "unknown",
        command: "fixture",
        created_at: Date.now(),
        finished_at: Date.now(),
        pid: null,
        process_start_identity: null,
        exit_code: null,
        log_path: logPath,
        metrics: null,
        error: null,
      }),
    );
    fixture.stop();
    const fork = {
      ...parent,
      research_id: "browserfork1",
      status: "running" as const,
    };
    fixture.store.createResearch(fork, {
      parentResearchId: parent.research_id,
    });
    const current = workerFixture(fork, "newworker123");
    current.description = "Fresh proposal";
    fixture.store.mutate(fork.research_id, "new_worker", (m) =>
      fixture.store.saveWorker(m, current),
    );
    server = await startServer(
      fixture.store,
      new ResearchService(fixture.store, fork.research_id),
      {
        webDirectory: resolve("dist/web"),
      },
    );
    const initial = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/snapshot",
    );
    await page.goto(server.address + "/#token=" + server.browserToken);
    expect((await (await initial).json()).inherited.workers).toHaveLength(1);
    await page.getByRole("link", { name: "Population" }).click();
    const canvas = page.getByLabel("Population inheritance canvas");
    await expect(canvas.getByText("Inherited proposal")).toBeVisible();
    await expect(canvas.getByText("Fresh proposal")).toBeVisible();
    const history = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/snapshot" &&
        url.searchParams.get("as_of") === "1"
      );
    });
    await page
      .getByRole("slider", { name: "History event sequence" })
      .press("Home");
    expect((await (await history).json()).inherited).toBeUndefined();
    await expect(canvas.getByText("Inherited proposal")).toBeVisible();
    await expect(canvas.getByText("Fresh proposal")).toHaveCount(0);
    const recorded = async (path: string) =>
      page.evaluate(
        async ({ path, token }) => {
          const response = await fetch(path, {
            headers: { "X-Evoresearch-Token": token! },
          });
          if (!response.ok) throw new Error(await response.text());
          return response.json();
        },
        { path, token: server!.browserToken },
      );
    const session = await recorded(
      "/api/session-log?view=history&as_of=1&target=oldworker123",
    );
    expect(JSON.stringify(session)).toContain("Original Worker conversation");
    const log = await recorded(
      "/api/artifact?as_of=1&worker=oldworker123&kind=log&evaluation_id=old-run",
    );
    expect(log.text).toBe("Preserved output from an interrupted experiment");
  } finally {
    await page.close();
    await server?.close();
    await fixture.close();
  }
});
