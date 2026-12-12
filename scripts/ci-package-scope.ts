import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import {
  MessageChannel,
  type MessagePort,
  receiveMessageOnPort,
  Worker,
  workerData,
} from "node:worker_threads";

import { compareCodeUnit } from "../packages/collation/src/collation";
import { childExitStatus } from "../packages/scripts/src/child-exit-status";
import { checkPoolRegistryPath } from "./ci-check-pool-registry";
import { GENERATORS } from "./generated-files";
import {
  buildRootInputs,
  isPackageChangelog,
  LANDING_PACKAGE,
  parseLockfile,
  workspaceClosure,
} from "./landing-deploy-scope";
import {
  maskSourceNonCode,
  readCallArguments,
  readLiteralCallOptions,
  readStringLiterals,
  readTestInputs,
} from "./test-input-readers";
import { flattenWorkflowSteps } from "./workflow-steps";

const ROOT = path.resolve(import.meta.dir, "..");
const GLOBAL =
  /(?:^|\/)(?:package\.json|tsconfig[^/]*|bun\.lockb?|bunfig\.toml|\.npmrc|turbo\.json)$|^(?:patches|\.github)\//u;
const CONTENT =
  /^(?:\.ai|\.agents|\.claude)\/|(?:^|\/)(?:AGENTS|GEMINI|SKILL)\.md$|^docs\/(?:changelog|policies)\//u;
const MARKDOWN = /\.mdx?$/u;
const MARKDOWN_INPUT_DECLARATION =
  /\bconst\s+(CI_MARKDOWN_READER_INPUTS(?:_[A-Za-z_$][\w$]*)?)\b/gu;
export const markdownReaderInputNames = (code: string) =>
  !code.includes("CI_MARKDOWN_READER_INPUTS")
    ? []
    : [...code.matchAll(MARKDOWN_INPUT_DECLARATION)].flatMap((match) =>
        match[1] === undefined ? [] : [match[1]],
      );
const PROVENANCE = /^(?:\.provenance\.yml$|provenance\/)/u;

const matches = (file: string, pattern: string) =>
  file === pattern || new Bun.Glob(pattern).match(file);

class MarkdownReaderDeclarationError extends Error {
  override name = "MarkdownReaderDeclarationError";
  readonly _tag = "MarkdownReaderDeclarationError";
}

// Bind loader patterns to actual imports; quoted fixture source declares none.
type SourceCall = { callee: string; call: string; start: number };
const astroMarkdownInputs = (
  sourceCalls: readonly SourceCall[],
  file: string,
): string[] => {
  const patterns: string[] = [];
  const workspace = /^(?:apps|packages)\//u.test(file)
    ? file.split("/").slice(0, 2).join("/")
    : ".";
  let calls = 0;
  for (const { callee, call } of sourceCalls) {
    if (callee !== "glob") {
      continue;
    }
    calls += 1;
    const options = readLiteralCallOptions(call);
    const pattern = options?.get("pattern");
    const base = options?.get("base");
    if (options?.size === 2 && pattern !== undefined && base !== undefined) {
      patterns.push(path.posix.join(workspace, base, pattern));
    } else {
      throw new MarkdownReaderDeclarationError(
        `${file}: Astro glob must declare a literal Markdown pattern and base`,
      );
    }
  }
  if (calls === 0) {
    throw new MarkdownReaderDeclarationError(
      `${file}: Astro Markdown reader has no resolvable glob call`,
    );
  }
  return patterns;
};

type MarkdownReader = {
  file: string;
  inputs: readonly string[];
} & (
  | { kind: "module" }
  | { kind: "check"; command: readonly string[] }
  | { kind: "unresolved" }
);

const READER_PACKAGE_CHECKS = {
  module: true,
  check: false,
  unresolved: true,
} as const satisfies Record<MarkdownReader["kind"], boolean>;

const READ_CALLS = new Set(["readFileSync", "readFile"]);
const DIRECTORY_CALLS = new Set(["readdirSync", "readdir", "Glob"]);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

type PathExpressionOptions = {
  expression: string;
  code: string;
  source: string;
  file: string;
  seen?: Set<string>;
  temporaryFactories: ReadonlySet<string>;
};
type PathExpressionResult =
  | { kind: "repository"; value: string }
  | { kind: "external" }
  | { kind: "unresolved"; prefix?: string };

type IdentifierPathOptions = PathExpressionOptions & {
  resolve: (options: PathExpressionOptions) => PathExpressionResult;
};

type IdentifierBindings = {
  source: string;
  code: string;
  names: Set<string>;
  expressions: Map<string, readonly string[] | undefined>;
};
type NamedImport = {
  local: string | undefined;
  original: string | undefined;
  target: string;
};
type ImportedModule = { source: string; code: string; file: string };
// Following one identifier visits its own file and every module it imports,
// so a batch revisits the same files and names many times. Each batch parses
// each file's bindings and named imports and reads each imported module once;
// fixture roots change between censuses, so nothing outlives one.
type CensusMemo = {
  bindings: Map<string, IdentifierBindings>;
  imports: Map<string, readonly NamedImport[]>;
  modules: Map<string, ImportedModule | undefined>;
};
let censusMemo: CensusMemo | undefined;
let identifierBindingCache: IdentifierBindings | undefined;

const identifierBindings = (source: string, code: string) => {
  const cached = censusMemo?.bindings.get(source) ?? identifierBindingCache;
  if (cached?.source === source && cached.code === code) {
    return cached;
  }
  const bindings: IdentifierBindings = {
    source,
    code,
    names: new Set(
      Array.from(code.matchAll(/\bconst\s+(\w+)/gu), (match) => match[1] ?? ""),
    ),
    expressions: new Map(),
  };
  identifierBindingCache = bindings;
  censusMemo?.bindings.set(source, bindings);
  return bindings;
};

const identifierExpressions = ({
  expression: text,
  code,
  source,
}: Pick<PathExpressionOptions, "expression" | "code" | "source">):
  readonly string[] | undefined => {
  const { expressions: cache, names } = identifierBindings(source, code);
  if (cache.has(text)) {
    return cache.get(text);
  }
  if (!names.has(text) && /^\w+$/u.test(text)) {
    return [];
  }
  const expressions: string[] = [];
  for (const declaration of code.matchAll(
    new RegExp(`\\bconst\\s+${text}\\b`, "gu"),
  )) {
    const tail = source
      .slice(declaration.index + declaration[0].length)
      .trimStart();
    if (!tail.startsWith("=") && !tail.startsWith(":")) {
      continue;
    }
    const start =
      code.indexOf("=", declaration.index + declaration[0].length) + 1;
    const end = code.indexOf(";", start);
    if (start === 0 || end === -1) {
      cache.set(text, undefined);
      return undefined;
    }
    expressions.push(source.slice(start, end));
  }
  cache.set(text, expressions);
  return expressions;
};

type ExpressionReferenceOptions = Pick<
  PathExpressionOptions,
  "expression" | "code" | "source" | "seen"
> & {
  matchesExpression: (expression: string) => boolean;
  root?: string | undefined;
  file?: string | undefined;
};

type ImportedConstantOptions = {
  root: string;
  file: string;
  source: string;
  code: string;
  name: string;
};
const namedImports = (file: string, source: string, code: string) => {
  const imports: NamedImport[] = [];
  for (const declaration of source.matchAll(
    /\bimport\s*\{([^}]+)\}\s*from\s*["'](\.[^"']+)["']/gu,
  )) {
    if (!code.slice(declaration.index).startsWith("import")) {
      continue;
    }
    const target = path.posix.join(
      path.posix.dirname(file),
      declaration[2] ?? "",
    );
    for (const binding of (declaration[1] ?? "").split(",")) {
      const [original, separator, alias] = binding.trim().split(/\s+/u);
      imports.push({
        local: separator === "as" ? alias : original,
        original,
        target,
      });
    }
  }
  return imports;
};

