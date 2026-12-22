// Cryptographic algorithm policy.
//
// Classically weak cryptography is reported in every file:
//   - MD5, MD4, MD2, SHA-1 and RIPEMD-160 through `createHash`, `createHmac`,
//     `hash`, `hkdf`, `pbkdf2`, `createSign`/`createVerify`/`sign`/`verify`,
//     the OAEP hash of `publicEncrypt`/`privateDecrypt` (SHA-1 when unset),
//     `Bun.CryptoHasher`, `Bun.SHA1`/`Bun.MD5`/`Bun.MD4`, `subtle.digest`,
//     `expo-crypto` digests, a `hash` member of a WebCrypto algorithm object
//     and a literal `signatureAlgorithm`/`digestAlgorithm` setting;
//   - `createCipheriv`/`createDecipheriv` with anything but `aes-256-gcm` or
//     `chacha20-poly1305`, `createCipher`/`createDecipher`, WebCrypto and
//     pkijs AES-CBC and AES-CTR, and JOSE AES-CBC content encryption,
//     sub-256-bit AES key wrapping and RSA1_5 in the headers and options of
//     a jose call;
//   - new AES keys under 256 bits and HMAC keys under 256 bits, RSA
//     `modulusLength` below 3072 (not in tests, which mimic counterparties);
//   - `rejectUnauthorized` set to a falsy literal (not in tests, which
//     exercise the operator opt-out), any `NODE_TLS_REJECT_UNAUTHORIZED`
//     assignment, `minVersion` below TLSv1.2, and any `secureProtocol`;
//   - JOSE `alg: "none"` or `"none"` in `algorithms`.
// A digest or cipher argument is checked on every branch the rule can see; one
// it cannot resolve is reported unless the file's owner claims that kind of
// site. An owner may keep a weak algorithm only by naming it in
// `weakAlgorithms`.
//
// Quantum-vulnerable public-key cryptography is confined to files in
// `scripts/crypto-algorithm-owners.ts` that claim `public-key` sites: node:crypto
// key pairs, signatures, RSA encryption, Diffie-Hellman, KEM encapsulation and
// X509Certificate verification; WebCrypto sign/verify/generateKey/importKey/
// deriveKey/deriveBits/wrapKey/unwrapKey/encrypt/decrypt with any algorithm
// outside the symmetric and post-quantum allowlist, or one the rule cannot
// resolve; jose signing, verification, encryption, decryption, key import and
// key sets unless every algorithm is symmetric or ML-DSA; pkijs CryptoEngine
// key operations and, in files that import pkijs, every `sign`, `verify`,
// `encrypt` and `decrypt` method call; samlify XML signatures; and DKIM and
// ARC through `mailauth`. ML-DSA, ML-KEM and SLH-DSA key generation, and node
// `sign`/`verify`/`encapsulate`/`decapsulate` with such a key generated in the
// same file, are not confined. Tests and test helpers are exempt.
//
// A covered function the rule cannot follow is an `indirect-use` site: one
// passed as a value, exported, bound, called through `.apply` with an unknown
// list, or reached through a computed member of a crypto namespace. A
// `rejectUnauthorized` that is not the literal `true`, or a
// `checkServerIdentity` override, is a `tls-override` site.
//
// Detection boundary: callees resolve through imports (`node:crypto`,
// `crypto`, `jose`, `bun`, `mailauth`, `pkijs`, `expo-crypto`, `samlify` and
// their subpaths), namespaces, default imports, `require`, dynamic imports,
// `util.promisify`, immutable aliases and destructuring, parameters typed
// `typeof import("node:crypto")`, `Crypto` or `SubtleCrypto`, and the
// `crypto`, `Bun`, `globalThis`, `window` and `self` globals. Values resolve
// through literals, string concatenation, immutable bindings, `export const`
// string literals of a relative import, member reads of constant objects and
// their spreads, conditionals and `??`/`||`. A key object's type is known only
// when this file generates it. A crypto object stored on a class instance is
// out of reach.
//
// Options: `census: true` reports every site as a structured `inventory`
// diagnostic instead, ignoring the registry; `scripts/crypto-inventory.ts`
// checks the registry against it. `owners` replaces the registry (tests).
//
// Scoped to touched lines while the rollout lasts
// (scripts/guard-rollouts/crypto-algorithm-policy.json).

import type { ESTree, Plugin, Variable } from "@oxlint/plugins";
import { panic, Result } from "better-result";
import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { parseSync } from "oxc-parser";

import {
  CRYPTO_ALGORITHM_OWNERS,
  CRYPTO_CANDIDATE_SOURCE,
  type CryptoOwner,
  type OwnedSiteKind,
  reasonAdmits,
  WEAK_ALGORITHMS,
  type WeakAlgorithm,
} from "../scripts/crypto-algorithm-owners.ts";
import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  dynamicModuleSourceForEnforcement,
  type FilenameContext,
  filenameForContext,
  getImportedName,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isSingleAssignment,
  isStringLiteral,
  isTestFile,
  memberPropertyName,
  NAMESPACE_IMPORT,
  patternKeyFor,
  repoRelativeFilename,
  resolveImportedExpressionForEnforcement,
  resolveVariable,
  type ScopeContext,
  stableInitializer,
  staticStringValue,
  TRANSPARENT_WRAPPERS,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "crypto-algorithm-policy";

type Owners = ReadonlyMap<string, CryptoOwner>;

const REGISTERED_OWNERS: Owners = new Map(
  Object.entries(CRYPTO_ALGORITHM_OWNERS),
);

const isWeakAlgorithm = (value: string | null): value is WeakAlgorithm =>
  WEAK_ALGORITHMS.some((algorithm) => algorithm === value);

type CryptoContext = ScopeContext & FilenameContext;

// ── Callee resolution ──────────────────────────────────────────────────────
//
// A callee resolves to a dotted path rooted at `node` (node:crypto), `web`
// (WebCrypto), `jose`, `Bun`, `mailauth`, `pkijs`, `expo` (expo-crypto),
// `samlify` or `global`.

const MODULE_ROOTS = new Map([
  ["node:crypto", "node"],
  ["crypto", "node"],
  ["jose", "jose"],
  ["bun", "Bun"],
  ["mailauth", "mailauth"],
  ["pkijs", "pkijs"],
  ["expo-crypto", "expo"],
  ["samlify", "samlify"],
]);

// A package subpath (`mailauth/lib/dkim/verify`) belongs to its package.
const moduleRoot = (source: string): string | null => {
  const exact = MODULE_ROOTS.get(source);
  if (exact !== undefined) {
    return exact;
  }
  const slash = source.indexOf("/");
  return source.startsWith(".") || source.startsWith("node:") || slash <= 0
    ? null
    : (MODULE_ROOTS.get(source.slice(0, slash)) ?? null);
};

// The paths a crypto namespace takes, so a computed member of one is an
// indirect use.
const NAMESPACE_PATHS: ReadonlySet<string> = new Set([
  "node",
  "web",
  "web.subtle",
  "jose",
  "Bun",
  "mailauth",
  "pkijs",
  "expo",
  "samlify",
  "samlify.SamlLib",
]);

const GLOBAL_ROOTS = new Map([
  ["crypto", "web"],
  ["Bun", "Bun"],
  ["globalThis", "global"],
  ["window", "global"],
  ["self", "global"],
  ["global", "global"],
]);

const joinPath = (base: string, key: string): string => {
  if (base === "global" && (key === "crypto" || key === "Bun")) {
    return key === "crypto" ? "web" : "Bun";
  }
  if (base === "node" && key === "webcrypto") {
    return "web";
  }
  if (base === "node" && key === "subtle") {
    return "web.subtle";
  }
  return `${base}.${key}`;
};

type ImportPathOptions = { source: string; imported: string };
const importPath = ({ source, imported }: ImportPathOptions): string | null => {
  const root = moduleRoot(source);
  if (root === null) {
    return null;
  }
  return imported === NAMESPACE_IMPORT || imported === "default"
    ? root
    : joinPath(root, imported);
};

const isUtilModule = (source: string) =>
  source === "node:util" || source === "util";

// `promisify`, `util.promisify` or a binding of either.
const isPromisify = (context: ScopeContext, callee: unknown): boolean => {
  const binding = resolveImportedExpressionForEnforcement(context, callee);
  if (binding !== null) {
    return isUtilModule(binding.source) && binding.imported === "promisify";
  }
  const node = unwrapExpression(callee);
  if (
    node?.type !== "MemberExpression" ||
    memberPropertyName(node) !== "promisify"
  ) {
    return false;
  }
  const base = resolveImportedExpressionForEnforcement(context, node.object);
  return (
    base !== null &&
    isUtilModule(base.source) &&
    (base.imported === "default" || base.imported === NAMESPACE_IMPORT)
  );
};

// The crypto path a parameter's type annotation names:
// `typeof import("node:crypto")`, `typeof nodeCrypto`, `Crypto`,
// `SubtleCrypto`.
const annotatedPath = (
  context: ScopeContext,
  annotation: unknown,
  seen: Set<unknown>,
): string | null => {
  const type =
    isAstNode(annotation) && annotation.type === "TSTypeAnnotation"
      ? unwrapExpression(annotation.typeAnnotation)
      : null;
  if (type === null) {
    return null;
  }
  const query =
    type.type === "TSTypeQuery" && isAstNode(type.exprName)
      ? type.exprName
      : type;
  if (query.type === "TSImportType") {
    const argument = isAstNode(query.argument) ? query.argument : null;
    const source =
      staticStringValue(query.source) ??
      staticStringValue(argument?.literal) ??
      staticStringValue(argument);
    return source === null
      ? null
      : importPath({ source, imported: NAMESPACE_IMPORT });
  }
  if (type.type === "TSTypeQuery") {
    return cryptoPath(context, query, seen);
  }
  if (type.type === "TSTypeReference" && isIdentifier(type.typeName)) {
    if (type.typeName.name === "SubtleCrypto") {
      return "web.subtle";
    }
    return type.typeName.name === "Crypto" ? "web" : null;
  }
  return null;
};

// The crypto path a binding holds: a global, a typed parameter, or an
// immutable alias or destructuring of a crypto path.
const identifierPath = (
  context: ScopeContext,
  node: ESTree.IdentifierReference,
  seen: Set<unknown>,
): string | null => {
  const variable = resolveVariable(context, node);
  if (variable === null || variable.defs.length === 0) {
    return GLOBAL_ROOTS.get(node.name) ?? null;
  }
  const definition = variable.defs.at(0);
  if (variable.defs.length === 1 && definition?.type === "Parameter") {
    const name: unknown = definition.name;
    return isAstNode(name)
      ? annotatedPath(context, name.typeAnnotation, seen)
      : null;
  }
  const declaration: unknown = definition?.node;
  if (
    variable.defs.length !== 1 ||
    !isSingleAssignment(variable) ||
    !isAstNode(declaration) ||
    declaration.type !== "VariableDeclarator"
  ) {
    return null;
  }
  const base = cryptoPath(context, declaration.init, seen);
  if (base === null || isIdentifier(declaration.id)) {
    return base;
  }
  if (!isAstNode(declaration.id) || declaration.id.type !== "ObjectPattern") {
    return null;
  }
  const key = patternKeyFor(declaration.id, definition?.name);
  return key === null ? null : joinPath(base, key);
};

