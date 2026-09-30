import type { ServerResponse } from "node:http";
import { readFile, stat, realpath } from "node:fs/promises";
import { resolve, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { fail, inside } from "../util.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Serve dashboard assets and page routes inside the configured web directory. */
export async function serveAsset(
  pathname: string,
  res: ServerResponse,
  webDirectory?: string,
): Promise<void> {
  const root =
    webDirectory ?? fileURLToPath(new URL("../web/", import.meta.url));
  let path = resolve(root, "." + decodeURIComponent(pathname));
  if (!inside(root, path)) fail("Invalid asset path", "forbidden");
  try {
    if ((await stat(path)).isDirectory()) path = join(path, "index.html");
  } catch (error) {
    if (!isMissing(error)) throw error;
    if (extname(path)) fail("Asset not found", "not_found");
    path = join(root, "index.html");
  }
  let actual: string;
  try {
    actual = await realpath(path);
  } catch (error) {
    if (isMissing(error)) fail("Asset not found", "not_found");
    throw error;
  }
  if (!inside(await realpath(root), actual)) fail("Invalid asset", "forbidden");
  const bytes = await readFile(actual);
  res.writeHead(200, {
    "Content-Type": MIME[extname(path)] ?? "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control":
      extname(path) === ".html"
        ? "no-store"
        : "public, max-age=31536000, immutable",
    "Content-Security-Policy":
      "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'",
  });
  res.end(bytes);
}
