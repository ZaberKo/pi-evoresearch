import { afterAll, beforeAll } from "vitest";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";

/** Trust self-signed fixture servers only within the calling suite. */
export function useTestHttps() {
  const previous = getGlobalDispatcher();
  const agent = new Agent({ connect: { rejectUnauthorized: false } });
  beforeAll(() => setGlobalDispatcher(agent));
  afterAll(async () => {
    setGlobalDispatcher(previous);
    await agent.close();
  });
}
