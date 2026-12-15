// Whether a search page ended, stopped or continues is decided in one place
// per side of the wire. A reader that branches on an outcome's kind or a
// page's reach decides it again and can drift from the owner, so every other
// reader asks an owner.
//
// The check runs on the type checker, not on names: an outcome is any value
// whose type is shaped as one of the contract's outcomes, a reach or a kind
// is any value whose type holds only the contract's reach or kind literals,
// and the contract's constants are resolved as symbols. Aliases, reassigned
// variables, defaults, `??`, bracket or template keys and helper returns keep
// those types, so a decision reached through them is still seen. A value may
// move into a slot of its own type or into an owner; it may not widen into a
// type that can be compared freely, which is how a helper would hide a read.

import { panic } from "better-result";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import * as ts from "tsrs/ast";
import {
  type Checker,
  formatDiagnostics,
  type Program,
  type Symbol as CompilerSymbol,
  type Type,
} from "tsrs/async";

import { repoRelativePath } from "@stll/portable-path";

import { createProgram } from "../packages/scripts/src/typescript-program.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

export const SEARCH_CONTRACT_FILE = "packages/api-contract/src/search.ts";

/**
 * The projects that read search pages. The published CLI cannot import the
 * private contract; scripts/cli-page-end.test.ts binds its copy instead.
 */
const SEARCH_PAGE_END_PROJECTS = [
  "apps/api/tsconfig.json",
  "apps/web/tsconfig.json",
  "apps/mobile/tsconfig.json",
  "packages/mcp-apps/tsconfig.json",
] as const;

/**
 * Every file that may decide a page's end itself, with how many lines of
 * such reads it holds and why. A new read in one of these files changes its
 * count and has to say why here.
 */
const PERMITTED_READERS = {
  "packages/api-contract/src/search.ts": {
    reads: 7,
    why: "owner: searchPageEnd and toolPageEnd, the outcome and phase folds they read, and which stop a tool reruns",
  },
  "apps/api/src/lib/legal-search/merged-search-part.ts": {
    reads: 3,
    why: "owner: answeredPageOutcome folds a page's reach into the outcome the agent tools answer",
  },
  "apps/api/src/handlers/case-law/decisions/search-telemetry.ts": {
    reads: 1,
    why: "answeredSearchCallOutcome records a call as partial from an outcome answeredPageOutcome already folded",
  },
  "apps/api/src/handlers/case-law/decisions/search-interpretation.ts": {
    reads: 1,
    why: "whether the partial-match phase read everything: a phase, not a page",
  },
  "apps/api/src/lib/case-law/incomplete-answer-telemetry.ts": {
    reads: 1,
    why: "reads which budget stopped a scan to count it, not whether the page ended",
  },
  "apps/api/src/lib/search/pagination-outcome-projection.ts": {
    reads: 1,
    why: "projects an answered outcome into the hint an agent reads",
  },
} as const satisfies Record<string, { reads: number; why: string }>;

const READ_KINDS = {
  OUTCOME_KIND: "reads an outcome's kind",
  DECIDED: "decides on a reach or an outcome kind",
  WIDENED:
    "widens a reach or an outcome kind into a type it can be compared as",
  ALIASED:
    "aliases an outcome constant's kind, which hides where it is compared",
  OUTCOME_COMPARED: "compares or tests an outcome object",
  OUTCOME_WIDENED: "passes an outcome where its kind is readable untyped",
} as const;

type ReadKind = keyof typeof READ_KINDS;

export type PageEndRead = {
  readonly file: string;
  readonly line: number;
  readonly kind: ReadKind;
  readonly text: string;
};

const VALUE_KINDS = {
  REACH: "reach",
  KIND: "kind",
  OUTCOME: "outcome",
} as const;

type ValueKind = (typeof VALUE_KINDS)[keyof typeof VALUE_KINDS];

type ContractSymbols = {
  readonly reachValues: ReadonlySet<string>;
  /**
   * Reach values another contract union also uses: `scan_budget` is a
   * truncation's reason too, so a value holding only these is not known to
   * be a reach by its type.
   */
  readonly sharedReachValues: ReadonlySet<string>;
  readonly kindValues: ReadonlySet<string>;
  /** Every property an outcome in the contract union has. */
  readonly outcomeKeys: ReadonlySet<string>;
  /** `SEARCH_PAGE_REACH.*` and each outcome constant's `type`. */
  readonly constantMembers: ReadonlySet<number>;
};

const exportedSymbol = (
  exports: ReadonlyMap<string, CompilerSymbol>,
  name: string,
): CompilerSymbol =>
  exports.get(name) ??
  panic(`${SEARCH_CONTRACT_FILE} no longer exports ${name}`);

