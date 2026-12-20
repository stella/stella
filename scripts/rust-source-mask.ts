/**
 * Lexical Rust masking shared by source scanners: comments and literals are
 * blanked to spaces so offsets still index the original text, and test items
 * are located by their cfg(test), test or tokio::test attributes. It imports
 * no packages, so a CI job with only Bun can run it.
 */

import { sourceLineNumber } from "./source-line-number.ts";

export type Span = { start: number; end: number };

const quotedEnd = (source: string, start: number): number => {
  let cursor = start + 1;
  while (cursor < source.length) {
    if (source[cursor] === "\\") {
      cursor += 2;
      continue;
    }
    if (source[cursor] === '"') {
      return cursor + 1;
    }
    cursor += 1;
  }
  return source.length;
};

const blockCommentEnd = (source: string, start: number): number => {
  let depth = 1;
  let cursor = start + 2;
  while (cursor < source.length && depth > 0) {
    const pair = source.slice(cursor, cursor + 2);
    if (pair === "/*") {
      depth += 1;
      cursor += 2;
    } else if (pair === "*/") {
      depth -= 1;
      cursor += 2;
    } else {
      cursor += 1;
    }
  }
  return cursor;
};

const literalEnd = (source: string, start: number): number | undefined => {
  const char = source[start];
  if (char === '"') {
    return quotedEnd(source, start);
  }
  if (char === "'") {
    const character =
      /^'(?:\\(?:u\{[\da-fA-F_]+\}|x[\da-fA-F]{2}|[^\r\n])|[^'\\\r\n])'/u.exec(
        source.slice(start),
      );
    return character ? start + character[0].length : undefined;
  }
  if (char !== "r" && char !== "b" && char !== "c") {
    return undefined;
  }
  const raw = /^(?:br|cr|r)#*"/u.exec(source.slice(start));
  if (!raw) {
    return undefined;
  }
  const delimiter = `"${raw[0].slice(raw[0].indexOf("r") + 1, -1)}`;
  const end = source.indexOf(delimiter, start + raw[0].length);
  return end === -1 ? source.length : end + delimiter.length;
};

export const maskRust = (source: string) => {
  const characters = source.split("");
  const escapedLines = new Set<number>();
  const literals: Span[] = [];
  let line = 1;
  let cursor = 0;
  while (cursor < source.length) {
    const pair = source.slice(cursor, cursor + 2);
    let end: number | undefined;
    if (pair === "//") {
      const newline = source.indexOf("\n", cursor);
      end = newline === -1 ? source.length : newline;
      if (/^\/\/\s*kit-allow:\s*\S/u.test(source.slice(cursor, end))) {
        escapedLines.add(line);
      }
    } else if (pair === "/*") {
      end = blockCommentEnd(source, cursor);
    } else {
      end = literalEnd(source, cursor);
      if (end !== undefined) {
        literals.push({ start: cursor, end });
      }
    }
    if (end === undefined) {
      if (source[cursor] === "\n") {
        line += 1;
      }
      cursor += 1;
      continue;
    }
    while (cursor < end) {
      if (source[cursor] === "\n") {
        line += 1;
      } else if (source[cursor] !== "\r") {
        characters[cursor] = " ";
      }
      cursor += 1;
    }
  }
  return { code: characters.join(""), escapedLines, literals };
};

export const closingBraces = (code: string): Map<number, number> => {
  const stack: number[] = [];
  const pairs = new Map<number, number>();
  for (let cursor = 0; cursor < code.length; cursor += 1) {
    if (code[cursor] === "{") {
      stack.push(cursor);
    } else if (code[cursor] === "}") {
      const open = stack.pop();
      if (open !== undefined) {
        pairs.set(open, cursor);
      }
    }
  }
  return pairs;
};

type CfgPredicate =
  | { type: "option"; name: string }
  | { type: "list"; name: string; args: readonly CfgPredicate[] };

type ParsedCfgPredicate = { predicate: CfgPredicate; end: number };

const CFG_NAME = /^\s*([A-Za-z_]\w*)\s*/u;
const CFG_LIST_CLOSE = /^\s*\)/u;
const CFG_SEPARATOR = /^\s*,/u;
const CFG_VALUE = /^=\s*/u;

