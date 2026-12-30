import type { CSSProperties } from "react";

import { panic } from "better-result";

import { cn } from "@stll/ui/utils";

import { CopyControl } from "@/components/copy-control";

type TokenKind =
  | "boolean"
  | "comment"
  | "function"
  | "keyword"
  | "number"
  | "operator"
  | "plain"
  | "property"
  | "punctuation"
  | "string";

type Token = {
  content: string;
  kind: TokenKind;
};

const PLAIN_STYLE: CSSProperties = {
  backgroundColor: "transparent",
  color: "var(--color-foreground)",
};

const TOKEN_STYLES: Record<TokenKind, CSSProperties> = {
  boolean: { color: "var(--color-warning)" },
  comment: { color: "var(--color-muted-foreground)", fontStyle: "italic" },
  function: { color: "var(--color-primary)" },
  keyword: { color: "var(--color-destructive)" },
  number: { color: "var(--color-warning)" },
  operator: { color: "var(--color-destructive)" },
  plain: {},
  property: { color: "var(--color-success)" },
  punctuation: { color: "var(--color-foreground-muted)" },
  string: { color: "var(--color-info)" },
};

const TS_KEYWORDS: ReadonlySet<string> = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "never",
  "new",
  "of",
  "readonly",
  "return",
  "satisfies",
  "switch",
  "throw",
  "try",
  "type",
  "typeof",
  "unknown",
  "var",
  "void",
  "while",
]);

const TS_BOOLEANS: ReadonlySet<string> = new Set([
  "false",
  "null",
  "true",
  "undefined",
]);