const importedModule = (root: string, target: string) => {
  const importedFile = [
    target,
    ...[".ts", ".tsx", ".js", ".mjs", ".cjs"].map(
      (extension) => `${target}${extension}`,
    ),
  ].find(
    (candidate) =>
      path.posix.extname(candidate) !== "" &&
      existsSync(path.join(root, candidate)),
  );
  if (importedFile === undefined) {
    return undefined;
  }
  const source = readFileSync(path.join(root, importedFile), "utf-8");
  return { source, code: maskSourceNonCode(source), file: importedFile };
};

const importedConstants = ({
  root,
  file,
  source,
  code,
  name,
}: ImportedConstantOptions) => {
  const memo = censusMemo;
  const importsKey = `${root}\0${file}`;
  let imports = memo?.imports.get(importsKey);
  if (imports === undefined) {
    imports = namedImports(file, source, code);
    memo?.imports.set(importsKey, imports);
  }
  const constants: (ImportedModule & { expression: string })[] = [];
  for (const { local, original, target } of imports) {
    if (local !== name || original === undefined || target.startsWith("../")) {
      continue;
    }
    const moduleKey = `${root}\0${target}`;
    let imported: ImportedModule | undefined;
    if (memo?.modules.has(moduleKey) === true) {
      imported = memo.modules.get(moduleKey);
    } else {
      imported = importedModule(root, target);
      memo?.modules.set(moduleKey, imported);
    }
    if (imported !== undefined) {
      constants.push({ expression: original, ...imported });
    }
  }
  return constants;
};

const expressionReferences = ({
  expression,
  code,
  source,
  seen = new Set<string>(),
  matchesExpression,
  root,
  file,
}: ExpressionReferenceOptions): boolean => {
  if (matchesExpression(expression)) {
    return true;
  }
  for (const identifier of maskSourceNonCode(expression).matchAll(
    /\b[A-Za-z_$][\w$]*\b/gu,
  )) {
    const name = identifier[0];
    const key = `${file ?? ""}#${name}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const initializers = identifierExpressions({
      expression: name,
      code,
      source,
    });
    if (
      initializers?.some((initializer) =>
        expressionReferences({
          expression: initializer,
          code,
          source,
          seen,
          matchesExpression,
          root,
          file,
        }),
      )
    ) {
      return true;
    }
    if (root !== undefined && file !== undefined) {
      for (const imported of importedConstants({
        root,
        file,
        source,
        code,
        name,
      })) {
        if (
          expressionReferences({ ...imported, root, seen, matchesExpression })
        ) {
          return true;
        }
      }
    }
  }
  return false;
};

const identifierPath = ({
  expression: text,
  resolve,
  code,
  source,
  file,
  temporaryFactories,
  seen = new Set<string>(),
}: IdentifierPathOptions): PathExpressionResult => {
  if (seen.has(text)) {
    return { kind: "unresolved" };
  }
  seen.add(text);
  const results: PathExpressionResult[] = [];
  const expressions = identifierExpressions({ expression: text, code, source });
  if (expressions === undefined) {
    return { kind: "unresolved" };
  }
  for (const expression of expressions) {
    // Plain object and array constants cannot be filesystem path arguments.
    // Identically named data in another scope must not obscure a real path.
    if (/^[{[]/u.test(expression.trim())) {
      continue;
    }
    results.push(
      resolve({
        expression,
        code,
        source,
        file,
        seen: new Set(seen),
        temporaryFactories,
      }),
    );
  }
  const [first, ...rest] = results;
  if (
    first === undefined ||
    rest.some((result) => JSON.stringify(result) !== JSON.stringify(first))
  ) {
    return { kind: "unresolved" };
  }
  return first;
};

const memberPath = (options: PathExpressionOptions): PathExpressionResult => {
  const [object, property] = options.expression.split(".");
  if (object === undefined || property === undefined) {
    return { kind: "unresolved" };
  }
  return identifierPath({
    ...options,
    expression: object,
    resolve: ({ expression: initializer }) => {
      const value = initializer.trim();
      const open = value.indexOf("(");
      if (open === -1) {
        return { kind: "unresolved" };
      }
      return options.temporaryFactories.has(
        `${value.slice(0, open)}.${property}`,
      )
        ? { kind: "external" }
        : { kind: "unresolved" };
    },
  });
};

// Resolve the expression a read actually receives. Temporary fixture roots
// stay outside the repository; their Markdown files are not CI source inputs.
const pathExpression = ({
  expression,
  code,
  source,
  file,
  seen = new Set<string>(),
  temporaryFactories,
}: PathExpressionOptions): PathExpressionResult => {
  const text = expression.trim().replace(/^await\s+/u, "");
  if (text === "import.meta.dir" || text === "import.meta.dirname") {
    return { kind: "repository", value: path.posix.dirname(file) };
  }
  if (text === "process.cwd()") {
    return { kind: "repository", value: "." };
  }
  if (IDENTIFIER.test(text)) {
    return identifierPath({
      resolve: pathExpression,
      expression: text,
      code,
      source,
      file,
      temporaryFactories,
      seen,
    });
  }
  if (/^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/u.test(text)) {
    return memberPath({
      expression: text,
      code,
      source,
      file,
      temporaryFactories,
      seen,
    });
  }
  const literal = readStringLiterals(text);
  const value = literal.at(0)?.value;
  if (
    (text.startsWith('"') || text.startsWith("'") || text.startsWith("`")) &&
    literal.length === 1 &&
    text.at(-1) === text.at(0) &&
    value !== undefined
  ) {
    return { kind: "repository", value };
  }
  const open = text.indexOf("(");
  if (open === -1 || !text.endsWith(")")) {
    return { kind: "unresolved" };
  }
  const callee = text.slice(0, open).trim();
  const args = readCallArguments(text.slice(open));
  if (
    ["mkdtempSync", "mkdtemp", "tmpdir"].includes(callee) ||
    temporaryFactories.has(callee)
  ) {
    return { kind: "external" };
  }
  if (callee === "fileURLToPath") {
    const target = args.at(0);
    return target === undefined
      ? { kind: "unresolved" }
      : pathExpression({
          expression: target,
          code,
          source,
          file,
          temporaryFactories,
          seen,
        });
  }
  if (callee === "new URL" && args.at(1) === "import.meta.url") {
    const target = args.at(0);
    if (target === undefined) {
      return { kind: "unresolved" };
    }
    const resolved = pathExpression({
      expression: target,
      code,
      source,
      file,
      seen,
      temporaryFactories,
    });
    if (resolved.kind !== "repository") {
      return resolved;
    }
    return {
      kind: "repository",
      value: path.posix.join(path.posix.dirname(file), resolved.value),
    };
  }
  if (!["join", "resolve"].includes(callee.split(".").at(-1) ?? "")) {
    return { kind: "unresolved" };
  }
  const parts: string[] = [];
  for (const arg of args) {
    const resolved = pathExpression({
      expression: arg,
      code,
      source,
      file,
      seen: new Set(seen),
      temporaryFactories,
    });
    if (resolved.kind !== "repository") {
      if (resolved.kind === "unresolved" && parts.length > 0) {
        return { kind: "unresolved", prefix: path.posix.join(...parts) };
      }
      return resolved;
    }
    parts.push(resolved.value);
  }
  return { kind: "repository", value: path.posix.join(...parts) };
};