const stringLiteralsOf = async (type: Type): Promise<string[]> => {
  if (type.isStringLiteralType()) {
    return [type.value];
  }
  if (!type.isUnionType()) {
    return panic(
      `Expected string literals, got type flags ${String(type.flags)}`,
    );
  }
  return (
    await Promise.all((await type.getTypes()).map(stringLiteralsOf))
  ).flat();
};

const resolveContract = async (
  checker: Checker,
  contractPath: string,
): Promise<ContractSymbols> => {
  const moduleSymbol =
    (await checker.getSymbolOfSourceFile(contractPath)) ??
    panic(`${contractPath} has no module symbol`);
  const exports = new Map<string, CompilerSymbol>(
    [...(await moduleSymbol.getExports())].map(([name, symbol]) => [
      String(name),
      symbol,
    ]),
  );
  const outcome = await checker.getDeclaredTypeOfSymbol(
    exportedSymbol(exports, "CaseLawSearchPaginationOutcome"),
  );
  const reachType = await checker.getDeclaredTypeOfSymbol(
    exportedSymbol(exports, "SearchPageReach"),
  );
  const reachConstantType = await checker.getTypeOfSymbol(
    exportedSymbol(exports, "SEARCH_PAGE_REACH"),
  );
  const constantMembers = new Set<number>(
    (await reachConstantType.getProperties()).map(({ id }) => id),
  );
  const kindValues = new Set<string>();
  const reasonValues = new Set<string>();
  const outcomeKeys = new Set<string>();
  for (const member of outcome.isUnionType()
    ? await outcome.getTypes()
    : [outcome]) {
    for (const { name } of await member.getProperties()) {
      outcomeKeys.add(name);
    }
    const kind =
      (await member.getProperty("type")) ??
      panic("An outcome in the contract union has no `type`");
    for (const value of await stringLiteralsOf(
      await checker.getTypeOfSymbol(kind),
    )) {
      kindValues.add(value);
    }
    const reason = await member.getProperty("reason");
    if (reason !== undefined) {
      for (const value of await stringLiteralsOf(
        await checker.getTypeOfSymbol(reason),
      )) {
        reasonValues.add(value);
      }
    }
  }
  const reachValues = new Set(await stringLiteralsOf(reachType));
  // Each exported outcome constant: its `type` member is the kind a reader
  // compares against.
  for (const symbol of exports.values()) {
    const declaration = await symbol.valueDeclaration?.resolve();
    if (declaration === undefined || !ts.isVariableDeclaration(declaration)) {
      continue;
    }
    const type = await checker.getTypeOfSymbol(symbol);
    if (!type.isObjectType()) {
      continue;
    }
    const properties = await type.getProperties();
    const kind = properties.find(({ name }) => name === "type");
    if (
      kind === undefined ||
      !properties.every(({ name }) => outcomeKeys.has(name))
    ) {
      continue;
    }
    const kindType = await checker.getTypeOfSymbol(kind);
    if (kindType.isStringLiteralType() && kindValues.has(kindType.value)) {
      constantMembers.add(kind.id);
    }
  }
  return {
    reachValues,
    sharedReachValues: new Set(
      [...reachValues].filter((value) => reasonValues.has(value)),
    ),
    kindValues,
    outcomeKeys,
    constantMembers,
  };
};

const NULLISH_TYPES: ReadonlySet<string> = new Set([
  "null",
  "undefined",
  "void",
]);
const OPAQUE_TYPES: ReadonlySet<string> = new Set([
  "any",
  "unknown",
  "never",
  "error",
]);

const isIntrinsicIn = (type: Type, names: ReadonlySet<string>): boolean =>
  type.isIntrinsicType() && names.has(type.intrinsicName);

const isObjectLike = (type: Type): boolean =>
  type.isObjectType() || type.isUnionType() || type.isIntersectionType();

/** One answer per type: the checker interns types, so an id names one. */
const memoByType = <T>(compute: (type: Type) => Promise<T>) => {
  const memo = new Map<number, Promise<T>>();
  return async (type: Type): Promise<T> => {
    const known = memo.get(type.id);
    if (known !== undefined) {
      return await known;
    }
    const computed = compute(type);
    memo.set(type.id, computed);
    return await computed;
  };
};

type TypeClassifier = {
  readonly valueKind: (type: Type) => Promise<ValueKind | null>;
  readonly keeps: (kind: ValueKind, target: Type) => Promise<boolean>;
};

