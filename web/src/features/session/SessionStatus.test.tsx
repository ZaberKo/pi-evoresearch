import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionStatus } from "./SessionStatus";
import { conversationItems } from "./session-content";

it("distinguishes live estimated speed from API-backed context and completed speed", () => {
  const display = {
    model: "zai/glm",
    model_name: "GLM",
    thinking_level: "max",
    context_usage: { tokens: 12000, contextWindow: 1000000, percent: 1.2 },
    response_speed: {
      tokens_per_second: 42.34,
      estimated: true,
      streaming: true,
    },
  };
  const html = renderToStaticMarkup(
    <SessionStatus display={display} model={null} />,
  );
  expect(html).not.toContain("session-status-state");
  expect(html).not.toContain("≈");
  expect(html).toContain("TPS: 42.3 tok/s");
  expect(html).toContain("Context 12.0k/1.0M");
  expect(html).not.toContain("Context ≈");
  display.response_speed = {
    tokens_per_second: 50,
    estimated: false,
    streaming: false,
  };
  expect(
    renderToStaticMarkup(<SessionStatus display={display} model={null} />),
  ).toContain("TPS: 50.0 tok/s");
});
it("does not render display metadata or response timings as conversation messages", () => {
  expect(
    conversationItems([
      { type: "custom", customType: "evoresearch.session_display", data: {} },
      {
        type: "custom",
        customType: "evoresearch.response_timing",
        data: { duration_ms: 2000 },
      },
    ]),
  ).toEqual([]);
});

it("shows only the transient compaction activity in the usage bar", () => {
  expect(
    renderToStaticMarkup(
      <SessionStatus display={null} model={null} compacting />,
    ),
  ).toContain("Compacting…");
});
