/**
 * Lexical Rust masking shared by source scanners: comments and literals are
 * blanked to spaces so offsets still index the original text, and test items
 * are located by their cfg(test), test or tokio::test attributes. It imports
 * no packages, so a CI job with only Bun can run it.
 */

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
    if (/^\s*cfg\s*\(\s*test\s*\)\s*$/u.test(code.slice(start, cursor - 1))) {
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

const testItemKind = (code: string, start: number) => {
  let cursor = start;
  while (cursor < code.length) {
    const attribute = /^\s*#\s*\[/u.exec(code.slice(cursor));
    if (attribute !== null) {
      cursor += attribute[0].length;
      let depth = 1;
      while (cursor < code.length && depth > 0) {
        if (code[cursor] === "[") {
          depth += 1;
        }
        if (code[cursor] === "]") {
          depth -= 1;
        }
        cursor += 1;
      }
      if (depth !== 0) {
        return "unparseable";
      }
      continue;
    }
    const word = /^\s*([A-Za-z_]\w*)/u.exec(code.slice(cursor));
    const token = word?.[1];
    if (word === null || token === undefined) {
      return undefined;
    }
    if (token === "fn" || token === "mod" || token === "impl") {
      return token;
    }
    if (
      !["pub", "async", "const", "unsafe", "default", "extern"].includes(token)
    ) {
      return undefined;
    }
    cursor += word[0].length;
    const visibility =
      token === "pub" ? /^\s*\([^)]*\)/u.exec(code.slice(cursor)) : null;
    if (visibility !== null) {
      cursor += visibility[0].length;
    }
  }
  return undefined;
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
  const attribute =
    /#\s*\[\s*(?:cfg\s*\(\s*test\s*\)|(?:tokio\s*::\s*)?test(?:\s*\([^\]]*\))?)\s*\]/gu;
  for (const match of code.matchAll(attribute)) {
    const after = match.index + match[0].length;
    const kind = testItemKind(code, after);
    if (kind === undefined) {
      continue;
    }
    const boundary = itemBodyStart(code, after);
    // External modules have no body here; discovery validates their child files.
    if (
      kind === "mod" &&
      boundary.type === "declaration" &&
      /\bmod\s+[A-Za-z_]\w*\s*;$/u.test(code.slice(after, boundary.end + 1))
    ) {
      continue;
    }
    const close =
      kind === "unparseable" || boundary.type !== "body"
        ? undefined
        : braces.get(boundary.start);
    if (boundary.type !== "body" || close === undefined) {
      return {
        type: "unparseable",
        line: code.slice(0, match.index).split("\n").length,
      };
    }
    spans.push({ start: boundary.start + 1, end: close });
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