const typeClassifier = (
  checker: Checker,
  contract: ContractSymbols,
): TypeClassifier => {
  /** The string literals a type holds besides null and undefined, or null. */
  const literalsOf = memoByType(
    async (type): Promise<readonly string[] | null> => {
      if (type.isStringLiteralType()) {
        return [type.value];
      }
      if (!type.isUnionType()) {
        return null;
      }
      const values: string[] = [];
      for (const member of await type.getTypes()) {
        if (isIntrinsicIn(member, NULLISH_TYPES)) {
          continue;
        }
        if (!member.isStringLiteralType()) {
          return null;
        }
        values.push(member.value);
      }
      return values.length === 0 ? null : values;
    },
  );

  const within = async (type: Type, allowed: ReadonlySet<string>) =>
    (await literalsOf(type))?.every((value) => allowed.has(value)) === true;

  /**
   * An object shaped as an outcome: its kind is one of the contract's and it
   * holds nothing an outcome does not. The wire's own outcome types match;
   * a result that merely says `type: "complete"` next to its rows, or an
   * element typed `{ type: any }`, does not.
   */
  const isOutcomeShape = async (member: Type): Promise<boolean> => {
    if (!member.isObjectType()) {
      return false;
    }
    const properties = await member.getProperties();
    const kind = properties.find(({ name }) => name === "type");
    return (
      kind !== undefined &&
      properties.every(({ name }) => contract.outcomeKeys.has(name)) &&
      (await within(await checker.getTypeOfSymbol(kind), contract.kindValues))
    );
  };

  const isOutcome = memoByType(async (type): Promise<boolean> => {
    if (isIntrinsicIn(type, OPAQUE_TYPES) || !isObjectLike(type)) {
      return false;
    }
    const present = await checker.getNonNullableType(type);
    if (isIntrinsicIn(present, OPAQUE_TYPES)) {
      return false;
    }
    const members = present.isUnionType()
      ? await present.getTypes()
      : [present];
    for (const member of members) {
      if (!(await isOutcomeMember(member))) {
        return false;
      }
    }
    return members.length > 0;
  });

  /** A generic outcome is checked by what it is bound to. */
  const isOutcomeMember = async (member: Type): Promise<boolean> => {
    if (!member.isTypeParameter()) {
      return await isOutcomeShape(member);
    }
    const bound = await checker.getBaseConstraintOfType(member);
    return bound !== undefined && (await isOutcome(bound));
  };

  /** Whether a slot of this type lets its holder read `type` as it likes. */
  const isKindReadable = memoByType(async (type): Promise<boolean> => {
    if (isIntrinsicIn(type, OPAQUE_TYPES)) {
      return false;
    }
    const apparent = await (
      await checker.getNonNullableType(type)
    ).getApparentType();
    return (await apparent.getProperty("type")) !== undefined;
  });

  return {
    valueKind: async (type) => {
      const values = await literalsOf(type);
      if (
        values !== null &&
        values.every((value) => contract.reachValues.has(value)) &&
        values.some((value) => !contract.sharedReachValues.has(value))
      ) {
        return VALUE_KINDS.REACH;
      }
      if (await within(type, contract.kindValues)) {
        return VALUE_KINDS.KIND;
      }
      return (await isOutcome(type)) ? VALUE_KINDS.OUTCOME : null;
    },
    keeps: async (kind, target) => {
      switch (kind) {
        case VALUE_KINDS.REACH:
          return await within(target, contract.reachValues);
        case VALUE_KINDS.KIND:
          return await within(target, contract.kindValues);
        case VALUE_KINDS.OUTCOME:
          return (await isOutcome(target)) || !(await isKindReadable(target));
        default:
          kind satisfies never;
          return panic(`Unknown value kind ${String(kind)}`);
      }
    },
  };
};

/** A node a value passes through unchanged on its way to where it is used. */
const passesThrough = (node: ts.Node, parent: ts.Node): boolean => {
  if (
    ts.isParenthesizedExpression(parent) ||
    ts.isSatisfiesExpression(parent) ||
    ts.isNonNullExpression(parent) ||
    ts.isAwaitExpression(parent)
  ) {
    return true;
  }
  if (ts.isConditionalExpression(parent)) {
    return parent.whenTrue === node || parent.whenFalse === node;
  }
  if (!ts.isBinaryExpression(parent)) {
    return false;
  }
  const operator = parent.operatorToken.kind;
  return (
    operator === ts.SyntaxKind.QuestionQuestionToken ||
    (RIGHT_PASSING.has(operator) && parent.right === node)
  );
};

const RIGHT_PASSING: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.CommaToken,
]);

const COMPARISONS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.InstanceOfKeyword,
]);

/** Whether an identifier is read as a value here, not declared or named. */
const isValueIdentifier = (node: ts.Identifier): boolean => {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent)) {
    return true;
  }
  if (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    ts.isQualifiedName(parent) ||
    ts.isLabeledStatement(parent) ||
    ts.isBreakStatement(parent) ||
    ts.isContinueStatement(parent) ||
    ts.isMetaProperty(parent) ||
    ts.isJsxAttribute(parent) ||
    ts.isJsxOpeningElement(parent) ||
    ts.isJsxClosingElement(parent) ||
    ts.isJsxSelfClosingElement(parent)
  ) {
    return false;
  }
  if ("propertyName" in parent && parent.propertyName === node) {
    return false;
  }
  return !("name" in parent && parent.name === node);
};

