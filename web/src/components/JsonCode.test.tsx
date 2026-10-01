import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { JsonCode } from "./JsonCode";
import { MarkdownDocument } from "./MarkdownDocument";

it("preserves JSON spelling, whitespace and escaping while distinguishing keys and values", () => {
  const text =
    '{\n  "key": "colon: value", "number": 1.2300e+04, "flag": false, "empty": null,\n  "escaped": "a\\\"b"\n}';
  const markup = renderToStaticMarkup(<JsonCode text={text} />);
  expect(markup).toContain('class="json-key"');
  expect(markup).toContain('class="json-string"');
  expect(markup).toContain('<span class="json-number">1.2300e+04</span>');
  expect(markup).toContain('<span class="json-literal">false</span>');
  expect(markup.replace(/<span[^>]*>|<\/span>/g, "")).toBe(
    renderToStaticMarkup(
      <pre className="json-code ">
        <code>{text}</code>
      </pre>,
    ),
  );
});

it("renders unsafe strings and incomplete JSON as text", () => {
  const markup = renderToStaticMarkup(
    <JsonCode text={'{"value": "<script>alert(1)</script>", "partial": '} />,
  );
  expect(markup).not.toContain("<script>");
  expect(markup).toContain("&lt;script&gt;");
  expect(markup).toContain("partial");
});

describe("Markdown JSON highlighting", () => {
  const content = '```json\n{"key": true}\n```';
  it("is disabled by default for conversation documents", () => {
    expect(
      renderToStaticMarkup(<MarkdownDocument content={content} />),
    ).not.toContain("json-key");
  });
  it("can be enabled explicitly for non-conversation documents", () => {
    expect(
      renderToStaticMarkup(
        <MarkdownDocument content={content} highlightJson />,
      ),
    ).toContain('class="json-key"');
  });
});
