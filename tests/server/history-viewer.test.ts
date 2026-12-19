import { useTestHttps } from "../support/https.js";
import { writeSessionFile } from "../support/session-file.js";
import { expect, it } from "vitest";
import { join } from "node:path";
import { checkProject } from "../../src/client.js";
import { startServer } from "../../src/server/index.js";
import {
  openHistoryViewer,
  closeHistoryViewers,
  closeHistoryViewer,
} from "../../src/server/history-viewer.js";
import { git } from "../../src/git.js";
import { httpFixture as fixture } from "../support/http-server.js";

useTestHttps();

it("keeps the saved view API on a random loopback port without serving web pages", async () => {
  const f = await fixture();
  const viewer = await openHistoryViewer(
    join(f.root, "state.db"),
    f.service.researchId,
  );
  expect((await fetch(viewer.address + "/agents")).status).toBe(404);
  expect(new URL(viewer.address).hostname).toBe("127.0.0.1");
  const port = Number(new URL(viewer.address).port);
  await closeHistoryViewer(join(f.root, "state.db"), f.service.researchId);
  expect(f.store.capability(viewer.token)).toBeUndefined();
  const reopened = await openHistoryViewer(
    join(f.root, "state.db"),
    f.service.researchId,
  );
  expect(reopened.token).not.toBe(viewer.token);
  expect(
    (
      await fetch(reopened.address + "/api/snapshot", {
        headers: { Authorization: "Bearer " + viewer.token },
      })
    ).status,
  ).toBe(403);
  await closeHistoryViewer(join(f.root, "state.db"), f.service.researchId);
  const next = await startServer(f.store, f.service, { port });
  await next.close();
});

it("serves saved conversations after stopping without starting a Supervisor or accepting commands", async () => {
  const f = await fixture("abcdefghijkl");
  await git(f.root, ["init", "--quiet"]);
  expect(
    (await checkProject(f.root, join(f.root, "state.db"), "attach")).map(
      ({ research }) => research.research_id,
    ),
  ).toEqual([f.service.researchId]);
  const path = join(f.root, "saved-session.jsonl");
  const ref = writeSessionFile(path, [
    {
      type: "message",
      id: "saved",
      parentId: null,
      message: { role: "user", content: "Saved research conversation" },
    },
  ]);
  f.store.mutate(f.service.researchId, "session_updated", (m) => {
    m.research.researcher_session = ref;
  });
  const before = f.store.getResearch(f.service.researchId);
  const viewer = await openHistoryViewer(
    join(f.root, "state.db"),
    f.service.researchId,
  );
  try {
    expect(viewer.readOnly).toBe(true);
    expect(f.store.capability(viewer.token)).toBeUndefined();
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

it("retains evidence isolation without polling for other frontends", async () => {
  const f = await fixture();
  const viewer = await openHistoryViewer(
    join(f.root, "state.db"),
    f.service.researchId,
  );
  f.store.mutate(f.service.researchId, "new_instance", (m) => {
    m.research.supervisor_instance_id = "next-instance";
  });
  expect(
    (
      await fetch(viewer.address + "/api/snapshot", {
        headers: { Authorization: "Bearer " + viewer.token },
      })
    ).status,
  ).toBe(403);
  const reopened = await openHistoryViewer(f.store.path, f.service.researchId);
  expect(reopened.research.supervisor_instance_id).toBe("next-instance");
  expect(reopened.token).not.toBe(viewer.token);
  await expect(fetch(viewer.address + "/api/meta")).rejects.toThrow();
  await closeHistoryViewer(f.store.path, f.service.researchId);
});