/** A cfg predicate in masked code, where a `key = "value"` literal is blank. */
const parseCfgPredicate = (
  text: string,
  start: number,
): ParsedCfgPredicate | undefined => {
  const name = CFG_NAME.exec(text.slice(start));
  const identifier = name?.[1];
  if (name === null || identifier === undefined) {
    return undefined;
  }
  let cursor = start + name[0].length;
  if (text[cursor] !== "(") {
    const value = CFG_VALUE.exec(text.slice(cursor));
    return {
      predicate: { type: "option", name: identifier },
      end: cursor + (value?.[0].length ?? 0),
    };
  }
  cursor += 1;
  const args: CfgPredicate[] = [];
  for (;;) {
    const close = CFG_LIST_CLOSE.exec(text.slice(cursor));
    if (close !== null) {
      return {
        predicate: { type: "list", name: identifier, args },
        end: cursor + close[0].length,
      };
    }
    const argument = parseCfgPredicate(text, cursor);
    if (argument === undefined) {
      return undefined;
    }
    args.push(argument.predicate);
    cursor = argument.end;
    const separator = CFG_SEPARATOR.exec(text.slice(cursor));
    if (separator !== null) {
      cursor += separator[0].length;
    } else if (CFG_LIST_CLOSE.exec(text.slice(cursor)) === null) {
      return undefined;
    }
  }
};

/** Whether a cfg predicate holds only when `test` does. */
const onlyUnderTest = (predicate: CfgPredicate): boolean => {
  if (predicate.type === "option") {
    return predicate.name === "test";
  }
  if (predicate.name === "all") {
    return predicate.args.some(onlyUnderTest);
  }
  if (predicate.name === "any") {
    return predicate.args.length > 0 && predicate.args.every(onlyUnderTest);
  }
  return false;
};

const TEST_ATTRIBUTE_PATH = /^\s*(?:tokio\s*::\s*)?test\b/u;

/** `test` or `tokio::test`, bare or with arguments. */
const isTestAttribute = (content: string) => {
  const attributePath = TEST_ATTRIBUTE_PATH.exec(content);
  if (attributePath === null) {
    return false;
  }
  const rest = content.slice(attributePath[0].length).trim();
  return rest === "" || (rest.startsWith("(") && rest.endsWith(")"));
};

/**
 * Whether an attribute's content keeps its item out of non-test builds: a
 * test attribute, or a cfg whose predicate implies `test` (`cfg(test)`,
 * `cfg(all(test, unix))`; not `cfg(any(test, unix))`).
 */
const isTestOnlyAttribute = (content: string) => {
  if (isTestAttribute(content)) {
    return true;
  }
  const parsed = parseCfgPredicate(content, 0);
  return (
    parsed?.predicate.type === "list" &&
    parsed.predicate.name === "cfg" &&
    parsed.predicate.args.length === 1 &&
    /^\s*$/u.test(content.slice(parsed.end)) &&
    parsed.predicate.args.every(onlyUnderTest)
  );
};

type Attribute = { start: number; end: number; content: string };

/** The bracketed attribute whose `[` follows `open`, or none when unclosed. */
const attributeAt = (code: string, open: number): Attribute | undefined => {
  let depth = 1;
  let cursor = open + 1;
  while (cursor < code.length && depth > 0) {
    if (code[cursor] === "[") {
      depth += 1;
    } else if (code[cursor] === "]") {
      depth -= 1;
    }
    cursor += 1;
  }
  return depth === 0
    ? { start: open, end: cursor, content: code.slice(open + 1, cursor - 1) }
    : undefined;
};

const OUTER_ATTRIBUTE_OPEN = /#\s*\[/gu;

/** Whether masked attribute text holds an attribute that only enables tests. */
export const hasTestOnlyAttribute = (attributes: string) =>
  [...attributes.matchAll(OUTER_ATTRIBUTE_OPEN)].some((match) => {
    const attribute = attributeAt(
      attributes,
      match.index + match[0].length - 1,
    );
    return attribute !== undefined && isTestOnlyAttribute(attribute.content);
  });