const cryptoPath = (
  context: ScopeContext,
  value: unknown,
  seen = new Set<unknown>(),
): string | null => {
  const node = unwrapExpression(value);
  if (!isAstNode(node) || seen.has(node)) {
    return null;
  }
  seen.add(node);
  const loaded = dynamicModuleSourceForEnforcement(node, context);
  if (loaded !== null) {
    return importPath({ source: loaded, imported: NAMESPACE_IMPORT });
  }
  const imported = resolveImportedExpressionForEnforcement(context, node);
  if (imported !== null) {
    return importPath(imported);
  }
  if (node.type === "CallExpression") {
    // pkijs.getCrypto() returns its CryptoEngine, a SubtleCrypto.
    if (cryptoPath(context, node.callee, seen) === "pkijs.getCrypto") {
      return "web.subtle";
    }
    // `promisify(f)` wraps f with the same arguments.
    return Array.isArray(node.arguments) && isPromisify(context, node.callee)
      ? cryptoPath(context, node.arguments.at(0), seen)
      : null;
  }
  if (node.type === "MemberExpression") {
    const base = cryptoPath(context, node.object, seen);
    const key = memberPropertyName(node);
    return base === null || key === null ? null : joinPath(base, key);
  }
  return isIdentifierReference(node)
    ? identifierPath(context, node, seen)
    : null;
};

// ── Value resolution ───────────────────────────────────────────────────────

// The expressions a value can evaluate to that the rule can see, and whether
// they are all of them. A known weak candidate is reported even when another
// branch is unknown.
type Resolution = { nodes: AstNode[]; complete: boolean };

const UNKNOWN: Resolution = { nodes: [], complete: false };

const mergeResolutions = (resolutions: readonly Resolution[]): Resolution => ({
  nodes: resolutions.flatMap(({ nodes }) => nodes),
  complete: resolutions.every(({ complete }) => complete),
});

// A string the rule derived from somewhere other than a literal in this
// expression, placed at the expression it stands for.
const derivedLiteral = (at: AstNode, value: string): AstNode => ({
  type: "Literal",
  value,
  raw: JSON.stringify(value),
  range: at.range,
  parent: at.parent,
});

// expo-crypto's CryptoDigestAlgorithm members and the digests they name.
const EXPO_DIGESTS = new Map([
  ["SHA1", "SHA-1"],
  ["SHA256", "SHA-256"],
  ["SHA384", "SHA-384"],
  ["SHA512", "SHA-512"],
  ["MD2", "MD2"],
  ["MD4", "MD4"],
  ["MD5", "MD5"],
]);

const enumConstant = (context: ScopeContext, node: AstNode): AstNode | null => {
  const member = /^expo\.CryptoDigestAlgorithm\.(\w+)$/u.exec(
    cryptoPath(context, node) ?? "",
  )?.[1];
  const digest = member === undefined ? undefined : EXPO_DIGESTS.get(member);
  return digest === undefined ? null : derivedLiteral(node, digest);
};

const moduleTexts = new Map<string, string | null>();

