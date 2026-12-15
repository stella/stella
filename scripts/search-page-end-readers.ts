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
// holds only the contract's reach literals. A value may move into a slot of
// its own type or into an owner; it may not widen into a type that can be
// compared freely, and hiding one from the checker (`as any`, a computed key)
// counts as a read.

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
  WIDENED:
    "widens a reach or an outcome kind into a type it can be compared as",
  ALIASED: "aliases a page-end constant, which hides where it is compared",
  OUTCOME_COMPARED: "compares or tests an outcome object",
  OUTCOME_WIDENED: "passes an outcome where its kind is readable untyped",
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
  /** Every property of every outcome constant. */
  readonly outcomeProperties: ReadonlySet<string>;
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
  readonly kindValues: ReadonlySet<string>;
  /** Every value an outcome constant's properties hold. */
  readonly outcomeValues: ReadonlySet<string>;
  /** The names of every property the two sets above declare. */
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

type ContractScratch = {
  outcomeProperties: Set<string>;
  reasonValues: Set<string>;
  kindValues: Set<string>;
  memberNames: Set<string>;
};

/** Records an outcome constant's properties and the values they hold. */
const recordOutcomeConstant = async (
  checker: Checker,
  {
    type,
    keyOf,
    scratch,
  }: { type: Type; keyOf: DeclarationKey; scratch: ContractScratch },
) => {
  for (const property of await type.getProperties()) {
    scratch.memberNames.add(property.name);
    for (const key of await declarationKeysOf(property, keyOf)) {
      scratch.outcomeProperties.add(key);
    }
    const values = await stringLiteralsOf(
      await checker.getTypeOfSymbol(property),
    );
    const into =
      property.name === "type" ? scratch.kindValues : scratch.reasonValues;
    for (const value of values) {
      into.add(value);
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
    outcomeProperties: new Set(),
    reasonValues: new Set(),
    kindValues: new Set(),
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
    outcomeProperties: scratch.outcomeProperties,
    reachProperties,
    constants,
    reachValues,
    sharedReachValues: new Set(
      [...reachValues].filter((value) => scratch.reasonValues.has(value)),
    ),
    kindValues: scratch.kindValues,
    outcomeValues: new Set([...scratch.kindValues, ...scratch.reasonValues]),
    memberNames: scratch.memberNames,
  };
};

const NULLISH_TYPES: ReadonlySet<string> = new Set([
  "null",
  "undefined",
  "void",
]);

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

type TypeClassifier = {
  /** Whether a symbol is declared by one of the given contract declarations. */
  readonly declaredIn: (
    symbol: CompilerSymbol,
    declarations: ReadonlySet<string>,
  ) => Promise<boolean>;
  /** The properties named `name` on each type a value of this type may be. */
  readonly propertiesNamed: (
    type: Type,
    name: string,
  ) => Promise<CompilerSymbol[]>;
  readonly valueKind: (type: Type) => Promise<ValueKind | null>;
  /** Whether a value of this type holds a page-end value or contract member. */
  readonly carriesPageEnd: (type: Type) => Promise<boolean>;
  readonly keeps: (kind: ValueKind, target: Type) => Promise<boolean>;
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

  /**
   * Each type a value of this type may be, as the checker sees its members:
   * a generic is its constraint, a union each of its members.
   */
  const memberTypes = memoById(async (type: Type): Promise<readonly Type[]> => {
    const apparent = await checker.getApparentType(
      await checker.getNonNullableType(type),
    );
    if (!apparent.isUnionType()) {
      return [apparent];
    }
    return await Promise.all(
      (await apparent.getTypes()).map(
        async (member) => await checker.getApparentType(member),
      ),
    );
  });

  const propertiesNamed = async (type: Type, name: string) => {
    const found: CompilerSymbol[] = [];
    for (const member of await memberTypes(type)) {
      const property = await checker.getPropertyOfType(member, name);
      if (property !== undefined) {
        found.push(property);
      }
    }
    return found;
  };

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

  const within = async (type: Type, allowed: ReadonlySet<string>) =>
    (await literalsOf(type))?.every((value) => allowed.has(value)) === true;

  const isReach = async (type: Type): Promise<boolean> => {
    const values = await literalsOf(type);
    return (
      values !== null &&
      values.every((value) => contract.reachValues.has(value)) &&
      values.some((value) => !contract.sharedReachValues.has(value))
    );
  };

  const isContractProperty = async (property: CompilerSymbol) =>
    (await declaredIn(property, contract.outcomeProperties)) ||
    (await declaredIn(property, contract.reachProperties));

  /** The properties of each member type whose names a contract member has. */
  const memberNamedProperties = memoById(
    async (type: Type): Promise<readonly CompilerSymbol[]> => {
      const found: CompilerSymbol[] = [];
      for (const member of await memberTypes(type)) {
        for (const property of await checker.getPropertiesOfType(member)) {
          if (contract.memberNames.has(property.name)) {
            found.push(property);
          }
        }
      }
      return found;
    },
  );

  /**
   * Whether a value of this type holds a contract member: an outcome, a
   * copy or a part of one, or a page-end constant.
   */
  const holdsContractMember = memoById(async (type: Type): Promise<boolean> => {
    for (const property of await memberNamedProperties(type)) {
      if (await isContractProperty(property)) {
        return true;
      }
    }
    return false;
  });

  const hasStringIndex = async (type: Type): Promise<boolean> => {
    for (const member of await memberTypes(type)) {
      if ((await member.getStringIndexType()) !== undefined) {
        return true;
      }
    }
    return false;
  };

  const carriesPageEnd = memoById(async (type: Type): Promise<boolean> => {
    if ((await holdsContractMember(type)) || (await isReach(type))) {
      return true;
    }
    for (const member of await memberTypes(type)) {
      for (const property of await checker.getPropertiesOfType(member)) {
        const propertyType = await checker.getTypeOfSymbol(property);
        if (
          (await holdsContractMember(propertyType)) ||
          (await isReach(propertyType))
        ) {
          return true;
        }
      }
    }
    return false;
  });

  return {
    declaredIn,
    propertiesNamed,
    carriesPageEnd,
    valueKind: async (type) => {
      if (await isReach(type)) {
        return VALUE_KINDS.REACH;
      }
      return (await holdsContractMember(type)) ? VALUE_KINDS.OUTCOME : null;
    },
    keeps: async (kind, target) => {
      switch (kind) {
        case VALUE_KINDS.REACH:
          return await within(target, contract.reachValues);
        case VALUE_KINDS.KIND:
          return await within(target, contract.outcomeValues);
        case VALUE_KINDS.OUTCOME:
          // A slot keeps a contract member when it holds the contract's own,
          // or when nothing in it can read one: no member of that name, no
          // string index, not `any`.
          return (
            (await holdsContractMember(target)) ||
            (!isIntrinsicIn(target, ANY_TYPE) &&
              !(await hasStringIndex(target)) &&
              (await memberNamedProperties(target)).length === 0)
          );
        default:
          kind satisfies never;
          return panic(`Unknown value kind ${String(kind)}`);
      }
    },
  };
};

const ANY_TYPE: ReadonlySet<string> = new Set(["any"]);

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
  readonly contract: ContractDeclarations;
  readonly types: TypeClassifier;
  readonly ownerFiles: ReadonlySet<string>;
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
    names.push(...keys);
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
      outcome ||= await types.declaredIn(property, contract.outcomeProperties);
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
  const { scan, node, value, kind, constant } = placement;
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
  return node === value && constant ? null : "WIDENED";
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

type Assertion = ts.AsExpression | ts.TypeAssertion | ts.SatisfiesExpression;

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
    if (
      ts.isAsExpression(node) ||
      ts.isTypeAssertion(node) ||
      ts.isSatisfiesExpression(node)
    ) {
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
  for (const node of members) {
    const member = await memberOf(scan, node);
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
  const reads: PageEndRead[] = [];
  const valueTypes = await scan.checker.getTypeAtLocation([...values]);
  for (const [index, value] of values.entries()) {
    const constantMember = constants.get(value);
    const kind =
      constantMember?.type === "contract"
        ? constantMember.kind
        : await scan.types.valueKind(
            valueTypes[index] ?? panic("Missing value type"),
          );
    if (kind === null) {
      continue;
    }
    const read = await verdict(scan, {
      value,
      kind,
      constant: constantMember !== undefined,
    });
    if (read !== null) {
      reads.push(readAt(scan, value, read));
    }
  }
  return reads;
};

/**
 * An assertion that takes a page-end value out of the contract's types:
 * to `any`, to `unknown`, or to any type that no longer carries them.
 */
const escapeReads = async (
  scan: Scan,
  assertions: readonly Assertion[],
): Promise<PageEndRead[]> => {
  const reads: PageEndRead[] = [];
  for (const assertion of assertions) {
    if (isConstAssertion(assertion.type)) {
      continue;
    }
    const { checker, types } = scan;
    if (
      (await types.carriesPageEnd(
        await checker.getTypeAtLocation(assertion.expression),
      )) &&
      !(await types.carriesPageEnd(
        await checker.getTypeFromTypeNode(assertion.type),
      ))
    ) {
      reads.push(readAt(scan, assertion, "ESCAPED"));
    }
  }
  return reads;
};

/** The contract as one program sees it, across every link it reaches it by. */
const programContract = async (
  { program, checker, contractFile }: ScanOptions,
  { canonicalFile, keyOf }: Pick<Scan, "canonicalFile" | "keyOf">,
): Promise<ContractDeclarations> => {
  const fileNames = await program.getSourceFileNames();
  const copy = fileNames.find(
    (fileName) => canonicalFile(fileName) === contractFile,
  );
  if (copy === undefined) {
    return panic(`${contractFile} is not part of the program`);
  }
  // Every copy of the contract a program loads has the same declarations
  // under their canonical names, so one copy names them all.
  return await resolveContract(checker, copy, keyOf);
};

/**
 * Every line, in the files in scope, that decides a page's end: reads a
 * contract member, decides on a reach or an outcome, widens one into a slot
 * that can compare it without the contract's types, or hides one from the
 * checker.
 */
export const scanPageEndReads = async (
  options: ScanOptions,
): Promise<PageEndRead[]> => {
  const { program, checker, repositoryRoot, isInScope, ownerFiles } = options;
  const canonicalFile = canonicalFileNames(repositoryRoot);
  const keyOf: DeclarationKey = (node) =>
    `${canonicalFile(node.getSourceFile().fileName)}:${String(node.pos)}`;
  const contract = await programContract(options, { canonicalFile, keyOf });
  const scan: Scan = {
    checker,
    contract,
    types: typeClassifier(checker, { contract, keyOf }),
    ownerFiles,
    canonicalFile,
    keyOf,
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
    const { values, members, assertions } = fileCandidates(source);
    const fromMembers = await memberReads(scan, members);
    reads.push(
      ...fromMembers.reads,
      ...(await valueReads(scan, { values, constants: fromMembers.constants })),
      ...(await escapeReads(scan, assertions)),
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
      problems.push(...[...lines.values()].map(describeRead));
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
        ...[...lines.values()].map((read) => `  ${describeRead(read)}`),
      );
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

/**
 * Changes after which every project runs: the check itself, and the files
 * every program's types depend on.
 */
const FULL_RUN_INPUTS = [
  "scripts/search-page-end-readers.ts",
  "scripts/search-page-end-readers.test.ts",
  "bun.lock",
  "package.json",
  "tsconfig*.json",
  "types/**",
  "patches/**",
] as const;

type ProjectSelectionOptions = {
  readonly graph: SelectionGraph;
  readonly projects: readonly SearchPageEndProject[];
  readonly changed: readonly string[];
};

/**
 * The projects a change can move: those whose package, or a package it
 * depends on, owns a changed file. A change to the contract moves them all.
 */
export const selectSearchPageEndProjects = ({
  graph,
  projects,
  changed,
}: ProjectSelectionOptions): SearchPageEndProject[] => {
  if (
    changed.some((file) =>
      FULL_RUN_INPUTS.some((input) => new Bun.Glob(input).match(file)),
    )
  ) {
    return [...projects];
  }
  const owned = changed.filter((file) =>
    [...graph.packages.values()].some(({ directory }) =>
      file.startsWith(`${directory}/`),
    ),
  );
  const affected = affectedPackages(owned, {
    ...graph,
    globalInputs: [],
    inputs: new Map(),
  });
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

type OpenedProject = Awaited<ReturnType<typeof createProgram>>;

/**
 * Opens a project for the check. A project that does not type-check has
 * error types where the check needs real ones, so any diagnostic fails it.
 */
export const openCheckedProject = async (
  configPath: string,
): Promise<OpenedProject> => {
  if (!existsSync(configPath)) {
    return panic(
      `${configPath} is missing: a package that depends on ${CONTRACT_PACKAGE} needs a tsconfig.json, or an entry in EXCLUDED_DEPENDENTS`,
    );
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

/**
 * Without `--base` every project runs; with it, only the projects the
 * changes since that commit can move.
 */
const projectsToRun = (args: readonly string[]): SearchPageEndProject[] => {
  const graph = readSelectionGraph(REPO_ROOT);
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
  });
};

const run = async (args: readonly string[]): Promise<number> => {
  const reads: PageEndRead[] = [];
  const projects = projectsToRun(args);
  for (const { config } of projects) {
    const started = performance.now();
    const opened = await openCheckedProject(path.join(REPO_ROOT, config));
    try {
      reads.push(
        ...(await scanPageEndReads({
          program: opened.program,
          checker: opened.checker,
          repositoryRoot: REPO_ROOT,
          contractFile: SEARCH_CONTRACT_FILE,
          isInScope: productSourcesOf(config),
          ownerFiles: new Set(Object.keys(PERMITTED_READERS)),
        })),
      );
    } finally {
      await opened.close();
    }
    console.log(
      `search-page-end-readers: ${config} in ${String(Math.round((performance.now() - started) / 1000))} s`,
    );
  }
  const problems = permittedReadProblems(reads, {
    permitted: PERMITTED_READERS,
    scanned: (file) =>
      projects.some(({ config }) => productSourcesOf(config)(file)),
  });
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
    `search-page-end-readers: ${String(projects.length)} projects, only the permitted readers decide a page's end`,
  );
  return 0;
};

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2));
}
