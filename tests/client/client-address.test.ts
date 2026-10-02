import { afterEach, expect, it, vi } from "vitest";
import * as os from "node:os";
import { dashboardUrl, type Connection } from "../../src/client.js";

vi.mock("node:os", async (original) => ({
  ...(await original<typeof os>()),
  networkInterfaces: vi.fn(() => ({ eth0: [{ address: "192.168.1.10" }] })),
}));
afterEach(() => vi.clearAllMocks());
const url = (address: string) =>
  dashboardUrl({ address, token: "secret" } as Connection);

it.each(["127.0.0.1", "127.0.0.2", "[::1]", "192.168.1.10"])(
  "allows this machine's address %s",
  (host) => {
    expect(url(`https://${host}:40233`)).toBe(
      `https://${host}:40233/#token=secret`,
    );
  },
);
it.each([
  "http://127.0.0.1:40233",
  "http://[::1]:40233",
  "http://192.168.1.10:40233",
  "http://192.168.1.11:40233",
  "https://192.168.1.11:40233",
  "https://example.com",
  "https://user:pass@127.0.0.1",
  "https://127.0.0.1/path",
  "https://127.0.0.1/?query=1",
  "https://127.0.0.1/#token=bad",
])("rejects a remote or malformed origin %s", (address) => {
  expect(() => url(address)).toThrow("local HTTPS origin");
});
