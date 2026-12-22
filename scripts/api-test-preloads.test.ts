import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import {
  API_TEST_PRELOADS,
  apiTestPreloadFiles,
  bunfigTestPreloads,
} from "../apps/api/scripts/test-preloads";
import { sourceLineNumber } from "./source-line-number.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const API_TEST_TREE = "apps/api/src/tests/";
const MODULE = /\.[cm]?[jt]sx?$/u;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;
const WORD_CHARACTER = /^\w$/u;
/** Files that run commands; prose (Markdown) only describes them. */
const COMMAND_FILE = /\.(?:[cm]?[jt]sx?|json|ya?ml|sh|toml)$/u;
const FLAG = "--preload";
const REGISTRY = "API_TEST_PRELOADS";
const QUOTES = new Set(['"', "'", "`"]);
const CLOSING_BRACKET: ReadonlyMap<string, string> = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);
const SPACE = new Set([" ", "\t", "\n", "\r"]);
/** Characters that end an unquoted shell word, or the string around it. */
const WORD_END = new Set([...SPACE, ";", ")", '"', "'", "`", "\\"]);
/** What follows a quoted flag that is compared, keyed or matched, not passed. */
const NOT_PASSED = new Set([")", ":", "|", "&", ";", "=", "}", "?"]);
const PATH_CALLS = ["path.join(", "path.resolve(", "join(", "resolve("];
const TEMPORARY_CALLS = ["mkdtemp(", "mkdtempSync(", "tmpdir()"];
const WRITE_CALLS = ["Bun.write(", "writeFile(", "writeFileSync("];
const DIRECTORY_ANCHORS = new Set(["import.meta.dir", "import.meta.dirname"]);
const FILE_ANCHORS = new Set(["import.meta.path", "import.meta.filename"]);
/** A shell script's own directory: `$(cd "$(dirname "${BASH_SOURCE[0]}")/<path>" && pwd)`. */
const SHELL_DIRECTORY_PREFIX = `$(cd "$(dirname "\${BASH_SOURCE[0]}")/`;
const SHELL_DIRECTORY_SUFFIX = '" && pwd)';
const MAX_DEPTH = 8;

/**
 * Commands a test assembles as text for a parser and never runs, by file and
 * the value written after the flag. Each entry must still match a site.
 */
const FIXTURE_COMMANDS = [
  {
    file: "scripts/docker-source-closure.test.ts",
    value: `\${producer}`,
  },
];

/**
 * What a preload value loads: a path its command resolves from its working
 * directory, a path anchored in the repository, any registry entry, a file
 * under a temporary directory, or a file the same file writes first.
 */
type Target =
  | { type: "relative"; path: string }
  | { type: "anchored"; path: string }
  | { type: "registered" }
  | { type: "temporary" }
  | { type: "written" };

type Evaluation = Target | { type: "unresolved" };

const UNRESOLVED = { type: "unresolved" } as const;

type PreloadSite =
  | { type: "target"; line: number; target: Target }
  | { type: "unresolved"; line: number; value: string };

type Scope = {
  /** Repository-relative file the value is written in. */
  file: string;
  text: string;
  /** Offset of the site: a name resolves to its nearest definition above it. */
  offset: number;
};

/** Index past spaces, line continuations and comments. */
const skipGap = (text: string, from: number): number => {
  let index = from;
  for (;;) {
    while (SPACE.has(text.charAt(index))) {
      index += 1;
    }
    if (text.startsWith("\\\n", index)) {
      index += 2;
    } else if (text.startsWith("//", index) || text.startsWith("#", index)) {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end;
    } else if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index);
      index = end === -1 ? text.length : end + 2;
    } else {
      return index;
    }
  }
};

/** Where the expression starting at `from` ends: a top-level `,` `;` or line end. */
const expressionEnd = (text: string, from: number): number => {
  let depth = 0;
  let index = from;
  while (index < text.length) {
    const char = text.charAt(index);
    if (QUOTES.has(char)) {
      const close = text.indexOf(char, index + 1);
      index = close === -1 ? text.length : close + 1;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") {
      depth += 1;
    } else if (char === ")" || char === "]" || char === "}") {
      if (depth === 0) {
        return index;
      }
      depth -= 1;
    } else if (depth === 0 && (char === "," || char === ";" || char === "\n")) {
      return index;
    }
    index += 1;
  }
  return index;
};

