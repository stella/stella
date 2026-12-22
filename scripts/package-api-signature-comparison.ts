import { panic } from "better-result";
import * as ts from "tsrs/ast";
import * as factory from "tsrs/ast/factory";
import {
  type API,
  type Checker,
  flattenDiagnosticMessage,
  NodeBuilderFlags,
  type Program,
  type Signature,
  type Type,
} from "tsrs/async";

import {
  genericTypeProbe,
  isGenericTypeDeclaration,
  withGenericTypeProbes,
} from "./package-api-compatibility";

const enclosingScope = (node: ts.Node): ts.SourceFile | ts.ModuleBlock => {
  let current = node;
  while (!ts.isSourceFile(current) && !ts.isModuleBlock(current)) {
    current = current.parent;
  }
  return current;
};

const enclosingParameters = (node: ts.Node): ts.TypeParameterDeclaration[] => {
  const parameters = new Map<string, ts.TypeParameterDeclaration>();
  let current = node;
  while (!ts.isSourceFile(current) && !ts.isModuleBlock(current)) {
    if (
      ts.isClassDeclaration(current) ||
      ts.isInterfaceDeclaration(current) ||
      ts.isTypeAliasDeclaration(current) ||
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionTypeNode(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isMethodSignatureDeclaration(current)
    ) {
      for (const parameter of current.typeParameters ?? []) {
        if (!parameters.has(parameter.name.text)) {
          parameters.set(parameter.name.text, parameter);
        }
      }
    }
    current = current.parent;
  }
  return [...parameters.values()];
};

type Probe = { file: string; position: number; name: string; text: string };
type ProbeOptions = {
  api: API;
  checker: Checker;
  files: ReadonlyMap<string, string>;
  signature: Signature;
  root: ts.Declaration;
  name: string;
};

// Implicit class constructors have no declaration at runtime; their owner supplies the scope.
export const signatureDeclaration = async (
  signature: Signature,
): Promise<ts.Declaration | undefined> => signature.declaration?.resolve();

const signatureProbe = async ({
  api,
  checker,
  files,
  signature,
  root,
  name,
}: ProbeOptions): Promise<Probe> => {
  const inherited = await signatureDeclaration(signature);
  const declaration =
    inherited !== undefined && files.has(inherited.getSourceFile().fileName)
      ? inherited
      : root;
  const scope = enclosingScope(declaration);
  const source = scope.getSourceFile();
  const node = await checker.signatureToSignatureDeclaration(
    signature,
    ts.SyntaxKind.CallSignature,
    scope,
    NodeBuilderFlags.NoTruncation,
  );
  if (node === undefined || !ts.isCallSignatureDeclaration(node)) {
    panic("Could not represent API call signature");
  }
  const ownNames = new Set(
    node.typeParameters?.map((parameter) => parameter.name.text),
  );
  const parameters = new Map<string, ts.TypeParameterDeclaration>();
  for (const parameter of [
    ...enclosingParameters(root),
    ...enclosingParameters(declaration.parent),
  ]) {
    if (
      !ownNames.has(parameter.name.text) &&
      !parameters.has(parameter.name.text)
    ) {
      parameters.set(parameter.name.text, parameter);
    }
  }
  // Keep parameter bindings and private types in their declaration scope.
  // Returns remain the original program's responsibility; a callable probe
  // compares constructor parameters strictly instead of using bivariance.
  const alias = factory.createTypeAliasDeclaration(
    undefined,
    factory.createIdentifier(name),
    [...parameters.values()],
    factory.createTypeLiteralNode([
      factory.updateCallSignatureDeclaration(
        node,
        node.typeParameters,
        node.parameters,
        factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword),
      ),
    ]),
  );
  const text = await api.printer.printNode(alias);
  return {
    file: source.fileName,
    position: ts.isSourceFile(scope) ? source.end : scope.end - 1,
    name,
    text: await withGenericTypeProbes(text, name, api),
  };
};

const probeType = async (
  program: Program,
  checker: Checker,
  probe: Probe,
): Promise<Type> => {
  const source =
    (await program.getSourceFile(probe.file)) ??
    panic("Missing API signature probe source");
  let found: ts.TypeAliasDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === probe.name) {
      found = node;
    } else {
      node.forEachChild(visit);
    }
  };
  visit(source);
  if (found === undefined) {
    panic("Missing API signature probe declaration");
  }
  const generic = isGenericTypeDeclaration(found)
    ? genericTypeProbe(found)
    : undefined;
  return checker.getTypeFromTypeNode(generic ?? found.type);
};

export type OpenedDeclarationProgram = {
  program: Program;
  checker: Checker;
  dispose: () => Promise<void>;
};

type SignatureComparisonOptions = {
  api: API;
  checker: Checker;
  files: ReadonlyMap<string, string>;
  openProgram: (
    files: Map<string, string>,
  ) => Promise<OpenedDeclarationProgram>;
  oldLocation: ts.Declaration;
  nextLocation: ts.Declaration;
};

/** Compare inputs strictly without altering the declarations or their returns. */
export const createSignatureInputComparison = ({
  api,
  checker,
  files,
  openProgram,
  oldLocation,
  nextLocation,
}: SignatureComparisonOptions) => {
  let sequence = 0;
  const accepts = async (old: Signature, next: Signature): Promise<boolean> => {
    const id = sequence++;
    const before = await signatureProbe({
      api,
      checker,
      files,
      signature: old,
      root: oldLocation,
      name: `__api_old_call_${id}`,
    });
    const after = await signatureProbe({
      api,
      checker,
      files,
      signature: next,
      root: nextLocation,
      name: `__api_new_call_${id}`,
    });
    // Never rewrite the authoritative declarations: predicates, typeof a
    // parameter, and conditional types inspecting Parameters must stay intact.
    const augmented = new Map(files);
    for (const probe of [before, after]) {
      const contents =
        augmented.get(probe.file) ??
        panic("API signature probe is outside compared declarations");
      augmented.set(
        probe.file,
        `${contents.slice(0, probe.position)}\n${probe.text}\n${contents.slice(probe.position)}`,
      );
    }
    const opened = await openProgram(augmented);
    try {
      const { program, checker: probeChecker } = opened;
      for (const file of new Set([before.file, after.file])) {
        const errors = [
          ...(await program.getSyntacticDiagnostics(file)),
          ...(await program.getSemanticDiagnostics(file)),
        ];
        if (errors.length > 0) {
          panic(
            `API signature probe does not type-check: ${errors.map((error) => flattenDiagnosticMessage(error, "\n")).join("\n")}`,
          );
        }
      }
      return await probeChecker.isTypeAssignableTo(
        await probeType(program, probeChecker, after),
        await probeType(program, probeChecker, before),
      );
    } finally {
      await opened.dispose();
    }
  };
  return accepts;
};