const isConstAssertion = (type: ts.TypeNode): boolean =>
  ts.isTypeReferenceNode(type) &&
  ts.isIdentifier(type.typeName) &&
  type.typeName.text === "const";

const isSkippedSubtree = (node: ts.Node): boolean =>
  ts.isTypeNode(node) ||
  ts.isImportDeclaration(node) ||
  ts.isExportDeclaration(node) ||
  ts.isTypeAliasDeclaration(node) ||
  ts.isInterfaceDeclaration(node) ||
  ts.isImportEqualsDeclaration(node);

const isValueCandidate = (node: ts.Node): node is ts.Expression =>
  (ts.isIdentifier(node) && isValueIdentifier(node)) ||
  ts.isPropertyAccessExpression(node) ||
  ts.isElementAccessExpression(node) ||
  ts.isCallExpression(node) ||
  ts.isAwaitExpression(node);

/** The key of an object binding element, when it is written out. */
const bindingKey = (element: ts.BindingElement): ts.Node | undefined =>
  element.propertyName ??
  (element.name !== undefined && ts.isIdentifier(element.name)
    ? element.name
    : undefined);

const keyText = (key: ts.Node): string | undefined =>
  ts.isIdentifier(key) ||
  ts.isStringLiteral(key) ||
  ts.isNoSubstitutionTemplateLiteral(key)
    ? key.text
    : undefined;

type ScanOptions = {
  readonly program: Program;
  readonly checker: Checker;
  readonly repositoryRoot: string;
  readonly contractFile: string;
  readonly isInScope: (relativePath: string) => boolean;
  /** Files whose functions and parameter types are owners of the page end. */
  readonly ownerFiles: ReadonlySet<string>;
};

/** What every step of a scan reads: the program's checker and the contract. */
type Scan = {
  readonly checker: Checker;
  readonly contract: ContractSymbols;
  readonly types: TypeClassifier;
  readonly ownerFiles: ReadonlySet<string>;
  readonly canonicalFile: (fileName: string) => string;
};

/**
 * A program reaches a workspace package through its `node_modules` link;
 * the file is the package's own, so it is named by its real path.
 */
const canonicalFileNames = (repositoryRoot: string) => {
  const known = new Map<string, string>();
  return (fileName: string): string => {
    const cached = known.get(fileName);
    if (cached !== undefined) {
      return cached;
    }
    const canonical = repoRelativePath(
      repositoryRoot,
      existsSync(fileName) ? realpathSync(fileName) : fileName,
    );
    known.set(fileName, canonical);
    return canonical;
  };
};

const relativeFileOf = (scan: Scan, node: ts.Node): string =>
  scan.canonicalFile(node.getSourceFile().fileName);

const isOwnerNode = (scan: Scan, node: ts.Node | undefined): boolean =>
  node !== undefined && scan.ownerFiles.has(relativeFileOf(scan, node));

const isProjectSource = (scan: Scan, node: ts.Node): boolean => {
  const source = node.getSourceFile();
  const file = scan.canonicalFile(source.fileName);
  return (
    !source.isDeclarationFile &&
    !file.includes("node_modules/") &&
    !file.startsWith("..")
  );
};

const isOwnerType = async (scan: Scan, type: Type): Promise<boolean> => {
  const present = await scan.checker.getNonNullableType(type);
  const symbol =
    (await type.getAliasSymbol()) ??
    (await present.getAliasSymbol()) ??
    (await present.getSymbol());
  for (const handle of symbol?.declarations ?? []) {
    if (isOwnerNode(scan, await handle.resolve())) {
      return true;
    }
  }
  return false;
};

/** The type a shorthand property's value lands in, when one is given. */
const shorthandTarget = async (
  checker: Checker,
  property: ts.ShorthandPropertyAssignment,
): Promise<Type | undefined> => {
  const { parent: literal } = property;
  const name = keyText(property.name);
  if (!ts.isObjectLiteralExpression(literal) || name === undefined) {
    return undefined;
  }
  const objectType = await checker.getContextualType(literal);
  if (objectType === undefined) {
    return undefined;
  }
  const member = await (
    await checker.getNonNullableType(objectType)
  ).getProperty(name);
  return member === undefined
    ? await objectType.getStringIndexType()
    : await checker.getTypeOfSymbol(member);
};

const isTypeKey = async (checker: Checker, key: ts.Node): Promise<boolean> => {
  if (keyText(key) === "type") {
    return true;
  }
  if (!ts.isComputedPropertyName(key)) {
    return false;
  }
  const type = await checker.getTypeAtLocation(key.expression);
  return type.isStringLiteralType() && type.value === "type";
};

