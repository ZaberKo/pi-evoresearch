import { open } from "node:fs/promises";
import { join } from "node:path";
import { executeCommand } from "./resources/commands.js";
import { fail } from "./util.js";

export function lfsOid(text: string): string | undefined {
  return /^version https:\/\/git-lfs.github.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize \d+\r?\n?$/.exec(
    text,
  )?.[1];
}

/** Read only locally archived objects; viewing an artifact must never fetch it. */
export async function localLfsTail(
  repo: string,
  oid: string,
  limit: number,
): Promise<{ tail: Buffer; size: number }> {
  const { stdout: environment } = await executeCommand("git", ["lfs", "env"], {
    cwd: repo,
  });
  const media = /^LocalMediaDir=(.*)$/m
    .exec(environment)?.[1]
    ?.replace(/\r$/, "");
  if (!media) fail("Git LFS did not report its local object directory");
  const file = await open(
    join(media, oid.slice(0, 2), oid.slice(2, 4), oid),
    "r",
  );
  try {
    const size = (await file.stat()).size;
    const tail = Buffer.alloc(Math.min(size, limit));
    let offset = 0;
    while (offset < tail.length) {
      const { bytesRead } = await file.read(
        tail,
        offset,
        tail.length - offset,
        size - tail.length + offset,
      );
      if (!bytesRead) fail("Local archived content is incomplete");
      offset += bytesRead;
    }
    return { tail, size };
  } finally {
    await file.close();
  }
}