// The module a relative specifier names and its text, trying the extensions
// TypeScript resolves.
const relativeModule = (
  from: string,
  source: string,
): { file: string; text: string } | null => {
  const base = nodePath.resolve(nodePath.dirname(from), source);
  const stem = base.replace(/\.[cm]?jsx?$/u, "");
  for (const candidate of [
    base,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.mts`,
    `${base}.js`,
    nodePath.join(base, "index.ts"),
  ]) {
    if (!moduleTexts.has(candidate)) {
      const read = Result.try(() => readFileSync(candidate, "utf-8"));
      moduleTexts.set(candidate, Result.isOk(read) ? read.value : null);
    }
    const text = moduleTexts.get(candidate);
    if (typeof text === "string") {
      return { file: candidate, text };
    }
  }
  return null;
};

const moduleConstants = new Map<string, ReadonlyMap<string, string> | null>();

// The `export const NAME = "literal"` declarations of a module, read from its
// parsed source (a comment or a string that spells one is not one); null when
// the module does not parse.
const exportedStringConstants = ({
  file,
  text,
}: {
  file: string;
  text: string;
}): ReadonlyMap<string, string> | null => {
  const cached = moduleConstants.get(file);
  if (cached !== undefined) {
    return cached;
  }
  const { program, errors } = parseSync(file, text, {
    sourceType: "module",
    range: true,
  });
  let constants: Map<string, string> | null = null;
  if (errors.length === 0) {
    constants = new Map();
    for (const statement of program.body) {
      const declaration =
        statement.type === "ExportNamedDeclaration"
          ? statement.declaration
          : null;
      if (
        declaration?.type !== "VariableDeclaration" ||
        declaration.kind !== "const" ||
        declaration.declare
      ) {
        continue;
      }
      for (const declarator of declaration.declarations) {
        const init = unwrapExpression(declarator.init);
        if (
          declarator.id.type === "Identifier" &&
          init?.type === "Literal" &&
          typeof init.value === "string"
        ) {
          constants.set(declarator.id.name, init.value);
        }
      }
    }
  }
  moduleConstants.set(file, constants);
  return constants;
};

// `import { HASH } from "./constants"` where the module declares
// `export const HASH = "sha256"`: the literal, placed at the reference.
const importedConstant = (
  context: CryptoContext,
  reference: AstNode,
  definition: unknown,
): AstNode | null => {
  if (
    typeof definition !== "object" ||
    definition === null ||
    Reflect.get(definition, "type") !== "ImportBinding"
  ) {
    return null;
  }
  const specifier: unknown = Reflect.get(definition, "node");
  const declaration: unknown = Reflect.get(definition, "parent");
  const imported = getImportedName(specifier);
  const source =
    isAstNode(declaration) && declaration.type === "ImportDeclaration"
      ? staticStringValue(declaration.source)
      : null;
  if (imported === null || source === null || !source.startsWith(".")) {
    return null;
  }
  const module = relativeModule(filenameForContext(context), source);
  const value =
    module === null
      ? undefined
      : exportedStringConstants(module)?.get(imported);
  return value === undefined ? null : derivedLiteral(reference, value);
};

// `undefined` the global, never a local of that name.
const isGlobalUndefined = (context: ScopeContext, node: AstNode) => {
  if (!isIdentifierReference(node) || node.name !== "undefined") {
    return false;
  }
  const variable = resolveVariable(context, node);
  return variable === null || variable.defs.length === 0;
};

// The node a value reaches once its transparent wrappers (`as`, `!`,
// parentheses, optional chains) are stepped over, and that node's parent.
const outermost = (node: AstNode): { child: AstNode; parent: unknown } => {
  let child = node;
  let parent: unknown = node.parent;
  while (isAstNode(parent) && TRANSPARENT_WRAPPERS.has(parent.type)) {
    child = parent;
    parent = parent.parent;
  }
  return { child, parent };
};

// Whether a member expression is only read: not written, deleted, a
// destructuring target or a method callee that may change its object.
const isReadMember = (member: AstNode, parent: unknown): boolean => {
  if (!isAstNode(parent)) {
    return false;
  }
  switch (parent.type) {
    case "AssignmentExpression":
    case "AssignmentPattern":
      return parent.left !== member;
    case "UpdateExpression":
    case "RestElement":
    case "ArrayPattern":
      return false;
    case "UnaryExpression":
      return parent.operator !== "delete";
    case "CallExpression":
      return parent.callee !== member;
    case "Property":
      return (
        parent.value !== member ||
        !isAstNode(parent.parent) ||
        parent.parent.type !== "ObjectPattern"
      );
    case "ForInStatement":
    case "ForOfStatement":
      return parent.left !== member;
    default:
      return true;
  }
};

// Whether a reference only reads the object it names: a member read, a
// spread into an object literal, a type query, or an argument of a call the
// rule checks. Anything else (an alias, another call's argument, a write)
// may change the object, so the rule does not read it as declared.
const isPlainRead = (context: CryptoContext, identifier: unknown): boolean => {
  if (!isAstNode(identifier)) {
    return false;
  }
  let { child, parent } = outermost(identifier);
  if (!isAstNode(parent)) {
    return false;
  }
  if (
    parent.type === "TSTypeQuery" ||
    (parent.type === "UnaryExpression" && parent.operator !== "delete")
  ) {
    return true;
  }
  if (parent.type === "MemberExpression" && parent.object === child) {
    while (
      isAstNode(parent) &&
      parent.type === "MemberExpression" &&
      parent.object === child
    ) {
      ({ child, parent } = outermost(parent));
    }
    return isReadMember(child, parent);
  }
  if (parent.type === "SpreadElement") {
    return (
      isAstNode(parent.parent) && parent.parent.type === "ObjectExpression"
    );
  }
  if (
    (parent.type === "CallExpression" || parent.type === "NewExpression") &&
    parent.callee !== child
  ) {
    const callee = cryptoPath(context, parent.callee);
    return (
      (callee !== null && isCoveredApi(callee)) ||
      isCallOf(parent, "setProtectedHeader")
    );
  }
  return false;
};

// An object or array the rule reads as declared only while every other
// reference to its binding is a plain read.
const isChangeableObject = (
  context: CryptoContext,
  variable: Variable,
  resolved: Resolution,
) =>
  resolved.nodes.some(
    (node) =>
      node.type === "ObjectExpression" || node.type === "ArrayExpression",
  ) &&
  !variable.references.every((reference) => {
    const identifier: unknown = reference.identifier;
    const declarator = isAstNode(identifier) ? identifier.parent : null;
    return (
      (isAstNode(declarator) &&
        declarator.type === "VariableDeclarator" &&
        declarator.id === identifier) ||
      isPlainRead(context, identifier)
    );
  });

// `path` holds the nodes on the way to this one, never a sibling branch's, so
// `flag ? ALGORITHM : ALGORITHM` resolves on both sides while a cycle stops.
const resolve = (
  context: CryptoContext,
  value: unknown,
  path: ReadonlySet<unknown> = new Set(),
): Resolution => {
  const node = unwrapExpression(value);
  if (!isAstNode(node) || path.has(node)) {
    return UNKNOWN;
  }
  const seen = new Set(path).add(node);
  if (node.type === "ConditionalExpression") {
    return mergeResolutions([
      resolve(context, node.consequent, seen),
      resolve(context, node.alternate, seen),
    ]);
  }
  if (
    node.type === "LogicalExpression" &&
    (node.operator === "??" || node.operator === "||")
  ) {
    return mergeResolutions([
      resolve(context, node.left, seen),
      resolve(context, node.right, seen),
    ]);
  }
  if (isIdentifierReference(node)) {
    if (isGlobalUndefined(context, node)) {
      return { nodes: [node], complete: true };
    }
    const variable = resolveVariable(context, node);
    const initializer = variable === null ? null : stableInitializer(variable);
    if (variable !== null && initializer !== null) {
      const resolved = resolve(context, initializer, seen);
      // What the declaration names stays a known candidate; a later change
      // leaves the value incomplete.
      return isChangeableObject(context, variable, resolved)
        ? { nodes: resolved.nodes, complete: false }
        : resolved;
    }
    const constant =
      variable?.defs.length === 1
        ? importedConstant(context, node, variable.defs.at(0))
        : null;
    return constant === null ? UNKNOWN : { nodes: [constant], complete: true };
  }
  if (node.type === "MemberExpression") {
    const constant = enumConstant(context, node);
    if (constant !== null) {
      return { nodes: [constant], complete: true };
    }
    const key = memberPropertyName(node);
    if (key === null) {
      return UNKNOWN;
    }
    const objects = resolve(context, node.object, seen);
    return mergeResolutions([
      { nodes: [], complete: objects.complete },
      ...objects.nodes.map((object) =>
        presentValues(readProperty(context, object, key, seen)),
      ),
    ]);
  }
  return { nodes: [node], complete: true };
};

// The values `key` takes on an object literal, read through every spread the
// rule can resolve; `absent` when no candidate defines it, `possiblyAbsent`
// when a spread branch or the object itself may leave it undefined. An
// unresolved spread or computed key leaves the read incomplete, and so does an
// object reached again through its own spread.
type PropertyRead = Resolution & { absent: boolean; possiblyAbsent: boolean };

const readProperty = (
  context: CryptoContext,
  object: AstNode,
  key: string,
  path: ReadonlySet<unknown> = new Set(),
): PropertyRead => {
  if (
    object.type !== "ObjectExpression" ||
    !Array.isArray(object.properties) ||
    path.has(object)
  ) {
    return { ...UNKNOWN, absent: false, possiblyAbsent: false };
  }
  const inside = new Set(path).add(object);
  const found: Resolution[] = [];
  let complete = true;
  const finish = (exhausted: boolean): PropertyRead =>
    found.length === 0 && complete
      ? { nodes: [], complete: true, absent: true, possiblyAbsent: true }
      : {
          ...mergeResolutions([...found, { nodes: [], complete }]),
          absent: false,
          // Only when every contribution is known; an unresolved one leaves
          // the read incomplete instead.
          possiblyAbsent: exhausted && complete,
        };
  for (const property of object.properties.toReversed()) {
    if (!isAstNode(property)) {
      complete = false;
      continue;
    }
    if (property.type === "SpreadElement") {
      const spread = resolve(context, property.argument, inside);
      complete &&= spread.complete;
      let defined = spread.complete && spread.nodes.length > 0;
      for (const source of spread.nodes) {
        const inner = readProperty(context, source, key, inside);
        if (inner.absent) {
          defined = false;
          continue;
        }
        found.push(inner);
        defined &&= inner.complete && !inner.possiblyAbsent;
      }
      if (defined) {
        return finish(false);
      }
      continue;
    }
    const name =
      property.computed === true
        ? staticStringValue(property.key)
        : getPropertyName(property.key);
    if (name === null) {
      complete = false;
      continue;
    }
    if (name === key) {
      found.push(resolve(context, property.value, inside));
      return finish(false);
    }
  }
  return finish(true);
};

// The values a read finds; an absent key is unknown, and one that may be
// absent leaves them incomplete.
const presentValues = (read: PropertyRead): Resolution => {
  if (read.absent) {
    return UNKNOWN;
  }
  return read.possiblyAbsent ? { nodes: read.nodes, complete: false } : read;
};

// The values of `key` on an object; an absent key is unknown.
const propertyValues = (
  context: CryptoContext,
  object: AstNode,
  key: string,
): Resolution => presentValues(readProperty(context, object, key));

// Every expression a value can evaluate to, or null when one is unknown.
const candidates = (
  context: CryptoContext,
  value: unknown,
): AstNode[] | null => {
  const { nodes, complete } = resolve(context, value);
  return complete ? nodes : null;
};

type StringResolution = { values: string[]; complete: boolean };

// Concatenation nests at most this deep, so a self-referencing initializer
// cannot recurse forever.
const MAX_CONCATENATION_DEPTH = 8;

const literalText = (node: AstNode): string | null => {
  const text = staticStringValue(node);
  if (text !== null) {
    return text;
  }
  return node.type === "Literal" && typeof node.value === "number"
    ? String(node.value)
    : null;
};

const concatenate = (
  heads: StringResolution,
  tails: StringResolution,
): StringResolution => ({
  values: heads.values.flatMap((head) =>
    tails.values.map((tail) => `${head}${tail}`),
  ),
  complete: heads.complete && tails.complete,
});

const quasiText = (quasi: unknown): StringResolution => {
  const value = isAstNode(quasi) ? quasi.value : undefined;
  const cooked =
    typeof value === "object" && value !== null
      ? Reflect.get(value, "cooked")
      : undefined;
  return typeof cooked === "string"
    ? { values: [cooked], complete: true }
    : { values: [], complete: false };
};

// `null` and `undefined` contribute no string: node:crypto reads them as
// "no digest", which Ed25519 and the post-quantum signatures require.
const isNoValue = (context: ScopeContext, node: AstNode) =>
  (node.type === "Literal" && node.value === null) ||
  isGlobalUndefined(context, node);

// The strings resolved expressions can be, including `"sha" + "1"` and
// `${family}1`.
const stringsFrom = (
  context: CryptoContext,
  { nodes, complete }: Resolution,
  depth = 0,
): StringResolution => {
  if (depth > MAX_CONCATENATION_DEPTH) {
    return { values: [], complete: false };
  }
  const values: string[] = [];
  let known = complete;
  for (const node of nodes) {
    const text = literalText(node);
    let parts: StringResolution | null = null;
    if (text !== null) {
      parts = { values: [text], complete: true };
    } else if (node.type === "BinaryExpression" && node.operator === "+") {
      parts = concatenate(
        stringsOf(context, node.left, depth + 1),
        stringsOf(context, node.right, depth + 1),
      );
    } else if (
      node.type === "TemplateLiteral" &&
      Array.isArray(node.quasis) &&
      Array.isArray(node.expressions)
    ) {
      parts = { values: [""], complete: true };
      for (const [index, quasi] of node.quasis.entries()) {
        parts = concatenate(parts, quasiText(quasi));
        if (index < node.expressions.length) {
          parts = concatenate(
            parts,
            stringsOf(context, node.expressions.at(index), depth + 1),
          );
        }
      }
    } else if (!isNoValue(context, node)) {
      known = false;
    }
    if (parts !== null) {
      for (const item of parts.values) {
        values.push(item);
      }
      known &&= parts.complete;
    }
  }
  return { values, complete: known };
};

const stringsOf = (
  context: CryptoContext,
  value: unknown,
  depth = 0,
): StringResolution => stringsFrom(context, resolve(context, value), depth);

const staticStrings = (
  context: CryptoContext,
  value: unknown,
): string[] | null => {
  const { values, complete } = stringsOf(context, value);
  return complete ? values : null;
};

// The WebCrypto algorithm names a string or `{ name }` value can take.
const algorithmNamesFrom = (
  context: CryptoContext,
  { nodes, complete }: Resolution,
): StringResolution => {
  const values: string[] = [];
  let known = complete;
  for (const node of nodes) {
    const names =
      node.type === "ObjectExpression"
        ? stringsFrom(context, propertyValues(context, node, "name"))
        : stringsFrom(context, { nodes: [node], complete: true });
    for (const item of names.values) {
      values.push(item);
    }
    known &&= names.complete;
  }
  return { values, complete: known };
};

const algorithmNamesOf = (context: CryptoContext, value: unknown) =>
  algorithmNamesFrom(context, resolve(context, value));

// The numbers a resolution can be; incomplete when a candidate is not a
// numeric literal.
const staticNumbers = ({
  nodes,
  complete,
}: Resolution): { values: number[]; complete: boolean } => {
  const values: number[] = [];
  let known = complete;
  for (const node of nodes) {
    if (node.type === "Literal" && typeof node.value === "number") {
      values.push(node.value);
    } else {
      known = false;
    }
  }
  return { values, complete: known };
};

// The smallest known candidate, so a short branch is never hidden by a long
// one.
const smallest = (values: readonly number[]): number | null => {
  let least = Infinity;
  for (const value of values) {
    least = Math.min(least, value);
  }
  return values.length === 0 ? null : least;
};

const isTrueLiteral = (node: AstNode) =>
  node.type === "Literal" && node.value === true;

const isFalsyLiteral = (node: AstNode) =>
  node.type === "Literal" &&
  (node.value === false ||
    node.value === 0 ||
    node.value === "" ||
    node.value === "0" ||
    node.value === null);

// ── Classification ─────────────────────────────────────────────────────────

const normalize = (name: string) =>
  name.toLowerCase().replaceAll(/[-_\s]/gu, "");

// The weak digest a digest or signature algorithm name uses, if any.
const weakDigest = (name: string): string | null => {
  const normalized = normalize(name);
  if (normalized.includes("md5")) {
    return "MD5";
  }
  if (normalized.includes("md4")) {
    return "MD4";
  }
  if (normalized.includes("md2")) {
    return "MD2";
  }
  if (/sha1(?!\d)/u.test(normalized)) {
    return "SHA-1";
  }
  if (normalized.includes("ripemd") || normalized.includes("rmd160")) {
    return "RIPEMD-160";
  }
  return null;
};

const APPROVED_NODE_CIPHERS: ReadonlySet<string> = new Set([
  "aes-256-gcm",
  "chacha20-poly1305",
]);

const nodeCipherLabel = (name: string): string => {
  const lower = name.toLowerCase();
  if (/^(?:id-)?aes.*-cbc$/u.test(lower)) {
    return "AES-CBC";
  }
  if (/^(?:id-)?aes.*-ctr$/u.test(lower)) {
    return "AES-CTR";
  }
  return name;
};

const WEAK_WEB_CIPHERS = new Map([
  ["aescbc", "AES-CBC"],
  ["aesctr", "AES-CTR"],
]);

// WebCrypto algorithms with no quantum-vulnerable public key, normalized.
// Anything else, including a name this list does not know, is confined.
const SYMMETRIC_WEB_ALGORITHMS: ReadonlySet<string> = new Set([
  "aesgcm",
  "aeskw",
  "aescbc",
  "aesctr",
  "aesocb",
  "chacha20poly1305",
  "hmac",
  "hkdf",
  "pbkdf2",
  "argon2d",
  "argon2i",
  "argon2id",
  "kmac128",
  "kmac256",
  "sha1",
  "sha256",
  "sha384",
  "sha512",
  "sha3256",
  "sha3384",
  "sha3512",
  "cshake128",
  "cshake256",
]);

const POST_QUANTUM_WEB_ALGORITHM =
  /^(?:mldsa(?:44|65|87)|mlkem(?:512|768|1024)|slhdsa(?:sha2|shake)(?:128|192|256)[sf])$/u;

const isAllowedWebAlgorithm = (name: string) => {
  const normalized = normalize(name);
  return (
    SYMMETRIC_WEB_ALGORITHMS.has(normalized) ||
    POST_QUANTUM_WEB_ALGORITHM.test(normalized)
  );
};

// WebCrypto algorithms whose parameters carry a `hash`.
const WEB_HASHED_ALGORITHMS: ReadonlySet<string> = new Set([
  "hmac",
  "hkdf",
  "pbkdf2",
  "rsassapkcs1v15",
  "rsapss",
  "rsaoaep",
  "ecdsa",
]);

const NODE_PUBLIC_KEY_CALLS: ReadonlySet<string> = new Set([
  "generateKeyPair",
  "generateKeyPairSync",
  "createSign",
  "createVerify",
  "sign",
  "verify",
  "publicEncrypt",
  "privateDecrypt",
  "publicDecrypt",
  "privateEncrypt",
  "createECDH",
  "diffieHellman",
  "createDiffieHellman",
  "createDiffieHellmanGroup",
  "getDiffieHellman",
  "encapsulate",
  "decapsulate",
]);

// The argument naming the digest, for node:crypto calls that take one.
const NODE_DIGEST_ARGUMENT = new Map([
  ["createHash", 0],
  ["createHmac", 0],
  ["hash", 0],
  ["hkdf", 0],
  ["hkdfSync", 0],
  ["pbkdf2", 4],
  ["pbkdf2Sync", 4],
  ["createSign", 0],
  ["createVerify", 0],
  ["sign", 0],
  ["verify", 0],
]);

const NODE_CIPHER_CALLS: ReadonlySet<string> = new Set([
  "createCipheriv",
  "createDecipheriv",
  "createCipher",
  "createDecipher",
  "generateKey",
  "generateKeySync",
]);

// The arguments holding the algorithm that decides whether a WebCrypto call
// is public-key cryptography.
const SUBTLE_PUBLIC_KEY_ARGUMENTS = new Map([
  ["encrypt", [0]],
  ["decrypt", [0]],
  ["sign", [0]],
  ["verify", [0]],
  ["generateKey", [0]],
  ["deriveKey", [0]],
  ["deriveBits", [0]],
  ["importKey", [2]],
  ["wrapKey", [3]],
  ["unwrapKey", [3, 4]],
]);

// Every WebCrypto argument that can name a cipher.
const SUBTLE_CIPHER_ARGUMENTS = new Map([
  ["encrypt", [0]],
  ["decrypt", [0]],
  ["generateKey", [0]],
  ["deriveKey", [2]],
  ["importKey", [2]],
  ["wrapKey", [3]],
  ["unwrapKey", [3, 4]],
]);

// jose calls that use a public key unless their algorithms are symmetric or
// post-quantum, with the argument naming the algorithm where one does.
const JOSE_PUBLIC_KEY_CALLS = new Map([
  ["SignJWT", null],
  ["CompactSign", null],
  ["FlattenedSign", null],
  ["GeneralSign", null],
  ["jwtVerify", null],
  ["compactVerify", null],
  ["flattenedVerify", null],
  ["generalVerify", null],
  ["EncryptJWT", null],
  ["CompactEncrypt", null],
  ["FlattenedEncrypt", null],
  ["GeneralEncrypt", null],
  ["jwtDecrypt", null],
  ["compactDecrypt", null],
  ["flattenedDecrypt", null],
  ["generalDecrypt", null],
  ["generateKeyPair", 0],
  ["importJWK", 1],
  ["importPKCS8", 1],
  ["importSPKI", 1],
  ["importX509", 1],
  ["createRemoteJWKSet", null],
  ["createLocalJWKSet", null],
]);

// DKIM and ARC sign and verify with RSA or Ed25519 keys the sender publishes.
const MAILAUTH_PUBLIC_KEY_CALLS: ReadonlySet<string> = new Set([
  "authenticate",
  "dkimVerify",
  "dkimSign",
  "arc",
  "sealMessage",
]);

// samlify signs and verifies XML with the RSA or ECDSA keys of the SAML
// metadata.
const SAMLIFY_PUBLIC_KEY_CALLS: ReadonlySet<string> = new Set([
  "SamlLib.constructSAMLSignature",
  "SamlLib.verifySignature",
  "SamlLib.verifyMessageSignature",
  "IdentityProvider",
  "ServiceProvider",
]);

// expo-crypto digests, with the argument naming the digest.
const EXPO_DIGEST_ARGUMENT = new Map([
  ["digest", 0],
  ["digestStringAsync", 0],
]);

const BUN_DIGEST_CALLS: ReadonlySet<string> = new Set([
  "CryptoHasher",
  "CryptoHasher.hash",
  "SHA1",
  "SHA1.hash",
  "MD5",
  "MD5.hash",
  "MD4",
  "MD4.hash",
]);

// pkijs CryptoEngine methods that always take a public or private key.
const PKIJS_ENGINE_PUBLIC_KEY_CALLS: ReadonlySet<string> = new Set([
  "verifyWithPublicKey",
  "signWithPrivateKey",
]);

// pkijs objects (Certificate, SignedData, EnvelopedData, CRLs, OCSP
// responses, chain engines) sign, verify, encrypt and decrypt through these
// methods. Their receivers are mostly typed parameters the rule cannot
// resolve, so in a file that imports pkijs every such call counts.
const PKIJS_PUBLIC_KEY_METHODS: ReadonlySet<string> = new Set([
  "sign",
  "verify",
  "encrypt",
  "decrypt",
]);

const PKIJS_IMPORT =
  /\bfrom\s*["']pkijs(?:\/[^"']*)?["']|\brequire\(\s*["']pkijs(?:\/[^"']*)?["']\s*\)|\bimport\(\s*["']pkijs(?:\/[^"']*)?["']\s*\)/u;

const X509_PUBLIC_KEY_METHODS: ReadonlySet<string> = new Set([
  "verify",
  "checkPrivateKey",
]);

// A resolved API path is `<library root>.<member path>`; a bare root has no
// member.
const splitApiPath = (path: string): { root: string; member: string } => {
  const dot = path.indexOf(".");
  return dot === -1
    ? { root: path, member: "" }
    : { root: path.slice(0, dot), member: path.slice(dot + 1) };
};

// Whether `path` is a function the rule checks at its call.
const isCoveredApi = (path: string): boolean => {
  const { root, member } = splitApiPath(path);
  switch (root) {
    case "node":
      return (
        NODE_DIGEST_ARGUMENT.has(member) ||
        NODE_PUBLIC_KEY_CALLS.has(member) ||
        NODE_CIPHER_CALLS.has(member)
      );
    case "web": {
      const method = member.startsWith("subtle.")
        ? member.slice("subtle.".length)
        : null;
      return (
        method !== null &&
        (method === "digest" || SUBTLE_PUBLIC_KEY_ARGUMENTS.has(method))
      );
    }
    case "jose":
      return JOSE_PUBLIC_KEY_CALLS.has(member);
    case "mailauth":
      return MAILAUTH_PUBLIC_KEY_CALLS.has(member);
    case "samlify":
      return SAMLIFY_PUBLIC_KEY_CALLS.has(member);
    case "expo":
      return EXPO_DIGEST_ARGUMENT.has(member);
    case "Bun":
      return BUN_DIGEST_CALLS.has(member);
    default:
      return false;
  }
};

// JOSE algorithms with no quantum-vulnerable public key: HMAC, direct and
// AES key wrapping, password-based wrapping, content encryption, ML-DSA.
const isSymmetricOrPostQuantumJose = (algorithm: string) =>
  /^(?:HS(?:256|384|512)|dir|A(?:128|192|256)(?:GCM)?KW|PBES2-HS(?:256|384|512)\+A(?:128|192|256)KW|A(?:128|192|256)GCM|A(?:128|192|256)CBC-HS(?:256|384|512)|ML-DSA-(?:44|65|87))$/u.test(
    algorithm,
  );

// The weakness of a JOSE key-management or content-encryption algorithm:
// AES-CBC, an AES key below 256 bits, or RSA1_5 padding.
const joseCipherWeakness = (algorithm: string): string | null => {
  if (/^A(?:128|192|256)CBC-HS(?:256|384|512)$/u.test(algorithm)) {
    return "AES-CBC";
  }
  const bits =
    /^(?:A|PBES2-HS(?:256|384|512)\+A)(128|192)(?:GCM|KW|GCMKW)$/u.exec(
      algorithm,
    )?.[1];
  if (bits !== undefined) {
    return `a ${bits}-bit AES key`;
  }
  return algorithm === "RSA1_5" ? "RSA1_5" : null;
};

const POST_QUANTUM_KEY_TYPE = /^(?:ml-dsa|ml-kem|slh-dsa)-/iu;

const isCallOf = (node: unknown, method: string): node is AstNode =>
  isAstNode(node) &&
  node.type === "CallExpression" &&
  isAstNode(node.callee) &&
  node.callee.type === "MemberExpression" &&
  memberPropertyName(node.callee) === method;

type HeaderCalls = { headers: AstNode[]; signatures: number };

// The `.setProtectedHeader()` and `.addSignature()` calls of the builder chain
// that starts at `node`.
const chainCalls = (node: AstNode): HeaderCalls => {
  const calls: HeaderCalls = { headers: [], signatures: 0 };
  let current: AstNode = node;
  while (
    isAstNode(current.parent) &&
    current.parent.type === "MemberExpression" &&
    current.parent.object === current &&
    isAstNode(current.parent.parent) &&
    current.parent.parent.type === "CallExpression"
  ) {
    const call = current.parent.parent;
    if (isCallOf(call, "setProtectedHeader")) {
      calls.headers.push(call);
    } else if (isCallOf(call, "addSignature")) {
      calls.signatures += 1;
    }
    current = call;
  }
  return calls;
};

// The builder chains of `node` itself and, when it initializes a binding, of
// every reference to that binding (`const jwt = new SignJWT(); jwt.setProtectedHeader(...)`).
const builderCalls = (context: CryptoContext, node: AstNode): HeaderCalls => {
  const calls = chainCalls(node);
  let holder: unknown = node;
  while (
    isAstNode(holder) &&
    isAstNode(holder.parent) &&
    TRANSPARENT_WRAPPERS.has(holder.parent.type)
  ) {
    holder = holder.parent;
  }
  const declarator = isAstNode(holder) ? holder.parent : null;
  if (
    !isAstNode(declarator) ||
    declarator.type !== "VariableDeclarator" ||
    declarator.init !== holder ||
    !isIdentifierReference(declarator.id)
  ) {
    return calls;
  }
  const variable = resolveVariable(context, declarator.id);
  for (const reference of variable?.references ?? []) {
    const identifier: unknown = reference.identifier;
    if (isAstNode(identifier) && identifier !== declarator.id) {
      const more = chainCalls(identifier);
      for (const item of more.headers) {
        calls.headers.push(item);
      }
      calls.signatures += more.signatures;
    }
  }
  return calls;
};

// The protected headers a JOSE builder sets that the rule can see, and
// whether they are all of them (not when one is unknown or a signature has
// none).
const protectedHeaders = (
  context: CryptoContext,
  name: string,
  node: AstNode,
): { headers: AstNode[]; complete: boolean } => {
  const { headers: calls, signatures } = builderCalls(context, node);
  let complete =
    calls.length > 0 && !(name === "GeneralSign" && signatures > calls.length);
  const headers: AstNode[] = [];
  for (const call of calls) {
    const header = resolve(
      context,
      Array.isArray(call.arguments) ? call.arguments.at(0) : undefined,
    );
    for (const item of header.nodes) {
      headers.push(item);
    }
    complete &&= header.complete;
  }
  return { headers, complete };
};

const propertyStrings = (
  context: CryptoContext,
  objects: readonly AstNode[],
  key: string,
): StringResolution => {
  const values: string[] = [];
  let complete = true;
  for (const object of objects) {
    const read = readProperty(context, object, key);
    if (read.absent) {
      continue;
    }
    const strings = stringsFrom(context, read);
    for (const item of strings.values) {
      values.push(item);
    }
    complete &&= strings.complete;
  }
  return { values, complete };
};

// The strings every array a value resolves to can hold.
const arrayStringsFrom = (
  context: CryptoContext,
  { nodes, complete }: Resolution,
): StringResolution => {
  const values: string[] = [];
  let known = complete;
  for (const node of nodes) {
    if (node.type !== "ArrayExpression" || !Array.isArray(node.elements)) {
      known = false;
      continue;
    }
    for (const element of node.elements) {
      const strings = stringsOf(context, element);
      for (const item of strings.values) {
        values.push(item);
      }
      known &&= strings.complete;
    }
  }
  return { values, complete: known };
};

const arrayStringsOf = (context: CryptoContext, value: unknown) =>
  arrayStringsFrom(context, resolve(context, value));

// The option that limits a verify or decrypt call to named algorithms.
const joseOptionKey = (name: string): string | null => {
  if (name.endsWith("Verify")) {
    return "algorithms";
  }
  return name.endsWith("Decrypt") ? "keyManagementAlgorithms" : null;
};

// The algorithms a jose call may use (null when one is unknown), and every
// key-management and content-encryption algorithm it names.
type JoseAlgorithms = { algorithms: string[] | null; encryption: string[] };

const joseAlgorithms = (
  context: CryptoContext,
  name: string,
  node: AstNode,
): JoseAlgorithms => {
  const args = Array.isArray(node.arguments) ? node.arguments : [];
  if (
    name === "SignJWT" ||
    name === "EncryptJWT" ||
    name.endsWith("Sign") ||
    name.endsWith("Encrypt")
  ) {
    const { headers, complete } = protectedHeaders(context, name, node);
    const alg = propertyStrings(context, headers, "alg");
    const enc = propertyStrings(context, headers, "enc");
    const missing = headers.some(
      (header) => readProperty(context, header, "alg").possiblyAbsent,
    );
    return {
      algorithms: complete && alg.complete && !missing ? alg.values : null,
      encryption: [...alg.values, ...enc.values],
    };
  }
  const optionKey = joseOptionKey(name);
  if (optionKey !== null) {
    const options = resolve(context, args.at(2));
    const algorithms: string[] = [];
    const encryption: string[] = [];
    let complete = options.complete;
    for (const option of options.nodes) {
      const listed = arrayStringsFrom(
        context,
        propertyValues(context, option, optionKey),
      );
      complete &&= listed.complete;
      for (const item of listed.values) {
        algorithms.push(item);
      }
      if (optionKey === "keyManagementAlgorithms") {
        for (const item of [
          ...listed.values,
          ...arrayStringsFrom(
            context,
            propertyValues(context, option, "contentEncryptionAlgorithms"),
          ).values,
        ]) {
          encryption.push(item);
        }
      }
    }
    return {
      algorithms: complete && algorithms.length > 0 ? algorithms : null,
      encryption,
    };
  }
  const index = JOSE_PUBLIC_KEY_CALLS.get(name);
  if (typeof index !== "number") {
    return { algorithms: null, encryption: [] };
  }
  // importJWK without an algorithm argument uses the JWK's own `alg`.
  const jwks =
    name === "importJWK" && args.length < 2
      ? candidates(context, args.at(0))
      : null;
  const named =
    jwks === null
      ? stringsOf(context, args.at(index))
      : propertyStrings(context, jwks, "alg");
  return {
    algorithms: named.complete ? named.values : null,
    encryption: named.values,
  };
};

const nodeKeyPairAlgorithm = (
  context: CryptoContext,
  args: readonly unknown[],
): string | null => {
  const types = staticStrings(context, args.at(0));
  if (types === null) {
    return null;
  }
  const options = candidates(context, args.at(1));
  const curve =
    types.includes("ec") && options !== null
      ? propertyStrings(context, options, "namedCurve")
      : null;
  return curve === null || !curve.complete
    ? types.join("|")
    : `${types.join("|")}:${curve.values.join("|")}`;
};

const isPostQuantumKeyType = (context: CryptoContext, value: unknown) => {
  const types = staticStrings(context, value);
  return (
    types !== null &&
    types.length > 0 &&
    types.every((type) => POST_QUANTUM_KEY_TYPE.test(type))
  );
};

const isPostQuantumKeyPairCall = (context: CryptoContext, node: AstNode) =>
  node.type === "CallExpression" &&
  Array.isArray(node.arguments) &&
  cryptoPath(context, node.callee) === "node.generateKeyPairSync" &&
  isPostQuantumKeyType(context, node.arguments.at(0));

// Whether a key argument is a half of an ML-DSA, ML-KEM or SLH-DSA pair
// generated in this file: `pair.privateKey` or `const { privateKey } = ...`.
const isPostQuantumKey = (context: CryptoContext, value: unknown): boolean => {
  const node = unwrapExpression(value);
  if (node?.type === "MemberExpression") {
    const pairs = resolve(context, node.object);
    return (
      pairs.complete &&
      pairs.nodes.length > 0 &&
      pairs.nodes.every((pair) => isPostQuantumKeyPairCall(context, pair))
    );
  }
  if (!isIdentifierReference(node)) {
    return false;
  }
  const variable = resolveVariable(context, node);
  const declaration: unknown = variable?.defs.at(0)?.node;
  if (
    variable?.defs.length !== 1 ||
    !isSingleAssignment(variable) ||
    !isAstNode(declaration) ||
    declaration.type !== "VariableDeclarator"
  ) {
    return false;
  }
  const init = unwrapExpression(declaration.init);
  if (!isAstNode(init)) {
    return false;
  }
  return isAstNode(declaration.id) && declaration.id.type === "ObjectPattern"
    ? isPostQuantumKeyPairCall(context, init)
    : init.type === "MemberExpression" && isPostQuantumKey(context, init);
};

// ── Enclosing site ─────────────────────────────────────────────────────────

const ownName = (node: AstNode): string | null => {
  switch (node.type) {
    case "FunctionDeclaration":
    case "ClassDeclaration":
      return isIdentifier(node.id) ? node.id.name : null;
    case "VariableDeclarator":
      return isIdentifier(node.id) ? node.id.name : null;
    case "MethodDefinition":
    case "PropertyDefinition":
      return node.computed === true ? null : getPropertyName(node.key);
    default:
      return null;
  }
};

// The nearest named declaration around a call, so a census row survives
// edits that only move lines.
const enclosingName = (node: AstNode): string => {
  let current: unknown = node.parent;
  while (isAstNode(current)) {
    const name = ownName(current);
    if (name !== null) {
      return name;
    }
    current = current.parent;
  }
  return "<module>";
};

const isTestSource = (filename: string) =>
  isTestFile(filename) || /(?:^|\/)test-support\//u.test(filename);

// ── Findings ───────────────────────────────────────────────────────────────

// A site an owner can claim, by kind.
type OwnedFinding =
  | { type: "public-key"; node: AstNode; api: string; algorithm: string | null }
  | { type: "unresolved-digest"; node: AstNode; api: string }
  | { type: "unresolved-cipher"; node: AstNode; api: string }
  | { type: "indirect-use"; node: AstNode; api: string }
  | { type: "tls-override"; node: AstNode; api: string; detail: string };

type Finding =
  | OwnedFinding
  | { type: "weak-digest"; node: AstNode; algorithm: string }
  | { type: "weak-cipher"; node: AstNode; algorithm: string }
  | { type: "weak-key-size"; node: AstNode; detail: string }
  | { type: "weak-tls"; node: AstNode; detail: string }
  | { type: "unsigned-jose"; node: AstNode };

type Checker = {
  context: CryptoContext;
  record: (finding: Finding) => void;
  importsPkijs: () => boolean;
  // Algorithm objects whose `hash` member one check already read in full.
  hashChecked: WeakSet<AstNode>;
  // Algorithm objects whose `hash` member was checked for weak names only;
  // the call that receives one still checks the rest.
  hashWeakChecked: WeakSet<AstNode>;
};

const isOwnedFinding = (finding: Finding): finding is OwnedFinding =>
  finding.type === "public-key" ||
  finding.type === "unresolved-digest" ||
  finding.type === "unresolved-cipher" ||
  finding.type === "indirect-use" ||
  finding.type === "tls-override";

// Kinds tests and test helpers may use freely: they mimic counterparties,
// exercise operator opt-outs and wrap crypto functions in doubles.
const TEST_EXEMPT_KINDS: ReadonlySet<OwnedSiteKind> = new Set([
  "public-key",
  "indirect-use",
  "tls-override",
]);

const censusEntry = (finding: Finding): string => {
  const site = enclosingName(finding.node);
  switch (finding.type) {
    case "public-key":
      return JSON.stringify({
        kind: "public-key",
        site,
        api: finding.api,
        algorithm: finding.algorithm,
      });
    case "unresolved-digest":
    case "unresolved-cipher":
    case "indirect-use":
    case "tls-override":
      return JSON.stringify({ kind: finding.type, site, api: finding.api });
    case "weak-digest":
    case "weak-cipher":
      return isWeakAlgorithm(finding.algorithm)
        ? JSON.stringify({
            kind: "weak-algorithm",
            site,
            api: finding.type,
            algorithm: finding.algorithm,
          })
        : JSON.stringify({
            kind: "violation",
            site,
            api: finding.type,
            detail: finding.algorithm,
          });
    case "weak-key-size":
    case "weak-tls":
      return JSON.stringify({
        kind: "violation",
        site,
        api: finding.type,
        detail: finding.detail,
      });
    case "unsigned-jose":
      return JSON.stringify({
        kind: "violation",
        site,
        api: finding.type,
        detail: 'alg "none"',
      });
    default:
      finding satisfies never;
      return panic("Unexpected crypto finding");
  }
};

const ownedKinds = (owner: CryptoOwner): readonly OwnedSiteKind[] =>
  owner.sites;

const isAdmitted = (
  finding: Finding,
  owner: CryptoOwner | undefined,
): boolean => {
  if (isOwnedFinding(finding)) {
    return (
      owner !== undefined &&
      reasonAdmits(owner.reason, finding.type) &&
      ownedKinds(owner).some((kind) => kind === finding.type)
    );
  }
  switch (finding.type) {
    case "weak-digest":
    case "weak-cipher":
      return (
        owner?.weakAlgorithms.some(
          (algorithm) => algorithm === finding.algorithm,
        ) === true
      );
    case "weak-key-size":
    case "weak-tls":
    case "unsigned-jose":
      return false;
    default:
      finding satisfies never;
      return panic("Unexpected crypto finding");
  }
};

// ── Checks ─────────────────────────────────────────────────────────────────

type DigestCheck = {
  checker: Checker;
  node: AstNode;
  api: string;
  names: StringResolution;
};

// Reports every weak digest a known candidate names, and fails closed when a
// candidate is unknown.
const checkDigestNames = ({ checker, node, api, names }: DigestCheck) => {
  for (const algorithm of new Set(
    names.values.map(weakDigest).filter((name) => name !== null),
  )) {
    checker.record({ type: "weak-digest", node, algorithm });
  }
  if (!names.complete) {
    checker.record({ type: "unresolved-digest", node, api });
  }
};

type CallCheck = {
  checker: Checker;
  node: AstNode;
  method: string;
  args: readonly unknown[];
};

// The minimum length of a newly generated secret key, in bits.
const MINIMUM_SECRET_KEY_BITS = 256;

const secretKeyDetail = (family: string, bits: number) =>
  family === "aes"
    ? `New AES keys need 256 bits (CNSA 2.0); this generates a ${String(bits)}-bit key.`
    : `New HMAC keys need at least 256 bits; this generates a ${String(bits)}-bit key.`;

// node:crypto `generateKey(type, { length })` and its sync form.
const checkNodeSecretKey = ({ checker, node, method, args }: CallCheck) => {
  const { context, record } = checker;
  const types = stringsOf(context, args.at(0));
  const options = resolve(context, args.at(1));
  let known = types.complete && options.complete;
  for (const type of new Set(
    types.values.map((value) => value.toLowerCase()),
  )) {
    if (type !== "aes" && type !== "hmac") {
      known = false;
      continue;
    }
    for (const option of options.nodes) {
      const lengths = staticNumbers(propertyValues(context, option, "length"));
      known &&= lengths.complete && lengths.values.length > 0;
      const bits = smallest(lengths.values);
      if (bits !== null && bits < MINIMUM_SECRET_KEY_BITS) {
        record({
          type: "weak-key-size",
          node,
          detail: secretKeyDetail(type, bits),
        });
      }
    }
  }
  if (!known) {
    record({ type: "unresolved-cipher", node, api: `node:crypto.${method}` });
  }
};

const checkNodeCipher = (check: CallCheck) => {
  const { checker, node, method, args } = check;
  if (method === "generateKey" || method === "generateKeySync") {
    checkNodeSecretKey(check);
    return;
  }
  if (method === "createCipher" || method === "createDecipher") {
    checker.record({ type: "weak-cipher", node, algorithm: method });
  }
  if (method !== "createCipheriv" && method !== "createDecipheriv") {
    return;
  }
  const names = stringsOf(checker.context, args.at(0));
  for (const name of new Set(names.values)) {
    if (!APPROVED_NODE_CIPHERS.has(name.toLowerCase())) {
      checker.record({
        type: "weak-cipher",
        node,
        algorithm: nodeCipherLabel(name),
      });
    }
  }
  if (!names.complete) {
    checker.record({
      type: "unresolved-cipher",
      node,
      api: `node:crypto.${method}`,
    });
  }
};

// `publicEncrypt` and `privateDecrypt` pad with OAEP over SHA-1 unless the
// key object names another `oaepHash`.
const checkOaepHash = ({ checker, node, method, args }: CallCheck) => {
  if (method !== "publicEncrypt" && method !== "privateDecrypt") {
    return;
  }
  const { context } = checker;
  const keys = resolve(context, args.at(0));
  const names: string[] = [];
  let complete = keys.complete;
  for (const key of keys.nodes) {
    if (key.type !== "ObjectExpression") {
      names.push("sha1");
      continue;
    }
    const read = readProperty(context, key, "oaepHash");
    if (read.possiblyAbsent) {
      names.push("sha1");
    }
    if (read.absent) {
      continue;
    }
    const strings = stringsFrom(context, read);
    for (const item of strings.values) {
      names.push(item);
    }
    complete &&= strings.complete;
  }
  checkDigestNames({
    checker,
    node,
    api: `node:crypto.${method}`,
    names: { values: names, complete },
  });
};

// Whether a node:crypto public-key call works on post-quantum keys only.
const isPostQuantumNodeCall = ({ checker, method, args }: CallCheck) => {
  switch (method) {
    case "generateKeyPair":
    case "generateKeyPairSync":
      return isPostQuantumKeyType(checker.context, args.at(0));
    case "sign":
    case "verify":
      return isPostQuantumKey(checker.context, args.at(2));
    case "encapsulate":
    case "decapsulate":
      return isPostQuantumKey(checker.context, args.at(0));
    default:
      return false;
  }
};

const checkNode = (check: CallCheck) => {
  const { checker, node, method, args } = check;
  const digestArgument = NODE_DIGEST_ARGUMENT.get(method);
  if (digestArgument !== undefined) {
    checkDigestNames({
      checker,
      node,
      api: `node:crypto.${method}`,
      names: stringsOf(checker.context, args.at(digestArgument)),
    });
  }
  checkNodeCipher(check);
  checkOaepHash(check);
  if (NODE_PUBLIC_KEY_CALLS.has(method) && !isPostQuantumNodeCall(check)) {
    checker.record({
      type: "public-key",
      node,
      api: `node:crypto.${method}`,
      algorithm:
        method === "generateKeyPair" || method === "generateKeyPairSync"
          ? nodeKeyPairAlgorithm(checker.context, args)
          : (staticStrings(checker.context, args.at(0))?.join("|") ?? null),
    });
  }
};

// The weak ciphers and short new AES keys a WebCrypto or pkijs algorithm
// argument names.
const checkCipherAlgorithm = (
  checker: Checker,
  node: AstNode,
  value: unknown,
  generates: boolean,
) => {
  const { context, record } = checker;
  const algorithms = resolve(context, value);
  for (const name of algorithmNamesFrom(context, algorithms).values) {
    const weak = WEAK_WEB_CIPHERS.get(normalize(name));
    if (weak !== undefined) {
      record({ type: "weak-cipher", node, algorithm: weak });
    }
  }
  if (!generates) {
    return;
  }
  for (const object of algorithms.nodes) {
    if (object.type !== "ObjectExpression") {
      continue;
    }
    const names = stringsFrom(context, propertyValues(context, object, "name"));
    const bits = smallest(
      staticNumbers(propertyValues(context, object, "length")).values,
    );
    if (bits === null || bits >= MINIMUM_SECRET_KEY_BITS) {
      continue;
    }
    for (const family of new Set(
      names.values.map((item) => {
        const normalized = normalize(item);
        if (normalized.startsWith("aes")) {
          return "aes";
        }
        return normalized === "hmac" ? "hmac" : null;
      }),
    )) {
      if (family !== null) {
        record({
          type: "weak-key-size",
          node,
          detail: secretKeyDetail(family, bits),
        });
      }
    }
  }
};

// The `hash` member of a WebCrypto algorithm object, checked once per object.
const checkAlgorithmHash = (
  checker: Checker,
  node: AstNode,
  object: AstNode,
) => {
  if (checker.hashChecked.has(object)) {
    return;
  }
  const hash = readProperty(checker.context, object, "hash");
  if (hash.absent) {
    return;
  }
  checker.hashChecked.add(object);
  // Reported at the `hash` property when the object literal spells it.
  const property = Array.isArray(object.properties)
    ? object.properties.findLast(
        (candidate) =>
          isAstNode(candidate) &&
          candidate.type === "Property" &&
          candidate.computed !== true &&
          getPropertyName(candidate.key) === "hash",
      )
    : undefined;
  const names = algorithmNamesFrom(checker.context, hash);
  checkDigestNames({
    checker,
    node: isAstNode(property) ? property : node,
    api: "WebCrypto hash",
    // Weak names a member check already reported are not reported twice.
    names: checker.hashWeakChecked.has(object)
      ? {
          values: names.values.filter((item) => weakDigest(item) === null),
          complete: names.complete,
        }
      : names,
  });
};

const checkSubtle = (check: CallCheck) => {
  const { checker, node, method, args } = check;
  const { context, record } = checker;
  if (method === "digest") {
    checkDigestNames({
      checker,
      node,
      api: "crypto.subtle.digest",
      names: algorithmNamesOf(context, args.at(0)),
    });
  }
  if (PKIJS_ENGINE_PUBLIC_KEY_CALLS.has(method)) {
    record({
      type: "public-key",
      node,
      api: `pkijs.CryptoEngine.${method}`,
      algorithm: null,
    });
    return;
  }
  for (const index of SUBTLE_CIPHER_ARGUMENTS.get(method) ?? []) {
    checkCipherAlgorithm(
      checker,
      node,
      args.at(index),
      method === "generateKey" || method === "deriveKey",
    );
  }
  const indexes = SUBTLE_PUBLIC_KEY_ARGUMENTS.get(method);
  if (indexes === undefined) {
    return;
  }
  const api = `crypto.subtle.${method}`;
  const names: string[] = [];
  let complete = true;
  for (const index of indexes) {
    const algorithms = resolve(context, args.at(index));
    for (const object of algorithms.nodes) {
      if (object.type === "ObjectExpression") {
        checkAlgorithmHash(checker, node, object);
      }
    }
    const resolved = algorithmNamesFrom(context, algorithms);
    for (const item of resolved.values) {
      names.push(item);
    }
    complete &&= resolved.complete;
  }
  const confined = [...new Set(names)].filter(
    (name) => !isAllowedWebAlgorithm(name),
  );
  if (!complete || confined.length > 0) {
    record({
      type: "public-key",
      node,
      api,
      algorithm: confined.length > 0 ? confined.join("|") : null,
    });
  }
};

const checkJoseCiphers = (
  checker: Checker,
  node: AstNode,
  names: readonly string[],
) => {
  for (const name of new Set(names)) {
    const weakness = joseCipherWeakness(name);
    if (weakness !== null) {
      checker.record({ type: "weak-cipher", node, algorithm: weakness });
    }
  }
};

const checkJose = ({ checker, node, method }: CallCheck) => {
  if (!JOSE_PUBLIC_KEY_CALLS.has(method)) {
    return;
  }
  const { algorithms, encryption } = joseAlgorithms(
    checker.context,
    method,
    node,
  );
  checkJoseCiphers(checker, node, encryption);
  if (
    algorithms !== null &&
    algorithms.length > 0 &&
    algorithms.every(isSymmetricOrPostQuantumJose)
  ) {
    return;
  }
  checker.record({
    type: "public-key",
    node,
    api: `jose.${method}`,
    algorithm: algorithms === null ? null : algorithms.join("|"),
  });
};

const checkBun = ({ checker, node, method, args }: CallCheck) => {
  if (method === "CryptoHasher" || method === "CryptoHasher.hash") {
    checkDigestNames({
      checker,
      node,
      api: `Bun.${method}`,
      names: stringsOf(checker.context, args.at(0)),
    });
  }
  const weak = /^(SHA1|MD5|MD4)(?:\.hash)?$/u.exec(method)?.[1];
  if (weak !== undefined) {
    checkDigestNames({
      checker,
      node,
      api: `Bun.${method}`,
      names: { values: [weak], complete: true },
    });
  }
};

const checkExpo = ({ checker, node, method, args }: CallCheck) => {
  const index = EXPO_DIGEST_ARGUMENT.get(method);
  if (index !== undefined) {
    checkDigestNames({
      checker,
      node,
      api: `expo-crypto.${method}`,
      names: stringsOf(checker.context, args.at(index)),
    });
  }
};

// Instance methods the callee path cannot reach: a node:crypto
// X509Certificate the receiver resolves to, or any pkijs sign, verify,
// encrypt or decrypt call in a file that imports pkijs.
const checkReceiverCall = (
  checker: Checker,
  call: AstNode,
  args: readonly unknown[],
) => {
  const callee = unwrapExpression(call.callee);
  if (call.type !== "CallExpression" || callee?.type !== "MemberExpression") {
    return;
  }
  const method = memberPropertyName(callee);
  if (method === null) {
    return;
  }
  if (
    X509_PUBLIC_KEY_METHODS.has(method) &&
    resolve(checker.context, callee.object).nodes.some(
      (receiver) =>
        receiver.type === "NewExpression" &&
        cryptoPath(checker.context, receiver.callee) === "node.X509Certificate",
    )
  ) {
    checker.record({
      type: "public-key",
      node: call,
      api: `node:crypto.X509Certificate#${method}`,
      algorithm: null,
    });
    return;
  }
  if (checker.importsPkijs() && PKIJS_PUBLIC_KEY_METHODS.has(method)) {
    if (method === "encrypt") {
      checkCipherAlgorithm(checker, call, args.at(0), true);
    }
    checker.record({
      type: "public-key",
      node: call,
      api: `pkijs#${method}`,
      algorithm: null,
    });
  }
};

