import { panic } from "better-result";
import { getTableName, getViewName, is, Table, View } from "drizzle-orm";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { visitorKeys } from "oxc-parser";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";

import {
  type ArrowFunctionExpression,
  type CallExpression,
  type Function as OxcFunction,
  lineStarts,
  locator,
  type Node,
  type ObjectExpression,
  type ObjectProperty,
  parentMap,
  parseSource,
  type Program,
  type StringLiteral,
} from "../packages/scripts/src/syntax-tree";
import { announcedAudiences } from "./announced-audiences.ts";
import { BASELINE_PATHS } from "./baseline-paths";
import { guardEnforcesLine } from "./guard-rollouts.ts";
import { API, ApiModules } from "./handler-modules.ts";
import {
  createHandlerTableReads,
  type NamesTaken,
  type SchemaTables,
} from "./handler-table-reads.ts";
import {
  generateMutationQueryCensus,
  installedQueryLibrary,
  type MutationQueryCensus,
  queryLibraryGaps,
  READER_INPUTS,
  type ReaderInput,
  RESOURCE_MUTATION_WRITES,
  revisionTree,
} from "./mutation-query-census.ts";
import {
  type MatterReads,
  NOT_REFRESHED,
  ORGANIZATION_LEFT_OUT,
  readBindingProblems,
  type ReadDeclaration,
  routeKey,
} from "./read-resource-binding.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const BASELINE = BASELINE_PATHS.mutationQueryInvalidation;
const REALTIME_MODULE = "apps/web/src/lib/workspace-realtime.ts";
const CONTRACT_MODULE = REALTIME_MODULE;
const API_CONTRACT_MODULE = "packages/api-contract/src/resource-ref.ts";
const HELPER_MODULE = "@/lib/workspace-realtime";
const READER_HELPER_MODULE = "@/lib/workspaces/resource-query-options";
const API_CONTRACT_IMPORT = "@stll/api-contract";
const RESOURCE_REF_IMPORT = "@stll/api-contract/resource-ref";
const MUTATION_HELPER = "resourceMutation";
const MUTATION_HOOK_HELPER = "useResourceMutation";
const READER_HELPER = "resourceQueryOptions";
const READER_HOOK_HELPER = "useResourceQuery";
/** Readers no write refreshes: nothing saved is read, or reading costs. */
const UNREFRESHED_READER_TYPES = new Set(["independent", "no-live-refresh"]);
const SHOWS_AHEAD_GUARD = "save-shows-ahead";
const READ_BINDING_GUARD = "read-resource-binding";
/** Compares reads with their handlers alone: that loads the API's schema. */
const READ_BINDINGS_FLAG = "--read-bindings";
/** Modules a handler passes through that decide who may call it, open its
 *  transaction or record the call: what they read is no part of the answer. */
const PASSED_THROUGH: ReadonlySet<string> = new Set([
  "apps/api/src/db/root.ts",
  "apps/api/src/db/scoped.ts",
  "apps/api/src/lib/api-handlers.ts",
  "apps/api/src/lib/audit-log.ts",
  "apps/api/src/lib/auth.ts",
  "apps/api/src/lib/db/aggregate-lock.ts",
  "apps/api/src/lib/db/aggregate-lock/invoice-transition-source.ts",
  "apps/api/src/lib/email/security-email-log.ts",
  "apps/api/src/lib/endpoints.ts",
  "apps/api/src/lib/synthetic-principal/session-authority.ts",
  // The tools by name, scope and schema. Chat reads offer them and count
  // their size; a tool reads when a turn runs it.
  "apps/api/src/mcp/static-tool-definitions.ts#DEFAULT_MCP_TOOL_DEFINITIONS",
  // Every operation on a computer's runner in one object. A read asks it for
  // the state of a run, which no resource type stands for.
  "apps/api/src/lib/desktop-runner/runtime.ts#getDesktopRunnerControl",
  // The code page an archive's older names are read in, from the practice
  // jurisdictions. Naming the organization would load every open file again
  // whenever any of its settings is saved; a changed encoding of the names
  // shows when the file is opened the next time.
  "apps/api/src/lib/files/organization-zip-name-code-page.ts#readZipNameCodePage",
  // Who last changed a library item: the id, name and picture of a member,
  // which the module joins under aliases of its own.
  "apps/api/src/lib/library/last-editor.ts#editor",
  "apps/api/src/lib/library/last-editor.ts#editorMember",
  // The files an open chat's messages attached, by the statement that also
  // finds the matters and documents of a list of chats; those are left out.
  "apps/api/src/handlers/chat/threads/list-context.ts#readChatThreadAttachedFiles",
  // What a change of the law means for the skills an answer used, shown under
  // the answer. Each signal, skill and proposal of the organization would
  // load every open chat again; it is read with the chat.
  "apps/api/src/handlers/chat/skill-law-notices.ts#loadSkillLawNotices",
]);
/** Read people to decide what somebody may see, or to name them, in a form
 *  the check cannot tell from a list of people. Other tables they read count. */
const PEOPLE_CHECKS: ReadonlySet<`${string}#${string}`> = new Set([
  // Whether the caller, or the owner of a row, may still see it.
  "apps/api/src/handlers/entities/recovery-drafts/eligible.ts#eligibleDrafts",
  "apps/api/src/handlers/search-history/entries.ts#holdSearchHistoryOwnerAccess",
  "apps/api/src/lib/auth/feature-access/context.ts#resolveFeatureAccessSnapshot",
  "apps/api/src/lib/db/account-access-predicate.ts#accountAllowsAccess",
  "apps/api/src/lib/db/member-authority.ts#readableMattersOfMember",
  "apps/api/src/lib/selfhost-auth.ts#hasAnyAuthUsers",
  // The name of who made, edits or sends what is shown.
  "apps/api/src/handlers/chat/messages/revisions/list.ts#readRevisionRowsOnTx",
  "apps/api/src/lib/billing/invoice-send-sender.ts#readInvoiceEmailSender",
  "apps/api/src/lib/entities/query-entities.ts#organizationMemberIdsSubquery",
  "apps/api/src/lib/entity-filters.ts#createdByNameSortExpr",
]);
/** The tools of a chat turn, built for their names and never run. A result
 *  that holds more than names is followed into every tool again. */
const NAMES_TAKEN: readonly NamesTaken[] = [
  {
    by: "apps/api/src/handlers/chat/tools/skill-tool-availability.ts#chatToolNames",
    from: "apps/api/src/handlers/chat/tools/chat-tools.ts#getChatTools",
  },
];
const READ_AS = new Map([
  // A file is served while its version is not deleted. Of a version these
  // reads use no more than that, and its reference for a stamped download; a
  // deletion is announced for the document.
  [
    "apps/api/src/lib/files/live-version-field.ts",
    new Map([["entityVersions", "entities"]]),
  ],
  // A signal about the law is listed while its skill is there, to those who
  // manage the skill. A deleted skill is announced for the signals; a change of
  // its managers shows with the next read. Nothing of the skill is shown.
  ["apps/api/src/lib/signals/read.ts", new Map([["agentSkills", "signals"]])],
  // A file attached to a message, or kept with a step, is stored with it and
  // stays as it was: afterwards only its extracted text is filled in.
  [
    "apps/api/src/handlers/chat/message-page.ts",
    new Map([["userFiles", "chatMessages"]]),
  ],
  [
    "apps/api/src/handlers/chat/threads/list-context.ts",
    new Map([["userFiles", "chatMessages"]]),
  ],
  [
    "apps/api/src/lib/desktop-runner/step-contents.ts",
    new Map([["userFiles", "chatLocalRunStepContents"]]),
  ],
]);
/** Loaded on a developer's machine only, where nobody else saves. */
const LOCAL_DEVELOPMENT_ROUTE = / \/dev\//u;
const STORED_FUNCTION =
  /\bcreate\s+(?:or\s+replace\s+)?function\s+(?:"?public"?\s*\.\s*)?"?(\w+)"?\s*\([^]*?\bas\s+(\$\w*\$)([^]*?)\2/giu;
/** Hands on the `onMutate` and the `meta` of its caller, who declares them. */
const MUTATION_FORWARDER =
  "apps/web/src/lib/idempotency/use-idempotent-mutation.ts";
const READER_PRIMITIVES = new Set(["queryOptions", "infiniteQueryOptions"]);
const READER_SPREAD_OVERRIDES = new Set([
  "enabled",
  "select",
  "staleTime",
  "gcTime",
  "networkMode",
  "placeholderData",
  "initialData",
  "initialDataUpdatedAt",
  "refetchInterval",
  "refetchIntervalInBackground",
  "refetchOnMount",
  "refetchOnReconnect",
  "refetchOnWindowFocus",
  "retry",
  "retryDelay",
  "retryOnMount",
  "throwOnError",
  "notifyOnChangeProps",
  "subscribed",
]);

const entriesSchema = v.record(v.string(), v.pipe(v.string(), v.regex(/\S/u)));

/**
 * Per resource-mutation contract, the query-key factories its write
 * invalidated before it moved onto `resourceMutation`. Recorded once from
 * the pre-migration census; a contract's list never changes afterwards, so
 * the migrated write is always checked against what it replaced.
 */
const migratedMutationTargetsSchema = v.record(
  v.string(),
  v.pipe(v.array(v.pipe(v.string(), v.regex(/\S/u))), v.minLength(1)),
);

const baselineSchema = v.object({
  entries: entriesSchema,
  migratedMutationTargets: migratedMutationTargetsSchema,
});

// Earlier revisions may predate the frozen migration targets.
const committedBaselineSchema = v.object({
  entries: entriesSchema,
  migratedMutationTargets: v.optional(migratedMutationTargetsSchema, {}),
});

type MigratedMutationTargets = v.InferOutput<
  typeof migratedMutationTargetsSchema
>;

/** Frozen targets may gain contracts, never change or lose one. */
export const checkMigratedMutationTargets = ({
  recorded,
  committed,
}: {
  recorded: MigratedMutationTargets;
  committed: MigratedMutationTargets | null;
}): string[] =>
  committed === null
    ? []
    : Object.entries(committed)
        .filter(
          ([mutation, targets]) =>
            JSON.stringify(recorded[mutation]) !== JSON.stringify(targets),
        )
        .map(([mutation]) => `Changed frozen migration targets: ${mutation}`)
        .toSorted(compareCodeUnit);

type Source = { file: string; text: string };
type Finding = {
  id: string;
  file: string;
  reason: string;
  disposition: "legacy" | "invalid-declaration";
  /** The guard whose rollout decides whether the finding counts, by the lines
   *  it is about; without one it always counts. */
  rollout?: { guard: string; lines: readonly number[] };
};
type ImportMap = Map<string, { module: string; imported: string }>;
/** A function value: what a binding or an export can name and a call runs. */
type FunctionNode = OxcFunction | ArrowFunctionExpression;
type Binding = {
  name: string;
  scope: Node;
  value?: Node;
  mutable: boolean;
  functionLike?: FunctionNode;
};
type ImportedConstantArgs = {
  module: ModuleIndex;
  identifier: Extract<Node, { type: "Identifier" }>;
  reference: Node;
  modules: ReadonlyMap<string, ModuleIndex>;
};

/** An imported constant's initializer, and whether no importer changes it. */
const importedConstant = ({
  module,
  identifier,
  reference,
  modules,
}: ImportedConstantArgs) => {
  if (localBinding(module, identifier.name, reference)) {
    return undefined;
  }
  const imported = module.imports.get(identifier.name);
  const owner = imported && importedModule(module, imported.module, modules);
  if (!owner) {
    return undefined;
  }
  const statement = owner.source.body
    .map(variableStatement)
    .find(
      (item) =>
        item?.exported === true &&
        declarationNamed(item.list, imported.imported) !== undefined,
    );
  const declaration =
    statement && declarationNamed(statement.list, imported.imported);
  if (declaration?.id.type !== "Identifier") {
    return undefined;
  }
  const resolved = unchangedOptionsBinding({
    module: owner,
    identifier: declaration.id,
    reference: declaration,
  });
  if (!resolved) {
    return undefined;
  }
  const isUnchanged = () => {
    for (const consumer of modules.values()) {
      for (const [name, candidate] of consumer.imports) {
        if (
          candidate.imported === imported.imported &&
          importedModule(consumer, candidate.module, modules) === owner &&
          importedReaderOptionsMutation(consumer, name)
        ) {
          return false;
        }
      }
    }
    return true;
  };
  return {
    module: owner,
    expression: resolved.expression,
    reference: resolved.reference,
    isUnchanged,
  };
};

type ConstantMemberArgs = Omit<ImportedConstantArgs, "identifier"> & {
  access: Node;
};

/** What `object.member` names, for a constant object nothing writes to. */
const constantMember = ({
  module,
  access,
  reference,
  modules,
}: ConstantMemberArgs):
  { module: ModuleIndex; expression: Node; reference: Node } | undefined => {
  const identifier = unwrap(accessObject(access));
  if (identifier.type !== "Identifier") {
    return undefined;
  }
  const local = unchangedOptionsBinding({ module, identifier, reference });
  const owner = local
    ? { module, ...local, isUnchanged: () => true }
    : importedConstant({ module, identifier, reference, modules });
  const name = accessName(access);
  if (!owner || !hasExactProperty(owner.expression, name)) {
    return undefined;
  }
  const expression = objectProperty(owner.expression, name);
  return expression && owner.isUnchanged()
    ? { module: owner.module, expression, reference: expression }
    : undefined;
};

type FactoryFunctionArgs = {
  module: ModuleIndex;
  expression: Node;
  reference: Node;
  modules: ReadonlyMap<string, ModuleIndex>;
  seen: Set<string>;
};
type TaggedReaderArgs = {
  module: ModuleIndex;
  expression: Node;
  reference: Node;
  names: ReadonlySet<string>;
  modules: ReadonlyMap<string, ModuleIndex>;
  seen: Set<string>;
};
type ModuleIndex = {
  file: string;
  source: Program;
  text: string;
  /** Each node's parent, which oxc leaves unset. */
  parents: ReadonlyMap<Node, Node>;
  /** 1-based line and UTF-16 column of an offset. */
  locate: (offset: number) => { line: number; column: number };
  /** Where each comment ending at an offset starts. */
  commentStarts: ReadonlyMap<number, number>;
  imports: ImportMap;
  /** Modules it loads with `import()`. */
  dynamicImports: Set<string>;
  bindings: Binding[];
};

// The check reads the TypeScript compiler's view of a module: an optional
// chain is no node of its own, a method is one node with its parameters and
// body, and a destructuring default or rest marks a parameter. The helpers
// below give oxc's tree that shape.

/** The indexed module each node belongs to, by node. */
const moduleOfNode = new WeakMap<Node, ModuleIndex>();
/** A node's parent in its indexed module. */
const rawParent = (node: Node): Node | undefined =>
  moduleOfNode.get(node)?.parents.get(node);

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "type") === "string";

/** A node's source text, as the compiler's `getText` reads it. */
const textOf = (node: Node): string =>
  (moduleOfNode.get(node)?.text ?? "").slice(node.start, node.end);

/** The node itself, or the expression an optional chain wraps. */
const bare = (node: Node): Node =>
  node.type === "ChainExpression" ? node.expression : node;

const isMethodContainer = (node: Node | undefined): boolean =>
  node?.type === "MethodDefinition" ||
  node?.type === "TSAbstractMethodDefinition" ||
  (node?.type === "Property" && (node.method || node.kind !== "init"));

/** Nodes with no counterpart in the compiler's tree: chains and method values. */
const isTransparent = (node: Node, parent: Node | undefined): boolean =>
  node.type === "ChainExpression" ||
  ((node.type === "FunctionExpression" ||
    node.type === "TSEmptyBodyFunctionExpression") &&
    parent !== undefined &&
    isMethodContainer(parent) &&
    Reflect.get(parent, "value") === node);

