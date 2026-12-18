import { panic } from "better-result";
import * as ts from "tsrs/ast";
import * as factory from "tsrs/ast/factory";
import { API, EmitFlags } from "tsrs/async";

// TypeScript exposes symbol categories, modifiers and tuple elements as bitmasks.
export const hasTypeScriptFlag = (flags: number, flag: number): boolean =>
  // oxlint-disable-next-line no-bitwise -- Read a TypeScript API bitmask.
  (flags & flag) !== 0;

/** Disjoint EmitFlags (`NoComments` = 384, `NoNestedComments` = 512). */
export const NO_COMMENTS_EMIT_FLAGS =
  EmitFlags.NoComments + EmitFlags.NoNestedComments;

const withApi = async <T>(
  client: API | undefined,
  run: (api: API) => Promise<T>,
): Promise<T> => {
  if (client !== undefined) {
    return run(client);
  }
  const owned = new API();
  try {
    return await run(owned);
  } finally {
    await owned.close();
  }
};

type Method = ts.MethodSignatureDeclaration | ts.MethodDeclaration;

const methodKey = (method: Method, source: ts.SourceFile): string =>
  `${method.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.StaticKeyword) === true ? "static:" : "instance:"}${ts.isComputedPropertyName(method.name) ? method.name.getText(source) : method.name.text}`;

const structuralClassMember = (member: ts.ClassElement): ts.ClassElement[] => {
  if (
    !ts.isPropertyDeclaration(member) &&
    !ts.isMethodDeclaration(member) &&
    !ts.isGetAccessorDeclaration(member) &&
    !ts.isSetAccessorDeclaration(member)
  ) {
    return [member];
  }
  const { modifiers } = member;
  if (
    modifiers?.some(({ kind }) => kind === ts.SyntaxKind.PrivateKeyword) ===
      true ||
    ts.isPrivateIdentifier(member.name)
  ) {
    return [];
  }
  if (
    modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ProtectedKeyword) !==
    true
  ) {
    return [member];
  }
  // Virtual declaration trees have distinct nominal identities. Preserve
  // protected API members structurally, separately from public members.
  const name = factory.createStringLiteral(
    `__api_protected_${member.name.getText()}`,
    ts.TokenFlags.None,
  );
  if (ts.isPropertyDeclaration(member)) {
    return [
      factory.updatePropertyDeclaration(
        member,
        member.modifiers?.filter(
          ({ kind }) => kind !== ts.SyntaxKind.ProtectedKeyword,
        ),
        name,
        member.postfixToken,
        member.type,
        member.initializer,
      ),
    ];
  }
  if (ts.isMethodDeclaration(member)) {
    return [
      factory.updateMethodDeclaration(
        member,
        member.modifiers?.filter(
          ({ kind }) => kind !== ts.SyntaxKind.ProtectedKeyword,
        ),
        member.asteriskToken,
        name,
        member.postfixToken,
        member.typeParameters,
        member.parameters,
        member.type,
        member.body,
      ),
    ];
  }
  if (ts.isGetAccessorDeclaration(member)) {
    return [
      factory.updateGetAccessorDeclaration(
        member,
        member.modifiers?.filter(
          ({ kind }) => kind !== ts.SyntaxKind.ProtectedKeyword,
        ),
        name,
        member.typeParameters,
        member.parameters,
        member.type,
        member.body,
      ),
    ];
  }
  return [
    factory.updateSetAccessorDeclaration(
      member,
      member.modifiers?.filter(
        ({ kind }) => kind !== ts.SyntaxKind.ProtectedKeyword,
      ),
      name,
      member.typeParameters,
      member.parameters,
      member.type,
      member.body,
    ),
  ];
};

const strictMethodType = (methods: readonly Method[]): ts.TypeNode => {
  const first = methods.at(0) ?? panic("An API method group cannot be empty");
  if (methods.length === 1) {
    return factory.createFunctionTypeNode(
      first.typeParameters,
      first.parameters,
      first.type ?? factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword),
    );
  }
  // A nested object with call signatures changes the lexical owner of `this`.
  // Function intersections retain the overload order and strict parameters
  // while keeping polymorphic receivers bound to their class or interface.
  return factory.createIntersectionTypeNode(
    methods.map((method) =>
      factory.createFunctionTypeNode(
        method.typeParameters,
        method.parameters,
        method.type ?? factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword),
      ),
    ),
  );
};

const isUniqueSymbolType = (type: ts.TypeNode | undefined): boolean =>
  type !== undefined &&
  ts.isTypeOperatorNode(type) &&
  type.operator === ts.SyntaxKind.UniqueKeyword &&
  type.type.kind === ts.SyntaxKind.SymbolKeyword;