const isConstantMember = async (
  scan: Scan,
  node: ts.Node,
): Promise<boolean> => {
  if (!ts.isPropertyAccessExpression(node)) {
    return false;
  }
  const symbol = await scan.checker.getSymbolAtLocation(node.name);
  return symbol !== undefined && scan.contract.constantMembers.has(symbol.id);
};

/**
 * The type a function declares for the parameter at `index`, before a call
 * instantiates it: a generic parameter is its constraint, so a value cannot
 * hide in a type argument inferred from it.
 */
const declaredParameterType = async (
  checker: Checker,
  declaration: ts.Node,
  index: number,
): Promise<Type | undefined> => {
  if (!ts.isSignatureDeclaration(declaration)) {
    return undefined;
  }
  const { parameters } = declaration;
  const last = parameters.at(-1);
  const parameter =
    parameters.at(index) ??
    (last?.dotDotDotToken === undefined ? undefined : last);
  if (parameter === undefined) {
    return undefined;
  }
  let type = await checker.getTypeAtLocation(parameter);
  if (parameter.dotDotDotToken !== undefined) {
    type = (await type.getNumberIndexType()) ?? type;
  }
  return type.isTypeParameter()
    ? ((await checker.getBaseConstraintOfType(type)) ??
        (await checker.getUnknownType()))
    : type;
};

/** A `let` declared without a type or a value takes whatever it is given. */
const isEvolvingTarget = async (
  checker: Checker,
  target: ts.Expression,
): Promise<boolean> => {
  if (!ts.isIdentifier(target)) {
    return false;
  }
  const symbol = await checker.getSymbolAtLocation(target);
  const declaration = await symbol?.valueDeclaration?.resolve();
  return (
    declaration !== undefined &&
    ts.isVariableDeclaration(declaration) &&
    declaration.type === undefined &&
    declaration.initializer === undefined
  );
};

/** A value of `kind` at `node`, after the nodes it passes through unchanged. */
type Placement = {
  readonly scan: Scan;
  readonly value: ts.Expression;
  readonly node: ts.Node;
  readonly kind: ValueKind;
  readonly constant: boolean;
};

/** Whether a value may move into a slot of type `target`, or how it widens. */
const movedInto = async (
  { scan, kind }: Placement,
  target: Type | undefined,
): Promise<ReadKind | null> => {
  if (
    target === undefined ||
    (await scan.types.keeps(kind, target)) ||
    (await isOwnerType(scan, target))
  ) {
    return null;
  }
  return kind === VALUE_KINDS.OUTCOME ? "OUTCOME_WIDENED" : "WIDENED";
};

const binaryVerdict = async (
  placement: Placement,
  parent: ts.BinaryExpression,
): Promise<ReadKind | null> => {
  const { scan, node, kind } = placement;
  const operator = parent.operatorToken.kind;
  if (operator === ts.SyntaxKind.EqualsToken) {
    if (
      parent.left === node ||
      (await isEvolvingTarget(scan.checker, parent.left))
    ) {
      return null;
    }
    return await movedInto(
      placement,
      await scan.checker.getTypeAtLocation(parent.left),
    );
  }
  if (operator === ts.SyntaxKind.CommaToken && parent.left === node) {
    return null;
  }
  if (kind !== VALUE_KINDS.OUTCOME) {
    return "DECIDED";
  }
  const other = parent.left === node ? parent.right : parent.left;
  // Whether an outcome is there at all is not its kind.
  const nullish = isIntrinsicIn(
    await scan.checker.getTypeAtLocation(other),
    NULLISH_TYPES,
  );
  return COMPARISONS.has(operator) && !nullish ? "OUTCOME_COMPARED" : null;
};

type InitializedDeclaration =
  | ts.VariableDeclaration
  | ts.ParameterDeclaration
  | ts.BindingElement
  | ts.PropertyDeclaration;

const isInitializerOf = (
  parent: ts.Node,
  node: ts.Node,
): parent is InitializedDeclaration =>
  (ts.isVariableDeclaration(parent) ||
    ts.isParameterDeclaration(parent) ||
    ts.isBindingElement(parent) ||
    ts.isPropertyDeclaration(parent)) &&
  parent.initializer === node;

const initializerVerdict = async (
  placement: Placement,
  parent: InitializedDeclaration,
): Promise<ReadKind | null> => {
  const { checker } = placement.scan;
  if (!ts.isVariableDeclaration(parent)) {
    return parent.name === undefined
      ? null
      : await movedInto(
          placement,
          await checker.getTypeAtLocation(parent.name),
        );
  }
  if (placement.constant) {
    return "ALIASED";
  }
  return parent.type === undefined
    ? null
    : await movedInto(
        placement,
        await checker.getTypeFromTypeNode(parent.type),
      );
};