const parentOf = (node: Node): Node | undefined => {
  let parent = rawParent(node);
  while (parent !== undefined && isTransparent(parent, rawParent(parent))) {
    parent = rawParent(parent);
  }
  return parent;
};

/** Visit the children the compiler visits, in its order. */
const forEachChild = (node: Node, visit: (child: Node) => void): void => {
  const enter = (child: Node) => {
    if (child.type === "ChainExpression") {
      enter(child.expression);
    } else if (isTransparent(child, node)) {
      forEachChild(child, visit);
    } else {
      visit(child);
    }
  };
  for (const key of visitorKeys[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) {
          enter(item);
        }
      }
    } else if (isNode(value)) {
      enter(value);
    }
  }
};
const SIGNATURES: ReadonlySet<string> = new Set([
  "TSMethodSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
  "TSIndexSignature",
  "TSFunctionType",
  "TSConstructorType",
]);
/** Functions, methods, accessors, constructors and signatures. */
const isFunctionLike = (node: Node): boolean =>
  node.type === "FunctionDeclaration" ||
  node.type === "TSDeclareFunction" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression" ||
  isMethodContainer(node) ||
  SIGNATURES.has(node.type);
const isFunctionDeclaration = (node: Node): boolean =>
  node.type === "FunctionDeclaration" || node.type === "TSDeclareFunction";
/** An arrow function or a function expression. */
const isFunctionValue = (node: Node): node is FunctionNode =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";
const functionBody = (fn: FunctionNode): Node | undefined => {
  if (fn.type === "ArrowFunctionExpression") {
    return bare(fn.body);
  }
  return fn.body ?? undefined;
};

/** A plain identifier parameter: `x`, `x = 1`, `...x` or `private x`. */
const parameterName = (parameter: Node) => {
  const inner =
    parameter.type === "TSParameterProperty" ? parameter.parameter : parameter;
  let name: Node = inner;
  if (inner.type === "AssignmentPattern") {
    name = inner.left;
  } else if (inner.type === "RestElement") {
    name = inner.argument;
  }
  return name.type === "Identifier" ? name : undefined;
};
const isStringLiteral = (node: Node | undefined): node is StringLiteral =>
  node?.type === "Literal" && typeof node.value === "string";
const isNumericLiteral = (node: Node): boolean =>
  node.type === "Literal" && typeof node.value === "number";
const isBigIntLiteral = (node: Node): boolean =>
  node.type === "Literal" && typeof node.value === "bigint";
/** `null`, `true` and `false`: keywords, not literals, to the compiler. */
const isKeywordLiteral = (node: Node): boolean =>
  node.type === "Literal" &&
  (typeof node.value === "boolean" || node.raw === "null");
const isPropertyAccess = (node: Node): boolean =>
  node.type === "MemberExpression" && !node.computed;
const isElementAccess = (node: Node): boolean =>
  node.type === "MemberExpression" && node.computed;
/** A member read's object: `a` in `a.b` and `a[b]`. */
const accessObject = (node: Node): Node =>
  node.type === "MemberExpression" ? bare(node.object) : node;
/** A property read's name, `#name` for a private one. */
const accessName = (node: Node): string => {
  if (node.type !== "MemberExpression" || node.computed) {
    return "";
  }
  return node.property.type === "PrivateIdentifier"
    ? `#${node.property.name}`
    : node.property.name;
};
/** A call, or the construction of a reader such as `new QueryObserver`. */
type CallNode = CallExpression | Extract<Node, { type: "NewExpression" }>;
type IdentifierNode = Extract<Node, { type: "Identifier" }>;
const isCallNode = (node: Node): node is CallNode =>
  node.type === "CallExpression" || node.type === "NewExpression";
const calleeOf = (call: CallNode): Node => bare(call.callee);
const argumentsOf = (call: CallNode): Node[] =>
  call.arguments.map((argument) => bare(argument));

type Member = ObjectExpression["properties"][number];
const isSpreadMember = (member: Member): boolean =>
  member.type === "SpreadElement";
/** `key: value`, the compiler's property assignment. */
const isPropertyAssignment = (member: Member): member is ObjectProperty =>
  member.type === "Property" &&
  member.kind === "init" &&
  !member.method &&
  !member.shorthand;
const isShorthandMember = (member: Member): member is ObjectProperty =>
  member.type === "Property" && member.shorthand;
const isComputedMember = (member: Member): boolean =>
  member.type === "Property" && member.computed;
/** A property assignment's value, or a shorthand member's identifier. */
const memberValue = (member: ObjectProperty): Node => bare(member.value);
const spreadArgument = (member: Member): Node =>
  member.type === "SpreadElement" ? bare(member.argument) : member;
/** A member's static name: an identifier, a string or a number. */
const memberName = (member: Member): string | undefined => {
  if (member.type !== "Property" || member.computed) {
    return undefined;
  }
  const key = member.key;
  if (key.type === "Identifier") {
    return key.name;
  }
  if (key.type === "Literal" && typeof key.value === "string") {
    return key.value;
  }
  if (key.type === "Literal" && typeof key.value === "number") {
    return String(key.value);
  }
  return undefined;
};

/** A destructuring-free assignment target the compiler reads without parentheses. */
const assignedTarget = (node: Node): Node | undefined => {
  if (node.type === "AssignmentExpression") {
    // oxc drops parentheses around an assignment target; the compiler keeps them.
    return node.left.start === node.start ? node.left : undefined;
  }
  return undefined;
};
const updatedOperand = (node: Node): Node | undefined => {
  if (node.type !== "UpdateExpression") {
    return undefined;
  }
  const parenthesized = node.prefix
    ? node.argument.end !== node.end
    : node.argument.start !== node.start;
  return parenthesized ? undefined : node.argument;
};
/** The operand of `++`/`--`; a parenthesized one reads through the parentheses. */
const updatedExpression = (node: Node): Node | undefined =>
  node.type === "UpdateExpression" ? node.argument : undefined;

/** The compiler's whitespace: JavaScript's plus U+0085 and U+200B. */
const TRIVIA = /[\s\u0085\u200b]/u;
/** The compiler's start of a node, before its leading trivia. */
const tsPos = (module: ModuleIndex, node: Node): number => {
  if (node.type === "Program") {
    return 0;
  }
  if (node.type === "StaticBlock") {
    // The compiler's block starts after the `static` keyword.
    return node.start + "static".length;
  }
  const parent = rawParent(node);
  let position =
    (parent?.type === "ExportNamedDeclaration" ||
      parent?.type === "ExportDefaultDeclaration") &&
    parent.declaration === node
      ? parent.start
      : node.start;
  for (;;) {
    while (position > 0 && TRIVIA.test(module.text[position - 1] ?? "")) {
      position -= 1;
    }
    const comment = module.commentStarts.get(position);
    if (comment === undefined) {
      break;
    }
    position = comment;
  }
  return position === (module.source.hashbang?.end ?? -1) ? 0 : position;
};

const lexicalScope = (module: ModuleIndex, node: Node): Node => {
  for (
    let current = parentOf(node);
    current !== undefined && current.type !== "Program";
    current = parentOf(current)
  ) {
    if (
      current.type === "BlockStatement" ||
      current.type === "StaticBlock" ||
      isFunctionLike(current)
    ) {
      return current;
    }
  }
  return module.source;
};

/** An identifier a variable declaration, a catch clause's included, binds. */
const declaredName = (node: Node): string | undefined => {
  if (node.type === "VariableDeclarator") {
    return node.id.type === "Identifier" ? node.id.name : undefined;
  }
  const parent = rawParent(node);
  return node.type === "Identifier" &&
    parent?.type === "CatchClause" &&
    parent.param === node
    ? node.name
    : undefined;
};

const indexSource = ({ file, text }: Source): ModuleIndex => {
  // The compiler read `.tsx` as TSX and everything else as TypeScript.
  const parsed = parseSource(
    file.endsWith(".tsx") || /\.d\.[cm]?ts$/u.test(file)
      ? file
      : file.replace(/\.[^./]*$/u, ".ts"),
    text,
  );
  const source = parsed.program;
  const parents = parentMap(source);
  const module: ModuleIndex = {
    file,
    source,
    text,
    parents,
    locate: locator(text),
    commentStarts: new Map(
      parsed.comments.map((comment) => [comment.end, comment.start]),
    ),
    imports: new Map(),
    dynamicImports: new Set(),
    bindings: [],
  };
  moduleOfNode.set(source, module);
  for (const node of parents.keys()) {
    moduleOfNode.set(node, module);
    if (node.type === "ImportExpression" && isStringLiteral(node.source)) {
      module.dynamicImports.add(node.source.value);
    }
  }
  const { imports, bindings } = module;
  const visit = (node: Node) => {
    if (node.type === "ImportDeclaration") {
      const importedModule = node.source.value;
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportDefaultSpecifier") {
          imports.set(specifier.local.name, {
            module: importedModule,
            imported: "default",
          });
        } else if (specifier.type === "ImportSpecifier") {
          imports.set(specifier.local.name, {
            module: importedModule,
            imported:
              specifier.imported.type === "Identifier"
                ? specifier.imported.name
                : specifier.imported.value,
          });
        } else {
          imports.set(specifier.local.name, {
            module: importedModule,
            imported: "*",
          });
        }
      }
    }
    const declared = declaredName(node);
    if (declared !== undefined) {
      const list = rawParent(node);
      const binding: Binding = {
        name: declared,
        scope: lexicalScope(module, node),
        mutable:
          node.type !== "VariableDeclarator" ||
          list?.type !== "VariableDeclaration" ||
          list.kind !== "const",
      };
      const initializer =
        node.type === "VariableDeclarator" && node.init
          ? bare(node.init)
          : undefined;
      if (initializer) {
        binding.value = initializer;
        if (isFunctionValue(initializer)) {
          binding.functionLike = initializer;
        }
      }
      bindings.push(binding);
    }
    const owner = rawParent(node);
    const name = parameterName(node);
    if (
      name &&
      owner !== undefined &&
      (owner.type === "FunctionDeclaration" ||
        owner.type === "TSDeclareFunction" ||
        owner.type === "FunctionExpression" ||
        owner.type === "TSEmptyBodyFunctionExpression" ||
        owner.type === "ArrowFunctionExpression") &&
      (owner.params as readonly Node[]).includes(node)
    ) {
      bindings.push({
        name: name.name,
        scope: parentOf(node) ?? owner,
        mutable: true,
      });
    }
    if (node.type === "FunctionExpression" && node.id) {
      bindings.push({
        name: node.id.name,
        scope: node,
        mutable: false,
        value: node,
        functionLike: node,
      });
    }
    if (
      (node.type === "FunctionDeclaration" ||
        node.type === "TSDeclareFunction") &&
      node.id
    ) {
      bindings.push({
        name: node.id.name,
        scope: lexicalScope(module, node),
        mutable: true,
        functionLike: node,
      });
    } else if (node.type === "ClassDeclaration" && node.id) {
      bindings.push({
        name: node.id.name,
        scope: lexicalScope(module, node),
        mutable: true,
      });
    }
    forEachChild(node, visit);
  };
  visit(source);
  return module;
};

const unwrap = (input: Node): Node => {
  const node = bare(input);
  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSTypeAssertion"
  ) {
    return unwrap(node.expression);
  }
  return node;
};

const objectProperty = (object: Node, key: string): Node | undefined => {
  const value = unwrap(object);
  if (value.type !== "ObjectExpression") {
    return undefined;
  }
  const found = value.properties.find((item) =>
    isPropertyAssignment(item) || isShorthandMember(item)
      ? memberName(item) === key
      : false,
  );
  return found && (isPropertyAssignment(found) || isShorthandMember(found))
    ? memberValue(found)
    : undefined;
};

const hasExactProperty = (object: Node, key: string): boolean => {
  const value = unwrap(object);
  if (value.type !== "ObjectExpression") {
    return false;
  }
  return (
    !value.properties.some(
      (item) => isSpreadMember(item) || isComputedMember(item),
    ) &&
    value.properties.filter((item) => memberName(item) === key).length === 1
  );
};

const hasExactProperties = (object: Node, keys: readonly string[]): boolean => {
  const value = unwrap(object);
  if (
    value.type !== "ObjectExpression" ||
    value.properties.some(isSpreadMember)
  ) {
    return false;
  }
  const actual = value.properties.map((property) =>
    isPropertyAssignment(property) || isShorthandMember(property)
      ? memberName(property)
      : undefined,
  );
  const actualKeys = actual.filter((key): key is string => key !== undefined);
  return (
    actualKeys.length === actual.length &&
    JSON.stringify(actualKeys.toSorted(compareCodeUnit)) ===
      JSON.stringify(keys.toSorted(compareCodeUnit))
  );
};

const callName = (call: CallNode) => {
  const callee = unwrap(calleeOf(call));
  if (callee.type === "Identifier") {
    return callee.name;
  }
  if (isPropertyAccess(callee)) {
    return accessName(callee);
  }
  return undefined;
};

const localBinding = (
  module: ModuleIndex,
  name: string,
  reference: Node,
): Binding | undefined => {
  const scopes: Node[] = [];
  for (
    let scope: Node | undefined = reference;
    scope !== undefined;
    scope = parentOf(scope)
  ) {
    scopes.push(scope);
    if (scope.type === "Program") {
      break;
    }
  }
  return (
    module.bindings
      .filter(
        (binding) => binding.name === name && scopes.includes(binding.scope),
      )
      // A named expression's self-binding is outside its parameter environment.
      .toSorted(
        (left, right) =>
          scopes.indexOf(left.scope) - scopes.indexOf(right.scope) ||
          Number(left.functionLike === left.scope) -
            Number(right.functionLike === right.scope),
      )
      .at(0)
  );
};

const resolveLocal = (
  module: ModuleIndex,
  expression: Node,
  reference: Node = expression,
  seen = new Set<string>(),
): Node | undefined => {
  const current = unwrap(expression);
  if (current.type !== "Identifier") {
    return current;
  }
  if (seen.has(current.name)) {
    return undefined;
  }
  const binding = localBinding(module, current.name, reference);
  if (!binding) {
    return current;
  }
  if (!binding.value || binding.mutable) {
    return undefined;
  }
  seen.add(current.name);
  return resolveLocal(module, binding.value, binding.scope, seen);
};

const importedFrom = (
  module: ModuleIndex,
  expression: Node,
  exportName: string,
  expectedModule: string,
): boolean => {
  const resolved = resolveLocal(module, expression);
  if (resolved?.type !== "Identifier") {
    return false;
  }
  const imported = module.imports.get(resolved.name);
  return (
    imported?.imported === exportName && imported.module === expectedModule
  );
};

const canonicalCall = (
  module: ModuleIndex,
  call: CallNode,
  exportName: string,
): boolean =>
  importedFrom(
    module,
    calleeOf(call),
    exportName,
    exportName === READER_HELPER ? READER_HELPER_MODULE : HELPER_MODULE,
  );

/** A top-level variable statement's declaration list, exported or not. */
const variableStatement = (statement: Node) => {
  if (statement.type === "VariableDeclaration") {
    return { list: statement, exported: false };
  }
  if (
    statement.type === "ExportNamedDeclaration" &&
    statement.declaration?.type === "VariableDeclaration"
  ) {
    return { list: statement.declaration, exported: true };
  }
  return undefined;
};
const declarationNamed = (
  list: Extract<Node, { type: "VariableDeclaration" }>,
  name: string,
) =>
  list.declarations.find(
    (item) => item.id.type === "Identifier" && item.id.name === name,
  );

