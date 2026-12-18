import { panic } from "better-result";
import * as ts from "tsrs/ast";
import type { Checker, Program, Symbol as CompilerSymbol } from "tsrs/async";

/** `import type` marks the whole clause; TypeScript 7 spells it as a phase. */
const typeOnlyImport = (clause: ts.ImportClause): boolean =>
  clause.phaseModifier === ts.SyntaxKind.TypeKeyword;

type RuntimeExportOptions = {
  program: Program;
  checker: Checker;
  file: string;
  name: string;
};

const resolveDeclarations = async (
  symbol: CompilerSymbol,
): Promise<ts.Declaration[]> =>
  (
    await Promise.all(
      symbol.declarations.map(async (handle) => handle.resolve()),
    )
  ).filter(
    (declaration): declaration is ts.Declaration => declaration !== undefined,
  );

// Following alias targets alone erases `export type` and `import type` edges.
// Inspect those edges before asking whether a published name has a value.
export const hasRuntimeExport = async ({
  program,
  checker,
  file,
  name,
}: RuntimeExportOptions): Promise<boolean> => {
  const source =
    (await program.getSourceFile(file)) ??
    panic(`Missing API entrypoint: ${file}`);
  const seen = new Map<CompilerSymbol, Set<string>>();
  const moduleFrom = async (node: ts.Expression) =>
    checker.getSymbolAtLocation(node);
  const fromSpecifier = async (
    specifier: ts.ExportSpecifier,
  ): Promise<boolean> => {
    const declaration = specifier.parent.parent;
    if (!ts.isExportDeclaration(declaration)) {
      return false;
    }
    if (declaration.isTypeOnly || specifier.isTypeOnly) {
      return false;
    }
    if (declaration.moduleSpecifier !== undefined) {
      const module = await moduleFrom(declaration.moduleSpecifier);
      return (
        module !== undefined &&
        fromModule(module, specifier.propertyName?.text ?? specifier.name.text)
      );
    }
    const local = await checker.getExportSpecifierLocalTargetSymbol(specifier);
    return local !== undefined && fromLocal(local);
  };
  const fromLocal = async (symbol: CompilerSymbol): Promise<boolean> => {
    const declarations = await resolveDeclarations(symbol);
    for (const declaration of declarations) {
      if (ts.isImportSpecifier(declaration)) {
        const clause = declaration.parent.parent;
        if (
          !ts.isImportClause(clause) ||
          declaration.isTypeOnly ||
          typeOnlyImport(clause) ||
          !ts.isImportDeclaration(clause.parent)
        ) {
          continue;
        }
        const module = await moduleFrom(clause.parent.moduleSpecifier);
        if (
          module !== undefined &&
          (await fromModule(
            module,
            declaration.propertyName?.text ?? declaration.name.text,
          ))
        ) {
          return true;
        }
        continue;
      }
      if (ts.isImportClause(declaration)) {
        if (!ts.isImportDeclaration(declaration.parent)) {
          continue;
        }
        const module = await moduleFrom(declaration.parent.moduleSpecifier);
        if (
          !typeOnlyImport(declaration) &&
          module !== undefined &&
          (await fromModule(module, "default"))
        ) {
          return true;
        }
        continue;
      }
      if (ts.isNamespaceImport(declaration)) {
        if (
          ts.isImportClause(declaration.parent) &&
          !typeOnlyImport(declaration.parent)
        ) {
          return true;
        }
        continue;
      }
      if (ts.isImportEqualsDeclaration(declaration)) {
        if (!declaration.isTypeOnly) {
          return true;
        }
        continue;
      }
      if (ts.isExportSpecifier(declaration)) {
        if (await fromSpecifier(declaration)) {
          return true;
        }
        continue;
      }
      if (
        !ts.isInterfaceDeclaration(declaration) &&
        !ts.isTypeAliasDeclaration(declaration) &&
        !ts.isTypeParameterDeclaration(declaration)
      ) {
        return true;
      }
    }
    return false;
  };
  const statementsFrom = async (
    module: CompilerSymbol,
  ): Promise<readonly ts.Statement[]> => {
    const declarations = await resolveDeclarations(module);
    return declarations.flatMap((declaration) => {
      if (ts.isSourceFile(declaration)) {
        return [...declaration.statements];
      }
      if (
        ts.isModuleDeclaration(declaration) &&
        declaration.body !== undefined &&
        ts.isModuleBlock(declaration.body)
      ) {
        return [...declaration.body.statements];
      }
      return [];
    });
  };
  const fromModule = async (
    module: CompilerSymbol,
    exported: string,
  ): Promise<boolean> => {
    const visited = seen.get(module);
    if (visited?.has(exported) === true) {
      return false;
    }
    if (visited === undefined) {
      seen.set(module, new Set([exported]));
    } else {
      visited.add(exported);
    }
    const symbol = (await checker.getExportsOfModule(module)).find(
      ({ name: candidate }) => candidate === exported,
    );
    if (symbol === undefined) {
      return false;
    }
    for (const statement of await statementsFrom(module)) {
      if (ts.isExportDeclaration(statement)) {
        if (statement.isTypeOnly) {
          continue;
        }
        if (
          statement.exportClause !== undefined &&
          ts.isNamedExports(statement.exportClause)
        ) {
          const specifier = statement.exportClause.elements.find(
            ({ name: candidate }) => candidate.text === exported,
          );
          if (specifier !== undefined && (await fromSpecifier(specifier))) {
            return true;
          }
          continue;
        }
        if (
          statement.exportClause !== undefined &&
          ts.isNamespaceExport(statement.exportClause)
        ) {
          if (statement.exportClause.name.text === exported) {
            return true;
          }
          continue;
        }
        if (exported === "default" || statement.moduleSpecifier === undefined) {
          continue;
        }
        const target = await moduleFrom(statement.moduleSpecifier);
        if (target !== undefined && (await fromModule(target, exported))) {
          return true;
        }
      }
    }
    // A directly declared export has no export-specifier edge to inspect.
    // Alias declarations are evaluated above, including type-only ones.
    const moduleDeclaration = await module.declarations.at(0)?.resolve();
    const moduleFile = moduleDeclaration?.getSourceFile();
    const declarations = await resolveDeclarations(symbol);
    for (const declaration of declarations) {
      if (
        !ts.isExportSpecifier(declaration) &&
        !ts.isExportDeclaration(declaration) &&
        !ts.isNamespaceExport(declaration) &&
        declaration.getSourceFile() === moduleFile &&
        (await fromLocal(symbol))
      ) {
        return true;
      }
    }
    return false;
  };
  const module =
    (await checker.getSymbolAtLocation(source)) ??
    panic(`API entrypoint is not a module: ${file}`);
  return fromModule(module, name);
};