// One READDIR declaration covers every listing in the file. An empty list
// attests that no Markdown is consumed through those entries, including
// readFileSync(path.join(dir, entry)) where the extension is unknown.
// The census does not trace entry flow. Explicit Markdown reads and globs
// still need their own paths or general CI_MARKDOWN_READER_INPUTS metadata.
const READDIR_PREFIX = "CI_MARKDOWN_READER_INPUTS_READDIR_";
const directoryInputName = (code: string, file: string) => {
  const names = markdownReaderInputNames(code).filter((name) =>
    name.startsWith(READDIR_PREFIX),
  );
  if (names.length > 1) {
    throw new MarkdownReaderDeclarationError(
      `${file}: only one ${READDIR_PREFIX} declaration is allowed per file`,
    );
  }
  return names.at(0);
};

const declaredMarkdownInputs = (
  options: PathExpressionOptions,
): readonly string[] | undefined => {
  const { expression, source, code, file } = options;
  const text = expression.trim();
  if (text.startsWith("[")) {
    const end = text.lastIndexOf("]");
    const tail = text.slice(end + 1).trim();
    if (end === -1 || (tail !== "" && tail !== "as const")) {
      throw new MarkdownReaderDeclarationError(
        `${file}: Markdown reader inputs must be a static path list`,
      );
    }
    return readCallArguments(`(${text.slice(1, end)})`).map((entry) => {
      const codeExpression = maskSourceNonCode(entry).trim();
      const literals = readStringLiterals(entry);
      let input = entry;
      if (IDENTIFIER.test(codeExpression)) {
        input = codeExpression;
      } else if (codeExpression === "" && literals.length === 1) {
        input = JSON.stringify(literals.at(0)?.value);
      }
      const resolved = pathExpression({ ...options, expression: input });
      if (resolved.kind !== "repository") {
        throw new MarkdownReaderDeclarationError(
          `${file}: Markdown reader input is unresolved: ${entry}`,
        );
      }
      return resolved.value.includes("*") ||
        path.posix.extname(resolved.value) !== ""
        ? resolved.value
        : `${resolved.value}/**`;
    });
  }
  if (
    !IDENTIFIER.test(text) ||
    options.seen?.has(text) ||
    (options.seen !== undefined && text.startsWith(READDIR_PREFIX))
  ) {
    throw new MarkdownReaderDeclarationError(
      `${file}: Markdown reader input declaration is unresolved: ${text}`,
    );
  }
  const seen = new Set(options.seen);
  seen.add(text);
  // Reader metadata names may include their owner to avoid shared public exports.
  const names =
    text === "CI_MARKDOWN_READER_INPUTS"
      ? [...new Set(markdownReaderInputNames(code))].filter(
          (name) => !name.startsWith(READDIR_PREFIX),
        )
      : [text];
  const expressions: string[] = [];
  for (const name of names) {
    const values = identifierExpressions({ expression: name, code, source });
    if (values === undefined) {
      return undefined;
    }
    expressions.push(...values);
  }
  const results = expressions.map((value) =>
    declaredMarkdownInputs({ ...options, expression: value, seen }),
  );
  const first = results.at(0);
  if (first === undefined) {
    return undefined;
  }
  if (
    results.some((value) => JSON.stringify(value) !== JSON.stringify(first))
  ) {
    throw new MarkdownReaderDeclarationError(
      `${file}: Markdown reader declarations disagree: ${text}`,
    );
  }
  return first;
};

type GlobPathResult =
  PathExpressionResult | { kind: "declared"; inputs: readonly string[] };