const resourceTypeNames = (text: string): Set<string> => {
  const source = parseSource(API_CONTRACT_MODULE, text).program;
  const declaration = source.body
    .map(variableStatement)
    .find(
      (statement) =>
        statement !== undefined &&
        declarationNamed(statement.list, "RESOURCE_TYPE") !== undefined,
    );
  if (!declaration) {
    return panic("RESOURCE_TYPE declaration is missing");
  }
  const binding = declarationNamed(declaration.list, "RESOURCE_TYPE");
  if (!binding?.init || unwrap(binding.init).type !== "ObjectExpression") {
    return panic("RESOURCE_TYPE is not a static object literal");
  }
  const resourceObject = unwrap(binding.init);
  if (resourceObject.type !== "ObjectExpression") {
    return panic("RESOURCE_TYPE is not a static object literal");
  }
  return new Set(
    resourceObject.properties.flatMap((property) =>
      isPropertyAssignment(property)
        ? [memberName(property)].filter(
            (name): name is string => name !== undefined,
          )
        : [],
    ),
  );
};

/** An array literal's elements; a hole is the compiler's omitted expression. */
const arrayElements = (node: Node): (Node | null)[] | undefined =>
  node.type === "ArrayExpression"
    ? node.elements.map((element) => (element ? bare(element) : null))
    : undefined;

const isResourceTypeMember = (
  module: ModuleIndex,
  element: Node | null,
  names: ReadonlySet<string>,
): boolean => {
  const value = element && unwrap(element);
  if (
    !value ||
    !isPropertyAccess(value) ||
    accessObject(value).type !== "Identifier"
  ) {
    return false;
  }
  return (
    names.has(accessName(value)) &&
    (importedFrom(
      module,
      accessObject(value),
      "RESOURCE_TYPE",
      API_CONTRACT_IMPORT,
    ) ||
      importedFrom(
        module,
        accessObject(value),
        "RESOURCE_TYPE",
        RESOURCE_REF_IMPORT,
      ))
  );
};

const isValidResourceList = (
  module: ModuleIndex,
  options: Node | undefined,
  names: ReadonlySet<string>,
): boolean => {
  if (
    !options ||
    unwrap(options).type !== "ObjectExpression" ||
    !hasExactProperty(options, "resources")
  ) {
    return false;
  }
  const resources = objectProperty(options, "resources");
  if (!resources) {
    return false;
  }
  const elements = arrayElements(unwrap(resources));
  if (
    !elements ||
    elements.length === 0 ||
    elements.some((element) => element?.type === "SpreadElement")
  ) {
    return false;
  }
  return elements.every((element) =>
    isResourceTypeMember(module, element, names),
  );
};

const isScopeObject = (object: Node): boolean => {
  if (!hasExactProperty(object, "type")) {
    return false;
  }
  const type = objectProperty(object, "type");
  if (!type) {
    return false;
  }
  const value = unwrap(type);
  if (!isStringLiteral(value)) {
    return false;
  }
  if (value.value === "organization") {
    const fields = ["type", "organizationId"];
    if (objectProperty(object, "userId")) {
      fields.push("userId");
    }
    return (
      hasExactProperties(object, fields) &&
      fields
        .slice(1)
        .every((field) => isReaderIdentity(objectProperty(object, field)))
    );
  }
  if (value.value === "user") {
    return (
      hasExactProperties(object, ["type", "userId"]) &&
      isReaderIdentity(objectProperty(object, "userId"))
    );
  }
  if (value.value === "current-session") {
    return hasExactProperties(object, ["type"]);
  }
  if (value.value === "workspace-set") {
    return (
      hasExactProperties(object, ["type", "workspaceIds"]) &&
      objectProperty(object, "workspaceIds") !== undefined
    );
  }
  return (
    value.value === "workspace" &&
    hasExactProperty(object, "workspaceId") &&
    objectProperty(object, "workspaceId") !== undefined
  );
};

const isReaderIdentity = (expression: Node | undefined): boolean => {
  if (expression === undefined) {
    return false;
  }
  const value = unwrap(expression);
  return (
    !isNumericLiteral(value) &&
    !isBigIntLiteral(value) &&
    !isKeywordLiteral(value) &&
    !(value.type === "Identifier" && value.name === "undefined") &&
    (!isStringLiteral(value) || value.value.length > 0)
  );
};

const isValidScopeObject = (scope: Node | undefined): boolean => {
  if (!scope) {
    return false;
  }
  const value = unwrap(scope);
  if (value.type === "ConditionalExpression") {
    return (
      isValidScopeObject(bare(value.consequent)) &&
      isValidScopeObject(bare(value.alternate))
    );
  }
  return value.type === "ObjectExpression" && isScopeObject(value);
};

/**
 * The contracts named by a reader's `keptCurrentBy`: writes of this client
 * that update the reader's cache in place, so their commit leaves it fresh.
 * A literal, non-empty list of distinct contract names; undefined when the
 * list is not one.
 */
const keptCurrentByNames = (config: Node): readonly string[] | undefined => {
  const list = objectProperty(config, "keptCurrentBy");
  if (!list) {
    return undefined;
  }
  const elements = arrayElements(unwrap(list));
  if (
    !elements ||
    elements.length === 0 ||
    elements.some((element) => element?.type === "SpreadElement")
  ) {
    return undefined;
  }
  const names = elements.map((element) => {
    const item = element ? unwrap(element) : undefined;
    return isStringLiteral(item) ? item.value : undefined;
  });
  const literal = names.filter((name): name is string => name !== undefined);
  return literal.length === names.length &&
    new Set(literal).size === literal.length
    ? literal
    : undefined;
};

const isValidHelperConfig = (
  module: ModuleIndex,
  config: Node | undefined,
  names: ReadonlySet<string>,
): boolean => {
  if (!config) {
    return false;
  }
  const metadata = unwrap(config);
  if (metadata.type === "ConditionalExpression") {
    return (
      isValidHelperConfig(module, bare(metadata.consequent), names) &&
      isValidHelperConfig(module, bare(metadata.alternate), names)
    );
  }
  const type = objectProperty(config, "type");
  if (type) {
    const value = unwrap(type);
    return (
      hasExactProperties(config, ["type"]) &&
      isStringLiteral(value) &&
      UNREFRESHED_READER_TYPES.has(value.value)
    );
  }
  const organizationReads = objectProperty(config, "organizationReads");
  const keptCurrent = objectProperty(config, "keptCurrentBy");
  const fields = ["resources", "scope"];
  if (keptCurrent) {
    fields.push("keptCurrentBy");
  }
  if (organizationReads) {
    fields.push("organizationReads");
  }
  return (
    hasExactProperties(config, fields) &&
    (!keptCurrent || keptCurrentByNames(config) !== undefined) &&
    (!organizationReads ||
      (hasExactProperties(organizationReads, ["organizationId", "resources"]) &&
        objectProperty(organizationReads, "organizationId") !== undefined &&
        isValidResourceList(module, organizationReads, names))) &&
    isValidResourceList(module, config, names) &&
    isValidScopeObject(objectProperty(config, "scope"))
  );
};

type MutationContract = { resources: string[]; writes: string[] };

/** Scopes the events of a matter reach. */
const MATTER_SCOPES: ReadonlySet<string> = new Set([
  "workspace",
  "workspace-set",
]);
const PUBLIC_TOKEN_SCOPE = "public-token";
const PUBLIC_ROUTE_PREFIX = "/public/";

/** Whether every write of a contract is a public route a link token opens. */
const isPublicTokenContract = ({ writes }: MutationContract) =>
  writes.length > 0 &&
  writes.every(
    (write) => write.split(" ").at(1)?.startsWith(PUBLIC_ROUTE_PREFIX) === true,
  );

const parseMutationContract = (
  module: ModuleIndex,
  property: Member,
  writesByKey: ReadonlyMap<string, Node>,
  names: ReadonlySet<string>,
): { key: string; contract: MutationContract } | undefined => {
  if (!isPropertyAssignment(property)) {
    return undefined;
  }
  const key = memberName(property);
  const value = unwrap(memberValue(property));
  if (!key || value.type !== "ObjectExpression") {
    return undefined;
  }
  const resourceExpression = objectProperty(value, "resources");
  const writesExpression = writesByKey.get(key);
  if (!resourceExpression || !writesExpression) {
    return undefined;
  }
  const resourceElements = arrayElements(unwrap(resourceExpression));
  const writeElements = arrayElements(unwrap(writesExpression));
  if (!resourceElements || !writeElements) {
    return undefined;
  }
  const resources: string[] = [];
  for (const resource of resourceElements) {
    const item = resource && unwrap(resource);
    if (!item || !isResourceTypeMember(module, item, names)) {
      return undefined;
    }
    resources.push(accessName(item));
  }
  const writes: string[] = [];
  for (const write of writeElements) {
    const item = write && unwrap(write);
    if (item?.type !== "ObjectExpression") {
      return undefined;
    }
    const method = objectProperty(item, "method");
    const route = objectProperty(item, "route");
    if (!method || !route) {
      return undefined;
    }
    const methodValue = unwrap(method);
    const routeValue = unwrap(route);
    if (!isStringLiteral(methodValue) || !isStringLiteral(routeValue)) {
      return undefined;
    }
    writes.push(`${methodValue.value.toUpperCase()} ${routeValue.value}`);
  }
  if (!resources.length || !writes.length) {
    return undefined;
  }
  return {
    key,
    contract: {
      resources: resources.toSorted(compareCodeUnit),
      writes: writes.toSorted(compareCodeUnit),
    },
  };
};

/** The object literal a module's top-level `const name = {...}` declares. */
const declaredObject = (
  module: ModuleIndex | undefined,
  name: string,
): ObjectExpression | undefined => {
  for (const statement of module?.source.body ?? []) {
    const variables = variableStatement(statement);
    if (!variables) {
      continue;
    }
    const binding = declarationNamed(variables.list, name);
    const value = binding?.init ? unwrap(binding.init) : undefined;
    if (value) {
      return value.type === "ObjectExpression" ? value : undefined;
    }
  }
  return undefined;
};

/**
 * Each contract's resources, from `RESOURCE_MUTATION_CONTRACTS`, with the
 * routes it writes, from `RESOURCE_MUTATION_WRITES` under the same key. Any
 * contract that cannot be read, or a key one side lacks, reads as no
 * contracts at all, so every contracted write is reported.
 */
const mutationContracts = (
  module: ModuleIndex | undefined,
  writesModule: ModuleIndex | undefined,
  names: ReadonlySet<string>,
): Map<string, MutationContract> => {
  const contractsObject = declaredObject(module, "RESOURCE_MUTATION_CONTRACTS");
  const writesObject = declaredObject(
    writesModule,
    RESOURCE_MUTATION_WRITES.name,
  );
  if (!module || !contractsObject || !writesObject) {
    return new Map();
  }
  const writesByKey = new Map<string, Node>();
  for (const property of writesObject.properties) {
    const key = isPropertyAssignment(property)
      ? memberName(property)
      : undefined;
    if (!key || !isPropertyAssignment(property) || writesByKey.has(key)) {
      return new Map();
    }
    writesByKey.set(key, memberValue(property));
  }
  if (writesByKey.size !== contractsObject.properties.length) {
    return new Map();
  }
  const result = new Map<string, MutationContract>();
  for (const property of contractsObject.properties) {
    const parsed = parseMutationContract(module, property, writesByKey, names);
    if (!parsed || result.has(parsed.key)) {
      return new Map();
    }
    result.set(parsed.key, parsed.contract);
  }
  return result;
};

type DeclaredMutation = MutationQueryCensus["declaredMutations"][number];

type MutationContractErrorArgs = {
  call: CallNode;
  entry: DeclaredMutation;
  contracts: ReadonlyMap<string, MutationContract>;
};

/** Which closed scope a resourceMutation names; a missing scope is a workspace write. */
const scopeKind = (scope: Node | undefined) => {
  if (scope === undefined) {
    return "workspace";
  }
  const type = objectProperty(scope, "type");
  const scopeType = type && unwrap(type);
  if (!scopeType || !isStringLiteral(scopeType)) {
    return "invalid";
  }
  if (
    ["workspace", "organization", PUBLIC_TOKEN_SCOPE].includes(
      scopeType.value,
    ) &&
    hasExactProperties(scope, ["type"])
  ) {
    return scopeType.value;
  }
  return scopeType.value === "organization-projection" &&
    hasExactProperties(scope, ["type", "userId", "organizationId"])
    ? scopeType.value
    : "invalid";
};

const mutationContractError = ({
  call,
  entry,
  contracts,
}: MutationContractErrorArgs): string | undefined => {
  const options = argumentsOf(call).at(0);
  if (
    !options ||
    !(
      hasExactProperties(options, ["mutation", "queryClient", "mutationFn"]) ||
      hasExactProperties(options, [
        "mutation",
        "queryClient",
        "mutationFn",
        "scope",
      ])
    )
  ) {
    return "resourceMutation options must contain mutation, queryClient, mutationFn, and optionally scope.";
  }
  const scope = scopeKind(objectProperty(options, "scope"));
  if (scope === "invalid") {
    return "resourceMutation scope must name a closed primary scope, an explicit organization projection identity, or a public token.";
  }
  const publicToken = scope === PUBLIC_TOKEN_SCOPE;
  const mutation = objectProperty(options, "mutation");
  if (!mutation) {
    return "resourceMutation mutation key must be a string literal.";
  }
  const mutationValue = unwrap(mutation);
  if (!isStringLiteral(mutationValue)) {
    return "resourceMutation mutation key must be a string literal.";
  }
  const contract = contracts.get(mutationValue.value);
  if (!contract) {
    return `resourceMutation names unknown contract ${mutationValue.value}.`;
  }
  // A public token write reaches only public routes, and a write to a public
  // route carries no member session to scope its invalidation.
  if (publicToken !== isPublicTokenContract(contract)) {
    return publicToken
      ? "A public token resourceMutation must name a contract whose writes are all public routes."
      : "A contract whose writes are public routes must use the public token scope.";
  }
  if (entry.unresolved.length > 0) {
    return "resourceMutation write analysis has unresolved operations.";
  }
  const observedWrites = entry.writes
    .map(({ method, route }) => `${method.toUpperCase()} ${route}`)
    .toSorted(compareCodeUnit);
  if (JSON.stringify(observedWrites) !== JSON.stringify(contract.writes)) {
    return "resourceMutation route does not match its registered contract.";
  }
  if (
    objectProperty(options, "queryClient") === undefined ||
    objectProperty(options, "mutationFn") === undefined
  ) {
    return "resourceMutation requires queryClient and mutationFn.";
  }
  return undefined;
};

type MutationOptionsShape = {
  properties: readonly (readonly [string, Node])[];
};

type MutationOptionsShapeArgs = {
  module: ModuleIndex;
  expression: Node;
  reference?: Node;
  seen?: Set<Binding>;
};

const optionsAliasRoot = (expression: Node) => {
  let root = unwrap(expression);
  while (isPropertyAccess(root) || isElementAccess(root)) {
    root = unwrap(accessObject(root));
  }
  return root.type === "Identifier" ? root : undefined;
};

const OBJECT_MUTATORS = new Set(["assign", "defineProperty", "setPrototypeOf"]);

