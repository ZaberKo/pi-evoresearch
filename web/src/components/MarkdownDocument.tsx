import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkFrontmatter from "remark-frontmatter";
import { JsonTokens } from "./JsonCode";
import "./markdown.css";

/** Show YAML verbatim as a code block; rendering never supplies runtime fields. */
function renderFrontmatter() {
  return (tree: {
    children: { type: string; value?: string; lang?: string }[];
  }) => {
    for (const node of tree.children) {
      if (node.type === "yaml") {
        node.type = "code";
        node.lang = "yaml";
      }
    }
  };
}
export function MarkdownDocument({
  content,
  highlightJson = false,
}: {
  content: string;
  highlightJson?: boolean;
}) {
  return (
    <article className="markdown-document">
      <Markdown
        remarkPlugins={[remarkGfm, remarkFrontmatter, renderFrontmatter]}
        components={
          highlightJson
            ? {
                code: ({ className, children }) => (
                  <code className={className}>
                    {className === "language-json" ||
                    className === "language-jsonc" ? (
                      <JsonTokens text={String(children)} />
                    ) : (
                      children
                    )}
                  </code>
                ),
              }
            : undefined
        }
      >
        {content}
      </Markdown>
    </article>
  );
}