const callArguments = (inner: string): string[] => {
  const args: string[] = [];
  let index = skipGap(inner, 0);
  while (index < inner.length) {
    const end = expressionEnd(inner, index);
    args.push(inner.slice(index, end).trim());
    index = skipGap(inner, end + 1);
  }
  return args;
};

/** The expression `name` is last defined as above the site, or null. */
const definitionOf = ({ file, text, offset }: Scope, name: string) => {
  const declarations = [`const ${name} =`, `let ${name} =`];
  const assignments = MODULE.test(file)
    ? []
    : [`${name}=`, `local ${name}=`, `readonly ${name}=`];
  let found: string | null = null;
  let lineStart = 0;
  for (const line of text.slice(0, offset).split("\n")) {
    const indent = line.length - line.trimStart().length;
    const trimmed = line.slice(indent).replace(/^export /u, "");
    const declaration = declarations.find((prefix) =>
      trimmed.startsWith(prefix),
    );
    const assignment = assignments.find((prefix) => trimmed.startsWith(prefix));
    if (declaration !== undefined) {
      const start = skipGap(
        text,
        lineStart + line.indexOf(declaration) + declaration.length,
      );
      found = text.slice(start, expressionEnd(text, start)).trim();
    } else if (assignment !== undefined) {
      found = trimmed.slice(assignment.length).trim();
    }
    lineStart += line.length + 1;
  }
  return found;
};

/** Whether the file writes `name` itself, as the first argument of a write. */
const writesFile = ({ text }: Scope, name: string) =>
  WRITE_CALLS.some((call) => {
    let index = text.indexOf(call);
    while (index !== -1) {
      const start = skipGap(text, index + call.length);
      const end = skipGap(text, start + name.length);
      if (text.startsWith(name, start) && text.charAt(end) === ",") {
        return true;
      }
      index = text.indexOf(call, index + call.length);
    }
    return false;
  });

/** Joins path parts: the first may be anchored, the rest must be literal. */
const joinParts = (
  parts: readonly Target[],
  separator: "/" | "",
): Evaluation => {
  const [first, ...rest] = parts;
  if (first === undefined || first.type === "registered") {
    return UNRESOLVED;
  }
  if (first.type === "temporary" || first.type === "written") {
    return first;
  }
  const segments: string[] = [];
  for (const part of rest) {
    if (part.type !== "relative") {
      return UNRESOLVED;
    }
    segments.push(part.path);
  }
  const joined =
    separator === "/"
      ? path.posix.join(first.path, ...segments)
      : first.path + segments.join("");
  // A relative path keeps its `./`: without it Bun reads a package specifier.
  return first.type === "anchored"
    ? { type: "anchored", path: path.posix.normalize(joined) }
    : { type: "relative", path: joined };
};

/** String content with `${name}` or `$name` references, as a shell expands it. */
const evaluateWord = (
  scope: Scope,
  word: string,
  depth: number,
): Evaluation => {
  if (
    word.startsWith(SHELL_DIRECTORY_PREFIX) &&
    word.endsWith(SHELL_DIRECTORY_SUFFIX)
  ) {
    const relative = word.slice(
      SHELL_DIRECTORY_PREFIX.length,
      -SHELL_DIRECTORY_SUFFIX.length,
    );
    return {
      type: "anchored",
      path: path.posix.normalize(
        path.posix.join(path.posix.dirname(scope.file), relative),
      ),
    };
  }
  const parts: Target[] = [];
  let literal = "";
  let index = 0;
  while (index < word.length) {
    if (word.charAt(index) !== "$") {
      literal += word.charAt(index);
      index += 1;
      continue;
    }
    if (literal !== "") {
      parts.push({ type: "relative", path: literal });
      literal = "";
    }
    const braced = word.charAt(index + 1) === "{";
    const start = index + (braced ? 2 : 1);
    let end = start;
    if (braced) {
      end = word.indexOf("}", start);
      if (end === -1) {
        return UNRESOLVED;
      }
    } else {
      while (WORD_CHARACTER.test(word.charAt(end))) {
        end += 1;
      }
    }
    const reference = evaluateExpression(
      scope,
      word.slice(start, end),
      depth + 1,
    );
    if (reference.type === "unresolved") {
      return UNRESOLVED;
    }
    parts.push(reference);
    index = braced ? end + 1 : end;
  }
  if (literal !== "") {
    parts.push({ type: "relative", path: literal });
  }
  // Concatenation, not path joining: `${dir}/x.ts` keeps its own slash.
  return joinParts(parts, "");
};

