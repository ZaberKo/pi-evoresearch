import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  parseConfig,
  mergeConfig,
  resolveConfig,
} from "../src/config/index.js";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
describe("framework configuration", () => {
  it("merges individual role/context fields with project overrides taking precedence", () => {
    const result = mergeConfig(
      {
        llm: { max_concurrent_requests: 3 },
        roles: { worker: { model: "provider/model", thinking: "high" } },
        context: { researcher: { summary_tokens: 2000 } },
      },
      {
        llm: { max_concurrent_requests: 9 },
        roles: { worker: { thinking: "low" } },
        context: { researcher: { compact_at: 0.6 } },
      },
    );
    expect(result.effective.llm.max_concurrent_requests).toBe(9);
    expect(result).not.toHaveProperty("global_limit");
    expect(result).not.toHaveProperty("research_limit");
    expect(result.effective.roles.worker).toEqual({
      model: "provider/model",
      thinking: "low",
    });
    expect(result.effective.context.researcher).toEqual({
      summary_tokens: 2000,
      compact_at: 0.6,
      keep_recent_tokens: 20000,
    });
  });
  it("uses defaults unless a configuration overrides the research limit", () => {
    expect(mergeConfig().effective.llm.max_concurrent_requests).toBe(4);
    expect(
      mergeConfig(
        { llm: { max_concurrent_requests: 8 } },
        { llm: { max_concurrent_requests: 2 } },
      ).effective.llm.max_concurrent_requests,
    ).toBe(2);
  });
  it.each([
    { workers: { max_active: 8 } },
    { review: { max_active: 2 } },
    { evaluation: { timeout_seconds: 3600 } },
    { budget: { max_proposals: 9 } },
    { roles: { researcher: { model: "just-model" } } },
    { roles: { worker: { thinking: "unlimited" } } },
    { roles: { worker: { thinking: ["low"] } } },
    { llm: { max_concurrent_requests: 0 } },
    { llm: { max_concurrent_requests: 1.5 } },
    { llm: { max_concurrent_requests: Infinity } },
    { context: { researcher: { compact_at: 1 } } },
    { context: { worker_inheritance: { summary_tokens: 0 } } },
    { roles: { verifier: {} } },
  ])("rejects invalid config %j", (value) => {
    expect(() => parseConfig(value)).toThrow();
  });
  it("reads only global and canonical project locations and records exact sources", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evoresearch-config-"));
    dirs.push(root);
    const repo = path.join(root, "repo"),
      agent = path.join(root, "agent");
    await mkdir(path.join(repo, ".pi"), { recursive: true });
    await mkdir(path.join(agent, "evoresearch"), { recursive: true });
    await writeFile(
      path.join(agent, "evoresearch/config.json"),
      JSON.stringify({ llm: { max_concurrent_requests: 6 } }),
    );
    await writeFile(
      path.join(repo, ".pi/evoresearch.json"),
      JSON.stringify({ roles: { reviewer: { thinking: "high" } } }),
    );
    const resolved = await resolveConfig(repo, agent);
    expect(resolved.sources.map((v) => v.scope)).toEqual(["global", "project"]);
    expect(resolved.sources.every((v) => v.hash.length === 64)).toBe(true);
    expect(resolved.effective.roles.reviewer.thinking).toBe("high");
    expect(resolved.effective.llm.max_concurrent_requests).toBe(6);
  });
  it("reads JSONC comments and trailing commas", () => {
    expect(
      parseConfig(`{
        // project override
        "llm": { "max_concurrent_requests": 3, /* kept */ },
        "roles": { "worker": { "model": "provider/mo/*del" } }
      }`).llm?.max_concurrent_requests,
    ).toBe(3);
  });
  it.each([
    '{"llm":{"max_concurrent_requests":1/* comment */2}}',
    '{"llm":{"max_concurrent_requests":1// comment\n2}}',
    '{"llm":{"max_concurrent_requests":3} /* unfinished',
    '{"llm":{"max_concurrent_requests":3},,}',
  ])(
    "rejects invalid JSONC without joining tokens or accepting a partial parse: %s",
    (raw) => {
      expect(() => parseConfig(raw)).toThrow(/Invalid JSONC/);
    },
  );
  it("loads a .jsonc file and rejects keeping both suffixes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evoresearch-config-"));
    dirs.push(root);
    const repo = path.join(root, "repo"),
      agent = path.join(root, "agent");
    await mkdir(path.join(repo, ".pi"), { recursive: true });
    await mkdir(path.join(agent, "evoresearch"), { recursive: true });
    const template = await readFile(
      new URL(
        "../skills/prepare-evoresearch/assets/evoresearch.config.jsonc",
        import.meta.url,
      ),
      "utf8",
    );
    await writeFile(path.join(repo, ".pi/evoresearch.jsonc"), template);
    const resolved = await resolveConfig(repo, agent);
    expect(resolved.sources.map((v) => v.path.endsWith(".jsonc"))).toEqual([
      true,
    ]);
    expect(resolved.effective.llm).toEqual({
      max_concurrent_requests: 4,
      request_timeout_seconds: 600,
    });
    expect(resolved.effective.roles.researcher).toEqual({});
    await writeFile(
      path.join(repo, ".pi/evoresearch.json"),
      JSON.stringify({ llm: { max_concurrent_requests: 2 } }),
    );
    await expect(resolveConfig(repo, agent)).rejects.toThrow(/Keep one/);
  });
  it("returns independent mutable values without corrupting defaults", () => {
    const first = mergeConfig();
    first.effective.context.researcher.summary_tokens = 1;
    expect(mergeConfig().effective.context.researcher.summary_tokens).toBe(
      12000,
    );
  });
});