/**
 * Each declaration tree declares its own `unique symbol`, so a brand keyed on
 * one is nominally different in the base and the current tree although
 * nothing changed. The symbol becomes a string literal named after its file
 * and declaration, the same on both sides and distinct from every other.
 */
const uniqueSymbolStandIn = (file: string, name: ts.Node): ts.TypeNode =>
  factory.createLiteralTypeNode(
    factory.createStringLiteral(
      `__api_unique_symbol:${file}:${ts.isIdentifier(name) ? name.text : name.getText()}`,
      ts.TokenFlags.None,
    ),
  );

// TypeScript deliberately compares method parameters bivariantly. API
// compatibility must reject narrower inputs, including overloaded methods.
export const normalizeCompatibilityDeclarations = async (
  contents: string,
  /** The declaration's path in the report, the same in both trees. */
  file = "api.d.ts",
  client?: API,
): Promise<string> =>
  withApi(client, async (api) => {
    const retained = await api.createSourceFile("api.d.ts", contents, {
      scriptKind: ts.ScriptKind.TS,
    });
    try {
      const source = retained.sourceFile;
      const visit: ts.Visitor = (node) => {
        let visited = ts.visitEachChild(node, visit);
        if (
          ts.isVariableDeclaration(visited) &&
          isUniqueSymbolType(visited.type)
        ) {
          return factory.updateVariableDeclaration(
            visited,
            visited.name,
            visited.exclamationToken,
            uniqueSymbolStandIn(file, visited.name),
            visited.initializer,
          );
        }
        if (
          ts.isPropertyDeclaration(visited) &&
          isUniqueSymbolType(visited.type)
        ) {
          visited = factory.updatePropertyDeclaration(
            visited,
            visited.modifiers,
            visited.name,
            visited.postfixToken,
            uniqueSymbolStandIn(file, visited.name),
            visited.initializer,
          );
        }
        if (
          ts.isPropertySignatureDeclaration(visited) &&
          isUniqueSymbolType(visited.type)
        ) {
          return factory.updatePropertySignatureDeclaration(
            visited,
            visited.modifiers,
            visited.name,
            visited.postfixToken,
            uniqueSymbolStandIn(file, visited.name),
            visited.initializer,
          );
        }
        if (ts.isClassDeclaration(visited)) {
          visited = factory.updateClassDeclaration(
            visited,
            visited.modifiers,
            visited.name,
            visited.typeParameters,
            visited.heritageClauses,
            visited.members.flatMap(structuralClassMember),
          );
        }
        if (
          ts.isInterfaceDeclaration(visited) ||
          ts.isClassDeclaration(visited) ||
          ts.isTypeLiteralNode(visited)
        ) {
          const groups = new Map<string, Method[]>();
          for (const member of visited.members) {
            if (
              !ts.isMethodSignatureDeclaration(member) &&
              !ts.isMethodDeclaration(member)
            ) {
              continue;
            }
            const key = methodKey(member, source);
            const group = groups.get(key);
            if (group === undefined) {
              groups.set(key, [member]);
            } else {
              group.push(member);
            }
          }
          if (
            ts.isInterfaceDeclaration(visited) ||
            ts.isTypeLiteralNode(visited)
          ) {
            const members: ts.TypeElement[] = [];
            for (const member of visited.members) {
              if (!ts.isMethodSignatureDeclaration(member)) {
                members.push(member);
                continue;
              }
              const key = methodKey(member, source);
              const methods = groups.get(key);
              if (methods === undefined) {
                continue;
              }
              groups.delete(key);
              members.push(
                factory.createPropertySignatureDeclaration(
                  member.modifiers,
                  member.name,
                  member.postfixToken,
                  strictMethodType(methods),
                ),
              );
            }
            if (ts.isTypeLiteralNode(visited)) {
              return factory.updateTypeLiteralNode(visited, members);
            }
            return factory.updateInterfaceDeclaration(
              visited,
              visited.modifiers,
              visited.name,
              visited.typeParameters,
              visited.heritageClauses,
              members,
            );
          }
          const members: ts.ClassElement[] = [];
          for (const member of visited.members) {
            if (!ts.isMethodDeclaration(member)) {
              members.push(member);
              continue;
            }
            const key = methodKey(member, source);
            const methods = groups.get(key);
            if (methods === undefined) {
              continue;
            }
            groups.delete(key);
            members.push(
              factory.createPropertyDeclaration(
                member.modifiers,
                member.name,
                member.postfixToken,
                strictMethodType(methods),
                undefined,
              ),
            );
          }
          return factory.updateClassDeclaration(
            visited,
            visited.modifiers,
            visited.name,
            visited.typeParameters,
            visited.heritageClauses,
            members,
          );
        }
        return visited;
      };
      const result = ts.visitNode(source, visit);
      if (!ts.isSourceFile(result)) {
        panic("API declaration transformation lost its source");
      }
      const emitContext = api.printer.createEmitContext();
      emitContext.setEmitFlags(result, NO_COMMENTS_EMIT_FLAGS);
      return await api.printer.printFile(result, { emitContext });
    } finally {
      await retained.dispose();
    }
  });