const evaluateExpression = (
  scope: Scope,
  source: string,
  depth: number,
): Evaluation => {
  const trimmed = source.trim();
  const expression = (
    trimmed.endsWith(" as const")
      ? trimmed.slice(0, -" as const".length)
      : trimmed
  ).replace(/^await /u, "");
  if (depth > MAX_DEPTH || expression === "") {
    return UNRESOLVED;
  }
  const quote = expression.charAt(0);
  if (
    QUOTES.has(quote) &&
    expression.length > 1 &&
    expression.endsWith(quote)
  ) {
    const content = expression.slice(1, -1);
    // A plain JavaScript string is literal; templates and shell strings expand.
    return quote !== "`" && MODULE.test(scope.file)
      ? { type: "relative", path: content }
      : evaluateWord(scope, content, depth);
  }
  if (DIRECTORY_ANCHORS.has(expression)) {
    return { type: "anchored", path: path.posix.dirname(scope.file) };
  }
  if (FILE_ANCHORS.has(expression)) {
    return { type: "anchored", path: scope.file };
  }
  if (TEMPORARY_CALLS.some((call) => expression.includes(call))) {
    return { type: "temporary" };
  }
  if (expression.startsWith(`${REGISTRY}[`)) {
    return { type: "registered" };
  }
  if (expression.startsWith(`${REGISTRY}.`)) {
    const key = expression.slice(REGISTRY.length + 1);
    const entry = Object.entries(API_TEST_PRELOADS).find(
      ([name]) => name === key,
    );
    return entry === undefined
      ? UNRESOLVED
      : { type: "relative", path: entry[1] };
  }
  const call = PATH_CALLS.find((prefix) => expression.startsWith(prefix));
  if (call !== undefined && expression.endsWith(")")) {
    const parts: Target[] = [];
    for (const argument of callArguments(expression.slice(call.length, -1))) {
      const part = evaluateExpression(scope, argument, depth + 1);
      if (part.type === "unresolved") {
        return UNRESOLVED;
      }
      parts.push(part);
    }
    return joinParts(parts, "/");
  }
  if (IDENTIFIER.test(expression)) {
    if (MODULE.test(scope.file) && writesFile(scope, expression)) {
      return { type: "written" };
    }
    const definition = definitionOf(scope, expression);
    return definition === null
      ? UNRESOLVED
      : evaluateExpression(scope, definition, depth + 1);
  }
  return UNRESOLVED;
};

/**
 * The one argument a flag passes: none, a value as written, or text this
 * reader cannot read as one argument, which is reported, never skipped.
 */
type Token =
  | { type: "none" }
  | { type: "value"; text: string }
  | { type: "unreadable"; text: string };

const NO_TOKEN = { type: "none" } as const;

/** The text from `from` to the end of its line. */
const restOfLine = (text: string, from: number): string => {
  const end = text.indexOf("\n", from);
  return text.slice(from, end === -1 ? text.length : end);
};

/**
 * The array element at `from`: one expression ending at a top-level `,` `;`
 * `]` `)` `}` or line end. Only the element's own brackets span lines, as a
 * formatter wraps a call; a quote that does not close on its line, or a
 * bracket the text never closes, is unreadable.
 */
const elementToken = (text: string, from: number): Token => {
  const unreadable = {
    type: "unreadable",
    text: restOfLine(text, from).trim(),
  } as const;
  const open: string[] = [];
  let index = from;
  while (index < text.length) {
    const char = text.charAt(index);
    if (QUOTES.has(char)) {
      const close = text.indexOf(char, index + 1);
      const lineEnd = text.indexOf("\n", index + 1);
      if (close === -1 || (lineEnd !== -1 && lineEnd < close)) {
        return unreadable;
      }
      index = close + 1;
      continue;
    }
    const closing = CLOSING_BRACKET.get(char);
    if (closing !== undefined) {
      open.push(closing);
    } else if (char === ")" || char === "]" || char === "}") {
      if (open.length === 0) {
        break;
      }
      if (open.pop() !== char) {
        return unreadable;
      }
    } else if (
      open.length === 0 &&
      (char === "," || char === ";" || char === "\n")
    ) {
      break;
    }
    index += 1;
  }
  if (open.length > 0) {
    return unreadable;
  }
  const value = text.slice(from, index).trim();
  return value === "" ? NO_TOKEN : { type: "value", text: value };
};

