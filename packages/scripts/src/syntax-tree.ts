import { panic } from "better-result";
import {
  type Comment,
  type EcmaScriptModule,
  type ImportDeclaration,
  type Node,
  type ObjectMethodProperty,
  type ObjectProperty,
  parseSync,
  type Program,
  type TemplateElement,
  type TSType,
  visitorKeys,
} from "oxc-parser";
import parserPackage from "oxc-parser/package.json" with { type: "json" };

// Syntax-only reads of TypeScript and JavaScript sources. Guards and
// generators that need types use tsrs instead.
export { Visitor } from "oxc-parser";
// ESTree node types (`Node`, `CallExpression`, `TSTypeReference`, …).
export type * from "oxc-parser";

type SourceLocation = {
  /** 1-based line. */
  readonly line: number;
  /** 1-based column in UTF-16 code units. */
  readonly column: number;
};

export type ParsedSource = {
  readonly program: Program;
  /** Every comment in source order. */
  readonly comments: readonly Comment[];
  /** Static imports, exports and dynamic imports as oxc records them. */
  readonly module: EcmaScriptModule;
  readonly sourceText: string;
  /** Location of a node's `start` or `end` (UTF-16 offsets). */
  readonly locate: (offset: number) => SourceLocation;
};

const IMPORT_KEYWORD_LENGTH = "import".length;

/**
 * Whether an import has no clause (`import "module"`). Comments and whitespace
 * are parser-owned trivia, so they cannot change the classification.
 */
export const isSideEffectImport = (
  node: ImportDeclaration,
  source: Pick<ParsedSource, "comments" | "sourceText">,
): boolean => {
  if (node.specifiers.length > 0 || node.importKind === "type") {
    return false;
  }

  const triviaStart = node.start + IMPORT_KEYWORD_LENGTH;
  const triviaEnd = node.source.start;
  let cursor = triviaStart;
  for (const comment of source.comments) {
    if (comment.end <= triviaStart) {
      continue;
    }
    if (comment.start >= triviaEnd) {
      break;
    }
    if (
      comment.start < cursor ||
      !/^\s*$/u.test(source.sourceText.slice(cursor, comment.start))
    ) {
      return false;
    }
    cursor = comment.end;
  }
  return /^\s*$/u.test(source.sourceText.slice(cursor, triviaEnd));
};

/**
 * An entry of an object literal other than a spread: `key: value`, a
 * shorthand, a method or an accessor. oxc types a method or accessor as an
 * `ObjectMethodProperty`, every other entry as an `ObjectProperty`.
 */
export type ObjectLiteralProperty = ObjectProperty | ObjectMethodProperty;

/**
 * oxc tags object literal entries and destructuring entries alike as
 * `Property`; only an entry of an object literal is an
 * `ObjectLiteralProperty`, whose value is an expression rather than a binding
 * pattern.
 */
export const isObjectLiteralProperty = (
  node: Node,
  parent: Node | undefined,
): node is ObjectLiteralProperty =>
  node.type === "Property" &&
  parent?.type === "ObjectExpression" &&
  parent.properties.some((property) => property === node);

/**
 * A `key: value` entry of an object literal: not a shorthand, a method or an
 * accessor (TypeScript's `PropertyAssignment`).
 */
export const isKeyValueProperty = (
  node: Node,
  parent: Node | undefined,
): node is ObjectProperty =>
  isObjectLiteralProperty(node, parent) &&
  node.kind === "init" &&
  !node.method &&
  !node.shorthand;

/** The name of a key written as a bare identifier (`name: …`), else none. */
export const identifierKeyName = ({
  computed,
  key,
}: Pick<ObjectProperty, "computed" | "key">): string | undefined =>
  !computed && key.type === "Identifier" ? key.name : undefined;

