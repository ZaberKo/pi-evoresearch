import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkFrontmatter from "remark-frontmatter";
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
export function MarkdownDocument({ content }: { content: string }) {
  return (
    <article className="markdown-document">
      <Markdown
        remarkPlugins={[remarkGfm, remarkFrontmatter, renderFrontmatter]}
      >
        {content}
      </Markdown>
    </article>
  );
}
