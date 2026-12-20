import { Response } from "undici";
import * as localHttp from "../../src/local-http.js";
import { git } from "../../src/git.js";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { attachResearch, command, get } from "../../src/client.js";
import { processIdentity } from "../../src/process/identity.js";
import { Store } from "../../src/store/index.js";
import { researchFixture } from "../support/research.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(["attach", "read", "command"] as const)(
  "waits for a delayed %s response without an arbitrary deadline or duplicate request",
  async (operation) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "evo-slow-client-")),
    );
    vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
    const store = new Store(join(root, "agent", "evoresearch", "state.sqlite"));
    const research = {
      ...researchFixture(root),
      supervisor_pid: process.pid,
      supervisor_start_identity: await processIdentity(process.pid),
      supervisor_instance_id: "live-instance",
      supervisor_url: "http://127.0.0.1:12345",
    };
    store.createResearch(research);
    await git(root, ["init", "--quiet"]);
    await mkdir(research.directory, { recursive: true });
    const connection = {
      research,
      address: research.supervisor_url,
      token: "test",
    };
    let started!: () => void;
    const sending = new Promise<void>((resolve) => {
      started = resolve;
    });
    let respond!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    const fetch = vi.spyOn(localHttp, "fetchLocal").mockImplementation(() => {
      started();
      return response;
    });
    try {
      vi.useFakeTimers();
      const deadlines = vi.spyOn(AbortSignal, "timeout");
      let settled = false;
      const pending = (
        operation === "attach"
          ? attachResearch(root, research.research_id)
          : operation === "read"
            ? get(connection, "/api/snapshot")
            : command(connection, "pause", { request_id: "slow-command" })
      ).finally(() => {
        settled = true;
      });
      await Promise.race([sending, pending]);
      await vi.advanceTimersByTimeAsync(65_000);
      expect(settled).toBe(false);
      expect(fetch).toHaveBeenCalledOnce();
      expect(deadlines).not.toHaveBeenCalled();
      respond(
        Response.json(
          operation === "attach"
            ? {
                research_id: research.research_id,
                supervisor_instance_id: research.supervisor_instance_id,
              }
            : { commit_seq: 2 },
        ),
      );
      const result = await pending;
      expect(result).toMatchObject(
        operation === "attach"
          ? {
              address: connection.address,
              research: { research_id: research.research_id },
            }
          : { commit_seq: 2 },
      );
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