/** A slot whose type is the one the surrounding code expects there. */
const isContextualSlot = (parent: ts.Node, node: ts.Node): boolean =>
  (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
  ts.isShorthandPropertyAssignment(parent) ||
  ts.isReturnStatement(parent) ||
  (ts.isArrowFunction(parent) && parent.body === node) ||
  ts.isArrayLiteralExpression(parent) ||
  (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent));

const contextualVerdict = async (
  placement: Placement,
  parent: ts.Node,
): Promise<ReadKind | null> => {
  const { scan, node } = placement;
  if (ts.isShorthandPropertyAssignment(parent)) {
    return await movedInto(
      placement,
      await shorthandTarget(scan.checker, parent),
    );
  }
  return await movedInto(
    placement,
    ts.isExpression(node)
      ? await scan.checker.getContextualType(node)
      : undefined,
  );
};

const argumentIndex = (
  parent: ts.CallExpression | ts.NewExpression,
  node: ts.Node,
): number =>
  ts.isExpression(node) ? (parent.arguments?.indexOf(node) ?? -1) : -1;

const callVerdict = async (
  placement: Placement,
  parent: ts.CallExpression | ts.NewExpression,
): Promise<ReadKind | null> => {
  const { scan, node, value, kind } = placement;
  const signature = await scan.checker.getResolvedSignature(parent);
  const declaration = await signature.declaration?.resolve();
  if (isOwnerNode(scan, declaration)) {
    return null;
  }
  if (declaration !== undefined && isProjectSource(scan, declaration)) {
    return await movedInto(
      placement,
      await declaredParameterType(
        scan.checker,
        declaration,
        argumentIndex(parent, node),
      ),
    );
  }
  // A library cannot be told the contract's types: it may build a schema
  // from a constant, but anything it receives otherwise it can compare.
  if (kind === VALUE_KINDS.OUTCOME) {
    return await movedInto(
      placement,
      ts.isExpression(node)
        ? await scan.checker.getContextualType(node)
        : undefined,
    );
  }
  return node === value && (await isConstantMember(scan, value))
    ? null
    : "WIDENED";
};

/**
 * Where a value of `kind` ends up: `null` when it moves into a slot that
 * keeps it, otherwise how it is read.
 */