const GENERIC_TYPE_PROBE = "__api_generic_probe_";

/** A name the comparison declares for itself, never part of the public API. */
export const isGenericTypeProbeName = (name: string): boolean =>
  name.startsWith(GENERIC_TYPE_PROBE);

type GenericTypeDeclaration = (
  ts.InterfaceDeclaration | ts.ClassDeclaration | ts.TypeAliasDeclaration
) & {
  name: ts.Identifier;
  typeParameters: ts.NodeArray<ts.TypeParameterDeclaration>;
};

export const isGenericTypeDeclaration = (
  node: ts.Node,
): node is GenericTypeDeclaration =>
  (ts.isInterfaceDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isTypeAliasDeclaration(node)) &&
  node.name !== undefined &&
  (node.typeParameters?.length ?? 0) > 0;

export const omittedTypeArgumentCounts = (
  declaration: GenericTypeDeclaration,
): number[] => {
  const counts: number[] = [];
  for (
    let provided = declaration.typeParameters.length - 1;
    provided >= 0;
    provided -= 1
  ) {
    if (declaration.typeParameters[provided]?.defaultType === undefined) {
      break;
    }
    counts.push(provided);
  }
  return counts;
};

/**
 * The probe declared beside a generic type, found among the statements of
 * the block that declares it: the probe's result names the type.
 */
export const genericTypeProbe = (
  declaration: GenericTypeDeclaration,
  {
    space = "type",
    provided = declaration.typeParameters.length,
  }: {
    space?: "type" | "value";
    provided?: number;
  } = {},
): ts.FunctionTypeNode | undefined => {
  const block = declaration.parent;
  if (!ts.isSourceFile(block) && !ts.isModuleBlock(block)) {
    return undefined;
  }
  for (const statement of block.statements) {
    if (
      ts.isTypeAliasDeclaration(statement) &&
      isGenericTypeProbeName(statement.name.text) &&
      ts.isFunctionTypeNode(statement.type)
    ) {
      const result = statement.type.type;
      let reference: ts.TypeReferenceNode | ts.TypeQueryNode | undefined;
      if (space === "type" && ts.isTypeReferenceNode(result)) {
        reference = result;
      } else if (space === "value" && ts.isTypeQueryNode(result)) {
        reference = result;
      }
      if (
        reference === undefined ||
        (reference.typeArguments?.length ?? 0) !== provided
      ) {
        continue;
      }
      const name = ts.isTypeReferenceNode(reference)
        ? reference.typeName
        : reference.exprName;
      if (ts.isIdentifier(name) && name.text === declaration.name.text) {
        return statement.type;
      }
    }
  }
  return undefined;
};

/** `type` with each reference to an omitted type parameter replaced by its default. */
const withOmittedDefaults = (
  type: ts.TypeNode,
  omitted: ReadonlyMap<string, ts.TypeNode>,
): ts.TypeNode => {
  if (omitted.size === 0) {
    return type;
  }
  const visit: ts.Visitor = (node) => {
    if (
      ts.isTypeReferenceNode(node) &&
      ts.isIdentifier(node.typeName) &&
      node.typeArguments === undefined
    ) {
      const replacement = omitted.get(node.typeName.text);
      if (replacement !== undefined) {
        return factory.createParenthesizedTypeNode(replacement);
      }
    }
    return ts.visitEachChild(node, visit);
  };
  const result = ts.visitNode(type, visit);
  if (!ts.isTypeNode(result)) {
    panic("Omitted type parameter substitution produced no type");
  }
  return result;
};

/**
 * Each declaration tree has its own type parameters, so a generic type is
 * never assignable to its unchanged self: `T` before is not `T` after. Beside
 * every generic type this declares, in the same scope, a generic function
 * `<T extends C = D, ...>(p0: T, ...) => Name<T, ...>`. TypeScript relates two
 * generic signatures by unifying their type parameters position by position
 * through the parameters, so comparing the before and after probes compares
 * the two declarations with shared type parameters: an unchanged shape
 * passes, while a changed member, constraint or parameter count does not.
 * Classes also get a `typeof Name<T, ...>` result for their full value contract.
 * Additional type probes omit each defaulted suffix, so the compiler resolves
 * the defaults with the same earlier arguments on both sides.
 */