/** The quoted or unquoted command word at `from`; a quote closes on its line. */
const commandWord = (text: string, from: number): Token => {
  const line = restOfLine(text, from);
  const unreadable = { type: "unreadable", text: line.trim() } as const;
  if (line.startsWith('\\"')) {
    const close = line.indexOf('\\"', 2);
    return close === -1
      ? unreadable
      : { type: "value", text: `"${line.slice(2, close)}"` };
  }
  const quote = line.charAt(0);
  if (quote === '"' || quote === "'") {
    const close = line.indexOf(quote, 1);
    return close === -1
      ? unreadable
      : { type: "value", text: line.slice(0, close + 1) };
  }
  let end = 0;
  while (end < line.length && !WORD_END.has(line.charAt(end))) {
    end += 1;
  }
  return end === 0 ? NO_TOKEN : { type: "value", text: line.slice(0, end) };
};

type SiteForm = "element" | "word";

type ReadSiteOptions = {
  scope: Scope;
  line: number;
  /** The value as written: an array element, or a command word. */
  token: Token;
  form: SiteForm;
};

const readSite = ({
  scope,
  line,
  token,
  form,
}: ReadSiteOptions): PreloadSite | null => {
  if (token.type === "unreadable") {
    return { type: "unresolved", line, value: token.text };
  }
  const value = token.type === "value" ? token.text : null;
  const quoted =
    value !== null &&
    value.length > 1 &&
    (value.startsWith('"') || value.startsWith("'"));
  const unquoted = value !== null && quoted ? value.slice(1, -1) : value;
  // No value loads nothing; a flag after the flag lists flag names.
  if (value === null || unquoted === null || unquoted.startsWith("-")) {
    return null;
  }
  const target =
    form === "element"
      ? evaluateExpression(scope, value, 0)
      : evaluateWord(scope, unquoted, 0);
  return target.type === "unresolved"
    ? { type: "unresolved", line, value }
    : { type: "target", line, target };
};

const isCommentLine = (prefix: string) =>
  ["//", "/*", "*", "#"].some((marker) => prefix.startsWith(marker));

/**
 * Every preload a file passes in a command or an argument array, with what it
 * loads. A value this reader cannot resolve to a literal path is returned as
 * unresolved, never skipped.
 */
const preloadSites = (file: string, text: string): PreloadSite[] => {
  const sites: PreloadSite[] = [];
  let flag = text.indexOf(FLAG);
  while (flag !== -1) {
    const after = flag + FLAG.length;
    const line = sourceLineNumber(text, flag);
    const next = text.charAt(after);
    const previous = text.charAt(flag - 1);
    const scope = { file, text, offset: flag };
    const site = (token: Token, form: SiteForm) =>
      readSite({ scope, line, token, form });
    let found: PreloadSite | null = null;
    const lineStart = text.lastIndexOf("\n", flag) + 1;
    if (isCommentLine(text.slice(lineStart, flag).trimStart())) {
      found = null;
    } else if (QUOTES.has(previous) && next === previous) {
      // A quoted flag argument: its value is the next array element.
      const gap = skipGap(text, after + 1);
      const separator = text.charAt(gap);
      if (separator === ",") {
        const start = skipGap(text, gap + 1);
        found =
          text.charAt(start) === "]"
            ? null
            : site(elementToken(text, start), "element");
      } else if (separator === "]" || NOT_PASSED.has(separator)) {
        found = null;
      } else {
        found = {
          type: "unresolved",
          line,
          value: restOfLine(text, after + 1).trim(),
        };
      }
    } else if (next === "=") {
      // A quoted flag with `=` and no value is a prefix a parser compares with.
      found =
        QUOTES.has(previous) && text.charAt(after + 1) === previous
          ? null
          : site(commandWord(text, after + 1), "word");
    } else if (SPACE.has(next) || text.startsWith("\\\n", after)) {
      found = site(commandWord(text, skipGap(text, after)), "word");
    }
    if (found !== null) {
      sites.push(found);
    }
    flag = text.indexOf(FLAG, after);
  }
  return sites;
};