/** Computed identifiers are expressions, while uncomputed identifiers name keys. */
export const staticPropertyName = ({
  computed,
  key,
}: Pick<ObjectProperty, "computed" | "key">): string | undefined => {
  if (!computed && key.type === "Identifier") {
    return key.name;
  }
  if (key.type === "Literal" && typeof key.value === "string") {
    return key.value;
  }
  if (key.type === "TemplateLiteral" && key.expressions.length === 0) {
    return key.quasis.at(0)?.value.cooked ?? undefined;
  }
  return undefined;
};

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  typeof value.type === "string";

/**
 * Visits `root` and every descendant in source order, passing the node's
 * ancestors (nearest last). oxc nodes carry no parent links, so walkers that
 * need context read it from `ancestors`. Returning "skip-children" leaves the
 * node's subtree unvisited.
 */
export const walk = (
  root: Node,
  visit: (
    node: Node,
    ancestors: readonly Node[],
    // Any other return value, including none, visits the children.
  ) => unknown,
): void => {
  const ancestors: Node[] = [];
  const enter = (node: Node): void => {
    if (visit(node, ancestors) === "skip-children") {
      return;
    }
    ancestors.push(node);
    for (const key of visitorKeys[node.type] ?? []) {
      const child: unknown = Reflect.get(node, key);
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isNode(item)) {
            enter(item);
          }
        }
      } else if (isNode(child)) {
        enter(child);
      }
    }
    ancestors.pop();
  };
  enter(root);
};

/** Every oxc type node kind (`TSType`), for readers that skip type syntax. */
export const TS_TYPE_NODES = {
  TSAnyKeyword: true,
  TSBigIntKeyword: true,
  TSBooleanKeyword: true,
  TSIntrinsicKeyword: true,
  TSNeverKeyword: true,
  TSNullKeyword: true,
  TSNumberKeyword: true,
  TSObjectKeyword: true,
  TSStringKeyword: true,
  TSSymbolKeyword: true,
  TSUndefinedKeyword: true,
  TSUnknownKeyword: true,
  TSVoidKeyword: true,
  TSArrayType: true,
  TSConditionalType: true,
  TSConstructorType: true,
  TSFunctionType: true,
  TSImportType: true,
  TSIndexedAccessType: true,
  TSInferType: true,
  TSIntersectionType: true,
  TSLiteralType: true,
  TSMappedType: true,
  TSNamedTupleMember: true,
  TSTemplateLiteralType: true,
  TSThisType: true,
  TSTupleType: true,
  TSTypeLiteral: true,
  TSTypeOperator: true,
  TSTypePredicate: true,
  TSTypeQuery: true,
  TSTypeReference: true,
  TSUnionType: true,
  TSParenthesizedType: true,
  TSJSDocNullableType: true,
  TSJSDocNonNullableType: true,
  TSJSDocUnknownType: true,
} as const satisfies Record<TSType["type"], true>;

const TYPE_SYNTAX = {
  ...TS_TYPE_NODES,
  TSOptionalType: true,
  TSRestType: true,
  TSTypeAnnotation: true,
  TSTypeParameterInstantiation: true,
  TSTypeAliasDeclaration: true,
  TSClassImplements: true,
  TSInterfaceHeritage: true,
} as const satisfies Record<
  | TSType["type"]
  | "TSOptionalType"
  | "TSRestType"
  | "TSTypeAnnotation"
  | "TSTypeParameterInstantiation"
  | "TSTypeAliasDeclaration"
  | "TSClassImplements"
  | "TSInterfaceHeritage",
  true
>;

/**
 * Syntax that only names types, as TypeScript's `isTypeNode` and type
 * aliases cover it: annotations, type arguments, aliases and heritage
 * clauses (a class's `extends` expression included). Type parameter names,
 * interface members and enum members are not type syntax.
 */
export const isTypeSyntax = (node: Node, parent: Node | undefined): boolean =>
  Object.hasOwn(TYPE_SYNTAX, node.type) ||
  ((parent?.type === "ClassDeclaration" ||
    parent?.type === "ClassExpression") &&
    parent.superClass === node);

