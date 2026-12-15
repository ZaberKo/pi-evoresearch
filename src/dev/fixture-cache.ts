import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../store/index.js";
import { atomicWrite } from "../util.js";
import { rebaseFixtureClock } from "./fixture-clock.js";
import { seedFixtureData, type FixtureSize } from "./fixture-data.js";

type Seed = Awaited<ReturnType<typeof seedFixtureData>>;
type CacheEntry = Seed & { key: string; name: string; generatedAt: number };

/** Hash fixture inputs, separate from UI changes that merely display the data. */
async function fixtureKey(cache: string) {
  const src = fileURLToPath(new URL("../", import.meta.url));
  const directories = [
    "dev",
    "config",
    "evaluation",
    "pi",
    "protocol",
    "store",
    "task",
  ];
  const sources = (
    await Promise.all(
      directories.map(async (name) => {
        const root = join(src, name);
        return (await readdir(root, { recursive: true, withFileTypes: true }))
          .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
          .map((entry) => join(entry.parentPath, entry.name));
      }),
    )
  ).flat();
  const digest = createHash("sha256").update(cache);
  for (const file of [
    ...sources,
    join(src, "background", "render.ts"),
    join(src, "error-text.ts"),
    join(src, "domain", "frontier.ts"),
    join(src, "roles", "review.ts"),
    join(src, "roles", "worker-output.ts"),
    join(src, "git.ts"),
    join(src, "worker-paths.ts"),
    join(src, "..", "pnpm-lock.yaml"),
  ].sort()) {
    digest
      .update(file)
      .update("\0")
      .update(await readFile(file))
      .update("\0");
  }
  return digest.digest("hex");
}

async function readCache(pointer: string, key: string) {
  try {
    const entry = JSON.parse(await readFile(pointer, "utf8")) as CacheEntry;
    if (
      entry?.key === key &&
      /^seed-[\w-]+$/.test(entry.name) &&
      Number.isFinite(entry.generatedAt) &&
      Array.isArray(entry.conversations)
    )
      return entry;
  } catch (error) {
    if (
      !(error instanceof SyntaxError) &&
      (error as NodeJS.ErrnoException).code !== "ENOENT"
    )
      throw error;
  }
}

async function buildCache(
  directory: string,
  pointer: string,
  key: string,
  size: FixtureSize,
) {
  // Git worktrees and Pi session references embed their original locations.
  // Publish a pointer after seeding and keep the complete directory in place.
  const target = await mkdtemp(join(directory, "seed-"));
  try {
    const store = new Store(join(target, "state.sqlite"));
    let seed: Seed;
    try {
      seed = await seedFixtureData(store, target, size);
    } finally {
      store.close();
    }
    const entry = {
      ...seed,
      key,
      name: basename(target),
      generatedAt: Date.now(),
    };
    await atomicWrite(pointer, JSON.stringify(entry));
    return entry;
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}

export async function prepareFixture(
  cacheDirectory: string,
  directory: string,
  size: FixtureSize,
  options: { refresh?: boolean; report?: (message: string) => void } = {},
) {
  const cache = resolve(cacheDirectory, size);
  await mkdir(cache, { recursive: true });
  const key = await fixtureKey(cache);
  const pointer = join(cache, "current.json");
  const database = join(directory, "state.sqlite");
  const label = size === "10k" ? "10,000 Worker fixture" : "fixture";
  const cached = options.refresh ? undefined : await readCache(pointer, key);

  async function open(entry: CacheEntry) {
    const seed = join(cache, entry.name);
    await access(join(seed, "repository", ".git"));
    await copyFile(
      join(seed, "state.sqlite"),
      database,
      constants.COPYFILE_FICLONE,
    );
    const store = new Store(database);
    try {
      const research = store.getResearch(entry.researchId);
      await Promise.all([
        access(join(research.directory, "worktrees")),
        ...store
          .researchSessionPaths(entry.researchId)
          .map((file) => access(file)),
      ]);
      rebaseFixtureClock(store, Date.now() - entry.generatedAt);
      return {
        store,
        researchId: entry.researchId,
        conversations: entry.conversations,
        dashboard: entry.dashboard,
      };
    } catch (error) {
      store.close();
      throw error;
    }
  }

  if (cached) {
    let fixture: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fixture = await open(cached);
    } catch {
      await Promise.all(
        ["", "-wal", "-shm"].map((suffix) =>
          rm(database + suffix, { force: true }),
        ),
      );
      options.report?.("Fixture cache could not be read. Rebuilding it.");
    }
    if (fixture) {
      options.report?.(`Using cached ${label}.`);
      return fixture;
    }
  }
  options.report?.(`Preparing the ${label}…`);
  return open(await buildCache(cache, pointer, key, size));
}