const hasBindingPropertyMutation = (module: ModuleIndex, binding: Binding) => {
  const aliases = new Set([binding]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of module.bindings) {
      if (aliases.has(candidate) || !candidate.value) {
        continue;
      }
      const root = optionsAliasRoot(candidate.value);
      const source = root
        ? localBinding(module, root.name, candidate.scope)
        : undefined;
      if (source && aliases.has(source)) {
        aliases.add(candidate);
        changed = true;
      }
    }
  }
  const refersToAlias = (expression: Node, reference: Node) => {
    const root = optionsAliasRoot(expression);
    if (!root) {
      return false;
    }
    const resolved = localBinding(module, root.name, reference);
    return resolved !== undefined && aliases.has(resolved);
  };
  const assignsAlias = (node: Node) => {
    const assigned = assignedTarget(node);
    if (assigned === undefined) {
      return false;
    }
    if (assigned.type === "Identifier") {
      return refersToAlias(assigned, assigned);
    }
    return (
      (isPropertyAccess(assigned) || isElementAccess(assigned)) &&
      refersToAlias(accessObject(assigned), assigned)
    );
  };
  const deletesAliasMember = (node: Node) => {
    if (node.type !== "UnaryExpression" || node.operator !== "delete") {
      return false;
    }
    const target = bare(node.argument);
    return (
      (isPropertyAccess(target) || isElementAccess(target)) &&
      refersToAlias(accessObject(target), target)
    );
  };
  const mutatesThroughObject = (node: Node) => {
    if (node.type !== "CallExpression") {
      return false;
    }
    const callee = calleeOf(node);
    const firstArgument = argumentsOf(node).at(0);
    return (
      isPropertyAccess(callee) &&
      textOf(accessObject(callee)) === "Object" &&
      OBJECT_MUTATORS.has(accessName(callee)) &&
      firstArgument !== undefined &&
      refersToAlias(firstArgument, node)
    );
  };
  let mutated = false;
  const visit = (node: Node) => {
    const operand = updatedExpression(node);
    if (
      assignsAlias(node) ||
      (operand !== undefined && refersToAlias(operand, node)) ||
      deletesAliasMember(node) ||
      mutatesThroughObject(node)
    ) {
      mutated = true;
      return;
    }
    forEachChild(node, visit);
  };
  visit(module.source);
  return mutated;
};

type UnchangedOptionsBindingArgs = {
  module: ModuleIndex;
  identifier: Extract<Node, { type: "Identifier" }>;
  reference: Node;
};

const unchangedOptionsBinding = ({
  module,
  identifier,
  reference,
}: UnchangedOptionsBindingArgs) => {
  const binding = localBinding(module, identifier.name, reference);
  if (
    !binding?.value ||
    binding.mutable ||
    hasBindingPropertyMutation(module, binding)
  ) {
    return undefined;
  }
  return { binding, expression: binding.value, reference: binding.scope };
};

type TaggedSpreadStatus = "unresolved" | "untagged" | "tagged" | "invalid";
type TaggedSpreadValidationArgs = {
  module: ModuleIndex;
  expression: Node;
  reference: Node;
  isTaggedSpread: (expression: Node, reference: Node) => boolean;
  seen?: Set<Binding>;
};

/** Prove every override key without granting credit for an untagged source. */
const isReaderOverrideSpread = (expression: Node): boolean => {
  const value = unwrap(expression);
  if (value.type === "ConditionalExpression") {
    return [bare(value.consequent), bare(value.alternate)].every(
      isReaderOverrideSpread,
    );
  }
  return (
    value.type === "ObjectExpression" &&
    value.properties.every((property) => {
      if (isSpreadMember(property)) {
        return isReaderOverrideSpread(spreadArgument(property));
      }
      return (
        !isComputedMember(property) &&
        READER_SPREAD_OVERRIDES.has(memberName(property) ?? "")
      );
    })
  );
};

const validateTaggedSpreadOverrides = ({
  module,
  expression,
  reference,
  isTaggedSpread,
  seen = new Set<Binding>(),
}: TaggedSpreadValidationArgs): TaggedSpreadStatus => {
  const value = unwrap(expression);
  if (value.type === "Identifier") {
    const resolved = unchangedOptionsBinding({
      module,
      identifier: value,
      reference,
    });
    if (!resolved || seen.has(resolved.binding)) {
      return "unresolved";
    }
    return validateTaggedSpreadOverrides({
      module,
      expression: resolved.expression,
      reference: resolved.reference,
      isTaggedSpread,
      seen: new Set(seen).add(resolved.binding),
    });
  }
  if (value.type !== "ObjectExpression") {
    return "unresolved";
  }
  // The declared options bring their own key and function only if nothing else
  // in the literal can stand in for them, before or after the spread.
  let tagged = false;
  let hasOwnOptions = false;
  for (const property of value.properties) {
    if (!isSpreadMember(property)) {
      hasOwnOptions ||=
        isComputedMember(property) ||
        !READER_SPREAD_OVERRIDES.has(memberName(property) ?? "");
      continue;
    }
    const spread = spreadArgument(property);
    if (isReaderOverrideSpread(spread)) {
      continue;
    }
    const nested = validateTaggedSpreadOverrides({
      module,
      expression: spread,
      reference: property,
      isTaggedSpread,
      seen: new Set(seen),
    });
    if (nested === "invalid") {
      return "invalid";
    }
    if (!tagged && (nested === "tagged" || isTaggedSpread(spread, property))) {
      tagged = true;
    } else {
      hasOwnOptions = true;
    }
  }
  if (tagged && hasOwnOptions) {
    return "invalid";
  }
  return tagged ? "tagged" : "untagged";
};

const mutationOptionsShape = ({
  module,
  expression,
  reference = expression,
  seen = new Set<Binding>(),
}: MutationOptionsShapeArgs): MutationOptionsShape | undefined => {
  const value = unwrap(expression);
  if (value.type === "Identifier") {
    const resolved = unchangedOptionsBinding({
      module,
      identifier: value,
      reference,
    });
    if (!resolved || seen.has(resolved.binding)) {
      return undefined;
    }
    const next = new Set(seen);
    next.add(resolved.binding);
    return mutationOptionsShape({
      module,
      expression: resolved.expression,
      reference: resolved.reference,
      seen: next,
    });
  }
  if (value.type !== "ObjectExpression") {
    return undefined;
  }
  const properties: (readonly [string, Node])[] = [];
  for (const property of value.properties) {
    if (isSpreadMember(property)) {
      const spread = mutationOptionsShape({
        module,
        expression: spreadArgument(property),
        reference: property,
        seen: new Set(seen),
      });
      if (!spread) {
        return undefined;
      }
      pushEach(properties, spread.properties);
      continue;
    }
    if (isPropertyAssignment(property) || isShorthandMember(property)) {
      const key = memberName(property);
      if (!key) {
        return undefined;
      }
      properties.push([key, memberValue(property)]);
      continue;
    }
    return undefined;
  }
  return { properties };
};

const hasNestedMutationHelper = (
  module: ModuleIndex,
  call: CallNode,
): boolean => {
  const nestedHelpers = new Set<CallExpression>();
  const visit = (node: Node) => {
    if (
      node.type === "CallExpression" &&
      canonicalCall(module, node, MUTATION_HELPER)
    ) {
      nestedHelpers.add(node);
    }
    forEachChild(node, visit);
  };
  visit(call);
  return nestedHelpers.size > 0;
};

const validateResourceMutationOptOut = ({
  resource,
  entry,
  contracts,
}: {
  resource: Node;
  entry: DeclaredMutation;
  contracts: ReadonlyMap<string, MutationContract>;
}): string | undefined => {
  const typeProperty = objectProperty(resource, "type");
  const typeValue = typeProperty && unwrap(typeProperty);
  const reasonProperty = objectProperty(resource, "reason");
  const reasonValue = reasonProperty && unwrap(reasonProperty);
  if (
    !hasExactProperties(resource, ["type", "reason"]) ||
    !typeValue ||
    !isStringLiteral(typeValue) ||
    typeValue.value !== "none" ||
    !reasonValue ||
    !isStringLiteral(reasonValue) ||
    !/\S/u.test(reasonValue.value)
  ) {
    return 'useResourceMutation opt-out resource must be { type: "none", reason: "..." } with a non-empty string literal reason.';
  }
  if (entry.unresolved.length > 0) {
    return 'useResourceMutation with resource { type: "none" } has unresolved operations.';
  }
  const observedWrites = new Set(
    entry.writes.map(({ method, route }) => `${method.toUpperCase()} ${route}`),
  );
  if (
    [...contracts.values()].some(({ writes }) =>
      writes.some((write) => observedWrites.has(write)),
    )
  ) {
    return 'useResourceMutation with resource { type: "none" } cannot write to a registered resource contract route.';
  }
  return undefined;
};

const validateResourceMutationContract = ({
  resource,
  entry,
  contracts,
}: {
  resource: Node;
  entry: DeclaredMutation;
  contracts: ReadonlyMap<string, MutationContract>;
}): string | undefined => {
  if (!(
    hasExactProperties(resource, ["mutation"]) ||
    hasExactProperties(resource, ["mutation", "scope"])
  )) {
    return 'useResourceMutation resource must contain mutation and optionally scope, or { type: "none", reason }.';
  }
  const scope = scopeKind(objectProperty(resource, "scope"));
  if (scope === "invalid") {
    return "useResourceMutation scope must name a closed primary scope, an explicit organization projection identity, or a public token.";
  }
  const publicToken = scope === PUBLIC_TOKEN_SCOPE;
  const mutation = objectProperty(resource, "mutation");
  const mutationValue = mutation && unwrap(mutation);
  if (!mutationValue || !isStringLiteral(mutationValue)) {
    return "useResourceMutation mutation key must be a string literal.";
  }
  const contract = contracts.get(mutationValue.value);
  if (!contract) {
    return `useResourceMutation names unknown contract ${mutationValue.value}.`;
  }
  if (publicToken !== isPublicTokenContract(contract)) {
    return publicToken
      ? "A public token useResourceMutation must name a contract whose writes are all public routes."
      : "A contract whose writes are public routes must use the public token scope.";
  }
  if (entry.unresolved.length > 0) {
    return "useResourceMutation write analysis has unresolved operations.";
  }
  const observedWrites = entry.writes
    .map(({ method, route }) => `${method.toUpperCase()} ${route}`)
    .toSorted(compareCodeUnit);
  if (JSON.stringify(observedWrites) !== JSON.stringify(contract.writes)) {
    return "useResourceMutation route does not match its registered contract.";
  }
  return undefined;
};

const validateResourceMutationHook = ({
  module,
  call,
  entry,
  contracts,
}: {
  module: ModuleIndex;
  call: CallNode;
  entry: DeclaredMutation;
  contracts: ReadonlyMap<string, MutationContract>;
}): string | undefined => {
  const options = argumentsOf(call).at(0);
  if (hasNestedMutationHelper(module, call)) {
    return "useResourceMutation wraps mutationFn automatically and must not nest resourceMutation.";
  }
  const shape = options
    ? mutationOptionsShape({ module, expression: options, reference: call })
    : undefined;
  const orderedResources =
    shape?.properties.filter(([key]) => key === "resource") ?? [];
  const orderedMutationFunctions =
    shape?.properties.filter(([key]) => key === "mutationFn") ?? [];
  const resourceEntry =
    orderedResources.length === 1 ? orderedResources[0] : undefined;
  const mutationFnEntry =
    orderedMutationFunctions.length === 1
      ? orderedMutationFunctions[0]
      : undefined;
  if (!resourceEntry || !mutationFnEntry) {
    return "useResourceMutation requires a single explicit resource declaration and mutationFn.";
  }
  const resource = resolveLocal(module, resourceEntry[1]);
  if (!resource) {
    return "useResourceMutation resource declaration must be statically resolvable.";
  }
  return objectProperty(resource, "type") !== undefined
    ? validateResourceMutationOptOut({ resource, entry, contracts })
    : validateResourceMutationContract({ resource, entry, contracts });
};

const callIndexes = new WeakMap<ModuleIndex, Map<number, CallNode[]>>();
/** A module's calls by the offset they start at, outermost first. */
const callsByStart = (module: ModuleIndex): Map<number, CallNode[]> => {
  const cached = callIndexes.get(module);
  if (cached) {
    return cached;
  }
  const calls = new Map<number, CallNode[]>();
  const visit = (node: Node) => {
    if (isCallNode(node)) {
      calls.set(node.start, [...(calls.get(node.start) ?? []), node]);
    }
    forEachChild(node, visit);
  };
  visit(module.source);
  callIndexes.set(module, calls);
  return calls;
};

const findCall = (
  module: ModuleIndex,
  location: { line: number; column: number; callee: string },
): CallNode | undefined => {
  const starts = lineStarts(module.text);
  if (location.line < 1 || location.line > starts.length) {
    return undefined;
  }
  // The column bound splits on LF and CRLF only, as the compiler-based check did.
  const lineText = module.text.split(/\r?\n/u)[location.line - 1];
  if (
    lineText === undefined ||
    location.column < 1 ||
    location.column > lineText.length + 1
  ) {
    return undefined;
  }
  const lineStart = starts[location.line - 1] ?? 0;
  const start = lineStart + location.column - 1;
  const nextLineStart = starts[location.line];
  if (
    nextLineStart === undefined
      ? start > module.text.length
      : start >= nextLineStart
  ) {
    // The compiler asserts a position within its line.
    return panic("Debug Failure. False expression.");
  }
  return callsByStart(module)
    .get(start)
    ?.findLast(
      (call) =>
        textOf(calleeOf(call)).replace(/\s+/gu, " ").trim() === location.callee,
    );
};

const declaredMutationFindings = (
  entries: readonly DeclaredMutation[],
  indexed: ReadonlyMap<string, ModuleIndex>,
  contracts: ReadonlyMap<string, MutationContract>,
): Finding[] =>
  entries.flatMap((entry) => {
    const module = indexed.get(entry.file);
    const call = module && findCall(module, entry);
    let reason: string | undefined;
    if (!module || !call) {
      reason = "Mutation call location could not be resolved from its census.";
    } else if (entry.owner === MUTATION_HOOK_HELPER) {
      reason = validateResourceMutationHook({ module, call, entry, contracts });
    } else {
      reason = mutationContractError({ call, entry, contracts });
    }
    return reason === undefined
      ? []
      : [
          {
            id: `${entry.id}:mutation`,
            file: entry.file,
            reason,
            disposition: "invalid-declaration",
          },
        ];
  });

const enclosingFunctionName = (node: Node): string | undefined => {
  for (
    let current = parentOf(node);
    current !== undefined && current.type !== "Program";
    current = parentOf(current)
  ) {
    if (
      (current.type === "FunctionDeclaration" ||
        current.type === "TSDeclareFunction" ||
        current.type === "FunctionExpression") &&
      current.id
    ) {
      return current.id.name;
    }
    if (
      current.type === "VariableDeclarator" &&
      current.id.type === "Identifier"
    ) {
      return current.id.name;
    }
    const owner = rawParent(current);
    const member =
      owner?.type === "ObjectExpression"
        ? owner.properties.find((item) => item === current)
        : undefined;
    if (
      member &&
      isPropertyAssignment(member) &&
      memberValue(member) === node
    ) {
      return memberName(member);
    }
  }
  return undefined;
};

const wrappedReaderCall = (
  module: ModuleIndex,
  reader: CallNode,
  names: ReadonlySet<string>,
): boolean => {
  for (
    let current = parentOf(reader);
    current !== undefined && current.type !== "Program";
    current = parentOf(current)
  ) {
    if (current.type !== "CallExpression") {
      continue;
    }
    const first = argumentsOf(current).at(0);
    if (!first || !isWithin(reader, first)) {
      continue;
    }
    if (!canonicalCall(module, current, READER_HELPER)) {
      continue;
    }
    return isValidHelperConfig(module, argumentsOf(current).at(1), names);
  }
  return false;
};

const isWithin = (node: Node, ancestor: Node): boolean => {
  for (
    let current: Node | undefined = node;
    current !== undefined && current.type !== "Program";
    current = parentOf(current)
  ) {
    if (current === ancestor) {
      return true;
    }
  }
  return false;
};

const importedModule = (
  module: ModuleIndex,
  imported: string,
  modules: ReadonlyMap<string, ModuleIndex>,
): ModuleIndex | undefined => {
  let base: string | undefined;
  if (imported.startsWith("@/")) {
    base = path.posix.join("apps/web/src", imported.slice(2));
  } else if (imported.startsWith(".")) {
    base = path.posix.join(path.posix.dirname(module.file), imported);
  }
  if (!base) {
    return undefined;
  }
  const withoutJsExtension = base.replace(/\.[cm]?jsx?$/u, "");
  return [
    base,
    `${withoutJsExtension}.ts`,
    `${withoutJsExtension}.tsx`,
    `${withoutJsExtension}/index.ts`,
    `${withoutJsExtension}/index.tsx`,
  ]
    .map((file) => modules.get(file))
    .find((candidate) => candidate !== undefined);
};

