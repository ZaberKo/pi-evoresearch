import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { readFile } from "node:fs/promises";
import selfsigned from "selfsigned";
import type { FrameworkConfig } from "../protocol/index.js";

let generated: Promise<{ cert: string; key: string }> | undefined;

/** The browser dashboard always uses TLS; the Supervisor's loopback API does not. */
export async function dashboardTls(
  configured: FrameworkConfig["dashboard_tls"],
): Promise<{ cert: string | Buffer; key: string | Buffer }> {
  if (configured)
    return {
      cert: await readFile(configured.cert_path),
      key: await readFile(configured.key_path),
    };
  generated ??= (async () => {
    const addresses = new Set(["127.0.0.1", "::1"]);
    for (const records of Object.values(networkInterfaces()))
      for (const record of records ?? [])
        if (isIP(record.address)) addresses.add(record.address);
    const pems = await selfsigned.generate(
      [{ name: "commonName", value: "localhost" }],
      {
        keyType: "ec",
        curve: "P-256",
        algorithm: "sha256",
        extensions: [
          { name: "basicConstraints", cA: false, critical: true },
          { name: "keyUsage", digitalSignature: true, critical: true },
          { name: "extKeyUsage", serverAuth: true },
          {
            name: "subjectAltName",
            altNames: [
              { type: 2, value: "localhost" },
              ...[...addresses].map((ip) => ({ type: 7 as const, ip })),
            ],
          },
        ],
      },
    );
    return { cert: pems.cert, key: pems.private };
  })();
  return generated;
}