const hasFileTestAttribute = (code: string): boolean => {
  let cursor = 0;
  while (cursor < code.length) {
    const opening = /^\s*#\s*!\s*\[/u.exec(code.slice(cursor));
    if (opening === null) {
      return false;
    }
    const start = cursor + opening[0].length;
    cursor = start;
    let depth = 1;
    while (cursor < code.length && depth > 0) {
      if (code[cursor] === "[") {
        depth += 1;
      } else if (code[cursor] === "]") {
        depth -= 1;
      }
      cursor += 1;
    }
    if (depth !== 0) {
      return false;
    }
    if (isTestOnlyAttribute(code.slice(start, cursor - 1))) {
      return true;
    }
  }
  return false;
};

type ItemBoundary =
  | { type: "body"; start: number }
  | { type: "declaration"; end: number }
  | { type: "unparseable" };

const itemBodyStart = (code: string, start: number): ItemBoundary => {
  const closing: string[] = [];
  for (let cursor = start; cursor < code.length; cursor += 1) {
    const token = code.charAt(cursor);
    if (
      closing.length === 0 &&
      (token === "{" || token === ";" || token === "}")
    ) {
      if (token === "{") {
        return { type: "body", start: cursor };
      }
      return token === ";"
        ? { type: "declaration", end: cursor }
        : { type: "unparseable" };
    }
    switch (token) {
      case "(":
        closing.push(")");
        break;
      case "[":
        closing.push("]");
        break;
      case "<":
        // Array lengths and braced const expressions use shifts/comparisons.
        if (!closing.includes("]") && !closing.includes("}")) {
          closing.push(">");
        }
        break;
      case "{":
        closing.push("}");
        break;
      default:
        // Return arrows do not close generic arguments containing function types.
        if (
          token === closing.at(-1) &&
          !(token === ">" && code[cursor - 1] === "-")
        ) {
          closing.pop();
        }
    }
  }
  return { type: "unparseable" };
};

/** Items whose body is masked; their signatures name no lookups. */
const BODY_ITEMS = new Set(["fn", "mod", "impl"]);
/** Items ending at their first top-level `;`. */
const DECLARATION_ITEMS = new Set(["const", "let", "static", "type", "use"]);
/** Items ending at their body's closing brace, or at `;` without a body. */
const BRACED_ITEMS = new Set([
  "enum",
  "macro_rules",
  "struct",
  "trait",
  "union",
]);
const QUALIFIERS = new Set(["async", "default", "pub", "unsafe"]);
// The rest of a brace-delimited macro invocation, `name! {` or `a::b! {`,
// after its first path segment.
const BRACED_MACRO_CALL = /^(?:\s*::\s*[A-Za-z_]\w*)*\s*!\s*\{/u;

type TestItemKind =
  "body" | "braced" | "declaration" | "member" | "unparseable";

const nextWord = (code: string, cursor: number) =>
  /^\s*([A-Za-z_]\w*)/u.exec(code.slice(cursor));

const testItemKind = (
  code: string,
  start: number,
): TestItemKind | undefined => {
  let cursor = start;
  while (cursor < code.length) {
    const attribute = /^\s*#\s*\[/u.exec(code.slice(cursor));
    if (attribute !== null) {
      const parsed = attributeAt(code, cursor + attribute[0].length - 1);
      if (parsed === undefined) {
        return "unparseable";
      }
      cursor = parsed.end;
      continue;
    }
    const word = nextWord(code, cursor);
    const token = word?.[1];
    if (word === null || token === undefined) {
      return undefined;
    }
    cursor += word[0].length;
    if (BODY_ITEMS.has(token)) {
      return "body";
    }
    if (DECLARATION_ITEMS.has(token)) {
      // `const fn` and `const unsafe fn` qualify a function.
      return token === "const" &&
        ["async", "extern", "fn", "unsafe"].includes(
          nextWord(code, cursor)?.[1] ?? "",
        )
        ? testItemKind(code, cursor)
        : "declaration";
    }
    if (BRACED_ITEMS.has(token)) {
      return "braced";
    }
    if (token === "extern") {
      // `extern crate x;`, `extern "C" { ... }` or a qualifier of `extern fn`.
      const following = nextWord(code, cursor)?.[1];
      if (following === "crate") {
        return "declaration";
      }
      if (following !== "fn" && following !== "unsafe") {
        return "braced";
      }
      continue;
    }
    if (!QUALIFIERS.has(token)) {
      // A brace-delimited invocation has no `;`, so it ends at its brace;
      // other members end at `;` or `,`.
      return BRACED_MACRO_CALL.test(code.slice(cursor)) ? "braced" : "member";
    }
    const visibility =
      token === "pub" ? /^\s*\([^)]*\)/u.exec(code.slice(cursor)) : null;
    if (visibility !== null) {
      cursor += visibility[0].length;
    }
  }
  return undefined;
};

