import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownDocument } from "./MarkdownDocument";

describe("research Markdown rendering", () => {
  it("renders the complete document including YAML, nested sections, tables and code", () => {
    const markup = renderToStaticMarkup(
      <MarkdownDocument
        content={
          '---\ntitle: Research\n---\n# 研究说明\n\n## Long goal\n\nFirst paragraph.\n\nSecond paragraph.\n\n| Name | Value |\n| --- | --- |\n| Loss | 0.1 |\n\n```python\nprint("done")\n```\n\n- [x] measured'
        }
      />,
    );
    expect(markup).toContain("language-yaml");
    expect(markup).toContain("title: Research");
    expect(markup).toContain("<h1>研究说明</h1>");
    expect(markup).toContain("Second paragraph.");
    expect(markup).toContain("<table>");
    expect(markup).toContain("language-python");
    expect(markup).toContain('type="checkbox"');
  });
  it("does not execute HTML or unsafe link schemes in research content", () => {
    const markup = renderToStaticMarkup(
      <MarkdownDocument
        content={"<script>alert(1)</script>\n\n[click](javascript:alert(1))"}
      />,
    );
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain('href="javascript:');
  });
});