const FUNCTION_LIKE: ReadonlySet<Node["type"]> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
  "MethodDefinition",
  "TSAbstractMethodDefinition",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
  "TSIndexSignature",
  "TSMethodSignature",
  "TSFunctionType",
  "TSConstructorType",
]);

/**
 * TypeScript's `isFunctionLike` over oxc nodes: functions, methods,
 * accessors, constructors and signatures. A class or object method counts
 * itself, as TypeScript's method node does, so a computed key belongs to
 * it; its function value counts too, so a body stops at either.
 */
export const isFunctionLike = (node: Node): boolean =>
  FUNCTION_LIKE.has(node.type) ||
  (node.type === "Property" && (node.method || node.kind !== "init"));

/**
 * A template part's text: the cooked value, or the raw text where a tagged
 * template holds an invalid escape and oxc cooks none of it. TypeScript
 * cooked the valid escapes around the invalid one; raw is what such a
 * template (in practice `String.raw`) means.
 */
export const templateElementText = ({ value }: TemplateElement): string =>
  value.cooked ?? value.raw;

/**
 * Every node's parent below `root`, built in one walk. oxc nodes carry no
 * parent links; a reader that climbs from many nodes builds this once.
 */
export const parentMap = (root: Node): ReadonlyMap<Node, Node> => {
  const parents = new Map<Node, Node>();
  walk(root, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (parent !== undefined) {
      parents.set(node, parent);
    }
  });
  return parents;
};

/** The ancestors of `node` in `parents`, nearest first, ending at the root. */
export const ancestorsOf = function* (
  node: Node,
  parents: ReadonlyMap<Node, Node>,
): Generator<Node> {
  for (
    let ancestor = parents.get(node);
    ancestor !== undefined;
    ancestor = parents.get(ancestor)
  ) {
    yield ancestor;
  }
};

/** ECMAScript line terminators: LF, CR, CRLF as one, LS and PS. */
const LINE_TERMINATOR = /\r\n?|[\n\u2028\u2029]/gu;

/** The offset each line of `text` starts at, as `locate` numbers lines. */
export const lineStarts = (text: string): number[] => [
  0,
  ...Array.from(
    text.matchAll(LINE_TERMINATOR),
    ({ 0: terminator, index }) => index + terminator.length,
  ),
];

/** The lines of `text` as `locate` numbers them: line N is `lines[N - 1]`. */
export const sourceLines = (text: string): string[] =>
  text.split(LINE_TERMINATOR);

/**
 * 1-based line and UTF-16 column of an offset in `text`, with ECMAScript
 * line terminators. `ParsedSource.locate` uses it; a reader that parsed
 * with oxc directly uses it too, so every line number agrees.
 */
export const locator = (text: string) => {
  let starts: number[] | undefined;
  return (offset: number): SourceLocation => {
    starts ??= lineStarts(text);
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((starts[middle] ?? 0) <= offset) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return { line: low + 1, column: offset - (starts[low] ?? 0) + 1 };
  };
};

/** Part of any key that stores what a parsed tree said. */
export const PARSER_VERSION = parserPackage.version;

/**
 * Parses a source file by its extension (`.ts`, `.tsx`, `.d.ts`, `.js`, …).
 * A syntax error stops the caller: a guard that skipped an unparsable file
 * would pass without reading it.
 */
export const parseSource = (
  fileName: string,
  sourceText: string,
): ParsedSource => {
  const result = parseSync(fileName, sourceText);
  const errors = result.errors.filter((error) => {
    // oxc-parser declares Severity as an ambient const enum of strings.
    const severity: string = error.severity;
    return severity === "Error";
  });
  if (errors.length > 0) {
    panic(
      `${fileName} does not parse; fix the syntax error before rerunning:\n${errors
        .map(({ codeframe, message }) => codeframe ?? message)
        .join("\n")}`,
    );
  }
  return {
    comments: result.comments,
    locate: locator(sourceText),
    module: result.module,
    // Deserializing the tree costs more than parsing; readers of the module
    // record alone never build it.
    get program() {
      return result.program;
    },
    sourceText,
  };
};
