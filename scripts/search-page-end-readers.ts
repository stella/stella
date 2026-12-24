// Whether a search page ended, stopped or continues is decided in one place
// per side of the wire. A reader that branches on an outcome's kind or a
// page's reach decides it again and can drift from the owner, so every other
// reader asks an owner.
//
// The check runs on the type checker and matches by declaration: an outcome
// is a value whose `type` property resolves to a property the contract's
// outcome constants declare, and a read is any access whose property
// resolves to one of those declarations or to a member of
// `SEARCH_PAGE_REACH`. Generics, spreads, intersections and aliases keep the
// declarations, so a read through them is still seen. A reach is a string
// with no declaration of its own, so a reach value is any value whose type
// holds only the contract's reach literals. A read is a typed decision:
// comparing, switching on, indexing by or reading off a kind or a reach.
// Moving a value into a slot (a property, an argument, a string) decides
// nothing; hiding one from the checker (`as any`, `as unknown`, a computed
// key) counts as a read. A value already laundered into `unknown`, `any` or
// `object` is the unsafe-access lint rules' to report.

import { panic } from "better-result";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import * as ts from "tsrs/ast";
import {
  type Checker,
  formatDiagnostics,
  type Symbol as CompilerSymbol,
  type Type,
} from "tsrs/async";
import * as v from "valibot";

import { mapWithConcurrency } from "@stll/concurrency";
import { repoRelativePath } from "@stll/portable-path";

import { createProgram } from "../packages/scripts/src/typescript-program.ts";
import {
  affectedPackages,
  readSelectionGraph,
  type SelectionGraph,
} from "./ci-affected-selection";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

export const SEARCH_CONTRACT_FILE = "packages/api-contract/src/search.ts";
const CONTRACT_PACKAGE = "@stll/api-contract";

/** The contract's outcome unions; every member is an exported constant. */
const OUTCOME_UNIONS = [
  "CaseLawSearchPaginationOutcome",
  "ToolSearchPaginationOutcome",
] as const;

/**
 * Packages that depend on the contract but are not loaded, and why. Every
 * other dependent is loaded with its own tsconfig.
 */
const EXCLUDED_DEPENDENTS: Readonly<Record<string, string>> = {};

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
  ALIASED: "aliases a page-end constant, which hides where it is compared",
  OUTCOME_COMPARED: "compares or tests an outcome object",
  ESCAPED:
    "hides a page-end value from the checker (any, unknown or a computed key)",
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

/** What the contract declares, each declaration named by its location. */
type ContractDeclarations = {
  /**
   * The kind property of every outcome constant. A reason says why a page
   * stopped, not whether it ended, so reading one is not a page-end read.
   */
  readonly kindProperties: ReadonlySet<string>;
  /** The members of `SEARCH_PAGE_REACH`. */
  readonly reachProperties: ReadonlySet<string>;
  /** `SEARCH_PAGE_REACH` and every outcome constant. */
  readonly constants: ReadonlySet<string>;
  readonly reachValues: ReadonlySet<string>;
  /**
   * Reach values another contract union also uses: `scan_budget` is a
   * truncation's reason too, so a value holding only these is not known to
   * be a reach by its type.
   */
  readonly sharedReachValues: ReadonlySet<string>;
  /** The names of every property the kind and reach sets declare. */
  readonly memberNames: ReadonlySet<string>;
};

/** Where a declaration is, the same for every copy of a file a program loads. */
type DeclarationKey = (node: ts.Node) => string;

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

const declarationKeysOf = async (
  symbol: CompilerSymbol,
  keyOf: DeclarationKey,
): Promise<string[]> =>
  await Promise.all(
    symbol.declarations.map(async (handle) =>
      keyOf(
        (await handle.resolve()) ??
          panic(`A declaration of ${symbol.name} did not resolve`),
      ),
    ),
  );

const unionMembers = async (type: Type): Promise<readonly Type[]> =>
  type.isUnionType() ? await type.getTypes() : [type];

/** The property an outcome's kind is stated in. */
const OUTCOME_KIND_PROPERTY = "type";

type ContractScratch = {
  kindProperties: Set<string>;
  reasonValues: Set<string>;
  memberNames: Set<string>;
};

/** Records an outcome constant's kind and the reason values it holds. */
const recordOutcomeConstant = async (
  checker: Checker,
  {
    type,
    keyOf,
    scratch,
  }: { type: Type; keyOf: DeclarationKey; scratch: ContractScratch },
) => {
  for (const property of await type.getProperties()) {
    if (property.name !== OUTCOME_KIND_PROPERTY) {
      for (const value of await stringLiteralsOf(
        await checker.getTypeOfSymbol(property),
      )) {
        scratch.reasonValues.add(value);
      }
      continue;
    }
    scratch.memberNames.add(property.name);
    for (const key of await declarationKeysOf(property, keyOf)) {
      scratch.kindProperties.add(key);
    }
  }
};