// The function a call invokes and the arguments it receives, seen through
// `f.call(thisArg, ...args)` and `f.apply(thisArg, [...args])`.
type Invocation = { path: string | null; args: readonly unknown[] | null };

const invocation = (
  checker: Checker,
  call: AstNode,
  args: readonly unknown[],
): Invocation => {
  const callee = unwrapExpression(call.callee);
  const via =
    callee?.type === "MemberExpression" ? memberPropertyName(callee) : null;
  if (
    callee?.type === "MemberExpression" &&
    (via === "call" || via === "apply")
  ) {
    const target = cryptoPath(checker.context, callee.object);
    if (target !== null && isCoveredApi(target)) {
      if (via === "call") {
        return { path: target, args: args.slice(1) };
      }
      const list = unwrapExpression(args.at(1));
      return {
        path: target,
        args:
          list?.type === "ArrayExpression" && Array.isArray(list.elements)
            ? list.elements
            : null,
      };
    }
  }
  return { path: cryptoPath(checker.context, call.callee), args };
};

const apiLabel = (path: string): string => {
  const { root, member } = splitApiPath(path);
  switch (root) {
    case "node":
      return `node:crypto.${member}`;
    case "web":
      return member === "" ? "crypto" : `crypto.${member}`;
    case "expo":
      return `expo-crypto.${member}`;
    default:
      return path;
  }
};

