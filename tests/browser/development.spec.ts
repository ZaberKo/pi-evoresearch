import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { existsSync } from "node:fs";

test("one-command development handles an occupied port, browser authentication and shutdown", async ({
  browser,
}) => {
  // If another application already owns 5173, leave it alone; otherwise occupy it.
  const occupied = createServer();
  await new Promise<void>((done, reject) => {
    occupied.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") done();
      else reject(error);
    });
    occupied.listen(5173, "127.0.0.1", done);
  });
  const child = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), resolve("web/dev.ts")],
    { cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  let startupError: Error | undefined;
  child.once("error", (error) => {
    startupError = error;
  });
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    output += chunk.toString();
  });
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  try {
    await expect
      .poll(
        () => {
          if (startupError) throw startupError;
          return /https:\/\/127\.0\.0\.1:\d+\/#token=[a-z0-9]+/.test(output);
        },
        { timeout: 15000 },
      )
      .toBe(true);
    const link = output.match(
      /https:\/\/127\.0\.0\.1:\d+\/#token=[a-z0-9]+/,
    )![0];
    const origin = new URL(link).origin;
    let fixtureDirectory = "";
    let backendAddress = "";
    expect(new URL(link).port).not.toBe("5173");
    for (const hostname of ["127.0.0.1", "localhost"]) {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        let hmrConnected = false;
        page.on("websocket", (socket) =>
          socket.on("framereceived", ({ payload }) => {
            if (String(payload).includes('"type":"connected"'))
              hmrConnected = true;
          }),
        );
        const url = new URL(link);
        url.hostname = hostname;
        await page.goto(url.href);
        await expect(
          page.getByText("Connected", { exact: true }),
        ).toBeVisible();
        expect(new URL(page.url()).hash).toBe("");
        await page.getByRole("link", { name: /Results/ }).click();
        await page
          .locator(".frontier-plot")
          .getByRole("button")
          .first()
          .click();
        await expect(
          page.getByRole("region", { name: "Candidate summary" }),
        ).toBeVisible();
        await page
          .getByRole("button", { name: "Close candidate summary" })
          .click();
        await expect(
          page.getByRole("region", { name: "Candidate summary" }),
        ).toHaveCount(0);
        await expect.poll(() => hmrConnected).toBe(true);
        const headers = { Authorization: "Bearer " + url.hash.slice(7) };
        const snapshot = await (
          await context.request.get(url.origin + "/api/snapshot", { headers })
        ).json();
        fixtureDirectory = snapshot.research.directory;
        backendAddress = snapshot.research.supervisor_url;
        expect(existsSync(fixtureDirectory)).toBe(true);
        expect(
          await page.evaluate(
            async () =>
              (
                await fetch("/api/commands", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization:
                      "Bearer " +
                      sessionStorage.getItem("evoresearch.dashboard-token"),
                  },
                  body: JSON.stringify({
                    command: "pause",
                    request_id: crypto.randomUUID(),
                  }),
                })
              ).status,
          ),
        ).toBe(200);
        const foreign = await context.request.post(
          url.origin + "/api/commands",
          {
            headers: { ...headers, Origin: "https://untrusted.example" },
            data: { command: "resume", request_id: "foreign-origin" },
          },
        );
        expect(foreign.status()).toBe(403);
      } finally {
        await context.close();
      }
    }
    child.kill("SIGTERM");
    await expect.poll(() => child.exitCode, { timeout: 5000 }).toBe(0);
    await expect(fetch(origin)).rejects.toThrow();
    await expect(fetch(backendAddress)).rejects.toThrow();
    expect(existsSync(fixtureDirectory)).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(timeout);
    }
    if (occupied.listening)
      await new Promise<void>((done) => occupied.close(() => done()));
  }
});