/** The declaration a top-level `export` statement carries. */
const exportedDeclaration = (statement: Node): Node | undefined =>
  (statement.type === "ExportNamedDeclaration" ||
    statement.type === "ExportDefaultDeclaration") &&
  statement.declaration
    ? statement.declaration
    : undefined;

const exportedFunction = (
  module: ModuleIndex,
  name: string,
  seen = new Set<string>(),
): FunctionNode | undefined => {
  if (seen.has(name)) {
    return undefined;
  }
  seen.add(name);
  for (const statement of module.source.body) {
    const declaration = exportedDeclaration(statement);
    if (!declaration) {
      continue;
    }
    if (
      (declaration.type === "FunctionDeclaration" ||
        declaration.type === "TSDeclareFunction") &&
      declaration.id?.name === name
    ) {
      return hasIdentifierAssignment(module.source, name)
        ? undefined
        : declaration;
    }
    if (declaration.type !== "VariableDeclaration") {
      continue;
    }
    const variable = declarationNamed(declaration, name);
    if (!variable?.init) {
      continue;
    }
    if (declaration.kind !== "const") {
      return undefined;
    }
    const initializer = unwrap(variable.init);
    if (isFunctionValue(initializer)) {
      return initializer;
    }
    if (initializer.type === "Identifier") {
      return exportedFunction(module, initializer.name, seen);
    }
  }
  return undefined;
};

const hasIdentifierAssignment = (source: Program, name: string): boolean => {
  let reassigned = false;
  const visit = (node: Node) => {
    const assigned = assignedTarget(node);
    if (assigned?.type === "Identifier" && assigned.name === name) {
      reassigned = true;
    }
    const operand = updatedOperand(node);
    if (operand?.type === "Identifier" && operand.name === name) {
      reassigned = true;
    }
    if (!reassigned) {
      forEachChild(node, visit);
    }
  };
  visit(source);
  return reassigned;
};

const factoryFunction = ({
  module,
  expression,
  reference,
  modules,
  seen,
}: FactoryFunctionArgs):
  { module: ModuleIndex; functionLike: FunctionNode } | undefined => {
  const callee = unwrap(expression);
  if (isPropertyAccess(callee)) {
    const member = constantMember({
      module,
      access: callee,
      reference,
      modules,
    });
    if (!member) {
      return undefined;
    }
    const key = `${member.module.file}:member:${String(tsPos(member.module, member.expression))}`;
    return seen.has(key)
      ? undefined
      : factoryFunction({ ...member, modules, seen: new Set(seen).add(key) });
  }
  if (callee.type !== "Identifier") {
    return undefined;
  }
  const binding = localBinding(module, callee.name, reference);
  if (binding) {
    if (binding.functionLike) {
      if (binding.mutable && !isFunctionDeclaration(binding.functionLike)) {
        return undefined;
      }
      if (
        isFunctionDeclaration(binding.functionLike) &&
        hasIdentifierAssignment(module.source, callee.name)
      ) {
        return undefined;
      }
      return { module, functionLike: binding.functionLike };
    }
    if (binding.mutable) {
      return undefined;
    }
    if (!binding.value) {
      return undefined;
    }
    const initializer = unwrap(binding.value);
    if (isFunctionValue(initializer)) {
      return { module, functionLike: initializer };
    }
    if (initializer.type === "Identifier") {
      const key = `${module.file}:${initializer.name}:${String(tsPos(module, binding.scope))}`;
      if (seen.has(key)) {
        return undefined;
      }
      seen.add(key);
      return factoryFunction({
        module,
        expression: initializer,
        reference: binding.scope,
        modules,
        seen,
      });
    }
    return undefined;
  }
  const imported = module.imports.get(callee.name);
  if (
    !imported ||
    imported.imported === "*" ||
    imported.imported === "default"
  ) {
    return undefined;
  }
  const target = importedModule(module, imported.module, modules);
  const functionLike = target && exportedFunction(target, imported.imported);
  return target && functionLike ? { module: target, functionLike } : undefined;
};

/** A function's identity across modules, as the compiler's offsets give it. */
const functionKey = (module: ModuleIndex, functionLike: FunctionNode) =>
  `${module.file}:${String(tsPos(module, functionLike))}:${String(functionLike.end)}`;

type TaggedFactoryArgs = Omit<
  FactoryFunctionArgs,
  "expression" | "reference"
> & {
  functionLike: FunctionNode;
  names: ReadonlySet<string>;
};
/** What a function returns, or nothing if a path can end without a value. */
const returnedExpressions = (
  functionLike: FunctionNode,
): Node[] | undefined => {
  const body = functionBody(functionLike);
  if (!body) {
    return undefined;
  }
  if (body.type !== "BlockStatement") {
    return [body];
  }
  const returned: (Node | null)[] = [];
  const collect = (node: Node) => {
    if (isFunctionLike(node) && node !== functionLike) {
      return;
    }
    if (node.type === "ReturnStatement") {
      returned.push(node.argument ? bare(node.argument) : null);
      return;
    }
    forEachChild(node, collect);
  };
  collect(body);
  const expressions = returned.filter((item) => item !== null);
  return body.body.at(-1)?.type === "ReturnStatement" &&
    expressions.length === returned.length
    ? expressions
    : undefined;
};

const functionReturnsTaggedReader = ({
  module,
  functionLike,
  names,
  modules,
  seen,
}: TaggedFactoryArgs): boolean =>
  returnedExpressions(functionLike)?.every((expression) =>
    isTaggedReaderValue({
      module,
      expression,
      reference: expression,
      names,
      modules,
      seen: new Set(seen),
    }),
  ) === true;

type ForwardedReaderOptionsArgs = {
  module: ModuleIndex;
  expression: Node;
  reference: Node;
  parameter: Node;
  modules: ReadonlyMap<string, ModuleIndex>;
  seen: Set<Binding>;
};

const forwardsReaderOptions = ({
  module,
  expression,
  reference,
  parameter,
  modules,
  seen,
}: ForwardedReaderOptionsArgs): boolean => {
  const value = unwrap(expression);
  if (value.type === "Identifier") {
    const parameterBinding = localBinding(module, value.name, reference);
    // A default or a rest would read options the caller did not give.
    if (
      parameter.type === "Identifier" &&
      value.name === parameter.name &&
      parameterBinding !== undefined &&
      parameterBinding.scope === parentOf(parameter) &&
      !hasBindingPropertyMutation(module, parameterBinding)
    ) {
      return true;
    }
    const resolved = unchangedOptionsBinding({
      module,
      identifier: value,
      reference,
    });
    if (!resolved || seen.has(resolved.binding)) {
      return false;
    }
    return forwardsReaderOptions({
      module,
      expression: resolved.expression,
      reference: resolved.reference,
      parameter,
      modules,
      seen: new Set(seen).add(resolved.binding),
    });
  }
  if (value.type === "ConditionalExpression") {
    return [bare(value.consequent), bare(value.alternate)].every((branch) =>
      forwardsReaderOptions({
        module,
        expression: branch,
        reference,
        parameter,
        modules,
        seen: new Set(seen),
      }),
    );
  }
  if (value.type === "CallExpression") {
    const argument = argumentsOf(value).at(0);
    const target = factoryFunction({
      module,
      expression: calleeOf(value),
      reference: value,
      modules,
      seen: new Set(),
    });
    return (
      argument !== undefined &&
      target !== undefined &&
      returnsItsOptions({ ...target, modules }) &&
      forwardsReaderOptions({
        module,
        expression: argument,
        reference: value,
        parameter,
        modules,
        seen: new Set(seen),
      })
    );
  }
  if (value.type !== "ObjectExpression") {
    return false;
  }
  return (
    validateTaggedSpreadOverrides({
      module,
      expression: value,
      reference,
      isTaggedSpread: (spread, spreadReference) =>
        forwardsReaderOptions({
          module,
          expression: spread,
          reference: spreadReference,
          parameter,
          modules,
          seen: new Set(seen),
        }),
    }) === "tagged"
  );
};

type ReturnsItsOptionsArgs = RunFunction & {
  modules: ReadonlyMap<string, ModuleIndex>;
};

/**
 * Whether every way out of a function hands on the options it was given. A
 * return that calls another function is not followed.
 */
const returnsItsOptions = ({
  module,
  functionLike,
  modules,
}: ReturnsItsOptionsArgs): boolean => {
  const parameter = functionLike.params.at(0);
  return (
    parameter !== undefined &&
    returnedExpressions(functionLike)?.every(
      (expression) =>
        unwrap(expression).type !== "CallExpression" &&
        forwardsReaderOptions({
          module,
          expression,
          reference: expression,
          parameter,
          modules,
          seen: new Set(),
        }),
    ) === true
  );
};

type WrapperForwardsReaderOptionsArgs = {
  module: ModuleIndex;
  functionLike: FunctionNode;
  modules: ReadonlyMap<string, ModuleIndex>;
  seen: Set<string>;
};

const wrapperForwardsReaderOptions = ({
  module,
  functionLike,
  modules,
  seen,
}: WrapperForwardsReaderOptionsArgs): boolean | undefined => {
  const parameter = functionLike.params.at(0);
  const body = functionBody(functionLike);
  if (!body) {
    return undefined;
  }
  const readerForwards: boolean[] = [];
  const visit = (node: Node) => {
    if (readerForwards.includes(false)) {
      return;
    }
    if (isFunctionLike(node) && node !== functionLike) {
      return;
    }
    if (!isCallNode(node)) {
      forEachChild(node, visit);
      return;
    }
    const input = READER_INPUTS.get(callName(node) ?? "");
    if (input) {
      const options = argumentsOf(node).at(input.argument);
      readerForwards.push(
        input.shape === "options" &&
          parameter !== undefined &&
          parameterName(parameter) !== undefined &&
          options !== undefined &&
          forwardsReaderOptions({
            module,
            expression: options,
            reference: node,
            parameter,
            modules,
            seen: new Set(),
          }),
      );
      return;
    }
    const target = factoryFunction({
      module,
      expression: calleeOf(node),
      reference: node,
      modules,
      seen: new Set(),
    });
    if (target) {
      const argument = argumentsOf(node).at(0);
      const key = functionKey(target.module, target.functionLike);
      const nestedForwards = !seen.has(key)
        ? wrapperForwardsReaderOptions({
            module: target.module,
            functionLike: target.functionLike,
            modules,
            seen: new Set(seen).add(key),
          })
        : false;
      if (nestedForwards !== undefined) {
        readerForwards.push(
          nestedForwards &&
            parameter !== undefined &&
            parameterName(parameter) !== undefined &&
            argument !== undefined &&
            forwardsReaderOptions({
              module,
              expression: argument,
              reference: node,
              parameter,
              modules,
              seen: new Set(),
            }),
        );
      }
      return;
    }
    forEachChild(node, visit);
  };
  visit(body);
  return readerForwards.length > 0 ? readerForwards.every(Boolean) : undefined;
};

/** Imports are immutable bindings, but their option objects must remain unchanged. */
const importedReaderOptionsMutation = (
  module: ModuleIndex,
  name: string,
): boolean => {
  const binding: Binding = { name, scope: module.source, mutable: false };
  return hasBindingPropertyMutation(
    { ...module, bindings: [...module.bindings, binding] },
    binding,
  );
};

const importedReaderOptions = ({
  module,
  identifier,
  reference,
  modules,
}: ImportedConstantArgs):
  { module: ModuleIndex; expression: Node; reference: Node } | undefined => {
  const constant = importedConstant({
    module,
    identifier,
    reference,
    modules,
  });
  // Only an actual canonical construction earns imported-constant ownership.
  // Re-exports and opaque initializer factories remain unresolved.
  const initializer = constant && unwrap(constant.expression);
  return constant &&
    initializer?.type === "CallExpression" &&
    canonicalCall(constant.module, initializer, READER_HELPER) &&
    constant.isUnchanged()
    ? {
        module: constant.module,
        expression: constant.expression,
        reference: constant.reference,
      }
    : undefined;
};

const isTaggedReaderValue = ({
  module,
  expression,
  reference,
  names,
  modules,
  seen,
}: TaggedReaderArgs): boolean => {
  const value = unwrap(expression);
  if (value.type === "Identifier") {
    const resolved = unchangedOptionsBinding({
      module,
      identifier: value,
      reference,
    });
    if (!resolved) {
      const imported = importedReaderOptions({
        module,
        identifier: value,
        reference,
        modules,
      });
      if (!imported) {
        return false;
      }
      const key = `${imported.module.file}:imported-options:${String(tsPos(imported.module, imported.reference))}`;
      return (
        !seen.has(key) &&
        isTaggedReaderValue({
          ...imported,
          names,
          modules,
          seen: new Set(seen).add(key),
        })
      );
    }
    const key = `${module.file}:options:${String(tsPos(module, resolved.reference))}:${value.name}`;
    if (seen.has(key)) {
      return false;
    }
    return isTaggedReaderValue({
      module,
      expression: resolved.expression,
      reference: resolved.reference,
      names,
      modules,
      seen: new Set(seen).add(key),
    });
  }
  if (value.type === "ConditionalExpression") {
    return (
      isTaggedReaderValue({
        module,
        expression: bare(value.consequent),
        reference,
        names,
        modules,
        seen: new Set(seen),
      }) &&
      isTaggedReaderValue({
        module,
        expression: bare(value.alternate),
        reference,
        names,
        modules,
        seen: new Set(seen),
      })
    );
  }
  if (value.type === "ObjectExpression") {
    const validation = validateTaggedSpreadOverrides({
      module,
      expression: value,
      reference,
      isTaggedSpread: (spread, spreadReference) =>
        isTaggedReaderValue({
          module,
          expression: spread,
          reference: spreadReference,
          names,
          modules,
          seen: new Set(seen),
        }),
    });
    return validation === "tagged";
  }
  if (value.type !== "CallExpression") {
    return false;
  }
  if (canonicalCall(module, value, READER_HELPER)) {
    return isValidHelperConfig(module, argumentsOf(value).at(1), names);
  }
  const target = factoryFunction({
    module,
    expression: calleeOf(value),
    reference: value,
    modules,
    seen: new Set(),
  });
  if (!target) {
    return false;
  }
  const key = functionKey(target.module, target.functionLike);
  if (seen.has(key)) {
    return false;
  }
  const nextSeen = new Set(seen).add(key);
  return functionReturnsTaggedReader({
    module: target.module,
    functionLike: target.functionLike,
    names,
    modules,
    seen: nextSeen,
  });
};

type ListedReaderOptionsArgs = {
  module: ModuleIndex;
  expression: Node;
  reference: Node;
};

/** Whether a constant is named only where it is read, so nothing adds to it. */
const isReadOnce = (module: ModuleIndex, binding: Binding): boolean =>
  new Set(
    (identifiersOf(module).get(binding.name) ?? [])
      .filter((node) => {
        const parent = parentOf(node);
        const isPropertyName =
          (parent?.type === "Property" &&
            parent.key === node &&
            !parent.computed &&
            !parent.shorthand) ||
          (parent !== undefined &&
            isPropertyAccess(parent) &&
            accessObject(parent) !== node);
        return (
          !isPropertyName &&
          !(parent?.type === "VariableDeclarator" && parent.id === node) &&
          localBinding(module, node.name, node) === binding
        );
      })
      // A shorthand property is one use, though its key and value are two nodes.
      .map((node) => node.start),
  ).size === 1;

/** Whether a value is an object or instance made here, whose `map` is its own. */
const hasOwnMethods = ({
  module,
  expression,
  reference,
}: ListedReaderOptionsArgs): boolean => {
  const value = unwrap(expression);
  if (value.type !== "Identifier") {
    return (
      value.type === "ObjectExpression" ||
      value.type === "NewExpression" ||
      value.type === "ClassExpression"
    );
  }
  const binding = localBinding(module, value.name, reference);
  return (
    binding?.value !== undefined &&
    binding.value !== value &&
    hasOwnMethods({
      module,
      expression: binding.value,
      reference: binding.scope,
    })
  );
};

