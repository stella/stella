import {
  type CallExpression,
  type Expression,
  identifierKeyName,
  isKeyValueProperty,
  isObjectLiteralProperty,
  type Node,
  parentMap,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

const OWNER_READERS = new Set([
  "readPublisherTextPage",
  "readPublisherBytesPage",
  "validatePublisherPage",
  "readCheckedDocumentText",
  "readCheckedDocumentBytes",
]);

const RAW_READERS = new Set([
  "readBodyText",
  "readBodyBytes",
  "readCappedBytes",
  "readGatedResponseText",
  "readPageResponseText",
  "readPageResponseBytes",
  "readStreamBounded",
  "readPublisherText",
  "readPublisherBytes",
]);

type PublisherCall = {
  scope: string;
  functionScope: string;
  callee: string;
  start: number;
  end: number;
  directlyReturned: boolean;
  branches: readonly { condition: number; consequent: boolean }[];
};

export type SourceReader = {
  file: string;
  scope: string;
  callee: string;
  count?: number | undefined;
};

export type PublisherModule = {
  calls: readonly PublisherCall[];
  ownerScopes: readonly string[];
  ownerFunctions: readonly string[];
  ownerCalls: readonly PublisherCall[];
  rawReads: readonly PublisherCall[];
  emptyBodyExits: readonly {
    functionScope: string;
    start: number;
    bodyWasNull: boolean;
  }[];
};

const hasReturn = (root: Node): boolean => {
  let found = false;
  walk(root, (node) => {
    found ||= node.type === "ReturnStatement";
    return found ? "skip-children" : undefined;
  });
  return found;
};

/** TypeScript's function-like nodes as oxc writes them (a method's value). */
const isFunctionLike = (node: Node): boolean =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression" ||
  node.type === "TSDeclareFunction" ||
  node.type === "TSEmptyBodyFunctionExpression" ||
  node.type === "TSCallSignatureDeclaration" ||
  node.type === "TSConstructSignatureDeclaration" ||
  node.type === "TSIndexSignature" ||
  node.type === "TSMethodSignature" ||
  node.type === "TSFunctionType" ||
  node.type === "TSConstructorType";

const controlContext = (node: Node, parents: ReadonlyMap<Node, Node>) => {
  let directlyReturned = false;
  const branches: { condition: number; consequent: boolean }[] = [];
  for (
    let child = node, parent = parents.get(child);
    parent !== undefined && !isFunctionLike(parent);
    child = parent, parent = parents.get(child)
  ) {
    directlyReturned ||= parent.type === "ReturnStatement";
    if (parent.type === "IfStatement" && child !== parent.test) {
      branches.push({
        condition: parent.start,
        consequent: child === parent.consequent,
      });
    }
  }
  return { directlyReturned, branches };
};

const BODY_METHODS = new Set([
  "arrayBuffer",
  "blob",
  "bytes",
  "formData",
  "json",
  "text",
]);
const STREAM_METHODS = new Set(["getReader", "pipeThrough", "pipeTo", "tee"]);

const accessedMethod = (expression: Node) => {
  if (expression.type !== "MemberExpression") {
    return undefined;
  }
  if (!expression.computed) {
    const { property } = expression;
    return {
      name:
        property.type === "PrivateIdentifier"
          ? `#${property.name}`
          : property.name,
      receiver: expression.object,
    };
  }
  return expression.property.type === "Literal" &&
    typeof expression.property.value === "string"
    ? { name: expression.property.value, receiver: expression.object }
    : undefined;
};

/** A binding's own name (`a`, `a = 1`, `...a`); a destructured one has none. */
const bindingName = (binding: Node | undefined): string | undefined => {
  let target = binding;
  if (target?.type === "AssignmentPattern") {
    target = target.left;
  } else if (target?.type === "RestElement") {
    target = target.argument;
  }
  return target?.type === "Identifier" ? target.name : undefined;
};

const TRANSPARENT_WRAPPERS = new Set([
  "AwaitExpression",
  "ArrayExpression",
  "TSAsExpression",
  "ChainExpression",
]);

const isLocalArchiveEntry = (
  call: CallExpression,
  receiver: Expression,
  parents: ReadonlyMap<Node, Node>,
): boolean => {
  if (receiver.type !== "Identifier") {
    return false;
  }
  let parent = parents.get(call);
  while (parent !== undefined && TRANSPARENT_WRAPPERS.has(parent.type)) {
    parent = parents.get(parent);
  }
  const mapCall = parent === undefined ? undefined : parents.get(parent);
  if (
    parent?.type !== "ArrowFunctionExpression" ||
    mapCall?.type !== "CallExpression"
  ) {
    return false;
  }
  const map = accessedMethod(mapCall.callee);
  return (
    bindingName(parent.params[0]) === receiver.name &&
    map?.name === "map" &&
    map.receiver.type === "CallExpression" &&
    accessedMethod(map.receiver.callee)?.name === "entries"
  );
};

const isBodyConsumption = (
  method: string,
  receiver: Expression,
  call: CallExpression,
  parents: ReadonlyMap<Node, Node>,
): boolean => {
  if (method === "bytes" && isLocalArchiveEntry(call, receiver, parents)) {
    return false;
  }
  if (
    method === "arrayBuffer" &&
    receiver.type === "CallExpression" &&
    accessedMethod(receiver.callee)?.name === "slice"
  ) {
    // A Response has no slice method. This is a slice of a local dataset file.
    return false;
  }
  if (
    STREAM_METHODS.has(method) &&
    receiver.type === "CallExpression" &&
    receiver.callee.type === "MemberExpression" &&
    !receiver.callee.computed &&
    receiver.callee.object.type === "NewExpression" &&
    receiver.callee.object.callee.type === "Identifier" &&
    receiver.callee.object.callee.name === "Blob"
  ) {
    // The compressed bytes have already been captured at the transport edge.
    return false;
  }
  return BODY_METHODS.has(method) || STREAM_METHODS.has(method);
};

/** The name a declaration adds to the scope path, as TypeScript names them. */
const scopeName = (node: Node, parent: Node | undefined) => {
  switch (node.type) {
    case "VariableDeclarator": {
      return node.id.type === "Identifier"
        ? {
            name: node.id.name,
            isFunction:
              node.init?.type === "ArrowFunctionExpression" ||
              node.init?.type === "FunctionExpression",
          }
        : undefined;
    }
    case "FunctionDeclaration":
    case "TSDeclareFunction": {
      return node.id === null
        ? undefined
        : { name: node.id.name, isFunction: true };
    }
    case "MethodDefinition":
    case "TSAbstractMethodDefinition": {
      return node.kind === "method" &&
        !node.computed &&
        node.key.type === "Identifier"
        ? { name: node.key.name, isFunction: true }
        : undefined;
    }
    case "Property": {
      if (
        isObjectLiteralProperty(node, parent) &&
        node.method &&
        node.kind === "init"
      ) {
        const name = identifierKeyName(node);
        return name === undefined ? undefined : { name, isFunction: true };
      }
      const name = isKeyValueProperty(node, parent)
        ? identifierKeyName(node)
        : undefined;
      return name === undefined ? undefined : { name, isFunction: false };
    }
    default: {
      return undefined;
    }
  }
};

/** A named, syntactic call site, independent of source lines and formatting. */
export const inspectPublisherModule = (
  file: string,
  text: string,
): PublisherModule => {
  const { program } = parseSource(file, text);
  const parents = parentMap(program);
  const textOf = (node: Node) => text.slice(node.start, node.end);
  const readerNames = new Set(OWNER_READERS);
  const rawNames = new Set(RAW_READERS);
  const namespaces = new Set<string>();
  const calls: PublisherCall[] = [];
  const ownerScopes: string[] = [];
  const ownerFunctions = new Set<string>();
  const ownerCalls: PublisherCall[] = [];
  const rawReads: PublisherCall[] = [];
  const emptyBodyExits: {
    functionScope: string;
    start: number;
    bodyWasNull: boolean;
  }[] = [];

  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier") {
        const imported =
          specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : specifier.imported.value;
        if (OWNER_READERS.has(imported)) {
          readerNames.add(specifier.local.name);
        }
        if (RAW_READERS.has(imported)) {
          rawNames.add(specifier.local.name);
        }
      } else if (
        specifier.type === "ImportNamespaceSpecifier" &&
        statement.source.value.endsWith("/publisher-page")
      ) {
        namespaces.add(specifier.local.name);
      }
    }
  }

  const scopes = new Map<Node, { scope: string; functionScope: string }>();
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    const inherited = (parent === undefined
      ? undefined
      : scopes.get(parent)) ?? { scope: "", functionScope: "" };
    let { scope, functionScope } = inherited;
    const declared = scopeName(node, parent);
    if (declared !== undefined) {
      scope = scope === "" ? declared.name : `${scope}/${declared.name}`;
      if (declared.isFunction) {
        functionScope = scope;
      }
    }
    scopes.set(node, { scope, functionScope });
    if (node.type === "IfStatement") {
      const predicate = textOf(node.test);
      const bodyWasNull = /\bbody\s*===\s*null\b/u.test(predicate);
      const bodyWasEmpty = /\.(?:length|byteLength)\s*===\s*0\b/u.test(
        predicate,
      );
      if ((bodyWasNull || bodyWasEmpty) && hasReturn(node.consequent)) {
        emptyBodyExits.push({ functionScope, start: node.start, bodyWasNull });
      }
    }
    if (
      node.type === "ForOfStatement" &&
      node.await &&
      accessedMethod(node.right)?.name === "body"
    ) {
      rawReads.push({
        scope,
        functionScope,
        callee: textOf(node.right),
        start: node.start,
        end: node.end,
        ...controlContext(node, parents),
      });
    }
    // TypeScript parses `import(…)` as a call whose callee is `import`.
    if (node.type === "ImportExpression") {
      calls.push({
        scope,
        functionScope,
        callee: "import",
        start: node.start,
        end: node.end,
        ...controlContext(node, parents),
      });
    }
    if (node.type === "CallExpression") {
      const { callee: expression } = node;
      const callee = textOf(expression);
      const call = {
        scope,
        functionScope,
        callee,
        start: node.start,
        end: node.end,
        ...controlContext(node, parents),
      };
      calls.push(call);
      const method = accessedMethod(expression);
      if (
        rawNames.has(callee) ||
        (method !== undefined &&
          (RAW_READERS.has(method.name) ||
            isBodyConsumption(method.name, method.receiver, node, parents)))
      ) {
        rawReads.push(call);
      }
      if (
        readerNames.has(callee) ||
        (expression.type === "MemberExpression" &&
          !expression.computed &&
          namespaces.has(textOf(expression.object)) &&
          OWNER_READERS.has(expression.property.name))
      ) {
        ownerScopes.push(scope);
        ownerFunctions.add(functionScope);
        ownerCalls.push(call);
      }
    }
  });
  return {
    calls,
    ownerScopes: ownerScopes.toSorted(),
    ownerFunctions: [...ownerFunctions],
    ownerCalls,
    rawReads,
    emptyBodyExits,
  };
};

