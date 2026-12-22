import { expect, it } from "vitest";
import { parsePreview } from "../../src/dev/preview-options.js";

const server = "https://127.0.0.1:40233";

it.each(["dashboard", "tui"])(
  "%s defaults to running fixtures even when a server is configured",
  (ui) => {
    const defaults = {
      ui,
      size: "standard",
      status: "running",
      refreshCache: false,
    };
    expect(parsePreview(ui, [], server)).toEqual(defaults);
    expect(parsePreview(ui, ["fixtures"])).toEqual(defaults);
    expect(parsePreview(ui, ["paused"])).toEqual({
      ...defaults,
      status: "paused",
    });
    expect(parsePreview(ui, ["--refresh-cache"])).toEqual({
      ...defaults,
      refreshCache: true,
    });
    expect(
      parsePreview(ui, ["fixtures-10k", "stopped", "--refresh-cache"]),
    ).toEqual({
      ui,
      size: "10k",
      status: "stopped",
      refreshCache: true,
    });
  },
);

it("connects only the Dashboard to an explicit live server", () => {
  expect(parsePreview("dashboard", ["live"], server + "/")).toEqual({
    ui: "live",
    target: server,
  });
  expect(() => parsePreview("tui", ["live"], server)).toThrow();
  for (const arg of ["--refresh-cache", "paused", "fixtures-10k"])
    expect(() => parsePreview("dashboard", ["live", arg], server)).toThrow();
});

it.each([
  undefined,
  "",
  "not a URL",
  "http://127.0.0.1:4317",
  server + "/api",
  server + "/#token=secret",
  "https://demo:secret@localhost",
])("rejects missing or invalid live addresses", (url) => {
  expect(() => parsePreview("dashboard", ["live"], url)).toThrow(
    "EVORESEARCH_SERVER",
  );
});

it.each([
  ["fixtures", "fixtures-10k"],
  ["paused", "stopped"],
  ["--light"],
  ["--10k"],
])("rejects invalid fixture arguments", (...args) => {
  expect(() => parsePreview("dashboard", args)).toThrow();
});
