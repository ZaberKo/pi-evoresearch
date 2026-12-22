import { cp, mkdir, rm } from "node:fs/promises";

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