type GlobPathOptions = PathExpressionOptions & {
  target: string;
  call: string;
  start: number;
};
const globPath = ({
  target,
  call,
  start,
  source,
  code,
  file,
  temporaryFactories,
}: GlobPathOptions): GlobPathResult => {
  const extension = target.slice(target.lastIndexOf(".") + 1);
  if (
    /^(?:[A-Za-z0-9]+|\{[A-Za-z0-9,]+\})$/u.test(extension) &&
    !extension
      .replaceAll(/[{}]/gu, "")
      .split(",")
      .some((value) => value === "md" || value === "mdx")
  ) {
    return { kind: "external" };
  }
  const scan = /^\s*\.scan(?:Sync)?\s*\(/u.exec(
    source.slice(start + call.length),
  );
  if (scan === null) {
    return { kind: "repository", value: target };
  }
  const options = readCallArguments(
    source.slice(start + call.length + scan[0].length - 1),
  ).at(0);
  const optionText = options?.trim() ?? "";
  const objectOptions = optionText.startsWith("{") && optionText.endsWith("}");
  const fields = objectOptions
    ? readCallArguments(`(${optionText.slice(1, -1)})`)
    : [];
  const staticOptions =
    objectOptions &&
    fields.every((field) => /^[A-Za-z_$][\w$]*(?:\s*:|$)/u.test(field.trim()));
  const cwd = fields.find((field) => /^\s*cwd(?:\s*:|\s*$)/u.test(field));
  if (options === undefined || (staticOptions && cwd === undefined)) {
    return { kind: "repository", value: target };
  }
  let directoryExpression = "<unresolved scan options>";
  if (staticOptions && cwd !== undefined) {
    const colon = cwd.indexOf(":");
    directoryExpression = cwd.slice(colon === -1 ? 0 : colon + 1);
  }
  const directory = pathExpression({
    expression: directoryExpression,
    code,
    source,
    file,
    temporaryFactories,
  });
  if (directory.kind === "repository") {
    return {
      kind: "repository",
      value: path.posix.join(directory.value, target),
    };
  }
  if (directory.kind === "external" || directory.prefix !== undefined) {
    return directory;
  }
  const inputs = declaredMarkdownInputs({
    expression: "CI_MARKDOWN_READER_INPUTS",
    code,
    source,
    file,
    temporaryFactories,
  });
  if (inputs !== undefined && inputs.length > 0) {
    return { kind: "declared", inputs };
  }
  throw new MarkdownReaderDeclarationError(
    `${file}: Markdown glob scan has an unresolved cwd; declare CI_MARKDOWN_READER_INPUTS`,
  );
};

const readerCommand = (
  root: string,
  file: string,
): readonly string[] | undefined => {
  if (file.startsWith("scripts/") && /\.test\.[cm]?[jt]sx?$/u.test(file)) {
    return ["bun", "test", file];
  }
  const packageFile = path.join(root, "package.json");
  if (!existsSync(packageFile)) {
    return undefined;
  }
  const config: unknown = JSON.parse(readFileSync(packageFile, "utf-8"));
  if (typeof config !== "object" || config === null || !("scripts" in config)) {
    return undefined;
  }
  const scripts = config.scripts;
  if (typeof scripts !== "object" || scripts === null) {
    return undefined;
  }
  // Only direct commands qualify: a chained package script may run unrelated
  // generators or write files. A computed command needs an owner declaration.
  for (const [name, command] of Object.entries(scripts)) {
    if (!name.startsWith("check:") || typeof command !== "string") {
      continue;
    }
    const words = command.trim().split(/\s+/u);
    if (
      words.at(0) === "bun" &&
      words.at(1) === file &&
      words.every((word) => !/[;&|$`]/u.test(word))
    ) {
      return words;
    }
  }
  return undefined;
};

// A computed reader can certify its owning direct check without selecting
// the rest of its package. Its adjacent input declaration remains the contract.
const declaredMarkdownReaderCommand = ({
  source,
  code,
  file,
  temporaryFactories,
}: Pick<
  PathExpressionOptions,
  "source" | "code" | "file" | "temporaryFactories"
>): readonly string[] | undefined => {
  const expressions = identifierExpressions({
    expression: "CI_MARKDOWN_READER_COMMAND",
    source,
    code,
  });
  if (expressions === undefined || expressions.length === 0) {
    return undefined;
  }
  const commands = expressions.map((expression) =>
    readStringLiterals(expression),
  );
  const literal = commands.at(0)?.at(0)?.value;
  if (
    expressions.some(
      (expression) => maskSourceNonCode(expression).trim() !== "",
    ) ||
    literal === undefined ||
    commands.some(
      (command) => command.length !== 1 || command.at(0)?.value !== literal,
    )
  ) {
    throw new MarkdownReaderDeclarationError(
      `${file}: Markdown reader command must be one static direct command`,
    );
  }
  const words = literal.trim().split(/\s+/u);
  if (
    words.at(0) !== "bun" ||
    words.at(1) !== file ||
    words.some((word) => /[;&|$`]/u.test(word)) ||
    (declaredMarkdownInputs({
      expression: "CI_MARKDOWN_READER_INPUTS",
      source,
      code,
      file,
      temporaryFactories,
    })?.length ?? 0) === 0
  ) {
    throw new MarkdownReaderDeclarationError(
      `${file}: Markdown reader command must run its declared owner directly`,
    );
  }
  return words;
};

const SOURCE_DIRECTORIES = [
  "scripts",
  "apps",
  "packages",
  ".oxlint-plugins",
  ".claude",
] as const;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/u;
// All reader shapes contain a literal token. Check these before running
// the full expressions across large source files.
const READER_SOURCE_TOKENS = [
  "readFile",
  "readText",
  "readdir",
  "spawnSync",
  "Bun.file",
  "Bun.Glob",
  "astro/loaders",
  "CI_MARKDOWN_READER_INPUTS",
  '.md"',
  ".md'",
  '.mdx"',
  ".mdx'",
] as const;
export const isReaderSource = (source: string) =>
  /\b(?:readFileSync|readFile|readText|readdirSync|readdir|spawnSync|Bun\.(?:file|Glob))\b/u.test(
    source,
  ) ||
  source.includes("astro/loaders") ||
  /\bconst\s+CI_MARKDOWN_READER_INPUTS(?:_[A-Za-z_$][\w$]*)?\b/u.test(source) ||
  /\b(?:from|import)\s*["'][^"'\n]+\.mdx?["']/u.test(source);

const trackedSourceFiles = (root: string) => {
  const tracked = Bun.spawnSync(["git", "ls-files", "-z"], {
    maxBuffer: 2 ** 30,
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (tracked.exitCode !== 0) {
    return undefined;
  }
  return tracked.stdout
    .toString()
    .split("\0")
    .filter(
      (file) =>
        SOURCE_DIRECTORIES.some((directory) =>
          file.startsWith(`${directory}/`),
        ) && SOURCE_FILE.test(file),
    );
};

const readerSource = (
  root: string,
  file: string,
  selection: "all" | "candidates",
) => {
  let source: string;
  try {
    source = readFileSync(path.join(root, file), "utf-8");
  } catch (error) {
    // git ls-files includes unstaged deletions. Explicit lists remain strict.
    if (
      selection === "candidates" &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return undefined;
    }
    throw error;
  }
  return selection === "all" ||
    READER_SOURCE_TOKENS.some((token) => source.includes(token))
    ? source
    : undefined;
};

export const readerCandidateFiles = (root: string) =>
  sourceFiles(root).filter(
    (file) => readerSource(root, file, "candidates") !== undefined,
  );

const sourceFiles = (root: string): readonly string[] => {
  // Tracked sources avoid traversing installed dependency trees. Temporary
  // repositories in selector tests have no Git metadata and use a small glob.
  const tracked = trackedSourceFiles(root);
  if (tracked !== undefined) {
    return tracked;
  }
  // Gitlinks belong to a separate source repository. An exported checkout
  // must enumerate the same first-party files as git ls-files above.
  const modules = path.join(root, ".gitmodules");
  const gitlinks = existsSync(modules)
    ? readFileSync(modules, "utf-8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("path ="))
        .map((line) => line.slice("path =".length).trim())
    : [];
  return [
    ...new Bun.Glob(
      "{scripts,apps,packages,.oxlint-plugins,.claude}/**/*.{ts,tsx,js,mjs,cjs}",
    ).scanSync({ cwd: root, onlyFiles: true }),
  ].filter(
    (file) => !gitlinks.some((gitlink) => file.startsWith(`${gitlink}/`)),
  );
};

const sourceFunctionBodies = (code: string) => {
  const functions: {
    name: string;
    body: string;
    parameters: (string | undefined)[];
  }[] = [];
  for (const match of code.matchAll(
    /\b(?:function|const)\s+([A-Za-z_$][\w$]*)/gu,
  )) {
    const start = match.index + match[0].length;
    const tail = code.slice(start);
    let bodyStart: number;
    if (match[0].startsWith("const")) {
      const arrow = tail.indexOf("=>");
      const end = tail.indexOf(";");
      if (arrow === -1 || (end !== -1 && arrow > end)) {
        continue;
      }
      bodyStart = start + arrow + 2;
    } else {
      bodyStart = code.indexOf("{", start);
    }
    while (/\s/u.test(code.charAt(bodyStart)) && bodyStart < code.length) {
      bodyStart += 1;
    }
    if (bodyStart === -1) {
      continue;
    }
    let end = code.indexOf(";", bodyStart);
    if (code.charAt(bodyStart) === "{") {
      let depth = 1;
      end = bodyStart + 1;
      while (end < code.length && depth > 0) {
        if (code.charAt(end) === "{") {
          depth += 1;
        } else if (code.charAt(end) === "}") {
          depth -= 1;
        }
        end += 1;
      }
    }
    functions.push({
      name: match[1] ?? "",
      parameters: code.slice(start, bodyStart).includes("(")
        ? readCallArguments(
            code
              .slice(start, bodyStart)
              .slice(code.slice(start, bodyStart).indexOf("(")),
          ).map((argument) => /^\s*([A-Za-z_$][\w$]*)\b/u.exec(argument)?.[1])
        : [
            /[=]\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/u.exec(
              code.slice(start, bodyStart),
            )?.[1],
          ],
      body: code.slice(bodyStart, end === -1 ? code.length : end),
    });
  }
  return functions;
};

const temporaryPathFactories = (
  functions: ReturnType<typeof sourceFunctionBodies>,
) => {
  const factories = new Set<string>();
  for (const { name, body } of functions) {
    const returns = [...body.matchAll(/\breturn\s+([A-Za-z_$][\w$]*)\s*;/gu)];
    const objects = [...body.matchAll(/\breturn\s*\{([^{}]*)\}\s*;/gu)];
    if (
      objects.length > 0 &&
      objects.length === [...body.matchAll(/\breturn\b/gu)].length
    ) {
      const fields = readCallArguments(`(${objects.at(0)?.[1] ?? ""})`);
      for (const field of fields) {
        const property = field.trim();
        if (
          !IDENTIFIER.test(property) ||
          !objects.every((object) =>
            readCallArguments(`(${object[1] ?? ""})`).some(
              (value) => value.trim() === property,
            ),
          )
        ) {
          continue;
        }
        const declarations = [
          ...body.matchAll(new RegExp(`\\bconst\\s+${property}\\s*=`, "gu")),
        ];
        if (
          declarations.length > 0 &&
          declarations.every((declaration) =>
            /^\s*mkdtemp(?:Sync)?\s*\(/u.test(
              body.slice(declaration.index + declaration[0].length),
            ),
          )
        ) {
          factories.add(`${name}.${property}`);
        }
      }
    }
    if (
      returns.length === 0 ||
      returns.length !== [...body.matchAll(/\breturn\b/gu)].length
    ) {
      continue;
    }
    if (
      returns.every((match) => {
        const declarations = [
          ...body.matchAll(
            new RegExp(`\\bconst\\s+${match[1] ?? ""}\\s*=`, "gu"),
          ),
        ];
        return (
          declarations.length > 0 &&
          declarations.every((declaration) =>
            /^\s*mkdtemp(?:Sync)?\s*\(/u.test(
              body.slice(declaration.index + declaration[0].length),
            ),
          )
        );
      })
    ) {
      factories.add(name);
    }
  }
  return factories;
};

const filesystemReadBindings = (
  source: string,
  code: string,
  functions: ReturnType<typeof sourceFunctionBodies>,
) => {
  const reads = new Map([...READ_CALLS].map((name) => [name, new Set([0])]));
  for (const match of source.matchAll(
    /import\s*\{([^}]+)\}\s*from\s*["'](?:node:)?fs(?:\/promises)?["']/gu,
  )) {
    if (!code.slice(match.index).startsWith("import")) {
      continue;
    }
    for (const binding of (match[1] ?? "").split(",")) {
      const [name, separator, alias] = binding.trim().split(/\s+/u);
      if (READ_CALLS.has(name ?? "")) {
        reads.set(
          separator === "as" ? (alias ?? "") : (name ?? ""),
          new Set([0]),
        );
      }
    }
  }

  // Follow argument positions to a fixed point, so nested/reordered wrappers
  // cannot hide a real filesystem path behind an options parameter.
  while (true) {
    const before = [...reads.values()].reduce(
      (sum, positions) => sum + positions.size,
      0,
    );
    for (const { name, body, parameters } of functions) {
      for (const [index, parameter] of parameters.entries()) {
        if (parameter === undefined || reads.get(name)?.has(index)) {
          continue;
        }
        const forwarded = [...reads].some(([read, positions]) =>
          [...body.matchAll(new RegExp(`\\b${read}\\s*\\(`, "gu"))].some(
            (call) => {
              const arguments_ = readCallArguments(
                body.slice(call.index + read.length),
              );
              return [...positions].some((position) => {
                const argument = arguments_.at(position);
                return (
                  argument !== undefined &&
                  expressionReferences({
                    expression: argument,
                    code,
                    source,
                    matchesExpression: (value) =>
                      new RegExp(`\\b${parameter}\\b`, "u").test(
                        maskSourceNonCode(value),
                      ),
                  })
                );
              });
            },
          ),
        );
        if (forwarded) {
          const positions = reads.get(name) ?? new Set<number>();
          positions.add(index);
          reads.set(name, positions);
        }
      }
    }
    const after = [...reads.values()].reduce(
      (sum, positions) => sum + positions.size,
      0,
    );
    if (before === after) {
      break;
    }
  }
  return reads;
};

type FilesystemReadArgumentsOptions = {
  call: string;
  callee: string;
  isBunFile: boolean;
  isDirectory: boolean;
  reads: ReadonlyMap<string, ReadonlySet<number>>;
};
const filesystemReadArguments = ({
  call,
  callee,
  isBunFile,
  isDirectory,
  reads,
}: FilesystemReadArgumentsOptions) => {
  const positions =
    isBunFile || isDirectory
      ? new Set([0])
      : (reads.get(callee) ?? new Set([0]));
  return readCallArguments(call).filter((_, index) => positions.has(index));
};

const markdownPolicyReader = (step: unknown): MarkdownReader | undefined => {
  if (
    typeof step !== "object" ||
    step === null ||
    !("if" in step) ||
    !("run" in step) ||
    typeof step.if !== "string" ||
    typeof step.run !== "string"
  ) {
    return undefined;
  }
  if (
    !step.if.includes("steps.install.outcome == 'success'") ||
    step.if.includes("package_checks_required")
  ) {
    return undefined;
  }
  if (!("name" in step) || typeof step.name !== "string") {
    throw new MarkdownReaderDeclarationError(
      ".github/workflows/ci.yml: policy reader has no name",
    );
  }
  return {
    file: `.github/workflows/ci.yml:ci-checks-policy:${step.name}`,
    kind: "check",
    inputs: ["**/*.md", "**/*.mdx"],
    command: ["bash", "-e", "-c", step.run],
  };
};

// These existing policy guards run after install independently of package
// scope. Derive their commands from the owning workflow, so the docs job cannot
// drift from their normal CI execution or omit a newly added policy guard.
const markdownPolicyReaders = (root: string): readonly MarkdownReader[] => {
  const workflowFile = path.join(root, ".github/workflows/ci.yml");
  if (!existsSync(workflowFile)) {
    return [];
  }
  const workflow: unknown = Bun.YAML.parse(readFileSync(workflowFile, "utf-8"));
  if (
    typeof workflow !== "object" ||
    workflow === null ||
    !("jobs" in workflow)
  ) {
    throw new MarkdownReaderDeclarationError(
      ".github/workflows/ci.yml: missing policy job declarations",
    );
  }
  const jobs = workflow.jobs;
  if (
    typeof jobs !== "object" ||
    jobs === null ||
    !("ci-checks-policy" in jobs)
  ) {
    throw new MarkdownReaderDeclarationError(
      ".github/workflows/ci.yml: missing ci-checks-policy",
    );
  }
  const job = jobs["ci-checks-policy"];
  if (
    typeof job !== "object" ||
    job === null ||
    !("steps" in job) ||
    !Array.isArray(job.steps)
  ) {
    throw new MarkdownReaderDeclarationError(
      ".github/workflows/ci.yml: missing policy steps",
    );
  }
  const readers: MarkdownReader[] = [];
  const steps = flattenWorkflowSteps(job.steps, (pool) =>
    readFileSync(path.join(root, checkPoolRegistryPath(pool)), "utf-8"),
  );
  for (const step of steps) {
    const reader = markdownPolicyReader(step);
    if (reader !== undefined) {
      readers.push(reader);
    }
  }
  return readers;
};

// Git's unanchored pathspec *.md reaches every tracked directory.
const gitMarkdownInputs = (callee: string, call: string): readonly string[] => {
  if (callee !== "spawnSync") {
    return [];
  }
  const values = readStringLiterals(call).map(({ value }) => value);
  if (values.at(0) !== "git" || values.at(1) !== "grep") {
    return [];
  }
  return values
    .filter((value) => MARKDOWN.test(value))
    .map((value) => (value.startsWith("*.") ? `**/${value}` : value));
};

type UnresolvedReadOptions = PathExpressionOptions & {
  policyReaders: readonly MarkdownReader[];
};
const unresolvedReadInputs = ({
  policyReaders,
  ...options
}: UnresolvedReadOptions): readonly string[] => {
  // Existing unconditional policy checks declare all Markdown inputs and
  // execute the same reader in the docs job.
  if (
    policyReaders.some(
      (reader) =>
        reader.kind === "check" &&
        reader.command.some((part) =>
          part.split(/\s+/u).includes(options.file),
        ),
    )
  ) {
    return [];
  }
  const inputs = declaredMarkdownInputs({
    ...options,
    expression: "CI_MARKDOWN_READER_INPUTS",
  });
  // An explicit empty list declares that dynamic reads consume no Markdown.
  // Literal reads are still collected separately and cannot be hidden by it.
  if (inputs !== undefined) {
    return inputs;
  }
  throw new MarkdownReaderDeclarationError(
    `${options.file}: Markdown read has an unresolved path expression: ${options.expression}`,
  );
};

type MarkdownReaderOptions = Pick<
  PathExpressionOptions,
  "source" | "code" | "file" | "temporaryFactories"
> & {
  root: string;
  importsFs: boolean;
  inputs: Set<string>;
  unresolvedInputs: Set<string>;
  moduleInput: boolean;
};
const retainedMarkdownReader = ({
  root,
  importsFs,
  inputs,
  unresolvedInputs,
  moduleInput,
  source,
  code,
  file,
  temporaryFactories,
}: MarkdownReaderOptions): MarkdownReader | undefined => {
  if (
    importsFs ||
    source.includes("Bun.file") ||
    markdownReaderInputNames(code).length > 0
  ) {
    const declared = declaredMarkdownInputs({
      expression: "CI_MARKDOWN_READER_INPUTS",
      code,
      source,
      file,
      temporaryFactories,
    });
    if (declared !== undefined) {
      for (const input of declared) {
        inputs.add(input);
      }
      if (declared.length > 0) {
        unresolvedInputs.add("CI_MARKDOWN_READER_INPUTS");
      }
    }
  }
  if (inputs.size > 0) {
    const declaredCommand = declaredMarkdownReaderCommand({
      source,
      code,
      file,
      temporaryFactories,
    });
    const command = declaredCommand ?? readerCommand(root, file);
    const reader = { file, inputs: [...inputs] };
    if (declaredCommand !== undefined) {
      return { ...reader, kind: "check", command: declaredCommand };
    } else if (unresolvedInputs.size > 0) {
      return { ...reader, kind: "unresolved" };
    } else if (moduleInput || /^(?:apps|packages)\//u.test(file)) {
      return { ...reader, kind: "module" };
    } else if (command !== undefined) {
      return { ...reader, kind: "check", command };
    }
    return { ...reader, kind: "unresolved" };
  }
  // Preserve negative declarations in the census, so its declaration coverage
  // invariant also verifies readers that explicitly consume no Markdown.
  if (markdownReaderInputNames(code).length > 0) {
    return { file, inputs: [], kind: "unresolved" };
  }
  return undefined;
};

let rootReaders: readonly MarkdownReader[] | undefined;
type FinalizeMarkdownReadersOptions = {
  root: string;
  sourceFileOrder: readonly string[] | undefined;
  readers: MarkdownReader[];
};
const finalizeMarkdownReaders = ({
  root,
  sourceFileOrder,
  readers,
}: FinalizeMarkdownReadersOptions) => {
  readers.sort((left, right) => compareCodeUnit(left.file, right.file));
  if (root === ROOT && sourceFileOrder === undefined) {
    rootReaders = readers;
  }
  return readers;
};
type ReaderPathOptions = Omit<GlobPathOptions, "target"> & {
  callee: string;
  isGlob: boolean;
  directoryInputs: readonly string[] | undefined;
};

const resolveReaderPath = ({
  callee,
  isGlob,
  directoryInputs,
  ...options
}: ReaderPathOptions): GlobPathResult => {
  if (
    (callee === "readdir" || callee === "readdirSync") &&
    directoryInputs !== undefined
  ) {
    return { kind: "declared", inputs: directoryInputs };
  }
  const resolved = pathExpression(options);
  return isGlob && resolved.kind === "repository"
    ? globPath({ ...options, target: resolved.value })
    : resolved;
};

type ReaderBatch = {
  selection: "all" | "candidates";
  root: string;
  files: readonly string[];
  policyReaders: readonly MarkdownReader[];
};
const scanReaderBatch = ({
  root,
  files,
  policyReaders,
  selection,
}: ReaderBatch): ReaderReply => {
  const readers: MarkdownReader[] = [];
  const ts = new Bun.Transpiler({ loader: "ts" });
  const tsx = new Bun.Transpiler({ loader: "tsx" });
  const scanFile = (file: string) => {
    const raw = readerSource(root, file, selection);
    if (raw === undefined) {
      return;
    }
    const source = raw.replace(/^#![^\n]*/u, "");
    if (!isReaderSource(source)) {
      return;
    }
    const imports = (
      file.endsWith("tsx") || file.endsWith("jsx") ? tsx : ts
    ).scanImports(source);
    const inputs = new Set<string>();
    let moduleInput = false;
    const unresolvedInputs = new Set<string>();
    for (const { path: imported } of imports) {
      if (MARKDOWN.test(imported)) {
        if (!imported.startsWith(".")) {
          throw new MarkdownReaderDeclarationError(
            `${file}: Markdown import needs a resolvable repository path: ${imported}`,
          );
        }
        inputs.add(path.posix.join(path.posix.dirname(file), imported));
        moduleInput = true;
      }
    }
    const calls: SourceCall[] = [];
    const code = maskSourceNonCode(source, (callee, call, start) => {
      if (callee !== undefined) {
        calls.push({ callee, call, start });
      }
    });
    if (
      source.includes("astro/loaders") &&
      imports.some(({ path: imported }) => imported === "astro/loaders")
    ) {
      for (const input of astroMarkdownInputs(calls, file)) {
        inputs.add(input);
      }
      moduleInput = true;
    }
    const importsFs = imports.some(({ path: imported }) =>
      ["node:fs", "node:fs/promises", "fs", "fs/promises"].includes(imported),
    );
    const hasTemporaryPaths = code.includes("mkdtemp");
    const functions =
      importsFs || hasTemporaryPaths ? sourceFunctionBodies(code) : [];
    const temporaryFactories = temporaryPathFactories(
      hasTemporaryPaths ? functions : [],
    );
    const reads = importsFs
      ? filesystemReadBindings(source, code, functions)
      : new Map<string, Set<number>>();
    // A directory listing can discover modules without consuming every file.
    // Only an explicit readdir declaration replaces inferred subtrees. Literal
    // file reads and globs still contribute their own inputs.
    const directoryDeclaration = directoryInputName(code, file);
    const directoryInputs =
      directoryDeclaration === undefined
        ? undefined
        : declaredMarkdownInputs({
            expression: directoryDeclaration,
            code,
            source,
            file,
            temporaryFactories,
          });
    const collectCall = ({ callee, call, start }: SourceCall) => {
      const prefix = source.slice(Math.max(0, start - 30), start);
      const isBunFile = callee === "file" && prefix.endsWith("Bun.file");
      const isGlob = callee === "Glob" && prefix.endsWith("Bun.Glob");
      const isRead =
        callee === "file" ? isBunFile : reads.has(callee) && importsFs;
      const isDirectory = DIRECTORY_CALLS.has(callee) && (importsFs || isGlob);
      if (isRead || isDirectory) {
        for (const argument of filesystemReadArguments({
          call,
          callee,
          isBunFile,
          isDirectory,
          reads,
        })) {
          const resolved = resolveReaderPath({
            expression: argument,
            callee,
            isGlob,
            directoryInputs,
            call,
            start,
            source,
            code,
            file,
            temporaryFactories,
          });
          if (resolved.kind === "declared") {
            for (const input of resolved.inputs) {
              inputs.add(input);
            }
            unresolvedInputs.add(argument);
            continue;
          }
          if (
            isDirectory &&
            resolved.kind === "unresolved" &&
            resolved.prefix !== undefined
          ) {
            inputs.add(`${resolved.prefix}/**`);
            unresolvedInputs.add(argument);
            continue;
          }
          const target =
            resolved.kind === "repository" ? resolved.value : undefined;
          if (
            target !== undefined &&
            !target.includes("\n") &&
            (MARKDOWN.test(target) || isDirectory)
          ) {
            inputs.add(
              isDirectory && !target.includes("*")
                ? `${target}/**`
                : target.replace(/^(?:\.\.\/)+/u, ""),
            );
          } else if (
            resolved.kind === "unresolved" &&
            expressionReferences({
              expression: argument,
              code,
              source,
              root,
              file,
              matchesExpression: (value) =>
                readStringLiterals(value).some((literal) =>
                  MARKDOWN.test(literal.value),
                ),
            })
          ) {
            const declared = unresolvedReadInputs({
              expression: argument,
              code,
              source,
              file,
              temporaryFactories,
              policyReaders,
            });
            for (const input of declared) {
              inputs.add(input);
            }
            if (declared.length > 0) {
              unresolvedInputs.add(argument);
            }
          }
        }
      }
      for (const input of gitMarkdownInputs(callee, call)) {
        inputs.add(input);
      }
    };
    for (const call of calls) {
      collectCall(call);
    }
    const reader = retainedMarkdownReader({
      root,
      importsFs,
      inputs,
      unresolvedInputs,
      moduleInput,
      source,
      code,
      file,
      temporaryFactories,
    });
    if (reader !== undefined) {
      readers.push(reader);
    }
  };
  for (const [index, file] of files.entries()) {
    try {
      scanFile(file);
    } catch (error) {
      return {
        index,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { readers };
};

type ReaderReply =
  { readers: MarkdownReader[] } | { index: number; error: string };
type ReaderJob = ReaderBatch & {
  kind: "markdown-census";
  port: MessagePort;
  done: Int32Array;
};
const runReaderJob = ({ port, done, ...batch }: ReaderJob) => {
  censusMemo = { bindings: new Map(), imports: new Map(), modules: new Map() };
  try {
    port.postMessage(scanReaderBatch(batch));
  } finally {
    Atomics.store(done, 0, 1);
    Atomics.notify(done, 0);
    port.close();
  }
};

const startReaderJob = (batch: ReaderBatch) => {
  const { port1, port2 } = new MessageChannel();
  const done = new Int32Array(new SharedArrayBuffer(4));
  let worker: Worker;
  try {
    worker = new Worker(import.meta.filename, {
      workerData: {
        kind: "markdown-census",
        ...batch,
        port: port2,
        done,
      } satisfies ReaderJob,
      transferList: [port2],
    });
  } catch (error) {
    port1.close();
    port2.close();
    throw error;
  }
  return {
    worker,
    port: port1,
    finish(): ReaderReply {
      // The selectors are synchronous. Bound the wait in case worker startup fails.
      if (Atomics.wait(done, 0, 0, 30_000) !== "timed-out") {
        const reply: ReaderReply | undefined =
          receiveMessageOnPort(port1)?.message;
        if (reply !== undefined) {
          return reply;
        }
      }
      throw new MarkdownReaderDeclarationError(
        "Markdown census worker unavailable",
      );
    },
  };
};

type CensusOptions = { filesPerBatch?: number; parallelism?: number };

const collectMarkdownReaders = (
  root: string,
  sourceFileOrder: readonly string[] | undefined,
  { filesPerBatch = 1000, parallelism = availableParallelism() }: CensusOptions,
) => {
  const policyReaders = markdownPolicyReaders(root);
  const files = sourceFileOrder ?? sourceFiles(root);
  const readers: MarkdownReader[] = [...policyReaders];
  // Interleave directories so large packages spread across batches. Small
  // fixture trees stay on the calling thread.
  const count = Math.max(
    1,
    Math.min(6, parallelism, Math.ceil(files.length / filesPerBatch)),
  );
  const batch = (index: number): ReaderBatch => ({
    selection: sourceFileOrder === undefined ? "candidates" : "all",
    root,
    policyReaders,
    files: count === 1 ? files : files.filter((_, i) => i % count === index),
  });
  const jobs: ReturnType<typeof startReaderJob>[] = [];
  try {
    for (let index = 1; index < count; index++) {
      const job = startReaderJob(batch(index));
      jobs.push(job);
      job.worker.unref();
    }
    const replies = [
      scanReaderBatch(batch(0)),
      ...jobs.map((job) => job.finish()),
    ];
    let first: { position: number; error: string } | undefined;
    for (const [offset, reply] of replies.entries()) {
      if ("readers" in reply) {
        readers.push(...reply.readers);
      } else {
        // Invert the interleaving to recover sequential diagnostic order.
        const position = reply.index * count + offset;
        if (first === undefined || position < first.position) {
          first = { position, error: reply.error };
        }
      }
    }
    if (first !== undefined) {
      throw new MarkdownReaderDeclarationError(first.error);
    }
  } finally {
    for (const { port, worker } of jobs) {
      port.close();
      worker.terminate().catch((error: unknown) => {
        process.emitWarning(
          `Markdown census worker termination failed: ${String(error)}`,
        );
      });
    }
  }
  for (const [owner, inputs] of readTestInputs(root)) {
    const markdown = inputs.filter(
      (input) => MARKDOWN.test(input) || input.startsWith("docs/"),
    );
    if (markdown.length > 0) {
      readers.push({
        file: `test-input:${owner}`,
        inputs: markdown,
        kind: "module",
      });
    }
  }
  // Explicit Markdown generator inputs/outputs are semantic contracts. Broad
  // source-tree cache inputs are not evidence that a generator reads Markdown.
  for (const generator of GENERATORS) {
    const inputs = [...generator.inputs, ...generator.outputs].filter((input) =>
      MARKDOWN.test(input),
    );
    if (inputs.length > 0) {
      readers.push({
        file: `generator:${generator.id}`,
        inputs,
        kind: "module",
      });
    }
  }
  return finalizeMarkdownReaders({ root, sourceFileOrder, readers });
};

export const markdownReaders = (
  root = ROOT,
  sourceFileOrder?: readonly string[],
  options: CensusOptions = {},
): readonly MarkdownReader[] => {
  // Fixture roots remain uncached so tests can change their declarations.
  const cached = sourceFileOrder === undefined ? rootReaders : undefined;
  if (root === ROOT && cached !== undefined) {
    return cached;
  }
  const outerMemo = censusMemo;
  censusMemo = { bindings: new Map(), imports: new Map(), modules: new Map() };
  try {
    return collectMarkdownReaders(root, sourceFileOrder, options);
  } finally {
    censusMemo = outerMemo;
  }
};

export const hasDeclaredMarkdownReader = (file: string, root = ROOT) =>
  markdownReaders(root).some(
    (reader) =>
      !reader.file.startsWith(".github/workflows/ci.yml:ci-checks-policy:") &&
      reader.inputs.some((input) => matches(file, input)),
  );

// Code-point order without a collation package: the scope planner runs
// before dependencies are installed.
const compareCodePoints = (left: string, right: string) => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

export const markdownChecks = ({
  changed,
  root = ROOT,
}: ScopeOptions): readonly (readonly string[])[] => {
  const checks = new Map<string, readonly string[]>();
  for (const reader of markdownReaders(root)) {
    if (
      !changed.some((file) =>
        reader.inputs.some((input) => matches(file, input)),
      )
    ) {
      continue;
    }
    if (reader.kind !== "check") {
      throw new MarkdownReaderDeclarationError(
        `${reader.file}: Markdown consumer has no isolated check command`,
      );
    }
    checks.set(JSON.stringify(reader.command), reader.command);
  }
  // Readers come in file-listing order, which varies by filesystem; the plan
  // is ordered by command so the same change always yields the same checks.
  return [...checks.entries()]
    .toSorted(([left], [right]) => compareCodePoints(left, right))
    .map(([, command]) => command);
};

type ScopeOptions = {
  changed: readonly string[];
  root?: string | undefined;
};
// Parsing dominates; keyed by file text, an edited lockfile or turbo config
// is parsed again while repeated plans over one revision parse it once.
const parsedLocks = new Map<string, ReturnType<typeof parseLockfile>>();
const parsedTurbo = new Map<string, unknown>();
const readPackageScopeInputs = (root: string) => {
  const lockText = readFileSync(path.join(root, "bun.lock"), "utf-8");
  const turboText = readFileSync(path.join(root, "turbo.json"), "utf-8");
  if (!parsedLocks.has(lockText)) {
    parsedLocks.set(lockText, parseLockfile(Bun.JSONC.parse(lockText)));
  }
  if (!parsedTurbo.has(turboText)) {
    parsedTurbo.set(turboText, Bun.JSONC.parse(turboText));
  }
  return {
    lock: parsedLocks.get(lockText),
    turbo: parsedTurbo.get(turboText),
  };
};
export const requiresPackageChecks = ({
  changed,
  root = ROOT,
}: ScopeOptions): boolean => {
  try {
    if (
      changed.some(
        (file) =>
          GLOBAL.test(file) ||
          PROVENANCE.test(file) ||
          !MARKDOWN.test(file) ||
          CONTENT.test(file),
      )
    ) {
      return true;
    }
    if (changed.length === 0) {
      return false;
    }
    for (const reader of markdownReaders(root)) {
      if (
        !changed.some((file) =>
          reader.inputs.some((input) => matches(file, input)),
        )
      ) {
        continue;
      }
      if (reader.kind === "unresolved") {
        throw new MarkdownReaderDeclarationError(
          `${reader.file}: Markdown consumer has no isolated check command`,
        );
      }
      if (READER_PACKAGE_CHECKS[reader.kind]) {
        return true;
      }
    }
    return false;
  } catch (error) {
    console.error("Package scope unavailable; running package checks", error);
    return true;
  }
};

export const requiresLandingBuild = ({
  changed,
  root = ROOT,
}: ScopeOptions): boolean => {
  try {
    if (
      changed.some(
        (file) =>
          GLOBAL.test(file) ||
          file === "VERSION" ||
          !/\.(?:[cm]?[jt]sx?|css|scss|html|mdx?|json|ya?ml|svg|png|jpe?g|webp|gif|avif|woff2?|ttf|txt|sql|rs|toml|sh|py|go|astro)$/u.test(
            file,
          ),
      )
    ) {
      return true;
    }
    const { lock, turbo } = readPackageScopeInputs(root);
    if (lock === undefined) {
      return true;
    }
    const closure = workspaceClosure(lock, LANDING_PACKAGE);
    if (closure === undefined) {
      return true;
    }
    for (const directory of closure.workspaceDirectories) {
      const workspace = lock.workspaces[directory];
      if (workspace === undefined) {
        return true;
      }
      for (const kind of ["dependencies", "devDependencies"]) {
        const dependencies = workspace[kind];
        if (dependencies === undefined) {
          continue;
        }
        if (typeof dependencies !== "object" || dependencies === null) {
          return true;
        }
        if (
          Object.keys(dependencies).some(
            (name) => lock.packages[name] === undefined,
          )
        ) {
          return true;
        }
      }
    }
    const inputs = buildRootInputs(turbo, LANDING_PACKAGE);
    // An absent task/input declaration cannot prove the landing is unaffected.
    if (inputs.length === 0) {
      return true;
    }
    return changed.some(
      (file) =>
        (!isPackageChangelog(file) &&
          [...closure.workspaceDirectories].some(
            (directory) =>
              file === directory || file.startsWith(`${directory}/`),
          )) ||
        inputs.some((input) => matches(file, input)),
    );
  } catch (error) {
    console.error("Landing scope unavailable; building landing", error);
    return true;
  }
};

export const requiresDesktopBrowser = ({
  changed,
  root = ROOT,
}: ScopeOptions): boolean => {
  try {
    if (changed.some((file) => GLOBAL.test(file))) {
      return true;
    }
    const { lock, turbo } = readPackageScopeInputs(root);
    if (lock === undefined) {
      return true;
    }
    const closure = workspaceClosure(lock, "@stll/desktop");
    if (closure === undefined) {
      return true;
    }
    for (const directory of closure.workspaceDirectories) {
      const workspace = lock.workspaces[directory];
      if (workspace === undefined) {
        return true;
      }
      for (const kind of [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
      ]) {
        const dependencies = workspace[kind];
        if (dependencies === undefined) {
          continue;
        }
        if (
          typeof dependencies !== "object" ||
          dependencies === null ||
          Array.isArray(dependencies)
        ) {
          return true;
        }
        if (
          Object.keys(dependencies).some(
            (name) => lock.packages[name] === undefined,
          )
        ) {
          return true;
        }
      }
    }
    if (typeof turbo !== "object" || turbo === null || !("tasks" in turbo)) {
      return true;
    }
    const tasks = turbo.tasks;
    if (
      typeof tasks !== "object" ||
      tasks === null ||
      !("@stll/desktop#test:browser" in tasks)
    ) {
      return true;
    }
    const task = tasks["@stll/desktop#test:browser"];
    if (typeof task !== "object" || task === null || !("inputs" in task)) {
      return true;
    }
    const inputs = task.inputs;
    if (
      !Array.isArray(inputs) ||
      inputs.length === 0 ||
      inputs.some((input) => typeof input !== "string")
    ) {
      return true;
    }
    const rootInputs = inputs
      .filter(
        (input): input is string =>
          typeof input === "string" && input.startsWith("$TURBO_ROOT$/"),
      )
      .map((input) => input.slice("$TURBO_ROOT$/".length));
    return changed.some(
      (file) =>
        (!MARKDOWN.test(file) ||
          requiresPackageChecks({ root, changed: [file] })) &&
        ([...closure.workspaceDirectories].some(
          (directory) => file === directory || file.startsWith(`${directory}/`),
        ) ||
          rootInputs.some((input) => matches(file, input))),
    );
  } catch (error) {
    console.error(
      "Desktop browser scope unavailable; running desktop browsers",
      error,
    );
    return true;
  }
};

if (workerData?.kind === "markdown-census") {
  runReaderJob(workerData);
} else if (import.meta.main) {
  const [kind, ...changed] = process.argv.slice(2);
  let required = true;
  if (kind === "--package-checks") {
    required = requiresPackageChecks({ changed });
  } else if (kind === "--run-markdown-checks") {
    const files: unknown = JSON.parse(
      process.env["CHANGED_MARKDOWN"] ?? "null",
    );
    if (
      !Array.isArray(files) ||
      !files.every((file) => typeof file === "string" && MARKDOWN.test(file))
    ) {
      throw new MarkdownReaderDeclarationError(
        "Changed Markdown must be a JSON array of Markdown paths",
      );
    }
    for (const command of markdownChecks({ changed: files })) {
      console.log(`Markdown consumer: ${command.join(" ")}`);
      const result = Bun.spawnSync([...command], {
        maxBuffer: 2 ** 30,
        cwd: ROOT,
        stdout: "inherit",
        stderr: "inherit",
      });
      if (childExitStatus(result) !== 0) {
        process.exit(childExitStatus(result));
      }
    }
    process.exit(0);
  } else if (kind === "--markdown-checks") {
    console.log(JSON.stringify(markdownChecks({ changed })));
    process.exit(0);
  } else if (kind === "--desktop-browser") {
    required = requiresDesktopBrowser({ changed });
  } else if (kind === "--landing-build") {
    required = requiresLandingBuild({ changed });
  }
  console.log(String(required));
}
