import {
  Bell,
  Bot,
  CircleAlert,
  FileStack,
  Image as ImageIcon,
  Sparkles,
  SquareTerminal,
  User,
  type LucideIcon,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { MarkdownDocument } from "@/components/MarkdownDocument";
import { DisclosureSummary } from "@/components/ui";
import {
  conversationItems,
  toolInputPreview,
  type ContentBlock,
  type ToolItem,
} from "./session-content";

const ConversationMarkdown = memo(MarkdownDocument);

const roleIcons: Record<string, LucideIcon> = {
  user: User,
  assistant: Bot,
  notification: Bell,
  summary: FileStack,
  error: CircleAlert,
};

function Blocks({
  blocks,
  literal = false,
  plain = false,
}: {
  blocks: ContentBlock[];
  literal?: boolean;
  plain?: boolean;
}) {
  return (
    <>
      {blocks.map((block, index) => {
        if (block.type === "text")
          return plain ? (
            <div className="session-user-text" key={index}>
              {block.text}
            </div>
          ) : literal ? (
            <pre key={index}>{block.text}</pre>
          ) : (
            <ConversationMarkdown key={index} content={block.text} />
          );
        if (block.type === "thinking")
          return (
            <details className="session-thinking disclosure" key={index}>
              <DisclosureSummary>
                <Sparkles aria-hidden />
                Thinking
              </DisclosureSummary>
              <ConversationMarkdown content={block.text} />
            </details>
          );
        if (block.type === "image")
          return (
            <details className="session-attachment disclosure" key={index}>
              <DisclosureSummary>
                <ImageIcon aria-hidden />
                Image attachment · {block.mimeType}
              </DisclosureSummary>
              {block.source ? (
                <img
                  src={block.source}
                  alt="Recorded session attachment"
                  loading="lazy"
                />
              ) : (
                <p className="muted">
                  Image preview unavailable in this record.
                </p>
              )}
            </details>
          );
        return (
          <details className="disclosure" key={index}>
            <DisclosureSummary>Recorded content</DisclosureSummary>
            <pre>{JSON.stringify(block.value, null, 2)}</pre>
          </details>
        );
      })}
    </>
  );
}

function ToolCard({ tool }: { tool: ToolItem }) {
  const [opened, setOpened] = useState(false);
  const status = tool.result
    ? tool.result.isError
      ? "error"
      : "returned"
    : "unrecorded";
  return (
    <article className={`session-tool ${status}`}>
      <details
        onToggle={(event) => {
          if (event.currentTarget.open) setOpened(true);
        }}
      >
        <summary className="session-tool-heading">
          <SquareTerminal aria-hidden className="session-tool-icon" />
          <span className="session-tool-name">{tool.name}</span>
          <span className="session-tool-preview">
            {tool.hasCall
              ? toolInputPreview(tool.input)
              : "Call is outside the loaded messages"}
          </span>
          <span className="session-tool-status">
            {status === "error"
              ? "Error"
              : status === "returned"
                ? "Returned"
                : "No recorded result"}
          </span>
        </summary>
        {opened && <ToolDetails tool={tool} />}
      </details>
    </article>
  );
}

export function ToolDetails({ tool }: { tool: ToolItem }) {
  return (
    <div className="session-tool-body">
      {tool.callId && (
        <p className="muted session-call-id">Call ID · {tool.callId}</p>
      )}
      {tool.hasCall && (
        <section aria-label="Tool input">
          <h4>Input</h4>
          <pre>
            {tool.input === undefined
              ? "No arguments recorded."
              : JSON.stringify(tool.input, null, 2)}
          </pre>
        </section>
      )}
      <section aria-label="Tool output">
        <h4>Output</h4>
        {tool.result ? (
          tool.result.blocks.length ? (
            <Blocks blocks={tool.result.blocks} literal />
          ) : (
            <p className="muted">No output content.</p>
          )
        ) : (
          <p className="muted">
            No result in these recorded messages. This alone does not mean the
            tool is still running.
          </p>
        )}
      </section>
      {tool.result?.details != null && (
        <details className="disclosure">
          <DisclosureSummary>Structured result details</DisclosureSummary>
          <pre>{JSON.stringify(tool.result.details, null, 2)}</pre>
        </details>
      )}
      {tool.result?.nestedCalls && (
        <section
          aria-label="Nested tool calls"
          className="session-nested-tools"
        >
          <h4>Nested calls · {tool.result.nestedCalls.calls.length}</h4>
          {tool.result.nestedCalls.calls.map((call) => (
            <details className="disclosure" key={call.id}>
              <DisclosureSummary>
                {call.name} · {call.status}
              </DisclosureSummary>
              {call.arguments !== undefined && (
                <pre>{JSON.stringify(call.arguments, null, 2)}</pre>
              )}
              {call.argumentsBytes !== undefined && (
                <p className="muted">
                  Arguments omitted ({call.argumentsBytes} bytes)
                </p>
              )}
              {call.error && <pre>{call.error}</pre>}
            </details>
          ))}
          {!tool.result.nestedCalls.complete && (
            <p className="muted">Nested call record is incomplete.</p>
          )}
        </section>
      )}
    </div>
  );
}

export const Conversation = memo(function Conversation({
  entries,
}: {
  entries: unknown[];
}) {
  const items = useMemo(() => conversationItems(entries), [entries]);
  return (
    <>
      {items.map((item) => {
        if (item.kind === "tool") return <ToolCard key={item.id} tool={item} />;
        const Icon = roleIcons[item.role];
        return (
          <article className={`session-entry ${item.role}`} key={item.id}>
            <p className="eyebrow">
              {Icon && <Icon aria-hidden />}
              {item.label}
            </p>
            <Blocks
              blocks={item.blocks}
              plain={item.role === "user" || item.role === "notification"}
            />
          </article>
        );
      })}
    </>
  );
});
