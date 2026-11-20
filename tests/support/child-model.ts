import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import { onTestFinished } from "vitest";

/** Install a test provider through Pi's native extension discovery in detached runs. */
export async function installChildModel(
  agentDir: string,
  provider: Provider,
  builtinAuth = false,
): Promise<void> {
  const server = createServer(async (request, response) => {
    const controller = new AbortController();
    response.on("close", () => controller.abort());
    try {
      let data = "";
      request.setEncoding("utf8");
      for await (const chunk of request) data += chunk;
      const { model, context, apiKey } = JSON.parse(data);
      const result = await provider
        .streamSimple(model, context, { apiKey, signal: controller.signal })
        .result();
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  const extensions = join(agentDir, "extensions");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dispose = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  };
  try {
    await mkdir(extensions, { recursive: true });
    await writeFile(
      join(extensions, "test-model.js"),
      `
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
const id = ${JSON.stringify(provider.id)};
const models = ${JSON.stringify(provider.getModels())};
const url = ${JSON.stringify("http://127.0.0.1:" + address.port)};
function stream(model, context, options) {
  const output = createAssistantMessageEventStream();
  fetch(url, {
    method: "POST",
    body: JSON.stringify({model, context, apiKey: options?.apiKey}),
    signal: options?.signal,
  }).then(async response => {
    if (!response.ok) throw new Error(await response.text());
    output.end(await response.json());
  }).catch(error => {
    output.end({
      ...fauxAssistantMessage("", {
        stopReason: options?.signal?.aborted ? "aborted" : "error",
        errorMessage: error.message,
      }),
      api: model.api, provider: model.provider, model: model.id,
    });
  });
  return output;
}
export default function(pi) {
  pi.registerProvider({
    id, name: id, getModels: () => models,
    auth: ${builtinAuth ? 'builtinProviders().find(provider => provider.id === "openai").auth' : '{apiKey: {name: "Test", resolve: async () => ({auth: {}})}}'},
    stream, streamSimple: stream,
  });
}
`,
    );
    process.env.PI_CODING_AGENT_DIR = agentDir;
    onTestFinished(dispose);
  } catch (error) {
    await dispose();
    throw error;
  }
}