const resolveContract = async (
  checker: Checker,
  contractPath: string,
  keyOf: DeclarationKey,
): Promise<ContractDeclarations> => {
  const moduleSymbol =
    (await checker.getSymbolOfSourceFile(contractPath)) ??
    panic(`${contractPath} has no module symbol`);
  const exports = new Map<string, CompilerSymbol>(
    [...(await moduleSymbol.getExports())].map(([name, symbol]) => [
      String(name),
      symbol,
    ]),
  );
  const outcomeMembers = new Set<number>();
  for (const union of OUTCOME_UNIONS) {
    for (const member of await unionMembers(
      await checker.getDeclaredTypeOfSymbol(exportedSymbol(exports, union)),
    )) {
      outcomeMembers.add(member.id);
    }
  }
  const scratch: ContractScratch = {
    kindProperties: new Set(),
    reasonValues: new Set(),
    memberNames: new Set(),
  };
  const constants = new Set<string>();
  const constantTypes = new Set<number>();
  for (const symbol of exports.values()) {
    const declaration = await symbol.valueDeclaration?.resolve();
    if (declaration === undefined || !ts.isVariableDeclaration(declaration)) {
      continue;
    }
    const type = await checker.getTypeOfSymbol(symbol);
    if (!outcomeMembers.has(type.id)) {
      continue;
    }
    constants.add(keyOf(declaration));
    constantTypes.add(type.id);
    await recordOutcomeConstant(checker, { type, keyOf, scratch });
  }
  if ([...outcomeMembers].some((id) => !constantTypes.has(id))) {
    return panic(
      `An outcome in ${OUTCOME_UNIONS.join(" or ")} is not an exported constant of ${SEARCH_CONTRACT_FILE}`,
    );
  }
  const reachConstant = exportedSymbol(exports, "SEARCH_PAGE_REACH");
  const reachDeclaration =
    (await reachConstant.valueDeclaration?.resolve()) ??
    panic("SEARCH_PAGE_REACH has no declaration");
  constants.add(keyOf(reachDeclaration));
  const reachProperties = new Set<string>();
  for (const member of await (
    await checker.getTypeOfSymbol(reachConstant)
  ).getProperties()) {
    scratch.memberNames.add(member.name);
    for (const key of await declarationKeysOf(member, keyOf)) {
      reachProperties.add(key);
    }
  }
  const reachValues = new Set(
    await stringLiteralsOf(
      await checker.getDeclaredTypeOfSymbol(
        exportedSymbol(exports, "SearchPageReach"),
      ),
    ),
  );
  return {
    kindProperties: scratch.kindProperties,
    reachProperties,
    constants,
    reachValues,
    sharedReachValues: new Set(
      [...reachValues].filter((value) => scratch.reasonValues.has(value)),
    ),
    memberNames: scratch.memberNames,
  };
};

const UNCHECKED_TYPES: ReadonlySet<string> = new Set(["any", "unknown"]);

const NULLISH_TYPES: ReadonlySet<string> = new Set([
  "null",
  "undefined",
  "void",
]);

/** An object type that is its own non-nullable and apparent type. */
const isPlainObject = (type: Type): boolean =>
  type.isObjectType() && !type.isMappedType();

/**
 * A primitive, literal or built-in type: its members are the standard
 * library's, never the contract's.
 */
const holdsNoMember = (type: Type): boolean =>
  type.isIntrinsicType() || type.isLiteralType();

const isIntrinsicIn = (type: Type, names: ReadonlySet<string>): boolean =>
  type.isIntrinsicType() && names.has(type.intrinsicName);

/** One answer per type: the checker interns types, so an id names one. */
const memoById = <TKey extends { readonly id: number }, TValue>(
  compute: (key: TKey) => Promise<TValue>,
) => {
  const memo = new Map<number, Promise<TValue>>();
  return async (key: TKey): Promise<TValue> => {
    const known = memo.get(key.id);
    if (known !== undefined) {
      return await known;
    }
    const computed = compute(key);
    memo.set(key.id, computed);
    return await computed;
  };
};

/**
 * Whether any item passes, asked of all items at once: the checker answers
 * questions asked together in one round trip.
 */
const someOf = async <TItem>(
  items: readonly TItem[],
  passes: (item: TItem) => Promise<boolean>,
): Promise<boolean> => (await Promise.all(items.map(passes))).includes(true);

type TypeClassifier = {
  /** Whether a symbol is declared by one of the given contract declarations. */
  readonly declaredIn: (
    symbol: CompilerSymbol,
    declarations: ReadonlySet<string>,
  ) => Promise<boolean>;
  /** The properties a contract member's `name` has on each type it may be. */
  readonly propertiesNamed: (
    type: Type,
    name: string,
  ) => Promise<CompilerSymbol[]>;
  readonly isReach: (type: Type) => Promise<boolean>;
  readonly valueKind: (type: Type) => Promise<ValueKind | null>;
  /** Whether a value of this type holds a page-end value or contract member. */
  readonly carriesPageEnd: (type: Type) => Promise<boolean>;
};