const checkCall = (
  checker: Checker,
  call: ESTree.CallExpression | ESTree.NewExpression,
) => {
  if (!isAstNode(call) || !Array.isArray(call.arguments)) {
    return;
  }
  const { path, args } = invocation(checker, call, call.arguments);
  if (path === null) {
    checkReceiverCall(checker, call, call.arguments);
    return;
  }
  if (args === null) {
    checker.record({
      type: "indirect-use",
      node: call,
      api: `${apiLabel(path)}.apply`,
    });
    return;
  }
  const { root, member } = splitApiPath(path);
  const check = { checker, node: call, method: member, args };
  if (root === "node") {
    checkNode(check);
  } else if (root === "web" && member.startsWith("subtle.")) {
    checkSubtle({ ...check, method: member.slice("subtle.".length) });
  } else if (root === "jose") {
    checkJose(check);
  } else if (
    root === "mailauth" &&
    (member === "" || MAILAUTH_PUBLIC_KEY_CALLS.has(member))
  ) {
    checker.record({
      type: "public-key",
      node: call,
      api: member === "" ? "mailauth" : `mailauth.${member}`,
      algorithm: null,
    });
  } else if (root === "samlify" && SAMLIFY_PUBLIC_KEY_CALLS.has(member)) {
    checker.record({
      type: "public-key",
      node: call,
      api: `samlify.${member}`,
      algorithm: null,
    });
  } else if (root === "Bun") {
    checkBun(check);
  } else if (root === "expo") {
    checkExpo(check);
  }
};