const areSiblingBranches = (a: PublisherCall, b: PublisherCall): boolean =>
  a.branches.some((left) =>
    b.branches.some(
      (right) =>
        left.condition === right.condition &&
        left.consequent !== right.consequent,
    ),
  );

/** A checked branch cannot license an unchecked exit or a read in its sibling. */
export const isPublisherBodyReadChecked = (
  module: PublisherModule,
  read: PublisherCall,
): boolean => {
  const direct = module.ownerCalls.filter(
    (owner) => owner.functionScope === read.functionScope,
  );
  if (direct.length === 0) {
    return isRawReadChecked(module, read.functionScope);
  }
  const firstOwnerAfterRead = direct.find(
    (owner) => owner.end >= read.end && !areSiblingBranches(owner, read),
  );
  if (firstOwnerAfterRead === undefined) {
    return false;
  }
  if (read.directlyReturned && firstOwnerAfterRead.start > read.start) {
    return false;
  }
  return !module.emptyBodyExits.some(
    (exit) =>
      exit.functionScope === read.functionScope &&
      (exit.bodyWasNull || exit.start > read.end) &&
      exit.start < firstOwnerAfterRead.start,
  );
};

/** Every caller of a transport-only helper must run the checked owner. */
export const isRawReadChecked = (
  module: PublisherModule,
  functionScope: string,
  via: ReadonlySet<string> = new Set(),
): boolean => {
  if (module.ownerFunctions.includes(functionScope)) {
    return true;
  }
  if (functionScope === "" || via.has(functionScope)) {
    return false;
  }
  const next = new Set([...via, functionScope]);
  const delegates = module.calls.filter(
    (call) =>
      call.functionScope === functionScope &&
      module.ownerFunctions.includes(call.callee),
  );
  if (delegates.length > 0) {
    return true;
  }
  const name = functionScope.split("/").at(-1);
  const callers = module.calls.filter((call) => call.callee === name);
  return (
    callers.length > 0 &&
    callers.every((call) => isRawReadChecked(module, call.functionScope, next))
  );
};

export const matchesSourceReader = (
  module: PublisherModule,
  { scope, callee, count = 1 }: SourceReader,
): boolean =>
  module.calls.filter(
    (call) =>
      (call.scope === scope || call.scope.startsWith(`${scope}/`)) &&
      call.callee === callee,
  ).length === count;
