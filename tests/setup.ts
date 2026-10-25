import * as coding from "@earendil-works/pi-coding-agent";
import * as core from "@earendil-works/pi-agent-core";
import * as ai from "@earendil-works/pi-ai/compat";
import * as models from "@earendil-works/pi-ai/models";
import * as oauth from "@earendil-works/pi-ai/oauth";
import * as providers from "@earendil-works/pi-ai/providers/all";
import * as tui from "@earendil-works/pi-tui";
import * as typebox from "typebox";
import * as compile from "typebox/compile";
import * as value from "typebox/value";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { setHostModules } from "../src/pi/host-modules.js";
import { Agent, setGlobalDispatcher } from "undici";

// Browser dashboard fixtures use ephemeral self-signed certificates.
setGlobalDispatcher(new Agent({ connect: { rejectUnauthorized: false } }));

// Unit tests provide their SDK through explicit development dependencies.
const modules: Record<string, unknown> = {
  "@earendil-works/pi-coding-agent": coding,
  "@earendil-works/pi-agent-core": core,
  "@earendil-works/pi-ai": ai,
  "@earendil-works/pi-ai/compat": ai,
  "@earendil-works/pi-ai/models": models,
  "@earendil-works/pi-ai/oauth": oauth,
  "@earendil-works/pi-ai/providers/all": providers,
  "@earendil-works/pi-tui": tui,
  typebox,
  "typebox/compile": compile,
  "typebox/value": value,
};
const resolver = createJiti(import.meta.url);
const aliases = Object.fromEntries(
  Object.keys(modules).map((name) => [
    name,
    fileURLToPath(resolver.esmResolve(name)),
  ]),
);
setHostModules({ modules, aliases });