// ── Indirect uses ──────────────────────────────────────────────────────────

// Whether the rule follows a declarator's binding to its calls: a name
// declared once and never reassigned, or a destructuring pattern.
const isFollowedBinding = (context: ScopeContext, id: unknown) => {
  if (!isIdentifierReference(id)) {
    return false;
  }
  const variable = resolveVariable(context, id);
  return variable?.defs.length === 1 && isSingleAssignment(variable);
};

const isFollowedDeclarator = (context: ScopeContext, declarator: AstNode) =>
  isFollowedBinding(context, declarator.id);

// The declarator that destructures a value, when the value is its initializer.
const destructuringDeclarator = (node: AstNode): AstNode | null => {
  let child: AstNode = node;
  let parent: unknown = node.parent;
  while (isAstNode(parent) && TRANSPARENT_WRAPPERS.has(parent.type)) {
    child = parent;
    parent = parent.parent;
  }
  return isAstNode(parent) &&
    parent.type === "VariableDeclarator" &&
    parent.init === child &&
    isAstNode(parent.id) &&
    (parent.id.type === "ObjectPattern" || parent.id.type === "ArrayPattern")
    ? parent
    : null;
};

// Whether a path reaches something the rule covers.
const reachesCovered = (path: string) =>
  isCoveredApi(path) || NAMESPACE_PATHS.has(path);