const JSON_TOKEN =
  /"(?:\\[\s\S]|[^"\\])*\\?(?:"|$)|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:true|false|null)\b|[{}[\]:,]/gu;

const TS_TOKEN =
  /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[^\n]|[^"\\\n])*\\?(?:"|(?=\n)|$)|'(?:\\[^\n]|[^'\\\n])*\\?(?:'|(?=\n)|$)|`(?:\\[\s\S]|[^`\\])*\\?(?:`|$)|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_$][\w$]*\b|[{}[\]():;,.]|[=<>!+\-*/%&|^~?]+/gu;

const classifyJsonToken = (
  value: string,
  source: string,
  end: number,
): TokenKind => {
  if (value.startsWith('"')) {
    let cursor = end;
    while (cursor < source.length && /\s/u.test(source[cursor] ?? "")) {
      cursor += 1;
    }
    return source[cursor] === ":" ? "property" : "string";
  }
  if (value === "true" || value === "false" || value === "null") {
    return "boolean";
  }
  if (/^[{}[\]:,]$/u.test(value)) {
    return "punctuation";
  }
  return "number";
};

const classifyTsToken = (
  value: string,
  source: string,
  end: number,
): TokenKind => {
  if (value.startsWith("//") || value.startsWith("/*")) {
    return "comment";
  }
  if (value.startsWith('"') || value.startsWith("'") || value.startsWith("`")) {
    return "string";
  }
  if (/^\d/u.test(value)) {
    return "number";
  }
  if (/^[{}[\]():;,.]$/u.test(value)) {
    return "punctuation";
  }
  if (/^[=<>!+\-*/%&|^~?]+$/u.test(value)) {
    return "operator";
  }
  if (TS_KEYWORDS.has(value)) {
    return "keyword";
  }
  if (TS_BOOLEANS.has(value)) {
    return "boolean";
  }
  return source[end] === "(" ? "function" : "plain";
};

const splitTokensIntoLines = (tokens: Token[]): Token[][] => {
  const lines: Token[][] = [[]];
  for (const token of tokens) {
    const parts = token.content.split("\n");
    for (let index = 0; index < parts.length; index += 1) {
      if (index > 0) {
        lines.push([]);
      }
      const part = parts[index] ?? "";
      if (part.length > 0) {
        lines.at(-1)?.push({ content: part, kind: token.kind });
      }
    }
  }
  return lines;
};

const tokenize = (
  code: string,
  language: "json" | "text" | "typescript",
): Token[][] => {
  if (language === "text") {
    return code
      .split("\n")
      .map((line) =>
        line.length > 0 ? [{ content: line, kind: "plain" }] : [],
      );
  }
  const pattern = language === "json" ? JSON_TOKEN : TS_TOKEN;
  const classify = language === "json" ? classifyJsonToken : classifyTsToken;
  pattern.lastIndex = 0;
  const tokens: Token[] = [];
  let cursor = 0;
  for (const match of code.matchAll(pattern)) {
    const start = match.index;
    if (start > cursor) {
      tokens.push({ content: code.slice(cursor, start), kind: "plain" });
    }
    const value = match[0];
    const end = start + value.length;
    tokens.push({ content: value, kind: classify(value, code, end) });
    cursor = end;
  }
  if (cursor < code.length) {
    tokens.push({ content: code.slice(cursor), kind: "plain" });
  }
  return splitTokensIntoLines(tokens);
};

/**
 * `call` is what the agent sent (foreground); `result` is what came
 * back, rendered muted below it. No card chrome: the block sits flush
 * under the tool row, and `label` names it for assistive tech only.
 */
export type ToolCallCodeTone = "call" | "result";

const getToneClassName = (tone: ToolCallCodeTone): string | undefined => {
  switch (tone) {
    case "call":
      return undefined;
    case "result":
      return "opacity-60";
    default:
      tone satisfies never;
      return panic("Unhandled tool call code tone");
  }
};

export const ToolCallCodeBlock = ({
  code,
  label,
  language,
  lineNumbers,
  tone,
}: {
  code: string;
  label: string;
  language: "json" | "text" | "typescript";
  lineNumbers?: boolean;
  tone: ToolCallCodeTone;
}) => {
  const shouldShowLineNumbers = lineNumbers ?? false;
  const tokens = tokenize(code, language);
  const keyedLines = addStableKeys(tokens);

  return (
    <section aria-label={label} className="group/code relative" dir="ltr">
      <div
        className="absolute end-1 top-1 opacity-0 transition-opacity duration-150 group-hover/code:opacity-100 focus-within:opacity-100 motion-reduce:transition-none pointer-coarse:opacity-100"
        data-chat-copy-exclude
      >
        <CopyControl iconOnly size="icon-xs" text={code} variant="muted" />
      </div>
      <pre
        className={cn(
          "max-h-96 overflow-auto py-1 pe-8 font-mono text-xs leading-5",
          getToneClassName(tone),
        )}
        style={PLAIN_STYLE}
      >
        {keyedLines.map(({ key, lineNumber, tokens: lineTokens }) => (
          <span className="block min-h-5" key={key}>
            {shouldShowLineNumbers && (
              <span
                className="text-foreground-ghost me-4 inline-block w-5 text-end tabular-nums select-none"
                data-chat-copy-exclude
              >
                {lineNumber}
              </span>
            )}
            {lineTokens.length > 0
              ? lineTokens.map(({ key: tokenKey, token }) => (
                  <span key={tokenKey} style={TOKEN_STYLES[token.kind]}>
                    {token.content}
                  </span>
                ))
              : !shouldShowLineNumbers && "\n"}
          </span>
        ))}
      </pre>
    </section>
  );
};

const addStableKeys = (lines: Token[][]) => {
  const lineOccurrences = new Map<string, number>();
  let lineNumber = 0;

  return lines.map((line) => {
    lineNumber += 1;
    const lineSignature = line.map(getTokenSignature).join("|");
    const lineOccurrence = lineOccurrences.get(lineSignature) ?? 0;
    lineOccurrences.set(lineSignature, lineOccurrence + 1);
    const tokenOccurrences = new Map<string, number>();
    const keyedTokens = line.map((token) => {
      const signature = getTokenSignature(token);
      const occurrence = tokenOccurrences.get(signature) ?? 0;
      tokenOccurrences.set(signature, occurrence + 1);

      return { key: `${signature}:${occurrence}`, token };
    });

    return {
      key: `${lineSignature}:${lineOccurrence}`,
      line,
      lineNumber,
      tokens: keyedTokens,
    };
  });
};

const getTokenSignature = ({ content, kind }: Token): string =>
  `${kind}:${content}`;
