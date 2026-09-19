import { cp, mkdir, rm } from "node:fs/promises";

// tsc does not remove artifacts belonging to deleted source files.
for (const name of ["cli.js", "cli.js.map", "cli.d.ts"])
  await rm(new URL("../dist/" + name, import.meta.url), { force: true });

for (const directory of ["instructions", "templates", "agents"]) {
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
