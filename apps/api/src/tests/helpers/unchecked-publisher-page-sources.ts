import ts from "typescript6";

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

const hasReturn = (node: ts.Node): boolean =>
  ts.isReturnStatement(node) || node.getChildren().some(hasReturn);

const controlContext = (node: ts.Node) => {
  let directlyReturned = false;
  const branches: { condition: number; consequent: boolean }[] = [];
  for (let child = node; !ts.isSourceFile(child); child = child.parent) {
    const { parent } = child;
    if (ts.isFunctionLike(parent)) {
      break;
    }
    directlyReturned ||= ts.isReturnStatement(parent);
    if (ts.isIfStatement(parent) && child !== parent.expression) {
      branches.push({
        condition: parent.getStart(),
        consequent: child === parent.thenStatement,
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

const accessedMethod = (expression: ts.Expression) => {
  if (ts.isPropertyAccessExpression(expression)) {
    return { name: expression.name.text, receiver: expression.expression };
  }
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteral(expression.argumentExpression)
  ) {
    return {
      name: expression.argumentExpression.text,
      receiver: expression.expression,
    };
  }
  return undefined;
};

const isLocalArchiveEntry = (
  call: ts.CallExpression,
  receiver: ts.Expression,
): boolean => {
  if (!ts.isIdentifier(receiver)) {
    return false;
  }
  let parent = call.parent;
  while (
    ts.isAwaitExpression(parent) ||
    ts.isArrayLiteralExpression(parent) ||
    ts.isAsExpression(parent)
  ) {
    parent = parent.parent;
  }
  if (!ts.isArrowFunction(parent) || !ts.isCallExpression(parent.parent)) {
    return false;
  }
  const entry = parent.parameters[0]?.name;
  const map = accessedMethod(parent.parent.expression);
  return (
    entry !== undefined &&
    ts.isIdentifier(entry) &&
    entry.text === receiver.text &&
    map?.name === "map" &&
    ts.isCallExpression(map.receiver) &&
    accessedMethod(map.receiver.expression)?.name === "entries"
  );
};

const isBodyConsumption = (
  method: string,
  receiver: ts.Expression,
  call: ts.CallExpression,
): boolean => {
  if (method === "bytes" && isLocalArchiveEntry(call, receiver)) {
    return false;
  }
  if (
    method === "arrayBuffer" &&
    ts.isCallExpression(receiver) &&
    accessedMethod(receiver.expression)?.name === "slice"
  ) {
    // A Response has no slice method. This is a slice of a local dataset file.
    return false;
  }
  if (
    STREAM_METHODS.has(method) &&
    ts.isCallExpression(receiver) &&
    ts.isPropertyAccessExpression(receiver.expression) &&
    ts.isNewExpression(receiver.expression.expression) &&
    ts.isIdentifier(receiver.expression.expression.expression) &&
    receiver.expression.expression.expression.text === "Blob"
  ) {
    // The compressed bytes have already been captured at the transport edge.
    return false;
  }
  return BODY_METHODS.has(method) || STREAM_METHODS.has(method);
};

/** A named, syntactic call site, independent of source lines and formatting. */
export const inspectPublisherModule = (
  file: string,
  text: string,
): PublisherModule => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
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

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined) {
      continue;
    }
    if (ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if (OWNER_READERS.has((binding.propertyName ?? binding.name).text)) {
          readerNames.add(binding.name.text);
        }
        if (RAW_READERS.has((binding.propertyName ?? binding.name).text)) {
          rawNames.add(binding.name.text);
        }
      }
    } else if (
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text.endsWith("/publisher-page")
    ) {
      namespaces.add(bindings.name.text);
    }
  }

  const visit = (
    node: ts.Node,
    parentScope: string,
    enclosingFunction: string,
  ): void => {
    let scope = parentScope;
    let functionScope = enclosingFunction;
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isPropertyAssignment(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name)
    ) {
      scope = scope === "" ? node.name.text : `${scope}/${node.name.text}`;
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        (ts.isVariableDeclaration(node) &&
          node.initializer !== undefined &&
          (ts.isArrowFunction(node.initializer) ||
            ts.isFunctionExpression(node.initializer)))
      ) {
        functionScope = scope;
      }
    }
    if (ts.isIfStatement(node)) {
      const predicate = node.expression.getText(source);
      const bodyWasNull = /\bbody\s*===\s*null\b/u.test(predicate);
      const bodyWasEmpty = /\.(?:length|byteLength)\s*===\s*0\b/u.test(
        predicate,
      );
      if ((bodyWasNull || bodyWasEmpty) && hasReturn(node.thenStatement)) {
        emptyBodyExits.push({
          functionScope,
          start: node.getStart(source),
          bodyWasNull,
        });
      }
    }
    if (
      ts.isForOfStatement(node) &&
      node.awaitModifier !== undefined &&
      accessedMethod(node.expression)?.name === "body"
    ) {
      rawReads.push({
        scope,
        functionScope,
        callee: node.expression.getText(source),
        start: node.getStart(source),
        end: node.getEnd(),
        ...controlContext(node),
      });
    }
    if (ts.isCallExpression(node)) {
      const { expression } = node;
      const callee = expression.getText(source);
      const call = {
        scope,
        functionScope,
        callee,
        start: node.getStart(source),
        end: node.getEnd(),
        ...controlContext(node),
      };
      calls.push(call);
      const method = accessedMethod(expression);
      if (
        rawNames.has(callee) ||
        (method !== undefined &&
          (RAW_READERS.has(method.name) ||
            isBodyConsumption(method.name, method.receiver, node)))
      ) {
        rawReads.push(call);
      }
      if (
        readerNames.has(callee) ||
        (ts.isPropertyAccessExpression(node.expression) &&
          namespaces.has(node.expression.expression.getText(source)) &&
          OWNER_READERS.has(node.expression.name.text))
      ) {
        ownerScopes.push(scope);
        ownerFunctions.add(functionScope);
        ownerCalls.push(call);
      }
    }
    ts.forEachChild(node, (child) => visit(child, scope, functionScope));
  };
  visit(source, "", "");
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