const OPENERS: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

/**
 * End of a declaration or member at its first top-level terminator: `;` for
 * a declaration; `;`, `,` or the enclosing closer for a member. Generic `<>`
 * do not nest here, since a comparison would never close them.
 */
const itemEnd = (code: string, start: number, terminators: string) => {
  const closing: string[] = [];
  for (let cursor = start; cursor < code.length; cursor += 1) {
    const token = code.charAt(cursor);
    const closer = OPENERS[token];
    if (closer !== undefined) {
      closing.push(closer);
    } else if (closing.length === 0) {
      if (terminators.includes(token)) {
        return cursor + 1;
      }
      if (token === ")" || token === "]" || token === "}") {
        return cursor;
      }
    } else if (token === closing.at(-1)) {
      closing.pop();
    }
  }
  return code.length;
};

type TestSpansOptions = {
  code: string;
  integrationTest: boolean;
};

export type RustTestSpans =
  { type: "spans"; spans: Span[] } | { type: "unparseable"; line: number };

/** Bodies of test items; a whole file under an inner or integration cfg(test). */
export const testSpans = ({
  code,
  integrationTest,
}: TestSpansOptions): RustTestSpans => {
  const wholeFile = integrationTest || hasFileTestAttribute(code);
  const braces = closingBraces(code);
  const spans: Span[] = [];
  for (const match of code.matchAll(OUTER_ATTRIBUTE_OPEN)) {
    const attribute = attributeAt(code, match.index + match[0].length - 1);
    if (attribute === undefined || !isTestOnlyAttribute(attribute.content)) {
      continue;
    }
    const after = attribute.end;
    const unparseable = (): RustTestSpans => ({
      type: "unparseable",
      line: sourceLineNumber(code, match.index),
    });
    const kind = testItemKind(code, after);
    switch (kind) {
      case undefined:
        continue;
      case "unparseable":
        return unparseable();
      case "declaration":
        spans.push({ start: after, end: itemEnd(code, after, ";") });
        continue;
      case "member":
        spans.push({ start: after, end: itemEnd(code, after, ";,") });
        continue;
      case "braced": {
        const boundary = itemBodyStart(code, after);
        if (boundary.type === "unparseable") {
          return unparseable();
        }
        const end =
          boundary.type === "declaration"
            ? boundary.end
            : braces.get(boundary.start);
        if (end === undefined) {
          return unparseable();
        }
        spans.push({ start: after, end: end + 1 });
        continue;
      }
      case "body": {
        const boundary = itemBodyStart(code, after);
        // External modules have no body here; discovery validates their child files.
        if (
          boundary.type === "declaration" &&
          /\bmod\s+[A-Za-z_]\w*\s*;$/u.test(code.slice(after, boundary.end + 1))
        ) {
          continue;
        }
        const close =
          boundary.type === "body" ? braces.get(boundary.start) : undefined;
        if (boundary.type !== "body" || close === undefined) {
          return unparseable();
        }
        spans.push({ start: boundary.start + 1, end: close });
        continue;
      }
    }
  }
  return {
    type: "spans",
    spans: wholeFile ? [{ start: 0, end: code.length }] : spans,
  };
};

export type RustProductionCode =
  | { type: "code"; code: string; literals: readonly Span[] }
  | { type: "unparseable"; line: number };

/**
 * Production Rust: comments, literals and test item bodies blanked, with the
 * spans of string literals outside tests.
 */
export const rustProductionCode = (source: string): RustProductionCode => {
  const { code, literals } = maskRust(source);
  const tests = testSpans({ code, integrationTest: false });
  if (tests.type === "unparseable") {
    return tests;
  }
  const inTest = (offset: number) =>
    tests.spans.some(({ start, end }) => offset >= start && offset < end);
  const characters = code.split("");
  for (const { start, end } of tests.spans) {
    for (let cursor = start; cursor < end; cursor += 1) {
      if (characters[cursor] !== "\n") {
        characters[cursor] = " ";
      }
    }
  }
  return {
    type: "code",
    code: characters.join(""),
    literals: literals.filter(({ start }) => !inTest(start)),
  };
};