// `const { createHash } = nodeCrypto`: the rule follows a top-level property
// bound once to a name in this module. A binding that is reassigned,
// exported, nested, a rest element or an array element hands what it holds
// somewhere the rule cannot follow, and is reported when that can be covered.
// A nested pattern is checked member by member, so `{ webcrypto: { randomUUID
// } }` stays clean.
const checkDestructuring = (
  checker: Checker,
  pattern: unknown,
  base: string,
  followed: boolean,
) => {
  const { context, record } = checker;
  if (!isAstNode(pattern)) {
    return;
  }
  // A covered function's own members (`call`, `bind`) reach it too.
  if (
    isCoveredApi(base) ||
    pattern.type !== "ObjectPattern" ||
    !Array.isArray(pattern.properties)
  ) {
    if (reachesCovered(base)) {
      record({ type: "indirect-use", node: pattern, api: apiLabel(base) });
    }
    return;
  }
  for (const property of pattern.properties) {
    if (!isAstNode(property)) {
      continue;
    }
    if (property.type !== "Property") {
      // `...rest` holds every member the base has.
      if (NAMESPACE_PATHS.has(base)) {
        record({ type: "indirect-use", node: property, api: apiLabel(base) });
      }
      continue;
    }
    const key =
      property.computed === true && !isStringLiteral(property.key)
        ? null
        : getPropertyName(property.key);
    const path = key === null ? null : joinPath(base, key);
    if (path === null ? !NAMESPACE_PATHS.has(base) : !reachesCovered(path)) {
      continue;
    }
    const value = isAstNode(property.value) ? property.value : null;
    const binding =
      value?.type === "AssignmentPattern" ? value.left : (value ?? null);
    if (
      path !== null &&
      isAstNode(binding) &&
      (binding.type === "ObjectPattern" || binding.type === "ArrayPattern")
    ) {
      checkDestructuring(checker, binding, path, false);
      continue;
    }
    if (path === null || !followed || !isFollowedBinding(context, binding)) {
      record({
        type: "indirect-use",
        node: property,
        api: path === null ? `${apiLabel(base)}[…]` : apiLabel(path),
      });
    }
  }
};

const isExportedDeclarator = (declarator: AstNode) => {
  const declaration = declarator.parent;
  return (
    isAstNode(declaration) &&
    isAstNode(declaration.parent) &&
    declaration.parent.type === "ExportNamedDeclaration"
  );
};

// Whether an expression hands its value somewhere the rule cannot follow:
// an argument, an element, a property value, a return or export, an
// assignment, or a branch of a conditional.
const escapes = (context: ScopeContext, node: AstNode): boolean => {
  let child: AstNode = node;
  let parent: unknown = node.parent;
  while (isAstNode(parent) && TRANSPARENT_WRAPPERS.has(parent.type)) {
    child = parent;
    parent = parent.parent;
  }
  if (!isAstNode(parent)) {
    return false;
  }
  switch (parent.type) {
    case "CallExpression":
      // `promisify(f)` is followed where it is called.
      return parent.callee !== child && !isPromisify(context, parent.callee);
    case "NewExpression":
      return parent.callee !== child;
    case "ExportSpecifier":
      // A re-export names the source module, checked on its own.
      return (
        isAstNode(parent.parent) &&
        parent.parent.type === "ExportNamedDeclaration" &&
        parent.parent.source === null
      );
    case "ArrayExpression":
    case "SpreadElement":
    case "ReturnStatement":
    case "ExportDefaultDeclaration":
    case "LogicalExpression":
    case "AwaitExpression":
    case "YieldExpression":
      return true;
    case "ConditionalExpression":
      return parent.test !== child;
    case "Property":
      return (
        parent.value === child &&
        isAstNode(parent.parent) &&
        parent.parent.type === "ObjectExpression"
      );
    case "AssignmentExpression":
      return parent.right === child;
    case "ArrowFunctionExpression":
      return parent.body === child;
    case "VariableDeclarator":
      return (
        parent.init === child &&
        (isExportedDeclarator(parent) || !isFollowedDeclarator(context, parent))
      );
    default:
      return false;
  }
};

// `const { createHash } = await import("node:crypto")` and
// `({ createHash: h } = nodeCrypto)`: the pattern is checked once, at its
// declarator or assignment, whatever expression supplies the value.
const checkPatternSource = (
  checker: Checker,
  pattern: unknown,
  source: unknown,
  followed: boolean,
) => {
  if (
    !isAstNode(pattern) ||
    (pattern.type !== "ObjectPattern" && pattern.type !== "ArrayPattern")
  ) {
    return;
  }
  const base = cryptoPath(checker.context, source);
  if (base !== null) {
    checkDestructuring(checker, pattern, base, followed);
  }
};

const checkReference = (checker: Checker, node: AstNode) => {
  // A destructured value is checked by checkPatternSource.
  if (destructuringDeclarator(node) !== null) {
    return;
  }
  if (!escapes(checker.context, node)) {
    return;
  }
  const path = cryptoPath(checker.context, node);
  if (path !== null && isCoveredApi(path)) {
    checker.record({ type: "indirect-use", node, api: apiLabel(path) });
  }
};

const checkMember = (checker: Checker, node: AstNode) => {
  const key = memberPropertyName(node);
  if (key === null) {
    // `nodeCrypto[method](...)`: any covered function may be behind it,
    // unless the key resolves only to names that reach nothing covered.
    const base = cryptoPath(checker.context, node.object);
    if (base === null || !NAMESPACE_PATHS.has(base)) {
      return;
    }
    const names = staticStrings(checker.context, node.property);
    if (
      names === null ||
      names.length === 0 ||
      names.some((name) => {
        const path = joinPath(base, name);
        return isCoveredApi(path) || NAMESPACE_PATHS.has(path);
      })
    ) {
      checker.record({
        type: "indirect-use",
        node,
        api: `${apiLabel(base)}[…]`,
      });
    }
    return;
  }
  if (key === "bind" || key === "call" || key === "apply") {
    const target = cryptoPath(checker.context, node.object);
    const isCallee =
      isAstNode(node.parent) &&
      node.parent.type === "CallExpression" &&
      unwrapExpression(node.parent.callee) === node;
    if (
      target !== null &&
      isCoveredApi(target) &&
      (key === "bind" || !isCallee)
    ) {
      checker.record({
        type: "indirect-use",
        node,
        api: `${apiLabel(target)}.${key}`,
      });
    }
    return;
  }
  checkReference(checker, node);
};

// `export { createHash } from "node:crypto"` and `export * from "jose"`.
const checkReexport = (checker: Checker, node: AstNode) => {
  const source = staticStringValue(node.source);
  if (source === null || moduleRoot(source) === null) {
    return;
  }
  if (node.type === "ExportAllDeclaration") {
    checker.record({ type: "indirect-use", node, api: `${source} *` });
    return;
  }
  for (const specifier of Array.isArray(node.specifiers)
    ? node.specifiers
    : []) {
    const local = isAstNode(specifier)
      ? getPropertyName(specifier.local)
      : null;
    const target =
      local === null ? null : importPath({ source, imported: local });
    if (target !== null && isCoveredApi(target)) {
      checker.record({
        type: "indirect-use",
        node: specifier,
        api: apiLabel(target),
      });
    }
  }
};

// ── Settings ───────────────────────────────────────────────────────────────

type SettingCheck = {
  checker: Checker;
  key: string;
  node: AstNode;
  value: unknown;
};

// TLS settings, written as an object property or assigned to a member.
const checkTlsSetting = ({ checker, key, node, value }: SettingCheck) => {
  const { context, record } = checker;
  const test = isTestSource(repoRelativeFilename(context));
  switch (key) {
    case "rejectUnauthorized": {
      if (test) {
        return;
      }
      const values = resolve(context, value);
      if (values.nodes.some(isFalsyLiteral)) {
        record({
          type: "weak-tls",
          node,
          detail:
            "`rejectUnauthorized: false` disables TLS certificate verification.",
        });
      } else if (
        !values.complete ||
        values.nodes.length === 0 ||
        !values.nodes.every(isTrueLiteral)
      ) {
        record({
          type: "tls-override",
          node,
          api: "rejectUnauthorized",
          detail:
            "`rejectUnauthorized` must be the literal `true`; a value that can turn certificate verification off belongs to an owner claiming `tls-override` in scripts/crypto-algorithm-owners.ts.",
        });
      }
      return;
    }
    case "checkServerIdentity":
      if (!test) {
        record({
          type: "tls-override",
          node,
          api: "checkServerIdentity",
          detail:
            "`checkServerIdentity` replaces the TLS hostname check; drop it, or register the file with `tls-override` in scripts/crypto-algorithm-owners.ts when it pins a certificate.",
        });
      }
      return;
    case "NODE_TLS_REJECT_UNAUTHORIZED":
      record({
        type: "weak-tls",
        node,
        detail:
          "`NODE_TLS_REJECT_UNAUTHORIZED` turns certificate verification off for the whole process; trust the certificate through `ca` instead.",
      });
      return;
    case "minVersion":
      if (
        stringsOf(context, value).values.some((version) =>
          /^(?:TLSv1(?:\.1)?|SSLv[23])$/u.test(version),
        )
      ) {
        record({
          type: "weak-tls",
          node,
          detail: "TLS `minVersion` must be TLSv1.2 or later.",
        });
      }
      return;
    case "secureProtocol":
      record({
        type: "weak-tls",
        node,
        detail:
          "`secureProtocol` pins a protocol method; set `minVersion` instead.",
      });
      return;
    default:
  }
};

const isNone = (name: string) => name.toLowerCase() === "none";

