import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  parseConfig,
  mergeConfig,
  resolveConfig,
} from "../../src/config/index.js";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
describe("framework configuration", () => {
  it("merges worktree retention by field, including false and zero", () => {
    expect(mergeConfig().effective.worktree_gc).toEqual({
      enabled: true,
      keep_last: 50,
    });
    expect(
      mergeConfig(
        { worktree_gc: { enabled: false, keep_last: 12 } },
        { worktree_gc: { keep_last: 0 } },
      ).effective.worktree_gc,
    ).toEqual({ enabled: false, keep_last: 0 });
    for (const worktree_gc of [
      null,
      { enabled: 1 },
      { keep: 2 },
      ...[-1, 1.5, null, "2", 2 ** 53].map((keep_last) => ({ keep_last })),
    ])
      expect(() => parseConfig({ worktree_gc })).toThrow(/worktree_gc/);
  });
  it("defaults the dashboard address and independently merges IP/port overrides", () => {
    expect(mergeConfig().effective).toMatchObject({
      dashboard: {
        host: "127.0.0.1",
        port: 40233,
        tls: null,
        strict_host_check: false,
      },
    });
    expect(
      mergeConfig(
        { dashboard: { host: "::1", port: 41000 } },
        { dashboard: { port: 0 } },
      ).effective,
    ).toMatchObject({ dashboard: { host: "::1", port: 0 } });
  });
  it("inherits strict Host checking and lets the project explicitly turn it off", () => {
    const global = { dashboard: { strict_host_check: true } };
    expect(mergeConfig(global).effective.dashboard.strict_host_check).toBe(
      true,
    );
    expect(
      mergeConfig(global, { dashboard: { strict_host_check: false } }).effective
        .dashboard.strict_host_check,
    ).toBe(false);
  });
  it("accepts absolute dashboard certificate paths and lets the project disable a global pair", () => {
    const pair = {
      cert_path: "/tmp/dashboard.crt",
      key_path: "/tmp/dashboard.key",
    };
    expect(parseConfig({ dashboard: { tls: pair } }).dashboard!.tls).toEqual(
      pair,
    );
    expect(
      mergeConfig({ dashboard: { tls: pair } }).effective.dashboard.tls,
    ).toEqual(pair);
    expect(
      mergeConfig({ dashboard: { tls: pair } }, { dashboard: { tls: null } })
        .effective.dashboard.tls,
    ).toBeNull();
    expect(() =>
      parseConfig({
        dashboard: { tls: { ...pair, key_path: "relative.key" } },
      }),
    ).toThrow("absolute path");
  });
  it("accepts hostnames and treats login credentials as a complete pair", () => {
    for (const host of [
      "localhost",
      "research.example.com",
      "127.0.0.1",
      "::1",
    ])
      expect(
        mergeConfig({ dashboard: { host } }).effective.dashboard.host,
      ).toBe(host);
    expect(
      mergeConfig(
        { dashboard: { port: 41000 } },
        { dashboard: { host: undefined, port: undefined } },
      ).effective.dashboard,
    ).toMatchObject({ host: "127.0.0.1", port: 41000 });
    const basic_auth = { username: "research", password: "secret" };
    expect(
      mergeConfig({ dashboard: { basic_auth } }, { dashboard: { port: 0 } })
        .effective.dashboard.basic_auth,
    ).toEqual(basic_auth);
    expect(
      mergeConfig(
        { dashboard: { basic_auth } },
        { dashboard: { basic_auth: null } },
      ).effective.dashboard.basic_auth,
    ).toBeNull();
    for (const value of [
      { host: "https://example.com" },
      { host: "localhost/path" },
      { host: "localhost:443" },
      { basic_auth: {} },
      { basic_auth: { username: "name" } },
      { basic_auth: { username: "a:b", password: "secret" } },
      { basic_auth: { username: "name", password: "" } },
      { basic_auth: { username: "name", password: "bad\npassword" } },
    ])
      expect(() => parseConfig({ dashboard: value })).toThrow();
    expect(() => parseConfig({ dashboard_ip: "127.0.0.1" })).toThrow(
      "Unknown config field",
    );
  });
  it("merges individual role and native compaction fields with project overrides taking precedence", () => {
    const result = mergeConfig(
      {
        llm: { max_concurrent_requests: 3 },
        roles: {
          worker: { model: "provider/model", thinkingLevel: "high" },
          researcher: {
            compaction: {
              reserveTokens: 2000,
              modelOverrides: {
                "p/a": { reserveTokens: 3000, keepRecentTokens: 100 },
                "p/b": { reserveTokens: 4000 },
              },
            },
          },
        },
      },
      {
        llm: { max_concurrent_requests: 9 },
        roles: {
          worker: { thinkingLevel: "low" },
          researcher: {
            compaction: {
              enabled: false,
              modelOverrides: { "p/a": { keepRecentTokens: 200 } },
            },
          },
        },
      },
    );
    expect(result.effective.llm.max_concurrent_requests).toBe(9);
    expect(result).not.toHaveProperty("global_limit");
    expect(result).not.toHaveProperty("research_limit");
    expect(result.effective.roles.worker).toEqual({
      model: "provider/model",
      thinkingLevel: "low",
    });
    expect(result.effective.roles.researcher.compaction).toEqual({
      reserveTokens: 2000,
      enabled: false,
      modelOverrides: {
        "p/a": { reserveTokens: 3000, keepRecentTokens: 200 },
        "p/b": { reserveTokens: 4000 },
      },
    });
    expect(result.effective).not.toHaveProperty("context");
    expect(mergeConfig().effective.roles.researcher.compaction).toBeUndefined();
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
  it("preserves null as unlimited through global and project overrides", () => {
    const unlimited = { llm: { max_concurrent_requests: null } };
    expect(parseConfig(unlimited).llm?.max_concurrent_requests).toBeNull();
    for (const [global, project] of [
      [unlimited, {}],
      [{ llm: { max_concurrent_requests: 2 } }, unlimited],
    ])
      expect(
        mergeConfig(global, project).effective.llm.max_concurrent_requests,
      ).toBeNull();
    expect(
      mergeConfig(unlimited, { llm: { max_concurrent_requests: 2 } }).effective
        .llm.max_concurrent_requests,
    ).toBe(2);
  });
  it("accepts native zero-token overrides without replacing them with defaults", () => {
    const compaction = {
      enabled: false,
      reserveTokens: 0,
      keepRecentTokens: 0,
      modelOverrides: { "p/m": { reserveTokens: 0, keepRecentTokens: 0 } },
    };
    expect(
      mergeConfig({}, { roles: { reviewer: { compaction } } }).effective.roles
        .reviewer.compaction,
    ).toEqual(compaction);
  });
  it.each([
    "../../examples/example_config.jsonc",
    "../../skills/prepare-evoresearch/assets/config.jsonc",
  ])("validates the distributed configuration template %s", async (file) => {
    const input = parseConfig(
      await readFile(new URL(file, import.meta.url), "utf8"),
    );
    expect(mergeConfig({}, input).effective.roles.worker).toEqual(
      input.roles?.worker ?? {},
    );
  });
  it.each([
    { dashboard: { host: "invalid_host" } },
    { dashboard: { host: "fe80::1%eth0" } },
    { dashboard: { host: "localhost:40233" } },
    { dashboard: { port: -1 } },
    { dashboard: { port: 65536 } },
    { dashboard: { port: 1.5 } },
    { dashboard: { port: "40233" } },
    { dashboard: { strict_host_check: "true" } },
    { dashboard: { strict_host_check: null } },
    { workers: { max_active: 8 } },
    { review: { max_active: 2 } },
    { evaluation: { timeout_seconds: 3600 } },
    { budget: { max_proposals: 9 } },
    { roles: { researcher: { model: "just-model" } } },
    { roles: { worker: { thinking: "high" } } },
    { roles: { worker: { thinkingLevel: "unlimited" } } },
    { roles: { worker: { thinkingLevel: ["low"] } } },
    { llm: { max_concurrent_requests: 0 } },
    { llm: { max_concurrent_requests: -1 } },
    { llm: { max_concurrent_requests: "null" } },
    { llm: { max_concurrent_requests: 1.5 } },
    { llm: { max_concurrent_requests: Infinity } },
    { context: {} },
    { roles: { worker: { inheritance_summary_tokens: 12000 } } },
    { roles: { reviewer: { inheritance_summary_tokens: 100 } } },
    { roles: { researcher: { compaction: { enabled: "yes" } } } },
    { roles: { worker: { compaction: { reserveTokens: -1 } } } },
    { roles: { worker: { compaction: { keepRecentTokens: 1.5 } } } },
    { roles: { worker: { compaction: { keepRecentTokens: Infinity } } } },
    { roles: { worker: { compaction: { keep_recent_tokens: 100 } } } },
    {
      roles: {
        worker: {
          compaction: { modelOverrides: { "p/m": { reserveTokens: "100" } } },
        },
      },
    },
    {
      roles: {
        worker: {
          compaction: { modelOverrides: { "p/m": { enabled: false } } },
        },
      },
    },
    { roles: { worker: { compaction: { modelOverrides: { invalid: {} } } } } },
    { roles: { verifier: {} } },
  ])("rejects invalid config %j", (value) => {
    expect(() => parseConfig(value)).toThrow();
  });
  it("reads only global and canonical project locations and records exact sources", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evoresearch-config-"));
    dirs.push(root);
    const repo = path.join(root, "repo"),
      agent = path.join(root, "agent");
    await mkdir(path.join(repo, ".pi/evoresearch"), { recursive: true });
    await mkdir(path.join(agent, "evoresearch"), { recursive: true });
    await writeFile(
      path.join(agent, "evoresearch/config.json"),
      JSON.stringify({
        dashboard: { host: "127.0.0.2", port: 41000 },

        llm: { max_concurrent_requests: 6 },
      }),
    );
    expect((await resolveConfig(repo, agent)).effective).toMatchObject({
      dashboard: { host: "127.0.0.2", port: 41000 },
    });
    await writeFile(
      path.join(repo, ".pi/evoresearch/config.json"),
      JSON.stringify({
        dashboard: { port: 0 },
        roles: { reviewer: { thinkingLevel: "high" } },
      }),
    );
    const resolved = await resolveConfig(repo, agent);
    expect(resolved.sources.map((v) => v.scope)).toEqual(["global", "project"]);
    expect(resolved.sources.every((v) => v.hash.length === 64)).toBe(true);
    expect(resolved.effective.roles.reviewer.thinkingLevel).toBe("high");
    expect(resolved.effective.llm.max_concurrent_requests).toBe(6);
    expect(resolved.effective).toMatchObject({
      dashboard: { host: "127.0.0.2", port: 0 },
    });
    expect(resolved.sources.map((source) => source.path)).toEqual([
      path.join(agent, "evoresearch/config.json"),
      path.join(repo, ".pi/evoresearch/config.json"),
    ]);
  });
  it("uses built-in defaults when neither configuration file exists", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evoresearch-config-"));
    dirs.push(root);
    const resolved = await resolveConfig(
      path.join(root, "repo"),
      path.join(root, "agent"),
    );
    expect(resolved.sources).toEqual([]);
    expect(resolved.effective).toMatchObject({
      dashboard: { host: "127.0.0.1", port: 40233 },
    });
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
    await mkdir(path.join(repo, ".pi/evoresearch"), { recursive: true });
    await mkdir(path.join(agent, "evoresearch"), { recursive: true });
    const template = await readFile(
      new URL(
        "../../skills/prepare-evoresearch/assets/config.jsonc",
        import.meta.url,
      ),
      "utf8",
    );
    await writeFile(path.join(repo, ".pi/evoresearch/config.jsonc"), template);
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
      path.join(repo, ".pi/evoresearch/config.json"),
      JSON.stringify({ llm: { max_concurrent_requests: 2 } }),
    );
    await expect(resolveConfig(repo, agent)).rejects.toThrow(/Keep one/);
  });
  it.each(["global", "project"])(
    "identifies an unreadable %s configuration",
    async (scope) => {
      const root = await mkdtemp(path.join(tmpdir(), "evo-config-read-"));
      dirs.push(root);
      const repo = path.join(root, "repo"),
        agent = path.join(root, "agent");
      const file =
        scope === "global"
          ? path.join(agent, "evoresearch/config.jsonc")
          : path.join(repo, ".pi/evoresearch/config.jsonc");
      await mkdir(file, { recursive: true });
      await expect(resolveConfig(repo, agent)).rejects.toThrow(
        `Cannot read ${scope} configuration ${file}`,
      );
      await expect(resolveConfig(repo, agent)).rejects.toThrow("Details:");
    },
  );
  it("returns independent mutable values without corrupting defaults", () => {
    const first = mergeConfig();
    first.effective.roles.worker.compaction = { reserveTokens: 1 };
    expect(mergeConfig().effective.roles.worker).toEqual({});
  });
});