type PreloadFindingOptions = {
  file: string;
  site: PreloadSite;
  exists: (repoRelativePath: string) => boolean;
  registered: ReadonlySet<string>;
  /** Repository-relative file a package specifier resolves to, or null. */
  resolvePackage: (specifier: string, fromFile: string) => string | null;
};

/**
 * Why a preload site disagrees with the registry, or null. A relative path
 * runs from its file's directory, the repository root or `apps/api`; a path
 * none of them resolves is stale, unless a test writes it as fixture text.
 */
const preloadFinding = ({
  file,
  site,
  exists,
  registered,
  resolvePackage,
}: PreloadFindingOptions): string | null => {
  const at = `${file}:${String(site.line)}`;
  if (site.type === "unresolved") {
    return `${at}: ${FLAG} ${site.value} does not resolve to a literal path; write the path literally (or as a name defined by a literal in the same file), or pass a registered preload from ${REGISTRY} (apps/api/scripts/test-preloads.ts)`;
  }
  const { target } = site;
  switch (target.type) {
    case "registered":
    case "temporary":
    case "written": {
      return null;
    }
    case "anchored":
    case "relative": {
      const specifier =
        target.type === "relative" &&
        !target.path.startsWith(".") &&
        !target.path.startsWith("/") &&
        !MODULE.test(target.path);
      const candidates = specifier
        ? [resolvePackage(target.path, file)].filter((found) => found !== null)
        : (target.type === "anchored"
            ? [target.path]
            : [path.posix.dirname(file), ".", "apps/api"].map((base) =>
                path.posix.normalize(path.posix.join(base, target.path)),
              )
          ).filter((candidate) => exists(candidate));
      if (candidates.length === 0) {
        return TEST_FILE.test(file)
          ? null
          : `${at}: ${target.path} names no file`;
      }
      return candidates.some(
        (candidate) =>
          candidate.startsWith(API_TEST_TREE) && !registered.has(candidate),
      )
        ? `${at}: ${target.path} is an API test module but not a registered preload (apps/api/scripts/test-preloads.ts)`
        : null;
    }
    default: {
      target satisfies never;
      return panic("Unhandled preload target");
    }
  }
};

describe("bunfig [test] preloads", () => {
  test("reads a multi-line array of double-quoted entries", () => {
    expect(
      bunfigTestPreloads(
        '[install]\nauto = "disable"\n\n[test]\n# hooks first\npreload = [\n  "./a.ts", # first\n  "./b.ts",\n]\n',
      ),
    ).toEqual(["./a.ts", "./b.ts"]);
    expect(bunfigTestPreloads('[install]\nauto = "disable"\n')).toEqual([]);
  });

  test("refuses entries it cannot read rather than dropping them", () => {
    expect(() => bunfigTestPreloads("[test]\npreload = ['./a.ts']\n")).toThrow(
      "write it as a plain double-quoted string",
    );
    expect(() =>
      bunfigTestPreloads("[test]\npreload = [\"./a.ts\", './b.ts']\n"),
    ).toThrow("./b.ts");
    expect(() => bunfigTestPreloads('[test]\npreload = "./a.ts"\n')).toThrow(
      "cannot parse",
    );
  });
});

