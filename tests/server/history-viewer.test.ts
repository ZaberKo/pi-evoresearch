import { expect, it } from "vitest";
import { fork, type ChildProcess } from "node:child_process";
import { resolve, join } from "node:path";
import { writeFileSync } from "node:fs";
import { releaseHistoryViewerPort } from "../../src/client.js";
import { startServer } from "../../src/server/index.js";
import {
  openHistoryViewer,
  closeHistoryViewers,
  closeHistoryViewer,
  projectResearches,
} from "../../src/server/history-viewer.js";
import { git } from "../../src/git.js";
import { httpFixture as fixture } from "../support/http-server.js";

it("releases a saved viewer's fixed port before opening the next server", async () => {
  const f = await fixture();
  const viewer = await openHistoryViewer(
    join(f.root, "state.db"),
    f.service.researchId,
  );
  const port = Number(new URL(viewer.address).port);
  await closeHistoryViewer(join(f.root, "state.db"), f.service.researchId);
  const next = await startServer(f.store, f.service, { port });
  await next.close();
});

it("reclaims a configured port from another frontend's saved viewer", async () => {
  const f = await fixture();
  const port = Number(new URL(f.server.address).port);
  await f.server.close();
  f.store.mutate(f.service.researchId, "test_stopped", (m) => {
    m.research.config.effective.dashboard_port = port;
    m.research.researcher_status = "stopped";
  });
  const child = fork(
    resolve("tests/fixtures/history-viewer.mjs"),
    [f.store.path, f.service.researchId],
    { silent: true },
  );
  const opened = (process: ChildProcess) =>
    new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Saved viewer did not open")),
        5000,
      );
      process.once("message", (message) => {
        clearTimeout(timeout);
        const result = message as { address?: string; error?: string };
        if (result.address) resolve(result.address);
        else reject(new Error(result.error));
      });
    });
  try {
    expect(await opened(child)).toBe(f.server.address);
    await releaseHistoryViewerPort(f.store, f.service.research());
    const next = await startServer(f.store, f.service);
    try {
      expect(next.address).toBe(f.server.address);
      // A stopping/live Supervisor has no viewer-release capability.
      expect(
        (
          await fetch(next.address + "/api/release-viewer", {
            method: "POST",
            headers: f.headers,
          })
        ).status,
      ).toBe(403);
      const reopening = opened(child);
      child.send("open");
      const fallback = await reopening;
      expect(fallback).not.toBe(next.address);
      expect((await fetch(fallback + "/api/meta")).status).toBe(200);
    } finally {
      await next.close();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) =>
        child.once("exit", () => resolve()),
      );
      child.kill("SIGTERM");
      await exited;
    }
  }
}, 15000);

it("serves saved conversations after stopping without starting a Supervisor or accepting commands", async () => {
  const f = await fixture();
  await git(f.root, ["init", "--quiet"]);
  expect(
    (await projectResearches(join(f.root, "state.db"), f.root)).map(
      (r) => r.research_id,
    ),
  ).toEqual([f.service.researchId]);
  const path = join(f.root, "saved-session.jsonl");
  const history =
    JSON.stringify({
      type: "message",
      id: "saved",
      parentId: null,
      message: { role: "user", content: "Saved research conversation" },
    }) + "\n";
  writeFileSync(path, history);
  f.store.watermark(
    f.service.researchId,
    "researcher",
    1,
    path,
    Buffer.byteLength(history),
  );
  const before = f.store.getResearch(f.service.researchId);
  const viewer = await openHistoryViewer(
    join(f.root, "state.db"),
    f.service.researchId,
  );
  try {
    expect(viewer.readOnly).toBe(true);
    const headers = { Authorization: "Bearer " + viewer.token };
    const meta = await (await fetch(viewer.address + "/api/meta")).json();
    expect(meta.read_only).toBe(true);
    const snapshot = await (
      await fetch(viewer.address + "/api/snapshot", { headers })
    ).json();
    expect(snapshot.research.research_id).toBe(f.service.researchId);
    const log = await (
      await fetch(
        viewer.address + "/api/session-log?target=researcher&view=history",
        { headers },
      )
    ).json();
    expect(JSON.stringify(log)).toContain("Saved research conversation");
    const response = await fetch(viewer.address + "/api/commands", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        command: "resume",
        request_id: "forbidden-resume",
      }),
    });
    expect(response.status).toBe(403);
    expect(f.store.getResearch(f.service.researchId)).toEqual(before);
    expect(
      (await openHistoryViewer(join(f.root, "state.db"), f.service.researchId))
        .address,
    ).toBe(viewer.address);
  } finally {
    await closeHistoryViewers();
  }
});
