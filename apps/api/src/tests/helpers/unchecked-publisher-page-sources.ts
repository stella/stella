import ts from "typescript6";

const OWNER_READERS = new Set([
  "readPublisherTextPage",
  "readPublisherBytesPage",
  "validatePublisherPage",
]);

export type SourceReader = {
  file: string;
  scope: string;
  callee: string;
  count?: number | undefined;
};

export type PublisherModule = {
  calls: readonly { scope: string; callee: string }[];
  ownerScopes: readonly string[];
};

/** A named, syntactic call site, independent of source lines and formatting. */
export const inspectPublisherModule = (
  file: string,
  text: string,
): PublisherModule => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const readerNames = new Set(OWNER_READERS);
  const namespaces = new Set<string>();
  const calls: { scope: string; callee: string }[] = [];
  const ownerScopes: string[] = [];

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
      }
    } else if (
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text.endsWith("/publisher-page")
    ) {
      namespaces.add(bindings.name.text);
    }
  }

  const visit = (node: ts.Node, parentScope: string): void => {
    let scope = parentScope;
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isPropertyAssignment(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name)
    ) {
      scope = scope === "" ? node.name.text : `${scope}/${node.name.text}`;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      calls.push({ scope, callee });
      if (
        readerNames.has(callee) ||
        (ts.isPropertyAccessExpression(node.expression) &&
          namespaces.has(node.expression.expression.getText(source)) &&
          OWNER_READERS.has(node.expression.name.text))
      ) {
        ownerScopes.push(scope);
      }
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  };
  visit(source, "");
  return { calls, ownerScopes: ownerScopes.toSorted() };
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
