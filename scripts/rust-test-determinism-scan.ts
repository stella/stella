/**
 * Lexical Rust test census: comments and literals are masked before scanning.
 * This does not expand macros, resolve imports/aliases or shadowed static names,
 * or evaluate arbitrary cfg expressions. Test items use cfg(test), test, or
 * tokio::test attributes; a leading inner cfg(test) covers the entire file.
 * External test modules are selected by the caller.
 * External modules with #[path] and statics declared in other files are not
 * resolved. Identifier touches count even when a local shadows a static.
 */

import { panic } from "better-result";

import {
  closingBraces,
  hasTestOnlyAttribute,
  maskRust,
  type Span,
  testSpans,
} from "./rust-source-mask";

export type RustTestDeterminismHit = {
  line: number;
  kind: "sleep" | "clock" | "process" | "global-lock";
  escaped: boolean;
};

type TestSpansInFileOptions = {
  code: string;
  integrationTest: boolean;
  file: string;
};

const testSpansInFile = ({
  code,
  integrationTest,
  file,
}: TestSpansInFileOptions) => {
  const tests = testSpans({ code, integrationTest });
  switch (tests.type) {
    case "spans":
      return tests.spans;
    case "unparseable":
      return panic(`cannot parse test item at ${file}:${tests.line}`);
    default:
      tests satisfies never;
      return panic("Unknown Rust test span outcome");
  }
};

const inlineModuleSpans = (code: string) => {
  const braces = closingBraces(code);
  const modules: (Span & { name: string })[] = [];
  for (const match of code.matchAll(/\bmod\s+([A-Za-z_]\w*)\s*\{/gu)) {
    const name = match[1];
    const open = match.index + match[0].length - 1;
    const close = braces.get(open);
    if (name !== undefined && close !== undefined) {
      modules.push({ name, start: open + 1, end: close });
    }
  }
  return modules;
};

export const findRustExternalModules = (source: string, file = "<source>") => {
  const { code } = maskRust(source);
  const spans = testSpansInFile({ code, integrationTest: false, file });
  const inlineModules = inlineModuleSpans(code);
  const modules: { name: string; test: boolean }[] = [];
  const external =
    /((?:#\s*\[[^\]]*\]\s*)*)(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/gu;
  for (const match of code.matchAll(external)) {
    const name = match[2];
    if (name === undefined) {
      continue;
    }
    const test =
      hasTestOnlyAttribute(match[1] ?? "") ||
      spans.some(({ start, end }) => match.index >= start && match.index < end);
    const parents = inlineModules
      .filter(({ start, end }) => match.index >= start && match.index < end)
      .map((parent) => parent.name);
    modules.push({ name: [...parents, name].join("/"), test });
  }
  return modules;
};

const globalStatics = (code: string) => {
  const names = new Set<string>();
  const declarations: Span[] = [];
  // `'static` is a lifetime, and `name::` is a path, not a declared type.
  const declaration =
    /(?<!')\bstatic\s+(?:mut\s+)?([A-Za-z_]\w*)\s*:(?!:)\s*([^\s=;][^=;]*)[=;]/gu;
  for (const match of code.matchAll(declaration)) {
    if (!/\b(?:Mutex|RwLock|OnceLock)\b/u.test(match[2] ?? "")) {
      continue;
    }
    const name = match[1];
    if (name === undefined) {
      continue;
    }
    names.add(name);
    const end = code.indexOf(";", match.index + match[0].length - 1);
    declarations.push({
      start: match.index,
      end: end === -1 ? code.length : end + 1,
    });
  }
  return { names, declarations };
};

type Occurrence = { start: number; kind: RustTestDeterminismHit["kind"] };

const occurrences = (code: string): Occurrence[] => {
  const found: Occurrence[] = [];
  const patterns = [
    {
      kind: "sleep",
      pattern:
        /\b(?:(?:std\s*::\s*)?thread\s*::\s*sleep|tokio\s*::\s*time\s*::\s*sleep)\s*\(/gu,
    },
    { kind: "clock", pattern: /\b(?:Instant|SystemTime)\s*::\s*now\s*\(/gu },
    { kind: "process", pattern: /\bCommand\s*::\s*new\s*\(/gu },
  ] as const;
  for (const { kind, pattern } of patterns) {
    for (const match of code.matchAll(pattern)) {
      found.push({ start: match.index, kind });
    }
  }
  const { names, declarations } = globalStatics(code);
  for (const match of code.matchAll(/\b[A-Za-z_]\w*\b/gu)) {
    if (
      names.has(match[0]) &&
      !declarations.some(
        ({ start, end }) => match.index >= start && match.index < end,
      )
    ) {
      found.push({ start: match.index, kind: "global-lock" });
    }
  }
  return found.toSorted((left, right) => left.start - right.start);
};

type ScanRustTestDeterminismOptions = {
  source: string;
  integrationTest: boolean;
  file?: string;
};

export const scanRustTestDeterminism = ({
  source,
  integrationTest,
  file = "<source>",
}: ScanRustTestDeterminismOptions): RustTestDeterminismHit[] => {
  const { code, escapedLines } = maskRust(source);
  const spans = testSpansInFile({ code, integrationTest, file });
  const hits: RustTestDeterminismHit[] = [];
  let line = 1;
  let cursor = 0;
  for (const { start, kind } of occurrences(code)) {
    if (!spans.some((span) => start >= span.start && start < span.end)) {
      continue;
    }
    while (cursor < start) {
      if (code[cursor] === "\n") {
        line += 1;
      }
      cursor += 1;
    }
    hits.push({
      line,
      kind,
      escaped: escapedLines.has(line) || escapedLines.has(line - 1),
    });
  }
  return hits;
};
