import { access, cp, mkdir, readdir, rm } from "node:fs/promises";

// tsc does not remove artifacts belonging to deleted source files.
async function removeOrphanedOutput(relative = ""): Promise<void> {
  const directory = new URL("../dist/" + relative, import.meta.url);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = relative + entry.name;
    const output = new URL(entry.name, directory);
    if (path === "web") continue;
    if (path === "dev") {
      await rm(output, { recursive: true, force: true });
      continue;
    }
    if (entry.isDirectory()) {
      await removeOrphanedOutput(path + "/");
      if (!(await readdir(output)).length)
        await rm(output, { recursive: true });
      continue;
    }
    const source = path.replace(/\.(?:js(?:\.map)?|d\.ts)$/, ".ts");
    try {
      await access(new URL("../src/" + source, import.meta.url));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await rm(output);
    }
  }
}
await removeOrphanedOutput();

for (const directory of ["instructions", "agents"]) {
  const destination = new URL(
    "../dist/roles/" + directory + "/",
    import.meta.url,
  );
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  await cp(
    new URL("../src/roles/" + directory + "/", import.meta.url),
    destination,
    { recursive: true },
  );
}
