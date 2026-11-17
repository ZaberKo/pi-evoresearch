import { expect, it } from "vitest";
import {
  AssistantMessageComponent,
  UserMessageComponent,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Container, CURSOR_MARKER } from "@earendil-works/pi-tui";
import { PanelViewport, panelStack } from "../../src/ui/viewport.js";

it("does not send native message marks to the terminal during panel scrolling or redraws", () => {
  initTheme("dark", false);
  const user = new UserMessageComponent("User question");
  const assistant = new AssistantMessageComponent(
    fauxAssistantMessage([{ type: "text", text: "Assistant response" }]),
  );
  const content = new Container();
  content.addChild(user);
  content.addChild(assistant);
  const viewport = new PanelViewport(content, () => {});
  for (const width of [80, 40]) {
    for (const height of [4, 20]) {
      for (const position of ["end", "start", "end"] as const) {
        if (position === "end") viewport.scroll.scrollToEnd();
        else viewport.scroll.scrollToStart();
        const body = viewport.render(width, height);
        const frame = panelStack(width, [{ lines: body, height }]);
        expect(frame.join("\n")).not.toContain("\x1b]133;");
        expect(frame).toHaveLength(height);
      }
    }
  }
  // The host's components are untouched; only our panel's final output is filtered.
  expect(user.render(80).join("\n")).toContain("\x1b]133;A\x07");
  expect(assistant.render(80).join("\n")).toContain("\x1b]133;A\x07");
});

it("preserves colors, links, images and the input cursor while removing BEL/ST message marks", () => {
  const link = "\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\";
  const image = "\x1b]1337;File=inline=1:AAAA\x07";
  const visible = "\x1b[32m" + link + CURSOR_MARKER + "\x1b[0m";
  const frame = panelStack(80, [
    {
      lines: [
        "\x1b]133;A\x07" + visible + "\x1b]133;B\x1b\\\x1b]133;C\x07",
        image,
      ],
      height: 2,
    },
  ]);
  expect(frame.join("\n")).not.toContain("\x1b]133;");
  expect(frame[0]).toContain(visible);
  expect(frame[1]).toContain(image);
});

it("keeps the visible row after prepending even if new output arrives or the width changes before drawing", () => {
  let prepended = false;
  const earlier = {
    render: (width: number) => Array(width < 80 ? 4 : 3).fill("Earlier"),
    invalidate() {},
  };
  const current = Array.from({ length: 16 }, (_, index) => "Current " + index);
  const viewport = new PanelViewport(
    {
      render: (width) =>
        prepended
          ? [...earlier.render(width), ...current, "New output"]
          : current,
      invalidate() {},
    },
    () => {},
  );
  viewport.render(80, 5);
  viewport.scroll.scrollTo(0, { disableFollow: true });
  const before = viewport.render(80, 5);

  prepended = true;
  viewport.preserveAfterPrepend([earlier]);
  expect(viewport.render(60, 5)).toEqual(before);
});
