// Convention ratchet guard.
//
// Compare the tracked working tree to a measured Git merge-base export. Every metric
// tightens by default; increases require exact, justified PR allowances.
// Per-file metrics fund each file separately. Both trees use the current
// registry, so new counters measure the base rather than inheriting an
// editable budget. No baseline write is required.
//
// Modes:
//   bun scripts/ratchet.ts                 report counts vs merge base
//   bun scripts/ratchet.ts --check         fail on any unfunded increase
//     --base <commit>                      explicit comparison revision
//     --head <commit>                      measure this commit, not the worktree
//     RATCHET_BASE_REF                      CI comparison revision
//   bun scripts/ratchet.ts --self-test     prove counter and gate behavior
//
// Add counters to RATCHET_METRICS with a stable id and a file or repo scope;
// add self-test fixtures proving their counts. New counters scan both trees.
// Suppression rules retain independent budgets and the security waiver ledger.

import { panic, Result } from "better-result";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { analyse } from "scslre";

import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";

import {
  isPublicReadPathModule,
  retainsPromise,
} from "../.oxlint-plugins/retained-promise-sites.ts";
import { MODEL_OPERATION_NAMES } from "../apps/api/src/lib/ai-generation/model-operation-registry";
import { GRADED_HANDLER_CODE_REASON } from "../apps/api/src/lib/errors/graded-handler-codes";
import { VALIDATION_ERROR_STATUSES } from "../apps/api/src/mcp/validation-statuses";
import { GENERIC_FAILURE_TEXT_KEYS } from "../apps/web/src/lib/errors/generic-failure-texts";
import * as mimeTypeOwner from "../packages/api-contract/src/mime-types";
import { MCP_CONNECT_WEIGHT_DIRECTORY } from "../packages/scripts/src/generated-files";
import {
  listCommitBlobs,
  readBlobs,
  readRevisionFiles,
} from "../packages/scripts/src/git-objects";
import {
  trackedPaths,
  untrackedPaths,
} from "../packages/scripts/src/git-tracked-paths";
import {
  type CallExpression,
  type EcmaScriptModule,
  type Expression,
  isObjectLiteralProperty,
  isTypeSyntax,
  type JSXAttributeName,
  type Node,
  type ObjectExpression,
  type ObjectProperty,
  type Program,
  type StaticImportEntry,
  type StaticMemberExpression,
  type TSAsExpression,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { treeBaseRevision } from "../packages/scripts/src/tree-base-revision";
import { countDbAwaitInLoopDirectives } from "./db-await-in-loop";
import {
  collectLintDirectives,
  isResidualDirective,
  suppressesRule,
  suppressionMetricId,
  suppressionTrends,
  TRACKED_SUPPRESSION_RULES,
  type TrackedRule,
} from "./lint-suppressions";
import {
  isApiProductionModule,
  isOutboundProductionModule,
  LOCAL_MODULE_CAPABILITIES,
  outboundTransportReferences,
  readTransportFreeSubpaths,
  repositoryReader,
} from "./outbound-transport-ownership";
import {
  ROOT_CONNECTION_DOORS,
  STATUS_TRANSITION_OWNERSHIP,
} from "./ownership";
import modelRequestSendMode from "./ownership/model-request-send-mode";
import {
  memoizeRecent,
  parseSyntax,
  type SyntaxDialect,
  syntaxDialect,
} from "./parse-memo";
import { isPublishedPackageFile } from "./published-packages";
import { localRatchetInputs, measuredBase } from "./ratchet-base-cache";
import { RATCHET_SOURCE_RE } from "./ratchet-sources";
import {
  isResultConventionExcludedFile,
  RESULT_CONVENTION_SOURCE_GLOBS,
} from "./result-boundary-globs";
import {
  countRootConnectionImports,
  countRootConnectionShapes,
  countRootConnectionTypeImports,
} from "./root-connection-shapes";
import { schemaIntrospectionPaths } from "./schema-introspection";
import {
  ALL_SOURCE_GLOBS,
  isExcludedSource,
  isExcludedTestInclusiveSource,
} from "./source-globs";
import {
  statusWriteCalls,
  unmanagedTransitionTables,
} from "./status-write-shapes";
import { countTestDatabaseHandleCasts } from "./test-database-handle-casts";
import { countUnboundedScalingAssertions } from "./unbounded-scaling-assertions";
import { countUndeclaredApiClientWrites } from "./undeclared-api-client-writes";
import {
  countUnsignalledSkips,
  isExcludedSkipSource,
  UNSIGNALLED_SKIP_SOURCE_GLOBS,
} from "./unsignalled-skip";
import { countWaitsInsideAct } from "./waits-inside-act";

const SCRIPTS_DIR = import.meta.dir;
const REPO_ROOT = path.resolve(SCRIPTS_DIR, "..");
const INSTRUCTION_ENFORCEMENT_LEDGER_REL =
  "scripts/instruction-enforcement-ledger.json";

// The single owners of a transport: callers reach fetch, Bun SQL, SQS, APNs
// HTTP/2 and OAuth resource clients through them, so their own acquisition is
// the capability, not a legacy site.
const TRANSPORT_OWNER_MODULES: ReadonlySet<string> = new Set([
  "apps/api/src/lib/auth/oauth-token-verification.ts",
  "apps/api/src/lib/safe-outbound-fetch.ts",
  "apps/api/src/lib/observability/operator-endpoint-fetch.ts",
  "apps/api/src/db/sql-client.ts",
  "apps/api/src/lib/email/sns-queue-drain.ts",
  "apps/api/src/lib/push/apns-client.ts",
  // Builds the OpenAI-compatible SDK client, bound to safe outbound fetch.
  "apps/api/src/lib/openai-compatible/transport.ts",
]);

// Shared source globs + exclusions for the app-source metrics.
const APP_SOURCE_GLOBS = [
  "apps/api/src/**/*.{ts,tsx}",
  "apps/web/src/**/*.{ts,tsx}",
] as const;

const isExcludedFromResultConventionMetrics = (file: string): boolean =>
  isExcludedSource(file) ||
  file.includes("/specs/") ||
  isResultConventionExcludedFile(file);

// --- Source tree ------------------------------------------------------------
// Every metric scans the same checkout, so each distinct glob is walked once
// and each file is read once, however many metrics select it.

// A disk scan skips hidden entries; `Bun.Glob.match` does not.
const HIDDEN_PATH = /(?:^|\/)\./u;

type SourceTree = {
  readonly root: string;
  readonly role: MeasurementRole;
  readonly trackedFiles?: ReadonlySet<string> | undefined;
  /** The only files of the tree: globs match these and never walk the disk. */
  readonly onlyFiles?: readonly string[] | undefined;
  readonly globs: Map<string, readonly string[]>;
  readonly contents: Map<string, string>;
};

export const openSourceTree = (
  root: string,
  { role = "head", trackedFiles }: Omit<ScanOptions, "metrics"> = {},
): SourceTree => ({
  root,
  role,
  trackedFiles,
  globs: new Map(),
  contents: new Map(),
});

const globFiles = (tree: SourceTree, glob: string): readonly string[] => {
  const cached = tree.globs.get(glob);
  if (cached !== undefined) {
    return cached;
  }
  const matcher = new Bun.Glob(glob);
  const files =
    tree.onlyFiles === undefined
      ? [...matcher.scanSync(tree.root)].filter(
          (rel) =>
            tree.trackedFiles === undefined || tree.trackedFiles.has(rel),
        )
      : tree.onlyFiles.filter(
          (rel) => !HIDDEN_PATH.test(rel) && matcher.match(rel),
        );
  tree.globs.set(glob, files);
  return files;
};

const readSource = (tree: SourceTree, rel: string): string => {
  const cached = tree.contents.get(rel);
  if (cached !== undefined) {
    return cached;
  }
  const content = readFileSync(path.join(tree.root, rel), "utf-8");
  tree.contents.set(rel, content);
  return content;
};

// --- Counters ---------------------------------------------------------------
// All counters take raw file text and return a per-file occurrence count. Most
// are line-oriented; syntax-sensitive counters use the TypeScript tree when a
// lexical scan cannot distinguish type syntax from value expressions.

// Lines that are pure comments (JSDoc `*`, `//`, `/* ... */` openers).
const COMMENT_LINE = /^\s*(?:\/\/|\*|\/\*)/u;
// --- String/template literal and comment stripping --------------------------
// A regex counter scanning raw line text cannot tell "as" the type-assertion
// keyword from "as" the English word sitting inside a string, a stray `//`
// inside a string (e.g. a URL) must not be mistaken for a comment tail, and a
// quote inside a comment must not be mistaken for a string. Every lexical
// counter below scans lines from one char-by-char pass that tracks literal and
// comment state together, carrying only the minimal state needed to survive a
// template literal or block comment that spans multiple lines.
//
// Trade-off: `${...}` interpolation inside a template literal is NOT parsed
// specially — the whole template span up to the next unescaped backtick is
// blanked, interpolation included. A cast written inside an interpolation
// (`` `${x as T}` ``) is therefore missed, and a backtick nested inside an
// interpolation (`` `${`nested`}` ``) is not handled correctly. Both are rare
// in practice; a lexer that tracks interpolation nesting (itself possibly
// containing new strings/templates) would no longer be "cheap" or
// "line-based". Accepted, documented fidelity limit — same spirit as the
// other known limitations called out in the self-test fixtures below.
const BLANKED_LITERAL = " ";

// Index of the next unescaped `quote` at or after `from`, or -1.
const findUnescapedQuote = (
  line: string,
  from: number,
  quote: string,
): number => {
  for (let i = from; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\") {
      i += 1; // skip the escaped character, whatever it is
      continue;
    }
    if (ch === quote) {
      return i;
    }
  }
  return -1;
};

type LexState = {
  readonly inTemplate: boolean;
  readonly inBlockComment: boolean;
};

const LEX_START: LexState = { inTemplate: false, inBlockComment: false };

// Characters that can open a literal or a comment.
const LEXICAL_CHARACTER = /['"`/]/u;

type LexedLine = {
  /** Literal contents blanked; comments kept verbatim. */
  readonly blanked: string;
  /** Also without the trailing `//` comment. */
  readonly stripped: string;
  /** Also without block comments. */
  readonly code: string;
};

// One pass over a line that tracks literal and comment state together, so a
// quote inside a comment (`the model's`, a doc-comment code span) never opens
// a literal that would blank the real code after it, and a `//` inside a
// string never truncates the line. Literal contents become a single space, so
// word boundaries around a literal still hold; an open template literal or
// block comment carries into the next line.
const lexLine = (
  raw: string,
  state: LexState,
): { line: LexedLine; state: LexState } => {
  // Most lines in the tree hold no literal or comment at all. Returning those
  // untouched is what keeps the whole-tree counters (duplicate-token-blocks
  // above all) affordable.
  if (
    !state.inTemplate &&
    !state.inBlockComment &&
    !LEXICAL_CHARACTER.test(raw)
  ) {
    return { line: { blanked: raw, stripped: raw, code: raw }, state };
  }

  let blanked = "";
  let stripped = "";
  let code = "";
  let { inTemplate, inBlockComment } = state;
  let i = 0;
  while (i < raw.length) {
    if (inTemplate) {
      const close = findUnescapedQuote(raw, i, "`");
      if (close === -1) {
        break;
      }
      blanked += BLANKED_LITERAL;
      stripped += BLANKED_LITERAL;
      code += BLANKED_LITERAL;
      i = close + 1;
      inTemplate = false;
      continue;
    }
    if (inBlockComment) {
      const close = raw.indexOf("*/", i);
      const end = close === -1 ? raw.length : close + 2;
      blanked += raw.slice(i, end);
      stripped += raw.slice(i, end);
      i = end;
      inBlockComment = close === -1;
      continue;
    }
    const ch = raw[i] ?? "";
    if (ch === "'" || ch === '"' || ch === "`") {
      const close = findUnescapedQuote(raw, i + 1, ch);
      if (close === -1) {
        // Unterminated: a template literal legitimately continues on the
        // next line; an unterminated '/" is invalid JS, blank defensively.
        inTemplate = ch === "`";
        break;
      }
      blanked += BLANKED_LITERAL;
      stripped += BLANKED_LITERAL;
      code += BLANKED_LITERAL;
      i = close + 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      blanked += raw.slice(i);
      break;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      blanked += "/*";
      stripped += "/*";
      i += 2;
      inBlockComment = true;
      continue;
    }
    blanked += ch;
    stripped += ch;
    code += ch;
    i += 1;
  }
  return {
    line: { blanked, stripped, code },
    state: { inTemplate, inBlockComment },
  };
};

// The lexical counters below all scan the same lexed lines of a file, so the
// lexer runs once per file rather than once per counter.
type LexedFile = {
  readonly blanked: readonly string[];
  readonly stripped: readonly string[];
  readonly code: readonly string[];
};

const recentLexedFiles = memoizeRecent<LexedFile>(2);

const lexFile = (content: string): LexedFile =>
  recentLexedFiles(content, () => {
    const blanked: string[] = [];
    const stripped: string[] = [];
    const code: string[] = [];
    let state = LEX_START;
    for (const raw of content.split("\n")) {
      const lexed = lexLine(raw, state);
      state = lexed.state;
      blanked.push(lexed.line.blanked);
      stripped.push(lexed.line.stripped);
      code.push(lexed.line.code);
    }
    return { blanked, stripped, code };
  });

// Every line with string and template literal contents blanked.
const literalBlankedLines = (content: string): readonly string[] =>
  lexFile(content).blanked;

// The same lines with their trailing `//` comment dropped.
const literalStrippedLines = (content: string): readonly string[] =>
  lexFile(content).stripped;

// The same lines with block comments removed as well.
const codeLines = (content: string): readonly string[] => lexFile(content).code;

// The nodes under `node`, not `node` itself.
const walkChildren = (node: Node, visit: (node: Node) => unknown): void => {
  walk(node, (child) => (child === node ? undefined : visit(child)));
};

const isConstAssertion = (node: TSAsExpression): boolean =>
  node.typeAnnotation.type === "TSTypeReference" &&
  node.typeAnnotation.typeName.type === "Identifier" &&
  node.typeAnnotation.typeName.name === "const";

const countAsCasts: FileCounter = (content, { file }) => {
  const { program } = parseSyntax({ fileName: file, text: content });
  let total = 0;

  const visit = (node: Node): "skip-children" | undefined => {
    if (node.type !== "TSAsExpression") {
      return undefined;
    }
    if (isConstAssertion(node)) {
      walkChildren(node.expression, visit);
      return "skip-children";
    }
    total += 1;
    const operand = node.expression;
    walkChildren(
      operand.type === "TSAsExpression" &&
        operand.typeAnnotation.type === "TSUnknownKeyword"
        ? operand.expression
        : operand,
      visit,
    );
    return "skip-children";
  };

  walk(program, visit);
  return total;
};

const isNumberLiteral = (node: Node): boolean =>
  node.type === "Literal" &&
  (typeof node.value === "number" || typeof node.value === "bigint");

// A string, number, bigint, boolean or null literal, or a signed number.
const isObviousNumericCoercionLiteral = (node: Node): boolean => {
  let expression = node;
  while (expression.type === "ParenthesizedExpression") {
    expression = expression.expression;
  }
  if (expression.type === "Literal") {
    return !("regex" in expression);
  }
  if (expression.type === "TemplateLiteral") {
    return expression.expressions.length === 0;
  }
  return (
    expression.type === "UnaryExpression" &&
    (expression.operator === "+" || expression.operator === "-") &&
    isNumberLiteral(expression.argument)
  );
};

const NUMBER_PARSERS: ReadonlySet<string> = new Set(["parseInt", "parseFloat"]);

// `object.name`: a member read by a plain name, not `object[key]` or
// `object.#name`.
const isPropertyAccess = (node: Node): node is StaticMemberExpression =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.property.type === "Identifier";

const isIdentifierNamed = (node: Node, name: string): boolean =>
  node.type === "Identifier" && node.name === name;

// `key: value` in an object literal: not a shorthand, method or accessor.
const isPropertyAssignment = (
  node: Node,
  parent: Node | undefined,
): node is ObjectProperty =>
  isObjectLiteralProperty(node, parent) &&
  node.kind === "init" &&
  !node.method &&
  !node.shorthand;

// A string literal's value; a template literal is not one.
const stringLiteralValue = (node: Node): string | null =>
  node.type === "Literal" && typeof node.value === "string" ? node.value : null;

// A key written as a name or a string: `name` or `"name"`.
const keyText = (key: Node): string | null =>
  key.type === "Identifier" ? key.name : stringLiteralValue(key);

const propertyNameText = (
  property: Pick<ObjectProperty, "computed" | "key">,
): string | null => (property.computed ? null : keyText(property.key));

// An identifier spells its name, or writes it with a `\u` escape.
const mayNameIdentifier = (content: string, name: string): boolean =>
  content.includes(name) || content.includes("\\u");

const countRawNumericCoercions: FileCounter = (content, { file }) => {
  if (
    !mayNameIdentifier(content, "Number") &&
    !mayNameIdentifier(content, "parseInt") &&
    !mayNameIdentifier(content, "parseFloat")
  ) {
    return 0;
  }
  const { program } = parseSyntax({ fileName: file, text: content });
  let total = 0;
  walk(program, (node) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const callee = node.callee;
    const isGlobalCoercion =
      callee.type === "Identifier" &&
      (callee.name === "Number" || NUMBER_PARSERS.has(callee.name));
    const isNumberParser =
      isPropertyAccess(callee) &&
      isIdentifierNamed(callee.object, "Number") &&
      NUMBER_PARSERS.has(callee.property.name);
    const argument = node.arguments.at(0);
    if (
      (isGlobalCoercion || isNumberParser) &&
      argument !== undefined &&
      !isObviousNumericCoercionLiteral(argument)
    ) {
      total += 1;
    }
  });
  return total;
};

const RAW_NUMERIC_COERCION_SOURCE_GLOBS = [
  "apps/*/src/**/*.{ts,tsx}",
  "packages/*/src/**/*.{ts,tsx}",
] as const;

const isExcludedRawNumericCoercionSource = (file: string): boolean =>
  isExcludedSource(file) ||
  file.includes("/scripts/") ||
  file.includes("/evals/") ||
  file === "packages/agent-input/src/numeric-token.ts";

const TEXT_DECODER_CONSTRUCTORS: ReadonlySet<string> = new Set([
  "TextDecoder",
  "TextDecoderStream",
]);

// Buffer#toString encodings that read bytes as text without refusing any.
const LENIENT_BUFFER_ENCODINGS: ReadonlySet<string> = new Set([
  "utf-8",
  "latin1",
  "binary",
]);

// One per lenient reading of bytes as text: `new TextDecoder(…)` or
// `new TextDecoderStream(…)` without a literal `fatal: true` option, and
// `.toString("utf-8" | "latin1" | "binary")`. Each turns bytes it
// cannot read into U+FFFD or reads them in a fixed charset instead of
// refusing them. On a user's file that silently loses a legacy charset;
// such bytes go through `decodeDeclared` (@stll/mojibake), which owns the
// decision.
const countLenientTextDecoders: FileCounter = (content, { file }) => {
  const { program } = parseSyntax({ fileName: file, text: content });
  let total = 0;
  walk(program, (node) => {
    if (node.type === "CallExpression") {
      const encoding = node.arguments.at(0);
      const encodingText =
        encoding === undefined ? null : stringLiteralValue(encoding);
      if (
        isPropertyAccess(node.callee) &&
        node.callee.property.name === "toString" &&
        node.arguments.length === 1 &&
        encodingText !== null &&
        LENIENT_BUFFER_ENCODINGS.has(encodingText.toLowerCase())
      ) {
        total += 1;
      }
      return;
    }
    if (
      node.type !== "NewExpression" ||
      node.callee.type !== "Identifier" ||
      !TEXT_DECODER_CONSTRUCTORS.has(node.callee.name)
    ) {
      return;
    }
    // The last property that can set `fatal` decides it: a later spread may
    // carry `fatal: false`.
    const options = node.arguments.at(1);
    const decidingProperty =
      options?.type === "ObjectExpression"
        ? options.properties.findLast(
            (property) =>
              property.type === "SpreadElement" ||
              (isPropertyAssignment(property, options) &&
                propertyNameText(property) === "fatal"),
          )
        : undefined;
    const fatal =
      decidingProperty === undefined ||
      decidingProperty.type === "SpreadElement"
        ? undefined
        : decidingProperty.value;
    if (fatal?.type !== "Literal" || fatal.value !== true) {
      total += 1;
    }
  });
  return total;
};

const LENIENT_TEXT_DECODER_SOURCE_GLOBS = [
  "apps/*/src/**/*.{ts,tsx}",
  "packages/*/src/**/*.{ts,tsx}",
] as const;

const isExcludedLenientTextDecoderSource = (file: string): boolean =>
  isExcludedSource(file) ||
  file.includes("/scripts/") ||
  file.includes("/evals/") ||
  file.startsWith("packages/mojibake/src/");

// `transition` is also an ordinary word and a discriminator value
// (`kind: "transition"`), so it counts only in a class-list position.
const BARE_TRANSITION_UTILITY = "transition";

const LEGACY_PAINT_TRANSITION_UTILITIES: ReadonlySet<string> = new Set([
  "transition-colors",
  "transition-shadow",
]);

const CLASS_LIST_HELPERS: ReadonlySet<string> = new Set([
  "clsx",
  "cn",
  "cva",
  "twMerge",
]);

// Bindings and attributes such as `className`, `contentClassName`,
// `CARD_CLASS` or `SIZE_CLASS_NAMES`.
const CLASS_LIST_NAME = /class(?:_?names?|es)?$/iu;

type StringPosition = "class-list" | "other";

// A binding or key named like a class list. Computed keys never are.
const isClassListBinding = (name: Node): boolean => {
  const text = keyText(name);
  return text !== null && CLASS_LIST_NAME.test(text);
};

const isClassListHelperCall = (
  node: Node | undefined,
  helper?: string,
): node is CallExpression =>
  node?.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  (helper === undefined
    ? CLASS_LIST_HELPERS.has(node.callee.name)
    : node.callee.name === helper);

const CVA_VARIANTS_KEY = "variants";

// `cva(base, { variants: { size: { sm: "…" } } })`: whether the option at
// `lineage[at]` holds a variant value.
const isCvaVariantValue = (lineage: readonly Node[], at: number): boolean => {
  if (at < 6) {
    return false;
  }
  const [config, variants, sizes, variant, options] = lineage.slice(at - 5, at);
  if (
    config === undefined ||
    variants === undefined ||
    sizes === undefined ||
    variant === undefined ||
    options === undefined ||
    !isPropertyAssignment(variant, sizes) ||
    variant.value !== options ||
    !isPropertyAssignment(variants, config) ||
    variants.value !== sizes ||
    variants.computed ||
    !isIdentifierNamed(variants.key, CVA_VARIANTS_KEY)
  ) {
    return false;
  }
  const call = lineage[at - 6];
  return (
    isClassListHelperCall(call, "cva") &&
    call.arguments.some((argument) => argument === config)
  );
};

const jsxAttributeName = (name: JSXAttributeName): string =>
  name.type === "JSXNamespacedName"
    ? `${name.namespace.name}:${name.name.name}`
    : name.name;

// Parents that pass a value through unchanged.
const CLASS_VALUE_WRAPPERS: ReadonlySet<string> = new Set([
  "ArrayExpression",
  "JSXExpressionContainer",
  "JSXSpreadChild",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TemplateLiteral",
]);

// Whether the node at `lineage[at]` (its ancestors before it) is a class-list
// value: a class-helper argument, a class attribute or binding value, or a
// branch that flows into one unchanged (`&&`/`||`/`??` right operand, ternary
// branch, array element, clsx object key, cva variant value). A comparison
// operand, a switch case or an argument to any other call is not.
const classValuePosition = (
  lineage: readonly Node[],
  at = lineage.length - 1,
): StringPosition => {
  const node = lineage[at];
  const parent = lineage[at - 1];
  if (node === undefined || parent === undefined) {
    return "other";
  }
  const parentPosition = () => classValuePosition(lineage, at - 1);
  if (parent.type === "CallExpression") {
    return isClassListHelperCall(parent) &&
      parent.arguments.some((argument) => argument === node)
      ? "class-list"
      : "other";
  }
  if (parent.type === "JSXAttribute") {
    return CLASS_LIST_NAME.test(jsxAttributeName(parent.name))
      ? "class-list"
      : "other";
  }
  if (CLASS_VALUE_WRAPPERS.has(parent.type)) {
    return parentPosition();
  }
  if (parent.type === "SpreadElement") {
    // An object spread copies keys; it is not a class-list branch.
    return lineage[at - 2]?.type === "ObjectExpression"
      ? "other"
      : parentPosition();
  }
  if (parent.type === "LogicalExpression") {
    return parent.right === node ? parentPosition() : "other";
  }
  if (parent.type === "ConditionalExpression") {
    return parent.test === node ? "other" : parentPosition();
  }
  if (isPropertyAssignment(parent, lineage[at - 2])) {
    if (parent.key === node) {
      return parent.computed ? "other" : classValuePosition(lineage, at - 2);
    }
    return (!parent.computed && isClassListBinding(parent.key)) ||
      isCvaVariantValue(lineage, at - 1)
      ? "class-list"
      : "other";
  }
  return bindingValuePosition(node, parent);
};

// A value bound to a class-list name: `const className = …` or a class field.
const bindingValuePosition = (node: Node, parent: Node): StringPosition => {
  if (parent.type === "VariableDeclarator") {
    return parent.init === node && isClassListBinding(parent.id)
      ? "class-list"
      : "other";
  }
  if (
    parent.type === "PropertyDefinition" ||
    parent.type === "AccessorProperty"
  ) {
    return parent.value === node &&
      !parent.computed &&
      isClassListBinding(parent.key)
      ? "class-list"
      : "other";
  }
  return "other";
};

const PAINT_TRANSITION_PROPERTIES = [
  "background",
  "background-color",
  "backdrop-filter",
  "border",
  "border-color",
  "border-radius",
  "box-shadow",
  "color",
  "fill",
  "filter",
  "outline",
  "outline-color",
  "stroke",
  "text-decoration-color",
] as const;

const PAINT_TRANSITION_PROPERTY_SET: ReadonlySet<string> = new Set(
  PAINT_TRANSITION_PROPERTIES,
);

// The utility after its variants: the last `:` outside brackets and
// parentheses, so `in-[…]:[transition:…]` keeps its arbitrary property.
const stripVariants = (token: string): string => {
  let depth = 0;
  let boundary = -1;
  for (let index = 0; index < token.length; index += 1) {
    const char = token.charAt(index);
    if (char === "[" || char === "(") {
      depth += 1;
    } else if (char === "]" || char === ")") {
      depth -= 1;
    } else if (char === ":" && depth === 0) {
      boundary = index;
    }
  }
  return token.slice(boundary + 1);
};

// `[transition:background-color_1s]` and `[transition-property:color]`:
// Tailwind arbitrary properties, whose `_` stands for a space.
const ARBITRARY_TRANSITION_PROPERTY = /^\[transition(?:-property)?:(.*)\]$/u;

const isPaintArbitraryTransition = (utility: string): boolean => {
  const value = ARBITRARY_TRANSITION_PROPERTY.exec(utility)?.at(1);
  if (value === undefined) {
    return false;
  }
  return value.split(",").some((segment) => {
    const property = segment.split("_").at(0) ?? "";
    return (
      property.startsWith("--") || PAINT_TRANSITION_PROPERTY_SET.has(property)
    );
  });
};

const countLegacyPaintTransitionTokens = (
  value: string,
  position: StringPosition,
): number => {
  let count = 0;
  for (const token of value.split(/[\s"'`{}]+/u)) {
    const bare = stripVariants(token);
    const withoutLeadingImportant = bare.startsWith("!") ? bare.slice(1) : bare;
    const utility = withoutLeadingImportant.endsWith("!")
      ? withoutLeadingImportant.slice(0, -1)
      : withoutLeadingImportant;
    if (utility === BARE_TRANSITION_UTILITY) {
      count += position === "class-list" ? 1 : 0;
      continue;
    }
    if (
      LEGACY_PAINT_TRANSITION_UTILITIES.has(utility) ||
      isPaintArbitraryTransition(utility) ||
      (utility.startsWith("transition-[") &&
        PAINT_TRANSITION_PROPERTIES.some((property) =>
          utility.includes(property),
        ))
    ) {
      count += 1;
    }
  }
  return count;
};

const CSS_TRANSITION_DECLARATION =
  /\btransition(?:-property)?\s*:\s*([^;}]+)/gu;

const countLegacyPaintCssTransitions = (content: string): number => {
  let count = 0;
  for (const match of content.matchAll(CSS_TRANSITION_DECLARATION)) {
    const value = match.at(1) ?? "";
    const propertyTokens = value.split(/[\s,]+/u);
    if (
      propertyTokens.some(
        (token) =>
          token.startsWith("--") || PAINT_TRANSITION_PROPERTY_SET.has(token),
      )
    ) {
      count += 1;
    }
  }
  return count;
};

// The text of a string literal or of one literal piece of a template.
const stringText = (node: Node): string | undefined => {
  if (node.type === "TemplateElement") {
    return node.value.cooked ?? node.value.raw;
  }
  return stringLiteralValue(node) ?? undefined;
};

const countLegacyPaintScriptTransitions = (
  content: string,
  file: string,
): number => {
  const { program } = parseSyntax({ fileName: file, text: content });
  let total = 0;
  walk(program, (node, ancestors) => {
    const text = stringText(node);
    if (text !== undefined) {
      // Walking ancestors is only needed when the bare utility can occur.
      const position = text.includes(BARE_TRANSITION_UTILITY)
        ? classValuePosition([...ancestors, node])
        : "other";
      total += countLegacyPaintTransitionTokens(text, position);
    }
    // clsx object syntax: `{ transition: open }` names the class by its key.
    const parent = ancestors.at(-1);
    if (
      isIdentifierNamed(node, BARE_TRANSITION_UTILITY) &&
      parent !== undefined &&
      isPropertyAssignment(parent, ancestors.at(-2)) &&
      parent.key === node &&
      !parent.computed &&
      classValuePosition([...ancestors, node]) === "class-list"
    ) {
      total += 1;
    }
  });
  return total;
};

// An .astro file mixes TypeScript (frontmatter and <script> blocks), CSS
// (<style> blocks and style attributes) and template attributes that carry
// Tailwind class lists (`class`, `class:list`, `contentClass`, ...).
const ASTRO_FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/u;
// A <script> or <style> element; an end tag may carry whitespace or
// attributes, as browsers accept. A self-closing `<script … />` holds no
// text, so it opens nothing.
const ASTRO_RAW_TEXT_ELEMENT =
  /<(script|style)\b[^>]*(?<!\/)>([\s\S]*?)<\/\1\b[^>]*>/giu;
const ASTRO_STYLE_ELEMENT = "style";
const ASTRO_CLASS_LIST_DIRECTIVE = "class:list";
const ASTRO_STYLE_ATTRIBUTE = "style";

// The value after `name=`: a quoted string, or a brace-balanced expression
// (returned with its braces).
const readAstroAttributeValue = (template: string, start: number): string => {
  const opener = template.charAt(start);
  if (opener === '"' || opener === "'") {
    const end = template.indexOf(opener, start + 1);
    return template.slice(start + 1, end === -1 ? template.length : end);
  }
  let depth = 0;
  for (let index = start; index < template.length; index += 1) {
    const char = template.charAt(index);
    if (char === "{") {
      depth += 1;
    }
    if (char === "}") {
      depth -= 1;
    }
    if (depth === 0) {
      return template.slice(start, index + 1);
    }
  }
  return template.slice(start);
};

const countLegacyPaintAstroAttributes = (
  template: string,
  file: string,
): number => {
  const attribute = /(?<![\w:.-])([A-Za-z][\w-]*(?::list)?)\s*=\s*(?=["'{])/gu;
  let total = 0;
  for (
    let match = attribute.exec(template);
    match !== null;
    match = attribute.exec(template)
  ) {
    const name = match.at(1) ?? "";
    const value = readAstroAttributeValue(
      template,
      match.index + match[0].length,
    );
    if (name === ASTRO_STYLE_ATTRIBUTE) {
      total += countLegacyPaintCssTransitions(value);
      continue;
    }
    if (name !== ASTRO_CLASS_LIST_DIRECTIVE && !CLASS_LIST_NAME.test(name)) {
      continue;
    }
    // An expression goes through the TypeScript counter as a class binding's
    // value, so only its class-valued branches count.
    total += value.startsWith("{")
      ? countLegacyPaintScriptTransitions(
          `const astroClass = (${value.slice(1, -1)});`,
          `${file}.ts`,
        )
      : countLegacyPaintTransitionTokens(value, "class-list");
  }
  return total;
};

const countLegacyPaintAstroTransitions = (
  content: string,
  file: string,
): number => {
  const frontmatter = ASTRO_FRONTMATTER.exec(content);
  const body =
    frontmatter === null ? content : content.slice(frontmatter[0].length);
  let total =
    frontmatter === null
      ? 0
      : countLegacyPaintScriptTransitions(
          frontmatter.at(1) ?? "",
          `${file}.ts`,
        );
  // Each element's text goes to its own counter; the template is what lies
  // between them, so its attributes are scanned without the element bodies.
  const templateParts: string[] = [];
  let templateStart = 0;
  for (const match of body.matchAll(ASTRO_RAW_TEXT_ELEMENT)) {
    const text = match.at(2) ?? "";
    total +=
      match.at(1)?.toLowerCase() === ASTRO_STYLE_ELEMENT
        ? countLegacyPaintCssTransitions(text)
        : countLegacyPaintScriptTransitions(text, `${file}.ts`);
    templateParts.push(body.slice(templateStart, match.index));
    templateStart = match.index + match[0].length;
  }
  templateParts.push(body.slice(templateStart));
  return (
    total + countLegacyPaintAstroAttributes(templateParts.join("\n"), file)
  );
};

type PaintTransitionAllowance = { utility: string; reason: string };

// Paint transitions kept on purpose, one reasoned entry per file. Each
// occurrence of the allowed utility is subtracted from its file's count; an
// entry whose utility no longer appears on head panics, so the record cannot go stale.
const LEGACY_PAINT_TRANSITION_ALLOWANCES: ReadonlyMap<
  string,
  PaintTransitionAllowance
> = new Map([
  [
    "packages/ui/src/components/input-control.ts",
    {
      utility: "[transition:background-color_5000000s_ease-in-out_0s]",
      reason:
        "holds off the browser's autofill background so the control's translucent surface and its has-autofill tint show through; an inset box-shadow fill can only paint an opaque colour",
    },
  ],
]);

// The UX convention permits compositable transform/opacity transitions only.
// The layout-motion lint rule rejects new layout transitions outright; this
// counter freezes the older paint-property Tailwind utilities per file so
// their remaining call sites can only shrink.
const countLegacyPaintTransitions: RoleSensitiveFileCounter = (
  content,
  { file, role },
) => {
  const total = (() => {
    if (file.endsWith(".css")) {
      return countLegacyPaintCssTransitions(content);
    }
    if (file.endsWith(".astro")) {
      return countLegacyPaintAstroTransitions(content, file);
    }
    return countLegacyPaintScriptTransitions(content, file);
  })();
  const allowance = LEGACY_PAINT_TRANSITION_ALLOWANCES.get(file);
  if (allowance === undefined) {
    return total;
  }
  const allowed = content.split(allowance.utility).length - 1;
  if (allowed === 0 && role === "head") {
    return panic(
      `legacy-paint-transitions allowance for ${file} no longer matches ${allowance.utility}; remove the entry (it was kept because it ${allowance.reason})`,
    );
  }
  return total - allowed;
};

const NULLISH_ARRAY = /\?\?\s*\[\]/gu;

// Same false-positive class as as-casts (a string/template can contain
// literal `?? []` text, e.g. an error message or doc example) and shares the
// stripLine helper by construction, so it gets the same fix for free.
const countNullishArrayFallback = (content: string): number => {
  let total = 0;
  for (const code of codeLines(content)) {
    if (COMMENT_LINE.test(code)) {
      continue;
    }
    total += (code.match(NULLISH_ARRAY) ?? []).length;
  }
  return total;
};

// The kind-bearing lucide glyphs `no-direct-entity-glyph` bans: drawing one
// by hand is a second entity-kind mapping, and every copy so far has drifted
// (only "folder" handled, or the kind guessed from a label). Matched as whole
// identifiers so both the import and the JSX use of a file that still draws
// its own count.
const ENTITY_GLYPH_IDENTIFIER = /\b(?:Folder|FolderOpen|ListTodo)(?:Icon)?\b/gu;

const countEntityKindGlyphs = (content: string): number => {
  let total = 0;
  for (const code of codeLines(content)) {
    if (COMMENT_LINE.test(code)) {
      continue;
    }
    total += (code.match(ENTITY_GLYPH_IDENTIFIER) ?? []).length;
  }
  return total;
};

// Oxlint owns precise syntax and scope enforcement for changed files. This
// migration-debt counter deliberately tracks only non-identifier throw shapes,
// preserving its established baseline without putting an AST parse in the
// ratchet's hot path.
// A `throw` statement opener. Requires something other than `:` after the
// keyword, so an object key named `throw` — `redirect({ to, throw: true })`,
// which TanStack Router uses to throw the redirect from inside the library —
// is never mistaken for a statement: a key is always followed by `:`.
const THROW_STATEMENT_START = /^\s*throw\b(?!\s*:)/u;
const THROW_PANIC_CALL = /^\s*throw\s+panic\s*\(/u;

const isAsciiIdentifierCodePoint = (codePoint: number): boolean =>
  (codePoint >= 48 && codePoint <= 57) ||
  (codePoint >= 65 && codePoint <= 90) ||
  codePoint === 95 ||
  codePoint === 36 ||
  (codePoint >= 97 && codePoint <= 122);

const isBareIdentifierThrow = (code: string): boolean => {
  const statement = code.trim();
  if (!statement.startsWith("throw")) {
    return false;
  }
  const expressionWithTerminator = statement.slice("throw".length).trim();
  const expression = expressionWithTerminator.endsWith(";")
    ? expressionWithTerminator.slice(0, -1).trim()
    : expressionWithTerminator;
  if (expression.length === 0) {
    return false;
  }
  const first = expression.codePointAt(0);
  if (first === undefined || (first >= 48 && first <= 57)) {
    return false;
  }
  for (let index = 0; index < expression.length; index += 1) {
    const codePoint = expression.codePointAt(index);
    if (codePoint === undefined || !isAsciiIdentifierCodePoint(codePoint)) {
      return false;
    }
  }
  return true;
};

const countThrowsOutsideBoundary = (content: string): number => {
  let total = 0;
  for (const code of codeLines(content)) {
    if (
      COMMENT_LINE.test(code) ||
      isBareIdentifierThrow(code) ||
      THROW_PANIC_CALL.test(code)
    ) {
      continue;
    }
    if (THROW_STATEMENT_START.test(code)) {
      total += 1;
    }
  }
  return total;
};

// A `catch` clause opener: `catch (e) {` or `catch {`, with or without the
// closing `}` of the `try` block on the same line. Requires `(` or `{`
// immediately (modulo whitespace) after `catch`, so an object key named
// `catch` — `Result.tryPromise({ try: ..., catch: (cause) => cause })` — is
// never mistaken for a clause: a key is always followed by `:`.
const isCatchClauseOpen = (code: string): boolean => {
  let remainder = code.trimStart();
  if (remainder.startsWith("}")) {
    remainder = remainder.slice(1).trimStart();
  }
  if (!remainder.startsWith("catch")) {
    return false;
  }
  const firstAfterCatch = remainder.slice("catch".length).trimStart().at(0);
  return firstAfterCatch === "(" || firstAfterCatch === "{";
};

const countTryCatchOutsideBoundary = (content: string): number => {
  let total = 0;
  for (const code of codeLines(content)) {
    if (COMMENT_LINE.test(code)) {
      continue;
    }
    if (isCatchClauseOpen(code)) {
      total += 1;
    }
  }
  return total;
};

const countMatches = (content: string, pattern: RegExp): number =>
  (content.match(pattern) ?? []).length;

// Stripping comments only turns characters into spaces, so text without
// spaces that appears in the stripped file appears in the original at the
// same offset. A file that never spells a text every match must contain
// therefore matches nothing, and skips the parse that stripping needs.
type SourceText = { content: string; file: string };

type CodeMatchOptions = {
  file: string;
  content: string;
  pattern: RegExp;
  // Text without spaces that every match of `pattern` contains.
  required: RegExp;
};

const countCodeMatches = ({
  content,
  file,
  pattern,
  required,
}: CodeMatchOptions): number =>
  required.test(content)
    ? countMatches(stripComments({ content, file }), pattern)
    : 0;

const LEGACY_REALTIME_INVALIDATION_PRODUCER =
  /(?:["']invalidate-query["']|\bREALTIME_EVENT_TYPE\.INVALIDATE_QUERY\b|\binvalidate(?:Organization)?Query\s*:\s*true\b|\bbroadcast(?:QueryInvalidationTo(?:Organization|TargetWorkspace)|Invalidation)\s*\()/gu;

const countLegacyRealtimeInvalidationProducers: FileCounter = (
  content,
  { file },
) =>
  countCodeMatches({
    content,
    file,
    pattern: LEGACY_REALTIME_INVALIDATION_PRODUCER,
    required: /invalidate|REALTIME_EVENT_TYPE|broadcast/u,
  });

// The listing-only marker read inside SQL text, spelled out or through the
// field constant. `case_law_decisions.listing_only` is derived from it by a
// trigger, so a new SQL reader of the marker would be a second copy that can
// drift; readers move to the column instead.
const LISTING_ONLY_MARKER_SQL_READ = /'isListingOnly'|\bIS_LISTING_ONLY\}'/gu;

const countListingOnlyMarkerSqlReads: FileCounter = (content, { file }) =>
  countCodeMatches({
    content,
    file,
    pattern: LISTING_ONLY_MARKER_SQL_READ,
    required: /isListingOnly|IS_LISTING_ONLY/u,
  });

// Preserve strings, templates, and regex literals because some shared-helper
// metrics inspect import sources and SQL literals. Only parser-recognized
// comment trivia is blanked, with line breaks retained so tokens cannot join.
const stripCommentTrivia = ({ content, file }: SourceText): string => {
  const { comments } = parseSyntax({ fileName: file, text: content });
  let output = "";
  let previousEnd = 0;
  for (const comment of comments) {
    output += content.slice(previousEnd, comment.start);
    output += content
      .slice(comment.start, comment.end)
      .replace(/[^\r\n]/gu, " ");
    previousEnd = comment.end;
  }
  return output + content.slice(previousEnd);
};

// Most counters over one file strip its comments; they share the result.
const recentStrippedComments = {
  js: memoizeRecent<string>(2),
  jsx: memoizeRecent<string>(2),
  ts: memoizeRecent<string>(2),
  tsx: memoizeRecent<string>(2),
} as const satisfies Record<
  SyntaxDialect,
  (text: string, compute: () => string) => string
>;

const stripComments = ({ content, file }: SourceText): string =>
  recentStrippedComments[syntaxDialect(file)](content, () =>
    stripCommentTrivia({ content, file }),
  );

// The export a `{ name }` or `{ name as local }` import entry reads; null for
// default and namespace imports.
const namedImport = ({ importName }: StaticImportEntry): string | null => {
  // oxc-parser declares the import kinds as an ambient const enum of strings.
  const kind: string = importName.kind;
  return kind === "Name" ? importName.name : null;
};

// Without a spelling of `importedName`, no import can bind it under another
// name, so only the name itself is a binding.
type ImportedLocalBindingsOptions = SourceText & {
  moduleName: string;
  importedName: string;
};

const importedLocalBindings = ({
  content,
  file,
  moduleName,
  importedName,
}: ImportedLocalBindingsOptions): Set<string> => {
  const bindings = new Set([importedName]);
  if (!mayNameIdentifier(content, importedName)) {
    return bindings;
  }
  const { module } = parseSyntax({ fileName: file, text: content });
  for (const declaration of module.staticImports) {
    if (declaration.moduleRequest.value !== moduleName) {
      continue;
    }
    for (const entry of declaration.entries) {
      if (namedImport(entry) === importedName) {
        bindings.add(entry.localName.value);
      }
    }
  }
  return bindings;
};

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// Fuzzy supersets for narrow shared-helper/component bans. These counters are
// intentionally lexical: the AST rules reject the exact known-bad shapes,
// while the ratchets keep nearby aliases and new spellings visible in review.
// Both the flat subpath and the deprecated grouped alias reach the same
// module, so the metric counts either spelling.
const countRawUserAvatarPrimitive: FileCounter = (content, { file }) =>
  countCodeMatches({
    content,
    file,
    pattern: /["']@stll\/ui\/(?:components\/)?avatar["']/gu,
    required: /@stll\/ui\/(?:components\/)?avatar/u,
  });

// A tolerated browser error hides a console error a spec may or may not
// emit. Each call carries its reason and what removes it; this keeps the
// number of them from growing unseen.
const countToleratedBrowserErrors: FileCounter = (content, { file }) =>
  countCodeMatches({
    content,
    file,
    pattern: /\bbrowserErrors\s*\.\s*tolerate\s*\(/gu,
    required: /tolerate/u,
  });

// A string literal spelling a value the MIME type owner names, outside the
// owner: the competing form of importing its `*_MIME_TYPE` constant. Values are
// read from the owner's exports, so a constant added there widens the count,
// and the match is exact (a recased or parameterised variant is not a copy).
const MIME_TYPE_OWNER_FILE = "packages/api-contract/src/mime-types.ts";
const OWNER_MIME_TYPE_VALUES = Object.entries(mimeTypeOwner).flatMap(
  ([name, value]) =>
    name.endsWith("_MIME_TYPE") && typeof value === "string" ? [value] : [],
);
const RAW_MIME_TYPE_LITERAL = new RegExp(
  String.raw`(["'\x60])(?:${OWNER_MIME_TYPE_VALUES.map(escapeRegExp).join("|")})\1`,
  "gu",
);
// The cheap prefilter: an opening quote and one of the owner's top-level types.
const OWNER_MIME_TOP_LEVEL_TYPE = new RegExp(
  String.raw`["'\x60](?:${[
    ...new Set(
      OWNER_MIME_TYPE_VALUES.map(
        (value) => value.split("/").at(0) ?? panic(`not a MIME type: ${value}`),
      ),
    ),
  ]
    .map(escapeRegExp)
    .join("|")})/`,
  "u",
);

const countRawMimeTypeLiterals: FileCounter = (content, { file }) =>
  countCodeMatches({
    content,
    file,
    pattern: RAW_MIME_TYPE_LITERAL,
    required: OWNER_MIME_TOP_LEVEL_TYPE,
  });

const countShadowedUserNameHelpers: FileCounter = (content, { file }) =>
  countCodeMatches({
    content,
    file,
    pattern: /\b(?:const|function)\s+(?:getDisplayName|getInitials)\b/gu,
    required: /getDisplayName|getInitials/u,
  });

// Invented test, seed, browser-spec and marketing data should read as a real
// file, so a placeholder party, firm or person name counts: "Acme",
// "John Doe", "Jan Novák", "Test User", "Example Ltd", lorem ipsum,
// "[COMPANY NAME]". Czech "vzorový" (template) is an ordinary word, so only a
// capitalised form used as a name, firm or address counts ("Jan Vzorový",
// "Vzorová společnost", "Vzorová 1"), never "Vzorová smlouva" or lowercase.
const PLACEHOLDER_PARTY_NAME =
  /(?<![\p{L}\p{N}_])(?:J(?:ohn|ane) Doe|John Smith|Acme|[Ll]orem ipsum|J[aá]n Novák|Jana Nováková|(?:Example|Sample|Demo|Test|Foo|Dummy) (?:Corp(?:oration)?|Inc|Ltd|LLC|GmbH|Company|Client|Customer|Firm|Holdings|Person|User|Lawyer|Org(?:anization)?)|Vzorov\p{L}*(?!\s+(?!spole[čc]nos[tť])\p{Ll})|Firma,?\s+s\.\s?r\.\s?o\.)(?![\p{L}\p{N}_])|\[(?:COMPANY|CLIENT|FIRM|PARTY|PERSON) NAME\]/gu;
const PLACEHOLDER_PARTY_NAME_PRESENT = new RegExp(
  PLACEHOLDER_PARTY_NAME.source,
  "u",
);
const PLACEHOLDER_SCRIPT_FILE = /\.[cm]?[jt]sx?$/u;
// Locale catalogs hold product copy, where "Vzorová" is an ordinary word.
const LOCALE_PATH = /(?:^|\/)(?:locales?|i18n)\//u;

// Comments in script files are skipped; data fixtures count as written.
const countPlaceholderPartyNames: FileCounter = (content, { file }) => {
  if (!PLACEHOLDER_PARTY_NAME_PRESENT.test(content)) {
    return 0;
  }
  return countMatches(
    PLACEHOLDER_SCRIPT_FILE.test(file)
      ? stripComments({ content, file })
      : content,
    PLACEHOLDER_PARTY_NAME,
  );
};

// Both patterns below need `title={` or `dateStyle` in the stripped text.
const AD_HOC_RELATIVE_TIME_REQUIRED = /title=\{|dateStyle/u;

const countAdHocRelativeTimeFormatting: FileCounter = (content, { file }) => {
  if (!AD_HOC_RELATIVE_TIME_REQUIRED.test(content)) {
    return 0;
  }
  const code = stripComments({ content, file });
  const fullTimestampBindings = importedLocalBindings({
    content: code,
    file,
    moduleName: "@/lib/relative-time",
    importedName: "formatFullTimestamp",
  });
  const nativeTitleCount = [...fullTimestampBindings].reduce(
    (total, binding) =>
      total +
      countMatches(
        code,
        new RegExp(`title=\\{${escapeRegExp(binding)}\\s*\\(`, "gu"),
      ),
    0,
  );
  return (
    nativeTitleCount +
    countMatches(
      code,
      /\{(?=[^{}]*\bdateStyle\s*:)(?=[^{}]*\btimeStyle\s*:)[^{}]*\}/gsu,
    )
  );
};

// Database tests of document review and workflows, the code that runs queued
// work through the handles a run's actor holds.
const TEST_DATABASE_HANDLE_CAST_GLOBS = [
  "apps/api/src/handlers/document-reviews/**/*.test.ts",
  "apps/api/src/handlers/workspaces/workflow/**/*.test.ts",
  "apps/api/src/lib/document-review/**/*.test.ts",
  "apps/api/src/lib/workflow/**/*.test.ts",
  "apps/api/src/lib/workflow-*.test.ts",
] as const;

// Every hand-written API module, not only `src`: a script or eval that reaches
// an owner-level handle is as much a use of it as a lib module.
const API_OWNER_HANDLE_GLOBS = [
  "apps/api/*.{ts,tsx}",
  "apps/api/contracts/**/*.{ts,tsx}",
  "apps/api/evals/**/*.{ts,tsx}",
  "apps/api/scripts/**/*.{ts,tsx}",
  "apps/api/src/**/*.{ts,tsx}",
] as const;

const OWNER_HANDLE_ALLOWLIST_REMEDY =
  "`rootDb` and `rlsDb` (apps/api/src/db/root.ts) run as the table owner, so\n" +
  "every module that reaches them is listed by name. New code takes the scoped\n" +
  "handle its caller gives it (`ctx.safeDb` / `ctx.scopedDb`, see\n" +
  "apps/api/src/db/safe-db.ts and scoped.ts), or calls an owner operation\n" +
  "behind a door in ROOT_CONNECTION_DOORS (scripts/ownership.ts).\n" +
  "Add an owner operation behind a declared door instead of increasing\n" +
  "the number of modules reaching the owner handle.";

// The worker hosts and doors that hand the root connection on by design. The
// lint rule confining each door's importers reads the same rows.
const ROOT_CONNECTION_DOOR_FILES: ReadonlySet<string> = new Set(
  ROOT_CONNECTION_DOORS.flatMap((door) => door.owner),
);

// `audit: skip` directives: occurrences in comments only, found as the
// occurrences that stripping comments removes.
const AUDIT_SKIP_DIRECTIVE = /\baudit:\s*skip\b/giu;

export const countPublicCorpusMembership: FileCounter = (content, { file }) => {
  const { program } = parseSyntax({ fileName: file, text: content });
  for (const topLevel of program.body) {
    const statement =
      topLevel.type === "ExportNamedDeclaration"
        ? topLevel.declaration
        : topLevel;
    if (statement?.type !== "VariableDeclaration") {
      continue;
    }
    for (const declaration of statement.declarations) {
      if (
        !isIdentifierNamed(declaration.id, "PUBLIC_CORPUS_BOOKKEEPING_TABLES")
      ) {
        continue;
      }
      const initializer = declaration.init;
      if (initializer?.type !== "ArrayExpression") {
        panic("Corpus membership must be an explicit array literal");
      }
      return initializer.elements.length;
    }
  }
  return 0;
};

/**
 * Entries of `AI_PROVIDERS_WITHOUT_RUNTIME`, the providers stella lists but
 * runs nothing on. The list is the only place a provider may sit without a
 * runtime (`AI_PROVIDER_RUNTIME` binds it), so its length only shrinks.
 */
export const countAIProvidersWithoutRuntime: FileCounter = (
  content,
  { file },
) => {
  const { program } = parseSyntax({ fileName: file, text: content });
  for (const topLevel of program.body) {
    const statement =
      topLevel.type === "ExportNamedDeclaration"
        ? topLevel.declaration
        : topLevel;
    if (statement?.type !== "VariableDeclaration") {
      continue;
    }
    for (const declaration of statement.declarations) {
      if (!isIdentifierNamed(declaration.id, "AI_PROVIDERS_WITHOUT_RUNTIME")) {
        continue;
      }
      const initializer =
        declaration.init?.type === "TSAsExpression"
          ? declaration.init.expression
          : declaration.init;
      if (initializer?.type !== "ArrayExpression") {
        panic("AI_PROVIDERS_WITHOUT_RUNTIME must be an explicit array literal");
      }
      return initializer.elements.length;
    }
  }
  return 0;
};

const PUBLISHER_READER_CENSUS =
  "apps/api/src/handlers/case-law/ingestion/adapters/checked-publisher-page-census.test.ts";
const READER_LIST_NAMES = new Set([
  "APPROVED_RIS_KEYS",
  "UNCHECKED_PUBLISHER_PAGES",
  "UNCHECKED_PAGE_FAULTS",
]);

type ReaderArray = Extract<Node, { type: "ArrayExpression" }>;

const unwrapReaderArray = (node: Node | null | undefined): ReaderArray => {
  if (
    node?.type === "TSSatisfiesExpression" ||
    node?.type === "TSAsExpression"
  ) {
    return unwrapReaderArray(node.expression);
  }
  return node?.type === "ArrayExpression"
    ? node
    : panic("Publisher reader allowances require an explicit array literal");
};

const readerAllowanceDeclarations = (content: string, file: string) => {
  const { program } = parseSyntax({ fileName: file, text: content });
  const declarations = program.body.flatMap((statement) =>
    statement.type === "VariableDeclaration" ? statement.declarations : [],
  );
  const arrays = new Map<string, ReaderArray>();
  for (const { id, init } of declarations) {
    if (id.type === "Identifier" && READER_LIST_NAMES.has(id.name)) {
      arrays.set(id.name, unwrapReaderArray(init));
    }
  }
  const hasAllowanceBuilder = declarations.some(({ id }) =>
    isIdentifierNamed(id, "allowedRead"),
  );
  return { arrays, hasAllowanceBuilder };
};

const explicitReaderString = (node: Node | null | undefined): string => {
  const value =
    node === null || node === undefined ? null : stringLiteralValue(node);
  return value ?? panic("Publisher reader addresses require string literals");
};

const readerOccurrences = (node: Node | undefined): number => {
  if (node === undefined) {
    return 1;
  }
  if (node.type !== "Literal" || typeof node.value !== "number") {
    return panic(
      "Publisher reader occurrence counts require an integer literal",
    );
  }
  if (!Number.isSafeInteger(node.value) || node.value < 1) {
    return panic(
      "Publisher reader occurrence counts require a positive integer",
    );
  }
  return node.value;
};

const readerAddress = (reader: Node | null) => {
  if (
    reader?.type !== "CallExpression" ||
    reader.callee.type !== "Identifier"
  ) {
    return panic(
      "Publisher reader addresses require apiReader or sharedReader",
    );
  }
  const prefix = {
    apiReader: "apps/api/src/handlers/case-law/ingestion/adapters/",
    sharedReader: "packages/case-law-adapters/src/",
  };
  if (
    reader.callee.name !== "apiReader" &&
    reader.callee.name !== "sharedReader"
  ) {
    return panic(
      "Publisher reader addresses require apiReader or sharedReader",
    );
  }
  const [file, scope, callee, occurrences] = reader.arguments;
  const name = `${prefix[reader.callee.name]}${explicitReaderString(file)}.ts`;
  const count = readerOccurrences(occurrences);
  return [
    `${name}#${explicitReaderString(scope)}/${explicitReaderString(callee)}`,
    count,
  ] as const;
};

const allowedPublisherReaderAddresses = (entry: Node | null) => {
  const call = entry?.type === "SpreadElement" ? entry.argument : undefined;
  if (
    call?.type !== "CallExpression" ||
    !isIdentifierNamed(call.callee, "allowedRead")
  ) {
    return panic("Publisher read allowances must use allowedRead");
  }
  const readers = unwrapReaderArray(call.arguments[2]).elements;
  if (readers.length === 0) {
    return panic("Publisher read allowances must name readers");
  }
  return readers.map(readerAddress);
};

const publisherReaderFaultAddress = (entry: Node | null, file: string) => {
  if (entry?.type !== "ObjectExpression") {
    return panic("Publisher fault allowances must be explicit objects");
  }
  const values = new Map(
    entry.properties.flatMap((property) =>
      property.type === "Property" && property.key.type === "Identifier"
        ? [[property.key.name, property.value] as const]
        : [],
    ),
  );
  return [
    `${file}#${explicitReaderString(values.get("path"))}/${explicitReaderString(values.get("fault"))}`,
    1,
  ] as const;
};

/** Charge reader identities once, regardless of how many registered paths use them. */
export const measureUncheckedPublisherReaders = (
  content: string,
  file: string,
): RepoMetricResult => {
  const { arrays, hasAllowanceBuilder } = readerAllowanceDeclarations(
    content,
    file,
  );
  const full = arrays.get("UNCHECKED_PUBLISHER_PAGES");
  const partial = arrays.get("UNCHECKED_PAGE_FAULTS");
  if (
    (hasAllowanceBuilder || full !== undefined || partial !== undefined) &&
    (full === undefined || partial === undefined)
  ) {
    return panic("Keep both publisher allowance arrays visible to the ratchet");
  }
  const readers = new Map<string, number>();
  for (const [key, count] of (full?.elements ?? []).flatMap(
    allowedPublisherReaderAddresses,
  )) {
    const knownCount = readers.get(key);
    if (knownCount !== undefined && knownCount !== count) {
      return panic(
        `Publisher reader allowance repeats ${key} with different occurrence counts`,
      );
    }
    readers.set(key, count);
  }
  for (const entry of partial?.elements ?? []) {
    const [key, count] = publisherReaderFaultAddress(entry, file);
    readers.set(key, count);
  }
  return {
    count: [...readers.values()].reduce((total, count) => total + count, 0),
    files: Object.fromEntries(readers),
  };
};

const countUncheckedPublisherReaders: RepoCounter = (tree) => {
  const [file] = globFiles(tree, PUBLISHER_READER_CENSUS);
  return file === undefined
    ? { count: 0, files: {} }
    : measureUncheckedPublisherReaders(readSource(tree, file), file);
};

const countAuditSkipDirectives: FileCounter = (content, { file }) =>
  countMatches(content, AUDIT_SKIP_DIRECTIVE) -
  countCodeMatches({
    content,
    file,
    pattern: AUDIT_SKIP_DIRECTIVE,
    required: /audit:/iu,
  });

const countInlineTimestampCursorSql: FileCounter = (content, { file }) =>
  countCodeMatches({
    content,
    file,
    pattern:
      /YYYY-MM-DD"T"HH24:MI:SS\.US(?!"Z")|::\s*timestamp\s+AT\s+TIME\s+ZONE\s*['"]UTC['"]/giu,
    required: /YYYY-MM-DD|['"]UTC['"]/iu,
  });

// `navigator.clipboard.writeText`, with or without optional chaining on either
// hop. `.astro` files are markup with inline scripts rather than TypeScript, so
// this is a plain lexical scan with no parse behind it.
const CLIPBOARD_WRITE_CALL = /\bnavigator\??\.clipboard\??\.writeText\s*\(/gu;

const countInlineClipboardWrites = (content: string): number =>
  countMatches(content, CLIPBOARD_WRITE_CALL);

/**
 * Calls whose callee is the bare identifier `name`, counted from the syntax
 * tree.
 *
 * A text scan cannot tell a call from a mention: it counts the word inside a
 * comment or a string, and `object.name(...)` on some unrelated object.
 */
const countCallsTo =
  (name: string): FileCounter =>
  (content, { file }) => {
    const { program } = parseSyntax({ fileName: file, text: content });
    let total = 0;
    walk(program, (node) => {
      if (
        node.type === "CallExpression" &&
        isIdentifierNamed(node.callee, name)
      ) {
        total += 1;
      }
    });
    return total;
  };

// Direct `isRedistributable(x)` calls: the shape the gate replaced.
const countDirectRedistributableCalls = countCallsTo("isRedistributable");

// A known scope gap is one `gap(...)` decision in the diff-scoped step census.
const countDiffScopeGaps = countCallsTo("gap");

// A satisfies tie only checks fresh literal keys. Forwarded domain objects
// need projectionPayload's recursive exactness gate before return annotations.
const countWeakMcpProjectionTies: FileCounter = (content, { file }) => {
  const { program } = parseSyntax({ fileName: file, text: content });
  let total = 0;
  walk(program, (node) => {
    if (node.type !== "TSSatisfiesExpression") {
      return;
    }
    const type = node.typeAnnotation;
    if (
      type.type === "TSTypeReference" &&
      type.typeName.type === "TSQualifiedName" &&
      type.typeName.right.name === "InferInput" &&
      type.typeArguments?.params.some(
        (argument) =>
          argument.type === "TSTypeQuery" &&
          argument.exprName.type === "Identifier" &&
          argument.exprName.name.endsWith("_PROJECTION"),
      ) === true
    ) {
      total += 1;
    }
  });
  return total;
};

/**
 * Regex literals whose worst case backtracks super-linearly in the length of
 * the subject — the shape that turns one oversized input into minutes of
 * blocking CPU on a single-threaded runtime.
 *
 * `scslre` is the analyser behind eslint-plugin-regexp's super-linear rules.
 * It reports both flavours, and both matter here: `Trade` (the pattern
 * re-splits the same text against itself) and `Move` (each retry of the whole
 * pattern re-walks what the previous one consumed). The second reads as
 * harmless and is not — it is the shape that stalls a document parser.
 *
 * This is the one counter that parses rather than scanning lines. The
 * line-based approach is not merely approximate here, it is blind in exactly
 * the wrong direction: the shared literal-blanking pass reads the `"` inside
 * `/\s*scale="[^"]*"/u` as opening a string and eats the rest of the pattern,
 * so a regex is hidden by the very characters that make it worth checking. A
 * guard a new regex can evade by containing a quote is not a guard.
 */
const SUPER_LINEAR_REGEX_CACHE = new Map<string, boolean>();

const isSuperLinearRegex = (pattern: string, flags: string): boolean => {
  const key = `${pattern}\0${flags}`;
  const cached = SUPER_LINEAR_REGEX_CACHE.get(key);
  if (cached !== undefined) {
    return cached;
  }
  let expression: RegExp;
  try {
    expression = new RegExp(pattern, flags);
  } catch {
    SUPER_LINEAR_REGEX_CACHE.set(key, false);
    return false;
  }
  let result = false;
  try {
    result = analyse(expression).reports.length > 0;
  } catch {
    // Unanalysable pattern is not evidence of a finding.
  }
  SUPER_LINEAR_REGEX_CACHE.set(key, result);
  return result;
};

const countSuperLinearRegexes: FileCounter = (content, { file }) => {
  // Pick the dialect from the extension. TSX for every file would
  // misread a generic arrow such as `<Ts>(…) =>` in a .ts file as JSX,
  // and the parser's recovery can swallow the rest of the file — which
  // would silently hide regexes from a guard whose whole value is that
  // it cannot be evaded.
  const { program } = parseSyntax({ fileName: file, text: content });

  let total = 0;
  walk(program, (node) => {
    if (node.type !== "Literal" || !("regex" in node)) {
      return;
    }
    if (isSuperLinearRegex(node.regex.pattern, node.regex.flags)) {
      total += 1;
    }
  });
  return total;
};

const DIRECT_ERROR_MESSAGE =
  /\berror\s+instanceof\s+Error\s*\?\s*error\.message\b|\berror\.message\s*\?\?|\bresult\.error\.message\s*\?\?|\bAPIError\.is\([^)]*\)\s*&&[\s\S]{0,120}?\berror\.message\b/gu;

const countDirectErrorMessageDisplay = (content: string): number => {
  const strippedLines: string[] = [];
  for (const code of literalStrippedLines(content)) {
    if (COMMENT_LINE.test(code)) {
      strippedLines.push("");
      continue;
    }
    strippedLines.push(code);
  }

  const strippedContent = strippedLines.join("\n");
  return (strippedContent.match(DIRECT_ERROR_MESSAGE) ?? []).length;
};

// Barrel files are selected by the include glob; every matched file counts as
// one barrel (presence metric).
const countPresence = (): number => 1;

// A module-scope `const`/`let` assigned `new Map(...)`/`new Set(...)`, i.e. a
// mutable collection that lives for the lifetime of the module (a tab can
// keep it open for days), never anchored to a component lifecycle. `\b`
// after `Map`/`Set` deliberately does NOT match `WeakMap`/`WeakSet` — those
// are GC-safe by construction (keys drop out once nothing else references
// them) and are excluded from this metric on purpose. A binding typed
// `ReadonlySet`/`ReadonlyMap` is excluded too: the type strips `add`/`set`/
// `delete`, so nothing can turn it into a registry without an `as` cast, which
// the as-casts metric holds at zero. The `^` anchor (no leading whitespace) is
// the "module scope, not inside a function" heuristic: a declaration indented
// under a function/hook is scoped to that call, not the module.
const MODULE_MUTABLE_COLLECTION =
  /^(?:export\s+)?(?:const|let)\s+\w+\s*(?::(?!\s*Readonly(?:Map|Set)\b).+?)?=\s*new\s+(?:Map|Set)\b/u;

const countModuleLevelMutableCollections = (content: string): number => {
  let total = 0;
  for (const code of literalStrippedLines(content)) {
    if (COMMENT_LINE.test(code)) {
      continue;
    }
    if (MODULE_MUTABLE_COLLECTION.test(code)) {
      total += 1;
    }
  }
  return total;
};

// Suppression budgets are a partition: each disable directive is charged to
// exactly one budget, so no rule's improvement can fund another rule's new
// waiver. `scripts/lint-suppressions.ts` owns the tracked-rule table and the
// directive scanner; the same module backs the security-tier waiver ledger, so
// budget and ledger can never disagree about what a suppression is.
const countTrackedRuleSuppressions =
  (rule: string): FileCounter =>
  (content, { file }) =>
    collectLintDirectives(content, file).filter((directive) =>
      suppressesRule(directive, rule),
    ).length;

// The residual budget: directives naming only rules with no dedicated budget.
// A bare directive is excluded here because it silences every tracked rule and
// is already charged to each of their budgets.
const countResidualLintSuppressions: FileCounter = (content, { file }) =>
  collectLintDirectives(content, file).filter(isResidualDirective).length;

// A compiler-suppression directive. Fidelity limit: a prose comment that
// STARTS with the directive token (`// @ts-expect-error is bad`) counts, one
// that merely mentions it mid-sentence does not; directives and leading
// mentions are lexically identical, and the noise is stable so the ratchet
// still only moves on real changes.
const TS_SUPPRESSION_DIRECTIVE =
  /(?:\/\/|\/\*)\s*@ts-(?:expect-error|ignore|nocheck)\b/u;

const countTsSuppressions = (content: string): number => {
  let total = 0;
  for (const code of literalBlankedLines(content)) {
    if (TS_SUPPRESSION_DIRECTIVE.test(code)) {
      total += 1;
    }
  }
  return total;
};

// Suppressions of the type-aware N+1 check (scripts/db-await-in-loop.ts),
// counted by the check's own directive parser: next-line and trailing
// `// db-await-in-loop: <reason>` plus each closed disable/enable block. One
// parser means the budget counts exactly the suppressions the check honours.
const countDbAwaitInLoopSuppressions: FileCounter = (content, { file }) =>
  countDbAwaitInLoopDirectives(content, file);

// Explicitly detached calls bypass no-floating-promises when `void` is
// accepted, while async JSX handlers bypass no-misused-promises because JSX
// attributes are intentionally disabled there. Both shapes require review:
// some callees handle failures internally or are synchronous despite the
// syntax, while others can turn a rejection into an unhandled-rejection event.
// This lexical rollout freezes review debt without pretending to infer types.
// A terminal `.catch(...)` on the same line is treated as handled;
// `.finally(...)` is not, because its returned promise can still reject.
const VOID_DETACHED_CALL = /\bvoid\s+(?=[(A-Za-z_$])/gu;
const ASYNC_JSX_HANDLER = /\bon[A-Z][\w$]*\s*=\s*\{\s*async\b/gu;
const TERMINAL_CATCH = /\.catch\s*\(/u;

const countUnhandledDetachedPromises = (content: string): number => {
  let total = 0;
  for (const code of codeLines(content)) {
    if (COMMENT_LINE.test(code)) {
      continue;
    }

    total += (code.match(ASYNC_JSX_HANDLER) ?? []).length;
    if (!TERMINAL_CATCH.test(code)) {
      total += (code.match(VOID_DETACHED_CALL) ?? []).length;
    }
  }
  return total;
};

// --- Cross-slice import counters ---------------------------------------------
// Vertical slices (AGENTS.md): API handler domains, web route dirs (their
// `-`-prefixed route-private paths), and web feature dirs are independent
// end-to-end slices; an import reaching across them couples slices. These
// counters extract module specifiers per line and resolve them against the
// importing file's path. Deliberately NOT literal-stripped: import specifiers
// ARE string literals. Fidelity limits: the specifier must sit on the same
// line as its `from`/`import(`/`import` keyword (bun fmt formats imports that
// way), and an import-shaped string inside a template literal would count
// (stable noise; none today).
const MODULE_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/gu;

const API_HANDLERS_PREFIX = "apps/api/src/handlers/";
const API_LIB_PREFIX = "apps/api/src/lib/";
const WEB_ROUTES_PREFIX = "apps/web/src/routes/";
const WEB_FEATURES_PREFIX = "apps/web/src/features/";
const WEB_ALIAS_PREFIX = "@/";
const WEB_ALIAS_ROOT = "apps/web/src";

const API_ALIAS_PREFIX = "@/api/";
const API_ALIAS_ROOT = "apps/api/src";

// Repo-relative path a specifier resolves to, or null for package imports.
// `@/api/*` must resolve before the generic `@/` prefix: BOTH apps alias it
// to apps/api/src (api's own tsconfig and web's Eden path), so treating it as
// a web path would silently miss every alias-form cross-handler import.
const resolveSpecifier = (file: string, spec: string): string | null => {
  if (spec.startsWith(API_ALIAS_PREFIX)) {
    return path.posix.join(API_ALIAS_ROOT, spec.slice(API_ALIAS_PREFIX.length));
  }
  if (spec.startsWith(WEB_ALIAS_PREFIX)) {
    return path.posix.join(WEB_ALIAS_ROOT, spec.slice(WEB_ALIAS_PREFIX.length));
  }
  if (spec.startsWith(".")) {
    return path.posix.normalize(
      path.posix.join(path.posix.dirname(file), spec),
    );
  }
  return null;
};

// Truncate `raw` at a trailing `//` comment without blanking string literals
// (import specifiers ARE strings, so stripLine cannot be reused here). Walks
// the line with quote state; a `//` inside a quoted literal survives.
// Per-line only: template-literal state is not carried across lines, which is
// fine for import extraction (an import statement never sits inside one).
const truncateAtLineComment = (raw: string): string => {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      return raw.slice(0, i);
    }
  }
  return raw;
};

// First path segment of `p` after `prefix` (the slice name), or null when `p`
// is not under `prefix`.
const sliceOf = (p: string, prefix: string): string | null => {
  if (!p.startsWith(prefix)) {
    return null;
  }
  const segment = p.slice(prefix.length).split("/").at(0);
  return segment !== undefined && segment.length > 0 ? segment : null;
};

// Path remainder inside a slice (`""` when the specifier targets the slice
// root itself, e.g. `../skills` — which is either a loose shared FILE under
// the prefix or a barrel import; neither resolvable without the filesystem,
// both excluded on purpose).
const restWithinSlice = (p: string, prefix: string, slice: string): string =>
  p.slice(Math.min(p.length, prefix.length + slice.length + 1));

type CrossSliceRule = (file: string, resolved: string) => boolean;

const crossesHandlerDomain: CrossSliceRule = (file, resolved) => {
  const from = sliceOf(file, API_HANDLERS_PREFIX);
  const to = sliceOf(resolved, API_HANDLERS_PREFIX);
  if (from === null || to === null || to === from) {
    return false;
  }
  return restWithinSlice(resolved, API_HANDLERS_PREFIX, to).length > 0;
};

const crossesLibToHandler: CrossSliceRule = (file, resolved) =>
  file.startsWith(API_LIB_PREFIX) && resolved.startsWith(API_HANDLERS_PREFIX);

// `-`-prefixed segments are route-private by TanStack convention; reaching
// one from outside its TOP-LEVEL route dir (nested dirs like
// `_protected.workspaces/$workspaceId/...` belong to `_protected.workspaces`)
// couples route slices.
const ROUTE_PRIVATE_SEGMENT = /(?:^|\/)-/u;

const crossesRoutePrivate: CrossSliceRule = (file, resolved) => {
  const to = sliceOf(resolved, WEB_ROUTES_PREFIX);
  if (to === null) {
    return false;
  }
  const rest = restWithinSlice(resolved, WEB_ROUTES_PREFIX, to);
  if (!ROUTE_PRIVATE_SEGMENT.test(rest)) {
    return false;
  }
  // A file directly under routes/ (routes/dev.tsx) IS the route whose
  // children live in the same-named dir (routes/dev/): strip its extension
  // so the route file's own `-`-private imports stay same-slice. A parent
  // layout (_protected.tsx) reaching into a CHILD route dir
  // (_protected.chat/) still differs after the strip and still counts.
  const from = sliceOf(file, WEB_ROUTES_PREFIX)?.replace(/\.tsx?$/u, "");
  return from !== to;
};

const crossesFeature: CrossSliceRule = (file, resolved) => {
  const from = sliceOf(file, WEB_FEATURES_PREFIX);
  const to = sliceOf(resolved, WEB_FEATURES_PREFIX);
  return from !== null && to !== null && to !== from;
};

// Module specifiers imported by `content`, one entry per import site.
const moduleSpecifiers = (content: string): string[] => {
  const specifiers: string[] = [];
  for (const raw of content.split("\n")) {
    if (COMMENT_LINE.test(raw)) {
      continue;
    }
    const code = truncateAtLineComment(raw);
    for (const match of code.matchAll(MODULE_SPECIFIER)) {
      const spec = match[1];
      if (spec !== undefined) {
        specifiers.push(spec);
      }
    }
  }
  return specifiers;
};

const countCrossSliceImports =
  (crosses: CrossSliceRule): FileCounter =>
  (content, { file }) =>
    moduleSpecifiers(content).filter((spec) => {
      const resolved = resolveSpecifier(file, spec);
      return resolved !== null && crosses(file, resolved);
    }).length;

// --- Slice-private web components -------------------------------------------
// apps/web keeps feature UI in three homes (apps/web/AGENTS.md): route-private
// `-components` for one route, `features/<area>` for a feature several routes
// share, and `components/` for UI shared across features. A file under
// components/ whose every importer sits in one feature dir or one top-level
// route slice is private code parked in the shared bucket. Importers are
// non-test web sources; a components/ file imported by another components/
// file (or by lib/, hooks/, ...) is shared by definition. Unimported files are
// dead code, not misplaced code, and are not counted.
const WEB_SOURCE_GLOB = "apps/web/src/**/*.{ts,tsx}";
const WEB_COMPONENTS_PREFIX = "apps/web/src/components/";
const SPECIFIER_FILE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  "/index.ts",
  "/index.tsx",
] as const;
const SHARED_IMPORTER = "shared";

// The slice an importer belongs to: `features/<area>`, `routes/<top-level
// route>` (routes/dev.tsx and routes/dev/ are one slice, as in
// crossesRoutePrivate), or SHARED_IMPORTER for everything else.
const webImporterSlice = (file: string): string => {
  const feature = sliceOf(file, WEB_FEATURES_PREFIX);
  if (feature !== null) {
    return `features/${feature}`;
  }
  const route = sliceOf(file, WEB_ROUTES_PREFIX);
  if (route !== null) {
    return `routes/${route.replace(/\.tsx?$/u, "")}`;
  }
  return SHARED_IMPORTER;
};

// A dynamic import's argument when it is a literal path.
const LITERAL_MODULE_REQUEST = /^(?:"([^"\\]*)"|'([^'\\]*)'|`([^`\\$]*)`)$/u;

// The modules `content` imports, re-exports from, or loads by a literal
// dynamic import, one entry per site.
const importedSpecifiers = ({ content, file }: SourceText): string[] => {
  const { module } = parseSyntax({ fileName: file, text: content });
  const dynamic = module.dynamicImports.flatMap(({ moduleRequest }) => {
    const literal = LITERAL_MODULE_REQUEST.exec(
      content.slice(moduleRequest.start, moduleRequest.end),
    );
    const spec = literal?.at(1) ?? literal?.at(2) ?? literal?.at(3);
    return spec === undefined ? [] : [spec];
  });
  return [
    ...module.staticImports.map(({ moduleRequest }) => moduleRequest.value),
    ...module.staticExports.flatMap(({ entries }) =>
      entries.flatMap(({ moduleRequest }) =>
        moduleRequest === null ? [] : [moduleRequest.value],
      ),
    ),
    ...dynamic,
  ];
};

const countSliceOwnedWebComponents: RepoCounter = (context) => {
  const sources = scanRepoFiles(context, [WEB_SOURCE_GLOB]);
  const known = new Set(sources);
  const importerSlices = new Map<string, Set<string>>();
  for (const file of sources) {
    const slice = webImporterSlice(file);
    const content = readSource(context, file);
    // The parser's module record, not the per-line MODULE_SPECIFIER scan: a
    // lazily loaded component is formatted as a multi-line `import(...)`.
    for (const spec of importedSpecifiers({ content, file })) {
      const resolved = resolveSpecifier(file, spec);
      if (resolved === null || !resolved.startsWith(WEB_COMPONENTS_PREFIX)) {
        continue;
      }
      const target = SPECIFIER_FILE_SUFFIXES.map(
        (suffix) => `${resolved}${suffix}`,
      ).find((candidate) => known.has(candidate));
      if (target === undefined || target === file) {
        continue;
      }
      const slices = importerSlices.get(target) ?? new Set<string>();
      slices.add(slice);
      importerSlices.set(target, slices);
    }
  }

  const files = new Map<string, number>();
  let count = 0;
  for (const [component, slices] of importerSlices) {
    if (slices.size === 1 && !slices.has(SHARED_IMPORTER)) {
      files.set(component, 1);
      count += 1;
    }
  }
  return { count, files: Object.fromEntries(files) };
};

// --- Metric table -----------------------------------------------------------

// Capabilities carrying no authored `description` are rejected by
// apps/api/scripts/capability-description-guard.ts, not counted here.
// Capabilities suppressed from the generic transport are ledgered by exact id
// (apps/api/scripts/capability-file-transport-guard.ts) over the catalog the
// exporter derives in memory, since no catalog file is committed to count.

/**
 * Compound (hyphenated) entries in the closed `DOMAIN_ACTION_VERBS` list. A
 * compound action is a resource plus a verb and belongs in a nested resource
 * directory (`clauses/categories/create.ts` over `clauses/categories-create.ts`),
 * so this holds at 0. A missing list is a moved definition, not a clean count.
 */
const countDomainActionVerbs: RoleSensitiveFileCounter = (
  content,
  { role },
) => {
  const block =
    /export const DOMAIN_ACTION_VERBS = \[([\s\S]*?)\] as const;/u.exec(
      content,
    )?.[1];
  if (block === undefined) {
    if (role === "base") {
      return 0;
    }
    return panic(
      "capability-domain-action-verbs: DOMAIN_ACTION_VERBS not found",
    );
  }
  return (block.match(/^[ \t]*"[a-z0-9]+-[a-z0-9-]*"/gmu) ?? []).length;
};

/**
 * Namespaces where a curated, hand-written command still shares a top-level name
 * with generated capability commands, so `stella <namespace> …` mixes the named
 * MCP tool path and the generic capability executors path. Must reach zero.
 */
const countShadowedNamespaces = (content: string): number => {
  const block =
    /const SHADOWED_NAMESPACE_ALLOWLIST: readonly string\[\] = \[([\s\S]*?)\];/u.exec(
      content,
    )?.[1];
  return block === undefined ? 0 : (block.match(/^[ \t]*"/gmu) ?? []).length;
};

const UNCLASSIFIED_REALTIME_WRITE_CAPABILITIES_FILE =
  "apps/api/src/lib/resource-set-realtime.registry.test.ts";

/**
 * Write capabilities that do not yet declare what they announce to open tabs
 * (UNCLASSIFIED_WRITE_CAPABILITIES in the resource-set realtime registry
 * test). The list only shrinks; it is absent from trees older than the
 * declaration, and a head tree that renames or drops the constant fails
 * loudly rather than reading as zero.
 */
const countUnclassifiedRealtimeWriteCapabilities: RoleSensitiveFileCounter = (
  content,
  { role },
) => {
  const block =
    /const UNCLASSIFIED_WRITE_CAPABILITIES: readonly string\[\] = \[([\s\S]*?)\];/u.exec(
      content,
    )?.[1];
  if (block === undefined) {
    if (role === "base") {
      return 0;
    }
    return panic(
      "unclassified-realtime-write-capabilities: UNCLASSIFIED_WRITE_CAPABILITIES not found",
    );
  }
  return (block.match(/^[ \t]*"/gmu) ?? []).length;
};

const PG_TABLE_MARKER = "p.pgTable(";
const WORKSPACE_ONLY_POLICIES_MARKER = "...wsPolicies()";
const ORGANIZATION_ID_COLUMN_MARKER = "organizationId:";

// Offsets of every occurrence of `marker`, left to right.
const markerOffsets = (source: string, marker: string): number[] => {
  const offsets: number[] = [];
  let offset = source.indexOf(marker);
  while (offset !== -1) {
    offsets.push(offset);
    offset = source.indexOf(marker, offset + marker.length);
  }
  return offsets;
};

// True when some occurrence of `marker` opens a line, i.e. only indentation
// precedes it. Distinguishes a property declaration from the same identifier
// appearing mid-expression.
const hasLineLeadingMarker = (source: string, marker: string): boolean =>
  markerOffsets(source, marker).some((offset) => {
    let start = offset;
    while (
      start > 0 &&
      (source[start - 1] === " " || source[start - 1] === "\t")
    ) {
      start -= 1;
    }
    return start === 0 || source[start - 1] === "\n";
  });

/**
 * Tables that persist an `organization_id` alongside `workspace_id` but
 * authorize rows with `wsPolicies()`, which pins only the workspace. The
 * org-pinned form `wsOrganizationPolicies("<table>")` requires both scopes in
 * every command, so a row whose `organization_id` disagrees with the
 * transaction's tenant stays unreachable however its workspace was authorized.
 * A table with no `organization_id` column has nothing to pin and is not
 * counted; adding the column to such a table is a schema decision, not a
 * policy one. Must stay at zero.
 *
 * Plain substring scanning throughout: the declaration boundaries and both
 * markers are fixed strings, so no pattern here can backtrack.
 */
const countWorkspaceOnlyRlsOnOrgTables: FileCounter = (content, { file }) => {
  const source = stripComments({ content, file });
  const starts = markerOffsets(source, PG_TABLE_MARKER);

  let count = 0;
  for (const [index, start] of starts.entries()) {
    const body = source.slice(start, starts[index + 1] ?? source.length);
    if (
      body.includes(WORKSPACE_ONLY_POLICIES_MARKER) &&
      hasLineLeadingMarker(body, ORGANIZATION_ID_COLUMN_MARKER)
    ) {
      count += 1;
    }
  }
  return count;
};

// --- Failure sinks ------------------------------------------------------------
//
// Terminal failure emissions that bypass the failure owner, counted on
// resolved bindings rather than spellings: `captureError as captureTelemetry`
// is still a capture, a logger reached through destructuring or a computed key
// is still the logger, and an attribute object held in a local is still the
// attribute object. The metric is gated per file, so removing a bypass in one
// file cannot fund a new one in another.

const FAILURE_SINK_MODULES = {
  capture: "apps/api/src/lib/analytics/capture",
  errorTag: "apps/api/src/lib/errors/error-tag",
  errorUtils: "apps/api/src/lib/errors/utils",
  logger: "apps/api/src/lib/observability/logger",
  pgError: "apps/api/src/lib/pg-error",
  aiError: "apps/api/src/lib/ai-error",
  documentProcessingFields:
    "apps/api/src/lib/document-processing-failure-fields",
} as const;

const TERMINAL_CAPTURE_EXPORTS: ReadonlySet<string> = new Set([
  "captureError",
  "captureObservedError",
  "captureRequestError",
]);

// The legacy field helpers: a logger call spreading or calling one of these
// is reporting a failure on its own.
const FOLDED_HELPER_EXPORTS: Readonly<Record<string, ReadonlySet<string>>> = {
  [FAILURE_SINK_MODULES.errorUtils]: new Set([
    "connectionErrorFields",
    "errorClassName",
    "errorFingerprint",
    "errorSystemFields",
    "errorTag",
    "safeErrorTelemetryFields",
    "unredactedErrorFields",
  ]),
  [FAILURE_SINK_MODULES.errorTag]: new Set(["errorClassName", "errorTag"]),
  [FAILURE_SINK_MODULES.pgError]: new Set(["pgErrorFields"]),
  [FAILURE_SINK_MODULES.aiError]: new Set(["providerStatusFields"]),
  // Wrappers composing the helpers above count as the helpers they wrap.
  [FAILURE_SINK_MODULES.documentProcessingFields]: new Set([
    "documentProcessingFailureFields",
  ]),
};

const FAILURE_LOGGER_METHODS: ReadonlySet<string> = new Set([
  "error",
  "request",
  "warn",
]);
const ERROR_ATTRIBUTE_PREFIX = "error.";
const RUNNER_ERROR_WRITER = "logError";
const RUNNER_SOURCE_PREFIX = "apps/legal-atlas-runner/src/";
const PROCESS_STREAMS: ReadonlySet<string> = new Set(["stderr", "stdout"]);

// A module specifier as a repo-relative path without extension, so an alias
// and a relative import of the same module compare equal.
const resolvedModulePath = (file: string, specifier: string): string => {
  if (specifier.startsWith(API_ALIAS_PREFIX)) {
    return `${API_ALIAS_ROOT}/${specifier.slice(API_ALIAS_PREFIX.length)}`;
  }
  if (specifier.startsWith(".")) {
    return path.posix.join(path.posix.dirname(file), specifier);
  }
  return specifier;
};

type FailureSinkBindings = {
  readonly captures: ReadonlySet<string>;
  readonly helpers: ReadonlySet<string>;
  readonly loggers: ReadonlySet<string>;
  /** Local names destructured off the logger, e.g. `const { warn } = logger`. */
  readonly loggerMethods: ReadonlySet<string>;
};

const importedFailureBindings = (
  module: EcmaScriptModule,
  file: string,
): { captures: Set<string>; helpers: Set<string>; loggers: Set<string> } => {
  const captures = new Set<string>();
  const helpers = new Set<string>();
  const loggers = new Set<string>();
  for (const declaration of module.staticImports) {
    const modulePath = resolvedModulePath(
      file,
      declaration.moduleRequest.value,
    );
    for (const entry of declaration.entries) {
      const imported = namedImport(entry);
      if (entry.isType || imported === null) {
        continue;
      }
      const local = entry.localName.value;
      if (
        modulePath === FAILURE_SINK_MODULES.capture &&
        TERMINAL_CAPTURE_EXPORTS.has(imported)
      ) {
        captures.add(local);
      }
      if (FOLDED_HELPER_EXPORTS[modulePath]?.has(imported) === true) {
        helpers.add(local);
      }
      if (modulePath === FAILURE_SINK_MODULES.logger && imported === "logger") {
        loggers.add(local);
      }
    }
  }
  return { captures, helpers, loggers };
};

// Initializers of `const x = …` in the file, for following a name to the
// value it was bound to.
const constInitializers = (program: Program): Map<string, Expression> => {
  const initializers = new Map<string, Expression>();
  walk(program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init !== null
    ) {
      initializers.set(node.id.name, node.init);
    }
  });
  return initializers;
};

// The local name a destructured entry binds, defaulted or not.
const boundName = (pattern: Node): string | null => {
  if (pattern.type === "Identifier") {
    return pattern.name;
  }
  return pattern.type === "AssignmentPattern" &&
    pattern.left.type === "Identifier"
    ? pattern.left.name
    : null;
};

const loggerMethodAliases = (
  program: Program,
  loggers: ReadonlySet<string>,
): Set<string> => {
  const aliases = new Set<string>();
  walk(program, (node) => {
    if (
      node.type !== "VariableDeclarator" ||
      node.id.type !== "ObjectPattern" ||
      node.init?.type !== "Identifier" ||
      !loggers.has(node.init.name)
    ) {
      return;
    }
    for (const element of node.id.properties) {
      // `{ warn }`, `{ warn: log }` or `{ ...warn }`: the method read and the
      // name it is bound to.
      const local = boundName(
        element.type === "RestElement" ? element.argument : element.value,
      );
      let method = local;
      if (element.type !== "RestElement") {
        method =
          !element.computed && element.key.type === "Identifier"
            ? element.key.name
            : null;
      }
      if (
        method !== null &&
        local !== null &&
        FAILURE_LOGGER_METHODS.has(method)
      ) {
        aliases.add(local);
      }
    }
  });
  return aliases;
};

const MAX_ATTRIBUTE_FOLLOW_DEPTH = 3;

// A key or member name, not a value reference that could be followed.
const isNameOfParent = (
  node: Node,
  parent: Node | undefined,
  grandparent: Node | undefined,
): boolean =>
  parent !== undefined &&
  ((isPropertyAccess(parent) && parent.property === node) ||
    (isPropertyAssignment(parent, grandparent) &&
      !parent.computed &&
      parent.key === node));

// Whether an attribute expression carries error fields: an `error.*` key, or
// a folded helper called or spread anywhere inside it. A name is followed to
// its initializer, so a record assembled in a local still counts.
const carriesErrorFields = (
  expression: Node,
  bindings: FailureSinkBindings,
  initializers: ReadonlyMap<string, Expression>,
  depth = 0,
): boolean => {
  let found = false;
  walk(expression, (node, ancestors) => {
    if (found) {
      return "skip-children";
    }
    const parent = ancestors.at(-1);
    if (
      isObjectLiteralProperty(node, parent) &&
      node.kind === "init" &&
      !node.method &&
      propertyNameText(node)?.startsWith(ERROR_ATTRIBUTE_PREFIX) === true
    ) {
      found = true;
      return "skip-children";
    }
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      bindings.helpers.has(node.callee.name)
    ) {
      found = true;
      return "skip-children";
    }
    if (
      node.type === "Identifier" &&
      depth < MAX_ATTRIBUTE_FOLLOW_DEPTH &&
      !isNameOfParent(node, parent, ancestors.at(-2))
    ) {
      const initializer = initializers.get(node.name);
      if (
        initializer !== undefined &&
        initializer !== expression &&
        carriesErrorFields(initializer, bindings, initializers, depth + 1)
      ) {
        found = true;
        return "skip-children";
      }
    }
    return undefined;
  });
  return found;
};

// `logger.warn(…)`, `logger["warn"](…)`, or a destructured `warn(…)`: the
// method called, or null for any other call.
const failureLoggerMethod = (
  call: CallExpression,
  bindings: FailureSinkBindings,
): string | null => {
  const callee = call.callee;
  if (callee.type === "Identifier") {
    return bindings.loggerMethods.has(callee.name) ? callee.name : null;
  }
  if (
    callee.type !== "MemberExpression" ||
    callee.object.type !== "Identifier" ||
    !bindings.loggers.has(callee.object.name)
  ) {
    return null;
  }
  if (isPropertyAccess(callee)) {
    return FAILURE_LOGGER_METHODS.has(callee.property.name)
      ? callee.property.name
      : null;
  }
  const method = callee.computed ? stringLiteralValue(callee.property) : null;
  return method !== null && FAILURE_LOGGER_METHODS.has(method) ? method : null;
};

// A string or substitution-free template literal's value.
const stringLiteralLikeValue = (node: Node): string | null => {
  if (node.type === "TemplateLiteral") {
    return node.expressions.length === 0
      ? (node.quasis.at(0)?.value.cooked ?? null)
      : null;
  }
  return stringLiteralValue(node);
};

// The notices of `apps/web/src/lib/errors/user-toast.ts` that take their title
// as the second argument.
const FAILURE_NOTICES: ReadonlySet<string> = new Set([
  "describeUserError",
  "notifyAuthClientError",
  "notifyUserError",
  "notifyUserProblem",
]);
// A translator bound to a namespace is called with the last part alone.
const GENERIC_FAILURE_KEY_TEXTS: ReadonlySet<string> = new Set(
  GENERIC_FAILURE_TEXT_KEYS.flatMap((key) => [
    key,
    key.slice(key.lastIndexOf(".") + 1),
  ]),
);

/** One per failure notice titled with a text that names no action. */
const countGenericFailureTitles: FileCounter = (content, { file }) => {
  if (![...FAILURE_NOTICES].some((name) => content.includes(name))) {
    return 0;
  }
  let count = 0;
  walk(parseSyntax({ fileName: file, text: content }).program, (node) => {
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "Identifier" ||
      !FAILURE_NOTICES.has(node.callee.name)
    ) {
      return;
    }
    const title = node.arguments.at(1);
    if (
      title !== undefined &&
      holdsLiteral(title, {
        literal: "string",
        values: GENERIC_FAILURE_KEY_TEXTS,
      })
    ) {
      count += 1;
    }
  });
  return count;
};

const isProcessStreamWrite = (call: CallExpression): boolean => {
  const callee = call.callee;
  const target = call.arguments.at(0);
  return (
    isPropertyAccess(callee) &&
    isIdentifierNamed(callee.object, "Bun") &&
    callee.property.name === "write" &&
    target !== undefined &&
    isPropertyAccess(target) &&
    isIdentifierNamed(target.object, "Bun") &&
    PROCESS_STREAMS.has(target.property.name)
  );
};

const isTerminalCapture = (
  call: CallExpression,
  bindings: FailureSinkBindings,
): boolean => {
  const callee = call.callee;
  if (callee.type === "Identifier") {
    return bindings.captures.has(callee.name);
  }
  // A capture reached as a member (`telemetry.captureRequestError(…)`) is the
  // same terminal call; the adapter seams' `captureError` members are counted
  // by their own inventory metric instead.
  return (
    isPropertyAccess(callee) && callee.property.name === "captureRequestError"
  );
};

const countDirectFailureSinksAs = (content: string, file: string): number => {
  const { module, program } = parseSyntax({ fileName: file, text: content });
  const imported = importedFailureBindings(module, file);
  const bindings: FailureSinkBindings = {
    ...imported,
    loggerMethods: loggerMethodAliases(program, imported.loggers),
  };
  const initializers = constInitializers(program);
  const isRunner = file.startsWith(RUNNER_SOURCE_PREFIX);
  let count = 0;
  walk(program, (node) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const method = failureLoggerMethod(node, bindings);
    const attributes =
      method === "request" ? node.arguments.at(0) : node.arguments.at(1);
    if (
      isTerminalCapture(node, bindings) ||
      isProcessStreamWrite(node) ||
      (isRunner && isIdentifierNamed(node.callee, RUNNER_ERROR_WRITER)) ||
      (method !== null &&
        attributes !== undefined &&
        carriesErrorFields(attributes, bindings, initializers))
    ) {
      count += 1;
    }
  });
  return count;
};

const countDirectFailureSinks: FileCounter = (content, { file }) =>
  countDirectFailureSinksAs(content, file);

// `callbacks.captureError(…)`-shaped seams: adapters that also do generation
// bookkeeping, inventoried apart from the terminal sinks above.
const countAnalyticsCallbackSeams: FileCounter = (content, { file }) => {
  if (!mayNameIdentifier(content, "captureError")) {
    return 0;
  }
  const { program } = parseSyntax({ fileName: file, text: content });
  let count = 0;
  walk(program, (node) => {
    if (
      node.type === "CallExpression" &&
      isPropertyAccess(node.callee) &&
      node.callee.property.name === "captureError"
    ) {
      count += 1;
    }
  });
  return count;
};

const FAILURE_SINK_FACTORY = "failureSink";

// The `failureSink({ … })` spec objects in a file.
const failureSinkSpecs = ({
  content,
  file,
}: SourceText): ObjectExpression[] => {
  if (!mayNameIdentifier(content, FAILURE_SINK_FACTORY)) {
    return [];
  }
  const { program } = parseSyntax({ fileName: file, text: content });
  const specs: ObjectExpression[] = [];
  walk(program, (node) => {
    const spec =
      node.type === "CallExpression" ? node.arguments.at(0) : undefined;
    if (
      node.type === "CallExpression" &&
      isIdentifierNamed(node.callee, FAILURE_SINK_FACTORY) &&
      spec?.type === "ObjectExpression"
    ) {
      specs.push(spec);
    }
  });
  return specs;
};

const specProperty = (
  spec: ObjectExpression,
  name: string,
): ObjectProperty | undefined =>
  spec.properties.find(
    (property): property is ObjectProperty =>
      isPropertyAssignment(property, spec) &&
      propertyNameText(property) === name,
  );

// One per local expectation a sink handle declares.
const countFailureSinkExpectations: FileCounter = (content, { file }) => {
  let total = 0;
  for (const spec of failureSinkSpecs({ content, file })) {
    const expected = specProperty(spec, "expected")?.value;
    if (expected?.type === "ArrayExpression") {
      total += expected.elements.length;
    }
  }
  return total;
};

// One per sink handle whose output is pinned to its pre-migration channel.
const countFailureLegacyOutputPins: FileCounter = (content, { file }) =>
  failureSinkSpecs({ content, file }).filter(
    (spec) => specProperty(spec, "legacy") !== undefined,
  ).length;

const HANDLER_ERROR_CLASS = "HandlerError";
const CLASSIFY_FAILURE = "classifyFailure";
const SERVER_ERROR_STATUSES: ReadonlySet<string> = new Set([
  "500",
  "502",
  "503",
]);
const GRADED_HANDLER_CODES: ReadonlySet<string> = new Set(
  Object.keys(GRADED_HANDLER_CODE_REASON),
);

// Whether any literal of `literal` type in the expression (a ternary branch,
// a lookup default) is one of `values`. The type is kept: a status matches
// only number literals, so `raw === "500"` names no status.
const holdsLiteral = (
  expression: Node,
  {
    literal,
    values,
  }: { literal: "number" | "string"; values: ReadonlySet<string> },
): boolean => {
  let found = false;
  walk(expression, (node) => {
    if (found) {
      return "skip-children";
    }
    if (
      node.type === "Literal" &&
      typeof node.value === literal &&
      values.has(String(node.value))
    ) {
      found = true;
    }
    return undefined;
  });
  return found;
};

const mayAnswerServerError = (expression: Node): boolean =>
  holdsLiteral(expression, {
    literal: "number",
    values: SERVER_ERROR_STATUSES,
  });

const unwrapParentheses = (expression: Node): Node =>
  expression.type === "ParenthesizedExpression"
    ? unwrapParentheses(expression.expression)
    : expression;

/**
 * One per `new HandlerError({ status: 5xx, … })` the failure grader can only
 * call `unclassified`: no graded `code` literal, and not branded by a
 * `classifyFailure(…)` wrapped around the construction. A status written as
 * any expression holding a 5xx literal (a ternary, a lookup default) counts;
 * an opaque status variable is out of reach of a syntax census.
 */
const countUnclassifiedHandlerFailures: FileCounter = (content, { file }) => {
  if (!content.includes(HANDLER_ERROR_CLASS)) {
    return 0;
  }
  const { program } = parseSyntax({ fileName: file, text: content });
  const classified = new Set<Node>();
  let count = 0;
  walk(program, (node) => {
    if (
      node.type === "CallExpression" &&
      isIdentifierNamed(node.callee, CLASSIFY_FAILURE)
    ) {
      const branded = node.arguments.at(0);
      if (branded !== undefined) {
        classified.add(unwrapParentheses(branded));
      }
    }
    const spec =
      node.type === "NewExpression" ? node.arguments.at(0) : undefined;
    if (
      node.type === "NewExpression" &&
      isIdentifierNamed(node.callee, HANDLER_ERROR_CLASS) &&
      spec?.type === "ObjectExpression" &&
      !classified.has(node)
    ) {
      const status = specProperty(spec, "status")?.value;
      const code = specProperty(spec, "code")?.value;
      const codeText = code === undefined ? null : stringLiteralLikeValue(code);
      const graded = codeText !== null && GRADED_HANDLER_CODES.has(codeText);
      if (status !== undefined && mayAnswerServerError(status) && !graded) {
        count += 1;
      }
    }
  });
  return count;
};

const VALIDATION_ERROR_CODES: ReadonlySet<string> = new Set([
  "validation_error",
]);
const VALIDATION_STATUS_TEXTS: ReadonlySet<string> = new Set(
  VALIDATION_ERROR_STATUSES.map(String),
);

/**
 * One per `new HandlerError({ … })` that refuses as `validation_error` (its
 * `code` literal, or no `code` and a 400/413/422 status) without `issues`, or
 * with `issues: []`. The MCP envelope then names no field (`(root)`), so the
 * call log cannot say what was refused.
 *
 * A syntactic subset, not the envelope: it misses a domain code that falls
 * back to a validation status, refusals built by factory helpers or
 * subclasses, spreads, and opaque codes or statuses; it counts any branch
 * holding a validation literal (`ok ? 400 : 404`, or a status compared with
 * 400) and leaves out issues that name only the root.
 */
const countIssuelessValidationRefusals: FileCounter = (content, { file }) => {
  if (!content.includes(HANDLER_ERROR_CLASS)) {
    return 0;
  }
  const { program } = parseSyntax({ fileName: file, text: content });
  let count = 0;
  walk(program, (node) => {
    const spec =
      node.type === "NewExpression" &&
      isIdentifierNamed(node.callee, HANDLER_ERROR_CLASS)
        ? node.arguments.at(0)
        : undefined;
    if (
      spec?.type !== "ObjectExpression" ||
      spec.properties.some((property) => property.type === "SpreadElement")
    ) {
      return;
    }
    // Shorthand counts as written: `{ issues }` names issues, and a
    // shorthand `code` or `status` is opaque.
    const names = (name: string) =>
      spec.properties.some(
        (property) =>
          property.type !== "SpreadElement" &&
          propertyNameText(property) === name,
      );
    const issues = specProperty(spec, "issues")?.value;
    const namesNoIssue =
      issues?.type === "ArrayExpression" && issues.elements.length === 0;
    if (names("issues") && !namesNoIssue) {
      return;
    }
    const code = specProperty(spec, "code")?.value;
    const status = specProperty(spec, "status")?.value;
    const refusesValidation = names("code")
      ? code !== undefined &&
        holdsLiteral(code, {
          literal: "string",
          values: VALIDATION_ERROR_CODES,
        })
      : status !== undefined &&
        holdsLiteral(status, {
          literal: "number",
          values: VALIDATION_STATUS_TEXTS,
        });
    if (refusesValidation) {
      count += 1;
    }
  });
  return count;
};

const MODEL_DISPATCH_NAMES: ReadonlySet<string> = new Set(
  MODEL_OPERATION_NAMES,
);

// `ns.name` or `ns["name"]`, or the name itself.
const namesModelDispatch = (node: Node): boolean => {
  if (node.type === "Identifier") {
    return MODEL_DISPATCH_NAMES.has(node.name);
  }
  if (node.type !== "MemberExpression") {
    return false;
  }
  const name = node.computed
    ? stringLiteralValue(node.property)
    : keyText(node.property);
  return name !== null && MODEL_DISPATCH_NAMES.has(name);
};

// An import or export of a type only, which reaches nothing at runtime.
const isTypeOnlyModuleEntry = (node: Node): boolean =>
  ((node.type === "ImportDeclaration" || node.type === "ImportSpecifier") &&
    node.importKind === "type") ||
  ((node.type === "ExportNamedDeclaration" ||
    node.type === "ExportSpecifier") &&
    node.exportKind === "type");

// Syntax that reaches nothing at runtime. A name in it, a parameter's
// included, neither calls a dispatch function nor binds one.
const isErasedSyntax = (node: Node, parent: Node | undefined): boolean =>
  isTypeSyntax(node, parent) ||
  isTypeOnlyModuleEntry(node) ||
  node.type === "TSInterfaceDeclaration" ||
  node.type === "TSDeclareFunction" ||
  node.type === "TSEmptyBodyFunctionExpression";

// Local names a dispatch function is bound to: a renamed import, a renamed
// destructured entry, or a copy of the function or of another such name.
const modelDispatchAliases = (program: Program): ReadonlySet<string> => {
  const aliases = new Set<string>();
  const copies: { name: string; source: string }[] = [];
  walk(program, (node, ancestors) => {
    if (isErasedSyntax(node, ancestors.at(-1))) {
      return "skip-children";
    }
    if (node.type === "ImportSpecifier" && namesModelDispatch(node.imported)) {
      aliases.add(node.local.name);
    }
    if (node.type === "ObjectPattern") {
      for (const property of node.properties) {
        const name =
          property.type === "Property" && namesModelDispatch(property.key)
            ? boundName(property.value)
            : null;
        if (name !== null) {
          aliases.add(name);
        }
      }
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init !== null
    ) {
      if (namesModelDispatch(node.init)) {
        aliases.add(node.id.name);
      } else if (node.init.type === "Identifier") {
        copies.push({ name: node.id.name, source: node.init.name });
      }
    }
    return undefined;
  });
  for (let known = -1; known !== aliases.size;) {
    known = aliases.size;
    for (const { name, source } of copies) {
      if (aliases.has(source)) {
        aliases.add(name);
      }
    }
  }
  return aliases;
};

// Where an identifier only spells a name: a declared member or literal key, or
// the binding of an alias, whose source is what counts.
const isNameOnly = (node: Node, ancestors: readonly Node[]): boolean => {
  const parent = ancestors.at(-1);
  if (parent?.type === "Property") {
    return ancestors.at(-2)?.type === "ObjectPattern"
      ? parent.value === node && !parent.shorthand
      : parent.key === node && !parent.computed && !parent.shorthand;
  }
  if (
    parent?.type === "MethodDefinition" ||
    parent?.type === "PropertyDefinition" ||
    parent?.type === "TSMethodSignature" ||
    parent?.type === "TSPropertySignature"
  ) {
    return parent.key === node && !parent.computed;
  }
  return (
    (parent?.type === "ImportSpecifier" && parent.imported !== node) ||
    (parent?.type === "VariableDeclarator" && parent.id === node)
  );
};

// Value references to a dispatch function: imports, re-exports, calls and
// hand-ons, under its own name or an alias. Strings, comments and types name
// it without reaching it.
const countModelDispatchReferences: FileCounter = (content, { file }) => {
  if (!MODEL_OPERATION_NAMES.some((name) => mayNameIdentifier(content, name))) {
    return 0;
  }
  const { program } = parseSyntax({ fileName: file, text: content });
  const aliases = modelDispatchAliases(program);
  // A shorthand holds two nodes at one position.
  const references = new Set<number>();
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (isErasedSyntax(node, parent)) {
      return "skip-children";
    }
    if (node.type === "MemberExpression" && namesModelDispatch(node)) {
      references.add(node.property.start);
    } else if (
      node.type === "Identifier" &&
      !isNameOnly(node, ancestors) &&
      (MODEL_DISPATCH_NAMES.has(node.name) ||
        (aliases.has(node.name) &&
          !(
            parent?.type === "MemberExpression" &&
            parent.property === node &&
            !parent.computed
          )))
    ) {
      references.add(node.start);
    }
    return undefined;
  });
  return references.size;
};

const reachesModelDispatch: FileCounter = (content, measurement) =>
  Math.min(1, countModelDispatchReferences(content, measurement));

const MODEL_DISPATCH_OWNERS: ReadonlySet<string> = new Set(
  modelRequestSendMode.owner,
);
const isExcludedModelDispatchSource = (file: string): boolean =>
  isExcludedSource(file) || MODEL_DISPATCH_OWNERS.has(file);

const LOCAL_RUN_BACKLOG_REL =
  "apps/api/src/lib/ai-execution/local-run-backlog.ts";
// The constant's name and value: an entry may state either.
const CLOUD_ONLY_MARKER = "CLOUD_ONLY_CHAT_TOOL";
const CLOUD_ONLY_CHAT_TOOL = "cloud_only";

const withoutTypeAssertion = (
  node: Node | null | undefined,
): Node | null | undefined =>
  node?.type === "TSAsExpression" || node?.type === "TSSatisfiesExpression"
    ? withoutTypeAssertion(node.expression)
    : node;

/** What a module's top level declares as `name`, exported or not. */
const declaredValueOf = (
  { program }: ReturnType<typeof parseSyntax>,
  name: string,
) =>
  withoutTypeAssertion(
    program.body
      .flatMap((statement) => {
        const declaration =
          statement.type === "ExportNamedDeclaration"
            ? statement.declaration
            : statement;
        return declaration?.type === "VariableDeclaration"
          ? declaration.declarations
          : [];
      })
      .find(({ id }) => isIdentifierNamed(id, name))?.init,
  );

// The backlog names a source text declares. Anything but literal entries
// fails: a list this cannot read must not pass for an empty one.
const localRunBacklogNames = (
  content: string,
  role: MeasurementRole,
): readonly string[] => {
  const parsed = parseSyntax({
    fileName: LOCAL_RUN_BACKLOG_REL,
    text: content,
  });
  const unreadable = (name: string): never =>
    panic(`${LOCAL_RUN_BACKLOG_REL}: ${name} is not a list of literal entries`);
  const listed = (name: string) => declaredValueOf(parsed, name);
  const strings = (name: string): readonly string[] => {
    const list = listed(name);
    return list?.type === "ArrayExpression"
      ? list.elements.map(
          (element) =>
            (element === null ? null : stringLiteralValue(element)) ??
            unreadable(name),
        )
      : unreadable(name);
  };
  // A kind that runs by its own path keeps its backlog name, so moving one
  // there lowers nothing: only the owner's completion takes a name away.
  const ownPathKinds = (): readonly string[] => {
    const list = listed("OWN_PATH_KINDS");
    if (list === undefined && role === "base") {
      return [];
    }
    return list?.type === "ArrayExpression"
      ? list.elements.map((element) => {
          const kind =
            element?.type === "ObjectExpression"
              ? element.properties.find(
                  (property) =>
                    property.type === "Property" &&
                    propertyNameText(property) === "kind",
                )
              : undefined;
          return (
            (kind?.type === "Property"
              ? stringLiteralValue(kind.value)
              : null) ?? unreadable("OWN_PATH_KINDS")
          );
        })
      : unreadable("OWN_PATH_KINDS");
  };
  const tools = listed("HAND_WRITTEN_CHAT_TOOLS");
  if (tools?.type !== "ObjectExpression") {
    return unreadable("HAND_WRITTEN_CHAT_TOOLS");
  }
  return [
    ...[...strings("NOT_YET_OWNED_KINDS"), ...ownPathKinds()].map(
      (kind) => `kind:${kind}`,
    ),
    ...strings("CLOUD_ONLY_DECISIONS").map((id) => `decision:${id}`),
    ...tools.properties.flatMap((property) => {
      const tool =
        property.type === "Property" ? propertyNameText(property) : null;
      if (property.type !== "Property" || tool === null) {
        return unreadable("HAND_WRITTEN_CHAT_TOOLS");
      }
      // A tool may gain a harness feature, never lose it or join the map.
      const answer = isIdentifierNamed(property.value, CLOUD_ONLY_MARKER)
        ? CLOUD_ONLY_CHAT_TOOL
        : stringLiteralValue(property.value);
      if (answer === null) {
        return unreadable("HAND_WRITTEN_CHAT_TOOLS");
      }
      return answer === CLOUD_ONLY_CHAT_TOOL
        ? [`tool:${tool}`, `cloud-only-tool:${tool}`]
        : [`tool:${tool}`];
    }),
  ];
};

const countLocalRunBacklog: RepoCounter = (tree) => {
  const present =
    existsSync(path.join(tree.root, LOCAL_RUN_BACKLOG_REL)) &&
    tree.trackedFiles?.has(LOCAL_RUN_BACKLOG_REL) !== false;
  if (!present && tree.role === "head") {
    return panic(`${LOCAL_RUN_BACKLOG_REL} is missing`);
  }
  // A base older than the file has every gap this checkout lists.
  const names = localRunBacklogNames(
    present
      ? readSource(tree, LOCAL_RUN_BACKLOG_REL)
      : readFileSync(path.join(REPO_ROOT, LOCAL_RUN_BACKLOG_REL), "utf-8"),
    tree.role,
  );
  const files = Object.fromEntries(
    names.map((name) => [`${LOCAL_RUN_BACKLOG_REL}#${name}`, 1]),
  );
  return { count: Object.keys(files).length, files };
};

const CHAT_PAGE_ACTION_GAPS_REL =
  "apps/api/src/tests/helpers/chat-page-action-gaps.ts";

const countChatPageActionGaps: RepoCounter = (tree) => {
  const present =
    existsSync(path.join(tree.root, CHAT_PAGE_ACTION_GAPS_REL)) &&
    tree.trackedFiles?.has(CHAT_PAGE_ACTION_GAPS_REL) !== false;
  if (!present && tree.role === "head") {
    return panic(`${CHAT_PAGE_ACTION_GAPS_REL} is missing`);
  }
  // A base older than the file has every gap this checkout lists.
  const list = declaredValueOf(
    parseSyntax({
      fileName: CHAT_PAGE_ACTION_GAPS_REL,
      text: present
        ? readSource(tree, CHAT_PAGE_ACTION_GAPS_REL)
        : readFileSync(
            path.join(REPO_ROOT, CHAT_PAGE_ACTION_GAPS_REL),
            "utf-8",
          ),
    }),
    "CHAT_PAGE_ACTION_GAPS",
  );
  if (list?.type !== "ArrayExpression") {
    return panic(`${CHAT_PAGE_ACTION_GAPS_REL} holds no list`);
  }
  const files = Object.fromEntries(
    list.elements.map((element) => [
      `${CHAT_PAGE_ACTION_GAPS_REL}#${
        (element === null ? null : stringLiteralValue(element)) ??
        panic(`${CHAT_PAGE_ACTION_GAPS_REL} is not a list of literal entries`)
      }`,
      1,
    ]),
  );
  return { count: Object.keys(files).length, files };
};

const FAILURE_SINK_SOURCE_GLOBS = [
  "apps/api/src/**/*.{ts,tsx}",
  "apps/legal-atlas-runner/src/**/*.ts",
] as const;

type MeasurementRole = "head" | "base";
type FileMeasurement = { file: string; role: MeasurementRole };
type FileCounter = (
  content: string,
  measurement: Pick<FileMeasurement, "file">,
) => number;
type RoleSensitiveFileCounter = (
  content: string,
  measurement: FileMeasurement,
) => number;

type ScanContext = SourceTree;

// A repo metric answers a question no single file can — the same helper copied
// into two apps, one name defined in two workspaces, the size of a flat
// catch-all directory — so it reads the whole tree. It returns the same
// per-file breakdown a file metric produces, which keeps the baseline shape,
// the diff, and the regression report identical for both scopes.
type RepoMetricResult = {
  readonly count: number;
  readonly files: Record<string, number>;
};

type RepoCounter = (context: ScanContext) => RepoMetricResult;

export type RatchetMetric = (
  | ({
      readonly scope: "file";
      readonly id: string;
      readonly description: string;
      readonly include: readonly string[];
      readonly exclude: (file: string) => boolean;
      /**
       * Gate every file, not only the total: a file rising above its own
       * baseline fails even when another file fell by as much, so removing
       * one occurrence cannot fund a new one elsewhere.
       */
      readonly perFile?: true;
      /**
       * The baseline is an allowlist of files, and this text tells whoever
       * trips it what new code does instead and how an exception is justified.
       * Needs `perFile`. Each comparison measures the base tree anew, so
       * removed uses cannot leave headroom for the next change.
       */
      readonly allowlist?: string;
    } & (
      | {
          readonly measurement: "role-sensitive";
          readonly count: RoleSensitiveFileCounter;
        }
      | { readonly measurement?: never; readonly count: FileCounter }
    ))
  | {
      readonly scope: "repo";
      readonly id: string;
      readonly description: string;
      readonly count: RepoCounter;
      /** Gate each measured member independently, including virtual file keys. */
      readonly perFile?: true;
    }
) & { readonly growth?: "shrink-only" };

// One decrease-only budget per tracked rule, derived from the single
// tracked-rule table rather than hand-listed here: a rule added to that table
// cannot be forgotten in the metric registry, and the residual budget's
// subtraction always matches the set of budgets that exist.
//
// Scope is every hand-written source file in the repo, not just the two big
// apps. A security waiver in an operational script stands down the same
// invariant as one in a handler, and the rules are enabled well beyond
// `apps/*/src` in `oxlint.config.ts`.
// The `test-integrity` tier budgets rules oxlint enables only on tests, so its
// scan has to keep test files; every other tier guards product code, where a
// directive in a test is noise.
const PER_RULE_SUPPRESSION_METRICS: readonly RatchetMetric[] =
  TRACKED_SUPPRESSION_RULES.map(({ rule, tier, guards }) => ({
    scope: "file",
    id: suppressionMetricId(rule),
    description: `${rule} disable directives, repo-wide (${tier} tier: ${guards}). Bare directives count, because they silence this rule too.`,
    include: ALL_SOURCE_GLOBS,
    exclude:
      tier === "test-integrity"
        ? isExcludedTestInclusiveSource
        : isExcludedSource,
    count: countTrackedRuleSuppressions(rule),
  }));

type ConnectWeight = {
  readonly file: string;
  readonly totalChars: number;
  readonly modelVisibleTokens: number | null;
};

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/**
 * The committed connect-time weight files, one per default MCP tool. The
 * budget test holds them equal to the registry, so the base tree's files are
 * the base's measurement and no total is committed anywhere.
 */
const connectWeights = (context: ScanContext): readonly ConnectWeight[] =>
  globFiles(context, `${MCP_CONNECT_WEIGHT_DIRECTORY}/*.json`)
    .toSorted(compareCodeUnit)
    .map((file) => {
      const parsed: unknown = JSON.parse(readSource(context, file));
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("totalChars" in parsed) ||
        !("modelVisibleTokens" in parsed)
      ) {
        return panic(`${file} is not a connect weight`);
      }
      const { totalChars, modelVisibleTokens } = parsed;
      if (
        !isCount(totalChars) ||
        (modelVisibleTokens !== null && !isCount(modelVisibleTokens))
      ) {
        return panic(`${file} holds a weight that is not a count`);
      }
      return { file, totalChars, modelVisibleTokens };
    });

const sumOfWeights = (
  weights: readonly ConnectWeight[],
  weightOf: (weight: ConnectWeight) => number | null,
): RepoMetricResult => {
  const files = new Map<string, number>();
  for (const weight of weights) {
    const value = weightOf(weight);
    if (value !== null && value > 0) {
      files.set(weight.file, value);
    }
  }
  return {
    count: [...files.values()].reduce((total, value) => total + value, 0),
    files: Object.fromEntries(files),
  };
};

const SEARCH_SCORE_BASELINE_REL =
  "apps/api/src/tests/query-perf/search-score.baseline.json";

/**
 * Every work and quality count of the scorecard baseline, keyed
 * `shape#stage`. The scorecard fails a measurement above its baseline and one
 * more than five percent below it; this keeps the baseline itself from rising
 * unfunded, one key at a time, so a trade between shapes or stages is never
 * netted out.
 */
const searchScoreBaselineCounts = (content: string): Record<string, number> => {
  const parsed: unknown = JSON.parse(content);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("shapes" in parsed) ||
    typeof parsed.shapes !== "object" ||
    parsed.shapes === null
  ) {
    return panic("search-score baseline must hold shapes");
  }
  const counts = new Map<string, number>();
  for (const [shape, measurement] of Object.entries(parsed.shapes)) {
    if (typeof measurement !== "object" || measurement === null) {
      return panic(`search-score baseline shape ${shape} is not a measurement`);
    }
    for (const group of ["work", "quality"] as const) {
      const stages: unknown = group in measurement ? measurement[group] : null;
      if (typeof stages !== "object" || stages === null) {
        return panic(`search-score baseline ${shape} lacks ${group}`);
      }
      for (const [stage, value] of Object.entries(stages)) {
        if (typeof value !== "number" || !Number.isInteger(value)) {
          return panic(
            `search-score baseline ${shape}#${stage} is not a count`,
          );
        }
        // A zero is an absent key: the gate reads a missing key as zero.
        if (value > 0) {
          counts.set(`${shape}#${stage}`, value);
        }
      }
    }
  }
  return Object.fromEntries(counts);
};

// The count scripts/check-instruction-enforcement.ts holds equal to the
// `[review]` tags in the instruction sources; this metric keeps it falling.
const countReviewOnlyInstructionRules: FileCounter = (content) => {
  const parsed: unknown = JSON.parse(content);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("reviewOnlyRules" in parsed) ||
    typeof parsed.reviewOnlyRules !== "number"
  ) {
    return panic("instruction-enforcement ledger must hold reviewOnlyRules");
  }
  return parsed.reviewOnlyRules;
};

type CachedOutboundRefs = {
  readonly content: string;
  /** The tree's transport-free package subpaths the refs were read with. */
  readonly freeSubpaths: string;
  readonly refs: readonly string[];
};

// A package subpath's classification follows its module graph, so each tree
// reads its own.
const TRANSPORT_FREE_SUBPATHS = new WeakMap<
  ScanContext,
  { readonly set: ReadonlySet<string>; readonly key: string }
>();

const transportFreeSubpathsOf = (context: ScanContext) => {
  const known = TRANSPORT_FREE_SUBPATHS.get(context);
  if (known !== undefined) {
    return known;
  }
  const set = readTransportFreeSubpaths(repositoryReader(context.root));
  const read = { set, key: [...set].toSorted().join("\n") };
  TRANSPORT_FREE_SUBPATHS.set(context, read);
  return read;
};

const OUTBOUND_TRANSPORT_REFS_CACHE = new WeakMap<
  ScanContext,
  Map<string, CachedOutboundRefs>
>();

const PREVIOUS_OUTBOUND_REFS = new WeakMap<
  ScanContext,
  ReadonlyMap<string, CachedOutboundRefs>
>();

const cachedOutboundTransportReferences = (
  context: ScanContext,
  file: string,
): readonly string[] => {
  let byFile = OUTBOUND_TRANSPORT_REFS_CACHE.get(context);
  if (byFile === undefined) {
    byFile = new Map<string, CachedOutboundRefs>();
    OUTBOUND_TRANSPORT_REFS_CACHE.set(context, byFile);
  }
  const cached = byFile.get(file);
  if (cached !== undefined) {
    return cached.refs;
  }
  const content = readSource(context, file);
  const free = transportFreeSubpathsOf(context);
  const earlier = PREVIOUS_OUTBOUND_REFS.get(context)?.get(file);
  const refs =
    earlier?.content === content && earlier.freeSubpaths === free.key
      ? earlier.refs
      : outboundTransportReferences({
          file,
          text: content,
          transportFreeSubpaths: free.set,
        });
  byFile.set(file, { content, freeSubpaths: free.key, refs });
  return refs;
};

const countOutboundIndirectAccessExceptions = (
  context: ScanContext,
): RepoMetricResult => {
  const flagged = scanRepoFiles(context, [
    "apps/api/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
    "apps/{web,collab}/src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
    "packages/*/src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  ]).filter(
    (file) =>
      isOutboundProductionModule(file) &&
      cachedOutboundTransportReferences(context, file).includes(
        "indirect:transport",
      ),
  );
  const files: Record<string, number> = Object.fromEntries(
    flagged.map((file) => [file, 1]),
  );
  return { count: flagged.length, files };
};

// --- Repo-scope counters ----------------------------------------------------
// Duplication is invisible to a per-file counter: the second copy of a helper
// is a perfectly ordinary file. These counters compare files against each
// other, and measure the flat buckets a copy lands in when extracting a package
// feels expensive.

const APP_LIB_GLOB = "apps/*/src/lib/**/*.{ts,tsx}";
const WORKSPACE_OWNED_GLOBS = [
  APP_LIB_GLOB,
  "packages/*/src/**/*.{ts,tsx}",
] as const;
const API_LIB_DIR = "apps/api/src/lib";
const WEB_LIB_DIR = "apps/web/src/lib";
// Direct children that hold test scaffolding rather than product code: the
// bucket metric counts what a domain directory or a package would own.
const NON_PRODUCT_LIB_ENTRIES = new Set(["__fixtures__", "__tests__", "tests"]);

// `apps/web`, `packages/ui`: the workspace a file belongs to.
const workspaceOf = (rel: string): string =>
  rel.split("/").slice(0, 2).join("/");

const scanRepoFiles = (
  tree: SourceTree,
  globs: readonly string[],
): readonly string[] => {
  const seen = new Set<string>();
  for (const glob of globs) {
    for (const rel of globFiles(tree, glob)) {
      if (!isExcludedSource(rel)) {
        seen.add(rel);
      }
    }
  }
  return [...seen].toSorted();
};

// Every file whose path below `src/lib` also exists under another app's
// `src/lib`, both sides included: a copy is two files, and either one may be
// the one deleted. The key is the path, not the basename: `lib/collation.ts` in
// two apps is one helper twice, while `lib/knowledge/types.ts` and
// `lib/chat/types.ts` are two domains sharing a convention name.
const LIB_SEGMENT = "/src/lib/";

const countCrossAppLibPathCopies: RepoCounter = (context) => {
  const byLibPath = new Map<string, Map<string, string[]>>();
  for (const rel of scanRepoFiles(context, [APP_LIB_GLOB])) {
    const libPath = rel.slice(rel.indexOf(LIB_SEGMENT) + LIB_SEGMENT.length);
    const app = workspaceOf(rel);
    const byApp = byLibPath.get(libPath) ?? new Map<string, string[]>();
    const copies = byApp.get(app) ?? [];
    copies.push(rel);
    byApp.set(app, copies);
    byLibPath.set(libPath, byApp);
  }

  const files = new Map<string, number>();
  let count = 0;
  for (const byApp of byLibPath.values()) {
    if (byApp.size < 2) {
      continue;
    }
    for (const copies of byApp.values()) {
      for (const rel of copies) {
        files.set(rel, 1);
        count += 1;
      }
    }
  }
  return { count, files: Object.fromEntries(files) };
};

// A top-level exported binding. Line-anchored, so a nested or re-exported
// declaration is not a definition this metric owns. Known limit, in the spirit
// of the counters above: an unindented `export const X` inside a block comment
// or a template literal reads as a definition.
const TOP_LEVEL_EXPORTED_BINDING =
  /^export\s+(?:async\s+)?(?:const|function|class|type|interface)\s+(?<name>[A-Za-z_$][\w$]*)/gmu;
// Short names (`id`, `Row`, `env`) collide by accident, not by duplication.
const MIN_DUPLICATE_EXPORT_NAME_LENGTH = 4;

// One name defined in N workspaces costs N-1: one workspace owns it, every
// other definition is the copy that should have imported it instead.
const countCrossWorkspaceDuplicateExportNames: RepoCounter = (context) => {
  const definitions = new Map<string, Map<string, string>>();
  for (const rel of scanRepoFiles(context, WORKSPACE_OWNED_GLOBS)) {
    // A name emitted by a code generator is the generator's to deduplicate.
    if (rel.includes("/generated/")) {
      continue;
    }
    const content = readSource(context, rel);
    for (const match of content.matchAll(TOP_LEVEL_EXPORTED_BINDING)) {
      const name = match.groups?.["name"] ?? "";
      if (name.length < MIN_DUPLICATE_EXPORT_NAME_LENGTH) {
        continue;
      }
      const byWorkspace = definitions.get(name) ?? new Map<string, string>();
      // Files arrive sorted, so the first file a workspace defines the name in
      // is the one the extra is attributed to.
      if (!byWorkspace.has(workspaceOf(rel))) {
        byWorkspace.set(workspaceOf(rel), rel);
      }
      definitions.set(name, byWorkspace);
    }
  }

  const files = new Map<string, number>();
  let count = 0;
  for (const byWorkspace of definitions.values()) {
    const workspaces = [...byWorkspace.keys()].toSorted();
    for (const workspace of workspaces.slice(1)) {
      const rel =
        byWorkspace.get(workspace) ??
        panic(`ratchet lost the defining file for ${workspace}`);
      files.set(rel, (files.get(rel) ?? 0) + 1);
      count += 1;
    }
  }
  return { count, files: Object.fromEntries(files) };
};

// Direct children of a flat lib bucket, one per entry: the bucket's size is the
// metric, so a new file and a new directory cost the same.
const countLibTopLevelEntries =
  (libDir: string): RepoCounter =>
  ({ root, trackedFiles }) => {
    const dir = path.join(root, libDir);
    if (!existsSync(dir)) {
      return { count: 0, files: {} };
    }
    const trackedEntries =
      trackedFiles === undefined
        ? undefined
        : new Set(
            [...trackedFiles]
              .filter((file) => file.startsWith(`${libDir}/`))
              .map((file) =>
                file
                  .slice(libDir.length + 1)
                  .split("/")
                  .at(0),
              ),
          );
    const files = new Map<string, number>();
    let count = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = `${libDir}/${entry.name}`;
      if (
        NON_PRODUCT_LIB_ENTRIES.has(entry.name) ||
        isExcludedSource(rel) ||
        (trackedEntries !== undefined && !trackedEntries.has(entry.name))
      ) {
        continue;
      }
      files.set(rel, 1);
      count += 1;
    }
    return { count, files: Object.fromEntries(files) };
  };

const THIRD_PARTY_DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

const parseJson5Record = (
  tree: SourceTree,
  rel: string,
): Record<string, unknown> => {
  const parsed = Result.try((): unknown =>
    Bun.JSON5.parse(readSource(tree, rel)),
  );
  if (Result.isError(parsed) || !isRecord(parsed.value)) {
    return panic(`${rel} must contain a JSON5 object`);
  }
  return parsed.value;
};

const countDirectThirdPartyDeclarations: RepoCounter = (context) => {
  const { root, trackedFiles } = context;
  const manifests =
    trackedFiles === undefined || trackedFiles.has("package.json")
      ? ["package.json"]
      : [];
  for (const group of ["apps", "packages"] as const) {
    const directory = path.join(root, group);
    if (!existsSync(directory)) {
      continue;
    }
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        existsSync(path.join(directory, entry.name, "package.json")) &&
        (trackedFiles === undefined ||
          trackedFiles.has(`${group}/${entry.name}/package.json`))
      ) {
        manifests.push(`${group}/${entry.name}/package.json`);
      }
    }
  }

  const files = new Map<string, number>();
  let count = 0;
  for (const rel of manifests.toSorted()) {
    const manifest = parseJson5Record(context, rel);
    let declarations = 0;
    for (const section of THIRD_PARTY_DEPENDENCY_SECTIONS) {
      const dependencies = manifest[section];
      if (dependencies === undefined) {
        continue;
      }
      if (!isRecord(dependencies)) {
        return panic(`${rel} ${section} must be an object`);
      }
      for (const specifier of Object.values(dependencies)) {
        if (typeof specifier !== "string") {
          return panic(`${rel} ${section} values must be strings`);
        }
        if (!specifier.startsWith("workspace:")) {
          declarations += 1;
        }
      }
    }
    if (declarations > 0) {
      files.set(rel, declarations);
      count += declarations;
    }
  }
  return { count, files: Object.fromEntries(files) };
};

const countLockfilePackageEntries: RepoCounter = (context) => {
  const { trackedFiles } = context;
  if (trackedFiles !== undefined && !trackedFiles.has("bun.lock")) {
    return { count: 0, files: {} };
  }
  const lockfile = parseJson5Record(context, "bun.lock");
  const packages = lockfile["packages"];
  if (!isRecord(packages)) {
    return panic("bun.lock packages must be an object");
  }
  const count = Object.keys(packages).length;
  return { count, files: count === 0 ? {} : { "bun.lock": count } };
};

// --- Duplicate token blocks -------------------------------------------------
// A copy-paste detector, in-house because a stock one over this whole tree ran
// for fifteen minutes without finishing. Stock detectors parse; this one is
// lexical. Blank comments and literal CONTENTS, split what is left into
// identifier and number tokens, and compare a rolling window of 60 tokens
// against every window seen before it. Punctuation is discarded with the
// structure: a run that differs only in brackets is still the same copy.
//
// Two windows match only when both rolling hashes agree AND the token sequences
// behind them are identical. The hashes narrow the search; they do not decide
// it. They cannot: both roll over the same per-token hash, so one colliding
// pair of identifiers (`contributorLastActivityMs` and `inspectedManifest`
// hash alike) would defeat both at once. Both sides of a confirmed match are
// charged: the earlier copy is as deletable as the later one, and which one
// survives is the author's call.
//
// A window with fewer than one distinct token in four is a table's shape, not
// a copy: rows of one record literal (`{ name, reference, clientLabel }` again
// and again once their values are blanked), a list of re-exports, a column
// map. Such a window neither matches nor is indexed, however often it recurs.
//
// Known limits, in the spirit of the counters above: a window that spans a
// literal matches on the code around it, and a clone shorter than 60 tokens is
// below the floor on purpose — short repeated shapes are idiom, not debt.

const CLONE_WINDOW_TOKENS = 60;
// Collecting every 256 files instead of 64 cut mean indexing time across
// both trees from 30.7 s to 18.6 s with a 33 MiB increase in peak RSS.
const CLONE_FILES_PER_COLLECTION = 256;
const CLONE_MIN_DISTINCT_TOKENS = CLONE_WINDOW_TOKENS / 4;
// Past this size a file is vendored, packed, or a data blob: tokenising it
// costs more than the copies it could reveal.
const MAX_CLONE_SCAN_BYTES = 300 * 1024;
const CLONE_TOKEN = /[A-Za-z_$][\w$]*|\d+/gu;
// Two polynomial bases over the same token ids, evaluated side by side.
const CLONE_BASE_PRIMARY = 16_777_619;
const CLONE_BASE_SECONDARY = 104_729;

const clonePower = (base: number, exponent: number): number => {
  let result = 1;
  for (let index = 0; index < exponent; index += 1) {
    result = Math.imul(result, base);
  }
  return result;
};

// Comment- and literal-free tokens for one file, as INTERNED ids: one id per
// distinct token text, shared across the whole scan. Ids rather than hashes,
// because equal ids then mean equal text — a token hash would let one collision
// (`contributorLastActivityMs` and `inspectedManifest` hash alike) read as a
// repeated identifier. The strip is the same line-based one the other counters
// use, so a `//` inside a string cannot truncate real code.
const cloneTokensOf = (
  content: string,
  cache: Map<string, number>,
): readonly number[] => {
  const tokens: number[] = [];
  for (const token of codeLines(content).join("\n").match(CLONE_TOKEN) ?? []) {
    const cached = cache.get(token);
    if (cached !== undefined) {
      tokens.push(cached);
      continue;
    }
    // Ids start at 1: zero is the value the bounds fallbacks below produce for
    // a position past the end of a file, and no real token may look like that.
    const id = cache.size + 1;
    cache.set(token, id);
    tokens.push(id);
  }
  return tokens;
};

// Consecutive window positions describe one clone region, so a run of them is
// one block. A gap means a second, separate copy in the same file.
const cloneBlockCount = (positions: number[]): number => {
  positions.sort((left, right) => left - right);
  let blocks = 0;
  let previous = -2;
  for (const position of positions) {
    if (position > previous + 1) {
      blocks += 1;
    }
    previous = position;
  }
  return blocks;
};

const countDuplicateTokenBlocks: RepoCounter = (context) => {
  const scanned = scanRepoFiles(context, ALL_SOURCE_GLOBS).filter(
    // A generated file's copies belong to its generator, not to this budget.
    (rel) => !rel.includes("/generated/"),
  );

  // The whole tree's tokens in one flat array, with each file's slice recorded
  // beside it. Keeping them is what lets a candidate match be verified against
  // the sequence it claims to repeat; at four bytes a token the array is far
  // smaller than the sources it came from.
  const tokens: number[] = [];
  const fileStart: number[] = [];
  const fileLength: number[] = [];
  const tokenCache = new Map<string, number>();
  for (const rel of scanned) {
    fileStart.push(tokens.length);
    if (statSync(path.join(context.root, rel)).size > MAX_CLONE_SCAN_BYTES) {
      fileLength.push(0);
      continue;
    }
    const fileTokens = cloneTokensOf(readSource(context, rel), tokenCache);
    for (const token of fileTokens) {
      tokens.push(token);
    }
    fileLength.push(fileTokens.length);
  }

  const sameSequence = (left: number, right: number): boolean => {
    for (let offset = 0; offset < CLONE_WINDOW_TOKENS; offset += 1) {
      if (tokens[left + offset] !== tokens[right + offset]) {
        return false;
      }
    }
    return true;
  };

  const primaryPower = clonePower(CLONE_BASE_PRIMARY, CLONE_WINDOW_TOKENS - 1);
  const secondaryPower = clonePower(
    CLONE_BASE_SECONDARY,
    CLONE_WINDOW_TOKENS - 1,
  );
  // Primary hash to the head of a chain of occurrences, one per DISTINCT token
  // sequence that hashes there. A sequence that recurs a thousand times still
  // costs one slot; a second sequence colliding on the primary hash gets its
  // own slot instead of being dropped, which is what makes the index total.
  const headSlotOf = new Map<number, number>();
  const maximumSlots = fileLength.reduce(
    (total, length) => total + Math.max(0, length - CLONE_WINDOW_TOKENS + 1),
    0,
  );
  // A slot needs at most one entry per window. File/token offsets index JS
  // arrays and fit uint32; hashes and the -1 chain sentinel retain exact numbers.
  const slotSecondary = new Float64Array(maximumSlots);
  const slotFile = new Uint32Array(maximumSlots);
  const slotStart = new Uint32Array(maximumSlots);
  const slotNext = new Float64Array(maximumSlots);
  let slotCount = 0;
  const hitPositions = new Map<number, number[]>();

  // How often each token id occurs in the current window, and how many ids
  // occur at all. Every count is back at zero once a file's last window is
  // released, so the next file starts from an empty window.
  const windowTokenCounts = new Uint8Array(tokenCache.size + 1);
  let windowDistinct = 0;
  const enterWindow = (token: number): void => {
    const occurrences = windowTokenCounts[token] ?? 0;
    if (occurrences === 0) {
      windowDistinct += 1;
    }
    windowTokenCounts[token] = occurrences + 1;
  };
  const leaveWindow = (token: number): void => {
    const occurrences = windowTokenCounts[token] ?? 0;
    if (occurrences === 1) {
      windowDistinct -= 1;
    }
    windowTokenCounts[token] = occurrences - 1;
  };

  const recordHit = (fileIndex: number, position: number): void => {
    const positions = hitPositions.get(fileIndex);
    if (positions === undefined) {
      hitPositions.set(fileIndex, [position]);
      return;
    }
    positions.push(position);
  };

  for (const [fileIndex] of scanned.entries()) {
    if (fileIndex % CLONE_FILES_PER_COLLECTION === 0) {
      // Reclaim replaced hash-table storage and tokenization temporaries
      // during indexing instead of retaining them through both trees.
      Bun.gc(true);
    }
    const length = fileLength[fileIndex] ?? 0;
    if (length < CLONE_WINDOW_TOKENS) {
      continue;
    }
    const start = fileStart[fileIndex] ?? 0;

    let primary = 0;
    let secondary = 0;
    for (let index = 0; index < CLONE_WINDOW_TOKENS; index += 1) {
      const token = tokens[start + index] ?? 0;
      primary = Math.imul(primary, CLONE_BASE_PRIMARY) + token;
      secondary = Math.imul(secondary, CLONE_BASE_SECONDARY) + token;
      enterWindow(token);
    }

    const lastPosition = length - CLONE_WINDOW_TOKENS;
    for (let position = 0; position <= lastPosition; position += 1) {
      if (position > 0) {
        const leaving = tokens[start + position - 1] ?? 0;
        const entering =
          tokens[start + position + CLONE_WINDOW_TOKENS - 1] ?? 0;
        primary =
          Math.imul(
            primary - Math.imul(leaving, primaryPower),
            CLONE_BASE_PRIMARY,
          ) + entering;
        secondary =
          Math.imul(
            secondary - Math.imul(leaving, secondaryPower),
            CLONE_BASE_SECONDARY,
          ) + entering;
        leaveWindow(leaving);
        enterWindow(entering);
      }
      if (windowDistinct < CLONE_MIN_DISTINCT_TOKENS) {
        continue;
      }

      const windowStart = start + position;
      let slot = headSlotOf.get(primary) ?? -1;
      let matched = -1;
      while (slot !== -1) {
        if (
          slotSecondary[slot] === secondary &&
          sameSequence(slotStart[slot] ?? 0, windowStart)
        ) {
          matched = slot;
          break;
        }
        slot = slotNext[slot] ?? -1;
      }

      if (matched === -1) {
        slotSecondary[slotCount] = secondary;
        slotFile[slotCount] = fileIndex;
        slotStart[slotCount] = windowStart;
        slotNext[slotCount] = headSlotOf.get(primary) ?? -1;
        headSlotOf.set(primary, slotCount);
        slotCount += 1;
        continue;
      }

      const firstFile = slotFile[matched] ?? 0;
      const firstPosition =
        (slotStart[matched] ?? 0) - (fileStart[firstFile] ?? 0);
      // Inside one file, overlapping windows are the same text read twice.
      if (
        firstFile === fileIndex &&
        position - firstPosition < CLONE_WINDOW_TOKENS
      ) {
        continue;
      }
      recordHit(fileIndex, position);
      recordHit(firstFile, firstPosition);
    }
    for (let index = lastPosition; index < length; index += 1) {
      leaveWindow(tokens[start + index] ?? 0);
    }
  }

  const files = new Map<string, number>();
  let count = 0;
  for (const [fileIndex, positions] of hitPositions) {
    const rel =
      scanned[fileIndex] ?? panic("ratchet lost a duplicate-block file index");
    const blocks = cloneBlockCount(positions);
    files.set(rel, blocks);
    count += blocks;
  }
  return { count, files: Object.fromEntries(files) };
};

const RESULT_BOUNDARY_METRICS = [
  {
    scope: "file",
    id: "throw-outside-boundary",
    description:
      "non-identifier `throw` statements outside the `better-result` boundary (RESULT_BOUNDARY_GLOBS), excl. `throw panic(...)`; Oxlint owns precise enforcement for changed files",
    include: RESULT_CONVENTION_SOURCE_GLOBS,
    exclude: isExcludedFromResultConventionMetrics,
    count: countThrowsOutsideBoundary,
  },
  {
    scope: "file",
    id: "try-catch-outside-boundary",
    description:
      "`catch` clauses outside the `better-result` boundary (RESULT_BOUNDARY_GLOBS); excludes Result.tryPromise's `catch:` object key",
    include: RESULT_CONVENTION_SOURCE_GLOBS,
    exclude: isExcludedFromResultConventionMetrics,
    count: countTryCatchOutsideBoundary,
  },
] as const satisfies readonly RatchetMetric[];

const countUnsignalledSkipMetric: FileCounter = (content, { file }) =>
  countUnsignalledSkips(content, { file });

// The `no-retained-promise` lint's own detector, over the sources it would
// read outside the public read path, where it does not fail.
const countRetainedPromises: FileCounter = (content, { file }) => {
  const { program } = parseSyntax({ fileName: file, text: content });
  let total = 0;
  walk(program, (node, ancestors) => {
    if (retainsPromise(node, ancestors)) {
      total += 1;
    }
  });
  return total;
};

const isOutsideRetainedPromiseScope = (file: string): boolean =>
  isExcludedSource(file) ||
  file.endsWith(".tear.ts") ||
  /(?:^|\/)(?:test|__fixtures__)\//u.test(file) ||
  isPublicReadPathModule(file);

export const RATCHET_METRICS: readonly RatchetMetric[] = [
  {
    scope: "file",
    id: "retained-promise",
    description:
      "promises kept beyond the call that made them (a promise-holding Map/Set, module variable, class field or object type property) outside the public read path, where `no-retained-promise` fails them; in ingestion and process jobs one is often correct, so the count is held rather than banned; per-file shrink-only",
    include: ["apps/api/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
    exclude: isOutsideRetainedPromiseScope,
    perFile: true,
    growth: "shrink-only",
    count: countRetainedPromises,
  },
  {
    scope: "file",
    id: "unsignalled-skip",
    description:
      "data-boundary catch outcomes and failed parse/lookup item skips without observation or typed disposition; empty literal ??/|| fallbacks on valueAtPath/asString/fieldOf/extractId, parse/find/lookup helpers or Map lookups; per-file shrink-only",
    include: UNSIGNALLED_SKIP_SOURCE_GLOBS,
    exclude: isExcludedSkipSource,
    perFile: true,
    growth: "shrink-only",
    count: countUnsignalledSkipMetric,
  },
  {
    scope: "repo",
    id: "outbound-indirect-access-exceptions",
    description:
      "Unclassified indirect transport acquisition outside the bounded local module owner; each owner only shrinks",
    perFile: true,
    growth: "shrink-only",
    count: countOutboundIndirectAccessExceptions,
  },
  {
    scope: "repo",
    id: "api-legacy-outbound-transports",
    description:
      "Raw transport and client capabilities acquired by each classified API owner; each file's capability set only shrinks",
    perFile: true,
    growth: "shrink-only",
    count: (context) => {
      const keys: string[] = [];
      for (const file of scanRepoFiles(context, [
        "apps/api/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
      ])) {
        if (!isApiProductionModule(file) || TRANSPORT_OWNER_MODULES.has(file)) {
          continue;
        }
        for (const capability of cachedOutboundTransportReferences(
          context,
          file,
        )) {
          if (
            capability !== "permit:grant" &&
            !LOCAL_MODULE_CAPABILITIES.has(capability)
          ) {
            keys.push(`${file}#${capability}`);
          }
        }
      }
      return {
        count: keys.length,
        files: Object.fromEntries(keys.map((key) => [key, 1])),
      };
    },
  },
  {
    scope: "repo",
    id: "schema-introspection-files",
    description:
      "Shared schema introspection paths, gated independently; additions require a justified allowance and pass the schema-only dependency guard",
    perFile: true,
    count: (context) => {
      const paths = schemaIntrospectionPaths(
        readSource(context, "scripts/ownership.ts"),
      );
      return {
        count: paths.length,
        files: Object.fromEntries(paths.map((file) => [file, 1])),
      };
    },
  },
  {
    scope: "file",
    id: "model-dispatch-callers",
    description:
      "API files outside the owners in scripts/ownership/model-request-send-mode.ts that reference a model dispatch function; new AI work goes through lib/ai-execution/customer-completion.ts, which runs it on the member's computer or in the cloud, so files only leave",
    include: ["apps/api/src/**/*.{ts,tsx}"],
    exclude: isExcludedModelDispatchSource,
    perFile: true,
    growth: "shrink-only",
    count: reachesModelDispatch,
  },
  {
    scope: "file",
    id: "model-dispatch-references",
    description:
      "value references to a model dispatch function in a file that already has some; a new model call goes through lib/ai-execution/customer-completion.ts, and a refactor that needs another reference funds it",
    include: ["apps/api/src/**/*.{ts,tsx}"],
    exclude: isExcludedModelDispatchSource,
    perFile: true,
    count: countModelDispatchReferences,
  },
  {
    scope: "repo",
    id: "local-run-backlog",
    description:
      "action kinds, typed decisions and hand-written chat tools a member's own coding agent does not serve (apps/api/src/lib/ai-execution/local-run-backlog.ts), each name shrink-only; put a new chat tool in the MCP registry and new model work through lib/ai-execution",
    perFile: true,
    growth: "shrink-only",
    count: countLocalRunBacklog,
  },
  {
    scope: "repo",
    id: "chat-page-action-gaps",
    description:
      "chat page actions no test drives through the web client against the server (apps/api/src/tests/helpers/chat-page-action-gaps.ts), each name shrink-only; give a new action a command in live-reload-parity-suite.ts",
    perFile: true,
    growth: "shrink-only",
    count: countChatPageActionGaps,
  },
  {
    scope: "file",
    id: "direct-status-writes",
    description:
      "lifecycle keys in direct/conflict Drizzle updates and visible raw SQL assignments outside the transition owner; opaque handles/payloads count conservatively and each file's debt can only shrink",
    include: ["apps/api/src/**/*.{ts,tsx}", "apps/api/scripts/**/*.ts"],
    exclude: (file) =>
      isExcludedSource(file) ||
      STATUS_TRANSITION_OWNERSHIP.owner.some((owner) => file === owner),
    perFile: true,
    growth: "shrink-only",
    count: ((content, { file }) =>
      statusWriteCalls({
        content,
        file,
        columns: STATUS_TRANSITION_OWNERSHIP.enforcement.columns,
      }).length) satisfies FileCounter,
  },
  {
    scope: "repo",
    id: "search-score-baseline",
    description:
      "the case-law search scorecard's committed baseline, one count per shape and stage (apps/api/src/tests/query-perf/search-score.baseline.json); a count may fall freely, and a rise is a declared trade-off: an allowance naming the `shape#stage` key, its exact delta and the reason",
    perFile: true,
    count: (context) => {
      const file = SEARCH_SCORE_BASELINE_REL;
      if (
        !existsSync(path.join(context.root, file)) ||
        (context.trackedFiles !== undefined && !context.trackedFiles.has(file))
      ) {
        return { count: 0, files: {} };
      }
      const files = searchScoreBaselineCounts(readSource(context, file));
      return {
        count: Object.values(files).reduce((total, value) => total + value, 0),
        files,
      };
    },
  },
  {
    scope: "repo",
    id: "mcp-connect-characters",
    description:
      "characters of every default MCP tool definition a client loads at connect (name, description and input schema JSON), summed over the per-tool files in apps/api/mcp-connect-weights; shorten another tool before adding text, or fund the rise with an allowance saying what the agent gains",
    count: (context) =>
      sumOfWeights(connectWeights(context), ({ totalChars }) => totalChars),
  },
  {
    scope: "repo",
    id: "mcp-connect-largest-tool-characters",
    description:
      "connect-time characters of the largest default MCP tool definition (apps/api/mcp-connect-weights); split or shorten the tool, or fund the rise with an allowance",
    count: (context) => {
      const largest = connectWeights(context)
        .toSorted((left, right) => right.totalChars - left.totalChars)
        .at(0);
      return largest === undefined || largest.totalChars === 0
        ? { count: 0, files: {} }
        : {
            count: largest.totalChars,
            files: { [largest.file]: largest.totalChars },
          };
    },
  },
  {
    scope: "repo",
    id: "mcp-model-visible-tools",
    description:
      "tools the default MCP audience hands a model at connect (apps/api/mcp-connect-weights files with modelVisibleTokens), headed for 45: every one is read whether or not the task needs it, so merge into an existing tool or move a rarely used one behind the capability tools",
    count: (context) =>
      sumOfWeights(connectWeights(context), ({ modelVisibleTokens }) =>
        modelVisibleTokens === null ? null : 1,
      ),
  },
  {
    scope: "repo",
    id: "mcp-model-visible-tokens",
    description:
      "estimated tokens of the tool list the default MCP audience hands a model at connect (modelVisibleTokens in apps/api/mcp-connect-weights), headed for 25,000; shorten a description or schema before adding to it",
    count: (context) =>
      sumOfWeights(
        connectWeights(context),
        ({ modelVisibleTokens }) => modelVisibleTokens,
      ),
  },
  {
    scope: "repo",
    id: "unmanaged-transition-specs",
    description:
      "reasoned unmanaged status-table entries, each table independently shrink-only; before specs exist, every inventoried status table is unmanaged",
    perFile: true,
    growth: "shrink-only",
    count: (context) => {
      const file = "apps/api/src/lib/db/transition-specs.ts";
      const tables =
        existsSync(path.join(context.root, file)) &&
        (context.trackedFiles === undefined || context.trackedFiles.has(file))
          ? unmanagedTransitionTables(readSource(context, file))
          : Object.keys(STATUS_TRANSITION_OWNERSHIP.enforcement.columns);
      return {
        count: tables.length,
        files: Object.fromEntries(
          tables.map((table) => [`${file}#${table}`, 1]),
        ),
      };
    },
  },
  {
    scope: "file",
    id: "as-casts",
    description:
      "`as` type assertions in app source (excl. `as const`, import aliases, tests/gen/d.ts)",
    include: APP_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countAsCasts,
  },
  {
    scope: "file",
    id: "package-as-casts",
    description:
      "`as` type assertions in packages/*/src (excl. `as const`, import aliases, tests/gen/d.ts); the as-casts counter over shared packages",
    include: ["packages/*/src/**/*.{ts,tsx}"],
    exclude: isExcludedSource,
    count: countAsCasts,
  },
  {
    scope: "file",
    id: "raw-numeric-coercions",
    description:
      "Number/parseInt/parseFloat calls on non-literal arguments in app and package source; syntax-only, so variable number/bigint conversions are conservatively counted; tests, generated files, scripts/evals, and numeric-token's parser are excluded; each file only shrinks",
    include: RAW_NUMERIC_COERCION_SOURCE_GLOBS,
    exclude: isExcludedRawNumericCoercionSource,
    perFile: true,
    growth: "shrink-only",
    count: countRawNumericCoercions,
  },
  {
    scope: "file",
    id: "lenient-text-decoders",
    description:
      '`new TextDecoder(…)`/`new TextDecoderStream(…)` without a literal `fatal: true`, and `.toString("utf-8" | "latin1" | "binary")`, in app and package source outside @stll/mojibake; a lenient reading turns a legacy-charset file into U+FFFD or the wrong letters, so user file bytes go through decodeDeclared; tests, scripts and evals are excluded; a new file starts at zero and each file only shrinks',
    include: LENIENT_TEXT_DECODER_SOURCE_GLOBS,
    exclude: isExcludedLenientTextDecoderSource,
    perFile: true,
    growth: "shrink-only",
    count: countLenientTextDecoders,
  },
  {
    scope: "file",
    id: "legacy-paint-transitions",
    description:
      "Tailwind utilities and CSS declarations (in TS, CSS and .astro sources) that transition paint properties instead of transform/opacity; at 0 — keep it there",
    include: [
      "apps/*/src/**/*.css",
      "apps/*/src/**/*.astro",
      "apps/desktop/src/**/*.{ts,tsx}",
      "apps/landing/src/**/*.{ts,tsx}",
      "apps/web/src/**/*.{ts,tsx}",
      "packages/*/src/**/*.css",
      "packages/ui/src/**/*.{ts,tsx}",
    ],
    exclude: isExcludedSource,
    measurement: "role-sensitive",
    count: countLegacyPaintTransitions,
  },
  {
    scope: "file",
    id: "super-linear-regexes",
    description:
      "regex literals with super-linear worst-case backtracking, repo-wide (one oversized input blocks the event loop); at 0 — keep it there",
    include: ALL_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countSuperLinearRegexes,
  },
  {
    scope: "file",
    id: "diff-scope-gaps",
    description:
      "CI steps that read a base revision with a known scope gap (scripts/diff-scoped-steps.ts); fixing one removes its decision",
    include: ["scripts/diff-scoped-steps.ts"],
    exclude: isExcludedSource,
    count: countDiffScopeGaps,
  },
  {
    scope: "file",
    id: "generic-failure-titles",
    description:
      "failure notices in apps/web titled with a text of GENERIC_FAILURE_TEXT_KEYS; a new notice says what could not be done; per file",
    include: ["apps/web/src/**/*.{ts,tsx}"],
    exclude: isExcludedSource,
    perFile: true,
    count: countGenericFailureTitles,
  },
  {
    scope: "file",
    id: "legacy-realtime-invalidation-producers",
    description:
      "legacy invalidate-query event producers and route activations in API source; at 0 — keep it there",
    include: ["apps/api/src/**/*.{ts,tsx}"],
    exclude: isExcludedSource,
    count: countLegacyRealtimeInvalidationProducers,
  },
  {
    scope: "file",
    id: "listing-only-marker-sql-reads",
    description:
      "SQL reads of the listing-only metadata marker in API source; the derived `listing_only` column replaces them",
    include: ["apps/api/src/**/*.{ts,tsx}"],
    exclude: isExcludedSource,
    count: countListingOnlyMarkerSqlReads,
  },
  {
    scope: "file",
    id: "nullish-array-fallback",
    description:
      "`?? []` fallbacks in app source (structural invariants should panic() instead)",
    include: APP_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countNullishArrayFallback,
  },
  {
    scope: "file",
    id: "barrel-index-files",
    description:
      "index.ts/index.tsx barrel files under apps/{api,web}/src (packages entry points and TanStack route index files excluded)",
    include: [
      "apps/api/src/**/index.{ts,tsx}",
      "apps/web/src/**/index.{ts,tsx}",
    ],
    // TanStack Router index routes (apps/web/src/routes/**/index.tsx) are route
    // files, not barrels — a new index route must not trip the ratchet.
    exclude: (file) =>
      isExcludedSource(file) || file.includes("apps/web/src/routes/"),
    count: countPresence,
  },
  {
    scope: "file",
    id: "direct-error-message-display",
    description:
      "direct display of raw error.message/result.error.message in web source; prefer translated fallbacks and userError helpers",
    include: ["apps/web/src/**/*.{ts,tsx}"],
    exclude: (file) =>
      isExcludedSource(file) ||
      file === "apps/web/src/lib/errors/index.ts" ||
      file.includes("apps/web/src/routes/dev/") ||
      file.startsWith("apps/web/src/workers/"),
    count: countDirectErrorMessageDisplay,
  },
  {
    scope: "file",
    id: "module-level-mutable-collections",
    description:
      "module-scope `new Map(`/`new Set(` assignments in web source (per-thread/entity registries that never evict); WeakMap/WeakSet excluded (GC-safe by construction)",
    include: ["apps/web/src/**/*.{ts,tsx}"],
    exclude: isExcludedSource,
    count: countModuleLevelMutableCollections,
  },
  {
    scope: "file",
    id: "entity-kind-glyph-adhoc",
    description:
      "raw folder/task lucide glyph identifiers (Folder/FolderOpen/ListTodo, with or without the Icon suffix) in web source outside entity-kind-icon.tsx; every entity glyph belongs to <EntityKindIcon> (see no-direct-entity-glyph)",
    include: ["apps/web/src/**/*.{ts,tsx}"],
    exclude: (file) =>
      isExcludedSource(file) ||
      file === "apps/web/src/components/workspaces/entity-kind-icon.tsx",
    count: countEntityKindGlyphs,
  },
  {
    scope: "file",
    id: "e2e-tolerated-browser-errors",
    description:
      "browserErrors.tolerate(...) calls in web browser specs: console errors a spec may emit without failing; gated per file, and a new one needs a justified allowance",
    include: ["apps/web/e2e/**/*.{ts,tsx}"],
    exclude: () => false,
    perFile: true,
    count: countToleratedBrowserErrors,
  },
  {
    scope: "file",
    id: "placeholder-party-names",
    description:
      "placeholder party, firm or person names (Acme, John Doe, Jan Novák, Test User, Vzorová společnost, lorem ipsum, [COMPANY NAME]) in tests, fixtures, seeds, browser specs and marketing previews; invented data reads as a real file",
    include: [
      "apps/*/src/**/*.test.{ts,tsx}",
      "apps/*/scripts/**/*.test.{ts,tsx}",
      "apps/*/tests/**/*.{ts,tsx}",
      "packages/*/src/**/*.test.{ts,tsx}",
      "packages/*/scripts/**/*.test.{ts,tsx}",
      "apps/*/src/**/__fixtures__/**/*.{ts,tsx,json,xml,html,xhtml,txt,md,csv,yml,yaml}",
      "apps/*/scripts/**/__fixtures__/**/*.{ts,tsx,json,xml,html,xhtml,txt,md,csv,yml,yaml}",
      "packages/*/src/**/__fixtures__/**/*.{ts,tsx,json,xml,html,xhtml,txt,md,csv,yml,yaml}",
      "apps/api/scripts/seed-*.ts",
      "apps/web/e2e/**/*.{ts,tsx,json}",
      "packages/playwright-tools/src/**/*.{ts,json}",
      "apps/landing/src/components/react/previews/**/*.{ts,tsx}",
      "apps/landing/src/data/**/*.ts",
    ],
    exclude: (file) =>
      file.endsWith(".d.ts") || /\.gen\./u.test(file) || LOCALE_PATH.test(file),
    count: countPlaceholderPartyNames,
  },
  {
    scope: "file",
    id: "raw-user-avatar-primitive",
    description:
      "imports of @stll/ui/avatar outside the shared owner and explicit non-user exceptions",
    include: ["apps/web/src/**/*.{ts,tsx}"],
    exclude: (file) =>
      isExcludedSource(file) ||
      [
        "apps/web/src/components/public-workspace-shell.tsx",
        "apps/web/src/routes/auth/-organization.page.tsx",
        "apps/web/src/routes/auth/-components/sso-organization-screens.tsx",
        "apps/web/src/routes/dev/-components/ui-playground.tsx",
        "apps/web/src/components/ai-suggestions/review-panel.impl.tsx",
      ].includes(file),
    perFile: true,
    count: countRawUserAvatarPrimitive,
  },
  {
    scope: "file",
    id: "raw-mime-type-literals",
    description:
      "string literals equal to a value `packages/api-contract/src/mime-types.ts` names, in app and package source outside the owner; import its `*_MIME_TYPE` constant instead; tests, generated files and published packages (no `private: true`), which cannot depend on the private contract, are excluded; the total only shrinks",
    include: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
    exclude: (file) =>
      isExcludedSource(file) ||
      file === MIME_TYPE_OWNER_FILE ||
      isPublishedPackageFile(file),
    growth: "shrink-only",
    count: countRawMimeTypeLiterals,
  },
  {
    scope: "file",
    id: "shadowed-user-name-helpers",
    description:
      "module-like const/function declarations named getDisplayName or getInitials outside apps/web/src/lib",
    include: ["apps/web/src/**/*.{ts,tsx}"],
    exclude: (file) =>
      isExcludedSource(file) || file.includes("apps/web/src/lib/"),
    count: countShadowedUserNameHelpers,
  },
  {
    scope: "file",
    id: "ad-hoc-relative-time-formatting",
    description:
      "native title={formatFullTimestamp(...)} plus date-and-time locale option objects outside the canonical formatter",
    include: ["apps/web/src/**/*.{ts,tsx}"],
    exclude: (file) =>
      isExcludedSource(file) || file === "apps/web/src/lib/relative-time.ts",
    count: countAdHocRelativeTimeFormatting,
  },
  {
    scope: "file",
    id: "undeclared-api-client-writes",
    description:
      "Eden post/put/patch/delete calls in apps/web outside an invokeCapability or useCapabilityMutation callback, so they run without declaring a catalog capability; each file's count can only shrink",
    include: ["apps/web/src/**/*.{ts,tsx}"],
    exclude: (file) => isExcludedSource(file),
    perFile: true,
    growth: "shrink-only",
    count: ((content, { file }) =>
      countUndeclaredApiClientWrites(content, file)) satisfies FileCounter,
  },
  {
    scope: "file",
    id: "direct-root-connection-imports",
    description:
      "runtime references to the owner-level database handles (`rootDb`, `rlsDb` from apps/api/src/db/root.ts) anywhere in the API outside tests, one per handle named: named, renamed and namespace imports, re-exports, `import = require` and dynamic imports (scripts/root-connection-shapes.ts). An allowlist gated per file: a new file, a file naming one more handle, or a type-only import turned into a value import fails even when another file dropped one",
    include: API_OWNER_HANDLE_GLOBS,
    exclude: (file) =>
      isExcludedSource(file) || file === "apps/api/src/db/root.ts",
    count: ((content, { file }) =>
      countRootConnectionImports(content, file)) satisfies FileCounter,
    perFile: true,
    allowlist: OWNER_HANDLE_ALLOWLIST_REMEDY,
  },
  {
    scope: "file",
    id: "root-connection-type-imports",
    description:
      "type-only references to the owner-level database handles (`rootDb`, `rlsDb`) anywhere in the API outside tests, one per handle named: `import type`, `type` specifiers, type-only re-exports and import type queries (scripts/root-connection-shapes.ts). A type taken from a handle is the parameter one is passed into, so these are an allowlist gated per file too, kept apart from runtime references so a module cannot trade one for the other",
    include: API_OWNER_HANDLE_GLOBS,
    exclude: (file) =>
      isExcludedSource(file) || file === "apps/api/src/db/root.ts",
    count: ((content, { file }) =>
      countRootConnectionTypeImports(content, file)) satisfies FileCounter,
    perFile: true,
    allowlist: OWNER_HANDLE_ALLOWLIST_REMEDY,
  },
  {
    scope: "file",
    id: "implicit-root-connection-shapes",
    description:
      "places that supply an owner-level database handle (`rootDb`, `rlsDb`) without the caller asking for it: parameter and destructured defaults, `??`/`||` fallbacks, conditional operands, assignments, object-literal dependency properties, module-level calls, aliases and returned factories, resolved through renamed, namespace and dynamic imports (scripts/root-connection-shapes.ts), awaited or not. Only the worker hosts and doors in ROOT_CONNECTION_DOORS (scripts/ownership.ts) are exempt, plus the awaited owner operations listed with their file in ROOT_OPERATION_RESULTS; everything else takes its connection as a required dependency. An allowlist gated per file",
    include: API_OWNER_HANDLE_GLOBS,
    exclude: (file) =>
      isExcludedSource(file) ||
      file === "apps/api/src/db/root.ts" ||
      ROOT_CONNECTION_DOOR_FILES.has(file),
    count: ((content, { file }) =>
      countRootConnectionShapes(content, file)) satisfies FileCounter,
    perFile: true,
    allowlist: OWNER_HANDLE_ALLOWLIST_REMEDY,
  },
  {
    scope: "file",
    id: "public-corpus-audit-membership",
    description:
      "Reviewed table admissions that exempt public corpus bookkeeping from mutation audit; membership growth requires an explicit budget decision",
    include: ["apps/api/src/lib/db/public-corpus-audit/membership.ts"],
    exclude: () => false,
    count: countPublicCorpusMembership,
  },
  {
    scope: "file",
    id: "ai-providers-without-runtime",
    description:
      "Providers in `AI_PROVIDERS_WITHOUT_RUNTIME`, listed in `AI_PROVIDERS` but with no runtime; a provider joins only with a reviewed allowance, and leaves by gaining a runtime or leaving `AI_PROVIDERS`",
    include: ["packages/ai-catalog/src/index.ts"],
    exclude: () => false,
    count: countAIProvidersWithoutRuntime,
  },
  {
    scope: "repo",
    id: "case-law-unchecked-publisher-readers",
    description:
      "Publisher readers and response cases awaiting fixture coverage, measured by reader identity",
    perFile: true,
    count: countUncheckedPublisherReaders,
  },
  {
    scope: "file",
    id: "audit-skip-directives",
    description:
      "`// audit: skip - <reason>` comments in API source, each marking a database write that records no audit event (in handlers, an exemption from require-audit-on-mutation); the fix is an audit recorder call in the same transaction. Counted across all API source, so moving a write out of the handler tree does not retire its exemption",
    include: ["apps/api/src/**/*.ts"],
    exclude: isExcludedSource,
    count: countAuditSkipDirectives,
  },
  {
    scope: "file",
    id: "landing-inline-clipboard-writes",
    description:
      "`navigator.clipboard.writeText` calls in apps/landing `.astro` files, where the `clipboard-write` ownership rule cannot reach because oxlint does not scan Astro; the fix is to import `@stll/clipboard`, the one owner of the call, so the failure path is written once",
    include: ["apps/landing/src/**/*.astro"],
    exclude: () => false,
    count: countInlineClipboardWrites,
  },
  {
    scope: "file",
    id: "test-database-handle-casts",
    description:
      "database handles that document-review and workflow database tests cast by hand (`asTestRaw<Transaction>(testDb)`, `asTestRaw<ScopedDb>(...)`, `value as SafeDb`) and give the code under test. The test database connects as the owner, which row security never refuses, so such a test passes where production, on the application role, would refuse the write. New tests take their handles from apps/api/src/tests/helpers/application-role-db.ts, which need no cast; a cast that mirrors an owner handle production itself passes needs a justified allowance. Each file's count can only shrink",
    include: TEST_DATABASE_HANDLE_CAST_GLOBS,
    exclude: isExcludedTestInclusiveSource,
    perFile: true,
    growth: "shrink-only",
    count: ((content, { file }) =>
      countTestDatabaseHandleCasts(content, file)) satisfies FileCounter,
  },
  {
    scope: "file",
    id: "unbounded-scaling-assertions",
    description:
      "`readScalingViolations` and `writeScalingViolations` calls that omit `budget: { maxStatements, maxTransactionRoundTrips }`: flat-vs-cardinality comparison alone misses constant regressions (e.g. 2 -> 4 queries at both N=10 and N=200). Every new scaling test must pass explicit absolute statement and transaction ceilings; each file's count can only shrink",
    include: ["apps/api/src/**/*.test.ts"],
    exclude: (file) =>
      isExcludedTestInclusiveSource(file) ||
      file === "apps/api/src/tests/read-scaling/measurement.test.ts",
    perFile: true,
    growth: "shrink-only",
    count: ((content, { file }) =>
      countUnboundedScalingAssertions(content, file)) satisfies FileCounter,
  },
  {
    scope: "file",
    id: "waits-inside-act",
    description:
      "Testing Library waits (`waitFor`, `waitForElementToBeRemoved`, `findBy*`) inside a React `act()` scope: React logs a warning for every update the wait is waiting for, which buries the failing test. Close the `act()` first, then wait: `const button = await view.findByRole(...); await act(async () => fireEvent.click(button)); await waitFor(...)`; each file's count can only shrink",
    include: [
      "apps/desktop/src/**/*.test.{ts,tsx}",
      "apps/web/src/**/*.test.{ts,tsx}",
      "packages/*/src/**/*.test.{ts,tsx}",
    ],
    exclude: isExcludedTestInclusiveSource,
    perFile: true,
    growth: "shrink-only",
    count: ((content, { file }) =>
      countWaitsInsideAct(content, file)) satisfies FileCounter,
  },
  {
    scope: "file",
    id: "inline-timestamp-cursor-sql",
    description:
      "Z-less PostgreSQL microsecond cursor formats and inline UTC timestamp re-anchors outside db-pagination and non-cursor date arithmetic",
    include: ["apps/api/src/**/*.{ts,tsx}"],
    exclude: (file) =>
      isExcludedSource(file) ||
      file === "apps/api/src/lib/db-pagination.ts" ||
      file === "apps/api/src/lib/case-law/citation-authority.ts",
    count: countInlineTimestampCursorSql,
  },
  ...RESULT_BOUNDARY_METRICS,
  ...PER_RULE_SUPPRESSION_METRICS,
  {
    scope: "file",
    id: "no-db-await-in-loop-suppressions",
    description:
      "`// db-await-in-loop:` and `// db-await-in-loop-disable:` directives, repo-wide (data-volume: per-row database round-trips inside a loop, N+1, found by scripts/db-await-in-loop.ts); gated per file",
    include: ALL_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countDbAwaitInLoopSuppressions,
    perFile: true,
  },
  {
    scope: "file",
    id: "lint-suppression-directives",
    description:
      "eslint-/oxlint-disable directives naming only rules with no dedicated budget, repo-wide (residual suppression pressure; the per-rule budgets above are subtracted, so no rule's burn-down can fund another rule's new waiver). Same scope as those budgets, so every directive in the tree is charged to exactly one of them",
    include: ALL_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countResidualLintSuppressions,
  },
  {
    scope: "file",
    id: "ts-suppression-directives",
    description:
      "@ts-expect-error/@ts-ignore/@ts-nocheck directives in app source (each hides a type error from the compiler)",
    include: APP_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countTsSuppressions,
  },
  {
    scope: "file",
    id: "detached-promise-review-sites",
    description:
      "detached-work syntax requiring rejection review: `void` calls without a same-line `.catch(...)`, plus direct async JSX callbacks (lexical; not every site is a Promise or bug)",
    include: APP_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countUnhandledDetachedPromises,
  },
  {
    scope: "file",
    id: "cross-handler-imports",
    description:
      "imports crossing API handler domains (handlers/<a> -> handlers/<b>/...); handler domains are vertical slices — shared code belongs in apps/api/src/lib",
    include: ["apps/api/src/handlers/**/*.ts"],
    exclude: isExcludedSource,
    count: countCrossSliceImports(crossesHandlerDomain),
  },
  {
    scope: "file",
    id: "ad-hoc-decision-subject-gates",
    description:
      "direct `isRedistributable(` calls in public case-law decision/provision handlers. The subject gate lives in `lib/case-law/public-subject.ts` and reaches handlers as a branded subject; a handler re-checking it by hand is the pattern that let two endpoints ship ungated. Stays at 0",
    include: [
      "apps/api/src/handlers/case-law/decisions/**/*.ts",
      "apps/api/src/handlers/case-law/provisions/**/*.ts",
    ],
    exclude: isExcludedSource,
    count: countDirectRedistributableCalls,
  },
  {
    scope: "file",
    id: "weak-mcp-projection-ties",
    description:
      "satisfies-only MCP projection ties miss nested producer fields; use projectionPayload to bind forwarded domain results recursively. Stays at 0",
    include: ["apps/api/src/mcp/**/*.ts"],
    exclude: isExcludedSource,
    count: countWeakMcpProjectionTies,
  },
  {
    scope: "file",
    id: "lib-to-handler-imports",
    description:
      "imports from shared API lib code into handler slices; dependency direction must flow from handlers to lib",
    include: ["apps/api/src/lib/**/*.ts"],
    exclude: isExcludedSource,
    count: countCrossSliceImports(crossesLibToHandler),
  },
  {
    scope: "file",
    id: "cross-route-private-imports",
    description:
      "imports reaching into another top-level route dir's `-`-private paths (TanStack route slices); move shared code to components/, lib/, or a feature dir",
    include: ["apps/web/src/**/*.{ts,tsx}"],
    exclude: isExcludedSource,
    count: countCrossSliceImports(crossesRoutePrivate),
  },
  {
    scope: "file",
    id: "capability-domain-action-verbs",
    description:
      "compound (hyphenated) capability action verbs in DOMAIN_ACTION_VERBS; a compound action is a nested resource (`categories.create`, not `categories-create`); at 0, keep it there",
    include: ["apps/api/scripts/lib/capability-catalog.ts"],
    exclude: () => false,
    measurement: "role-sensitive",
    count: countDomainActionVerbs,
  },
  {
    scope: "file",
    id: "cli-shadowed-namespaces",
    description:
      "namespaces where a curated command and a generated capability command share a top-level name, so callers cannot tell which mechanism they get",
    include: ["packages/cli/src/generate-capability-tree.test.ts"],
    exclude: () => false,
    count: countShadowedNamespaces,
  },
  {
    scope: "file",
    id: "unclassified-realtime-write-capabilities",
    description:
      "write capabilities listed in UNCLASSIFIED_WRITE_CAPABILITIES because their handler does not yet declare what it announces to open tabs (a resource set or noResourceSetUpdates); classify a capability and remove it from the list, never add one",
    include: [UNCLASSIFIED_REALTIME_WRITE_CAPABILITIES_FILE],
    exclude: () => false,
    measurement: "role-sensitive",
    count: countUnclassifiedRealtimeWriteCapabilities,
  },
  {
    scope: "file",
    id: "cross-feature-imports",
    description:
      "imports crossing web feature slices (features/<a> -> features/<b>); features are independent end-to-end slices",
    include: ["apps/web/src/features/**/*.{ts,tsx}"],
    exclude: isExcludedSource,
    count: countCrossSliceImports(crossesFeature),
  },
  {
    scope: "file",
    id: "workspace-only-rls-on-org-tables",
    description:
      "drizzle tables declaring an organizationId column while authorizing rows with wsPolicies() (workspace pin only) instead of wsOrganizationPolicies(<table>) (workspace pin AND organization pin); at 0 — keep it there",
    include: ["apps/api/src/db/schema/**/*.ts"],
    exclude: isExcludedSource,
    count: countWorkspaceOnlyRlsOnOrgTables,
  },
  {
    scope: "file",
    id: "review-only-instruction-rules",
    description:
      "instruction rules whose only control is a reader (`[review]` in .ai/local and .ai/local-skills); a rule leaves the count when a lint, check or test enforces it",
    include: [INSTRUCTION_ENFORCEMENT_LEDGER_REL],
    exclude: () => false,
    count: countReviewOnlyInstructionRules,
  },
  {
    scope: "file",
    id: "direct-failure-sinks",
    description:
      "failure emissions that bypass observeFailure, on resolved bindings: captureError/captureRequestError/captureObservedError calls (aliases and member captureRequestError included), logger.error/warn/request calls whose attributes (literal, spread, or a local holding them) carry an error.* key or a legacy field helper, runner logError calls, and Bun.write to Bun.stderr/Bun.stdout; gated per file",
    include: FAILURE_SINK_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countDirectFailureSinks,
    perFile: true,
  },
  {
    scope: "file",
    id: "ai-analytics-callback-seams",
    description:
      "member captureError(...) calls: AI analytics callback seams that also do generation bookkeeping, so they migrate apart from the terminal sinks",
    include: FAILURE_SINK_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countAnalyticsCallbackSeams,
  },
  {
    scope: "file",
    id: "failure-sink-expectations",
    description:
      "local expectations declared on failureSink(...) handles; each one takes a failure out of the defect grade at one sink, so each must be justified where it is added",
    include: FAILURE_SINK_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countFailureSinkExpectations,
  },
  {
    scope: "file",
    id: "failure-legacy-output-pins",
    description:
      "failureSink(...) handles whose output is pinned to the channel the site used before it migrated; the ledger only shrinks as sites move to their grade's policy",
    include: FAILURE_SINK_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countFailureLegacyOutputPins,
  },
  {
    scope: "file",
    id: "unclassified-handler-failures",
    description:
      "`new HandlerError({ status: 5xx })` constructions with no graded `code` literal and no `classifyFailure(…)` brand: each one grades `unclassified`, which the post-release check alerts on whenever it fires. Name the failure (a graded code, a brand, or a typed error class with a declared reason) instead of adding one; gated per file",
    include: FAILURE_SINK_SOURCE_GLOBS,
    exclude: isExcludedSource,
    count: countUnclassifiedHandlerFailures,
    perFile: true,
  },
  {
    scope: "file",
    id: "issueless-validation-refusals",
    description:
      "`new HandlerError({ … })` refusals that answer `validation_error` (a `validation_error` code, or no code and a 400/413/422 status) with no `issues` or `issues: []`: the MCP envelope names no field, so the tool call log records only `(root)`. Name the refused input in `issues` (path in the surface's own terms, a closed reason) instead of adding one; gated per file. A syntactic census of direct constructions, not of the envelope: domain codes falling back to a validation status, factory helpers, subclasses, spreads and opaque codes or statuses are not counted; any branch holding a validation literal is",
    include: ["apps/api/src/**/*.{ts,tsx}"],
    exclude: isExcludedSource,
    count: countIssuelessValidationRefusals,
    perFile: true,
    growth: "shrink-only",
  },
  {
    scope: "repo",
    id: "cross-app-lib-path-copies",
    description:
      "files under apps/*/src/lib whose path below src/lib also exists under another app's src/lib, both sides counted (the same helper living in two apps; a convention name such as types.ts under two different domain directories is not a copy). The fix is a package created with the `new-package` script and import it from both — never a copy",
    count: countCrossAppLibPathCopies,
  },
  {
    scope: "repo",
    id: "cross-workspace-duplicate-export-names",
    description:
      "top-level exported binding names defined in two or more workspaces under apps/*/src/lib and packages/*/src, charged once per extra workspace (names under 4 characters, default exports and generated/ directories excluded); one workspace should own the name and the others import it, via the `new-package` script when neither owns it yet",
    count: countCrossWorkspaceDuplicateExportNames,
  },
  {
    scope: "repo",
    id: "duplicate-token-blocks",
    description:
      "blocks of 60+ consecutive tokens (comments and literal contents blanked) whose exact token sequence also appears in another file, or at a non-overlapping position in the same one, counted once per block per file with both copies charged. Hand-written TypeScript only (Rust under apps/desktop/src-tauri and Astro under apps/landing/src are outside this scan), excluding tests, generated/ and .gen. files and anything over 300 KB. The fix is to extract the block into whichever module already owns the concern, or into a package created with the `new-package` script when neither side owns it — never to leave both copies in place",
    count: countDuplicateTokenBlocks,
  },
  {
    scope: "repo",
    id: "slice-owned-web-components",
    description:
      "files under apps/web/src/components whose non-test importers all sit in one features/<area> dir or one top-level route slice: feature- or route-private code parked in the shared components/ bucket. Move it to that feature dir or the route's `-components` (apps/web/AGENTS.md)",
    count: countSliceOwnedWebComponents,
  },
  {
    scope: "repo",
    id: "api-lib-top-level-entries",
    description:
      "direct children of apps/api/src/lib, files and directories alike (tests and __fixtures__ excluded); the flat bucket only shrinks — new code goes into a domain directory or a package",
    count: countLibTopLevelEntries(API_LIB_DIR),
  },
  {
    scope: "repo",
    id: "web-lib-top-level-entries",
    description:
      "direct children of apps/web/src/lib, files and directories alike (tests and __fixtures__ excluded); the flat bucket only shrinks — new code goes into a domain directory or a package",
    count: countLibTopLevelEntries(WEB_LIB_DIR),
  },
  {
    scope: "repo",
    id: "direct-third-party-declarations",
    description:
      "direct third-party dependency declarations across root and apps/*/packages/* manifests (dependencies, devDependencies, peerDependencies, optionalDependencies); excludes workspace: links, including @stll links, and shrinks only",
    count: countDirectThirdPartyDeclarations,
  },
];

const REPORT_ONLY_METRICS = [
  {
    scope: "repo",
    id: "lockfile-package-entries",
    description:
      "resolution entries in bun.lock; informational, with no growth budget",
    count: countLockfilePackageEntries,
  },
] as const satisfies readonly RatchetMetric[];

const printReportOnlyMetrics = (context: ScanContext): void => {
  for (const metric of REPORT_ONLY_METRICS) {
    console.log(`  ${metric.id}: ${metric.count(context).count} (report only)`);
  }
};

const PER_FILE_METRIC_IDS: ReadonlySet<string> = new Set(
  RATCHET_METRICS.filter((metric) => metric.perFile === true).map(
    ({ id }) => id,
  ),
);

// How `--check` gates a metric: per file, and whether below-baseline files
// fail as stale allowlist entries. An allowlist is always gated per file.
const metricGate = (metric: RatchetMetric): DiffOptions =>
  metric.scope === "file"
    ? {
        perFile: metric.allowlist === undefined ? metric.perFile : true,
        allowlist: metric.allowlist === undefined ? undefined : true,
      }
    : { perFile: metric.perFile };

// --- Scanning ---------------------------------------------------------------

export type MetricSnapshot = { count: number; files: Record<string, number> };
export type Baseline = Record<string, MetricSnapshot>;

type ConfigurationInspection =
  | { status: "valid"; baseline: Baseline }
  | { status: "invalid"; errors: readonly string[] };

const METRIC_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

const ownValue = (record: Record<string, unknown>, key: string): unknown =>
  Object.getOwnPropertyDescriptor(record, key)?.value;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const inspectMetricRegistry = (
  metrics: readonly Pick<RatchetMetric, "id">[],
) => {
  const errors: string[] = [];
  const metricIds = new Set<string>();

  for (const { id } of metrics) {
    if (!METRIC_ID.test(id)) {
      errors.push(`ratchet metric id ${JSON.stringify(id)} is not kebab-case`);
    }
    if (metricIds.has(id)) {
      errors.push(`ratchet metric id ${JSON.stringify(id)} is duplicated`);
    }
    metricIds.add(id);
  }

  return { errors, metricIds };
};

// The metric table and each measurement must have the same entries.
// Validate both directions: otherwise deleting a metric leaves an ignored
// baseline entry, while duplicate IDs silently overwrite one scan with another.
// Snapshot totals are derived from their per-file map, so a hand-edited or
// partially resolved baseline cannot weaken the ratchet or its diagnostics.
export const inspectConfiguration = (
  metrics: readonly Pick<RatchetMetric, "id">[],
  rawBaseline: unknown,
): ConfigurationInspection => {
  const { errors, metricIds } = inspectMetricRegistry(metrics);

  if (!isRecord(rawBaseline)) {
    return {
      status: "invalid",
      errors: [...errors, "ratchet baseline must be a JSON object"],
    };
  }

  for (const id of metricIds) {
    if (!Object.hasOwn(rawBaseline, id)) {
      errors.push(
        `ratchet metric ${JSON.stringify(id)} is missing from baseline`,
      );
    }
  }
  for (const id of Object.keys(rawBaseline)) {
    if (!metricIds.has(id)) {
      errors.push(
        `ratchet baseline metric ${JSON.stringify(id)} is not registered`,
      );
    }
  }

  const baseline = new Map<string, MetricSnapshot>();
  for (const id of metricIds) {
    const rawSnapshot = ownValue(rawBaseline, id);
    if (!isRecord(rawSnapshot)) {
      if (rawSnapshot !== undefined) {
        errors.push(
          `ratchet baseline metric ${JSON.stringify(id)} must be an object`,
        );
      }
      continue;
    }

    // Totals must agree with their file map; an inflated total is invalid.
    const legacyCount = ownValue(rawSnapshot, "count");
    const rawFiles = ownValue(rawSnapshot, "files");
    if (
      legacyCount !== undefined &&
      (typeof legacyCount !== "number" ||
        !Number.isSafeInteger(legacyCount) ||
        legacyCount < 0)
    ) {
      errors.push(
        `ratchet baseline metric ${JSON.stringify(id)} count must be a non-negative safe integer`,
      );
      continue;
    }
    if (!isRecord(rawFiles)) {
      errors.push(
        `ratchet baseline metric ${JSON.stringify(id)} files must be an object`,
      );
      continue;
    }

    const files = new Map<string, number>();
    let fileTotal = 0;
    let filesValid = true;
    for (const [file, value] of Object.entries(rawFiles)) {
      if (
        file.length === 0 ||
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value <= 0
      ) {
        filesValid = false;
        errors.push(
          `ratchet baseline metric ${JSON.stringify(id)} has an invalid count for ${JSON.stringify(file)}`,
        );
        continue;
      }
      files.set(file, value);
      fileTotal += value;
    }
    if (!filesValid) {
      continue;
    }
    if (!Number.isSafeInteger(fileTotal)) {
      errors.push(
        `ratchet baseline metric ${JSON.stringify(id)} per-file total must be a safe integer`,
      );
      continue;
    }
    if (legacyCount !== undefined && fileTotal !== legacyCount) {
      errors.push(
        `ratchet baseline metric ${JSON.stringify(id)} count ${legacyCount} does not equal its per-file total ${fileTotal}`,
      );
      continue;
    }
    baseline.set(id, { count: fileTotal, files: Object.fromEntries(files) });
  }

  return errors.length === 0
    ? { status: "valid", baseline: Object.fromEntries(baseline) }
    : { status: "invalid", errors };
};

const assertMetricRegistry = (): void => {
  const { errors } = inspectMetricRegistry(RATCHET_METRICS);
  if (errors.length > 0) {
    panic(errors.join("\n"));
  }
};

const ownSnapshot = (baseline: Baseline, id: string) =>
  Object.hasOwn(baseline, id) ? baseline[id] : undefined;

const requireSnapshot = (baseline: Baseline, id: string): MetricSnapshot =>
  ownSnapshot(baseline, id) ??
  panic(`ratchet metric ${id} is missing from the snapshot`);

const sortedSnapshot = (result: RepoMetricResult): MetricSnapshot => {
  const files = Object.fromEntries(
    Object.keys(result.files)
      .toSorted()
      .map(
        (rel) =>
          [
            rel,
            result.files[rel] ??
              panic(`ratchet count for ${rel} disappeared during scan`),
          ] as const,
      ),
  );
  const count = Object.values(files).reduce((total, value) => total + value, 0);
  if (count !== result.count) {
    panic(
      `ratchet measured total ${result.count} does not equal its per-file total ${count}`,
    );
  }
  return { count, files };
};

type FileMetric = Extract<RatchetMetric, { scope: "file" }>;

// The files a file metric counts: every include match, once, minus excludes.
export const selectMetricFiles = (
  tree: SourceTree,
  metric: FileMetric,
): string[] => {
  const seen = new Set<string>();
  const selected: string[] = [];
  for (const glob of metric.include) {
    for (const rel of globFiles(tree, glob)) {
      if (seen.has(rel)) {
        continue;
      }
      seen.add(rel);
      if (!metric.exclude(rel)) {
        selected.push(rel);
      }
    }
  }
  return selected;
};

// One file's text and the count of every file metric that selected it, zeros
// included, so a scan of another tree can reuse them for identical text.
type FileCounts = {
  readonly content: string;
  readonly counts: ReadonlyMap<string, number>;
};

type TreeScan = {
  readonly snapshot: Baseline;
  readonly role: MeasurementRole;
  readonly files: ReadonlyMap<string, FileCounts>;
  readonly outboundRefs?: ReadonlyMap<string, CachedOutboundRefs> | undefined;
};

type ScanTreeOptions = {
  tree: SourceTree;
  metrics: readonly RatchetMetric[];
  // Identical text at the same path reuses role-independent counts.
  // Role-sensitive counters must still validate the target measurement role.
  previous?: TreeScan | undefined;
};

const SOURCE_FILES_PER_COLLECTION = 512;

// File by file rather than metric by metric: every counter over one file runs
// back to back, so they share its read, its parses, and its stripped text.
export const scanTree = ({
  tree,
  metrics,
  previous,
}: ScanTreeOptions): TreeScan => {
  assertMetricRegistry();
  if (previous?.outboundRefs !== undefined) {
    PREVIOUS_OUTBOUND_REFS.set(tree, previous.outboundRefs);
  }
  const metricsByFile = new Map<string, FileMetric[]>();
  for (const metric of metrics) {
    if (metric.scope !== "file") {
      continue;
    }
    for (const rel of selectMetricFiles(tree, metric)) {
      const selected = metricsByFile.get(rel);
      if (selected === undefined) {
        metricsByFile.set(rel, [metric]);
        continue;
      }
      selected.push(metric);
    }
  }

  const totals = new Map<
    string,
    { count: number; files: Map<string, number> }
  >();
  const files = new Map<string, FileCounts>();
  for (const [rel, selected] of metricsByFile) {
    const content = readSource(tree, rel);
    const earlier = previous?.files.get(rel);
    const reusable = earlier?.content === content ? earlier.counts : undefined;
    const counts = new Map<string, number>();
    for (const metric of selected) {
      const cached =
        metric.measurement === "role-sensitive" && previous?.role !== tree.role
          ? undefined
          : reusable?.get(metric.id);
      const n = cached ?? metric.count(content, { file: rel, role: tree.role });
      counts.set(metric.id, n);
      if (!(n > 0)) {
        continue;
      }
      const total = totals.get(metric.id) ?? {
        count: 0,
        files: new Map<string, number>(),
      };
      total.files.set(rel, n);
      total.count += n;
      totals.set(metric.id, total);
    }
    files.set(rel, { content, counts });
    if (files.size % SOURCE_FILES_PER_COLLECTION === 0) {
      // Parsing quickly can outrun automatic collection; bound transient
      // syntax-tree retention while keeping reusable text and counts live.
      Bun.gc(true);
    }
  }

  const snapshot = new Map<string, MetricSnapshot>();
  for (const metric of metrics) {
    switch (metric.scope) {
      case "repo":
        if (metric.count === countDuplicateTokenBlocks) {
          // Release transient syntax trees and the prior tree's token index
          // before allocating another whole-repository duplication index.
          Bun.gc(true);
        }
        snapshot.set(metric.id, sortedSnapshot(metric.count(tree)));
        break;
      case "file": {
        const total = totals.get(metric.id);
        snapshot.set(
          metric.id,
          sortedSnapshot(
            total === undefined
              ? { count: 0, files: {} }
              : { count: total.count, files: Object.fromEntries(total.files) },
          ),
        );
        break;
      }
      default: {
        metric satisfies never;
        return panic(`ratchet metric has an unknown scope: ${String(metric)}`);
      }
    }
  }
  const inspection = inspectConfiguration(
    metrics,
    Object.fromEntries(snapshot),
  );
  if (inspection.status === "invalid") {
    panic(inspection.errors.join("\n"));
  }
  return {
    snapshot: inspection.baseline,
    role: tree.role,
    files,
    outboundRefs: OUTBOUND_TRANSPORT_REFS_CACHE.get(tree),
  };
};

type ScanOptions = {
  metrics?: readonly RatchetMetric[];
  role?: MeasurementRole;
  trackedFiles?: ReadonlySet<string>;
};

export const scanAll = (
  root: string,
  { metrics = RATCHET_METRICS, role = "head", trackedFiles }: ScanOptions = {},
): Baseline =>
  scanTree({
    tree: openSourceTree(root, {
      role,
      ...(trackedFiles === undefined ? {} : { trackedFiles }),
    }),
    metrics,
  }).snapshot;

const readGit = (args: readonly string[]): string => {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    return panic(
      `git ${args.at(0) ?? panic("git command is missing")} failed: ${result.stderr.toString().trim()}`,
    );
  }
  return result.stdout.toString().trim();
};

type ScanMergeBaseOptions = {
  ref: string;
  previous?: TreeScan;
};

// Extracts a commit's tracked files into a temporary directory for `use`.
const withExportedTree = <T>(ref: string, measure: (root: string) => T): T => {
  const temporary = mkdtempSync(path.join(tmpdir(), "ratchet-tree-"));
  try {
    const archive = path.join(temporary, "tree.tar");
    const root = path.join(temporary, "tree");
    mkdirSync(root);
    readGit(["archive", "--format=tar", "--output", archive, ref]);
    const extracted = Bun.spawnSync(["tar", "-xf", archive, "-C", root], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (extracted.exitCode !== 0) {
      return panic(
        `ratchet tree extraction failed for ${ref}: ${extracted.stderr.toString().trim()}`,
      );
    }
    return measure(root);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
};

// Repository metrics may read any file, so the full registry needs the whole
// tree on disk.
const scanMergeBase = ({ ref, previous }: ScanMergeBaseOptions): Baseline =>
  withExportedTree(
    ref,
    (root) =>
      scanTree({
        tree: openSourceTree(root, { role: "base" }),
        metrics: RATCHET_METRICS,
        previous,
      }).snapshot,
  );

// The affected lint planner shares the ratchet's exact debt measurement;
// no committed allowlist can exempt a newly introduced violation. Its metrics
// count each file alone, so it reads just the files they select from Git's
// object database instead of writing the base tree to disk.
export const measureResultBoundaryDebt = (
  base: string,
): ReadonlySet<string> => {
  const listing = listCommitBlobs({ repository: REPO_ROOT, revision: base });
  if (listing.type === "failed") {
    return panic(`Cannot list the files of ${base}: ${listing.detail}`);
  }
  const visible = listing.blobs.filter(
    ({ file, kind }) => kind === "file" && !HIDDEN_PATH.test(file),
  );
  const selections = RESULT_BOUNDARY_METRICS.map((metric) => {
    const globs = metric.include.map((glob) => new Bun.Glob(glob));
    const blobs = visible.filter(
      ({ file }) =>
        globs.some((glob) => glob.match(file)) && !metric.exclude(file),
    );
    if (blobs.length === 0) {
      panic(`ratchet metric ${metric.id} selects no file of ${base}`);
    }
    return { metric, blobs };
  });

  const wanted = new Map(
    selections.flatMap(({ blobs }) => blobs.map((blob) => [blob.file, blob])),
  );
  const read = readBlobs([...wanted.values()], REPO_ROOT);
  if (read.type === "failed") {
    return panic(`Cannot read the files of ${base}: ${read.detail}`);
  }

  const debt = new Set<string>();
  const decoder = new TextDecoder();
  for (const { metric, blobs } of selections) {
    for (const { file } of blobs) {
      const bytes =
        read.contents.get(file) ?? panic(`${file} of ${base} was not read`);
      if (metric.count(decoder.decode(bytes)) > 0) {
        debt.add(file);
      }
    }
  }
  return debt;
};

// --- Diffing ----------------------------------------------------------------

// `stale`: an allowlist metric fell in some file and its baseline has not
// shrunk to match yet.
type MetricStatus = "ok" | "regressed" | "dropped" | "stale";

type RegressedFile = { file: string; from: number; to: number };

export type MetricDiff = {
  id: string;
  status: MetricStatus;
  current: number;
  baseline: number;
  regressedFiles: RegressedFile[];
  /** Files below their baseline entry, for an allowlist metric. */
  staleFiles: RegressedFile[];
};

const metricStatus = (current: number, baseline: number): MetricStatus => {
  if (current > baseline) {
    return "regressed";
  }
  if (current < baseline) {
    return "dropped";
  }
  return "ok";
};

type DiffOptions = {
  perFile?: true | undefined;
  allowlist?: true | undefined;
  renamedFrom?: ReadonlyMap<string, string> | undefined;
};

const diffMetric = (
  id: string,
  current: MetricSnapshot,
  baseline: MetricSnapshot,
  { perFile, allowlist, renamedFrom }: DiffOptions = {},
): MetricDiff => {
  const currentFiles = new Map(Object.entries(current.files));
  const baselineFiles = new Map(Object.entries(baseline.files));
  const regressedFiles: RegressedFile[] = [];
  for (const [file, to] of currentFiles) {
    const baselineFile = renamedFrom?.get(file) ?? file;
    const from = baselineFiles.get(baselineFile) ?? 0;
    if (to > from) {
      regressedFiles.push({ file, from, to });
    }
  }
  regressedFiles.sort((a, b) => compareCodeUnit(a.file, b.file));

  const staleFiles: RegressedFile[] = [];
  if (allowlist === true) {
    const renamedTo = new Map(
      [...(renamedFrom ?? [])].map(([to, from]) => [from, to]),
    );
    for (const [file, from] of baselineFiles) {
      const to = currentFiles.get(renamedTo.get(file) ?? file) ?? 0;
      if (to < from) {
        staleFiles.push({ file, from, to });
      }
    }
    staleFiles.sort((a, b) => compareCodeUnit(a.file, b.file));
  }

  const totalStatus = metricStatus(current.count, baseline.count);
  let status = totalStatus;
  if ((perFile === true || allowlist === true) && regressedFiles.length > 0) {
    status = "regressed";
  } else if (staleFiles.length > 0) {
    status = "stale";
  }

  return {
    id,
    status,
    current: current.count,
    baseline: baseline.count,
    regressedFiles,
    staleFiles,
  };
};

// --- Modes ------------------------------------------------------------------

const formatDelta = (delta: number): string => {
  if (delta > 0) {
    return `+${delta}`;
  }
  if (delta < 0) {
    return `${delta}`;
  }
  return "0";
};

const prepareBaseScan = () => {
  const inputs = () =>
    localRatchetInputs([LOCAL_RUN_BACKLOG_REL, CHAT_PAGE_ACTION_GAPS_REL]);
  const initial = inputs();
  return (base: string, head: TreeScan): Baseline =>
    measuredBase({
      base,
      initial,
      inputs,
      validate: (raw) => {
        const result = inspectConfiguration(RATCHET_METRICS, raw);
        return result.status === "valid" ? result.baseline : undefined;
      },
      measure: () => scanMergeBase({ ref: base, previous: head }),
    });
};

const runReport = (): number => {
  const started = performance.now();
  const readBase = prepareBaseScan();
  // The index includes staged additions and keeps local source edits visible,
  // without letting untracked files enter either file or repository metrics.
  const trackedFiles = new Set(trackedPaths(REPO_ROOT));
  const tree = openSourceTree(REPO_ROOT, { trackedFiles });
  const head = scanTree({ tree, metrics: RATCHET_METRICS });
  const current = head.snapshot;
  const headFinished = performance.now();
  const base = comparisonBase();
  const baseline = readBase(base, head);
  printSuppressionChanges(base, head);
  console.log(
    `ratchet timing: head ${(headFinished - started).toFixed(0)}ms; base export + scan ${(performance.now() - headFinished).toFixed(0)}ms (${base})`,
  );
  const showDetails = process.argv.includes("--details");
  console.log("ratchet: current metric counts (vs baseline)\n");
  for (const metric of RATCHET_METRICS) {
    const c = requireSnapshot(current, metric.id);
    const b = ownSnapshot(baseline, metric.id)?.count ?? 0;
    const delta = c.count - b;
    const sign = formatDelta(delta);
    console.log(
      `  ${metric.id.padEnd(30)} ${String(c.count).padStart(5)}  (baseline ${b}, ${sign})`,
    );
    console.log(`  ${" ".repeat(30)} ${metric.description}`);
    if (showDetails) {
      for (const [file, count] of Object.entries(c.files)) {
        console.log(`  ${" ".repeat(30)} ${count}  ${file}`);
      }
    }
  }
  printReportOnlyMetrics(tree);
  return 0;
};

export type MeasurementAssessment = {
  readonly allowed: boolean;
  readonly diffs: readonly MetricDiff[];
};

type AssessMeasurementsOptions = {
  current: Baseline;
  baseline: Baseline;
  metrics?: readonly RatchetMetric[];
  renamedFrom?: ReadonlyMap<string, string>;
};

export const assessMeasurements = ({
  current,
  baseline,
  metrics = RATCHET_METRICS,
  renamedFrom,
}: AssessMeasurementsOptions): MeasurementAssessment => {
  const diffs = metrics.map((metric) =>
    diffMetric(
      metric.id,
      requireSnapshot(current, metric.id),
      ownSnapshot(baseline, metric.id) ?? { count: 0, files: {} },
      { perFile: metricGate(metric).perFile, renamedFrom },
    ),
  );
  return {
    allowed: diffs.every(({ status }) => status !== "regressed"),
    diffs,
  };
};

const revisionOption = (flag: "--base" | "--head"): string | undefined => {
  const index = process.argv.indexOf(flag);
  const ref = index === -1 ? undefined : process.argv.at(index + 1);
  if (index !== -1 && (ref === undefined || ref.startsWith("--"))) {
    return panic(`${flag} requires a commit reference`);
  }
  return ref;
};

const resolveCommit = (ref: string): string =>
  readGit(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);

const renamedFiles = (
  base: string,
  head: string | undefined,
): ReadonlyMap<string, string> => {
  const output = readGit([
    "diff",
    "--find-renames",
    "--name-status",
    "-z",
    base,
    ...(head === undefined ? [] : [head]),
    "--",
  ]);
  const fields = output.split("\0");
  const renamedFrom = new Map<string, string>();
  for (let index = 0; index < fields.length;) {
    const status = fields[index++] ?? "";
    const source = fields[index++] ?? "";
    if (!status.startsWith("R")) {
      continue;
    }
    const destination = fields[index++] ?? "";
    renamedFrom.set(destination, source);
  }
  return renamedFrom;
};

const comparisonBase = (headRef?: string): string => {
  const explicitBase =
    revisionOption("--base") ?? process.env["RATCHET_BASE_REF"];
  if (explicitBase === undefined && headRef !== undefined) {
    readGit([
      "fetch",
      "--no-tags",
      "origin",
      "+refs/heads/main:refs/remotes/origin/main",
    ]);
  }
  return treeBaseRevision({
    repoRoot: REPO_ROOT,
    baseRef: explicitBase,
    headRef,
  });
};

const ALLOWANCE_DIRECTORY = "scripts/ratchet-allowances";

type RatchetAllowance = {
  metric: string;
  file?: string;
  delta: number;
  reason: string;
};

type AllowanceKeyArgs = { metric: string; file: string | undefined };

const allowanceKey = ({ metric, file }: AllowanceKeyArgs) =>
  JSON.stringify([metric, file ?? null]);

const ALLOWANCE_FILENAME =
  /^scripts\/ratchet-allowances\/[a-z0-9]+(?:-[a-z0-9]+)*\.json$/u;
const ALLOWANCE_KEYS: ReadonlySet<string> = new Set([
  "metric",
  "file",
  "delta",
  "reason",
]);

type AllowanceFields = {
  metric: string;
  file?: unknown;
  delta: number;
  reason: string;
};

const hasAllowanceFields = (value: unknown): value is AllowanceFields =>
  isRecord(value) &&
  Object.keys(value).every((key) => ALLOWANCE_KEYS.has(key)) &&
  typeof value["metric"] === "string" &&
  typeof value["delta"] === "number" &&
  Number.isSafeInteger(value["delta"]) &&
  value["delta"] > 0 &&
  typeof value["reason"] === "string" &&
  value["reason"].trim().length > 0;

const isRepositoryPath = (file: unknown): file is string =>
  typeof file === "string" &&
  file.length > 0 &&
  !file.includes("\\") &&
  !file.startsWith("/") &&
  !file.split("/").some((part) => part === ".." || part === "." || part === "");

type AllowanceParse =
  | { type: "valid"; allowance: RatchetAllowance }
  | { type: "invalid"; message: string };

/** Validates one allowance file committed at the measured head. */
const parseAllowance = (filename: string, head: string): AllowanceParse => {
  const parsed = Result.try((): unknown =>
    JSON.parse(readGit(["show", `${head}:${filename}`])),
  );
  if (parsed.isErr()) {
    return {
      type: "invalid",
      message: `${filename}: allowance must be valid JSON`,
    };
  }
  const value = parsed.value;
  if (!ALLOWANCE_FILENAME.test(filename) || !hasAllowanceFields(value)) {
    return {
      type: "invalid",
      message: `${filename}: expected a slug.json allowance with metric, positive integer delta, non-empty reason, optional file, and no unknown keys`,
    };
  }
  const metric = RATCHET_METRICS.find(({ id }) => id === value.metric);
  if (metric === undefined) {
    const reportOnly = REPORT_ONLY_METRICS.some(
      ({ id }) => id === value.metric,
    );
    return {
      type: "invalid",
      message: `${filename}: ${reportOnly ? "report-only metric takes no allowances" : "unknown metric"} ${value.metric}`,
    };
  }
  const perFile = metricGate(metric).perFile === true;
  if (metric.growth === "shrink-only") {
    return {
      type: "invalid",
      message: `${filename}: shrink-only metric takes no allowances ${metric.id}`,
    };
  }
  const { file } = value;
  if (perFile && !isRepositoryPath(file)) {
    return {
      type: "invalid",
      message: `${filename}: ${metric.id} requires file as a repository path`,
    };
  }
  if (!perFile && Object.hasOwn(value, "file")) {
    return {
      type: "invalid",
      message: `${filename}: ${metric.id} forbids file (metric gates the total)`,
    };
  }
  return {
    type: "valid",
    allowance: {
      metric: metric.id,
      ...(typeof file === "string" ? { file } : {}),
      delta: value.delta,
      reason: value.reason,
    },
  };
};

const shellArgument = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

export const allowanceRemovalCommand = (paths: readonly string[]): string =>
  `rm -- ${paths.map(shellArgument).join(" ")}`;

type AllowanceAdjustmentCommandOptions = {
  target: string;
  remove: readonly string[];
  template: RatchetAllowance;
};
export const allowanceAdjustmentCommand = ({
  target,
  remove,
  template,
}: AllowanceAdjustmentCommandOptions): string => {
  const consolidate =
    remove.length === 0 ? "" : `${allowanceRemovalCommand(remove)} && `;
  return `mkdir -p ${shellArgument(ALLOWANCE_DIRECTORY)} && ${consolidate}printf '%s\\n' ${shellArgument(JSON.stringify(template))} > ${shellArgument(target)}`;
};

// Presence in the measured base makes an allowance inert, even if the head
// edits its contents. Read committed head files so funding has the same Git
// boundary.
type CheckAllowancesOptions = {
  base: string;
  head: string;
  diffs: readonly MetricDiff[];
  /** The metrics `diffs` holds, in its order. */
  metrics?: readonly RatchetMetric[];
};

const checkAllowances = ({
  base,
  head,
  diffs,
  metrics = RATCHET_METRICS,
}: CheckAllowancesOptions): string[] => {
  const errors: string[] = [];
  const measured = new Set(metrics.map(({ id }) => id));
  const filesAt = (ref: string) =>
    readGit([
      "ls-tree",
      "-r",
      "--name-only",
      "-z",
      ref,
      "--",
      ALLOWANCE_DIRECTORY,
    ])
      .split("\0")
      .filter(Boolean);
  const inherited = new Set(filesAt(base));
  const funding = new Map<string, { delta: number; paths: string[] }>();
  for (const filename of filesAt(head)) {
    if (inherited.has(filename)) {
      continue;
    }
    const parsed = parseAllowance(filename, head);
    if (parsed.type === "invalid") {
      errors.push(parsed.message);
      continue;
    }
    const { allowance } = parsed;
    if (!measured.has(allowance.metric)) {
      continue;
    }
    const key = allowanceKey({
      metric: allowance.metric,
      file: allowance.file,
    });
    const previous = funding.get(key);
    if (previous === undefined) {
      funding.set(key, { delta: allowance.delta, paths: [filename] });
    } else {
      previous.delta += allowance.delta;
      previous.paths.push(filename);
    }
  }

  for (const [index, diff] of diffs.entries()) {
    const metric = metrics.at(index) ?? panic("ratchet diff has no metric");
    const increases =
      metricGate(metric).perFile === true
        ? diff.regressedFiles.map(({ file, from, to }) => ({
            file,
            delta: to - from,
          }))
        : [{ file: undefined, delta: diff.current - diff.baseline }].filter(
            ({ delta }) => delta > 0,
          );
    for (const { file, delta } of increases) {
      if (metric.growth === "shrink-only") {
        errors.push(
          `${diff.id}${file === undefined ? "" : ` (${file})`}: actual increase ${delta}; shrink-only metric takes no allowances.`,
        );
        continue;
      }
      const key = allowanceKey({ metric: diff.id, file });
      const funded = funding.get(key);
      funding.delete(key);
      if (funded?.delta === delta) {
        continue;
      }
      const slug =
        file === undefined
          ? diff.id
          : `${diff.id}-${Bun.hash(file).toString(16)}`;
      const filename =
        funded?.paths.at(0) ?? `${ALLOWANCE_DIRECTORY}/${slug}.json`;
      const template = {
        metric: diff.id,
        ...(file === undefined ? {} : { file }),
        delta,
        reason: "Explain why this increase is needed",
      };
      const command = allowanceAdjustmentCommand({
        target: filename,
        remove: funded?.paths.slice(1) ?? [],
        template,
      });
      const adjustment =
        funded === undefined
          ? `Add ${filename}`
          : `Adjust ${funded.paths.join(", ")}, merging their funding into ${filename}`;
      errors.push(
        `${diff.id}${file === undefined ? "" : ` (${file})`}: actual increase ${delta}, funded ${funded?.delta ?? 0} (${(funded?.delta ?? 0) > delta ? "over-funded" : "unfunded increase"}). ${adjustment} so added deltas total exactly ${delta}: ${JSON.stringify(template)}\n` +
          `    After deciding the increase is required, run: ${command}\n` +
          "    Replace the reason with the justification, review all added deltas, then run `bun scripts/ratchet.ts --check`.",
      );
    }
  }
  for (const [key, { paths, delta }] of funding) {
    errors.push(
      `${paths.join(", ")}: ${key} actual increase 0, funded ${delta}; allowance with no increase, remove it with: ${allowanceRemovalCommand(paths)}`,
    );
  }
  return errors;
};

const scanCheckedHead = (headRef: string | undefined): TreeScan => {
  if (headRef !== undefined) {
    // A committed head is measured as data from its export, so this checkout's
    // scripts judge it without running any of its code.
    return withExportedTree(headRef, (root) => {
      const tree = openSourceTree(root);
      printReportOnlyMetrics(tree);
      return scanTree({ tree, metrics: RATCHET_METRICS });
    });
  }
  // The index includes staged additions and keeps local source edits visible,
  // without letting untracked files enter either file or repository metrics.
  const trackedFiles = new Set(trackedPaths(REPO_ROOT));
  const tree = openSourceTree(REPO_ROOT, { trackedFiles });
  printReportOnlyMetrics(tree);
  return scanTree({ tree, metrics: RATCHET_METRICS });
};

const isFileMetric = (metric: RatchetMetric): metric is FileMetric =>
  metric.scope === "file";

const changedRevisionTree = (
  revision: string,
  files: string[],
  role: "head" | "base",
): SourceTree => {
  const read = readRevisionFiles({
    repository: REPO_ROOT,
    revision,
    files,
    missingObjects: "fetch",
  });
  if (read.type === "failed") {
    return panic(`Cannot read the files of ${revision}: ${read.detail}`);
  }
  const decoder = new TextDecoder();
  return {
    ...openSourceTree(REPO_ROOT, { role }),
    onlyFiles: [...read.contents.keys()],
    contents: new Map(
      [...read.contents].map(([file, bytes]) => [file, decoder.decode(bytes)]),
    ),
  };
};

const workingChanges = (tracked: string[]) => {
  // A staged deletion can reappear as an untracked path in the same diff.
  const untracked = untrackedPaths(REPO_ROOT);
  const skipped = new Set<string>();
  for (const file of untracked) {
    if (
      HIDDEN_PATH.test(file) ||
      file.endsWith("/") ||
      !lstatSync(path.join(REPO_ROOT, file), {
        throwIfNoEntry: false,
      })?.isFile()
    ) {
      skipped.add(file);
      console.warn(
        `ratchet --changed: skipped untracked path ${JSON.stringify(file)} (hidden, missing or not a regular file)`,
      );
    }
  }
  const changed = [
    ...new Set([...tracked, ...untracked.filter((file) => !skipped.has(file))]),
  ];
  const headTree: SourceTree = {
    ...openSourceTree(REPO_ROOT),
    onlyFiles: changed.filter(
      (file) => !skipped.has(file) && existsSync(path.join(REPO_ROOT, file)),
    ),
  };
  return { changed, headTree };
};

const changedPaths = (base: string, head?: string) =>
  readGit([
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    base,
    ...(head ? [head] : []),
    "--",
  ])
    .split("\0")
    .filter(Boolean);

// Compare only touched sources, even when the baseline metrics came from cache.
// The lexical scanner already used by the budgets owns directive semantics.
const printSuppressionChanges = (
  base: string,
  head: TreeScan,
  ref?: string,
) => {
  const paths = changedPaths(base, ref).filter(
    (file) =>
      RATCHET_SOURCE_RE.test(file) &&
      !isExcludedTestInclusiveSource(file) &&
      /\.[cm]?[jt]sx?$/u.test(file),
  );
  if (paths.length === 0) {
    return;
  }
  const current = new Map<string, string>();
  for (const file of paths) {
    const source = head.files.get(file);
    if (source) {
      current.set(file, source.content);
    }
  }
  const before = changedRevisionTree(base, paths, "base").contents;
  const changes = suppressionTrends({ base: before, head: current }).filter(
    (row) => row.delta !== 0,
  );
  if (changes.length > 0) {
    console.log("Lint suppression changes in touched files (report only)");
    for (const { rule, workspace, reason, delta } of changes) {
      console.log(
        `  ${formatDelta(delta)} ${JSON.stringify([workspace, rule, reason])}`,
      );
    }
  }
};

const runChangedCheck = (): number => {
  const pushed = process.argv.includes("--pushed");
  const base = pushed
    ? readGit(["merge-base", "origin/main", "HEAD"])
    : comparisonBase();
  const head = pushed ? "HEAD" : undefined;
  const tracked = changedPaths(base, head);
  if (pushed && !tracked.some((file) => RATCHET_SOURCE_RE.test(file))) {
    console.log("ratchet --changed: no changed sources in the pushed commit");
    return 0;
  }
  if (pushed && !existsSync(path.join(REPO_ROOT, "node_modules"))) {
    console.error(
      "ratchet needs node_modules. Run bun install --frozen-lockfile before pushing.",
    );
    return 1;
  }
  const { changed, headTree } = head
    ? { changed: tracked, headTree: changedRevisionTree(head, tracked, "head") }
    : workingChanges(tracked);
  const metrics = RATCHET_METRICS.filter(isFileMetric);
  const renamedFrom = renamedFiles(base, head);
  const current = scanTree({ tree: headTree, metrics }).snapshot;
  const baseline = scanTree({
    tree: changedRevisionTree(base, changed, "base"),
    metrics,
  }).snapshot;
  const { diffs } = assessMeasurements({
    current,
    baseline,
    metrics,
    renamedFrom,
  });
  const scope = `${metrics.length} of ${RATCHET_METRICS.length} metrics on ${changed.length} changed file(s)`;
  const unread =
    "Not checked: metrics that read the whole tree. CI runs them with `--check`.";
  const errors = checkAllowances({ base, head: "HEAD", diffs, metrics });
  if (errors.length === 0) {
    console.log(`ratchet --check --changed: OK. ${scope}. ${unread}`);
    return 0;
  }
  console.error(`\nratchet --check --changed: ${scope}. ${unread}\n`);
  for (const error of errors) {
    console.error(`  ${error}`);
  }
  for (const { id, regressedFiles, status } of diffs) {
    if (status === "regressed") {
      console.error(`  ${id}:`);
      for (const { file, from, to } of regressedFiles) {
        console.error(`      ${file}: ${from} -> ${to}`);
      }
    }
  }
  for (const [index, metric] of metrics.entries()) {
    if (
      metric.allowlist !== undefined &&
      diffs.at(index)?.status === "regressed"
    ) {
      console.error(`\n${metric.allowlist}`);
    }
  }
  return 1;
};

const runCheck = (): number => {
  const started = performance.now();
  const headOption = revisionOption("--head");
  const headRef =
    headOption === undefined ? undefined : resolveCommit(headOption);
  const readBase = prepareBaseScan();
  const head = scanCheckedHead(headRef);
  const current = head.snapshot;
  const headFinished = performance.now();
  const base = comparisonBase(headRef);
  printSuppressionChanges(base, head, headRef);
  const baseline = readBase(base, head);
  console.log(
    `ratchet timing: head ${(headFinished - started).toFixed(0)}ms; base export + scan ${(performance.now() - headFinished).toFixed(0)}ms (${base})`,
  );

  const regressions: MetricDiff[] = [];
  const drops: MetricDiff[] = [];
  const remedies = new Set<string>();

  const assessment = assessMeasurements({
    current,
    baseline,
    renamedFrom: renamedFiles(base, headRef),
  });
  for (const [index, diff] of assessment.diffs.entries()) {
    const metric =
      RATCHET_METRICS.at(index) ?? panic("ratchet diff has no metric");
    if (diff.status === "regressed") {
      regressions.push(diff);
    }
    if (diff.status === "dropped") {
      drops.push(diff);
    }
    if (
      diff.status === "regressed" &&
      metric.scope === "file" &&
      metric.allowlist !== undefined
    ) {
      remedies.add(metric.allowlist);
    }
  }

  for (const diff of drops) {
    console.log(
      `ratchet: ${diff.id} dropped ${diff.baseline} -> ${diff.current}.`,
    );
  }

  const allowanceErrors = checkAllowances({
    base,
    head: headRef ?? "HEAD",
    diffs: assessment.diffs,
  });
  if (allowanceErrors.length === 0) {
    console.log(
      `ratchet --check: OK. ${RATCHET_METRICS.length} metric(s) at or below the measured base tree or exactly funded.`,
    );
    return 0;
  }

  console.error("\nratchet --check: invalid increase allowances:\n");
  for (const error of allowanceErrors) {
    console.error(`  ${error}`);
  }
  for (const diff of regressions) {
    console.error(
      `  ${diff.id}: ${diff.baseline} -> ${diff.current} (${formatDelta(diff.current - diff.baseline)})`,
    );
    for (const { file, from, to } of diff.regressedFiles) {
      console.error(`      ${file}: ${from} -> ${to}`);
    }
  }
  if (regressions.some(({ id }) => PER_FILE_METRIC_IDS.has(id))) {
    console.error(
      "\nA per-file metric fails on any file above its own baseline, even when\n" +
        "the total did not rise: move the new occurrence behind the owner instead.\n" +
        "File moves follow Git rename detection; edits below Git's similarity threshold are treated as a deletion plus an addition.",
    );
  }
  for (const remedy of remedies) {
    console.error(`\n${remedy}`);
  }
  console.error(
    "\nIncreases relative to the measured base tree require exact, justified allowances added in this PR. Recheck with `bun scripts/ratchet.ts --check`.",
  );
  return 1;
};

// --- Self-test --------------------------------------------------------------
// Materialize synthetic fixtures under a temp repo root, run the real metric
// globs + counters over them, and assert exact counts. Also exercise the diff
// so a rise fails and an equal count passes.

// Lines are authored as an array (one line, one string) so quote characters
// inside the fixture never have to fight the outer template literal's own
// escaping rules.
const AS_CAST_FIXTURE_LINES = [
  'import { foo as bar } from "./x";',
  'export * as ns from "./y";',
  "import {",
  "  wide as narrow,",
  "  other as thing,",
  '} from "./multi";',
  "const a = value as Widget;",
  "const b = value as const;",
  "const c = value as unknown as Widget;",
  "// prose that says as much as it can",
  "const d = (value as readonly string[]).length; // trailing as comment",
  'const label1 = "stored as json"; // double-quoted string must not count',
  "const label2 = 'stored as json'; // single-quoted string must not count",
  "const label3 = `stored as json`; // template-literal string must not count",
  'const escaped = "a \\" as \\" b"; // escaped quote must not end the string early',
  'const real = (value as string) + "not as this" + (other as number);',
  'const url = ("http://example.com" as string).length; // "//" in a string must not eat the rest of the line',
  "const tmpl = `first line: as if it mattered",
  "second line: also as filler",
  "end` as Widget;",
  `type Remapped<T> = { [K in keyof T as \`get\${K & string}\`]: T[K] };`,
  "type MultilineRemapped<T> = {",
  "  [",
  "    K in keyof T as K extends string ? K : never",
  "  ]: T[K];",
  "};",
  "/*",
  " * A block comment with `code` described as prose.",
  " */",
];
const SELF_TEST_AS_CASTS = `${AS_CAST_FIXTURE_LINES.join("\n")}\n`;
// Expected as-casts: `a`(1), `c` collapsed(1), `d`(1), `real`'s two casts(2),
// `url`'s cast(1), the cast right after the multi-line template closes(1) = 7.
// The single-line alias imports, the MULTI-LINE import block (its
// `wide as narrow` / `other as thing` continuation lines), `as const`, the
// pure-comment line, all three string-literal false positives (double/single/
// template quoted), the escaped-quote string, the "as" text inside the
// multi-line template body, both single- and multi-line mapped-type remaps,
// the block comment, and the "//" inside the url string are all excluded.
const EXPECTED_AS_CASTS = 7;

// The same counter over packages/*/src: two real casts; the `as const`, the
// import alias, and the word inside a string are not casts.
const SELF_TEST_PACKAGE_AS_CASTS = [
  'import { parse as parseValue } from "valibot";',
  "const a = input as Widget;",
  "const b = [1, 2] as const;",
  'const c = "known as Widget";',
  "const d = (raw as unknown) satisfies unknown;",
  "",
].join("\n");
const EXPECTED_PACKAGE_AS_CASTS = 2;

const SELF_TEST_RAW_NUMERIC_COERCIONS = [
  "Number(amount)",
  "parseInt(text, 10)",
  "parseFloat(decimal)",
  "Number.parseInt(text, 10)",
  "Number.parseFloat(decimal)",
  'Number("12")',
  "Number(12)",
  "Number(12n)",
  "Number(true)",
  "Number(null)",
  "Number(-12)",
  "Number(+12n)",
  "schema.Number(amount)",
  "other.parseInt(text)",
  "// Number(amount) and parseInt(text)",
  'const example = "Number(amount)";',
].join("\n");
const EXPECTED_RAW_NUMERIC_COERCIONS = 5;

const SELF_TEST_LENIENT_TEXT_DECODERS = [
  "new TextDecoder().decode(bytes);",
  'new TextDecoder("utf-8").decode(bytes);',
  'new TextDecoder("windows-1250", { ignoreBOM: true });',
  'new TextDecoder("utf-8", { fatal: false });',
  'new TextDecoder("utf-8", options);',
  'new TextDecoder("utf-8", { fatal: true }).decode(bytes);',
  'new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });',
  'new TextDecoder("utf-8", { fatal: true, ...options });',
  "new TextEncoder().encode(text);",
  "new TextDecoderStream();",
  'new TextDecoderStream("utf-8", { fatal: true });',
  'Buffer.from(bytes).toString("utf-8");',
  'bytes.toString("UTF-8");',
  'bytes.toString("latin1");',
  'bytes.toString("base64");',
  "value.toString();",
  "value.toString(16);",
  "// new TextDecoder().decode(bytes)",
  'const example = "new TextDecoder()";',
].join("\n");
const EXPECTED_LENIENT_TEXT_DECODERS = 10;

const LEGACY_PAINT_TRANSITION_FIXTURE_LINES = [
  `const directClass = "transition transition-colors";`,
  `const helper = cn("rounded", active && "transition");`,
  `const Row = () => <div className="px-2 transition" />;`,
  `const Picker = () => <Popover contentClassName="px-2 transition" />;`,
  `const toggle = cn(open ? "transition" : "");`,
  `const keyed = clsx({ transition: on });`,
  `const motion = cva("", { variants: { motion: { on: "transition", transition: "opacity-100" } }, defaultVariants: { motion: "transition" } });`,
  `const property = "[transition:background-color_150ms]";`,
  `const propertyList = "in-[.row]:[transition-property:color,opacity]";`,
  // Not counted: a bare `transition` outside a class-list value is a word or
  // a discriminator (a comparison operand, a case, another call's argument,
  // a cva option name or default), not a utility.
  `const step = { kind: "transition" };`,
  `type Variables = { type: "transition"; reason?: string };`,
  `const label = "transition";`,
  `const Step = () => <Tour data-kind="transition" />;`,
  `const gated = cn(state === "transition" && "opacity-0");`,
  `const nested = cn(describe("transition"));`,
  `const pick = (kind: string) => { switch (kind) { case "transition": return cn("rounded"); } };`,
  `const compositableProperty = "[transition:transform_.5s_cubic-bezier(.22,1,.36,1),opacity_.5s]";`,
  `const variant = "hover:transition-shadow";`,
  `const mixed = "transition-[background-color,opacity]";`,
  `const arbitrary = \`transition-[transform,box-shadow]\`;`,
  `const important = "focus:!transition-colors!";`,
  `const compositable = "transition-opacity transition-transform";`,
  `const layout = "transition-[height]";`,
  `const control = "transition-none duration-150 transition-induced";`,
] as const;
const SELF_TEST_LEGACY_PAINT_TRANSITIONS = `${LEGACY_PAINT_TRANSITION_FIXTURE_LINES.join("\n")}\n`;
const EXPECTED_LEGACY_PAINT_TRANSITIONS = 14;

const SELF_TEST_LEGACY_PAINT_TRANSITIONS_CSS = `
.paint {
  transition: background-color 120ms ease, opacity 120ms ease;
  transition-property: box-shadow;
}
.custom { transition: --theme-color 200ms; }
.shorthands { transition: background 120ms, border 120ms; }
.focus { transition: outline-color 200ms; }
.compositable { transition: opacity 100ms, transform 100ms; }
.timing-variable { transition: opacity 100ms var(--motion-duration); }
.disabled { transition: none; }
`;
const EXPECTED_LEGACY_PAINT_TRANSITIONS_CSS = 5;

const LEGACY_PAINT_TRANSITION_ASTRO_FIXTURE_LINES = [
  "---",
  'const ROW_CLASS = "rounded transition-colors";',
  'const step = { kind: "transition" };',
  "---",
  '<a class="px-2 transition-colors" data-kind="transition">Row</a>',
  '<div class:list={["rounded", { "transition-shadow": active }]} />',
  '<div class:list={[state === "transition" && "opacity-0"]} />',
  '<Popover contentClass="px-2 transition" />',
  '<span class="transition-opacity" style="transition: color 150ms"></span>',
  "<p>Theme transition: the background fades.</p>",
  "<style>",
  "  .row { transition: background-color 150ms; }",
  "  .fade { transition: opacity 150ms, transform 150ms; }",
  "</style>",
  "<script>",
  '  button.className = "transition-colors";',
  "</script>",
];
const SELF_TEST_LEGACY_PAINT_TRANSITIONS_ASTRO = `${LEGACY_PAINT_TRANSITION_ASTRO_FIXTURE_LINES.join("\n")}\n`;
// Expected: ROW_CLASS, the class attribute, the class:list object key, the
// bare utility in contentClass, the style attribute, the .row block and the
// script's className. The discriminator, the data attribute, the comparison
// operand in class:list, the opacity utility, the prose and the .fade block
// are not counted.
const EXPECTED_LEGACY_PAINT_TRANSITIONS_ASTRO = 7;

const SUPER_LINEAR_REGEX_FIXTURE_LINES = [
  // Counted: the shape that stalled the ingestion worker — the leading
  // token run makes every start offset re-walk the rest of the input.
  String.raw`const judge = /(?<judge>\S+(?:\s+\S+){0,2})\s+\(soudce\)/iu;`,
  // Counted: `[\d\s]*` overlaps the `\s+` that follows it.
  String.raw`const count = /(?<count>\d[\d\s]*)\s+výsledk/iu;`,
  // Counted: two of them on one line.
  String.raw`const pair = [/^[A-Z]\s+[A-Z\s]+$/u, /(?:a+)+b/u];`,
  // Counted: quotes inside the pattern must not hide it. A line-based
  // scanner blanks from the first `"` and never sees the rest.
  String.raw`const attr = /\s*scale="[^"]*"/u;`,
  String.raw`const apos = /\s*name='[^']*'/u;`,
  // Not counted: linear, anchored on a literal.
  String.raw`const safe = /Id="rId(?<num>\d+)"/gu;`,
  // Not counted: linear alternation of literals.
  String.raw`const alt = /^(?:alpha|beta|gamma)$/u;`,
  // Not counted: a comment.
  String.raw`// const commented = /(?:a+)+b/u;`,
  // Not counted: inside string and template literals.
  String.raw`const inString = "/(?:a+)+b/u";`,
  "const inTemplate = `/(?:a+)+b/u`;",
  // Not counted: division, not a regex literal.
  String.raw`const ratio = (total) / (count + 1) / 2;`,
];
const SELF_TEST_SUPER_LINEAR_REGEXES = `${SUPER_LINEAR_REGEX_FIXTURE_LINES.join("\n")}\n`;
// Expected: judge(1) + count(1) + the two on the `pair` line(2) + the two
// quote-bearing patterns(2) = 6. The anchored/alternation patterns, the
// comment, the string and template literals, and the division expression are
// all excluded. The quote-bearing pair is the regression guard for the
// line-scanner blind spot this counter was rewritten to close.
const EXPECTED_SUPER_LINEAR_REGEXES = 6;

const NULLISH_FIXTURE_LINES = [
  "const a = list ?? [];",
  "const b = other ??[];",
  "const c = map ?? {};",
  "// fallback ?? [] in a comment must not count",
  "const d = both ?? [] ?? [];",
  'const e = "danger ?? [] in a string"; // string must not count',
  "const f = 'danger ?? [] in a string'; // string must not count",
  "const g = `danger ?? [] in a string`; // template string must not count",
  'const h = (list ?? []) + "not ?? [] in this string";',
];
const SELF_TEST_NULLISH = `${NULLISH_FIXTURE_LINES.join("\n")}\n`;
// Expected: a(1) + b(1) + d(2) + h(1) = 5; `?? {}`, the comment, and the
// string/template false positives (e, f, g) are excluded.
const EXPECTED_NULLISH = 5;

const SELF_TEST_GENERIC_FAILURE_TITLES = `
notifyUserError(error, t("${GENERIC_FAILURE_TEXT_KEYS[0]}"));
notifyUserProblem("x", ok ? t("a.b") : tCommon("somethingWentWrong"));
notifyUserError(error, t("matters.archiveFailed"), { description: t("errors.actionFailed") });
report(error, t("errors.actionFailed"));
`;
const EXPECTED_GENERIC_FAILURE_TITLES = 2;

// Two disabled Buttons that say nothing (the bare flag, and one with only a
// tooltip); a reasoned one, a never-disabled one, another control, and the
// same text in a comment and a string do not count.
const LEGACY_REALTIME_INVALIDATION_FIXTURE_LINES = [
  'const direct = { type: "invalidate-query", data: ["entities"] };',
  "const named = { type: REALTIME_EVENT_TYPE.INVALIDATE_QUERY, data: key };",
  "const workspaceRoute = { invalidateQuery: true };",
  "const organizationRoute = { invalidateOrganizationQuery: true };",
  "broadcastQueryInvalidationToOrganization(organizationId, key);",
  "broadcastQueryInvalidationToTargetWorkspace(workspaceId, key);",
  'broadcastInvalidation(workspaceId, ["entities", workspaceId]);',
  "const disabled = { invalidateQuery: false };",
  "// const ignored = { invalidateQuery: true };",
];
const SELF_TEST_LEGACY_REALTIME_INVALIDATIONS = `${LEGACY_REALTIME_INVALIDATION_FIXTURE_LINES.join("\n")}\n`;
const EXPECTED_LEGACY_REALTIME_INVALIDATIONS = 7;

const ENTITY_GLYPH_FIXTURE_LINES = [
  'import { FolderIcon, FolderOpenIcon, ListTodoIcon } from "lucide-react";',
  "const shut = <FolderIcon />;",
  "const open = <FolderOpenIcon />;",
  "const todo = <ListTodoIcon />;",
  "const plain = <Folder />;",
  "const nested = folderIcon.FolderIcon;",
  "const unrelated = <FolderTreeIcon />; // longer identifier must not count",
  "const lower = folder.entityId; // lowercase property must not count",
  'const label = "FolderIcon in a string"; // string must not count',
  "// FolderIcon in a comment must not count",
];
const SELF_TEST_ENTITY_GLYPHS = `${ENTITY_GLYPH_FIXTURE_LINES.join("\n")}\n`;
// Expected: the three import specifiers(3) + shut(1) + open(1) + todo(1) +
// plain(1) + the nested member access(1) = 8. `FolderTreeIcon` (a different
// identifier), the lowercase property, the string literal and the comment
// are all excluded.
const EXPECTED_ENTITY_GLYPHS = 8;

const SHARED_WEB_HELPER_FIXTURE_LINES = [
  'import { Avatar } from "@stll/ui/avatar";',
  'import { UserIdentity } from "@/components/user-avatar";',
  'import { formatFullTimestamp as fullTimestamp } from "@/lib/relative-time";',
  "const identity = <UserIdentity name={user.name} />;",
  "const getDisplayName = (name: string) => name;",
  "function getInitials(name: string) { return name.slice(0, 2); }",
  "const formatDisplayName = (name: string) => name;",
  'const full = value.toLocaleString(locale, { dateStyle: "full", timeStyle: "medium" });',
  "const native = <span title={formatFullTimestamp(value)} />;",
  "const aliasedNative = <span title={fullTimestamp(value)} />;",
  'const dateOnly = value.toLocaleString(locale, { dateStyle: "full" });',
  'const timeOnly = value.toLocaleString(locale, { timeStyle: "medium" });',
  "const quotePattern = /[\"']/u;",
  "const urlPattern = /https:\\/\\//u;",
  "// const getInitials = () => '?' must not count.",
  '// import { Avatar } from "@stll/ui/avatar";',
  "// title={formatFullTimestamp(value)} must not count.",
];
const SELF_TEST_SHARED_WEB_HELPERS = `${SHARED_WEB_HELPER_FIXTURE_LINES.join("\n")}\n`;
const UNDECLARED_API_CLIENT_WRITE_FIXTURE_LINES = [
  'import { api, apiClient as client } from "@/lib/api";',
  'import { invokeCapability } from "@/lib/capabilities/capability-request";',
  'import { useCapabilityMutation } from "@/lib/capabilities/use-capability-mutation";',
  "await api.items.post(body);",
  "await client.v1.memories({ id }).delete();",
  "const route = api.items({ id });",
  "await route.patch(body);",
  'await invokeCapability("items.create", async (request) => await api.items.post(body, request));',
  'useCapabilityMutation({ capability: "items.update", mutationFn: async (vars, request) => await route.patch(vars, request) });',
  "await api.items.get();",
  "map.delete(key);",
];
const SELF_TEST_UNDECLARED_API_CLIENT_WRITES = `${UNDECLARED_API_CLIENT_WRITE_FIXTURE_LINES.join("\n")}\n`;
// The bare post, the aliased delete and the write through `route`; declared
// writes, reads and unrelated `delete` calls are excluded.
const EXPECTED_UNDECLARED_API_CLIENT_WRITES = 3;
const EXPECTED_RAW_USER_AVATAR_PRIMITIVES = 1;
const TOLERATED_BROWSER_ERROR_FIXTURE_LINES = [
  'browserErrors.tolerate({ pattern: /a/u, reason: "r", removedBy: "x" });',
  "browserErrors",
  '  .tolerate({ pattern: /b/u, reason: "r", removedBy: "x" });',
  "browserErrors.expectCaptured(/c/u);",
  "// browserErrors.tolerate({ pattern: /d/u }) must not count.",
];
const SELF_TEST_TOLERATED_BROWSER_ERRORS = `${TOLERATED_BROWSER_ERROR_FIXTURE_LINES.join("\n")}\n`;
// The plain call and the one split across lines; the required declaration
// and the comment are excluded.
const EXPECTED_TOLERATED_BROWSER_ERRORS = 2;
const EXPECTED_SHADOWED_USER_NAME_HELPERS = 2;
const PLACEHOLDER_PARTY_NAME_FIXTURE_LINES = [
  'const client = { name: "Acme s.r.o.", contact: "John Doe" };',
  'const defendant = "žalovaná Vzorová společnost Omega a.s.";',
  'const witness = "Jan Vzorový, bytem Vzorová 1, Praha";',
  'const seeded = ["Test User", "[COMPANY NAME]", "Jana Nováková"];',
  'const template = "Vzorová smlouva o dílo podle vzorový dokument";',
  'const unrelated = ["AcmeClient", "Testing Company", "Jan Nováček"];',
  '// "Jane Doe" in a comment must not count.',
];
const SELF_TEST_PLACEHOLDER_PARTY_NAMES = `${PLACEHOLDER_PARTY_NAME_FIXTURE_LINES.join("\n")}\n`;
const SELF_TEST_PLACEHOLDER_PARTY_NAMES_JSON =
  '{ "parties": ["Example Ltd", "Novák & Partners"], "note": "lorem ipsum" }\n';
const PLACEHOLDER_PARTY_NAME_LOCALE_FIXTURE =
  "apps/web/src/__fixtures__/locales/cs.json";
// Acme, John Doe, Vzorová (firm), Jan Vzorový, Vzorová 1 (address), Test User,
// [COMPANY NAME] and Jana Nováková in the test file, then Example Ltd and
// lorem ipsum in the data fixture. The template title, lowercase adjective,
// longer identifiers, the comment and the locale catalog are excluded.
const EXPECTED_PLACEHOLDER_PARTY_NAMES = 10;
const EXPECTED_AD_HOC_RELATIVE_TIME_FORMATTING = 3;

const SHARED_API_HELPER_FIXTURE_LINES = [
  "await tx.insert(auditLogs).values(rows);",
  "await tx.insert(otherLogs).values(rows);",
  "const naive = sql`to_char(createdAt, 'YYYY-MM-DD\"T\"HH24:MI:SS.US')`;",
  'const canonical = sql`to_char(createdAt, \'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\')`;',
  [
    "const boundary = sql`(",
    "$",
    "{value}::timestamp AT TIME ZONE 'UTC')`;",
  ].join(""),
  "// tx.insert(auditLogs) must not count.",
  '// YYYY-MM-DD"T"HH24:MI:SS.US must not count.',
  "// value::timestamp AT TIME ZONE 'UTC' must not count.",
];
const SELF_TEST_SHARED_API_HELPERS = `${SHARED_API_HELPER_FIXTURE_LINES.join("\n")}\n`;

// One of each shape the implicit-root counter owns (the exhaustive cases live
// in scripts/root-connection-shapes.test.ts); the same content written to a
// door's path must count nothing.
const IMPLICIT_ROOT_CONNECTION_FIXTURE_LINES = [
  'import { rootDb } from "@/api/db/root";',
  'import { rootDb as owner } from "../db/root";',
  'import * as root from "@/api/db/root";',
  'import { rlsDb } from "@/api/db/root";',
  "export const load = async (db = rootDb) => db;",
  "export const pool = { db: rlsDb };",
  "export const read = ({ database = owner }) => database;",
  "export const pick = (db?: typeof owner) => db ?? root.rootDb;",
  "export const write = async (ok: boolean, fn: () => Promise<void>) =>",
  "  ok ? await rootDb.transaction(fn) : undefined;",
  "export const deps = { db: rootDb };",
  "export const store = createStore(rootDb);",
  "export const assign = (holder: { db?: unknown }) => {",
  "  holder.db = rootDb;",
  "};",
  "export const factory = () => createStore(owner);",
  "export const later = async () => await createStore(root.rootDb);",
  "export const explicit = async () => {",
  "  await notify([], rootDb);",
  "};",
  "export const shadowed = (rootDb: unknown) => ({ db: rootDb });",
  'const text = "db = rootDb";',
];
const SELF_TEST_IMPLICIT_ROOT_CONNECTION = `${IMPLICIT_ROOT_CONNECTION_FIXTURE_LINES.join("\n")}\n`;
// Expected: default, `rlsDb` dependency property, destructured default,
// namespace fallback, conditional, dependency property, module-level call,
// assignment, returned factory, awaited returned factory (10). The explicit
// argument in a statement, the shadowing parameter and the string are not
// shapes.
const EXPECTED_IMPLICIT_ROOT_CONNECTION_SHAPES = 10;

// The owner-handle allowlist: a value import from an eval, a type-only import
// from a handler (both in scope), and two files it must not list, a test and a
// module that takes only the shared transaction type.
const OWNER_HANDLE_RLS_FIXTURE = "apps/api/evals/owner-handle-rls.ts";
const OWNER_HANDLE_TYPE_FIXTURE = "apps/api/src/handlers/owner-handle-type.ts";
const OWNER_HANDLE_TEST_FIXTURE =
  "apps/api/src/lib/case-law/owner-handle.test.ts";
const OWNER_HANDLE_TRANSACTION_FIXTURE =
  "apps/api/src/lib/case-law/owner-handle-transaction.ts";
const OWNER_HANDLE_FIXTURES = [
  [OWNER_HANDLE_RLS_FIXTURE, 'import { rlsDb } from "@/api/db/root";\n'],
  [
    OWNER_HANDLE_TYPE_FIXTURE,
    'import type { rootDb } from "@/api/db/root";\n' +
      'export type Reader = Pick<typeof rootDb, "select">;\n',
  ],
  [OWNER_HANDLE_TEST_FIXTURE, 'import { rootDb } from "@/api/db/root";\n'],
  [
    OWNER_HANDLE_TRANSACTION_FIXTURE,
    'import type { Transaction } from "@/api/db/root";\n',
  ],
] as const;
// A worker host, whose dependency property is the design, not a leak.
const IMPLICIT_ROOT_CONNECTION_DOOR_FIXTURE =
  "apps/api/src/api-background-workers.ts";
const SELF_TEST_IMPLICIT_ROOT_CONNECTION_DOOR = [
  'import { rootDb } from "@/api/db/root";',
  'export const host = startWorkers("api", { db: rootDb });',
  "",
].join("\n");

const AUDIT_SKIP_FIXTURE_LINES = [
  "// audit: skip - scheduler bookkeeping, no user action",
  "const settled = true; // audit: skip - trailing directive counts",
  "/* audit: skip - block comment directive counts */",
  'const label = "audit: skip in a string must not count";',
  "const identity = <T>(value: T) => value;",
  "// audit: skip - directive after a generic arrow must count",
];
const SELF_TEST_AUDIT_SKIP_DIRECTIVES = `${AUDIT_SKIP_FIXTURE_LINES.join("\n")}\n`;
// The final directive catches TSX parsing swallowing a .ts generic arrow.
const EXPECTED_AUDIT_SKIP_DIRECTIVES = 4;
const EXPECTED_INLINE_TIMESTAMP_CURSOR_SQL = 2;

// Counted: the owner database and an owner transaction cast to production
// handle types, by call and by `as`. Not counted: the row-security database
// the production factories wrap, a stub object, and a test-only type.
const SELF_TEST_TEST_DATABASE_HANDLE_CASTS = [
  'import { getRlsFixture } from "@/api/tests/security/rls-fixture";',
  "const { testDb } = await getRlsFixture();",
  "await finalize({ tx: asTestRaw<Transaction>(testDb) });",
  "await testDb.transaction(async (tx) => await upsert(asTestRaw<Transaction>(tx)));",
  "const scopedDb = testDb as unknown as ScopedDb;",
  "const database = asTestRaw<RlsDatabase<Transaction>>(testDb);",
  "const stub = asTestRaw<Transaction>({ select: () => [] });",
  "const raw = asTestRaw<TestDatabase>(testDb);",
  "",
].join("\n");
const EXPECTED_TEST_DATABASE_HANDLE_CASTS = 3;

// Counted: scaling comparisons without a complete absolute budget.
// Not counted: comparisons with explicit maxStatements + maxTransactionRoundTrips
// or a delegated budget reference.
const SELF_TEST_UNBOUNDED_SCALING_ASSERTIONS = [
  'import { readScalingViolations, writeScalingViolations } from "@/api/tests/read-scaling/measurement";',
  "readScalingViolations({ small, large });",
  "writeScalingViolations({ small, large, budget: { maxStatements: 4 } });",
  "readScalingViolations(measurements);",
  "readScalingViolations({ small, large, budget: { maxStatements: 4, maxTransactionRoundTrips: 1 } });",
  "writeScalingViolations({ small, large, budget: scenario.budget });",
  "readScalingViolations({ small, large, budget });",
  "",
].join("\n");
const EXPECTED_UNBOUNDED_SCALING_ASSERTIONS = 3;

const DIRECT_ERROR_FIXTURE_LINES = [
  "stellaToast.add({ title: error instanceof Error ? error.message : fallback });",
  "stellaToast.add({ title: error.message ?? fallback });",
  "stellaToast.add({ title: result.error.message ?? fallback });",
  "if (APIError.is(error) &&",
  "    error.message) {",
  "}",
  "const internal = userErrorMessage(response.error, fallback);",
  'const literal = "error.message ?? fallback";',
  "// error instanceof Error ? error.message : fallback",
];
const SELF_TEST_DIRECT_ERROR = `${DIRECT_ERROR_FIXTURE_LINES.join("\n")}\n`;
// Expected: four direct user-facing-ish raw-message displays; helper use,
// string literal, and comment are excluded.
const EXPECTED_DIRECT_ERROR = 4;

const MODULE_COLLECTION_FIXTURE_LINES = [
  "const frozenSet = new Set([1, 2, 3]);",
  "export const exportedRegistry = new Map<string, number>();",
  "let mutableCounter = new Set<string>();",
  'const readonlyTyped: ReadonlySet<string> = new Set(["a"]);',
  "const readonlyMapTyped: ReadonlyMap<string, number> = new Map();",
  "const typed: Set<string> = new Set();",
  "const withArrowType: Map<string, () => void> = new Map();",
  "const multiline = new Map<",
  "  string,",
  "  number",
  ">();",
  "const weakOk = new WeakMap<object, number>();",
  "const weakSetOk = new WeakSet<object>();",
  "function useLocalCache() {",
  "  const indented = new Map<string, number>();",
  "  return indented;",
  "}",
  "// const commentedOut = new Map();",
];
const SELF_TEST_MODULE_COLLECTIONS = `${MODULE_COLLECTION_FIXTURE_LINES.join("\n")}\n`;
// Expected: frozenSet(1) + exportedRegistry(1) + mutableCounter(1) + typed(1)
// + withArrowType(1) + multiline(1, counted on its opening line even though
// `new Map<` spans to a later `>()`) = 6. The `ReadonlySet`/`ReadonlyMap`
// typed bindings, WeakMap/WeakSet, the indented (function-scoped)
// declaration, and the commented-out line are all excluded.
const EXPECTED_MODULE_COLLECTIONS = 6;

const LINT_SUPPRESSION_FIXTURE_LINES = [
  "// eslint-disable-next-line no-console -- reason one",
  "// oxlint-disable-next-line some-plugin/some-rule -- reason two",
  "/* eslint-disable no-console */",
  "// oxlint-disable",
  'const doc = "// eslint-disable-next-line fake"; // directive in a string must not count',
  "/* example: // eslint-disable-next-line fake */",
  "/* example across lines:",
  "// oxlint-disable-next-line fake",
  "*/",
  "// eslint disables discussed in prose (no hyphenated directive) must not count",
];
const SELF_TEST_LINT_SUPPRESSIONS = `${LINT_SUPPRESSION_FIXTURE_LINES.join("\n")}\n`;
// The residual budget takes only directives that name at least one rule and
// no tracked rule. From THIS fixture: both linters' -next-line forms and the
// block-comment form = 3. The bare `oxlint-disable` is excluded because it
// silences every tracked rule and is charged to each of their budgets
// instead; the string copy, the ordinary block-comment examples, and the
// prose comment are not directives at all.
const EXPECTED_LINT_SUPPRESSIONS_OWN_FILE = 3;
// Repo-wide residual: 3 here, 1 in the raw-use-effect fixture (its two
// no-raw-use-effect directives are tracked, its exhaustive-deps one is not),
// and 3 in the query-limit fixture (its no-console-only directives). Every
// directive naming a tracked rule is absent — that absence IS the partition.
const EXPECTED_LINT_SUPPRESSIONS_TOTAL = 7;

const REQUIRE_QUERY_LIMIT_SUPPRESSION_FIXTURE_LINES = [
  "// eslint-disable-next-line require-query-limit/require-query-limit -- fixed parent cardinality",
  "// oxlint-disable-next-line no-console, require-query-limit/require-query-limit -- reviewed",
  "// eslint-disable -- a bare disable applies to every rule",
  "// eslint-disable-next-line no-console -- another rule only",
  "// eslint-disable-next-line no-console -- require-query-limit/require-query-limit remains enabled",
  "/* eslint-disable",
  " no-console",
  "*/ /* eslint-disable-next-line require-query-limit/require-query-limit -- second directive on the close line */",
  "/* oxlint-disable",
  " require-query-limit/require-query-limit",
  "*/",
  "/* eslint-disable",
  "*/",
  "// require-query-limit/require-query-limit in prose is not a directive",
  'const doc = "// eslint-disable-next-line require-query-limit/require-query-limit";',
  String.raw`const commentLike = /\/\//u; // eslint-disable-next-line require-query-limit/require-query-limit -- regex literal precedes the real directive`,
];
const SELF_TEST_REQUIRE_QUERY_LIMIT_SUPPRESSIONS = `${REQUIRE_QUERY_LIMIT_SUPPRESSION_FIXTURE_LINES.join("\n")}\n`;
// The fixtures carry three bare directives (one in the general lint fixture,
// two here). A bare directive names no rule, so it silences every rule and is
// charged to every tracked rule's budget — that is what keeps a bare disable
// from being a free pass through the per-rule budgets.
const EXPECTED_BARE_FIXTURE_DIRECTIVES = 3;

// Directives naming each tracked rule explicitly, across all fixtures. Total
// over the tracked-rule union, so adding a rule to the table forces a decision
// here instead of silently defaulting to zero. Each rule's expected budget is
// this plus EXPECTED_BARE_FIXTURE_DIRECTIVES.
//
// require-query-limit: five here (the `-- reason` trailer on the fifth line
// proves the rule list stops at the trailer, and the targeted directive on a
// multiline block's close line proves scanning resumes after the first block)
// plus one in the operational-script fixture, which also proves the budgets
// reach beyond `apps/*/src`.
const EXPECTED_NAMED_FIXTURE_SUPPRESSIONS = {
  "citation-evidence-text-fence/citation-evidence-text-fence": 0,
  "no-body-ownership-ids/no-body-ownership-ids": 0,
  "no-unbranded-ownership-id-param/no-unbranded-ownership-id-param": 0,
  "require-search-scope/require-search-scope": 0,
  "require-safe-route-handlers/no-direct-handler-config": 0,
  "require-safe-route-handlers/require-safe-route-handlers": 0,
  "security-guards/no-raw-filename-write": 0,
  "security-guards/no-unsanitized-href": 0,
  "security-guards/no-unscoped-user-query": 0,
  "security-guards/require-secure-document-response": 0,
  "mcp-security/no-direct-oauth-client-join": 0,
  "mcp-security/redact-oauth-registration-response": 0,
  "auth-lifecycle/member-removal-revokes-artifacts": 0,
  "auth-lifecycle/no-direct-auth-artifact-delete": 0,
  "no-unowned-file-version-write/no-unowned-file-version-write": 0,
  "no-direct-audit-log-insert/no-direct-audit-log-insert": 0,
  "scanned-file-boundary/scanned-file-boundary": 0,
  "no-direct-buffer-cleanup-intent-delete/no-direct-buffer-cleanup-intent-delete": 0,
  "no-direct-ingestion-checkpoint-write/no-direct-ingestion-checkpoint-write": 0,
  "require-buffer-cleanup-intent-status/require-buffer-cleanup-intent-status": 0,
  "no-direct-clause-variant-insert/no-direct-clause-variant-insert": 0,
  "require-query-limit/require-query-limit": 6,
  "no-network-await-in-loop/no-network-await-in-loop": 0,
  "require-bounded-request-schema/require-bounded-request-schema": 0,
  "no-unbounded-response-body/no-unbounded-response-body": 0,
  "no-raw-use-effect/no-raw-use-effect": 2,
  "no-swallowed-rejection/no-swallowed-rejection": 0,
  "require-toast-error-capture/require-toast-error-capture": 0,
  "no-detached-void/no-detached-void": 0,
  "require-detached-label-shape/require-detached-label-shape": 0,
  "no-awaited-builder-union/no-awaited-builder-union": 0,
  "require-exhaustive-panic/require-exhaustive-panic": 0,
  "no-vacuous-throw-assertion/no-vacuous-throw-assertion": 0,
  "no-source-text-assertion/no-source-text-assertion": 0,
  "no-internal-module-mock/no-internal-module-mock": 0,
  "no-asserted-transaction/no-asserted-transaction": 0,
} as const satisfies Record<TrackedRule, number>;

const TS_SUPPRESSION_FIXTURE_LINES = [
  "// @ts-expect-error legacy upstream shape",
  "// @ts-ignore",
  "/* @ts-nocheck */",
  'const s = "// @ts-ignore inside a string"; // must not count',
  "// removing the last @ts-expect-error is the goal (mid-sentence mention must not count)",
];
const SELF_TEST_TS_SUPPRESSIONS = `${TS_SUPPRESSION_FIXTURE_LINES.join("\n")}\n`;
// Expected: the three directive lines; the string copy and the mid-sentence
// mention are excluded.
const EXPECTED_TS_SUPPRESSIONS = 3;

const DB_AWAIT_IN_LOOP_SUPPRESSION_FIXTURE_LINES = [
  "// db-await-in-loop: keyset page per iteration",
  "await rootDb.select().from(items); // db-await-in-loop: trailing form",
  "// db-await-in-loop-disable: ordered lock acquisition",
  "// db-await-in-loop-enable",
  "// db-await-in-loop without a colon is malformed, not a suppression",
  "// prose quoting `// db-await-in-loop: <reason>` is not a suppression",
  "/*",
  " * // db-await-in-loop: inside a block comment",
  " */",
  'const doc = "// db-await-in-loop: quoted in a string";',
  "const multiline = `",
  "// db-await-in-loop: inside a template literal",
  "`;",
  "const interpolated = `${",
  "  // db-await-in-loop: inside an interpolation, a real comment",
  "  await rootDb.$count(items)",
  "}`;",
];
const SELF_TEST_DB_AWAIT_IN_LOOP_SUPPRESSIONS = `${DB_AWAIT_IN_LOOP_SUPPRESSION_FIXTURE_LINES.join("\n")}\n`;
// The next-line, trailing, closed-block, and interpolation forms; not the
// closing `-enable`, the malformed directive, the prose mention, the block
// comment, or either quoted copy.
const EXPECTED_DB_AWAIT_IN_LOOP_SUPPRESSIONS = 4;

const DETACHED_PROMISE_FIXTURE_LINES = [
  "void saveDraft();",
  "const handler = () => void refreshData();",
  "void saveDraft().catch(reportError);",
  "void saveDraft().finally(markFinished);",
  "const button = <Button onClick={async () => saveDraft()} />;",
  "const form = <form onSubmit={async (event) => submit(event)} />;",
  "const sync = <Button onClick={() => saveDraft()} />;",
  'const doc = "void ignoredCall()";',
  "// void commentedOut();",
];
const SELF_TEST_DETACHED_PROMISES = `${DETACHED_PROMISE_FIXTURE_LINES.join("\n")}\n`;
// Expected: two void-detached calls, the `.finally(...)` chain (which can
// still reject), and two direct async JSX handlers. The terminal catch,
// synchronous JSX callback, string, and comment are excluded.
const EXPECTED_DETACHED_PROMISES = 5;

const CROSS_HANDLER_FIXTURE_LINES = [
  'import { origin } from "../skills/origin";',
  'import { local } from "./local-helper";',
  'import { schema } from "../pagination-limit-schema";',
  'import { db } from "../../db";',
  'const lazy = await import("../docx/extract-text");',
  'import { viaAlias } from "@/api/handlers/docx/extract-text";',
  'import { own } from "@/api/handlers/catalogue/local-helper";',
  'import { shared } from "@/api/lib/object";',
  'import { trailing } from "./other-local"; // import { c } from "../skills/in-a-trailing-comment";',
  '// import { c } from "../skills/commented";',
];
const SELF_TEST_CROSS_HANDLER = `${CROSS_HANDLER_FIXTURE_LINES.join("\n")}\n`;
// Expected (file lives in handlers/catalogue/): the ../skills/ static import,
// the ../docx/ dynamic import, and the @/api/-alias cross-import = 3.
// Same-domain (relative and alias forms), slice-root (a loose shared file
// directly under handlers/ resolves with an empty rest and is excluded on
// purpose), outside-handlers, trailing-comment, and comment-line imports
// don't count.
const EXPECTED_CROSS_HANDLER = 3;

const LIB_TO_HANDLER_FIXTURE_LINES = [
  'import { fileKey } from "../../handlers/files/utils";',
  'import { chat } from "@/api/handlers/chat/send-message";',
  'import { own } from "./own-helper";',
  'import { shared } from "@/api/lib/object";',
  'import { packageValue } from "@stll/shared";',
  '// import { ignored } from "@/api/handlers/entities/read";',
];
const SELF_TEST_LIB_TO_HANDLER = `${LIB_TO_HANDLER_FIXTURE_LINES.join("\n")}\n`;
const EXPECTED_LIB_TO_HANDLER = 2;

const CROSS_ROUTE_FIXTURE_LINES = [
  'import { w } from "@/routes/_protected.alpha/-components/widget";',
  'import { q } from "../_protected.alpha/-queries";',
  'import { own } from "./-components/own-widget";',
  'import { deep } from "@/routes/_protected.alpha/$id/-hooks/use-x";',
  'import { pub } from "@/routes/_protected.alpha/shared-public";',
  'import { Button } from "@coss/button";',
  '// import { c } from "@/routes/_protected.alpha/-components/commented";',
];
const SELF_TEST_CROSS_ROUTE = `${CROSS_ROUTE_FIXTURE_LINES.join("\n")}\n`;
// Expected (file lives in routes/_protected.beta/): alias cross-import,
// relative cross-import, and the nested `-hooks` under the other slice = 3.
// Own-slice private, other-slice non-private, package, and commented imports
// don't count.
const EXPECTED_CROSS_ROUTE_BETA = 3;

const CROSS_ROUTE_NESTED_FIXTURE_LINES = [
  'import { own } from "@/routes/_protected.alpha/-queries";',
  'import { other } from "@/routes/_protected.beta/-queries";',
];
const SELF_TEST_CROSS_ROUTE_NESTED = `${CROSS_ROUTE_NESTED_FIXTURE_LINES.join("\n")}\n`;
// Expected (file lives in routes/_protected.alpha/$id/, i.e. slice
// `_protected.alpha`): only the `_protected.beta` reach counts; the own-slice
// import from a NESTED dir proves attribution to the top-level route dir.
const EXPECTED_CROSS_ROUTE_NESTED = 1;

const CROSS_ROUTE_FILE_FIXTURE_LINES = [
  'import { own } from "@/routes/_protected.alpha/-queries";',
  'import { other } from "@/routes/_protected.beta/-queries";',
];
const SELF_TEST_CROSS_ROUTE_FILE = `${CROSS_ROUTE_FILE_FIXTURE_LINES.join("\n")}\n`;
// Expected (file IS the route file routes/_protected.alpha.tsx): its own
// dir's private import is same-slice after extension stripping; only the
// `_protected.beta` reach counts.
const EXPECTED_CROSS_ROUTE_FILE = 1;

const CROSS_ROUTE_CHROME_FIXTURE_LINES = [
  'import { q } from "@/routes/_protected.alpha/-queries";',
  'import { util } from "@/lib/utils";',
];
const SELF_TEST_CROSS_ROUTE_CHROME = `${CROSS_ROUTE_CHROME_FIXTURE_LINES.join("\n")}\n`;
// Expected (file lives OUTSIDE routes/, in components/): shared chrome
// reaching into any route-private path counts = 1.
const EXPECTED_CROSS_ROUTE_CHROME = 1;

const CROSS_FEATURE_FIXTURE_LINES = [
  'import { b } from "../beta/utils";',
  'import { own } from "./own-utils";',
  'import { shared } from "@/lib/utils";',
  'import { viaAlias } from "@/features/beta/other";',
];
const SELF_TEST_CROSS_FEATURE = `${CROSS_FEATURE_FIXTURE_LINES.join("\n")}\n`;
// Expected (file lives in features/alpha/): the relative and alias imports
// into features/beta = 2; own-feature and non-feature imports don't count.
const EXPECTED_CROSS_FEATURE = 2;

const SUPPRESSION_FIXTURE_LINES = [
  "// eslint-disable-next-line no-raw-use-effect/no-raw-use-effect -- reason one",
  "useEffect(() => {}, []);",
  "  // oxlint-disable-next-line no-raw-use-effect/no-raw-use-effect -- reason two",
  "useEffect(() => {}, []);",
  'const doc = "// eslint-disable-next-line no-raw-use-effect/no-raw-use-effect"; // directive in a string must not count',
  "// the no-raw-use-effect/no-raw-use-effect rule is discussed here without a disable directive",
  "// eslint-disable-next-line react-hooks/exhaustive-deps -- other-rule directive must not count",
];
const SELF_TEST_SUPPRESSIONS = `${SUPPRESSION_FIXTURE_LINES.join("\n")}\n`;

const WORKSPACE_ONLY_RLS_FIXTURE_LINES = [
  "export const counted = p.pgTable(",
  '  "counted",',
  "  {",
  '    organizationId: safeOrganizationId("organization_id").notNull(),',
  '    workspaceId: safeWorkspaceId("workspace_id").notNull(),',
  "  },",
  "  (table) => [...wsPolicies()],",
  ");",
  "export const alsoCounted = p.pgTable(",
  '  "also_counted",',
  "  {",
  '    organizationId: safeOrganizationId("organization_id").notNull(),',
  '    workspaceId: safeWorkspaceId("workspace_id").notNull(),',
  "  },",
  "  (table) => [...wsPolicies()],",
  ");",
  "export const noOrgColumn = p.pgTable(",
  '  "no_org_column",',
  '  { workspaceId: safeWorkspaceId("workspace_id").notNull() },',
  "  (table) => [...wsPolicies()],",
  ");",
  "export const alreadyPinned = p.pgTable(",
  '  "already_pinned",',
  "  {",
  '    organizationId: safeOrganizationId("organization_id").notNull(),',
  '    workspaceId: safeWorkspaceId("workspace_id").notNull(),',
  "  },",
  '  (table) => [...wsOrganizationPolicies("already_pinned")],',
  ");",
  "export const orgScoped = p.pgTable(",
  '  "org_scoped",',
  '  { organizationId: safeOrganizationId("organization_id").notNull() },',
  "  (table) => [...orgPolicies()],",
  ");",
  "export const jsonPayloadOnly = p.pgTable(",
  '  "json_payload_only",',
  "  {",
  '    workspaceId: safeWorkspaceId("workspace_id").notNull(),',
  "    payload: jsonb().$type<{ organizationId: string }>(),",
  "  },",
  "  (table) => [...wsPolicies()],",
  ");",
  "// export const commented = p.pgTable(",
  '//   "commented",',
  '//   { organizationId: safeOrganizationId("organization_id").notNull() },',
  "//   (table) => [...wsPolicies()],",
  "// );",
];
const SELF_TEST_WORKSPACE_ONLY_RLS = `${WORKSPACE_ONLY_RLS_FIXTURE_LINES.join("\n")}\n`;

const THROW_OUTSIDE_BOUNDARY_FIXTURE_LINES = [
  "const single = () => {",
  '  throw new Error("bad");',
  "};",
  "const multiLine = () => {",
  "  throw new CustomError(",
  '    "bad",',
  "    { cause },",
  "  );",
  "};",
  "const factoryThrow = () => {",
  "  throw factory(x);",
  "};",
  'const standaloneError = new Error("not caught");',
  "const identifierThrow = () => {",
  "  throw standaloneError;",
  "};",
  "const rethrow = () => {",
  "  try {",
  "    work();",
  "  } catch (error) {",
  "    throw error;",
  "  }",
  "};",
  "const capturedRethrow = () => {",
  "  try {",
  "    work();",
  "  } catch (error) {",
  "    return () => {",
  "      throw error;",
  "    };",
  "  }",
  "};",
  "const shadowedRethrow = () => {",
  "  try {",
  "    work();",
  "  } catch (error) {",
  "    {",
  '      const error = new Error("shadowed");',
  "      throw error;",
  "    }",
  "  }",
  "};",
  "const invariant = () => {",
  '  throw panic("impossible state");',
  "};",
  "const libraryThrows = () => {",
  "  redirect({",
  '    to: "/law",',
  "    throw: true,",
  "  });",
  "};",
  '// throw new Error("commented out") must not count',
];
const SELF_TEST_THROW_OUTSIDE_BOUNDARY = `${THROW_OUTSIDE_BOUNDARY_FIXTURE_LINES.join("\n")}\n`;
// The lexical ratchet counts `single`, `multiLine`, and `factoryThrow` (3).
// Identifier throws are excluded from this debt budget; Oxlint performs the
// precise scope-aware enforcement on changed files. `throw panic(...)`, the
// `throw:` object key, and the commented-out throw are also excluded.
const EXPECTED_THROW_OUTSIDE_BOUNDARY = 3;

const TRY_CATCH_OUTSIDE_BOUNDARY_FIXTURE_LINES = [
  "const withBinding = () => {",
  "  try {",
  "    doSomething();",
  "  } catch (error) {",
  "    handle(error);",
  "  }",
  "};",
  "const withoutBinding = () => {",
  "  try {",
  "    doSomethingElse();",
  "  } catch {",
  "    handleElse();",
  "  }",
  "};",
  "const wrapped = Result.tryPromise({",
  "  try: () => doAsync(),",
  "  catch: (cause) => cause,",
  "});",
  "const cleanupOnly = () => {",
  "  try {",
  "    prepare();",
  "  } finally {",
  "    release();",
  "  }",
  "};",
  "// } catch (ignored) { must not count",
];
const SELF_TEST_TRY_CATCH_OUTSIDE_BOUNDARY = `${TRY_CATCH_OUTSIDE_BOUNDARY_FIXTURE_LINES.join("\n")}\n`;
// Expected: the two clauses above plus the three catch fixtures in
// SELF_TEST_THROW_OUTSIDE_BOUNDARY = 5. The `catch:` object key inside
// `Result.tryPromise`, the `try`/`finally` with no `catch`, and the commented-
// out clause are excluded.
const EXPECTED_TRY_CATCH_OUTSIDE_BOUNDARY = 5;

// A boundary file (matches RESULT_BOUNDARY_GLOBS) carrying the same shapes:
// proves the exclude, not just the counters.
const RESULT_BOUNDARY_FILE_FIXTURE_LINES = [
  "export const handleRequest = async (req) => {",
  "  try {",
  '    throw new Error("boundary throws are allowed here");',
  "  } catch (error) {",
  "    return toErrorResponse(error);",
  "  }",
  "};",
];
const SELF_TEST_RESULT_BOUNDARY_FILE = `${RESULT_BOUNDARY_FILE_FIXTURE_LINES.join("\n")}\n`;

const SELF_TEST_INSTRUCTION_ENFORCEMENT_LEDGER = `${JSON.stringify(
  { reviewOnlyRules: 4, excludedSources: [], excludedSections: [] },
  null,
  2,
)}\n`;
const EXPECTED_REVIEW_ONLY_INSTRUCTION_RULES = 4;
// Expected: the two tables that declare organizationId AND spread wsPolicies().
// Excluded: the workspace-only table with no organizationId column, the table
// already on wsOrganizationPolicies, the org-only table, the table whose only
// `organizationId:` sits mid-line inside a JSONB payload type rather than
// opening a column declaration, and the fully commented-out declaration — the
// last one proving the comment strip runs before the scan.
const EXPECTED_WORKSPACE_ONLY_RLS = 2;

const AD_HOC_SUBJECT_GATE_FIXTURE_LINES = [
  'import { isRedistributable } from "@/api/lib/legal-search/corpus-source";',
  "export const read = async (row: Row) => {",
  "  if (!isRedistributable(row.descriptor)) {",
  "    return null;",
  "  }",
  "  return row;",
  "};",
];
const SELF_TEST_AD_HOC_SUBJECT_GATE = `${AD_HOC_SUBJECT_GATE_FIXTURE_LINES.join("\n")}\n`;
// Expected: one call from the decisions fixture and one from the provisions
// fixture, so both `include` globs are exercised rather than only the first.
// The gate module's own call is excluded, which is the exclusion's whole job:
// counting it would make the metric un-zeroable and the guard meaningless.
const EXPECTED_AD_HOC_SUBJECT_GATES = 2;

const INLINE_CLIPBOARD_FIXTURE_LINES = [
  "<button data-copy>Copy</button>",
  "<script>",
  '  import { copyToClipboard } from "@stll/clipboard";',
  '  const button = document.querySelector("[data-copy]");',
  "  button?.addEventListener('click', async () => {",
  "    await navigator.clipboard.writeText(button.dataset.copy);",
  "    await navigator.clipboard?.writeText(button.dataset.copy);",
  "    // Reading the clipboard is a different capability.",
  "    await navigator.clipboard.readText();",
  "    // The shape the owner leaves behind, which must not count.",
  "    await copyToClipboard(button.dataset.copy);",
  "  });",
  "</script>",
];
const SELF_TEST_INLINE_CLIPBOARD = `${INLINE_CLIPBOARD_FIXTURE_LINES.join("\n")}\n`;
// Expected: the plain call and the optional-chained one. `readText` is a
// sibling capability, the call through `@stll/clipboard` is the fixed shape,
// and the owner module itself is a `.ts` file the glob never reaches — the
// `clipboard-write` ownership row guards that one.
const EXPECTED_INLINE_CLIPBOARD_WRITES = 2;

// Repo-scope fixtures. These metrics compare files against each other, so the
// fixture is the layout, not one file's text: two apps holding the same path
// below src/lib, one exported name defined in three workspaces, and the direct
// children of the two lib buckets (including the ones that must not count).
const SELF_TEST_COPIED_HELPER = "const helper = 1;\n";
const API_SHARED_NAMES_FIXTURE_LINES = [
  "export const formatCitation = (value: string): string => value;",
  'export type CitationStyle = "bluebook";',
  "export const fmt = 1;",
];
const SELF_TEST_API_SHARED_NAMES = `${API_SHARED_NAMES_FIXTURE_LINES.join("\n")}\n`;
const WEB_MIRRORED_NAMES_FIXTURE_LINES = [
  "export const formatCitation = (value: string): string => value;",
  "export interface CitationStyle {",
  "  readonly name: string;",
  "}",
  "export default formatCitation;",
];
const SELF_TEST_WEB_MIRRORED_NAMES = `${WEB_MIRRORED_NAMES_FIXTURE_LINES.join("\n")}\n`;
const SELF_TEST_WEB_SECOND_DEFINITION =
  "export const formatCitation = (value: string): string => value;\n";
const SELF_TEST_PACKAGE_SHARED_NAMES =
  "export function formatCitation(value: string): string {\n  return value;\n}\n";
// The two `copied/duplicated-helper.ts` files, both sides counted. The
// same-basename pair in different directories (`alpha/types.ts` vs
// `beta/types.ts`), the unique `api-only-helper.ts`, and the `.test.ts` pair
// sharing a path are all excluded.
const EXPECTED_CROSS_APP_LIB_PATH_COPIES = 2;
// `formatCitation` in three workspaces (2 extra) + `CitationStyle` in two
// (1 extra) = 3. `fmt` is under the length floor, the default export carries
// no name, apps/web's second definition of `formatCitation` is the same
// workspace, and the generated package file is excluded outright, so none of
// them adds anything.
const EXPECTED_CROSS_WORKSPACE_DUPLICATE_EXPORT_NAMES = 3;
// apps/api/src/lib children: api-handlers.ts, result-catches.ts,
// result-throws.ts, ai-execution/, shared/ (from the earlier fixtures), plus alpha/, copied/,
// api-only-helper.ts, shared-names.ts and db/ (the corpus membership fixture). The two `.test.ts` files, the
// `.type-test.ts` file, __fixtures__/, tests/ and __tests__/ are excluded.
const EXPECTED_API_LIB_TOP_LEVEL_ENTRIES = 11;
// apps/web/src/lib children: index.tsx (from the earlier fixtures), plus
// beta/, copied/, mirrored-names.ts and second-definition.ts. The `.test.ts`
// companion is excluded.
const EXPECTED_WEB_LIB_TOP_LEVEL_ENTRIES = 5;

// Web component placement fixtures: path -> content. Counted: a component only
// one feature imports (from two files), one only a route slice imports (the
// route file and its `-components` child are one slice), a nested `.ts`
// module, and one a feature loads through a multi-line dynamic import. Not counted: a component two features
// import, one another component also imports, one only a test imports, and
// one nothing imports.
const WEB_COMPONENT_PLACEMENT_FIXTURES = {
  "apps/web/src/components/feature-owned.tsx":
    "export const FeatureOwned = 1;\n",
  "apps/web/src/components/route-owned.tsx": "export const RouteOwned = 1;\n",
  "apps/web/src/components/dir-owned/helper.ts": "export const DirOwned = 1;\n",
  "apps/web/src/components/two-features.tsx": "export const TwoFeatures = 1;\n",
  "apps/web/src/components/component-shared.tsx":
    'import { FeatureOwnedTwin } from "./feature-owned-twin";\nexport const ComponentShared = FeatureOwnedTwin;\n',
  "apps/web/src/components/feature-owned-twin.tsx":
    "export const FeatureOwnedTwin = 1;\n",
  "apps/web/src/components/test-only.tsx": "export const TestOnly = 1;\n",
  "apps/web/src/components/unimported.tsx": "export const Unimported = 1;\n",
  "apps/web/src/components/lazy-owned.tsx": "export const LazyOwned = 1;\n",
  "apps/web/src/features/placement-alpha/a.tsx":
    'import { FeatureOwned } from "@/components/feature-owned";\nimport { TwoFeatures } from "@/components/two-features";\nimport { FeatureOwnedTwin } from "@/components/feature-owned-twin";\n',
  "apps/web/src/features/placement-alpha/b.tsx":
    'import { FeatureOwned } from "../../components/feature-owned";\n',
  "apps/web/src/features/placement-alpha/a.test.tsx":
    'import { TestOnly } from "@/components/test-only";\n',
  "apps/web/src/features/placement-beta/lazy.tsx":
    'export const load = () =>\n  import(\n    "@/components/lazy-owned"\n  );\n',
  "apps/web/src/features/placement-beta/c.tsx":
    'import { TwoFeatures } from "@/components/two-features";\n',
  "apps/web/src/routes/placement.tsx":
    'import { RouteOwned } from "@/components/route-owned";\nimport { DirOwned } from "@/components/dir-owned/helper";\n',
  "apps/web/src/routes/placement/-components/panel.tsx":
    'import { RouteOwned } from "@/components/route-owned";\n',
} as const;
const EXPECTED_SLICE_OWNED_WEB_COMPONENTS = 4;

// Duplicate-token-block fixtures. Ten lines of seven tokens each: 70 tokens, so
// the shared run clears the 60-token window with room to spare. Two tokens per
// line are the line's own, so every window clears the distinct-token floor.
const CLONE_BLOCK_LINES = Array.from(
  { length: 10 },
  (_, index) =>
    `const step${String(index)} = compute(alpha${String(index)}, beta, gamma, delta);`,
);
const SELF_TEST_CLONE_BLOCK = `${CLONE_BLOCK_LINES.join("\n")}\n`;
// The same shape with a different vocabulary, so it shares no window with the
// block above: a long stretch of code is not by itself a copy.
const SELF_TEST_UNIQUE_BLOCK = `${Array.from(
  { length: 10 },
  (_, index) =>
    `const only${String(index)} = derive(epsilon${String(index)}, zeta, eta, theta);`,
).join("\n")}\n`;
// The shared block as the CONTENTS of a template literal. Blanking runs before
// tokenising, so nothing here is a token and the file cannot match anything.
const SELF_TEST_CLONE_IN_LITERAL = `const sql = \`\n${SELF_TEST_CLONE_BLOCK}\`;\n`;
// Adversarial pair: `contributorLastActivityMs` and `inspectedManifest` have
// the same 32-bit token hash, which both rolling hashes are built from, so
// these two blocks agree on BOTH hashes at every window while reading
// differently. Only the sequence check separates them.
const collidingBlock = (identifier: string) =>
  `${Array.from(
    { length: 10 },
    (_, index) =>
      `const near${String(index)} = collide(${identifier}, iota${String(index)}, kappa);`,
  ).join("\n")}\n`;
const SELF_TEST_CLONE_HASH_COLLISION_LEFT = collidingBlock(
  "contributorLastActivityMs",
);
const SELF_TEST_CLONE_HASH_COLLISION_RIGHT =
  collidingBlock("inspectedManifest");
// Rows of one record literal, as a seed file or a data table writes them: once
// their values are blanked, every window repeats the same three keys.
const SELF_TEST_CLONE_DATA_TABLE = `export const ROWS = [\n${Array.from(
  { length: 30 },
  (_, index) =>
    `  { name: "row ${String(index)}", reference: "${String(index)}", clientLabel: "c" },`,
).join("\n")}\n];\n`;
// One block in each of the two files that share it. The unique block, the
// literal-only copy, the test-file copy, the hash-colliding pair and the two
// data tables all add nothing.
const EXPECTED_DUPLICATE_TOKEN_BLOCKS = 2;

const FAILURE_SINK_FIXTURE_LINES = [
  "import {",
  "  captureError as captureTelemetryError,",
  "  captureRequestError,",
  '} from "@/api/lib/analytics/capture";',
  'import { errorSystemFields, errorTag } from "@/api/lib/errors/utils";',
  'import { documentProcessingFailureFields } from "@/api/lib/document-processing-failure-fields";',
  'import { failureSink } from "@/api/lib/observability/failure";',
  'import { logger } from "@/api/lib/observability/logger";',
  'import { observeFailure } from "@/api/lib/observability/observe-failure";',
  "const { warn: warnLog } = logger;",
  "const pinned = failureSink({",
  '  event: "pinned.failed",',
  '  expected: [{ match: { code: "ENOENT" }, reason: "optional_file_absent" }],',
  '  legacy: { severity: "ERROR", capture: true },',
  "});",
  'const quiet = failureSink({ event: "quiet.failed", expected: [] });',
  "export const sinks = async (error: unknown, request: Request) => {",
  // An aliased import is still the capture.
  "  captureTelemetryError(error);",
  "  captureRequestError(error, { request });",
  "  telemetry.captureRequestError(error, { request });",
  // The attribute object held in a local.
  '  const attributes = { "error.type": errorTag(error), phase: "x" };',
  '  logger.error("worker.failed", attributes);',
  // A spread helper, a literal error key, and the request record.
  '  logger.warn("worker.retry", { ...errorSystemFields(error) });',
  // A wrapper composing the helpers is the helpers.
  '  logger.warn("document.failed", documentProcessingFailureFields(error));',
  '  logger.error("worker.failed", { "error.code": "X" });',
  '  logger.request({ message: "request.failed", errorType: errorTag(error) });',
  // Computed and destructured logger access.
  '  logger["warn"]("computed", { "error.type": "x" });',
  '  warnLog("destructured", { "error.type": "x" });',
  // Direct process-stream writes.
  '  await Bun.write(Bun.stderr, "failed\\n");',
  '  await Bun.write(Bun.stdout, "failed\\n");',
  // Not direct sinks: no error fields, the owner, a file write, INFO, the
  // analytics seams.
  '  logger.error("worker.failed", { phase: "x" });',
  "  observeFailure(error, { sink: quiet });",
  "  observeFailure(error, { sink: pinned });",
  '  await Bun.write("file.log", "x");',
  '  logger.info("worker.done", { "error.type": "x" });',
  "  callbacks.captureError(error);",
  '  aiAnalytics.captureError(error, { kind: "unknown" });',
  "};",
];
const SELF_TEST_FAILURE_SINKS = `${FAILURE_SINK_FIXTURE_LINES.join("\n")}\n`;
const SELF_TEST_RUNNER_FAILURE_SINKS = [
  "const logError = (message: string): void => {",
  "  Bun.write(Bun.stderr, message);",
  "};",
  'logError("[daemon] failed");',
  'logError("[daemon] retrying");',
  "",
].join("\n");
const EXPECTED_DIRECT_FAILURE_SINKS = 15;
const EXPECTED_ANALYTICS_CALLBACK_SEAMS = 2;
const EXPECTED_FAILURE_SINK_EXPECTATIONS = 1;
const EXPECTED_FAILURE_LEGACY_OUTPUT_PINS = 1;

const failureSinkSelfTestFailures = (snapshot: Baseline): string[] => {
  const failures: string[] = [];
  for (const [id, expected] of [
    ["direct-failure-sinks", EXPECTED_DIRECT_FAILURE_SINKS],
    ["ai-analytics-callback-seams", EXPECTED_ANALYTICS_CALLBACK_SEAMS],
    ["failure-sink-expectations", EXPECTED_FAILURE_SINK_EXPECTATIONS],
    ["failure-legacy-output-pins", EXPECTED_FAILURE_LEGACY_OUTPUT_PINS],
  ] as const) {
    const metric = requireSnapshot(snapshot, id);
    if (metric.count !== expected) {
      failures.push(`${id} counted ${metric.count}, expected ${expected}`);
    }
  }
  const direct = requireSnapshot(snapshot, "direct-failure-sinks");
  if (direct.files["apps/legal-atlas-runner/src/runner-log.ts"] !== 3) {
    failures.push(
      "direct-failure-sinks did not count the runner's stderr writer",
    );
  }
  if ("apps/api/src/failure-sinks.test.ts" in direct.files) {
    failures.push("direct-failure-sinks scanned a test file");
  }

  // A file rising while another falls by as much keeps the total level: a
  // per-file metric still fails, a total-gated one does not.
  const baseline = { count: 2, files: { "a.ts": 1, "b.ts": 1 } };
  const moved = { count: 2, files: { "a.ts": 2 } };
  if (
    diffMetric("direct-failure-sinks", moved, baseline, { perFile: true })
      .status !== "regressed"
  ) {
    failures.push("a per-file metric let one file fund another");
  }
  if (diffMetric("as-casts", moved, baseline).status !== "ok") {
    failures.push("a total-gated metric failed on a level total");
  }
  if (!PER_FILE_METRIC_IDS.has("direct-failure-sinks")) {
    failures.push("direct-failure-sinks is not gated per file");
  }
  // A new database-await directive in one file cannot hide behind a removal in
  // another: the metric's own registered gate must reject the transfer.
  const dbAwaitDirectives = RATCHET_METRICS.find(
    ({ id }) => id === "no-db-await-in-loop-suppressions",
  );
  if (
    dbAwaitDirectives?.scope !== "file" ||
    diffMetric(dbAwaitDirectives.id, moved, baseline, {
      perFile: dbAwaitDirectives.perFile,
    }).status !== "regressed"
  ) {
    failures.push(
      "no-db-await-in-loop-suppressions let one file's removal fund another's new directive",
    );
  }
  return failures;
};

const ownerHandleAllowlistSelfTestFailures = (snapshot: Baseline): string[] => {
  const failures: string[] = [];
  const id = "direct-root-connection-imports";
  const typeId = "root-connection-type-imports";
  const imports = requireSnapshot(snapshot, id);
  const types = requireSnapshot(snapshot, typeId);
  for (const [metric, file, expected] of [
    [id, OWNER_HANDLE_RLS_FIXTURE, 1],
    [id, OWNER_HANDLE_TYPE_FIXTURE, undefined],
    [id, OWNER_HANDLE_TEST_FIXTURE, undefined],
    [id, OWNER_HANDLE_TRANSACTION_FIXTURE, undefined],
    [typeId, OWNER_HANDLE_RLS_FIXTURE, undefined],
    [typeId, OWNER_HANDLE_TYPE_FIXTURE, 1],
    [typeId, OWNER_HANDLE_TEST_FIXTURE, undefined],
    [typeId, OWNER_HANDLE_TRANSACTION_FIXTURE, undefined],
  ] as const) {
    const counted = (metric === id ? imports : types).files[file];
    if (counted !== expected) {
      failures.push(
        `${metric} counted ${String(counted)} in ${file}, expected ${String(expected)}`,
      );
    }
  }

  for (const metricId of [id, typeId, "implicit-root-connection-shapes"]) {
    const metric = RATCHET_METRICS.find((entry) => entry.id === metricId);
    if (metric?.scope !== "file" || metric.allowlist === undefined) {
      failures.push(`${metricId} is not a per-file allowlist`);
    }
  }
  const registered = RATCHET_METRICS.find((entry) => entry.id === id);
  if (registered === undefined) {
    return [...failures, `${id} is not registered`];
  }
  const gate = metricGate(registered);
  const snap = (files: Record<string, number>): MetricSnapshot => ({
    count: Object.values(files).reduce((total, count) => total + count, 0),
    files,
  });
  const listed = "apps/api/src/lib/listed.ts";
  const other = "apps/api/src/lib/other.ts";
  const added = "apps/api/src/lib/added.ts";

  // A new file naming `rlsDb` fails, and the report names it.
  const rls = diffMetric(
    id,
    snap({ [listed]: 1, [OWNER_HANDLE_RLS_FIXTURE]: 1 }),
    snap({ [listed]: 1 }),
    gate,
  );
  if (
    rls.status !== "regressed" ||
    rls.regressedFiles.at(0)?.file !== OWNER_HANDLE_RLS_FIXTURE
  ) {
    failures.push(`${id} let a new file import rlsDb`);
  }
  // A new `rootDb` file fails even when another file dropped its import in
  // the same change, so the total stays level.
  if (
    diffMetric(
      id,
      snap({ [listed]: 1, [added]: 1 }),
      snap({ [listed]: 1, [other]: 1 }),
      gate,
    ).status !== "regressed"
  ) {
    failures.push(`${id} let one file's removal fund another file's import`);
  }
  // A listed file naming one more handle fails.
  if (
    diffMetric(id, snap({ [listed]: 2 }), snap({ [listed]: 1 }), gate)
      .status !== "regressed"
  ) {
    failures.push(`${id} let a listed file add a second handle`);
  }
  // A type-only import is counted in its own allowlist, so it needs an entry
  // like any other.
  const typeMetric = RATCHET_METRICS.find((entry) => entry.id === typeId);
  const withoutType = Object.fromEntries(
    Object.entries(types.files).filter(
      ([file]) => file !== OWNER_HANDLE_TYPE_FIXTURE,
    ),
  );
  if (
    typeMetric === undefined ||
    diffMetric(typeId, types, snap(withoutType), metricGate(typeMetric))
      .status !== "regressed"
  ) {
    failures.push(`${typeId} let a new type-only import through`);
  }
  // A module listed only for its type-only import that turns it into a value
  // import rises in the runtime allowlist: the type's allowance does not
  // cover runtime access.
  const escalated = OWNER_HANDLE_TYPE_FIXTURE;
  const valueAfter = countRootConnectionImports(
    'import { rootDb } from "@/api/db/root";\n',
    escalated,
  );
  if (
    diffMetric(
      id,
      snap({ ...imports.files, [escalated]: valueAfter }),
      imports,
      gate,
    ).status !== "regressed"
  ) {
    failures.push(`${id} let a type-only import become a value import`);
  }
  // Removing a use fails until the baseline shrinks with it; the rewritten
  // baseline, which is the current snapshot, then passes and lists no file
  // the tree no longer uses.
  const removed = diffMetric(
    id,
    snap({ [listed]: 1 }),
    snap({ [listed]: 1, [other]: 1 }),
    gate,
  );
  if (removed.status !== "stale" || removed.staleFiles.at(0)?.file !== other) {
    failures.push(`${id} kept an allowance after its use was removed`);
  }
  const shrunk = snap({ [listed]: 1 });
  if (diffMetric(id, shrunk, shrunk, gate).status !== "ok") {
    failures.push(`${id} failed a baseline that matches the tree`);
  }
  // A metric that is not an allowlist still passes when it falls.
  if (
    diffMetric(
      "as-casts",
      snap({ [listed]: 1 }),
      snap({ [listed]: 1, [other]: 1 }),
    ).status !== "dropped"
  ) {
    failures.push("a metric that is not an allowlist failed when it fell");
  }
  return failures;
};

const writeFixture = (root: string, rel: string, content: string): void => {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
};

// The two better-result convention counters share one shape of check: the
// fixture count matches, and the boundary fixture file stays out of the
// per-file map.
const resultConventionSelfTestFailures = (snapshot: Baseline): string[] => {
  const failures: string[] = [];
  const checks = [
    { expected: EXPECTED_THROW_OUTSIDE_BOUNDARY, id: "throw-outside-boundary" },
    {
      expected: EXPECTED_TRY_CATCH_OUTSIDE_BOUNDARY,
      id: "try-catch-outside-boundary",
    },
  ] as const;
  for (const { expected, id } of checks) {
    const metric = requireSnapshot(snapshot, id);
    if (metric.count !== expected) {
      failures.push(`${id} counted ${metric.count}, expected ${expected}`);
    }
    if ("apps/api/src/lib/api-handlers.ts" in metric.files) {
      failures.push(`${id} did not exclude a RESULT_BOUNDARY_GLOBS file`);
    }
  }
  return failures;
};

// The landing clipboard budget is defined by what it does NOT reach: the
// `.astro` glob is the whole point, so the owner module's own call must stay
// out of the count the metric exists to hold at zero.
const inlineClipboardSelfTestFailures = (snapshot: Baseline): string[] => {
  const failures: string[] = [];
  const metric = requireSnapshot(snapshot, "landing-inline-clipboard-writes");
  if (metric.count !== EXPECTED_INLINE_CLIPBOARD_WRITES) {
    failures.push(
      `landing-inline-clipboard-writes counted ${metric.count}, expected ${EXPECTED_INLINE_CLIPBOARD_WRITES}`,
    );
  }
  if ("packages/clipboard/src/index.ts" in metric.files) {
    failures.push(
      "landing-inline-clipboard-writes did not exclude the owner package",
    );
  }
  return failures;
};

// Two listed capabilities; the comment line and the neighbouring array are
// not entries.
const SELF_TEST_UNCLASSIFIED_REALTIME_WRITE_CAPABILITIES = `
const OTHER_LIST: readonly string[] = ["not.counted"];
const UNCLASSIFIED_WRITE_CAPABILITIES: readonly string[] = [
  // grouped by domain
  "clauses.create",
  "clauses.delete",
];
`;
const EXPECTED_UNCLASSIFIED_REALTIME_WRITE_CAPABILITIES = 2;

const unclassifiedRealtimeWriteCapabilitiesSelfTestFailures = (
  snapshot: Baseline,
): string[] => {
  const failures: string[] = [];
  const metric = requireSnapshot(
    snapshot,
    "unclassified-realtime-write-capabilities",
  );
  if (metric.count !== EXPECTED_UNCLASSIFIED_REALTIME_WRITE_CAPABILITIES) {
    failures.push(
      `unclassified-realtime-write-capabilities counted ${metric.count}, expected ${EXPECTED_UNCLASSIFIED_REALTIME_WRITE_CAPABILITIES}`,
    );
  }
  const withoutList = "export {};\n";
  if (
    countUnclassifiedRealtimeWriteCapabilities(withoutList, {
      file: UNCLASSIFIED_REALTIME_WRITE_CAPABILITIES_FILE,
      role: "base",
    }) !== 0
  ) {
    failures.push(
      "unclassified-realtime-write-capabilities did not read a base without the list as 0",
    );
  }
  const renamed = Result.try(() =>
    countUnclassifiedRealtimeWriteCapabilities(withoutList, {
      file: UNCLASSIFIED_REALTIME_WRITE_CAPABILITIES_FILE,
      role: "head",
    }),
  );
  if (renamed.isOk()) {
    failures.push(
      "unclassified-realtime-write-capabilities read a head without the list as a count",
    );
  }
  return failures;
};

const legacyPaintSelfTestFailures = (snapshot: Baseline): string[] => {
  const metric = requireSnapshot(snapshot, "legacy-paint-transitions");
  if ("apps/web/dist/generated.css" in metric.files) {
    return ["legacy-paint-transitions scanned generated build output"];
  }
  return [];
};

// Both cast metrics share one counter; each is checked against its own
// fixture and its own test-file exclusion.
const asCastSelfTestFailures = (snapshot: Baseline): string[] => {
  const failures: string[] = [];
  const asMetric = requireSnapshot(snapshot, "as-casts");
  if (asMetric.count !== EXPECTED_AS_CASTS) {
    failures.push(
      `as-casts counted ${asMetric.count}, expected ${EXPECTED_AS_CASTS}`,
    );
  }
  if ("apps/api/src/casts.test.ts" in asMetric.files) {
    failures.push("as-casts did not exclude a .test.ts file");
  }
  if ("apps/web/src/types.gen.ts" in asMetric.files) {
    failures.push("as-casts did not exclude a .gen.ts file");
  }

  const packageAsMetric = requireSnapshot(snapshot, "package-as-casts");
  if (packageAsMetric.count !== EXPECTED_PACKAGE_AS_CASTS) {
    failures.push(
      `package-as-casts counted ${packageAsMetric.count}, expected ${EXPECTED_PACKAGE_AS_CASTS} (files: ${Object.keys(packageAsMetric.files).join(", ")})`,
    );
  }
  if ("packages/cast-fixture/src/casts.test.ts" in packageAsMetric.files) {
    failures.push("package-as-casts did not exclude a .test.ts file");
  }
  return failures;
};

const LENIENT_TEXT_DECODER_EXCLUDED_FIXTURES = [
  "apps/api/src/lenient-text-decoders.test.ts",
  "apps/api/src/lenient-text-decoders.gen.ts",
  "apps/api/src/scripts/lenient-text-decoders.ts",
  "packages/mojibake/src/lenient-text-decoders.ts",
] as const;

const lenientTextDecoderSelfTestFailures = (snapshot: Baseline): string[] => {
  const failures: string[] = [];
  const id = "lenient-text-decoders";
  const file = "apps/api/src/lenient-text-decoders.ts";
  const metric = RATCHET_METRICS.find((entry) => entry.id === id);
  const measured = requireSnapshot(snapshot, id);
  if (metric?.scope !== "file") {
    return [`${id} is not registered as a file metric`];
  }
  if (metric.growth !== "shrink-only" || metric.perFile !== true) {
    failures.push(`${id} is not per-file shrink-only`);
  }
  if (measured.count !== EXPECTED_LENIENT_TEXT_DECODERS) {
    failures.push(
      `${id} counted ${measured.count}, expected ${EXPECTED_LENIENT_TEXT_DECODERS}`,
    );
  }
  for (const excluded of LENIENT_TEXT_DECODER_EXCLUDED_FIXTURES) {
    if (excluded in measured.files) {
      failures.push(`${id} counted excluded source ${excluded}`);
    }
  }
  const after = metric.count(
    `${SELF_TEST_LENIENT_TEXT_DECODERS}\nnew TextDecoder().decode(upload);`,
    { file, role: "head" },
  );
  const change = diffMetric(
    id,
    { count: after, files: { [file]: after } },
    {
      count: EXPECTED_LENIENT_TEXT_DECODERS,
      files: { [file]: EXPECTED_LENIENT_TEXT_DECODERS },
    },
    metricGate(metric),
  );
  if (
    after !== EXPECTED_LENIENT_TEXT_DECODERS + 1 ||
    change.status !== "regressed"
  ) {
    failures.push(`${id} did not reject a newly added lenient TextDecoder`);
  }
  return failures;
};

const rawNumericCoercionSelfTestFailures = (snapshot: Baseline): string[] => {
  const failures: string[] = [];
  const id = "raw-numeric-coercions";
  const metric = RATCHET_METRICS.find((entry) => entry.id === id);
  const measured = requireSnapshot(snapshot, id);
  if (metric?.scope !== "file") {
    return [`${id} is not registered as a file metric`];
  }
  if (metric.growth !== "shrink-only" || metric.perFile !== true) {
    failures.push(`${id} is not per-file shrink-only`);
  }
  if (measured.count !== EXPECTED_RAW_NUMERIC_COERCIONS) {
    failures.push(
      `${id} counted ${measured.count}, expected ${EXPECTED_RAW_NUMERIC_COERCIONS}`,
    );
  }
  for (const file of [
    "apps/web/src/raw-numeric-coercions.test.ts",
    "apps/web/src/raw-numeric-coercions.gen.ts",
    "apps/web/src/scripts/raw-numeric-coercions.ts",
    "packages/example/src/evals/raw-numeric-coercions.ts",
    "packages/agent-input/src/numeric-token.ts",
  ]) {
    if (file in measured.files) {
      failures.push(`${id} counted excluded source ${file}`);
    }
  }
  const newCall = "Number(variable)";
  const after = metric.count(`${SELF_TEST_RAW_NUMERIC_COERCIONS}\n${newCall}`, {
    file: "apps/web/src/raw-numeric-coercions.ts",
    role: "head",
  });
  const change = diffMetric(
    id,
    {
      count: after,
      files: { "apps/web/src/raw-numeric-coercions.ts": after },
    },
    {
      count: EXPECTED_RAW_NUMERIC_COERCIONS,
      files: {
        "apps/web/src/raw-numeric-coercions.ts": EXPECTED_RAW_NUMERIC_COERCIONS,
      },
    },
    metricGate(metric),
  );
  if (
    after !== EXPECTED_RAW_NUMERIC_COERCIONS + 1 ||
    change.status !== "regressed"
  ) {
    failures.push(`${id} did not reject a newly added Number(variable) call`);
  }
  return failures;
};

const ledgerSelfTestFailures = (snapshot: Baseline): string[] => {
  const failures: string[] = [];
  for (const { id, expected } of [
    {
      id: "review-only-instruction-rules",
      expected: EXPECTED_REVIEW_ONLY_INSTRUCTION_RULES,
    },
    {
      id: "outbound-indirect-access-exceptions",
      expected: 1,
    },
  ]) {
    const metric = requireSnapshot(snapshot, id);
    if (metric.count !== expected) {
      failures.push(`${id} counted ${metric.count}, expected ${expected}`);
    }
  }
  return failures;
};

// The repo-scope metrics assert on a layout rather than one file's text, so
// each check names the count it expects plus the files that must and must not
// appear in its per-file breakdown.
const repoScopeSelfTestFailures = (snapshot: Baseline): string[] => {
  const failures: string[] = [];
  const repoScopeChecks = [
    {
      id: "cross-app-lib-path-copies",
      expected: EXPECTED_CROSS_APP_LIB_PATH_COPIES,
      present: [
        "apps/api/src/lib/copied/duplicated-helper.ts",
        "apps/web/src/lib/copied/duplicated-helper.ts",
      ],
      absent: [
        "apps/api/src/lib/alpha/types.ts",
        "apps/web/src/lib/beta/types.ts",
        "apps/api/src/lib/api-only-helper.ts",
        "apps/web/src/lib/duplicated-helper.test.ts",
      ],
    },
    {
      id: "cross-workspace-duplicate-export-names",
      expected: EXPECTED_CROSS_WORKSPACE_DUPLICATE_EXPORT_NAMES,
      // apps/api owns both names, so the extras land on the other two
      // workspaces: two on apps/web's first defining file, one on the
      // package.
      present: [
        "apps/web/src/lib/mirrored-names.ts",
        "packages/example-package/src/index.ts",
      ],
      absent: [
        "apps/api/src/lib/shared-names.ts",
        "apps/web/src/lib/second-definition.ts",
        "packages/generated-package/src/generated/transport.ts",
      ],
    },
    {
      id: "duplicate-token-blocks",
      expected: EXPECTED_DUPLICATE_TOKEN_BLOCKS,
      present: ["apps/api/src/clone-origin.ts", "apps/web/src/clone-copy.ts"],
      absent: [
        "apps/api/src/clone-unique.ts",
        "apps/api/src/clone-in-literal.ts",
        "apps/api/src/clone-copy.test.ts",
        "apps/api/src/clone-collision-left.ts",
        "apps/web/src/clone-collision-right.ts",
        "apps/api/src/clone-table-origin.ts",
        "apps/web/src/clone-table-copy.ts",
      ],
    },
    {
      id: "api-lib-top-level-entries",
      expected: EXPECTED_API_LIB_TOP_LEVEL_ENTRIES,
      present: ["apps/api/src/lib/copied", "apps/api/src/lib/shared-names.ts"],
      absent: [
        "apps/api/src/lib/lib-entry.test.ts",
        "apps/api/src/lib/lib-entry.type-test.ts",
        "apps/api/src/lib/__fixtures__",
        "apps/api/src/lib/tests",
        "apps/api/src/lib/__tests__",
      ],
    },
    {
      id: "slice-owned-web-components",
      expected: EXPECTED_SLICE_OWNED_WEB_COMPONENTS,
      present: [
        "apps/web/src/components/feature-owned.tsx",
        "apps/web/src/components/route-owned.tsx",
        "apps/web/src/components/dir-owned/helper.ts",
        "apps/web/src/components/lazy-owned.tsx",
      ],
      absent: [
        "apps/web/src/components/two-features.tsx",
        "apps/web/src/components/feature-owned-twin.tsx",
        "apps/web/src/components/test-only.tsx",
        "apps/web/src/components/unimported.tsx",
      ],
    },
    {
      id: "web-lib-top-level-entries",
      expected: EXPECTED_WEB_LIB_TOP_LEVEL_ENTRIES,
      present: ["apps/web/src/lib/mirrored-names.ts"],
      absent: ["apps/web/src/lib/duplicated-helper.test.ts"],
    },
  ] as const;
  for (const { id, expected, present, absent } of repoScopeChecks) {
    const metric = requireSnapshot(snapshot, id);
    if (metric.count !== expected) {
      failures.push(
        `${id} counted ${metric.count}, expected ${expected} (files: ${Object.keys(metric.files).join(", ")})`,
      );
    }
    for (const file of present) {
      if (!(file in metric.files)) {
        failures.push(`${id} did not count ${file}`);
      }
    }
    for (const file of absent) {
      if (file in metric.files) {
        failures.push(`${id} counted ${file}, which it must exclude`);
      }
    }
  }
  const duplicateNames = requireSnapshot(
    snapshot,
    "cross-workspace-duplicate-export-names",
  );
  if (duplicateNames.files["apps/web/src/lib/mirrored-names.ts"] !== 2) {
    failures.push(
      "cross-workspace-duplicate-export-names did not charge both duplicated names to the web file that defines them",
    );
  }
  return failures;
};

const countText = (count: number | undefined) =>
  count === undefined ? "absent" : String(count);

const dependencyMetricSelfTestFailures = (root: string): string[] => {
  const failures: string[] = [];
  const dependencyFixtureRoot = path.join(root, "dependency-metrics");
  mkdirSync(path.join(dependencyFixtureRoot, "apps", "client"), {
    recursive: true,
  });
  mkdirSync(path.join(dependencyFixtureRoot, "packages", "shared"), {
    recursive: true,
  });
  writeFileSync(
    path.join(dependencyFixtureRoot, "package.json"),
    JSON.stringify({
      dependencies: { rootRuntime: "^1.0.0" },
      devDependencies: { rootTool: "^2.0.0", "@stll/local": "workspace:*" },
      optionalDependencies: { rootOptional: "^3.0.0" },
    }),
  );
  writeFileSync(
    path.join(dependencyFixtureRoot, "apps", "client", "package.json"),
    JSON.stringify({
      dependencies: {
        "@stll/published": "1.2.3",
        "@stll/local": "workspace:*",
      },
      devDependencies: { appTool: "^1.0.0" },
      peerDependencies: { appPeer: "^2.0.0" },
      optionalDependencies: { appOptional: "^3.0.0" },
    }),
  );
  writeFileSync(
    path.join(dependencyFixtureRoot, "packages", "shared", "package.json"),
    JSON.stringify({ name: "@stll/shared", dependencies: {} }),
  );
  writeFileSync(
    path.join(dependencyFixtureRoot, "bun.lock"),
    '{ packages: { "first@1.0.0": [], "@scope/second@2.0.0": [] }, workspaces: { "": {} } }',
  );
  const directDependencies = countDirectThirdPartyDeclarations(
    openSourceTree(dependencyFixtureRoot),
  );
  if (directDependencies.count !== 7) {
    failures.push(
      `direct-third-party-declarations counted ${directDependencies.count}, expected 7`,
    );
  }
  if (directDependencies.files["apps/client/package.json"] !== 4) {
    failures.push(
      "direct-third-party-declarations did not count every app dependency section or excluded a published @stll dependency",
    );
  }
  if (
    diffMetric(
      "direct-third-party-declarations",
      {
        count: 8,
        files: {
          "apps/client/package.json": 5,
          "package.json": 3,
        },
      },
      directDependencies,
    ).status !== "regressed"
  ) {
    failures.push(
      "direct-third-party-declarations did not flag declaration growth",
    );
  }
  const lockfileEntries = countLockfilePackageEntries(
    openSourceTree(dependencyFixtureRoot),
  );
  if (lockfileEntries.count !== 2 || lockfileEntries.files["bun.lock"] !== 2) {
    failures.push(
      `lockfile-package-entries counted ${lockfileEntries.count}, expected 2 resolution entries`,
    );
  }
  for (const metric of REPORT_ONLY_METRICS) {
    if (RATCHET_METRICS.some(({ id }) => id === metric.id)) {
      failures.push(`${metric.id} must not have a shrink-only budget`);
    }
  }
  writeFileSync(
    path.join(dependencyFixtureRoot, "bun.lock"),
    '{ packages: { "first@1.0.0": [], "second@2.0.0": [], "third@3.0.0": [] } }',
  );
  if (
    countLockfilePackageEntries(openSourceTree(dependencyFixtureRoot)).count !==
    3
  ) {
    failures.push("lockfile-package-entries did not report resolution growth");
  }
  return failures;
};

const schemaIntrospectionSelfTestFailures = (snapshot: Baseline): string[] => {
  const failures: string[] = [];
  const schemaIntrospectionMetric = requireSnapshot(
    snapshot,
    "schema-introspection-files",
  );
  if (
    schemaIntrospectionMetric.count !== 2 ||
    Object.keys(schemaIntrospectionMetric.files).length !== 2 ||
    schemaIntrospectionMetric.files["scripts/inventory-a.test.ts"] !== 1 ||
    schemaIntrospectionMetric.files["scripts/inventory-b.test.ts"] !== 1
  ) {
    failures.push(
      "schema-introspection-files did not measure exact path membership",
    );
  }

  return failures;
};

const unsignalledSkipSelfTestFailures = (): string[] => {
  const failures: string[] = [];
  const skipFixtures = [
    {
      name: "nullable computed value skipped",
      code: "for (const item of items) { const head = sentenceHeadPattern(item.text); if (head === null) { continue; } }",
      expected: 1,
    },
    {
      name: "empty text extraction fallback",
      code: 'function fixture() {\nreturn { kind: "windowed-text", text: asString(valueAtPath(payload, textPath)) ?? "", nextCursor: asString(fieldOf(payload, "nextCursor")) };\n}',
      expected: 1,
    },
    {
      name: "catch without signal",
      code: "try { read(); } catch {}",
      expected: 1,
    },
    {
      name: "catch with telemetry",
      code: "read().catch(cause => captureException(cause));",
      expected: 0,
    },
    {
      name: "catch with result",
      code: "function fixture() {\ntry { read(); } catch { return Result.err(cause); }\n}",
      expected: 0,
    },
  ];
  const skipMetric = RATCHET_METRICS.find(
    ({ id }) => id === "unsignalled-skip",
  );
  if (
    skipMetric?.scope !== "file" ||
    skipMetric.measurement === "role-sensitive"
  ) {
    failures.push("unsignalled-skip requires a file counter");
  } else {
    for (const fixture of skipFixtures) {
      const actual = skipMetric.count(fixture.code, {
        file: "apps/api/src/shapes.ts",
      });
      if (actual !== fixture.expected) {
        failures.push(
          `unsignalled-skip ${fixture.name}: counted ${actual}, expected ${fixture.expected}`,
        );
      }
    }
  }
  return failures;
};

// Every call form counts; a mention in a comment or a string does not.
const diffScopeGapSelfTestFailures = (): string[] =>
  [
    { code: 'const a = { x: gap("needs-base", "why") };', expected: 1 },
    { code: "const a = { x: gap(KIND, REASON) };", expected: 1 },
    {
      code: '// gap("needs-base", "why")\nconst s = \'gap("x")\';',
      expected: 0,
    },
  ].flatMap(({ code, expected }) => {
    const counted = countDiffScopeGaps(code, {
      file: "scripts/diff-scoped-steps.ts",
    });
    return counted === expected
      ? []
      : [
          `diff-scope-gaps counted ${counted}, expected ${expected}, for: ${code.replaceAll("\n", " ")}`,
        ];
  });

const projectionTieSelfTestFailures = (): string[] => {
  const failures: string[] = [];
  const projectionTieCases = [
    {
      code: "payload satisfies v.InferInput<typeof SEARCH_CASE_LAW_PROJECTION>;",
      expected: 1,
    },
    {
      code: "payload satisfies v.InferInput<\n typeof READ_STATUTE_PROJECTION\n>;",
      expected: 1,
    },
    {
      code: "payload satisfies v.InferInput<typeof INPUT_SCHEMA>;",
      expected: 0,
    },
    {
      code: "payload satisfies AssertNoExtraFields<typeof payload, v.InferInput<typeof READ_STATUTE_PROJECTION>>;",
      expected: 0,
    },
    {
      code: "projectionPayload(READ_STATUTE_PROJECTION, payload);",
      expected: 0,
    },
    {
      code: "// payload satisfies v.InferInput<typeof READ_STATUTE_PROJECTION>;",
      expected: 0,
    },
  ];
  for (const { code, expected } of projectionTieCases) {
    const counted = countWeakMcpProjectionTies(code, {
      file: "apps/api/src/mcp/tool.ts",
    });
    if (counted !== expected) {
      failures.push(
        `weak-mcp-projection-ties counted ${counted}, expected ${expected}, for: ${code}`,
      );
    }
  }

  return failures;
};

const runSelfTest = (): number => {
  const failures: string[] = [];
  pushEach(failures, unsignalledSkipSelfTestFailures());
  const root = mkdtempSync(path.join(tmpdir(), "ratchet-selftest-"));

  pushEach(failures, dependencyMetricSelfTestFailures(root));

  const validConfiguration = inspectConfiguration([{ id: "one-metric" }], {
    "one-metric": {
      count: 2,
      files: { "apps/api/src/example.ts": 2 },
    },
  });
  if (validConfiguration.status !== "valid") {
    failures.push("configuration validation rejected a valid baseline");
  }

  const configurationRegressions = [
    {
      name: "duplicate metric IDs",
      inspection: inspectConfiguration(
        [{ id: "one-metric" }, { id: "one-metric" }],
        {
          "one-metric": { count: 0, files: {} },
        },
      ),
      expectedError: "is duplicated",
    },
    {
      name: "missing baseline metrics",
      inspection: inspectConfiguration([{ id: "one-metric" }], {}),
      expectedError: "is missing from baseline",
    },
    {
      name: "stale baseline metrics",
      inspection: inspectConfiguration([{ id: "one-metric" }], {
        "one-metric": { count: 0, files: {} },
        "removed-metric": { count: 0, files: {} },
      }),
      expectedError: "is not registered",
    },
    {
      name: "inconsistent snapshot totals",
      inspection: inspectConfiguration([{ id: "one-metric" }], {
        "one-metric": {
          count: 1,
          files: { "apps/api/src/example.ts": 2 },
        },
      }),
      expectedError: "does not equal its per-file total",
    },
    {
      name: "non-kebab-case metric IDs",
      inspection: inspectConfiguration([{ id: "One_Metric" }], {
        One_Metric: { count: 0, files: {} },
      }),
      expectedError: "is not kebab-case",
    },
    {
      name: "non-object baselines",
      inspection: inspectConfiguration([{ id: "one-metric" }], []),
      expectedError: "must be a JSON object",
    },
    {
      name: "invalid per-file counts",
      inspection: inspectConfiguration([{ id: "one-metric" }], {
        "one-metric": {
          count: 2,
          files: { "apps/api/src/example.ts": 0 },
        },
      }),
      expectedError: "has an invalid count for",
    },
  ] as const;

  for (const { name, inspection, expectedError } of configurationRegressions) {
    if (
      inspection.status !== "invalid" ||
      !inspection.errors.some((error) => error.includes(expectedError))
    ) {
      failures.push(`configuration validation did not reject ${name}`);
    }
  }

  try {
    writeFixture(
      root,
      LOCAL_RUN_BACKLOG_REL,
      "export const NOT_YET_OWNED_KINDS = [] as const; export const OWN_PATH_KINDS = [] as const; export const CLOUD_ONLY_DECISIONS = [] as const; export const HAND_WRITTEN_CHAT_TOOLS = {} as const;",
    );
    writeFixture(
      root,
      CHAT_PAGE_ACTION_GAPS_REL,
      'const CHAT_PAGE_ACTION_GAPS = ["copy"] as const satisfies readonly ChatUserAction[];',
    );
    writeFixture(
      root,
      "scripts/ownership.ts",
      'export const SCHEMA_INTROSPECTION = [{ path: "scripts/inventory-a.test.ts", reason: "Table metadata." }, { path: "scripts/inventory-b.test.ts", reason: "Column metadata." }];',
    );
    writeFixture(root, "apps/api/src/casts.ts", SELF_TEST_AS_CASTS);
    writeFixture(
      root,
      "apps/web/src/raw-numeric-coercions.ts",
      SELF_TEST_RAW_NUMERIC_COERCIONS,
    );
    writeFixture(
      root,
      "apps/web/src/raw-numeric-coercions.test.ts",
      "Number(testValue)",
    );
    writeFixture(
      root,
      "apps/web/src/raw-numeric-coercions.gen.ts",
      "Number(generatedValue)",
    );
    writeFixture(
      root,
      "apps/web/src/scripts/raw-numeric-coercions.ts",
      "Number(scriptValue)",
    );
    writeFixture(
      root,
      "packages/example/src/evals/raw-numeric-coercions.ts",
      "Number(evalValue)",
    );
    writeFixture(
      root,
      "packages/agent-input/src/numeric-token.ts",
      "Number(tokenValue)",
    );
    writeFixture(
      root,
      "apps/api/src/lenient-text-decoders.ts",
      SELF_TEST_LENIENT_TEXT_DECODERS,
    );
    for (const excluded of LENIENT_TEXT_DECODER_EXCLUDED_FIXTURES) {
      writeFixture(root, excluded, "new TextDecoder().decode(bytes);");
    }
    writeFixture(
      root,
      "apps/web/src/legacy-paint-transitions.tsx",
      SELF_TEST_LEGACY_PAINT_TRANSITIONS,
    );
    writeFixture(
      root,
      "apps/web/src/legacy-paint-transitions.css",
      SELF_TEST_LEGACY_PAINT_TRANSITIONS_CSS,
    );
    writeFixture(
      root,
      "apps/landing/src/legacy-paint-transitions.astro",
      SELF_TEST_LEGACY_PAINT_TRANSITIONS_ASTRO,
    );
    writeFixture(
      root,
      "apps/web/dist/generated.css",
      SELF_TEST_LEGACY_PAINT_TRANSITIONS_CSS,
    );
    writeFixture(root, "apps/web/src/nullish.ts", SELF_TEST_NULLISH);
    writeFixture(
      root,
      "apps/web/src/generic-failure-titles.ts",
      SELF_TEST_GENERIC_FAILURE_TITLES,
    );
    writeFixture(
      root,
      "apps/api/src/legacy-realtime-invalidations.ts",
      SELF_TEST_LEGACY_REALTIME_INVALIDATIONS,
    );
    writeFixture(
      root,
      UNCLASSIFIED_REALTIME_WRITE_CAPABILITIES_FILE,
      SELF_TEST_UNCLASSIFIED_REALTIME_WRITE_CAPABILITIES,
    );
    writeFixture(
      root,
      "apps/web/src/entity-glyphs.tsx",
      SELF_TEST_ENTITY_GLYPHS,
    );
    writeFixture(
      root,
      "apps/api/src/handlers/audit-skip.ts",
      SELF_TEST_AUDIT_SKIP_DIRECTIVES,
    );
    writeFixture(
      root,
      "apps/api/src/handlers/document-reviews/handle-casts.integration.test.ts",
      SELF_TEST_TEST_DATABASE_HANDLE_CASTS,
    );
    writeFixture(
      root,
      "apps/api/src/tests/read-scaling/unbounded-scaling.db.test.ts",
      SELF_TEST_UNBOUNDED_SCALING_ASSERTIONS,
    );
    writeFixture(
      root,
      "apps/api/scripts/implicit-root-connection.ts",
      SELF_TEST_IMPLICIT_ROOT_CONNECTION,
    );
    writeFixture(
      root,
      IMPLICIT_ROOT_CONNECTION_DOOR_FIXTURE,
      SELF_TEST_IMPLICIT_ROOT_CONNECTION_DOOR,
    );
    for (const [rel, content] of OWNER_HANDLE_FIXTURES) {
      writeFixture(root, rel, content);
    }
    writeFixture(
      root,
      "apps/web/src/shared-helper-shapes.tsx",
      SELF_TEST_SHARED_WEB_HELPERS,
    );
    writeFixture(
      root,
      "apps/web/e2e/specs/tolerated-browser-errors.spec.ts",
      SELF_TEST_TOLERATED_BROWSER_ERRORS,
    );
    writeFixture(
      root,
      "apps/api/src/placeholder-party-names.test.ts",
      SELF_TEST_PLACEHOLDER_PARTY_NAMES,
    );
    writeFixture(
      root,
      "apps/api/src/__fixtures__/placeholder-parties.json",
      SELF_TEST_PLACEHOLDER_PARTY_NAMES_JSON,
    );
    writeFixture(
      root,
      PLACEHOLDER_PARTY_NAME_LOCALE_FIXTURE,
      '{ "client": "Jan Novák" }\n',
    );
    writeFixture(
      root,
      "apps/web/src/undeclared-api-client-writes.ts",
      SELF_TEST_UNDECLARED_API_CLIENT_WRITES,
    );
    writeFixture(
      root,
      "apps/api/src/shared-helper-shapes.ts",
      SELF_TEST_SHARED_API_HELPERS,
    );
    writeFixture(
      root,
      "apps/api/src/super-linear-regexes.ts",
      SELF_TEST_SUPER_LINEAR_REGEXES,
    );
    writeFixture(
      root,
      "apps/web/src/error-display.tsx",
      SELF_TEST_DIRECT_ERROR,
    );
    writeFixture(
      root,
      "apps/web/src/module-collections.ts",
      SELF_TEST_MODULE_COLLECTIONS,
    );
    writeFixture(
      root,
      "apps/web/src/effect-suppressions.tsx",
      SELF_TEST_SUPPRESSIONS,
    );
    writeFixture(
      root,
      "apps/api/src/lint-suppressions.ts",
      SELF_TEST_LINT_SUPPRESSIONS,
    );
    writeFixture(
      root,
      "apps/api/src/query-limit-suppressions.ts",
      SELF_TEST_REQUIRE_QUERY_LIMIT_SUPPRESSIONS,
    );
    writeFixture(
      root,
      "apps/api/scripts/query-limit-suppressions.ts",
      "// eslint-disable-next-line require-query-limit/require-query-limit -- operational job has a fixed input cap\n",
    );
    writeFixture(
      root,
      "apps/api/src/ts-suppressions.ts",
      SELF_TEST_TS_SUPPRESSIONS,
    );
    writeFixture(
      root,
      "apps/api/src/db-await-in-loop-suppressions.ts",
      SELF_TEST_DB_AWAIT_IN_LOOP_SUPPRESSIONS,
    );
    writeFixture(
      root,
      "apps/web/src/detached-promises.tsx",
      SELF_TEST_DETACHED_PROMISES,
    );
    writeFixture(
      root,
      "apps/api/src/handlers/catalogue/uses-skills.ts",
      SELF_TEST_CROSS_HANDLER,
    );
    writeFixture(
      root,
      "apps/api/src/lib/shared/uses-handlers.ts",
      SELF_TEST_LIB_TO_HANDLER,
    );
    writeFixture(
      root,
      "apps/web/src/routes/_protected.beta/uses-alpha.tsx",
      SELF_TEST_CROSS_ROUTE,
    );
    writeFixture(
      root,
      "apps/web/src/routes/_protected.alpha/$id/nested.tsx",
      SELF_TEST_CROSS_ROUTE_NESTED,
    );
    writeFixture(
      root,
      "apps/web/src/routes/_protected.alpha.tsx",
      SELF_TEST_CROSS_ROUTE_FILE,
    );
    writeFixture(
      root,
      "apps/web/src/components/chrome.tsx",
      SELF_TEST_CROSS_ROUTE_CHROME,
    );
    writeFixture(
      root,
      "apps/web/src/features/alpha/uses-beta.ts",
      SELF_TEST_CROSS_FEATURE,
    );
    writeFixture(
      root,
      "apps/api/src/db/schema/workspace-only-rls.ts",
      SELF_TEST_WORKSPACE_ONLY_RLS,
    );
    writeFixture(
      root,
      "apps/api/src/lib/result-throws.ts",
      SELF_TEST_THROW_OUTSIDE_BOUNDARY,
    );
    writeFixture(
      root,
      "apps/api/src/lib/result-catches.ts",
      SELF_TEST_TRY_CATCH_OUTSIDE_BOUNDARY,
    );
    // Boundary file: matches RESULT_BOUNDARY_GLOBS (apps/api/src/lib/api-
    // handlers.ts), so throws and catches here must not be counted.
    writeFixture(
      root,
      "apps/api/src/lib/api-handlers.ts",
      SELF_TEST_RESULT_BOUNDARY_FILE,
    );
    // Both handler globs the subject-gate metric covers, plus the gate module
    // itself, so the exclusion is exercised rather than assumed.
    writeFixture(
      root,
      "apps/api/src/handlers/case-law/decisions/ad-hoc.ts",
      SELF_TEST_AD_HOC_SUBJECT_GATE,
    );
    writeFixture(
      root,
      "apps/api/src/handlers/case-law/provisions/ad-hoc.ts",
      SELF_TEST_AD_HOC_SUBJECT_GATE,
    );
    writeFixture(
      root,
      "apps/api/src/lib/case-law/public-subject.ts",
      SELF_TEST_AD_HOC_SUBJECT_GATE,
    );
    writeFixture(
      root,
      INSTRUCTION_ENFORCEMENT_LEDGER_REL,
      SELF_TEST_INSTRUCTION_ENFORCEMENT_LEDGER,
    );
    writeFixture(
      root,
      "apps/web/src/runtime.ts",
      "const module = await import(mod);",
    );
    writeFixture(
      root,
      "apps/landing/src/components/CopySnippet.astro",
      SELF_TEST_INLINE_CLIPBOARD,
    );
    // The owner package: a `.ts` module outside the `.astro` glob, so its own
    // call must not land in the budget it exists to zero.
    writeFixture(
      root,
      "packages/clipboard/src/index.ts",
      "export const copyToClipboard = async (text: string) =>\n  await navigator.clipboard.writeText(text);\n",
    );
    writeFixture(root, "apps/api/src/db/index.ts", "export const x = 1;\n");
    writeFixture(root, "apps/web/src/lib/index.tsx", "export const y = 2;\n");
    for (const [rel, content] of Object.entries(
      WEB_COMPONENT_PLACEMENT_FIXTURES,
    )) {
      writeFixture(root, rel, content);
    }
    // Repo-scope layout fixtures.
    writeFixture(
      root,
      "apps/api/src/lib/copied/duplicated-helper.ts",
      SELF_TEST_COPIED_HELPER,
    );
    writeFixture(
      root,
      "apps/web/src/lib/copied/duplicated-helper.ts",
      SELF_TEST_COPIED_HELPER,
    );
    // Same path below src/lib in both apps, but test files: excluded.
    writeFixture(
      root,
      "apps/api/src/lib/duplicated-helper.test.ts",
      SELF_TEST_COPIED_HELPER,
    );
    writeFixture(
      root,
      "apps/web/src/lib/duplicated-helper.test.ts",
      SELF_TEST_COPIED_HELPER,
    );
    // Same basename under different domain directories: a convention, not a
    // copy.
    writeFixture(
      root,
      "apps/api/src/lib/alpha/types.ts",
      SELF_TEST_COPIED_HELPER,
    );
    writeFixture(
      root,
      "apps/web/src/lib/beta/types.ts",
      SELF_TEST_COPIED_HELPER,
    );
    writeFixture(
      root,
      "apps/api/src/lib/api-only-helper.ts",
      SELF_TEST_COPIED_HELPER,
    );
    writeFixture(
      root,
      "apps/api/src/lib/shared-names.ts",
      SELF_TEST_API_SHARED_NAMES,
    );
    writeFixture(
      root,
      "apps/web/src/lib/mirrored-names.ts",
      SELF_TEST_WEB_MIRRORED_NAMES,
    );
    writeFixture(
      root,
      "apps/web/src/lib/second-definition.ts",
      SELF_TEST_WEB_SECOND_DEFINITION,
    );
    writeFixture(
      root,
      "packages/example-package/src/index.ts",
      SELF_TEST_PACKAGE_SHARED_NAMES,
    );
    // A fourth workspace defining the same name, in a generated directory:
    // excluded, so it must not add an extra.
    writeFixture(
      root,
      "packages/generated-package/src/generated/transport.ts",
      SELF_TEST_PACKAGE_SHARED_NAMES,
    );
    // Excluded lib-bucket children: a test file, a compile-time type test, and
    // the fixture and test directories.
    writeFixture(
      root,
      "apps/api/src/lib/lib-entry.test.ts",
      SELF_TEST_COPIED_HELPER,
    );
    writeFixture(
      root,
      "apps/api/src/lib/lib-entry.type-test.ts",
      SELF_TEST_COPIED_HELPER,
    );
    writeFixture(
      root,
      "apps/api/src/lib/__fixtures__/sample.ts",
      SELF_TEST_COPIED_HELPER,
    );
    writeFixture(
      root,
      "apps/api/src/lib/tests/helper.ts",
      SELF_TEST_COPIED_HELPER,
    );
    writeFixture(
      root,
      "apps/api/src/lib/__tests__/helper.ts",
      SELF_TEST_COPIED_HELPER,
    );
    // Duplicate-token-block layout: two files sharing a 70-token run, a file
    // whose long run is its own, the same run reachable only inside a string
    // literal, and a test-file copy the scan excludes outright.
    writeFixture(root, "apps/api/src/clone-origin.ts", SELF_TEST_CLONE_BLOCK);
    writeFixture(root, "apps/web/src/clone-copy.ts", SELF_TEST_CLONE_BLOCK);
    writeFixture(
      root,
      "apps/api/src/lib/db/public-corpus-audit/membership.ts",
      "export const PUBLIC_CORPUS_BOOKKEEPING_TABLES = [{}, {}];\n",
    );
    writeFixture(root, "apps/api/src/clone-unique.ts", SELF_TEST_UNIQUE_BLOCK);
    writeFixture(
      root,
      "apps/api/src/clone-in-literal.ts",
      SELF_TEST_CLONE_IN_LITERAL,
    );
    writeFixture(
      root,
      "apps/api/src/clone-copy.test.ts",
      SELF_TEST_CLONE_BLOCK,
    );
    writeFixture(
      root,
      "apps/api/src/clone-collision-left.ts",
      SELF_TEST_CLONE_HASH_COLLISION_LEFT,
    );
    writeFixture(
      root,
      "apps/web/src/clone-collision-right.ts",
      SELF_TEST_CLONE_HASH_COLLISION_RIGHT,
    );
    writeFixture(
      root,
      "apps/api/src/clone-table-origin.ts",
      SELF_TEST_CLONE_DATA_TABLE,
    );
    writeFixture(
      root,
      "apps/web/src/clone-table-copy.ts",
      SELF_TEST_CLONE_DATA_TABLE,
    );
    writeFixture(
      root,
      "apps/api/src/failure-sinks.ts",
      SELF_TEST_FAILURE_SINKS,
    );
    writeFixture(
      root,
      "apps/legal-atlas-runner/src/runner-log.ts",
      SELF_TEST_RUNNER_FAILURE_SINKS,
    );
    writeFixture(
      root,
      "apps/api/src/failure-sinks.test.ts",
      SELF_TEST_FAILURE_SINKS,
    );
    // Excluded companions: these must NOT be counted.
    writeFixture(
      root,
      "apps/api/src/casts.test.ts",
      "const z = value as Widget;\n",
    );
    writeFixture(root, "apps/web/src/types.gen.ts", "const g = x as Y;\n");
    writeFixture(
      root,
      "packages/cast-fixture/src/casts.ts",
      SELF_TEST_PACKAGE_AS_CASTS,
    );
    writeFixture(
      root,
      "packages/cast-fixture/src/casts.test.ts",
      "const z = value as Widget;\n",
    );

    writeFileSync(path.join(root, "package.json"), "{}");
    writeFileSync(path.join(root, "bun.lock"), "{ packages: {} }");
    const snapshot = scanAll(root);

    pushEach(failures, schemaIntrospectionSelfTestFailures(snapshot));

    pushEach(failures, asCastSelfTestFailures(snapshot));
    pushEach(failures, rawNumericCoercionSelfTestFailures(snapshot));
    pushEach(failures, lenientTextDecoderSelfTestFailures(snapshot));
    pushEach(failures, failureSinkSelfTestFailures(snapshot));
    pushEach(failures, ownerHandleAllowlistSelfTestFailures(snapshot));

    pushEach(failures, ledgerSelfTestFailures(snapshot));

    const nullishMetric = requireSnapshot(snapshot, "nullish-array-fallback");
    if (nullishMetric.count !== EXPECTED_NULLISH) {
      failures.push(
        `nullish-array-fallback counted ${nullishMetric.count}, expected ${EXPECTED_NULLISH}`,
      );
    }

    const genericTitles = requireSnapshot(snapshot, "generic-failure-titles");
    if (genericTitles.count !== EXPECTED_GENERIC_FAILURE_TITLES) {
      failures.push(
        `generic-failure-titles counted ${genericTitles.count}, expected ${EXPECTED_GENERIC_FAILURE_TITLES}`,
      );
    }

    const legacyRealtimeMetric = requireSnapshot(
      snapshot,
      "legacy-realtime-invalidation-producers",
    );
    if (legacyRealtimeMetric.count !== EXPECTED_LEGACY_REALTIME_INVALIDATIONS) {
      failures.push(
        `legacy-realtime-invalidation-producers counted ${legacyRealtimeMetric.count}, expected ${EXPECTED_LEGACY_REALTIME_INVALIDATIONS}`,
      );
    }

    pushEach(
      failures,
      unclassifiedRealtimeWriteCapabilitiesSelfTestFailures(snapshot),
    );

    const adHocSubjectGateMetric = requireSnapshot(
      snapshot,
      "ad-hoc-decision-subject-gates",
    );
    if (adHocSubjectGateMetric.count !== EXPECTED_AD_HOC_SUBJECT_GATES) {
      failures.push(
        `ad-hoc-decision-subject-gates counted ${adHocSubjectGateMetric.count}, expected ${EXPECTED_AD_HOC_SUBJECT_GATES}`,
      );
    }
    for (const glob of [
      "apps/api/src/handlers/case-law/decisions/ad-hoc.ts",
      "apps/api/src/handlers/case-law/provisions/ad-hoc.ts",
    ]) {
      if (!(glob in adHocSubjectGateMetric.files)) {
        failures.push(`ad-hoc-decision-subject-gates did not scan ${glob}`);
      }
    }
    if (
      "apps/api/src/lib/case-law/public-subject.ts" in
      adHocSubjectGateMetric.files
    ) {
      failures.push(
        "ad-hoc-decision-subject-gates did not exclude the gate module",
      );
    }

    pushEach(failures, inlineClipboardSelfTestFailures(snapshot));

    const entityGlyphMetric = requireSnapshot(
      snapshot,
      "entity-kind-glyph-adhoc",
    );
    if (entityGlyphMetric.count !== EXPECTED_ENTITY_GLYPHS) {
      failures.push(
        `entity-kind-glyph-adhoc counted ${entityGlyphMetric.count}, expected ${EXPECTED_ENTITY_GLYPHS}`,
      );
    }

    const sharedHelperMetricExpectations = [
      [
        "legacy-paint-transitions",
        EXPECTED_LEGACY_PAINT_TRANSITIONS +
          EXPECTED_LEGACY_PAINT_TRANSITIONS_CSS +
          EXPECTED_LEGACY_PAINT_TRANSITIONS_ASTRO,
      ],
      ["raw-user-avatar-primitive", EXPECTED_RAW_USER_AVATAR_PRIMITIVES],
      ["e2e-tolerated-browser-errors", EXPECTED_TOLERATED_BROWSER_ERRORS],
      ["placeholder-party-names", EXPECTED_PLACEHOLDER_PARTY_NAMES],
      ["undeclared-api-client-writes", EXPECTED_UNDECLARED_API_CLIENT_WRITES],
      ["shadowed-user-name-helpers", EXPECTED_SHADOWED_USER_NAME_HELPERS],
      [
        "ad-hoc-relative-time-formatting",
        EXPECTED_AD_HOC_RELATIVE_TIME_FORMATTING,
      ],
      ["audit-skip-directives", EXPECTED_AUDIT_SKIP_DIRECTIVES],
      ["public-corpus-audit-membership", 2],
      [
        "implicit-root-connection-shapes",
        EXPECTED_IMPLICIT_ROOT_CONNECTION_SHAPES,
      ],
      ["inline-timestamp-cursor-sql", EXPECTED_INLINE_TIMESTAMP_CURSOR_SQL],
      ["test-database-handle-casts", EXPECTED_TEST_DATABASE_HANDLE_CASTS],
      ["unbounded-scaling-assertions", EXPECTED_UNBOUNDED_SCALING_ASSERTIONS],
    ] as const;
    for (const [id, expected] of sharedHelperMetricExpectations) {
      const metric = requireSnapshot(snapshot, id);
      if (metric.count !== expected) {
        failures.push(`${id} counted ${metric.count}, expected ${expected}`);
      }
    }
    if (
      IMPLICIT_ROOT_CONNECTION_DOOR_FIXTURE in
      requireSnapshot(snapshot, "implicit-root-connection-shapes").files
    ) {
      failures.push("implicit-root-connection-shapes did not exempt a door");
    }

    if (
      PLACEHOLDER_PARTY_NAME_LOCALE_FIXTURE in
      requireSnapshot(snapshot, "placeholder-party-names").files
    ) {
      failures.push("placeholder-party-names did not exclude a locale file");
    }

    pushEach(failures, legacyPaintSelfTestFailures(snapshot));

    const superLinearMetric = requireSnapshot(snapshot, "super-linear-regexes");
    if (superLinearMetric.count !== EXPECTED_SUPER_LINEAR_REGEXES) {
      failures.push(
        `super-linear-regexes counted ${superLinearMetric.count}, expected ${EXPECTED_SUPER_LINEAR_REGEXES}`,
      );
    }

    const barrelMetric = requireSnapshot(snapshot, "barrel-index-files");
    if (barrelMetric.count !== 2) {
      failures.push(
        `barrel-index-files counted ${barrelMetric.count}, expected 2`,
      );
    }

    const directErrorMetric = requireSnapshot(
      snapshot,
      "direct-error-message-display",
    );
    if (directErrorMetric.count !== EXPECTED_DIRECT_ERROR) {
      failures.push(
        `direct-error-message-display counted ${directErrorMetric.count}, expected ${EXPECTED_DIRECT_ERROR}`,
      );
    }

    const moduleCollectionsMetric = requireSnapshot(
      snapshot,
      "module-level-mutable-collections",
    );
    if (moduleCollectionsMetric.count !== EXPECTED_MODULE_COLLECTIONS) {
      failures.push(
        `module-level-mutable-collections counted ${moduleCollectionsMetric.count}, expected ${EXPECTED_MODULE_COLLECTIONS}`,
      );
    }

    for (const [rule, named] of Object.entries(
      EXPECTED_NAMED_FIXTURE_SUPPRESSIONS,
    )) {
      const id = suppressionMetricId(rule);
      const expected = named + EXPECTED_BARE_FIXTURE_DIRECTIVES;
      const budget = requireSnapshot(snapshot, id);
      if (budget.count !== expected) {
        failures.push(`${id} counted ${budget.count}, expected ${expected}`);
      }
    }

    const lintSuppressionMetric = requireSnapshot(
      snapshot,
      "lint-suppression-directives",
    );
    if (lintSuppressionMetric.count !== EXPECTED_LINT_SUPPRESSIONS_TOTAL) {
      failures.push(
        `lint-suppression-directives counted ${lintSuppressionMetric.count}, expected ${EXPECTED_LINT_SUPPRESSIONS_TOTAL}`,
      );
    }
    const ownFileCount =
      lintSuppressionMetric.files["apps/api/src/lint-suppressions.ts"];
    if (ownFileCount !== EXPECTED_LINT_SUPPRESSIONS_OWN_FILE) {
      failures.push(
        `lint-suppression-directives per-file count for the dedicated fixture was ${countText(ownFileCount)}, expected ${EXPECTED_LINT_SUPPRESSIONS_OWN_FILE}`,
      );
    }

    // The partition, on the one fixture that mixes both kinds: ten directives,
    // seven charged to the require-query-limit budget (five naming it, two
    // bare), three left over for the residual budget. A file whose residual
    // count silently absorbed its tracked directives would be the fungibility
    // bug this design exists to kill.
    const MIXED_FIXTURE = "apps/api/src/query-limit-suppressions.ts";
    const mixedResidual = lintSuppressionMetric.files[MIXED_FIXTURE];
    const mixedTracked = requireSnapshot(
      snapshot,
      "require-query-limit-suppressions",
    ).files[MIXED_FIXTURE];
    if (mixedResidual !== 3 || mixedTracked !== 7) {
      failures.push(
        `suppression budgets did not partition ${MIXED_FIXTURE}: residual ${countText(mixedResidual)} (expected 3), require-query-limit ${countText(mixedTracked)} (expected 7)`,
      );
    }

    // Every tracked rule reaches the registry and is measured in both trees.
    const budgetIds = new Set(RATCHET_METRICS.map(({ id }) => id));
    for (const { rule } of TRACKED_SUPPRESSION_RULES) {
      if (!budgetIds.has(suppressionMetricId(rule))) {
        failures.push(`tracked rule ${rule} has no ratchet budget`);
      }
    }

    const dbAwaitInLoopMetric = requireSnapshot(
      snapshot,
      "no-db-await-in-loop-suppressions",
    );
    if (dbAwaitInLoopMetric.count !== EXPECTED_DB_AWAIT_IN_LOOP_SUPPRESSIONS) {
      failures.push(
        `no-db-await-in-loop-suppressions counted ${dbAwaitInLoopMetric.count}, expected ${EXPECTED_DB_AWAIT_IN_LOOP_SUPPRESSIONS}`,
      );
    }

    const tsSuppressionMetric = requireSnapshot(
      snapshot,
      "ts-suppression-directives",
    );
    if (tsSuppressionMetric.count !== EXPECTED_TS_SUPPRESSIONS) {
      failures.push(
        `ts-suppression-directives counted ${tsSuppressionMetric.count}, expected ${EXPECTED_TS_SUPPRESSIONS}`,
      );
    }

    const detachedPromiseMetric = requireSnapshot(
      snapshot,
      "detached-promise-review-sites",
    );
    if (detachedPromiseMetric.count !== EXPECTED_DETACHED_PROMISES) {
      failures.push(
        `detached-promise-review-sites counted ${detachedPromiseMetric.count}, expected ${EXPECTED_DETACHED_PROMISES}`,
      );
    }

    const crossHandlerMetric = requireSnapshot(
      snapshot,
      "cross-handler-imports",
    );
    if (crossHandlerMetric.count !== EXPECTED_CROSS_HANDLER) {
      failures.push(
        `cross-handler-imports counted ${crossHandlerMetric.count}, expected ${EXPECTED_CROSS_HANDLER}`,
      );
    }

    const libToHandlerMetric = requireSnapshot(
      snapshot,
      "lib-to-handler-imports",
    );
    if (libToHandlerMetric.count !== EXPECTED_LIB_TO_HANDLER) {
      failures.push(
        `lib-to-handler-imports counted ${libToHandlerMetric.count}, expected ${EXPECTED_LIB_TO_HANDLER}`,
      );
    }

    const crossRouteMetric = requireSnapshot(
      snapshot,
      "cross-route-private-imports",
    );
    const expectedCrossRouteTotal =
      EXPECTED_CROSS_ROUTE_BETA +
      EXPECTED_CROSS_ROUTE_NESTED +
      EXPECTED_CROSS_ROUTE_FILE +
      EXPECTED_CROSS_ROUTE_CHROME;
    if (crossRouteMetric.count !== expectedCrossRouteTotal) {
      failures.push(
        `cross-route-private-imports counted ${crossRouteMetric.count}, expected ${expectedCrossRouteTotal}`,
      );
    }
    if (
      crossRouteMetric.files[
        "apps/web/src/routes/_protected.alpha/$id/nested.tsx"
      ] !== EXPECTED_CROSS_ROUTE_NESTED
    ) {
      failures.push(
        "cross-route-private-imports did not attribute a nested route file to its top-level slice",
      );
    }

    const crossFeatureMetric = requireSnapshot(
      snapshot,
      "cross-feature-imports",
    );
    if (crossFeatureMetric.count !== EXPECTED_CROSS_FEATURE) {
      failures.push(
        `cross-feature-imports counted ${crossFeatureMetric.count}, expected ${EXPECTED_CROSS_FEATURE}`,
      );
    }

    const workspaceOnlyRlsMetric = requireSnapshot(
      snapshot,
      "workspace-only-rls-on-org-tables",
    );
    if (workspaceOnlyRlsMetric.count !== EXPECTED_WORKSPACE_ONLY_RLS) {
      failures.push(
        `workspace-only-rls-on-org-tables counted ${workspaceOnlyRlsMetric.count}, expected ${EXPECTED_WORKSPACE_ONLY_RLS}`,
      );
    }

    pushEach(failures, repoScopeSelfTestFailures(snapshot));

    pushEach(failures, resultConventionSelfTestFailures(snapshot));

    // The subject-gate counter reads calls, not text: a mention in a comment
    // or a string, and a method of the same name on some object, are not the
    // hand-rolled gate the metric is holding at zero.
    const redistributableCases = [
      {
        code: "() => {\n  if (!isRedistributable(row.descriptor)) return null;\n};",
        expected: 1,
      },
      {
        code: "// isRedistributable(row) used to live here\nconst a = 1;",
        expected: 0,
      },
      {
        code: 'const message = "call isRedistributable(x) instead";',
        expected: 0,
      },
      {
        code: "() => {\n  if (source.isRedistributable(row)) return row;\n};",
        expected: 0,
      },
      {
        code: "isRedistributable(a); isRedistributable(b);",
        expected: 2,
      },
    ];
    for (const { code, expected } of redistributableCases) {
      const counted = countDirectRedistributableCalls(code, {
        file: "apps/api/src/redistributable.ts",
      });
      if (counted !== expected) {
        failures.push(
          `ad-hoc-decision-subject-gates counted ${counted}, expected ${expected}, for: ${code.replaceAll("\n", " ")}`,
        );
      }
    }

    pushEach(failures, diffScopeGapSelfTestFailures());

    pushEach(failures, projectionTieSelfTestFailures());

    // Diff behavior: equal passes, a rise regresses, a fall is a drop.
    const equal = diffMetric(
      "as-casts",
      { count: 4, files: { "a.ts": 4 } },
      { count: 4, files: { "a.ts": 4 } },
    );
    if (equal.status !== "ok") {
      failures.push("diffMetric flagged an equal count as not ok");
    }

    const rose = diffMetric(
      "as-casts",
      { count: 5, files: { "a.ts": 5 } },
      { count: 4, files: { "a.ts": 4 } },
    );
    if (rose.status !== "regressed" || rose.regressedFiles.length !== 1) {
      failures.push("diffMetric did not flag an increased count as regressed");
    }

    const fell = diffMetric(
      "as-casts",
      { count: 3, files: { "a.ts": 3 } },
      { count: 4, files: { "a.ts": 4 } },
    );
    if (fell.status !== "dropped") {
      failures.push("diffMetric did not flag a decreased count as dropped");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error("ratchet --self-test: FAIL");
    for (const f of failures) {
      console.error(`  ${f}`);
    }
    return 1;
  }
  console.log("ratchet --self-test: PASS");
  return 0;
};

// --- Entry ------------------------------------------------------------------

const USAGE = `Usage: bun scripts/ratchet.ts [mode] [options]

Modes:
  (no mode)       Report current metric counts against the comparison base.
  --check         Exit nonzero when an increase lacks an exact allowance.
  --self-test     Run the ratchet's counter and gate checks.

Options:
  --changed       With --check: only the changed files, and only the metrics
                  that count each file alone. Seconds instead of minutes.
  --pushed        With --check --changed, compare committed sources in HEAD
                  with their merge base with origin/main.
  --base <commit> Compare against this revision instead of the merge base.
  --head <commit> Measure this revision instead of the working tree.
  --details       Include per-file counts in report mode.
  -h, --help      Print this usage and exit.

Allowances:
  Add scripts/ratchet-allowances/<slug>.json in the measured head with:
  { "metric": "<metric-id>", "delta": <positive integer>, "reason": "<justification>" }
  Per-file metrics also require "file": "<repository-relative path>".
  The total allowance must exactly match the measured increase.`;

const printUsage = (write: (message: string) => void = console.log): void => {
  write(USAGE);
};

const main = (): number => {
  const supportedFlags = new Set([
    "--check",
    "--changed",
    "--pushed",
    "--self-test",
    "--base",
    "--head",
    "--details",
  ]);
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    printUsage();
    return 0;
  }
  for (const argument of process.argv.slice(2)) {
    if (argument.startsWith("-") && !supportedFlags.has(argument)) {
      console.error(`unsupported ratchet option: ${argument}\n`);
      printUsage(console.error);
      return 1;
    }
  }
  if (process.argv.includes("--self-test")) {
    return runSelfTest();
  }
  if (
    process.argv.includes("--pushed") &&
    !process.argv.includes("--changed")
  ) {
    console.error("--pushed needs --check --changed");
    return 1;
  }
  if (process.argv.includes("--changed")) {
    if (!process.argv.includes("--check") || process.argv.includes("--head")) {
      console.error("--changed needs --check and takes no --head\n");
      printUsage(console.error);
      return 1;
    }
    return runChangedCheck();
  }
  if (process.argv.includes("--check")) {
    return runCheck();
  }
  return runReport();
};

if (import.meta.main) {
  process.exit(main());
}