// Settings keys whose literal names a signature or digest algorithm
// (samlify, XML-DSig and CMS options).
const ALGORITHM_SETTINGS: ReadonlySet<string> = new Set([
  "signatureAlgorithm",
  "digestAlgorithm",
  "requestSignatureAlgorithm",
]);

// A `hash` member of a WebCrypto algorithm object outside a call the rule
// checks: one whose `name` is a hashed WebCrypto algorithm is checked in
// full. One whose `name` may come from a spread the rule cannot resolve is
// checked for a weak literal only; it fails closed where a crypto call
// receives it. A `name` that is some other value marks a record that happens
// to carry a `hash`.
const checkHashMember = (checker: Checker, node: AstNode, object: AstNode) => {
  if (checker.hashChecked.has(object)) {
    return;
  }
  const { context } = checker;
  const name = readProperty(context, object, "name");
  const hashed = stringsFrom(context, name).values.some((item) =>
    WEB_HASHED_ALGORITHMS.has(normalize(item)),
  );
  const named =
    Array.isArray(object.properties) &&
    object.properties.some(
      (property) =>
        isAstNode(property) &&
        property.type === "Property" &&
        getPropertyName(property.key) === "name",
    );
  if (
    (!hashed && (name.complete || named)) ||
    checker.hashWeakChecked.has(object)
  ) {
    return;
  }
  // The hash in effect, after any later spread.
  const hashes = algorithmNamesFrom(
    context,
    presentValues(readProperty(context, object, "hash")),
  );
  if (hashed) {
    checker.hashChecked.add(object);
  } else {
    checker.hashWeakChecked.add(object);
  }
  checkDigestNames({
    checker,
    node,
    api: "WebCrypto hash",
    names: hashed ? hashes : { values: hashes.values, complete: true },
  });
};

const checkProperty = (checker: Checker, property: unknown) => {
  if (
    !isAstNode(property) ||
    !isAstNode(property.parent) ||
    property.parent.type !== "ObjectExpression"
  ) {
    return;
  }
  const node: AstNode = property;
  const named = getPropertyName(node.key);
  const keys =
    node.computed === true
      ? stringsOf(checker.context, node.key)
      : { values: named === null ? [] : [named], complete: true };
  for (const key of new Set(keys.values)) {
    checkPropertyKey(checker, node, key, property.parent);
  }
  if (!keys.complete && isTlsOptions(property.parent)) {
    checker.record({
      type: "tls-override",
      node,
      api: "computed TLS setting",
      detail:
        "A TLS options object sets a key the rule cannot resolve, which may turn certificate or hostname verification off; spell the key, or register the file with `tls-override` in scripts/crypto-algorithm-owners.ts.",
    });
  }
};

// Keys that mark an object literal as TLS options.
const TLS_OPTION_KEYS: ReadonlySet<string> = new Set([
  "ca",
  "checkServerIdentity",
  "ciphers",
  "maxVersion",
  "minVersion",
  "rejectUnauthorized",
  "secureContext",
  "secureProtocol",
  "servername",
]);

const isTlsOptions = (object: AstNode) =>
  Array.isArray(object.properties) &&
  object.properties.some(
    (property) =>
      isAstNode(property) &&
      property.type === "Property" &&
      property.computed !== true &&
      TLS_OPTION_KEYS.has(getPropertyName(property.key) ?? ""),
  );

const checkPropertyKey = (
  checker: Checker,
  node: AstNode,
  key: string,
  object: AstNode,
) => {
  const { context, record } = checker;
  checkTlsSetting({ checker, key, node, value: node.value });
  if (ALGORITHM_SETTINGS.has(key)) {
    for (const algorithm of new Set(
      stringsOf(context, node.value).values.map(weakDigest),
    )) {
      if (algorithm !== null) {
        record({ type: "weak-digest", node, algorithm });
      }
    }
    return;
  }
  switch (key) {
    case "modulusLength": {
      const bits = smallest(staticNumbers(resolve(context, node.value)).values);
      if (
        bits !== null &&
        bits < 3072 &&
        !isTestSource(repoRelativeFilename(context))
      ) {
        record({
          type: "weak-key-size",
          node,
          detail: "RSA keys need a modulusLength of at least 3072 bits.",
        });
      }
      return;
    }
    case "alg":
      if (stringsOf(context, node.value).values.some(isNone)) {
        record({ type: "unsigned-jose", node });
      }
      return;
    case "algorithms":
      if (arrayStringsOf(context, node.value).values.some(isNone)) {
        record({ type: "unsigned-jose", node });
      }
      return;
    case "hash":
      checkHashMember(checker, node, object);
      return;
    default:
  }
};

const checkAssignment = (checker: Checker, node: AstNode) => {
  const left = unwrapExpression(node.left);
  const key =
    left?.type === "MemberExpression" ? memberPropertyName(left) : null;
  if (key !== null) {
    checkTlsSetting({ checker, key, node, value: node.right });
  }
};

// ── Messages ───────────────────────────────────────────────────────────────

// One report per finding: a shorthand property visits its name twice, and
// a hash object can be reached from its literal and from a call.
const findingKey = (finding: Finding): string => {
  const { type, node } = finding;
  const detail =
    "api" in finding
      ? finding.api
      : "algorithm" in finding
        ? finding.algorithm
        : "detail" in finding
          ? finding.detail
          : "";
  return `${type}:${String(node.range[0])}:${String(node.range[1])}:${detail}`;
};

type FindingMessage = { messageId: string; data?: Record<string, string> };

const findingMessage = (finding: Finding): FindingMessage => {
  switch (finding.type) {
    case "public-key":
      return { messageId: "publicKey", data: { api: finding.api } };
    case "weak-digest":
      return {
        messageId: "weakDigest",
        data: { algorithm: finding.algorithm },
      };
    case "weak-cipher":
      return {
        messageId: "weakCipher",
        data: { algorithm: finding.algorithm },
      };
    case "unresolved-digest":
      return { messageId: "unresolvedDigest", data: { api: finding.api } };
    case "unresolved-cipher":
      return { messageId: "unresolvedCipher", data: { api: finding.api } };
    case "indirect-use":
      return { messageId: "indirectUse", data: { api: finding.api } };
    case "tls-override":
    case "weak-key-size":
    case "weak-tls":
      return { messageId: "detail", data: { detail: finding.detail } };
    case "unsigned-jose":
      return { messageId: "unsignedJose" };
    default:
      finding satisfies never;
      return panic("Unexpected crypto finding");
  }
};

const isCryptoOwner = (value: unknown): value is CryptoOwner =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "reason") === "string" &&
  typeof Reflect.get(value, "counterpart") === "string" &&
  Array.isArray(Reflect.get(value, "sites")) &&
  Array.isArray(Reflect.get(value, "weakAlgorithms"));

const ownersOption = (options: unknown): Owners | null => {
  const owners =
    typeof options === "object" && options !== null
      ? Reflect.get(options, "owners")
      : undefined;
  if (typeof owners !== "object" || owners === null) {
    return null;
  }
  const entries: [string, CryptoOwner][] = [];
  for (const [file, owner] of Object.entries(owners)) {
    if (!isCryptoOwner(owner)) {
      panic(`crypto-algorithm-policy: invalid owner for ${file}`);
    }
    entries.push([file, owner]);
  }
  return new Map(entries);
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: {
              census: { type: "boolean" },
              owners: { type: "object" },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          publicKey:
            "`{{api}}` is quantum-vulnerable public-key cryptography; register this file in scripts/crypto-algorithm-owners.ts with a reason, counterpart and `public-key` site.",
          weakDigest:
            "{{algorithm}} is not an approved digest; use SHA-256 or stronger. A counterpart that dictates it needs `weakAlgorithms` in scripts/crypto-algorithm-owners.ts.",
          weakCipher:
            "Use AES-256-GCM or ChaCha20-Poly1305 for symmetric encryption, not {{algorithm}}. A counterpart that dictates AES-CBC or AES-CTR needs `weakAlgorithms` in scripts/crypto-algorithm-owners.ts.",
          detail: "{{detail}}",
          unresolvedDigest:
            "The rule cannot resolve the digest `{{api}}` receives; pass a string literal, a same-file `const` or an `export const` string literal of a relative import, or register the file with an `unresolved-digest` site in scripts/crypto-algorithm-owners.ts.",
          unresolvedCipher:
            "The rule cannot resolve the cipher or key `{{api}}` receives; pass a string literal or a `const` it can read, or register the file with an `unresolved-cipher` site in scripts/crypto-algorithm-owners.ts.",
          indirectUse:
            "`{{api}}` is used where the rule cannot check its algorithm (passed as a value, exported, bound or reached through a computed member); call it directly with a literal algorithm, or register the file with an `indirect-use` site in scripts/crypto-algorithm-owners.ts.",
          unsignedJose:
            'JOSE `alg: "none"` disables signature verification; name a signing algorithm.',
          inventory: "crypto-inventory {{entry}}",
        },
      },
      createOnce(context) {
        let census = false;
        let owners: Owners = REGISTERED_OWNERS;
        let filename = "";
        let reported = new Set<string>();
        const record = (finding: Finding) => {
          if (
            isOwnedFinding(finding) &&
            TEST_EXEMPT_KINDS.has(finding.type) &&
            isTestSource(filename)
          ) {
            return;
          }
          const key = findingKey(finding);
          if (reported.has(key)) {
            return;
          }
          reported.add(key);
          if (census) {
            context.report({
              node: finding.node,
              messageId: "inventory",
              data: { entry: censusEntry(finding) },
            });
            return;
          }
          if (
            !isAdmitted(finding, owners.get(filename)) &&
            guardEnforcesLine({
              guard: RULE_NAME,
              file: filenameForContext(context),
              line: context.sourceCode.getLocFromIndex(finding.node.range[0])
                .line,
            })
          ) {
            context.report({ node: finding.node, ...findingMessage(finding) });
          }
        };
        let checker: Checker = {
          context,
          record,
          importsPkijs: () => false,
          hashChecked: new WeakSet(),
          hashWeakChecked: new WeakSet(),
        };
        return {
          before() {
            if (!CRYPTO_CANDIDATE_SOURCE.test(context.sourceCode.text)) {
              return false;
            }
            const options: unknown = context.options[0];
            census =
              typeof options === "object" &&
              options !== null &&
              Reflect.get(options, "census") === true;
            owners = ownersOption(options) ?? REGISTERED_OWNERS;
            filename = repoRelativeFilename(context);
            reported = new Set();
            const importsPkijs = PKIJS_IMPORT.test(context.sourceCode.text);
            checker = {
              context,
              record,
              importsPkijs: () => importsPkijs,
              hashChecked: new WeakSet(),
              hashWeakChecked: new WeakSet(),
            };
            return true;
          },
          CallExpression(node) {
            checkCall(checker, node);
          },
          NewExpression(node) {
            checkCall(checker, node);
          },
          Property(node) {
            checkProperty(checker, node);
          },
          AssignmentExpression(node) {
            if (isAstNode(node)) {
              checkAssignment(checker, node);
              checkPatternSource(checker, node.left, node.right, false);
            }
          },
          VariableDeclarator(node) {
            if (isAstNode(node)) {
              checkPatternSource(
                checker,
                node.id,
                node.init,
                !isExportedDeclarator(node),
              );
            }
          },
          MemberExpression(node) {
            if (isAstNode(node)) {
              checkMember(checker, node);
            }
          },
          Identifier(node) {
            if (isAstNode(node) && isIdentifierReference(node)) {
              checkReference(checker, node);
            }
          },
          ExportNamedDeclaration(node) {
            if (isAstNode(node)) {
              checkReexport(checker, node);
            }
          },
          ExportAllDeclaration(node) {
            if (isAstNode(node)) {
              checkReexport(checker, node);
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