/**
 * Every options expression a list of queries can hold: written out, spread,
 * chosen by a condition, or built by an inline `map` or `flatMap`. A list made
 * in another way is not followed.
 */
const listedReaderOptions = ({
  module,
  expression,
  reference,
}: ListedReaderOptionsArgs):
  { expression: Node; reference: Node }[] | undefined => {
  const value = unwrap(expression);
  const listed = (parts: readonly Node[]) => {
    const lists = parts.map((part) =>
      listedReaderOptions({ module, expression: part, reference: part }),
    );
    return lists.every((list) => list !== undefined) ? lists.flat() : undefined;
  };
  if (value.type === "Identifier") {
    const resolved = unchangedOptionsBinding({
      module,
      identifier: value,
      reference,
    });
    return resolved && isReadOnce(module, resolved.binding)
      ? listedReaderOptions({ module, ...resolved })
      : undefined;
  }
  if (value.type === "ConditionalExpression") {
    return listed([value.consequent, value.alternate]);
  }
  if (value.type === "ArrayExpression") {
    const lists = value.elements
      .filter((element) => element !== null)
      .map((element) =>
        element.type === "SpreadElement"
          ? listed([element.argument])
          : [{ expression: bare(element), reference: element }],
      );
    return lists.every((list) => list !== undefined) ? lists.flat() : undefined;
  }
  if (value.type !== "CallExpression") {
    return undefined;
  }
  const callee = calleeOf(value);
  const build = argumentsOf(value).at(0);
  if (
    !isPropertyAccess(callee) ||
    !build ||
    !isFunctionValue(build) ||
    hasOwnMethods({ module, expression: accessObject(callee), reference })
  ) {
    return undefined;
  }
  const returned = returnedExpressions(build);
  switch (accessName(callee)) {
    case "map":
      return returned?.map((item) => ({ expression: item, reference: item }));
    case "flatMap":
      return returned && listed(returned);
    default:
      return undefined;
  }
};

type ReadsDeclaredListArgs = {
  module: ModuleIndex;
  call: CallNode;
  input: ReaderInput;
  names: ReadonlySet<string>;
  modules: ReadonlyMap<string, ModuleIndex>;
};

/** Whether each query a list reader is given declares what it reads. */
const readsDeclaredList = ({
  module,
  call,
  input,
  names,
  modules,
}: ReadsDeclaredListArgs): boolean => {
  const argument = argumentsOf(call).at(input.argument);
  let list = argument;
  if (input.shape === "queries") {
    list =
      argument !== undefined && hasExactProperty(argument, "queries")
        ? objectProperty(argument, "queries")
        : undefined;
  }
  return (
    list !== undefined &&
    listedReaderOptions({ module, expression: list, reference: call })?.every(
      (options) =>
        isTaggedReaderValue({
          module,
          ...options,
          names,
          modules,
          seen: new Set(),
        }),
    ) === true
  );
};

type KeepsOwnOptionsArgs = {
  module: ModuleIndex;
  /** A call of an observer's method, `observer.setOptions(options)`. */
  call: CallNode;
  expression: Node;
  reference: Node;
};

/** Whether an observer is given back the options it already has, so it keeps
 *  what they declare: `observer.options`, or a constant that holds them. */
const keepsOwnOptions = ({
  module,
  call,
  expression,
  reference,
}: KeepsOwnOptionsArgs): boolean => {
  const callee = calleeOf(call);
  const receiver = unwrap(accessObject(callee));
  const observer =
    isPropertyAccess(callee) && receiver.type === "Identifier"
      ? localBinding(module, receiver.name, call)
      : undefined;
  if (
    !observer ||
    observer.mutable ||
    hasBindingPropertyMutation(module, observer)
  ) {
    return false;
  }
  const value = unwrap(expression);
  if (value.type === "ObjectExpression") {
    return (
      validateTaggedSpreadOverrides({
        module,
        expression: value,
        reference,
        isTaggedSpread: (spread, spreadReference) =>
          keepsOwnOptions({
            module,
            call,
            expression: spread,
            reference: spreadReference,
          }),
      }) === "tagged"
    );
  }
  if (value.type === "Identifier") {
    const resolved = unchangedOptionsBinding({
      module,
      identifier: value,
      reference,
    });
    return (
      resolved !== undefined && keepsOwnOptions({ module, call, ...resolved })
    );
  }
  const owner = isPropertyAccess(value)
    ? unwrap(accessObject(value))
    : undefined;
  return (
    owner?.type === "Identifier" &&
    accessName(value) === "options" &&
    localBinding(module, owner.name, reference) === observer
  );
};

const hasNestedReaderHelper = (
  module: ModuleIndex,
  call: CallNode,
): boolean => {
  let found = false;
  const visit = (node: Node) => {
    if (
      !found &&
      node.type === "CallExpression" &&
      canonicalCall(module, node, READER_HELPER)
    ) {
      found = true;
      return;
    }
    forEachChild(node, visit);
  };
  visit(call);
  return found;
};

const resolveUnchangedLocal = (
  module: ModuleIndex,
  expression: Node,
  reference: Node,
  seen = new Set<Binding>(),
): Node | undefined => {
  const current = unwrap(expression);
  if (current.type !== "Identifier") {
    return current;
  }
  const resolved = unchangedOptionsBinding({
    module,
    identifier: current,
    reference,
  });
  if (!resolved || seen.has(resolved.binding)) {
    return undefined;
  }
  return resolveUnchangedLocal(
    module,
    resolved.expression,
    resolved.reference,
    new Set(seen).add(resolved.binding),
  );
};

const validateResourceQueryHook = ({
  module,
  call,
  names,
  contracts,
}: {
  module: ModuleIndex;
  call: CallNode;
  names: ReadonlySet<string>;
  contracts: ReadonlySet<string>;
}): { status: "valid" } | { status: "invalid"; reason: string } => {
  if (hasNestedReaderHelper(module, call)) {
    return {
      status: "invalid",
      reason:
        "useResourceQuery wraps options with resourceQueryOptions automatically and must not nest resourceQueryOptions.",
    };
  }
  const options = argumentsOf(call).at(0);
  const shape = options
    ? mutationOptionsShape({ module, expression: options, reference: call })
    : undefined;
  const orderedReads =
    shape?.properties.filter(([key]) => key === "resourceReads") ?? [];
  const readsEntry = orderedReads.length === 1 ? orderedReads[0] : undefined;
  if (!readsEntry) {
    return {
      status: "invalid",
      reason:
        "useResourceQuery requires a single explicit resourceReads declaration.",
    };
  }
  const reads = resolveUnchangedLocal(module, readsEntry[1], call);
  if (!reads) {
    return {
      status: "invalid",
      reason:
        "useResourceQuery resourceReads declaration must be statically resolvable and unmutated.",
    };
  }
  if (
    !isValidHelperConfig(module, reads, names) ||
    namesUnknownContract(reads, contracts)
  ) {
    return {
      status: "invalid",
      reason:
        'useResourceQuery requires valid resources and scope metadata (optionally the registered writes that keep it current in place) or an explicit "independent" or "no-live-refresh" declaration.',
    };
  }
  return { status: "valid" };
};

type RunFunction = { module: ModuleIndex; functionLike: FunctionNode };
type ReaderState =
  | {
      status: "valid";
      entry: MutationQueryCensus["readers"][number];
      module: ModuleIndex;
      call: CallNode;
    }
  | {
      status: "invalid";
      entry: MutationQueryCensus["readers"][number];
      module: ModuleIndex;
      call: CallNode;
      reason: string;
    }
  | {
      /** Reads what its caller hands it; every call of it is a reader itself. */
      status: "forwarding";
      entry: MutationQueryCensus["readers"][number];
      module: ModuleIndex;
      call: CallNode;
    }
  | {
      status: "legacy";
      entry: MutationQueryCensus["readers"][number];
      module: ModuleIndex | undefined;
      call: CallNode | undefined;
      /** The function a call runs, whose own reads may all be declared. */
      runs?: RunFunction;
    };
type ReaderStatesArgs = {
  entries: MutationQueryCensus["readers"];
  indexed: ReadonlyMap<string, ModuleIndex>;
  names: ReadonlySet<string>;
  contracts: ReadonlySet<string>;
  find: (entry: {
    id: string;
    file: string;
    line: number;
    column: number;
    callee: string;
  }) => CallNode | undefined;
};
const identifierIndexes = new WeakMap<
  ModuleIndex,
  Map<string, IdentifierNode[]>
>();
/** A module's identifiers by name, those of its imports left out. */
const identifiersOf = (
  module: ModuleIndex,
): ReadonlyMap<string, IdentifierNode[]> => {
  const cached = identifierIndexes.get(module);
  if (cached) {
    return cached;
  }
  const identifiers = new Map<string, IdentifierNode[]>();
  const visit = (node: Node) => {
    if (node.type === "ImportDeclaration") {
      return;
    }
    if (node.type === "Identifier") {
      const named = identifiers.get(node.name);
      if (named) {
        named.push(node);
      } else {
        identifiers.set(node.name, [node]);
      }
    }
    forEachChild(node, visit);
  };
  visit(module.source);
  identifierIndexes.set(module, identifiers);
  return identifiers;
};

type ModuleUses = {
  /** The names other modules import from a module, one by one. */
  importers: ReadonlyMap<
    ModuleIndex,
    readonly { module: ModuleIndex; local: string; imported: string }[]
  >;
  /** Modules taken hold of as a whole: a namespace import, a re-export or an
   *  `import()`. What becomes of their exports is not followed. */
  opened: ReadonlySet<ModuleIndex>;
};

const moduleUses = (modules: ReadonlyMap<string, ModuleIndex>): ModuleUses => {
  const importers = new Map<
    ModuleIndex,
    { module: ModuleIndex; local: string; imported: string }[]
  >();
  const opened = new Set<ModuleIndex>();
  const open = (module: ModuleIndex, specifier: string) => {
    const owner = importedModule(module, specifier, modules);
    if (owner) {
      opened.add(owner);
    }
  };
  for (const module of modules.values()) {
    for (const [local, { module: specifier, imported }] of module.imports) {
      if (imported === "*") {
        open(module, specifier);
        continue;
      }
      const owner = importedModule(module, specifier, modules);
      if (owner) {
        const uses = importers.get(owner) ?? [];
        uses.push({ module, local, imported });
        importers.set(owner, uses);
      }
    }
    for (const statement of module.source.body) {
      if (
        (statement.type === "ExportAllDeclaration" ||
          statement.type === "ExportNamedDeclaration") &&
        statement.source !== null
      ) {
        open(module, statement.source.value);
      }
    }
    for (const specifier of module.dynamicImports) {
      open(module, specifier);
    }
  }
  return { importers, opened };
};

type ReferencesArgs = RunFunction & {
  name: string;
  uses: ModuleUses;
};

/**
 * Every place that uses a top-level function, or nothing if a module takes
 * hold of it in a way that is not followed.
 */
const functionReferences = ({
  module: owner,
  functionLike,
  name,
  uses,
}: ReferencesArgs): Node[] | undefined => {
  if (uses.opened.has(owner)) {
    return undefined;
  }
  const named = [
    { module: owner, local: name },
    ...(uses.importers.get(owner) ?? []).filter(
      ({ imported }) => imported === name,
    ),
  ];
  return named.flatMap(({ module, local }) =>
    (identifiersOf(module).get(local) ?? []).filter((node) => {
      const parent = parentOf(node);
      const isName =
        (parent !== undefined &&
          isPropertyAccess(parent) &&
          accessObject(parent) !== node) ||
        (parent?.type === "VariableDeclarator" && parent.id === node) ||
        node === functionLike.id;
      const binding = localBinding(module, node.name, node);
      const isShadowed =
        binding !== undefined &&
        (module !== owner || binding.scope !== owner.source);
      return !isName && !isShadowed;
    }),
  );
};

/** The name a module gives a top-level function. */
const topLevelFunctionName = ({
  module,
  functionLike,
}: RunFunction): string | undefined =>
  module.bindings.find(
    ({ scope, mutable, functionLike: declared, value }) =>
      scope === module.source &&
      (declared === functionLike ||
        (!mutable && value !== undefined && unwrap(value) === functionLike)),
  )?.name;

type ForwardsToReaderCallersArgs = {
  module: ModuleIndex;
  options: Node;
  call: CallNode;
  modules: ReadonlyMap<string, ModuleIndex>;
  uses: ModuleUses;
  readerCalls: ReadonlySet<CallNode | undefined>;
};

/**
 * Whether a reader hands on exactly the options its helper was called with,
 * and every use of that helper is a call checked as a reader of its own.
 */
const forwardsToReaderCallers = ({
  module,
  options,
  call,
  modules,
  uses,
  readerCalls,
}: ForwardsToReaderCallersArgs): boolean => {
  for (
    let node: Node | undefined = parentOf(call);
    node !== undefined;
    node = parentOf(node)
  ) {
    if (!isFunctionValue(node)) {
      continue;
    }
    const functionLike = node;
    const name = topLevelFunctionName({ module, functionLike });
    if (name === undefined) {
      continue;
    }
    const parameter = functionLike.params.at(
      READER_INPUTS.get(name)?.argument ?? 0,
    );
    const references = functionReferences({
      module,
      functionLike,
      name,
      uses,
    });
    return (
      parameter !== undefined &&
      forwardsReaderOptions({
        module,
        expression: options,
        reference: call,
        parameter,
        modules,
        seen: new Set(),
      }) &&
      references !== undefined &&
      references.length > 0 &&
      references.every((reference) => {
        const user = parentOf(reference);
        return (
          user?.type === "CallExpression" &&
          calleeOf(user) === reference &&
          readerCalls.has(user)
        );
      })
    );
  }
  return false;
};

/** The primitive a reader stands for: the census resolves an imported name. */
const primitiveOf = (
  entry: MutationQueryCensus["readers"][number],
  call: CallNode,
): string => (entry.kind === "wrapper" ? (callName(call) ?? "") : entry.kind);

type ReadsDirectlyArgs = Omit<ReadsDeclaredListArgs, "input"> & {
  primitive: string;
  isWrapper: boolean;
};

/** The state of a reader decided without its options argument alone: one that
 *  takes a list, or an observer given back the options it has. */
const readsDirectly = ({
  primitive,
  isWrapper,
  ...read
}: ReadsDirectlyArgs): "valid" | "legacy" | undefined => {
  const input = READER_INPUTS.get(primitive);
  if (!input || isWrapper) {
    return undefined;
  }
  if (input.shape !== "options") {
    return readsDeclaredList({ ...read, input }) ? "valid" : "legacy";
  }
  const { module, call } = read;
  const options = argumentsOf(call).at(input.argument);
  return primitive === "setOptions" &&
    options !== undefined &&
    keepsOwnOptions({ module, call, expression: options, reference: call })
    ? "valid"
    : undefined;
};

