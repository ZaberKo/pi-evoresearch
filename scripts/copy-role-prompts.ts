import { cp, mkdir } from "node:fs/promises";

const destination = new URL("../dist/roles/instructions/", import.meta.url);
await mkdir(destination, { recursive: true });
for (const role of ["researcher", "worker", "reviewer", "subagent"]) {
  await cp(
    new URL("../src/roles/instructions/" + role + ".md", import.meta.url),
    new URL(role + ".md", destination),
  );
}
