import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DashboardConfig } from "../protocol/index.js";

/** Optional native browser login adds a gate before the per-server token check. */
export function browserAuthentication(config: DashboardConfig["basic_auth"]) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const expected = config
    ? digest(config.username + ":" + config.password)
    : null;
  return {
    enabled: Boolean(config),
    requireBasic(req: IncomingMessage, res: ServerResponse): boolean {
      if (!expected) return true;
      const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(
        req.headers.authorization ?? "",
      );
      if (match) {
        const value = Buffer.from(match[1]!, "base64").toString("utf8");
        if (timingSafeEqual(digest(value), expected)) return true;
      }
      res.writeHead(401, {
        "WWW-Authenticate": 'Basic realm="evoresearch", charset="UTF-8"',
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify({ error: "Authentication required" }));
      return false;
    },
  };
}