const verdict = async (
  scan: Scan,
  { value, kind, constant }: Pick<Placement, "value" | "kind" | "constant">,
): Promise<ReadKind | null> => {
  let node: ts.Node = value;
  while (passesThrough(node, node.parent)) {
    node = node.parent;
  }
  const { parent } = node;
  const placement: Placement = { scan, value, node, kind, constant };
  if (ts.isBinaryExpression(parent)) {
    return await binaryVerdict(placement, parent);
  }
  if (ts.isSwitchStatement(parent) || ts.isCaseClause(parent)) {
    return kind === VALUE_KINDS.OUTCOME ? "OUTCOME_COMPARED" : "DECIDED";
  }
  if (isInitializerOf(parent, node)) {
    return await initializerVerdict(placement, parent);
  }
  if (isContextualSlot(parent, node)) {
    return await contextualVerdict(placement, parent);
  }
  if (ts.isAsExpression(parent) || ts.isTypeAssertion(parent)) {
    return isConstAssertion(parent.type)
      ? null
      : await movedInto(
          placement,
          await scan.checker.getTypeFromTypeNode(parent.type),
        );
  }
  if (
    (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
    argumentIndex(parent, node) !== -1
  ) {
    return await callVerdict(placement, parent);
  }
  return kind === VALUE_KINDS.OUTCOME ? null : "DECIDED";
};

/** A read on the line it starts; a case belongs to its switch. */
const readAt = (scan: Scan, read: ts.Node, kind: ReadKind): PageEndRead => {
  const switchStatement = ts.isCaseClause(read.parent)
    ? read.parent.parent.parent
    : undefined;
  const node =
    switchStatement !== undefined && ts.isSwitchStatement(switchStatement)
      ? switchStatement
      : read;
  const source = node.getSourceFile();
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  const text = source.text.split("\n")[line]?.trim() ?? "";
  return { file: relativeFileOf(scan, node), line: line + 1, kind, text };
};

type FileCandidates = {
  readonly values: ts.Expression[];
  readonly kindReads: ts.Node[];
};

const fileCandidates = (source: ts.SourceFile): FileCandidates => {
  const values: ts.Expression[] = [];
  const kindReads: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (isSkippedSubtree(node)) {
      return;
    }
    if (isValueCandidate(node)) {
      values.push(node);
    }
    if (
      (ts.isPropertyAccessExpression(node) && node.name.text === "type") ||
      ts.isElementAccessExpression(node) ||
      (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent))
    ) {
      kindReads.push(node);
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return { values, kindReads };
};

const valueReads = async (
  scan: Scan,
  values: readonly ts.Expression[],
): Promise<PageEndRead[]> => {
  const reads: PageEndRead[] = [];
  const valueTypes = await scan.checker.getTypeAtLocation([...values]);
  for (const [index, value] of values.entries()) {
    const type = valueTypes[index] ?? panic("Missing value type");
    // The contract's constants are followed by symbol: their literals are
    // shared (`SEARCH_PAGE_END.COMPLETE` is "complete" too, and `scan_budget`
    // is a reason), so they may not be aliased either.
    const constantValue = type.isStringLiteralType() ? type.value : undefined;
    const constant =
      constantValue !== undefined && (await isConstantMember(scan, value));
    let kind = await scan.types.valueKind(type);
    if (constant) {
      kind = scan.contract.reachValues.has(constantValue)
        ? VALUE_KINDS.REACH
        : VALUE_KINDS.KIND;
    }
    // A kind read off an outcome is reported where it is read.
    if (kind === null || (kind === VALUE_KINDS.KIND && !constant)) {
      continue;
    }
    const read = await verdict(scan, { value, kind, constant });
    if (read !== null) {
      reads.push(readAt(scan, value, read));
    }
  }
  return reads;
};

/** Whether a destructuring takes the kind out of an outcome. */
const isKindBinding = async (
  scan: Scan,
  element: ts.BindingElement,
): Promise<boolean> => {
  const key = bindingKey(element);
  if (key === undefined || !(await isTypeKey(scan.checker, key))) {
    return false;
  }
  const { checker, types } = scan;
  if (
    (await types.valueKind(await checker.getTypeAtLocation(element.parent))) ===
    VALUE_KINDS.OUTCOME
  ) {
    return true;
  }
  return (
    element.name !== undefined &&
    (await types.valueKind(await checker.getTypeAtLocation(element.name))) ===
      VALUE_KINDS.KIND
  );
};

/** Whether an access reads `type` off an outcome other than a constant. */
const isKindAccess = async (
  scan: Scan,
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): Promise<boolean> => {
  const { checker, types } = scan;
  if (ts.isElementAccessExpression(node)) {
    const key = await checker.getTypeAtLocation(node.argumentExpression);
    if (!key.isStringLiteralType() || key.value !== "type") {
      return false;
    }
  }
  if (await isConstantMember(scan, node)) {
    return false;
  }
  return (
    (await types.valueKind(
      await checker.getTypeAtLocation(node.expression),
    )) === VALUE_KINDS.OUTCOME
  );
};

const kindReadsOf = async (
  scan: Scan,
  nodes: readonly ts.Node[],
): Promise<PageEndRead[]> => {
  const reads: PageEndRead[] = [];
  for (const node of nodes) {
    const isKindRead = ts.isBindingElement(node)
      ? await isKindBinding(scan, node)
      : (ts.isPropertyAccessExpression(node) ||
          ts.isElementAccessExpression(node)) &&
        (await isKindAccess(scan, node));
    if (isKindRead) {
      reads.push(readAt(scan, node, "OUTCOME_KIND"));
    }
  }
  return reads;
};

/** The contract as one program sees it, across every link it reaches it by. */
const programContract = async (
  { program, checker, contractFile }: ScanOptions,
  canonicalFile: (fileName: string) => string,
): Promise<ContractSymbols> => {
  const fileNames = await program.getSourceFileNames();
  // A program can reach the contract by more than one link; each copy has
  // its own constants.
  const copies = await Promise.all(
    fileNames
      .filter((fileName) => canonicalFile(fileName) === contractFile)
      .map(async (fileName) => await resolveContract(checker, fileName)),
  );
  const [first] = copies;
  if (first === undefined) {
    return panic(`${contractFile} is not part of the program`);
  }
  return {
    ...first,
    constantMembers: new Set(
      copies.flatMap(({ constantMembers }) => [...constantMembers]),
    ),
  };
};

/**
 * Every line, in the files in scope, that decides a page's end: reads an
 * outcome's kind, decides on a reach or a kind, or widens one of them (or an
 * outcome) into a slot that can compare it without the contract's types.
 */
export const scanPageEndReads = async (
  options: ScanOptions,
): Promise<PageEndRead[]> => {
  const { program, checker, repositoryRoot, isInScope, ownerFiles } = options;
  const canonicalFile = canonicalFileNames(repositoryRoot);
  const contract = await programContract(options, canonicalFile);
  const scan: Scan = {
    checker,
    contract,
    types: typeClassifier(checker, contract),
    ownerFiles,
    canonicalFile,
  };
  const reads: PageEndRead[] = [];
  const scanned = new Set<string>();
  for (const fileName of await program.getSourceFileNames()) {
    const source =
      (await program.getSourceFile(fileName)) ??
      panic(`Missing program source: ${fileName}`);
    const file = canonicalFile(source.fileName);
    if (source.isDeclarationFile || !isInScope(file) || scanned.has(file)) {
      continue;
    }
    scanned.add(file);
    const { values, kindReads } = fileCandidates(source);
    reads.push(
      ...(await valueReads(scan, values)),
      ...(await kindReadsOf(scan, kindReads)),
    );
  }
  return reads;
};

const describeRead = ({ file, line, kind, text }: PageEndRead) =>
  `${file}:${String(line)}: ${READ_KINDS[kind]}: ${text}`;

/** The lines each file decides a page's end on, one per line. */
const readLinesByFile = (
  reads: readonly PageEndRead[],
): Map<string, Map<number, PageEndRead>> => {
  const byFile = new Map<string, Map<number, PageEndRead>>();
  for (const read of reads) {
    const lines = byFile.get(read.file) ?? new Map<number, PageEndRead>();
    if (!lines.has(read.line)) {
      lines.set(read.line, read);
    }
    byFile.set(read.file, lines);
  }
  return byFile;
};

/** What differs from the permitted readers and their counts. */
export const permittedReadProblems = (
  reads: readonly PageEndRead[],
  permitted: Readonly<Record<string, { readonly reads: number }>>,
): string[] => {
  const byFile = readLinesByFile(reads);
  const problems: string[] = [];
  for (const [file, lines] of byFile) {
    if (!Object.hasOwn(permitted, file)) {
      problems.push(...[...lines.values()].map(describeRead));
    }
  }
  for (const [file, { reads: expected }] of Object.entries(permitted)) {
    const lines = byFile.get(file) ?? new Map<number, PageEndRead>();
    if (lines.size !== expected) {
      problems.push(
        `${file}: holds ${String(lines.size)} page-end read lines, permitted ${String(expected)}:`,
        ...[...lines.values()].map((read) => `  ${describeRead(read)}`),
      );
    }
  }
  return problems;
};

// The published CLI cannot import the private contract; its copy of the
// owner is bound by scripts/cli-page-end.test.ts instead.
const isProductSource = (file: string): boolean =>
  /^(?:apps|packages)\/[^/]+\/src\//u.test(file) &&
  !file.startsWith("packages/cli/") &&
  !/\.(?:test|spec|type-test)\.tsx?$/u.test(file) &&
  !file.includes("/tests/") &&
  !file.includes("/generated/");

type OpenedProject = Awaited<ReturnType<typeof createProgram>>;

/**
 * Opens a project for the check. A project that does not type-check has
 * error types where the check needs real ones, so any diagnostic fails it.
 */
export const openCheckedProject = async (
  configPath: string,
): Promise<OpenedProject> => {
  if (!existsSync(configPath)) {
    return panic(`${configPath} is missing; update SEARCH_PAGE_END_PROJECTS`);
  }
  const opened = await createProgram({ configPath });
  const { program } = opened;
  const diagnostics = [
    ...(await program.getConfigFileParsingDiagnostics()),
    ...(await program.getProgramDiagnostics()),
    ...(await program.getGlobalDiagnostics()),
    ...(await program.getSyntacticDiagnostics()),
    ...(await program.getBindDiagnostics()),
    ...(await program.getSemanticDiagnostics()),
  ];
  if (diagnostics.length > 0) {
    const formatted = formatDiagnostics(diagnostics, program);
    await opened.close();
    return panic(
      `${configPath} does not type-check (${String(diagnostics.length)} diagnostics):\n${formatted}`,
    );
  }
  return opened;
};

const run = async (): Promise<number> => {
  const reads: PageEndRead[] = [];
  for (const project of SEARCH_PAGE_END_PROJECTS) {
    const opened = await openCheckedProject(path.join(REPO_ROOT, project));
    try {
      reads.push(
        ...(await scanPageEndReads({
          program: opened.program,
          checker: opened.checker,
          repositoryRoot: REPO_ROOT,
          contractFile: SEARCH_CONTRACT_FILE,
          isInScope: isProductSource,
          ownerFiles: new Set(Object.keys(PERMITTED_READERS)),
        })),
      );
    } finally {
      await opened.close();
    }
  }
  const problems = permittedReadProblems(reads, PERMITTED_READERS);
  for (const problem of problems) {
    console.error(problem);
  }
  if (problems.length > 0) {
    console.error(
      "A page's end is decided by searchPageEnd, toolPageEnd or answeredPageOutcome; ask one of them instead.",
    );
    return 1;
  }
  console.log(
    `search-page-end-readers: ${String(SEARCH_PAGE_END_PROJECTS.length)} projects, only the permitted readers decide a page's end`,
  );
  return 0;
};

if (import.meta.main) {
  process.exitCode = await run();
}
