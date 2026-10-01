import { useMemo, type ReactNode } from "react";
import { createScanner, SyntaxKind } from "jsonc-parser";
import "./json-code.css";

/** Highlight source tokens without parsing or rewriting the recorded values. */
export function JsonTokens({ text }: { text: string }) {
  const nodes = useMemo(() => {
    const scanner = createScanner(text, true);
    const tokens: { kind: SyntaxKind; start: number; end: number }[] = [];
    for (
      let kind = scanner.scan();
      kind !== SyntaxKind.EOF;
      kind = scanner.scan()
    ) {
      const start = scanner.getTokenOffset();
      tokens.push({ kind, start, end: start + scanner.getTokenLength() });
    }
    const result: ReactNode[] = [];
    let offset = 0;
    tokens.forEach((token, index) => {
      result.push(text.slice(offset, token.start));
      const source = text.slice(token.start, token.end);
      const className =
        token.kind === SyntaxKind.StringLiteral
          ? tokens[index + 1]?.kind === SyntaxKind.ColonToken
            ? "json-key"
            : "json-string"
          : token.kind === SyntaxKind.NumericLiteral
            ? "json-number"
            : [
                  SyntaxKind.TrueKeyword,
                  SyntaxKind.FalseKeyword,
                  SyntaxKind.NullKeyword,
                ].includes(token.kind)
              ? "json-literal"
              : undefined;
      result.push(
        className ? (
          <span className={className} key={token.start}>
            {source}
          </span>
        ) : (
          source
        ),
      );
      offset = token.end;
    });
    result.push(text.slice(offset));
    return result;
  }, [text]);
  return <>{nodes}</>;
}

export function JsonCode({
  text,
  className = "",
}: {
  text: string;
  className?: string;
}) {
  return (
    <pre className={`json-code ${className}`}>
      <code>
        <JsonTokens text={text} />
      </code>
    </pre>
  );
}