export const withGenericTypeProbes = async (
  contents: string,
  /** The declaration's path in the report; keeps probe names unique per file. */
  file = "api.d.ts",
  client?: API,
): Promise<string> =>
  withApi(client, async (api) => {
    const retained = await api.createSourceFile("api.d.ts", contents, {
      scriptKind: ts.ScriptKind.TS,
    });
    try {
      const source = retained.sourceFile;
      const tag = file.replaceAll(/[^\p{L}\p{N}_$]/gu, "_");
      const probes: { end: number; text: string }[] = [];
      const probe = async (
        declaration: GenericTypeDeclaration,
        space: "type" | "value",
        provided = declaration.typeParameters.length,
      ): Promise<string> => {
        const parameters = declaration.typeParameters.slice(0, provided);
        // A supplied parameter's constraint or default can name a later one
        // (`<T extends Box<U>, U = string>`). The probe omits that later one, so
        // it stands for its default there, as it does for a consumer omitting it.
        const omitted = new Map<string, ts.TypeNode>();
        for (const parameter of declaration.typeParameters.slice(provided)) {
          if (parameter.defaultType !== undefined) {
            omitted.set(
              parameter.name.text,
              withOmittedDefaults(parameter.defaultType, omitted),
            );
          }
        }
        const arguments_ =
          parameters.length === 0
            ? undefined
            : parameters.map((parameter) =>
                factory.createTypeReferenceNode(parameter.name),
              );
        const result =
          space === "type"
            ? factory.createTypeReferenceNode(declaration.name, arguments_)
            : factory.createTypeQueryNode(declaration.name, arguments_);
        return api.printer.printNode(
          factory.createTypeAliasDeclaration(
            undefined,
            factory.createIdentifier(
              `${GENERIC_TYPE_PROBE}${tag}_${probes.length}_${space}_${provided}`,
            ),
            undefined,
            factory.createFunctionTypeNode(
              parameters.length === 0
                ? undefined
                : parameters.map((parameter) =>
                    factory.createTypeParameterDeclaration(
                      undefined,
                      parameter.name,
                      parameter.constraint &&
                        withOmittedDefaults(parameter.constraint, omitted),
                      undefined,
                      parameter.defaultType &&
                        withOmittedDefaults(parameter.defaultType, omitted),
                    ),
                  ),
              parameters.map((parameter, position) =>
                factory.createParameterDeclaration(
                  undefined,
                  undefined,
                  factory.createIdentifier(`p${position}`),
                  undefined,
                  factory.createTypeReferenceNode(parameter.name),
                ),
              ),
              result,
            ),
          ),
        );
      };
      const visitBlock = async (
        statements: readonly ts.Statement[],
      ): Promise<void> => {
        // A later merged declaration can add a value space or defaults. Deduplicate
        // only identical probe contracts, after considering every declaration.
        const probed = new Set<string>();
        for (const statement of statements) {
          if (ts.isModuleDeclaration(statement)) {
            await visitModule(statement);
          } else if (isGenericTypeDeclaration(statement)) {
            const text: string[] = [];
            const add = async (
              space: "type" | "value",
              provided = statement.typeParameters.length,
            ): Promise<void> => {
              const key = `${statement.name.text}:${space}:${provided}`;
              if (!probed.has(key)) {
                probed.add(key);
                text.push(await probe(statement, space, provided));
              }
            };
            await add("type");
            if (ts.isClassDeclaration(statement)) {
              await add("value");
            }
            // Resolve each valid omitted suffix through the compiler, including
            // defaults depending on earlier, explicitly supplied type arguments.
            for (const provided of omittedTypeArgumentCounts(statement)) {
              await add("type", provided);
            }
            if (text.length > 0) {
              probes.push({ end: statement.end, text: text.join("\n") });
            }
          }
        }
      };
      const visitModule = async (
        declaration: ts.ModuleDeclaration,
      ): Promise<void> => {
        const { body } = declaration;
        if (body === undefined) {
          return;
        }
        if (ts.isModuleBlock(body)) {
          await visitBlock(body.statements);
        } else if (ts.isModuleDeclaration(body)) {
          // `namespace a.b {}` nests the declaration of `b` as the body of `a`.
          await visitModule(body);
        }
      };
      await visitBlock(source.statements);
      // Each probe follows its declaration in the same block, so it resolves
      // every name in the type parameter list exactly as the declaration does.
      let probed = contents;
      for (const { end, text } of probes.toReversed()) {
        probed = `${probed.slice(0, end)}\n${text}${probed.slice(end)}`;
      }
      return probed;
    } finally {
      await retained.dispose();
    }
  });