describe("API test preload registry", () => {
  const registered = new Set([
    "apps/api/src/tests/setup-env.ts",
    "apps/api/scripts/corpus-engine-test-env.ts",
  ]);
  const existing = new Set([
    ...registered,
    "apps/api/src/tests/helpers/fixture-env.ts",
    "apps/api/src/tests/setup fixtures.ts",
    "scripts/offline-network-preload.ts",
  ]);
  const findings = (file: string, text: string) =>
    preloadSites(file, text).map((site) =>
      preloadFinding({
        file,
        site,
        exists: (candidate) => existing.has(candidate),
        registered,
        resolvePackage: () => null,
      }),
    );
  const targets = (file: string, text: string) =>
    preloadSites(file, text).map((site) =>
      site.type === "target" ? site.target : site,
    );

  test("reads the preloads of shell commands and argument arrays", () => {
    expect(
      targets(
        "apps/api/package.json",
        `bun ${FLAG} ./src/tests/setup-env.ts ${FLAG}=./scripts/corpus-engine-test-env.ts gate.ts`,
      ),
    ).toEqual([
      { type: "relative", path: "./src/tests/setup-env.ts" },
      { type: "relative", path: "./scripts/corpus-engine-test-env.ts" },
    ]);
    expect(
      targets(
        "apps/api/scripts/runner.ts",
        `[\n  "${FLAG}",\n  ${REGISTRY}.environment,\n  "${FLAG}", ${REGISTRY}[preload],\n]`,
      ),
    ).toEqual([
      { type: "relative", path: "./src/tests/setup-env.ts" },
      { type: "registered" },
    ]);
  });

  test("skips comments, comparisons and flag-name lists", () => {
    expect(
      targets(
        "scripts/parse.ts",
        [
          `// ${FLAG} registers the preload`,
          `if (arg === "${FLAG}" || arg.startsWith("${FLAG}=")) {}`,
          `const options = { "${FLAG}": "preload" };`,
          `const flags = ["${FLAG}", "-r"];`,
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("reads past a comment between array items", () => {
    expect(
      targets(
        "apps/api/scripts/runner.ts",
        `["${FLAG}", // the environment first\n  /* then */ "./src/tests/setup-env.ts"]`,
      ),
    ).toEqual([{ type: "relative", path: "./src/tests/setup-env.ts" }]);
  });

  test("reports a value it cannot read as one argument", () => {
    const span = [
      `const setup = '"${FLAG}", "./src/tests/setup-env.ts"';`,
      `const launch = 'bun test';`,
    ].join("\n");
    expect(targets("scripts/example.test.ts", span)).toEqual([
      { type: "unresolved", line: 1, value: `"./src/tests/setup-env.ts"';` },
    ]);
    expect(
      targets(
        "apps/api/scripts/runner.ts",
        `["${FLAG}", path.join(\n  root,\n  "./src/tests/setup-env.ts",\n]`,
      ),
    ).toEqual([{ type: "unresolved", line: 1, value: "path.join(" }]);
    expect(
      targets(
        "apps/api/scripts/runner.ts",
        `["${FLAG}", path.join(\n  import.meta.dir,\n  "../src/tests/setup-env.ts",\n),\n"x.test.ts"]`,
      ),
    ).toEqual([{ type: "anchored", path: "apps/api/src/tests/setup-env.ts" }]);
    expect(
      targets(
        "apps/api/run.sh",
        `bun test ${FLAG} "./src/tests/setup-env.ts\nbun test x.test.ts"`,
      ),
    ).toEqual([
      { type: "unresolved", line: 1, value: `"./src/tests/setup-env.ts` },
    ]);
  });

  test("reads a quoted name with spaces whole", () => {
    expect(
      targets(
        "apps/api/package.json",
        `"test": "bun test ${FLAG} \\"./src/tests/setup fixtures.ts\\" x.test.ts"`,
      ),
    ).toEqual([{ type: "relative", path: "./src/tests/setup fixtures.ts" }]);
    expect(
      findings(
        "apps/api/run.sh",
        `bun test ${FLAG} './src/tests/setup fixtures.ts'`,
      ),
    ).toEqual([
      `apps/api/run.sh:1: ./src/tests/setup fixtures.ts is an API test module but not a registered preload (apps/api/scripts/test-preloads.ts)`,
    ]);
  });

  test("resolves a variable only through a literal definition in the same file", () => {
    expect(
      targets(
        "apps/api/run.sh",
        `PRELOAD="./src/tests/setup-env.ts"\nbun test ${FLAG}="$PRELOAD" x.test.ts`,
      ),
    ).toEqual([{ type: "relative", path: "./src/tests/setup-env.ts" }]);
    expect(
      targets(
        "scripts/rehearse.sh",
        `repo_root="$(cd "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)"\nbun ${FLAG} "$repo_root/scripts/offline-network-preload.ts" x.ts`,
      ),
    ).toEqual([
      { type: "anchored", path: "scripts/offline-network-preload.ts" },
    ]);
    expect(
      targets(
        "apps/api/scripts/runner.ts",
        `const apiRoot = path.resolve(import.meta.dirname, "..");\nconst preload = path.join(apiRoot, ${REGISTRY}.environment);\nspawn(["${FLAG}", preload]);`,
      ),
    ).toEqual([{ type: "anchored", path: "apps/api/src/tests/setup-env.ts" }]);
    expect(
      findings("apps/api/run.sh", `bun test ${FLAG}="$PRELOAD" x.test.ts`),
    ).toEqual([
      `apps/api/run.sh:1: ${FLAG} "$PRELOAD" does not resolve to a literal path; write the path literally (or as a name defined by a literal in the same file), or pass a registered preload from ${REGISTRY} (apps/api/scripts/test-preloads.ts)`,
    ]);
    expect(
      findings(
        "apps/api/run.sh",
        `PRELOAD="$(pick-preload)"\nbun test ${FLAG}="$PRELOAD" x.test.ts`,
      ).map((finding) => finding?.startsWith(`apps/api/run.sh:2: ${FLAG} `)),
    ).toEqual([true]);
    expect(
      findings(
        "apps/api/scripts/runner.ts",
        `const run = (preload: string) => spawn(["${FLAG}", preload]);`,
      ).map((finding) => finding?.includes("does not resolve")),
    ).toEqual([true]);
  });

  test("accepts preloads a test writes or keeps under a temporary directory", () => {
    expect(
      targets(
        "apps/api/scripts/x.test.ts",
        `const run = async (directory: string) => {\n  const monitor = path.join(directory, "monitor.ts");\n  await Bun.write(monitor, "");\n  spawn(["${FLAG}", monitor]);\n};\nconst root = mkdtempSync(path.join(tmpdir(), "x-"));\nconst tooling = path.join(root, "tooling");\nexpect(env).toContain(\`${FLAG}=\${tooling}/preload.ts\`);`,
      ),
    ).toEqual([{ type: "written" }, { type: "temporary" }]);
  });

  test("refuses a stale path and an unregistered API test module", () => {
    expect(
      findings(
        "apps/api/package.json",
        `bun ${FLAG} ./src/tests/renamed-env.ts`,
      ),
    ).toEqual([
      "apps/api/package.json:1: ./src/tests/renamed-env.ts names no file",
    ]);
    expect(
      findings(
        ".github/workflows/gate.yml",
        `run: bun ${FLAG} ./apps/api/src/tests/helpers/fixture-env.ts`,
      ).at(0),
    ).toContain("not a registered preload");
    expect(
      findings(
        ".github/workflows/gate.yml",
        `run: bun ${FLAG} ./apps/api/src/tests/setup-env.ts`,
      ),
    ).toEqual([null]);
    expect(
      findings(
        "packages/heic/package.json",
        `bun ${FLAG} ../../scripts/offline-network-preload.ts`,
      ),
    ).toEqual([null]);
    // Fixture text in a test names no real file.
    expect(
      findings("scripts/flake-gate.test.ts", `bun ${FLAG} ./preload.ts`),
    ).toEqual([null]);
  });

  test("every preload in the repository resolves and agrees with the registry", () => {
    const listed = Bun.spawnSync({
      cmd: ["git", "grep", "-l", "-z", "-e", FLAG],
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (listed.exitCode !== 0) {
      panic(`git grep failed: ${listed.stderr.toString()}`);
    }
    const files = listed.stdout
      .toString()
      .split("\0")
      .filter((file) => COMMAND_FILE.test(file));
    const preloads = apiTestPreloadFiles();
    const fixtures = FIXTURE_COMMANDS.map(
      ({ file, value }) => `${file} ${value}`,
    );
    const matchedFixtures = new Set<string>();
    const resolvePackage = (specifier: string, fromFile: string) =>
      Result.try(() =>
        Bun.resolveSync(specifier, path.join(repoRoot, path.dirname(fromFile))),
      ).match({
        ok: (resolved) => repoRelativePath(repoRoot, resolved),
        err: () => null,
      });

    expect(files.length).toBeGreaterThan(0);
    const disagreements = files.flatMap((file) =>
      preloadSites(file, readFileSync(path.join(repoRoot, file), "utf-8"))
        .filter((site) => {
          const fixture =
            site.type === "unresolved" ? `${file} ${site.value}` : "";
          if (fixtures.includes(fixture)) {
            matchedFixtures.add(fixture);
            return false;
          }
          return true;
        })
        .map((site) =>
          preloadFinding({
            file,
            site,
            exists: (candidate) => existsSync(path.join(repoRoot, candidate)),
            registered: preloads,
            resolvePackage,
          }),
        )
        .filter((finding) => finding !== null),
    );
    expect(disagreements).toEqual([]);
    expect([...matchedFixtures].toSorted()).toEqual(fixtures.toSorted());
  });
});
