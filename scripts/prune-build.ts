import { access, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

// Each package runs this from its own directory after compilation.
const runtime = process.argv.includes("--runtime");
await access("src");

// tsc does not remove artifacts belonging to deleted source files.
async function removeOrphanedOutput(relative = ""): Promise<void> {
  const directory = join("dist", relative);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(relative, entry.name);
    const output = join(directory, entry.name);
    if (runtime && path === "web") continue;
    if (runtime && path === "dev") {
      await rm(output, { recursive: true, force: true });
      continue;
    }
    if (entry.isDirectory()) {
      await removeOrphanedOutput(path);
      if (!(await readdir(output)).length)
        await rm(output, { recursive: true });
      continue;
    }
    const source = path.replace(/\.(?:js(?:\.map)?|d\.ts)$/, ".ts");
    try {
      await access(join("src", source));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await rm(output);
    }
  }
}
await removeOrphanedOutput();