const createReaderStates = ({
  entries,
  indexed,
  names,
  contracts,
  find,
}: ReaderStatesArgs): ReaderState[] => {
  const readerCalls = new Set(entries.map(find));
  const uses = moduleUses(indexed);
  return entries.map((entry) => {
    const module = indexed.get(entry.file);
    const call = find(entry);
    if (!module || !call) {
      return { status: "legacy", entry, module, call };
    }
    if (
      entry.file === REALTIME_MODULE &&
      enclosingFunctionName(call) === READER_HOOK_HELPER
    ) {
      return { status: "valid", entry, module, call };
    }
    if (canonicalCall(module, call, READER_HOOK_HELPER)) {
      const validation = validateResourceQueryHook({
        module,
        call,
        names,
        contracts,
      });
      return validation.status === "valid"
        ? { status: "valid", entry, module, call }
        : {
            status: "invalid",
            entry,
            module,
            call,
            reason: validation.reason,
          };
    }
    const primitive = primitiveOf(entry, call);
    const input = READER_INPUTS.get(primitive);
    const direct = readsDirectly({
      module,
      call,
      primitive,
      isWrapper: entry.kind === "wrapper",
      names,
      modules: indexed,
    });
    if (direct !== undefined) {
      return { status: direct, entry, module, call };
    }
    const options = argumentsOf(call).at(input?.argument ?? 0);
    const target = factoryFunction({
      module,
      expression: calleeOf(call),
      reference: call,
      modules: indexed,
      seen: new Set(),
    });
    let tagged: boolean;
    if (input?.argument === 1) {
      tagged =
        options !== undefined &&
        isTaggedReaderValue({
          module,
          expression: options,
          reference: call,
          names,
          modules: indexed,
          seen: new Set(),
        });
    } else if (target) {
      tagged =
        options !== undefined &&
        wrapperForwardsReaderOptions({
          module: target.module,
          functionLike: target.functionLike,
          modules: indexed,
          seen: new Set([functionKey(target.module, target.functionLike)]),
        }) === true &&
        isTaggedReaderValue({
          module,
          expression: options,
          reference: call,
          names,
          modules: indexed,
          seen: new Set(),
        });
    } else if (entry.kind === "wrapper" || !READER_PRIMITIVES.has(primitive)) {
      tagged =
        options !== undefined &&
        isTaggedReaderValue({
          module,
          expression: options,
          reference: call,
          names,
          modules: indexed,
          seen: new Set(),
        });
    } else {
      tagged =
        wrappedReaderCall(module, call, names) ||
        (options !== undefined &&
          isTaggedReaderValue({
            module,
            expression: options,
            reference: call,
            names,
            modules: indexed,
            seen: new Set(),
          }));
    }
    if (tagged) {
      return { status: "valid", entry, module, call };
    }
    if (
      options !== undefined &&
      forwardsToReaderCallers({
        module,
        options,
        call,
        modules: indexed,
        uses,
        readerCalls,
      })
    ) {
      return { status: "forwarding", entry, module, call };
    }
    return {
      status: "legacy",
      entry,
      module,
      call,
      ...(target !== undefined && { runs: target }),
    };
  });
};

const coveredReaderIds = (
  readerStates: readonly ReaderState[],
): Set<string> => {
  const validReaderIds = new Set(
    readerStates
      .filter((state) => state.status === "valid")
      .map(({ entry }) => entry.id),
  );
  /** The reads written in the function a call runs, also in one it returns. */
  const readsWithin = ({ module, functionLike }: RunFunction) =>
    readerStates
      .filter(
        (state) =>
          state.module === module &&
          state.call !== undefined &&
          isWithin(state.call, functionLike),
      )
      .map(({ entry }) => entry.id);
  const areValid = (ids: readonly string[]) =>
    ids.length > 0 && ids.every((id) => validReaderIds.has(id));
  let changed = true;
  while (changed) {
    changed = false;
    for (const state of readerStates) {
      if (
        state.status !== "legacy" ||
        state.entry.kind !== "wrapper" ||
        validReaderIds.has(state.entry.id) ||
        !(
          areValid(state.entry.wrapperOf) ||
          (state.runs !== undefined && areValid(readsWithin(state.runs)))
        )
      ) {
        continue;
      }
      validReaderIds.add(state.entry.id);
      changed = true;
    }
  }
  return validReaderIds;
};

/** Whether a reader names a write it is kept current by that no contract
 *  registers. */
const namesUnknownContract = (
  config: Node | undefined,
  contracts: ReadonlySet<string>,
): boolean => {
  if (config !== undefined) {
    const value = unwrap(config);
    if (value.type === "ConditionalExpression") {
      return (
        namesUnknownContract(bare(value.consequent), contracts) ||
        namesUnknownContract(bare(value.alternate), contracts)
      );
    }
  }
  const kept = config === undefined ? undefined : keptCurrentByNames(config);
  return kept?.some((name) => !contracts.has(name)) === true;
};

const invalidReaderHelperFindings = (
  modules: ReadonlyMap<string, ModuleIndex>,
  names: ReadonlySet<string>,
  contracts: ReadonlySet<string>,
): Finding[] => {
  const findings: Finding[] = [];
  for (const module of modules.values()) {
    if (module.file === REALTIME_MODULE) {
      continue;
    }
    const visit = (node: Node) => {
      if (
        node.type === "CallExpression" &&
        canonicalCall(module, node, READER_HELPER) &&
        (!isValidHelperConfig(module, argumentsOf(node).at(1), names) ||
          namesUnknownContract(argumentsOf(node).at(1), contracts))
      ) {
        const { line, column } = module.locate(node.start);
        findings.push({
          id: `${module.file}:${READER_HELPER}:${String(line)}:${String(column)}:reader-helper`,
          file: module.file,
          reason:
            'resourceQueryOptions requires valid resources and scope metadata (optionally the registered writes that keep it current in place) or an explicit "independent" or "no-live-refresh" declaration.',
          disposition: "invalid-declaration",
        });
      }
      forEachChild(node, visit);
    };
    visit(module.source);
  }
  return findings;
};

const CACHE_WRITERS = new Set(["setQueryData", "setQueriesData"]);

type CacheWriteArgs = {
  module: ModuleIndex;
  node: Node;
  modules: ReadonlyMap<string, ModuleIndex>;
  seen: Set<string>;
};

/** Whether the code writes to the query cache, itself or in a function it
 *  calls by name. */
const writesCache = ({
  module,
  node,
  modules,
  seen,
}: CacheWriteArgs): boolean => {
  const called = node.type === "CallExpression" ? calleeOf(node) : node;
  if (
    node.type === "CallExpression" &&
    isPropertyAccess(called) &&
    CACHE_WRITERS.has(accessName(called))
  ) {
    return true;
  }
  if (called.type === "Identifier") {
    const target = factoryFunction({
      module,
      expression: called,
      reference: node,
      modules,
      seen: new Set(),
    });
    const key = target && functionKey(target.module, target.functionLike);
    if (target !== undefined && key !== undefined && !seen.has(key)) {
      seen.add(key);
      const body = functionBody(target.functionLike);
      if (
        body !== undefined &&
        writesCache({ module: target.module, node: body, modules, seen })
      ) {
        return true;
      }
    }
  }
  let found = false;
  forEachChild(node, (child) => {
    found ||= writesCache({ module, node: child, modules, seen });
  });
  return found;
};

type ShowsAheadArgs = {
  module: ModuleIndex;
  options: Node;
  onMutate: Node;
  modules: ReadonlyMap<string, ModuleIndex>;
};

/** Every line the nodes stand on. */
const linesOf = (module: ModuleIndex, nodes: readonly Node[]): number[] =>
  nodes.flatMap((node) => {
    const first = module.locate(node.start).line;
    const last = module.locate(node.end).line;
    return Array.from(
      { length: last - first + 1 },
      (_, offset) => first + offset,
    );
  });

const showsAheadError = ({
  module,
  options,
  onMutate,
  modules,
}: ShowsAheadArgs): string | undefined => {
  const meta = objectProperty(options, "meta");
  const declared = meta && objectProperty(meta, "showsAhead");
  const targets = declared && arrayElements(unwrap(declared));
  if (targets === undefined) {
    return "A save with an onMutate names the reads that step writes ahead, as a list in place: meta: { showsAhead: [{ queryKey }] }, or [] when it writes nothing to the query cache.";
  }
  return targets.length === 0 &&
    writesCache({ module, node: onMutate, modules, seen: new Set() })
    ? "This save writes to the query cache in onMutate, so its meta.showsAhead cannot be empty."
    : undefined;
};

/**
 * A live refresh waits for the saves its query shows ahead, and knows them
 * only by what they declare, so every `onMutate` has to say. An empty list is
 * checked against the writes in that step and in the functions it calls by
 * name. Not seen: a write behind an object's method, a destructured or handed
 * over writer, a default or namespace import, and an `onMutate` that a spread
 * brings in. `meta` is read in place, so a spread or a shared one is reported.
 */
const showsAheadFindings = (
  modules: ReadonlyMap<string, ModuleIndex>,
): Finding[] => {
  const findings: Finding[] = [];
  for (const module of modules.values()) {
    if (module.file === MUTATION_FORWARDER) {
      continue;
    }
    const visit = (node: Node) => {
      const properties =
        node.type === "ObjectExpression" ? node.properties : [];
      const member = properties.find((item) => memberName(item) === "onMutate");
      const reason =
        member &&
        showsAheadError({ module, options: node, onMutate: member, modules });
      if (reason !== undefined) {
        const { line, column } = module.locate(node.start);
        findings.push({
          id: `${module.file}:onMutate:${String(line)}:${String(column)}:shows-ahead`,
          file: module.file,
          reason,
          disposition: "invalid-declaration",
          rollout: {
            guard: SHOWS_AHEAD_GUARD,
            lines: linesOf(
              module,
              properties.filter((item) => {
                const name = memberName(item);
                return name === "onMutate" || name === "meta";
              }),
            ),
          },
        });
      }
      forEachChild(node, visit);
    };
    visit(module.source);
  }
  return findings;
};

const collectReaderFindings = (
  readerStates: readonly ReaderState[],
): Finding[] => {
  const readerReason = `Existing query reader pending migration to ${READER_HELPER} resource metadata.`;
  const validReaderIds = coveredReaderIds(readerStates);
  const findings: Finding[] = [];
  for (const state of readerStates) {
    if (state.status === "invalid") {
      findings.push({
        id: `${state.entry.id}:reader`,
        file: state.entry.file,
        reason: state.reason,
        disposition: "invalid-declaration",
      });
      continue;
    }
    if (!state.module || !state.call) {
      findings.push({
        id: `${state.entry.id}:reader`,
        file: state.entry.file,
        reason: "Query reader location could not be resolved from its census.",
        disposition: "legacy",
      });
      continue;
    }
    if (state.status !== "forwarding" && !validReaderIds.has(state.entry.id)) {
      findings.push({
        id: `${state.entry.id}:reader`,
        file: state.entry.file,
        reason: readerReason,
        disposition: "legacy",
      });
    }
  }
  return findings;
};

/** The resource types a list names, by their name in `RESOURCE_TYPE`. */
const listedResources = (options: Node | undefined): string[] => {
  const list = options && objectProperty(options, "resources");
  return (list ? (arrayElements(unwrap(list)) ?? []) : []).flatMap(
    (element) => {
      const value = element && unwrap(element);
      return value && isPropertyAccess(value) ? [accessName(value)] : [];
    },
  );
};

/**
 * The resource types a declaration names on every branch; undefined when a
 * save leaves the read in place on purpose (`no-live-refresh`).
 */
const namedResources = (config: Node): Set<string> | undefined => {
  const value = unwrap(config);
  if (value.type === "ConditionalExpression") {
    const branches = [value.consequent, value.alternate].map((branch) =>
      namedResources(bare(branch)),
    );
    const [first, second] = branches;
    return first && second ? first.intersection(second) : (first ?? second);
  }
  const type = objectProperty(config, "type");
  const kind = type && unwrap(type);
  if (isStringLiteral(kind)) {
    return kind.value === "independent" ? new Set() : undefined;
  }
  return new Set([
    ...listedResources(config),
    ...listedResources(objectProperty(config, "organizationReads")),
  ]);
};

/** Whether a scope is a matter's, on any branch it is chosen from. */
const mayBeMatterScope = (scope: Node): boolean => {
  const value = unwrap(scope);
  if (value.type === "ConditionalExpression") {
    return (
      mayBeMatterScope(bare(value.consequent)) ||
      mayBeMatterScope(bare(value.alternate))
    );
  }
  const type = objectProperty(value, "type");
  const kind = type && unwrap(type);
  return isStringLiteral(kind) && MATTER_SCOPES.has(kind.value);
};

/** What each branch of a declaration scoped to matters names, by list. */
const namedMatterReads = (config: Node): MatterReads[] => {
  const value = unwrap(config);
  if (value.type === "ConditionalExpression") {
    return [value.consequent, value.alternate].flatMap((branch) =>
      namedMatterReads(bare(branch)),
    );
  }
  const scope = objectProperty(value, "scope");
  if (scope === undefined || !mayBeMatterScope(scope)) {
    return [];
  }
  const named = (options: Node | undefined) =>
    new Set(listedResources(options).map((name) => name.toLowerCase()));
  return [
    {
      resources: named(value),
      organizationReads: named(objectProperty(value, "organizationReads")),
    },
  ];
};

type PlacedReadDeclaration = ReadDeclaration & { lines: number[] };

/** Resource type to reason, from the comments of one form in a declaration. */
const reasonsIn = (text: string, form: RegExp): Map<string, string> =>
  new Map(
    [...text.matchAll(form)].map(([, resource = "", reason = ""]) => [
      resource,
      reason,
    ]),
  );

/** Every declared read of the web app with the routes its reader calls. */
export const readDeclarations = (
  census: MutationQueryCensus,
  sources: readonly Source[],
): PlacedReadDeclaration[] => {
  const readers = Map.groupBy(census.readers, ({ file }) => file);
  return sources.flatMap((source) => {
    const entries = readers.get(source.file);
    if (entries === undefined) {
      return [];
    }
    const module = indexSource(source);
    const calls = entries.flatMap((entry) => {
      const call = findCall(module, entry);
      return call ? [{ entry, call }] : [];
    });
    const declarations: PlacedReadDeclaration[] = [];
    const visit = (node: Node) => {
      forEachChild(node, visit);
      if (!isCallNode(node)) {
        return;
      }
      let config: Node | undefined;
      if (canonicalCall(module, node, READER_HELPER)) {
        config = argumentsOf(node).at(1);
      } else if (canonicalCall(module, node, READER_HOOK_HELPER)) {
        const options = argumentsOf(node).at(0);
        const shape =
          options &&
          mutationOptionsShape({
            module,
            expression: options,
            reference: node,
          });
        config = shape?.properties.find(
          ([key]) => key === "resourceReads",
        )?.[1];
      }
      const reads = config && resolveUnchangedLocal(module, config, node);
      const resources = reads && namedResources(reads);
      if (reads === undefined || resources === undefined) {
        return;
      }
      const inside = calls.filter(({ call }) => isWithin(call, node));
      // `queryOptions(resourceQueryOptions({ … }, reads))`: the reader around it.
      const around = calls
        .filter(({ call }) => call !== node && isWithin(node, call))
        .toSorted(
          (left, right) =>
            left.call.end -
            left.call.start -
            (right.call.end - right.call.start),
        )
        .slice(0, 1);
      const routes = (inside.length > 0 ? inside : around).flatMap(
        ({ entry }) =>
          entry.routes.map(({ method, route }) => routeKey(method, route)),
      );
      const text = module.text.slice(node.start, node.end);
      declarations.push({
        file: source.file,
        name: enclosingFunctionName(node) ?? "a reader",
        resources: new Set([...resources].map((name) => name.toLowerCase())),
        matterReads: namedMatterReads(reads),
        routes: [...new Set(routes)],
        gaps: reasonsIn(text, NOT_REFRESHED),
        organizationGaps: reasonsIn(text, ORGANIZATION_LEFT_OUT),
        lines: linesOf(module, [reads]),
      });
    };
    visit(module.source);
    return declarations;
  });
};

/** The body each stored function was last given by a migration. */
const storedFunctions = (): Map<string, string> => {
  const migrations = path.join(ROOT, "apps/api/drizzle");
  const files = [
    ...new Bun.Glob("*/migration.sql").scanSync({ cwd: migrations }),
  ].toSorted(compareCodeUnit);
  return new Map(
    files.flatMap((file) =>
      [
        ...readFileSync(path.join(migrations, file), "utf-8").matchAll(
          STORED_FUNCTION,
        ),
      ].map(([, name = "", , body = ""]) => [name.toLowerCase(), body]),
    ),
  );
};