const typeClassifier = (
  checker: Checker,
  {
    contract,
    keyOf,
  }: { contract: ContractDeclarations; keyOf: DeclarationKey },
): TypeClassifier => {
  const declarationKeys = memoById(
    async (symbol: CompilerSymbol) => await declarationKeysOf(symbol, keyOf),
  );
  const declaredIn = async (
    symbol: CompilerSymbol,
    declarations: ReadonlySet<string>,
  ) => (await declarationKeys(symbol)).some((key) => declarations.has(key));

  const apparentType = memoById(async (type: Type): Promise<Type> =>
    isPlainObject(type) ? type : await checker.getApparentType(type),
  );

  /**
   * Each type a value of this type may be that can hold a contract member,
   * as the checker sees its members: a generic is its constraint, a union
   * each of its members.
   */
  const memberTypes = memoById(async (type: Type): Promise<readonly Type[]> => {
    if (isPlainObject(type)) {
      return [type];
    }
    if (holdsNoMember(type)) {
      return [];
    }
    if (type.isUnionType()) {
      const members = await type.getTypes();
      if (
        members.every(
          (member) => isPlainObject(member) || holdsNoMember(member),
        )
      ) {
        return members.filter(isPlainObject);
      }
    }
    const apparent = await apparentType(await checker.getNonNullableType(type));
    return apparent.isUnionType()
      ? await Promise.all((await apparent.getTypes()).map(apparentType))
      : [apparent];
  });

  /** The string literals a type holds besides null and undefined, or null. */
  const literalsOf = memoById(
    async (type: Type): Promise<readonly string[] | null> => {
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

  const isReach = async (type: Type): Promise<boolean> => {
    const values = await literalsOf(type);
    return (
      values !== null &&
      values.every((value) => contract.reachValues.has(value)) &&
      values.some((value) => !contract.sharedReachValues.has(value))
    );
  };

  const isContractProperty = async (property: CompilerSymbol) =>
    (await declaredIn(property, contract.kindProperties)) ||
    (await declaredIn(property, contract.reachProperties));

  /** The properties of one member type whose names a contract member has. */
  const memberNamedProperties = memoById(
    async (type: Type): Promise<readonly CompilerSymbol[]> =>
      (await checker.getPropertiesOfType(type)).filter(({ name }) =>
        contract.memberNames.has(name),
      ),
  );

  const propertiesNamed = async (type: Type, name: string) =>
    (await Promise.all((await memberTypes(type)).map(memberNamedProperties)))
      .flat()
      .filter((property) => property.name === name);

  const declaresContractMember = memoById(
    async (type: Type): Promise<boolean> =>
      await someOf(await memberNamedProperties(type), isContractProperty),
  );

  /**
   * Whether a value of this type holds a contract member: an outcome, a
   * copy or a part of one, or a page-end constant.
   */
  const holdsContractMember = memoById(
    async (type: Type): Promise<boolean> =>
      await someOf(await memberTypes(type), declaresContractMember),
  );

  const carriesPageEnd = memoById(async (type: Type): Promise<boolean> => {
    if ((await holdsContractMember(type)) || (await isReach(type))) {
      return true;
    }
    return await someOf(await memberTypes(type), async (member) => {
      const properties = await checker.getPropertiesOfType(member);
      return await someOf(
        await checker.getTypeOfSymbol([...properties]),
        async (propertyType) =>
          (await holdsContractMember(propertyType)) ||
          (await isReach(propertyType)),
      );
    });
  });

  return {
    declaredIn,
    propertiesNamed,
    carriesPageEnd,
    isReach,
    valueKind: async (type) => {
      if (await isReach(type)) {
        return VALUE_KINDS.REACH;
      }
      return (await holdsContractMember(type)) ? VALUE_KINDS.OUTCOME : null;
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

/** What every step of a scan reads: the program's checker and the contract. */
type Scan = {
  readonly checker: Checker;
  readonly contract: ContractDeclarations;
  readonly types: TypeClassifier;
  readonly canonicalFile: (fileName: string) => string;
  readonly keyOf: DeclarationKey;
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

const ALIAS_DECLARATIONS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.ImportSpecifier,
  ts.SyntaxKind.ExportSpecifier,
  ts.SyntaxKind.ImportClause,
  ts.SyntaxKind.NamespaceImport,
  ts.SyntaxKind.NamespaceExport,
  ts.SyntaxKind.ImportEqualsDeclaration,
]);

/** Whether an expression names one of the contract's constants itself. */
const isConstantReceiver = async (
  scan: Scan,
  receiver: ts.Expression,
): Promise<boolean> => {
  const named = await scan.checker.getSymbolAtLocation(receiver);
  if (named === undefined) {
    return false;
  }
  const symbol = named.declarations.some(({ kind }) =>
    ALIAS_DECLARATIONS.has(kind),
  )
    ? await scan.checker.getAliasedSymbol(named)
    : named;
  const declaration = await symbol.valueDeclaration?.resolve();
  return (
    declaration !== undefined &&
    scan.contract.constants.has(scan.keyOf(declaration))
  );
};

/**
 * The names a key may hold, or `null` when a string it holds is not known
 * to the checker. A numeric key names an element, never a contract member.
 */
const literalKeys = (type: Type): readonly string[] | null => {
  if (type.isStringLiteralType()) {
    return [type.value];
  }
  if (
    type.isNumberLiteralType() ||
    (type.isIntrinsicType() && type.intrinsicName === "number")
  ) {
    return [];
  }
  return null;
};

const keyNamesOf = async (
  checker: Checker,
  key: MemberKey,
): Promise<readonly string[] | null> => {
  if (key.type === "name") {
    return [key.text];
  }
  const type = await checker.getTypeAtLocation(key.expression);
  const names: string[] = [];
  for (const member of await unionMembers(type)) {
    const keys = literalKeys(member);
    if (keys === null) {
      return null;
    }
    for (const name of keys) {
      names.push(name);
    }
  }
  return names;
};

type Member =
  | { readonly type: "none" }
  | { readonly type: "computed" }
  | {
      readonly type: "contract";
      readonly kind: typeof VALUE_KINDS.REACH | typeof VALUE_KINDS.KIND;
      readonly constant: boolean;
    };

type MemberNode =
  ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.BindingElement;

const isMemberNode = (node: ts.Node): node is MemberNode =>
  ts.isPropertyAccessExpression(node) ||
  ts.isElementAccessExpression(node) ||
  (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent));

/** A key written as a name, or an expression whose type holds the name. */
type MemberKey =
  | { readonly type: "name"; readonly text: string }
  | { readonly type: "expression"; readonly expression: ts.Node };

const bindingMemberKey = (
  element: ts.BindingElement,
): MemberKey | undefined => {
  const key = bindingKey(element);
  if (key === undefined) {
    return undefined;
  }
  if (ts.isComputedPropertyName(key)) {
    return { type: "expression", expression: key.expression };
  }
  const text = keyText(key);
  return text === undefined ? undefined : { type: "name", text };
};

/** The receiver a member is read from, and the key it is read by. */
const memberParts = (
  node: MemberNode,
): { receiver: ts.Node; key: MemberKey | undefined } => {
  if (ts.isPropertyAccessExpression(node)) {
    return {
      receiver: node.expression,
      key: { type: "name", text: node.name.text },
    };
  }
  if (ts.isElementAccessExpression(node)) {
    return {
      receiver: node.expression,
      key: { type: "expression", expression: node.argumentExpression },
    };
  }
  return { receiver: node.parent, key: bindingMemberKey(node) };
};

/** Which contract declaration a member access resolves to, if any. */
const memberOf = async (scan: Scan, node: MemberNode): Promise<Member> => {
  const { checker, contract, types } = scan;
  const { receiver, key } = memberParts(node);
  if (key === undefined) {
    return { type: "none" };
  }
  const names = await keyNamesOf(checker, key);
  if (names === null) {
    return (await types.carriesPageEnd(
      await checker.getTypeAtLocation(receiver),
    ))
      ? { type: "computed" }
      : { type: "none" };
  }
  // A declaration has one name, so only these names can resolve to one.
  if (!names.some((name) => contract.memberNames.has(name))) {
    return { type: "none" };
  }
  const receiverType = await checker.getTypeAtLocation(receiver);
  let outcome = false;
  let reach = false;
  for (const name of names) {
    for (const property of await types.propertiesNamed(receiverType, name)) {
      outcome ||= await types.declaredIn(property, contract.kindProperties);
      reach ||= await types.declaredIn(property, contract.reachProperties);
    }
  }
  if (!outcome && !reach) {
    return { type: "none" };
  }
  return {
    type: "contract",
    kind: reach ? VALUE_KINDS.REACH : VALUE_KINDS.KIND,
    constant:
      !ts.isBindingElement(node) &&
      ts.isExpression(receiver) &&
      (await isConstantReceiver(scan, receiver)),
  };
};

/** A value of `kind` at `node`, after the nodes it passes through unchanged. */
type Placement = {
  readonly scan: Scan;
  readonly node: ts.Node;
  readonly kind: ValueKind;
  readonly constant: boolean;
};

/** Operators that put a value into a slot or a string, deciding nothing. */
const MOVING_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.PlusEqualsToken,
]);

const isMovingOperand = (parent: ts.BinaryExpression, node: ts.Node) =>
  MOVING_OPERATORS.has(parent.operatorToken.kind) ||
  (parent.operatorToken.kind === ts.SyntaxKind.CommaToken &&
    parent.left === node);

const binaryVerdict = async (
  { scan, node, kind }: Placement,
  parent: ts.BinaryExpression,
): Promise<ReadKind | null> => {
  if (isMovingOperand(parent, node)) {
    return null;
  }
  const operator = parent.operatorToken.kind;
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

/**
 * A place a value only moves into: a property, a return, an element, an
 * argument, a string, an assertion. What happens to it there is the
 * reader's own decision, or no decision at all.
 */
const isSlot = (parent: ts.Node, node: ts.Node): boolean =>
  (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
  ts.isShorthandPropertyAssignment(parent) ||
  ts.isSpreadAssignment(parent) ||
  ts.isSpreadElement(parent) ||
  ts.isReturnStatement(parent) ||
  ts.isExpressionStatement(parent) ||
  (ts.isArrowFunction(parent) && parent.body === node) ||
  ts.isArrayLiteralExpression(parent) ||
  ts.isTemplateSpan(parent) ||
  ts.isAsExpression(parent) ||
  ts.isTypeAssertion(parent) ||
  (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) ||
  ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
    ts.isExpression(node) &&
    (parent.arguments?.includes(node) ?? false));

/** The outermost node a value passes through unchanged. */
const settledNode = (value: ts.Expression): ts.Node => {
  let node: ts.Node = value;
  while (passesThrough(node, node.parent)) {
    node = node.parent;
  }
  return node;
};

/** Which kinds of value `verdict` can call a read at a place. */
const READABLE = {
  NONE: "none",
  /** A reach or an outcome's kind, not an outcome. */
  LITERAL: "literal",
  ANY: "any",
} as const;

/**
 * What the syntax alone says `verdict` can answer for a value, so the checker
 * is asked only about values whose type can matter. `constant` is whether the
 * value may be one of the contract's constants.
 */
const readableAt = (
  value: ts.Expression,
  { constant }: { constant: boolean },
): (typeof READABLE)[keyof typeof READABLE] => {
  const node = settledNode(value);
  const { parent } = node;
  if (ts.isBinaryExpression(parent)) {
    if (isMovingOperand(parent, node)) {
      return READABLE.NONE;
    }
    return COMPARISONS.has(parent.operatorToken.kind)
      ? READABLE.ANY
      : READABLE.LITERAL;
  }
  if (ts.isSwitchStatement(parent) || ts.isCaseClause(parent)) {
    return READABLE.ANY;
  }
  if (isInitializerOf(parent, node)) {
    return constant && ts.isVariableDeclaration(parent)
      ? READABLE.ANY
      : READABLE.NONE;
  }
  return isSlot(parent, node) ? READABLE.NONE : READABLE.LITERAL;
};

/**
 * How a value of `kind` is read where it ends up, or `null` when it only
 * moves. Comparing it, switching on it, indexing by it or reading off it
 * decides; aliasing a contract constant hides where it is compared.
 */
const verdict = async (
  scan: Scan,
  {
    value,
    kind,
    constant,
  }: { value: ts.Expression } & Omit<Placement, "scan" | "node">,
): Promise<ReadKind | null> => {
  const node = settledNode(value);
  const { parent } = node;
  if (ts.isBinaryExpression(parent)) {
    return await binaryVerdict({ scan, node, kind, constant }, parent);
  }
  if (ts.isSwitchStatement(parent) || ts.isCaseClause(parent)) {
    return kind === VALUE_KINDS.OUTCOME ? "OUTCOME_COMPARED" : "DECIDED";
  }
  if (isInitializerOf(parent, node)) {
    return constant && ts.isVariableDeclaration(parent) ? "ALIASED" : null;
  }
  if (isSlot(parent, node)) {
    return null;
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

// `satisfies` keeps the value's own type, so it hides nothing.
type Assertion = ts.AsExpression | ts.TypeAssertion;

type FileCandidates = {
  readonly values: ts.Expression[];
  readonly members: MemberNode[];
  readonly assertions: Assertion[];
};

const fileCandidates = (source: ts.SourceFile): FileCandidates => {
  const values: ts.Expression[] = [];
  const members: MemberNode[] = [];
  const assertions: Assertion[] = [];
  const visit = (node: ts.Node): void => {
    if (isSkippedSubtree(node)) {
      return;
    }
    if (isValueCandidate(node)) {
      values.push(node);
    }
    if (isMemberNode(node)) {
      members.push(node);
    }
    if (ts.isAsExpression(node) || ts.isTypeAssertion(node)) {
      assertions.push(node);
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return { values, members, assertions };
};

/** Reads of a contract member, and the constants whose use decides it. */
const memberReads = async (
  scan: Scan,
  members: readonly MemberNode[],
): Promise<{ reads: PageEndRead[]; constants: Map<ts.Node, Member> }> => {
  const reads: PageEndRead[] = [];
  const constants = new Map<ts.Node, Member>();
  const resolved = await Promise.all(
    members.map(async (node) => ({ node, member: await memberOf(scan, node) })),
  );
  for (const { node, member } of resolved) {
    switch (member.type) {
      case "none":
        break;
      case "computed":
        reads.push(readAt(scan, node, "ESCAPED"));
        break;
      case "contract":
        if (member.constant) {
          constants.set(node, member);
        } else {
          reads.push(
            readAt(
              scan,
              node,
              member.kind === VALUE_KINDS.REACH ? "ALIASED" : "OUTCOME_KIND",
            ),
          );
        }
        break;
      default:
        member satisfies never;
        return panic("Unknown member resolution");
    }
  }
  return { reads, constants };
};

const valueReads = async (
  scan: Scan,
  {
    values,
    constants,
  }: {
    values: readonly ts.Expression[];
    constants: ReadonlyMap<ts.Node, Member>;
  },
): Promise<PageEndRead[]> => {
  const asked = values.flatMap((value) => {
    const readable = readableAt(value, {
      constant: constants.has(value) || ts.isIdentifier(value),
    });
    return readable === READABLE.NONE ? [] : [{ value, readable }];
  });
  const valueTypes = await scan.checker.getTypeAtLocation(
    asked.map(({ value }) => value),
  );
  const readOf = async (
    { value, readable }: (typeof asked)[number],
    index: number,
  ): Promise<PageEndRead | null> => {
    const constantMember = constants.get(value);
    const type = valueTypes[index] ?? panic("Missing value type");
    let kind: ValueKind | null;
    if (constantMember?.type === "contract") {
      kind = constantMember.kind;
    } else if (readable === READABLE.LITERAL) {
      kind = (await scan.types.isReach(type)) ? VALUE_KINDS.REACH : null;
    } else {
      kind = await scan.types.valueKind(type);
    }
    if (kind === null) {
      return null;
    }
    const read = await verdict(scan, {
      value,
      kind,
      constant:
        constantMember !== undefined ||
        (ts.isIdentifier(value) && (await isConstantReceiver(scan, value))),
    });
    return read === null ? null : readAt(scan, value, read);
  };
  return (await Promise.all(asked.map(readOf))).filter((read) => read !== null);
};

/**
 * An assertion that hides a page-end value from the checker: to `any` or
 * `unknown`. A value already laundered that way is the unsafe-access lint
 * rules' to report, not this check's.
 */
const escapeReads = async (
  scan: Scan,
  assertions: readonly Assertion[],
): Promise<PageEndRead[]> => {
  const { checker, types } = scan;
  const readOf = async (assertion: Assertion): Promise<PageEndRead | null> =>
    isIntrinsicIn(
      await checker.getTypeFromTypeNode(assertion.type),
      UNCHECKED_TYPES,
    ) &&
    (await types.carriesPageEnd(
      await checker.getTypeAtLocation(assertion.expression),
    ))
      ? readAt(scan, assertion, "ESCAPED")
      : null;
  return (
    await Promise.all(
      assertions.filter(({ type }) => !isConstAssertion(type)).map(readOf),
    )
  ).filter((read) => read !== null);
};

const scanSource = async (
  scan: Scan,
  source: ts.SourceFile,
): Promise<PageEndRead[]> => {
  const { values, members, assertions } = fileCandidates(source);
  const { reads, constants } = await memberReads(scan, members);
  const [fromValues, escaped] = await Promise.all([
    valueReads(scan, { values, constants }),
    escapeReads(scan, assertions),
  ]);
  return [...reads, ...fromValues, ...escaped];
};

/**
 * Files in flight at once: the checker client sends the questions pending at
 * one moment in a single round trip, so more files fill it better.
 */
const FILES_AT_ONCE = 64;

/** Every page-end read in `sources`. */
const scanSources = async (
  scan: Scan,
  sources: readonly ts.SourceFile[],
): Promise<PageEndRead[]> =>
  (
    await mapWithConcurrency({
      items: sources,
      limit: FILES_AT_ONCE,
      operation: async (source) => await scanSource(scan, source),
    })
  ).flat();

/** Whether a source imports or re-exports a module at `contractPaths`. */
const importsContract = async (
  checker: Checker,
  {
    source,
    contractPaths,
  }: { source: ts.SourceFile; contractPaths: ReadonlySet<string> },
): Promise<boolean> => {
  const specifiers = source.statements.flatMap((statement) =>
    (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
    statement.moduleSpecifier !== undefined
      ? [statement.moduleSpecifier]
      : [],
  );
  const modules = await checker.getSymbolAtLocation(specifiers);
  return modules.some((module) =>
    module?.declarations.some(({ path: file }) => contractPaths.has(file)),
  );
};

type CheckProjectOptions = {
  /** The project's tsconfig, absolute. */
  readonly configPath: string;
  readonly repositoryRoot: string;
  readonly isInScope: (relativePath: string) => boolean;
};

export type ProjectCheck =
  | { readonly type: "skipped"; readonly why: string }
  | { readonly type: "broken"; readonly diagnostics: string }
  | { readonly type: "scanned"; readonly reads: readonly PageEndRead[] };

type OpenedProject = Awaited<ReturnType<typeof createProgram>>;

const checkOpenedProject = async (
  { program, checker }: OpenedProject,
  { repositoryRoot, isInScope }: Omit<CheckProjectOptions, "configPath">,
): Promise<ProjectCheck> => {
  const configDiagnostics = await program.getConfigFileParsingDiagnostics();
  if (configDiagnostics.length > 0) {
    return {
      type: "broken",
      diagnostics: formatDiagnostics(configDiagnostics, program),
    };
  }
  const canonicalFile = canonicalFileNames(repositoryRoot);
  const isContract = (fileName: string) =>
    canonicalFile(fileName) === SEARCH_CONTRACT_FILE;
  const fileNames = await program.getSourceFileNames();
  // Every copy of the contract a program loads has the same declarations
  // under their canonical names, so one copy names them all.
  const contractCopy = fileNames.find(isContract);
  if (contractCopy === undefined) {
    return {
      type: "skipped",
      why: `its program does not load ${SEARCH_CONTRACT_FILE}`,
    };
  }
  // A program names thousands of dependency files; only these are read.
  const inScope = new Map<string, string>();
  for (const fileName of fileNames) {
    const file = canonicalFile(fileName);
    if (isInScope(file) && !inScope.has(file)) {
      inScope.set(file, fileName);
    }
  }
  const sources = (
    await mapWithConcurrency({
      items: [...inScope.values()],
      limit: FILES_AT_ONCE,
      operation: async (fileName) =>
        (await program.getSourceFile(fileName)) ??
        panic(`Missing program source: ${fileName}`),
    })
  ).filter(({ isDeclarationFile }) => !isDeclarationFile);
  // The checker's own keys for every copy of the contract it loaded.
  const contractPaths = new Set<string>();
  for (const fileName of fileNames.filter(isContract)) {
    const module =
      (await checker.getSymbolOfSourceFile(fileName)) ??
      panic(`${fileName} has no module symbol`);
    for (const { path: file } of module.declarations) {
      contractPaths.add(file);
    }
  }
  // The contract's readers need real types where they read it; a type
  // error elsewhere in the project is the type check's to report.
  const readers = (
    await mapWithConcurrency({
      items: sources,
      limit: FILES_AT_ONCE,
      operation: async (source) =>
        isContract(source.fileName) ||
        (await importsContract(checker, { source, contractPaths }))
          ? [source.fileName]
          : [],
    })
  ).flat();
  if (readers.length > 0) {
    const diagnostics = [
      ...(await program.getSyntacticDiagnostics(readers)),
      ...(await program.getSemanticDiagnostics(readers)),
    ];
    if (diagnostics.length > 0) {
      return {
        type: "broken",
        diagnostics: formatDiagnostics(diagnostics, program),
      };
    }
  }
  const keyOf: DeclarationKey = (node) =>
    `${canonicalFile(node.getSourceFile().fileName)}:${String(node.pos)}`;
  const contract = await resolveContract(checker, contractCopy, keyOf);
  const scan: Scan = {
    checker,
    contract,
    types: typeClassifier(checker, { contract, keyOf }),
    canonicalFile,
    keyOf,
  };
  return { type: "scanned", reads: await scanSources(scan, sources) };
};

/**
 * Every line, in a project's files in scope, that decides a page's end:
 * reads an outcome's kind, decides on a reach or an outcome, aliases a
 * page-end constant, or hides one from the checker. A project whose
 * program does not load the contract is skipped, and one whose readers of
 * the contract do not type-check is broken.
 */
export const checkProject = async ({
  configPath,
  ...options
}: CheckProjectOptions): Promise<ProjectCheck> => {
  if (!existsSync(configPath)) {
    return panic(
      `${configPath} is missing: a package that depends on ${CONTRACT_PACKAGE} needs a tsconfig.json, or an entry in EXCLUDED_DEPENDENTS`,
    );
  }
  const opened = await createProgram({ configPath });
  try {
    return await checkOpenedProject(opened, options);
  } finally {
    await opened.close();
  }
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

type PermittedReadOptions = {
  readonly permitted: Readonly<Record<string, { readonly reads: number }>>;
  /** Whether a file was scanned, so its count can be held to account. */
  readonly scanned: (file: string) => boolean;
};

/** What differs from the permitted readers and their counts. */
export const permittedReadProblems = (
  reads: readonly PageEndRead[],
  { permitted, scanned }: PermittedReadOptions,
): string[] => {
  const byFile = readLinesByFile(reads);
  const problems: string[] = [];
  for (const [file, lines] of byFile) {
    if (!Object.hasOwn(permitted, file)) {
      for (const read of lines.values()) {
        problems.push(describeRead(read));
      }
    }
  }
  for (const [file, { reads: expected }] of Object.entries(permitted)) {
    if (!scanned(file)) {
      continue;
    }
    const lines = byFile.get(file) ?? new Map<number, PageEndRead>();
    if (lines.size !== expected) {
      problems.push(
        `${file}: holds ${String(lines.size)} page-end read lines, permitted ${String(expected)}:`,
      );
      for (const read of lines.values()) {
        problems.push(`  ${describeRead(read)}`);
      }
    }
  }
  return problems;
};

type SearchPageEndProject = {
  /** The workspace package that owns the project. */
  readonly name: string;
  readonly config: string;
};

/**
 * The projects the check loads: the contract's own package and every
 * workspace package whose dependency closure holds it, each with its own
 * tsconfig, apart from the stated exclusions.
 */
export const searchPageEndProjects = (
  graph: SelectionGraph,
): SearchPageEndProject[] => {
  const contract =
    graph.packages.get(CONTRACT_PACKAGE) ??
    panic(`${CONTRACT_PACKAGE} is not a workspace package`);
  const dependents = [...graph.packages].filter(([, { dependencies }]) =>
    dependencies.has(contract.directory),
  );
  const directories = new Set(dependents.map(([, { directory }]) => directory));
  for (const excluded of Object.keys(EXCLUDED_DEPENDENTS)) {
    if (!directories.has(excluded)) {
      return panic(
        `${excluded} is excluded but does not depend on ${CONTRACT_PACKAGE}; remove it from EXCLUDED_DEPENDENTS`,
      );
    }
  }
  return dependents
    .filter(
      ([, { directory }]) => !Object.hasOwn(EXCLUDED_DEPENDENTS, directory),
    )
    .map(([name, { directory }]) => ({
      name,
      config: path.join(directory, "tsconfig.json"),
    }))
    .toSorted((left, right) => (left.config < right.config ? -1 : 1));
};

const TsconfigSchema = v.looseObject({
  extends: v.optional(v.union([v.string(), v.array(v.string())])),
  compilerOptions: v.optional(
    v.looseObject({
      baseUrl: v.optional(v.string()),
      paths: v.optional(v.record(v.string(), v.array(v.string()))),
    }),
  ),
});

const isRelativeSpecifier = (specifier: string) =>
  specifier.startsWith("./") || specifier.startsWith("../");

/**
 * The repository paths a tsconfig's \`paths\` aliases point at, read from
 * the nearest config in its relative \`extends\` chain that declares them.
 * A package's shared base configs declare none.
 */
const aliasTargetsOfConfig = (
  repositoryRoot: string,
  configFile: string,
): string[] => {
  if (!existsSync(configFile)) {
    return [];
  }
  const config = v.parse(
    TsconfigSchema,
    Bun.JSONC.parse(readFileSync(configFile, "utf-8")),
  );
  const directory = path.dirname(configFile);
  const paths = config.compilerOptions?.paths;
  if (paths === undefined) {
    return [config.extends ?? []]
      .flat()
      .filter(isRelativeSpecifier)
      .flatMap((parent) =>
        aliasTargetsOfConfig(repositoryRoot, path.resolve(directory, parent)),
      );
  }
  const base = path.resolve(directory, config.compilerOptions?.baseUrl ?? ".");
  return Object.values(paths)
    .flat()
    .map((target) =>
      repoRelativePath(
        repositoryRoot,
        path.resolve(base, target.split("*").at(0) ?? target),
      ),
    );
};

/** The repository paths a package's tsconfig aliases point at. */
export const aliasTargetsOf =
  (repositoryRoot: string) =>
  (directory: string): string[] =>
    aliasTargetsOfConfig(
      repositoryRoot,
      path.join(repositoryRoot, directory, "tsconfig.json"),
    );

/**
 * The workspace graph with each package's tsconfig aliases as edges: a
 * package that aliases another's sources reads them without a lockfile
 * dependency on it.
 */
export const withAliasEdges = (
  graph: SelectionGraph,
  targetsOf: (directory: string) => readonly string[],
): SelectionGraph => {
  const directories = [...graph.packages.values()].map(
    ({ directory }) => directory,
  );
  return {
    ...graph,
    packages: new Map(
      [...graph.packages].map(([name, owner]) => {
        const aliased = targetsOf(owner.directory).flatMap((target) =>
          directories.filter(
            (directory) =>
              target === directory || target.startsWith(`${directory}/`),
          ),
        );
        return [
          name,
          {
            ...owner,
            dependencies: new Set([...owner.dependencies, ...aliased]),
          },
        ];
      }),
    ),
  };
};

const IMPORTER = new Bun.Transpiler({ loader: "ts" });
const SCANNED_MODULE = /\.(?:[cm]?[jt]sx?)$/u;

/**
 * The repository files the check's own module graph loads, from \`entry\`
 * through every import that resolves inside the repository. A change to
 * any of them can change what the check reports anywhere.
 */
export const checkModuleFiles = (
  repositoryRoot: string,
  entry: string,
): Set<string> => {
  const files = new Set<string>();
  const visit = (file: string): void => {
    const real = realpathSync(file);
    const relative = repoRelativePath(repositoryRoot, real);
    if (
      files.has(relative) ||
      relative.startsWith("..") ||
      relative.includes("node_modules/")
    ) {
      return;
    }
    files.add(relative);
    if (!SCANNED_MODULE.test(real)) {
      return;
    }
    // The transpiler takes a module body, not a script's interpreter line.
    const body = readFileSync(real, "utf-8").replace(/^#!.*/u, "");
    for (const { path: specifier } of IMPORTER.scanImports(body)) {
      if (specifier.startsWith("node:") || specifier.startsWith("bun")) {
        continue;
      }
      visit(Bun.resolveSync(specifier, path.dirname(real)));
    }
  };
  visit(entry);
  return files;
};

type ScopeOptions = {
  readonly graph: SelectionGraph;
  readonly targetsOf: (directory: string) => readonly string[];
  readonly checkInputs: ReadonlySet<string>;
};

/**
 * Every package a change to which can change the check's outcome: the
 * projects, the packages their tsconfig aliases read, and the packages the
 * check's own modules live in. CI runs the check when one of them changes.
 */
export const searchPageEndScope = ({
  graph,
  targetsOf,
  checkInputs,
}: ScopeOptions): Set<string> => {
  const owners = [...graph.packages];
  const ownerOfPath = (file: string) =>
    owners
      .filter(
        ([, { directory }]) =>
          file === directory || file.startsWith(`${directory}/`),
      )
      .map(([name]) => name);
  const projects = searchPageEndProjects(withAliasEdges(graph, targetsOf));
  return new Set([
    ...projects.map(({ name }) => name),
    ...projects.flatMap(({ config }) =>
      targetsOf(path.dirname(config)).flatMap(ownerOfPath),
    ),
    ...[...checkInputs].flatMap(ownerOfPath),
  ]);
};

type ProjectSelectionOptions = {
  readonly graph: SelectionGraph;
  readonly projects: readonly SearchPageEndProject[];
  readonly changed: readonly string[];
  /** The files the check itself loads. */
  readonly checkInputs: ReadonlySet<string>;
};

/**
 * The projects a change can move, failing closed: every project when the
 * diff is empty or touches the check's own modules, and otherwise the
 * affected-package selection CI uses for package tests, which already
 * selects every package for a file no package owns or a global input.
 */
export const selectSearchPageEndProjects = ({
  graph,
  projects,
  changed,
  checkInputs,
}: ProjectSelectionOptions): SearchPageEndProject[] => {
  if (changed.length === 0 || changed.some((file) => checkInputs.has(file))) {
    return [...projects];
  }
  const affected = affectedPackages(changed, graph);
  return projects.filter(({ name }) => affected.has(name));
};

/** Files changed since `base`, the commit the change is measured against. */
const changedSince = (base: string): string[] => {
  const diff = Bun.spawnSync(
    ["git", "diff", "--name-only", "--no-renames", `${base}...HEAD`],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
  );
  if (diff.exitCode !== 0) {
    return panic(
      `Cannot list the files changed since ${base}: ${diff.stderr.toString()}`,
    );
  }
  return diff.stdout.toString().split("\n").filter(Boolean);
};

/** A product source of the package that owns `configPath`. */
const productSourcesOf =
  (configPath: string) =>
  (file: string): boolean =>
    file.startsWith(`${path.dirname(configPath)}/src/`) &&
    !/\.(?:test|spec|type-test)\.tsx?$/u.test(file) &&
    !/\.test-support\.tsx?$/u.test(file) &&
    !file.includes("/tests/") &&
    !file.includes("/generated/");

/**
 * Without `--base` every project runs; with it, only the projects the
 * changes since that commit can move.
 */
const projectsToRun = (args: readonly string[]): SearchPageEndProject[] => {
  const graph = withAliasEdges(
    readSelectionGraph(REPO_ROOT),
    aliasTargetsOf(REPO_ROOT),
  );
  const projects = searchPageEndProjects(graph);
  const flag = args.indexOf("--base");
  if (flag === -1) {
    return projects;
  }
  const base = args.at(flag + 1) ?? panic("--base needs a commit");
  return selectSearchPageEndProjects({
    graph,
    projects,
    changed: changedSince(base),
    checkInputs: checkModuleFiles(REPO_ROOT, import.meta.path),
  });
};

const run = async (args: readonly string[]): Promise<number> => {
  const reads: PageEndRead[] = [];
  const problems: string[] = [];
  const scanned: SearchPageEndProject[] = [];
  const projects = projectsToRun(args);
  for (const project of projects) {
    const started = performance.now();
    const outcome = await checkProject({
      configPath: path.join(REPO_ROOT, project.config),
      repositoryRoot: REPO_ROOT,
      isInScope: productSourcesOf(project.config),
    });
    const seconds = Math.round((performance.now() - started) / 1000);
    switch (outcome.type) {
      case "skipped":
        console.log(
          `search-page-end-readers: ${project.config} skipped: ${outcome.why}`,
        );
        break;
      case "broken":
        problems.push(
          `${project.config}: the files that import ${SEARCH_CONTRACT_FILE} do not type-check:\n${outcome.diagnostics}`,
        );
        break;
      case "scanned":
        for (const read of outcome.reads) {
          reads.push(read);
        }
        scanned.push(project);
        console.log(
          `search-page-end-readers: ${project.config} in ${String(seconds)} s`,
        );
        break;
      default:
        outcome satisfies never;
        return panic("Unknown project check");
    }
  }
  const unexpected = permittedReadProblems(reads, {
    permitted: PERMITTED_READERS,
    scanned: (file) =>
      scanned.some(({ config }) => productSourcesOf(config)(file)),
  });
  for (const problem of unexpected) {
    problems.push(problem);
  }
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
    `search-page-end-readers: ${String(scanned.length)} of ${String(projects.length)} projects scanned, only the permitted readers decide a page's end`,
  );
  return 0;
};

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2));
}
