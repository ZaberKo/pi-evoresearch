import {
  Agent,
  request,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

// Node's global HTTP agent may honor --use-env-proxy.
const supervisorAgent = new Agent({ keepAlive: true, timeout: 5000 });

/** Forward authenticated API traffic; stream SSE and logs without buffering. */
export function proxyApi(
  req: IncomingMessage,
  res: ServerResponse,
  address: string,
  token: string,
): Promise<void> {
  const target = new URL(address);
  return new Promise((resolve, reject) => {
    const upstream = request(
      {
        agent: supervisorAgent,
        hostname: target.hostname.replace(/^\[|\]$/g, ""),
        port: target.port,
        path: req.url,
        method: req.method,
        headers: {
          Authorization: "Bearer " + token,
          Origin: target.origin,
          ...(req.headers["content-type"]
            ? { "Content-Type": req.headers["content-type"] }
            : {}),
          ...(req.headers["last-event-id"]
            ? { "Last-Event-ID": req.headers["last-event-id"] }
            : {}),
        },
      },
      (response) => {
        response.on("error", (error) => res.destroy(error));
        // Keep CORS at the frontend boundary; forward only the Supervisor token.
        for (const name of [
          "content-type",
          "cache-control",
          "x-content-type-options",
        ])
          if (response.headers[name])
            res.setHeader(name, response.headers[name]!);
        res.statusCode = response.statusCode ?? 502;
        response.pipe(res);
        resolve();
      },
    );
    res.once("error", () => upstream.destroy());
    res.once("close", () => {
      upstream.destroy();
      resolve();
    });
    req.once("aborted", () => upstream.destroy());
    upstream.once("error", (error) => {
      if (res.headersSent) res.destroy(error);
      else
        reject(
          Object.assign(
            new Error(
              "Cannot reach the research Supervisor: " + error.message,
              {
                cause: error,
              },
            ),
            { code: "bad_gateway" },
          ),
        );
    });
    req.pipe(upstream);
  });
}