const API_TEST = /\.test\.ts$|\/tests\//u;

const schemaTables = async (): Promise<SchemaTables> => {
  await import("../apps/api/src/tests/setup-env");
  const modules: Record<string, unknown>[] = [
    await import("../apps/api/src/db/schema"),
    await import("../apps/api/src/db/auth-schema"),
    await import("../apps/api/src/db/agent-auth-schema"),
  ];
  const { databaseRelations } =
    await import("../apps/api/src/db/database-relations");
  const names = new Map<string, string>();
  for (const [name, value] of modules.flatMap(Object.entries)) {
    if (is(value, Table)) {
      names.set(name, getTableName(value));
    } else if (is(value, View)) {
      names.set(name, getViewName(value));
    }
  }
  return {
    names,
    functions: storedFunctions(),
    relations: new Map(
      Object.entries(databaseRelations).map(([table, { relations }]) => [
        table,
        new Map(
          Object.entries(relations).map(([relation, { targetTableName }]) => [
            relation,
            targetTableName,
          ]),
        ),
      ]),
    ),
  };
};

/** Reads whose declaration lacks what the handlers of their routes read. */
const readBindingFindings = async (
  declarations: readonly PlacedReadDeclaration[],
): Promise<Finding[]> => {
  const schema = await schemaTables();
  const { TABLE_RESOURCES } = await import("./table-resources");
  const texts = new Map<string, string | undefined>();
  const source = (file: string) => {
    if (!texts.has(file)) {
      const absolute = path.join(ROOT, file);
      texts.set(
        file,
        existsSync(absolute) ? readFileSync(absolute, "utf-8") : undefined,
      );
    }
    return texts.get(file);
  };
  const audiences = announcedAudiences({
    api: new ApiModules(source),
    files: [...new Bun.Glob(`${API}**/*.ts`).scanSync({ cwd: ROOT })]
      .filter((file) => !API_TEST.test(file))
      .toSorted(compareCodeUnit),
    source,
  });
  const walker = createHandlerTableReads({
    source,
    schema,
    passedThrough: PASSED_THROUGH,
    peopleChecks: PEOPLE_CHECKS,
    namesTaken: NAMES_TAKEN,
    readAs: READ_AS,
  });
  const undeclared = walker.undeclared();
  if (undeclared.length > 0) {
    panic(`No API module declares ${undeclared.join(", ")} any more`);
  }
  const handlers = new Map(
    walker
      .routeHandlers()
      .map((handler) => [routeKey(handler.method, handler.path), handler]),
  );
  return declarations.flatMap((declaration) =>
    readBindingProblems({
      declaration: {
        ...declaration,
        routes: declaration.routes.filter(
          (route) => !LOCAL_DEVELOPMENT_ROUTE.test(route),
        ),
      },
      handlers,
      readsOf: walker.readsOf,
      audiences,
      tables: TABLE_RESOURCES,
    }).map(({ key, message }) => ({
      id: `${declaration.file}#${declaration.name}:${key}`,
      file: declaration.file,
      reason: `${declaration.name} ${message}.`,
      disposition: "invalid-declaration",
      rollout: { guard: READ_BINDING_GUARD, lines: declaration.lines },
    })),
  );
};

/**
 * Prints every read that lacks a resource type its handler's tables are
 * announced as. Reported, not refused, until the first findings are settled.
 */
const reportReadBindings = async (
  census: MutationQueryCensus,
  sources: readonly Source[],
) => {
  const declarations = readDeclarations(census, sources);
  const unrouted = declarations.filter(({ routes }) => routes.length === 0);
  const findings = await readBindingFindings(declarations);
  const lines = [
    `Reads compared with their handlers: ${String(declarations.length - unrouted.length)} of ${String(declarations.length)}.`,
    `=== read bindings: ${String(findings.length)} findings, not enforced yet ===`,
    ...findings.map(({ file, reason }) => `${file}: ${reason}`),
    `=== read bindings: ${String(unrouted.length)} reads without a known route ===`,
    ...unrouted.map(({ file, name }) => `${file}: ${name}`),
    "=== read bindings: end ===",
  ];
  const { promise, resolve } = Promise.withResolvers<undefined>();
  process.stdout.write(`${lines.join("\n")}\n`, () => {
    resolve(undefined);
  });
  await promise;
};

/** Returns exact legacy IDs and malformed helper uses; additions are never silently accepted. */

export const inspectMutationQueryInvalidation = (
  census: MutationQueryCensus,
  sources: readonly Source[],
): Finding[] => {
  const indexed = new Map(
    sources.map((source) => [source.file, indexSource(source)]),
  );
  const names = resourceTypeNames(
    sources.find(({ file }) => file === API_CONTRACT_MODULE)?.text ??
      readFileSync(path.join(ROOT, API_CONTRACT_MODULE), "utf-8"),
  );
  const contracts = mutationContracts(
    indexed.get(CONTRACT_MODULE),
    indexed.get(RESOURCE_MUTATION_WRITES.file),
    names,
  );
  const calls = new Map<string, CallNode>();
  const find = (entry: {
    id: string;
    file: string;
    line: number;
    column: number;
    callee: string;
  }) => {
    const cached = calls.get(entry.id);
    if (cached) {
      return cached;
    }
    const module = indexed.get(entry.file);
    if (!module) {
      return undefined;
    }
    const call = findCall(module, entry);
    if (call) {
      calls.set(entry.id, call);
    }
    return call;
  };
  const findings = declaredMutationFindings(
    census.declaredMutations,
    indexed,
    contracts,
  );
  const contractNames = new Set(contracts.keys());
  const readerStates = createReaderStates({
    entries: census.readers,
    indexed,
    names,
    contracts: contractNames,
    find,
  });
  pushEach(findings, collectReaderFindings(readerStates));
  pushEach(
    findings,
    invalidReaderHelperFindings(indexed, names, contractNames),
  );
  pushEach(findings, showsAheadFindings(indexed));
  return findings.toSorted((left, right) => compareCodeUnit(left.id, right.id));
};

/**
 * What a reader reads, independent of the module and the function it sits in:
 * its primitive, its query key (the key's factory, else its static prefix,
 * else its expression) and the routes it reads. Code moved to another module
 * or renamed keeps this identity.
 */
export type HookIdentities = ReadonlyMap<string, string>;

const routeList = (routes: readonly { method: string; route: string }[]) =>
  [...new Set(routes.map(({ method, route }) => `${method} ${route}`))]
    .toSorted(compareCodeUnit)
    .join(",");

export const hookIdentities = (census: MutationQueryCensus): HookIdentities => {
  const identities = new Map<string, string>();
  for (const entry of census.readers) {
    const key =
      entry.key === null
        ? ""
        : (entry.key.factory ??
          (entry.key.staticPrefix.length > 0
            ? JSON.stringify(entry.key.staticPrefix)
            : entry.key.expression));
    identities.set(
      `${entry.id}:reader`,
      ["reader", entry.callee, key, routeList(entry.routes)].join("\u0000"),
    );
  }
  return identities;
};

/**
 * Recorded entries that are a committed entry moved elsewhere: the committed
 * entry is gone from the recording, the new one keeps its reason and its
 * hook identity (as the base revision's census saw the old one and the
 * current census sees the new one), and each committed entry accounts for one
 * moved entry. Moving code is not new debt, so these do not count as growth;
 * any other new entry still does.
 */
const movedEntries = (
  recorded: Record<string, string>,
  committed: Record<string, string>,
  identities: { current: HookIdentities; committed: HookIdentities },
): Set<string> => {
  const movedAway = new Map<string, string[]>();
  for (const [id, reason] of Object.entries(committed)) {
    const identity = identities.committed.get(id);
    if (id in recorded || identity === undefined) {
      continue;
    }
    const key = `${identity}\u0000${reason}`;
    movedAway.set(key, [...(movedAway.get(key) ?? []), id]);
  }
  const moved = new Set<string>();
  for (const [id, reason] of Object.entries(recorded)) {
    const identity = identities.current.get(id);
    if (id in committed || identity === undefined) {
      continue;
    }
    const sources = movedAway.get(`${identity}\u0000${reason}`);
    if (sources !== undefined && sources.length > 0) {
      sources.pop();
      moved.add(id);
    }
  }
  return moved;
};

const reasonFor = (finding: Finding) => finding.reason;
const git = (args: readonly string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd: ROOT });
  return result.exitCode === 0 ? result.stdout.toString().trim() : null;
};
const committedBaseline = (revision: string) => {
  const listed = git(["ls-tree", "--name-only", revision, "--", BASELINE]);
  if (listed === null) {
    return panic("Cannot inspect the committed mutation/query baseline");
  }
  if (!listed) {
    return null;
  }
  const content = git(["show", `${revision}:${BASELINE}`]);
  if (content === null) {
    return panic("Cannot read the committed mutation/query baseline");
  }
  return v.parse(committedBaselineSchema, JSON.parse(content));
};

export const checkBaseline = ({
  observed,
  recorded,
  committed,
  write,
  identities,
}: {
  observed: readonly Finding[];
  recorded: Record<string, string>;
  committed: Record<string, string> | null;
  write: boolean;
  /** Hook identities now and at the base revision; without them nothing moves. */
  identities?:
    { current: HookIdentities; committed: HookIdentities } | undefined;
}) => {
  const invalidDeclarations = observed.filter(
    ({ disposition }) => disposition === "invalid-declaration",
  );
  if (invalidDeclarations.length > 0) {
    return {
      ok: false,
      entries: recorded,
      errors: invalidDeclarations.map(
        ({ id, reason }) => `Invalid declaration: ${id}: ${reason}`,
      ),
    };
  }
  const observedIds = new Set<string>();
  const duplicates = new Set<string>();
  for (const { id } of observed) {
    if (observedIds.has(id)) {
      duplicates.add(id);
    }
    observedIds.add(id);
  }
  if (duplicates.size > 0) {
    return {
      ok: false,
      entries: recorded,
      errors: [...duplicates]
        .toSorted(compareCodeUnit)
        .map((id) => `Duplicate observed finding ID: ${id}`),
    };
  }
  const byId = new Map(observed.map((finding) => [finding.id, finding]));
  const additions = [...byId.keys()].filter((id) => !(id in recorded));
  const stale = Object.keys(recorded).filter((id) => !byId.has(id));
  const moved =
    committed === null || identities === undefined
      ? new Set<string>()
      : movedEntries(recorded, committed, identities);
  const growth =
    committed === null
      ? []
      : Object.keys(recorded).filter(
          (id) => !(id in committed) && !moved.has(id),
        );
  const reworded =
    committed === null
      ? []
      : Object.keys(recorded).filter(
          (id) => id in committed && recorded[id] !== committed[id],
        );
  if (
    growth.length ||
    reworded.length ||
    (committed !== null && additions.length)
  ) {
    return {
      ok: false,
      entries: recorded,
      errors: [
        ...growth.map((id) => `Added baseline entry: ${id}`),
        ...reworded.map((id) => `Changed baseline reason: ${id}`),
        ...(committed !== null
          ? additions.map((id) => `New unclassified site: ${id}`)
          : []),
        ...stale.map((id) => `Stale baseline entry: ${id}`),
      ],
    };
  }
  if (write) {
    const next =
      committed === null
        ? Object.fromEntries(
            observed.map((finding) => [finding.id, reasonFor(finding)]),
          )
        : Object.fromEntries(
            Object.entries(recorded).filter(([id]) => byId.has(id)),
          );
    return { ok: true, entries: next, errors: [] as string[] };
  }
  return {
    ok: additions.length === 0 && stale.length === 0,
    entries: recorded,
    errors: [
      ...additions.map((id) => `New unclassified site: ${id}`),
      ...stale.map((id) => `Stale baseline entry: ${id}`),
    ],
  };
};

type RolledOutArgs = {
  findings: readonly Finding[];
  enforces?: typeof guardEnforcesLine;
};

/** The findings that count while a guard's rollout covers changed lines only. */
export const rolledOutFindings = ({
  findings,
  enforces = guardEnforcesLine,
}: RolledOutArgs): Finding[] =>
  findings.filter(
    ({ file, rollout }) =>
      rollout === undefined ||
      rollout.lines.some((line) =>
        enforces({ guard: rollout.guard, file, line }),
      ),
  );

const main = async () => {
  const gaps = queryLibraryGaps(await installedQueryLibrary(ROOT));
  if (gaps.length > 0) {
    process.stderr.write(
      `The query library offers something the check does not know.\n${gaps.join("\n")}\nFix: classify it in scripts/mutation-query-census.ts.\n`,
    );
    process.exit(1);
  }
  const census = generateMutationQueryCensus(ROOT);
  const sources = census.scope.files.map((file) => ({
    file,
    text: readFileSync(path.join(ROOT, file), "utf-8"),
  }));
  for (const file of [
    API_CONTRACT_MODULE,
    CONTRACT_MODULE,
    RESOURCE_MUTATION_WRITES.file,
  ]) {
    if (!sources.some((source) => source.file === file)) {
      sources.push({
        file,
        text: readFileSync(path.join(ROOT, file), "utf-8"),
      });
    }
  }
  if (process.argv.includes(READ_BINDINGS_FLAG)) {
    await reportReadBindings(census, sources);
    // The schema modules open clients that keep the event loop alive.
    process.exit(0);
  }
  const observed = rolledOutFindings({
    findings: inspectMutationQueryInvalidation(census, sources),
  });
  const baselinePath = path.join(ROOT, BASELINE);
  const baseline = v.parse(
    baselineSchema,
    JSON.parse(readFileSync(baselinePath, "utf-8")),
  );
  const baseRevision = (
    git(
      process.env["BASE_SHA"]
        ? ["rev-parse", "--verify", `${process.env["BASE_SHA"]}^{commit}`]
        : ["merge-base", "HEAD", "origin/main"],
    ) ??
    panic(
      "Cannot resolve the mutation/query invalidation baseline base revision",
    )
  ).trim();
  const committed = committedBaseline(baseRevision);
  // Only a recording that names entries the base lacks can hold a move; the
  // base revision's census, which names the old entries' hooks, is built
  // only then.
  const committedEntries = committed?.entries;
  const identities =
    committedEntries !== undefined &&
    Object.keys(baseline.entries).some((id) => !(id in committedEntries))
      ? {
          current: hookIdentities(census),
          committed: hookIdentities(
            generateMutationQueryCensus(ROOT, revisionTree(ROOT, baseRevision)),
          ),
        }
      : undefined;
  const result = checkBaseline({
    observed,
    recorded: baseline.entries,
    committed: committed?.entries ?? null,
    write: process.argv.includes("--write"),
    identities,
  });
  const errors = [
    ...result.errors,
    ...checkMigratedMutationTargets({
      recorded: baseline.migratedMutationTargets,
      committed: committed?.migratedMutationTargets ?? null,
    }),
  ];
  if (errors.length > 0) {
    process.stderr.write(
      `Mutation/query invalidation baseline failed.\n${errors.join("\n")}\nFix: update invalidation declarations or shrink stale entries with \`bun scripts/check-mutation-query-invalidation.ts --write\`, then re-run \`bun scripts/check-mutation-query-invalidation.ts\`.\n`,
    );
    process.exit(1);
  }
  if (process.argv.includes("--write")) {
    writeFileSync(
      baselinePath,
      `${JSON.stringify(
        {
          entries: result.entries,
          migratedMutationTargets: baseline.migratedMutationTargets,
        },
        null,
        2,
      )}\n`,
    );
  }
  process.stdout.write(
    `Mutation/query invalidation: ${String(census.declaredMutations.length)} declared mutations, ${String(census.readers.length)} readers, ${String(observed.length)} legacy requirements.\n`,
  );
};

if (import.meta.main) {
  await main();
}
