import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  REPLAY_WRITE_MODULE,
  replayPlanners,
  replayPlanValues,
} from "./replay-plan-values";
import {
  isObjectLiteralProperty,
  type Node,
  type ParsedSource,
  parseSource,
  walk,
} from "./syntax-tree";

const apiRoot = path.resolve(import.meta.dir, "../../../apps/api");
const fields = new Set([
  "citationKey",
  "citationText",
  "citedCourtHint",
  "normalizedIdentifierValue",
]);
const tables = new Set([
  "caseLawDecisions",
  "caseLawCitations",
  "caseLawCitationReviews",
]);
const sqlWrite =
  /(?:\bINSERT\s+INTO\b[^()]*\([^)]*\b(?:citation_key|citation_text|cited_court_hint|normalized_identifier_value)\b)|(?:\bUPDATE\b(?:(?!\bSET\b)[\s\S])*?\bSET\b(?:(?!\bWHERE\b|\bRETURNING\b|\bFROM\b)[\s\S])*?\b(?:citation_key|citation_text|cited_court_hint|normalized_identifier_value)"?\s*=)/gisu;

type Writer = {
  id: string;
  file: string;
  payload: string;
  expression: string;
  rawCitedKey?: boolean;
};
type Declaration = {
  disposition: "bounded" | "copy" | "null" | "synthetic";
  reason: string;
};

const declarations: Record<string, Declaration> = {
  "scripts/seed-case-law.ts:seedFixtures:orm-values-caseLawDecisions:1": {
    disposition: "copy",
    reason: "stored fixture decision fields omit citation key",
  },
  "src/handlers/case-law/ingestion/decision-identifier-backfill.ts:projectCitationPage:sql:1":
    {
      disposition: "bounded",
      reason:
        "normalized identifier SQL parameter is checked before interpolation",
    },
  "src/handlers/case-law/ingestion/pipeline/decision-row.ts:insertDecisionRowTx:orm-values-caseLawDecisions:1":
    {
      disposition: "bounded",
      reason: "insertedRowValues carries decisionDocketColumns",
    },
  "src/handlers/case-law/ingestion/pipeline/decision-row.ts:insertDecisionRowTx:orm-values-caseLawDecisions:2":
    {
      disposition: "bounded",
      reason: "insertedRowValues carries decisionDocketColumns",
    },
  "src/handlers/case-law/ingestion/pipeline/settled-decision-replacer.ts:replaceRowsTx:orm-set-caseLawDecisions:1":
    {
      disposition: "bounded",
      reason:
        "replaceRowsTx reads back the decisionDocketColumns replacementValues derives",
    },
  "src/handlers/case-law/ingestion/pipeline/settled-decision-restorer.ts:restoreRowsTx:orm-set-caseLawDecisions:1":
    {
      disposition: "copy",
      reason: "the saved docket columns return as the row stored them",
    },
  "src/handlers/case-law/ingestion/pipeline/settled-decision-writer.ts:placeSettledRowsTx:orm-values-caseLawDecisions:1":
    {
      disposition: "bounded",
      reason: "settledRowValues derives decisionDocketColumns from the row",
    },
  "src/handlers/case-law/ingestion/pipeline/decision-row.ts:refreshDecisionRowTx:orm-set-caseLawDecisions:1":
    {
      disposition: "bounded",
      reason: "row update carries planned docket columns",
    },
  "src/handlers/case-law/ingestion/pipeline/decision-row.ts:refreshDecisionRowTx:orm-set-caseLawDecisions:2":
    {
      disposition: "copy",
      reason: "corpus payload columns contain no citation identity",
    },
  "src/handlers/case-law/ingestion/pipeline/citations.ts:writeDecisionCitations:orm-values-caseLawCitations:1":
    {
      disposition: "bounded",
      reason: "settled citationRowOf projections check all storage fields",
    },
  "src/handlers/case-law/ingestion/supplement-absorption.ts:absorbDecisionRowTx:orm-set-caseLawDecisions:1":
    { disposition: "null", reason: "absorbed rows clear their citation key" },
  "src/scripts/backfill-citation-keys.ts:writeDecisionKeysTx:sql:1": {
    disposition: "bounded",
    reason: "missing decision keys derive from decisionDocketColumns",
  },
  "src/scripts/apply-reviewed-citation-labels-plan.ts:upsertReviewsStatement:sql:1":
    {
      disposition: "bounded",
      reason: "review insertion checks each key interpolation",
    },
  "src/scripts/normalize-case-numbers-sql.ts:normalizeSheetNumbersTx:sql:1": {
    disposition: "null",
    reason: "normalization clears stale key",
  },
  "src/scripts/seed-migration-rehearsal-plan.ts:case_law_decisions:sql:1": {
    disposition: "synthetic",
    reason: "integer generated short docket and key",
  },
  "src/scripts/seed-migration-rehearsal-plan.ts:case_law_citations:sql:1": {
    disposition: "copy",
    reason: "copies synthetic rehearsal decision key and short docket",
  },
  "src/handlers/case-law/ingestion/pipeline/corpus-mirror.ts:settleCaseLawCorpusMirrorTx:orm-set-caseLawDecisions:1":
    {
      disposition: "copy",
      reason:
        "metadata or document payload update; no citation identity assignment",
    },
  "src/handlers/case-law/withdraw-document.ts:emptyRowTx:orm-set-caseLawDecisions:1":
    {
      disposition: "copy",
      reason:
        "metadata or document payload update; no citation identity assignment",
    },
  "src/scripts/corpus-column-trim.ts:trimColumnRow:orm-set-caseLawDecisions:1":
    {
      disposition: "copy",
      reason:
        "metadata or document payload update; no citation identity assignment",
    },
  "src/scripts/backfill-corpus-storage.ts:apply:orm-set-caseLawDecisions:1": {
    disposition: "copy",
    reason:
      "metadata or document payload update; no citation identity assignment",
  },
  "src/lib/legal-search/sk-document-backfill.ts:writeOwnedPayloadTx:orm-set-caseLawDecisions:1":
    {
      disposition: "copy",
      reason:
        "metadata or document payload update; no citation identity assignment",
    },
  "src/lib/legal-search/sk-document-backfill.ts:markDocumentUnavailableOwned:orm-set-caseLawDecisions:1":
    {
      disposition: "copy",
      reason:
        "metadata or document payload update; no citation identity assignment",
    },
};

// A computed key names a field only when it is a string literal: `[column]`
// is whatever `column` holds at run time.
const propertyName = (node: Node, computed = false) => {
  if (node.type === "Identifier" && !computed) {
    return node.name;
  }
  return node.type === "Literal" && typeof node.value === "string"
    ? node.value
    : null;
};

const ownerOf = (ancestors: readonly Node[]): string => {
  for (const parent of ancestors.toReversed()) {
    if (parent.type === "FunctionDeclaration" && parent.id) {
      return parent.id.name;
    }
    if (
      parent.type === "VariableDeclarator" &&
      parent.id.type === "Identifier" &&
      (parent.init?.type === "ArrowFunctionExpression" ||
        parent.init?.type === "FunctionExpression")
    ) {
      return parent.id.name;
    }
    if (
      parent.type === "Property" &&
      (parent.value.type === "ArrowFunctionExpression" ||
        parent.value.type === "FunctionExpression")
    ) {
      return propertyName(parent.key, parent.computed) ?? "computed-producer";
    }
  }
  return "module";
};

const writtenFields = (node: Node): string[] | null => {
  if (node.type !== "ObjectExpression") {
    return null;
  }
  if (
    node.properties.some(
      (property) =>
        property.type === "SpreadElement" ||
        (property.computed && propertyName(property.key, true) === null),
    )
  ) {
    return null;
  }
  return node.properties.flatMap((property) => {
    if (property.type !== "Property" || property.method) {
      return [];
    }
    const name = propertyName(property.key, property.computed);
    return name && fields.has(name) ? [name] : [];
  });
};

const sqlProducerParameters = (node: Node) =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration"
    ? node.params
    : [];

const rawSqlBindings = ({ module, program }: ParsedSource) => {
  const imports = new Map(
    module.staticImports.flatMap(({ moduleRequest, entries }) =>
      entries.flatMap(({ importName, localName, isType }) => {
        if (isType) {
          return [];
        }
        const kind: string = importName.kind;
        return [
          [
            localName.value,
            {
              specifier: moduleRequest.value,
              kind,
              name: importName.name,
            },
          ] as const,
        ];
      }),
    ),
  );
  const exports = module.staticExports.flatMap(({ entries }) =>
    entries.filter(({ isType }) => !isType),
  );
  const constructors = new Set(["sql", "SQL"]);
  const scopes = new Map<Node, readonly Node[]>();
  const definitions = new Map<string, { value: Node; scope: Node }[]>();
  const parameterInputs = new Map<Node, Map<string, Node[]>>();
  const calls: { target: Node; args: readonly Node[] }[] = [];
  const bind = (name: string, value: Node, scope: Node) => {
    const values = definitions.get(name) ?? [];
    values.push({ value, scope });
    definitions.set(name, values);
  };
  walk(program, (node, ancestors) => {
    const lexicalScopes = ancestors.filter(
      (ancestor) =>
        ancestor.type === "BlockStatement" ||
        ancestor.type === "Program" ||
        parameterInputs.has(ancestor),
    );
    scopes.set(node, lexicalScopes);
    const scope = lexicalScopes.at(-1) ?? program;
    const params = sqlProducerParameters(node);
    if (params.length > 0) {
      const inputs = new Map<string, Node[]>();
      for (const param of params) {
        if (param.type === "Identifier") {
          inputs.set(param.name, []);
        }
      }
      parameterInputs.set(node, inputs);
    }
    if (node.type === "CallExpression") {
      calls.push({ target: node.callee, args: node.arguments });
    }
    if (
      node.type === "ImportDeclaration" &&
      typeof node.source.value === "string" &&
      node.source.value.startsWith("drizzle-orm")
    ) {
      for (const binding of node.specifiers) {
        if (
          binding.type === "ImportSpecifier" &&
          ["sql", "SQL"].includes(propertyName(binding.imported) ?? "")
        ) {
          constructors.add(binding.local.name);
        }
      }
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init
    ) {
      bind(node.id.name, node.init, scope);
    }
    if (node.type === "FunctionDeclaration" && node.id && node.body) {
      bind(node.id.name, node, scope);
    }
    if (
      node.type === "AssignmentExpression" &&
      node.left.type === "Identifier"
    ) {
      bind(node.left.name, node.right, scope);
    }
  });
  const calledFunctions = (target: Node, seen = new Set<Node>()): Node[] => {
    if (seen.has(target)) {
      return [];
    }
    seen.add(target);
    if (parameterInputs.has(target)) {
      return [target];
    }
    if (target.type !== "Identifier") {
      return [];
    }
    for (const scope of (scopes.get(target) ?? []).toReversed()) {
      const bound = (definitions.get(target.name) ?? []).filter(
        (definition) => definition.scope === scope,
      );
      if (bound.length > 0) {
        return bound.flatMap(({ value }) => calledFunctions(value, seen));
      }
      if (parameterInputs.get(scope)?.has(target.name)) {
        return [];
      }
    }
    return [];
  };
  for (const { target, args } of calls) {
    for (const fn of calledFunctions(target)) {
      const inputs = parameterInputs.get(fn);
      for (const [index, param] of sqlProducerParameters(fn).entries()) {
        const supplied = args.at(index);
        if (param.type === "Identifier" && supplied) {
          inputs?.get(param.name)?.push(supplied);
        }
      }
    }
  }
  return {
    constructors,
    definitions,
    scopes,
    parameterInputs,
    imports,
    exports,
    program,
  };
};

type SqlSource = { file: string; node: Node };
type ReadSqlSource = (file: string) => string | undefined;

const sqlSourceModules = (read: ReadSqlSource) => {
  const parsed = new Map<string, ReturnType<typeof rawSqlBindings>>();
  const add = (file: string, source: ParsedSource) => {
    const bindings = rawSqlBindings(source);
    parsed.set(file, bindings);
    return bindings;
  };
  const get = (file: string) => {
    const existing = parsed.get(file);
    if (existing) {
      return existing;
    }
    const source = read(file);
    return source === undefined
      ? undefined
      : add(file, parseSource(file, source));
  };
  const resolve = (from: string, specifier: string) => {
    if (!specifier.startsWith("@/api/") && !specifier.startsWith(".")) {
      return undefined;
    }
    const base = specifier.startsWith("@/api/")
      ? path.posix.join("src", specifier.slice("@/api/".length))
      : path.posix.join(path.posix.dirname(from), specifier);
    if (!base.startsWith("src/")) {
      return undefined;
    }
    return [
      base,
      base.replace(/\.js$/u, ".ts"),
      `${base}.ts`,
      `${base}/index.ts`,
    ].find((file) => file.endsWith(".ts") && get(file));
  };
  const exported = (
    file: string,
    name: string,
    seen = new Set<string>(),
  ): SqlSource[] => {
    // These are the branded outputs of the canonical owner. The producer
    // assertions below check that it always mints them from checked strings.
    if (
      (file === "src/handlers/case-law/citations/decision-references.ts" &&
        (name === "citationReferenceIdentity" ||
          name === "deriveDecisionReferences")) ||
      (file === "src/handlers/case-law/ingestion/pipeline/citations.ts" &&
        name === "citationRowOf")
    ) {
      return [];
    }
    const key = `${file}:${name}`;
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);
    const bindings = get(file);
    if (!bindings) {
      return [];
    }
    const explicit = bindings.exports.find(({ exportName }) => {
      const kind: string = exportName.kind;
      return (
        exportName.name === name || (name === "default" && kind === "Default")
      );
    });
    if (!explicit) {
      return name === "default"
        ? []
        : bindings.exports.flatMap(({ moduleRequest, importName }) => {
            const target = moduleRequest && resolve(file, moduleRequest.value);
            const kind: string = importName.kind;
            return target && kind === "AllButDefault"
              ? exported(target, name, seen)
              : [];
          });
    }
    if (explicit.moduleRequest) {
      const target = resolve(file, explicit.moduleRequest.value);
      return target
        ? exported(target, explicit.importName.name ?? "default", seen)
        : [];
    }
    const localName = explicit.localName.name;
    if (localName) {
      const imported = bindings.imports.get(localName);
      if (imported && imported.kind !== "NamespaceObject") {
        const target = resolve(file, imported.specifier);
        return target ? exported(target, imported.name ?? "default", seen) : [];
      }
      return (bindings.definitions.get(localName) ?? []).flatMap(
        ({ scope, value }) =>
          scope === bindings.program ? [{ file, node: value }] : [],
      );
    }
    const defaultExport = bindings.program.body.find(
      (statement) => statement.type === "ExportDefaultDeclaration",
    );
    return defaultExport?.type === "ExportDefaultDeclaration"
      ? [{ file, node: defaultExport.declaration }]
      : [];
  };
  return { get, add, resolve, exported };
};

type SqlSourceModules = ReturnType<typeof sqlSourceModules>;

const sqlProducerBody = (node: Node) =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration"
    ? node.body
    : null;

const citedKeyUsesSql = (payload: SqlSource, modules: SqlSourceModules) => {
  const walkBindings = (
    root: SqlSource,
    matches: (part: SqlSource, ancestors: readonly Node[]) => boolean,
    depth: "row" | "value" = "value",
  ): boolean => {
    const visited = new Set<Node>();
    let found = false;
    const scan = ({ file, node }: SqlSource) => {
      if (visited.has(node)) {
        return;
      }
      visited.add(node);
      const body = sqlProducerBody(node);
      if (body) {
        if (body.type === "BlockStatement") {
          walk(body, (part) => {
            if (sqlProducerBody(part) !== null) {
              return "skip-children";
            }
            if (part.type === "ReturnStatement" && part.argument) {
              scan({ file, node: part.argument });
              return "skip-children";
            }
            return undefined;
          });
        } else {
          scan({ file, node: body });
        }
        return;
      }
      const bindings = modules.get(file);
      if (!bindings) {
        return;
      }
      walk(node, (part, ancestors) => {
        if (found) {
          return "skip-children";
        }
        if (matches({ file, node: part }, ancestors)) {
          found = true;
          return "skip-children";
        }
        if (
          depth === "row" &&
          isObjectLiteralProperty(part, ancestors.at(-1))
        ) {
          return "skip-children";
        }
        // A width expression can derive from a SQL-backed schema, but the
        // result of repeating a literal string is itself always a string.
        if (
          depth === "value" &&
          part.type === "CallExpression" &&
          part.callee.type === "MemberExpression" &&
          part.callee.object.type === "Literal" &&
          typeof part.callee.object.value === "string" &&
          propertyName(part.callee.property, part.callee.computed) === "repeat"
        ) {
          return "skip-children";
        }
        if (
          part.type === "MemberExpression" &&
          part.object.type === "Identifier"
        ) {
          const namespace = bindings.imports.get(part.object.name);
          const member = propertyName(part.property, part.computed);
          if (namespace?.kind === "NamespaceObject" && member !== null) {
            const target = modules.resolve(file, namespace.specifier);
            if (target) {
              for (const value of modules.exported(target, member)) {
                scan(value);
              }
            }
          }
        }
        if (part.type !== "Identifier") {
          return undefined;
        }
        const parent = ancestors.at(-1);
        if (
          (parent?.type === "MemberExpression" &&
            parent.property === part &&
            !parent.computed) ||
          (parent !== undefined &&
            isObjectLiteralProperty(parent, ancestors.at(-2)) &&
            parent.key === part &&
            !parent.shorthand &&
            !parent.computed)
        ) {
          return undefined;
        }
        const definitionsOfName = bindings.definitions.get(part.name) ?? [];
        for (const scope of (bindings.scopes.get(part) ?? []).toReversed()) {
          const localDefinitions = definitionsOfName.filter(
            (definition) => definition.scope === scope,
          );
          if (localDefinitions.length > 0) {
            for (const { value } of localDefinitions) {
              scan({ file, node: value });
            }
            return undefined;
          }
          const argumentsPassed = bindings.parameterInputs
            .get(scope)
            ?.get(part.name);
          if (argumentsPassed) {
            for (const argument of argumentsPassed) {
              scan({ file, node: argument });
            }
            return undefined;
          }
        }
        const imported = bindings.imports.get(part.name);
        if (imported && imported.kind !== "NamespaceObject") {
          const target = modules.resolve(file, imported.specifier);
          if (target) {
            for (const value of modules.exported(
              target,
              imported.name ?? "default",
            )) {
              scan(value);
            }
          }
        }
        return undefined;
      });
    };
    scan(root);
    return found;
  };
  return walkBindings(
    payload,
    ({ file, node }, ancestors) =>
      isObjectLiteralProperty(node, ancestors.at(-1)) &&
      propertyName(node.key, node.computed) === "citationKey" &&
      walkBindings(
        { file, node: node.value },
        ({ file: ownerFile, node: expression }) => {
          const owner = modules.get(ownerFile);
          if (expression.type === "Identifier") {
            return owner?.constructors.has(expression.name) === true;
          }
          if (
            expression.type !== "MemberExpression" ||
            expression.object.type !== "Identifier"
          ) {
            return false;
          }
          const namespace = owner?.imports.get(expression.object.name);
          const member = propertyName(expression.property, expression.computed);
          return (
            namespace?.kind === "NamespaceObject" &&
            namespace.specifier.startsWith("drizzle-orm") &&
            (member === "sql" || member === "SQL")
          );
        },
      ),
    "row",
  );
};

const citedKeySqlWrite =
  /(?:\bINSERT\s+INTO\s+(?:"?\w+"?\.)?"?case_law_citations"?\s*\([^)]*\bcitation_key\b|\bUPDATE\s+(?:"?\w+"?\.)?"?case_law_citations"?\b(?:(?!\bSET\b)[\s\S])*?\bSET\b(?:(?!\bWHERE\b|\bRETURNING\b|\bFROM\b)[\s\S])*?\bcitation_key"?\s*=)/isu;

const discoverWriters = (
  file: string,
  text: string,
  sqlModules = sqlSourceModules(() => undefined),
): Writer[] => {
  const source = parseSource(file, text);
  const aliases = new Map([...tables].map((name) => [name, name]));
  const planners = replayPlanners(source.program);
  for (const statement of source.program.body) {
    if (statement.type !== "ImportDeclaration") {
      continue;
    }
    for (const binding of statement.specifiers) {
      if (binding.type !== "ImportSpecifier") {
        continue;
      }
      const imported = propertyName(binding.imported);
      if (imported && tables.has(imported)) {
        aliases.set(binding.local.name, imported);
      }
    }
  }
  const tableOf = (expression: Node): string | null => {
    if (
      expression.type !== "CallExpression" ||
      expression.callee.type !== "MemberExpression" ||
      expression.callee.computed ||
      expression.callee.property.type !== "Identifier"
    ) {
      return null;
    }
    const member = expression.callee;
    if (
      member.property.name === "insert" ||
      member.property.name === "update"
    ) {
      const target = expression.arguments.at(0);
      if (target?.type === "Identifier") {
        return aliases.get(target.name) ?? null;
      }
      if (
        target?.type === "MemberExpression" &&
        !target.computed &&
        target.property.type === "Identifier" &&
        tables.has(target.property.name)
      ) {
        return target.property.name;
      }
      return null;
    }
    return tableOf(member.object);
  };
  const found: Writer[] = [];
  let indexedSqlBindings = false;
  const counts = new Map<string, number>();
  walk(source.program, (node, ancestors) => {
    const add = (kind: string, payload: string, rawCitedKey = false) => {
      const base = `${file}:${ownerOf([...ancestors, node])}:${kind}`;
      const count = (counts.get(base) ?? 0) + 1;
      counts.set(base, count);
      found.push({
        id: `${base}:${count}`,
        file,
        payload,
        expression: text.slice(node.start, node.end),
        ...(rawCitedKey ? { rawCitedKey } : {}),
      });
    };
    if (
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property.type === "Identifier"
    ) {
      const member = node.callee;
      const name = member.property.name;
      let payload = node.arguments.at(0);
      const table =
        payload && ["values", "set", "onConflictDoUpdate"].includes(name)
          ? tableOf(member.object)
          : null;
      if (table && payload) {
        if (
          name === "onConflictDoUpdate" &&
          payload.type === "ObjectExpression"
        ) {
          payload = payload.properties
            .flatMap((property) =>
              property.type === "Property" &&
              !property.method &&
              !property.shorthand &&
              propertyName(property.key, property.computed) === "set"
                ? [property.value]
                : [],
            )
            .at(0);
        }
        if (payload) {
          const values =
            replayPlanValues(payload, [...ancestors, node], planners) ??
            payload;
          const written = writtenFields(values);
          if (name === "values" || written === null || written.length > 0) {
            if (table === "caseLawCitations" && !indexedSqlBindings) {
              sqlModules.add(file, source);
              indexedSqlBindings = true;
            }
            add(
              `orm-${name}-${table}`,
              text.slice(values.start, values.end),
              table === "caseLawCitations" &&
                citedKeyUsesSql({ file, node: values }, sqlModules),
            );
          }
        }
      }
    }
    let sqlText: string | undefined;
    if (node.type === "Literal" && typeof node.value === "string") {
      sqlText = node.value;
    }
    if (node.type === "TemplateLiteral") {
      sqlText = node.quasis
        .map((quasi) => quasi.value.cooked ?? quasi.value.raw)
        .join(" EXPR ");
    }
    if (sqlText !== undefined && sqlWrite.test(sqlText)) {
      add("sql", sqlText, citedKeySqlWrite.test(sqlText));
    }
    sqlWrite.lastIndex = 0;
  });
  return found;
};

const files = ["src", "scripts"].flatMap((directory) =>
  [...new Bun.Glob(`${directory}/**/*.ts`).scanSync({ cwd: apiRoot })].filter(
    (file) =>
      !file.endsWith(".test.ts") &&
      !file.endsWith(".d.ts") &&
      !file.includes("/node_modules/") &&
      !file.startsWith("src/db/schema/") &&
      !file.startsWith("src/db/migrations/") &&
      !file.startsWith("src/tests/"),
  ),
);
const sources = new Map(
  files.map((file) => [file, readFileSync(path.join(apiRoot, file), "utf-8")]),
);
const readApiSqlSource: ReadSqlSource = (file) => {
  const absolute = path.join(apiRoot, file);
  return existsSync(absolute) ? readFileSync(absolute, "utf-8") : undefined;
};

const discoverWritersByFile = (
  input: ReadonlyMap<string, string>,
  read: ReadSqlSource,
) => {
  const modules = sqlSourceModules((file) => input.get(file) ?? read(file));
  return new Map(
    [...input].map(([file, text]) => [
      file,
      file.includes(".test.") &&
      !text.includes("caseLawCitations") &&
      !text.includes("case_law_citations")
        ? []
        : discoverWriters(file, text, modules),
    ]),
  );
};

const productionWriters = discoverWritersByFile(sources, readApiSqlSource);
const writers = [...productionWriters.values()].flat();
const boundedPayloadProblems = (members: readonly Writer[]): string[] =>
  members.flatMap((writer) => {
    if (declarations[writer.id]?.disposition !== "bounded") {
      return [];
    }
    let expected: RegExp;
    if (writer.id.includes(":insertDecisionRowTx:")) {
      expected =
        /^insertedRowValues\(write,\s*slugLadder\((?:attempt|finalAttempt)\)\)$/u;
    } else if (writer.id.includes(":placeSettledRowsTx:")) {
      expected =
        /^pending\.map\(\(settled\)\s*=>\s*settledRowValues\(settled,\s*mode,\s*projected,\s*attempt\),?\s*\)$/u;
    } else if (writer.id.includes(":replaceRowsTx:")) {
      expected =
        /^\{\s*\.\.\.incomingDocketColumns\(column\),(?![\s\S]*\bcitationKey\b)/u;
    } else if (writer.id.includes(":refreshDecisionRowTx:")) {
      expected = /^set$/u;
    } else if (writer.id.includes(":writeDecisionCitations:")) {
      expected = /^settled$/u;
    } else if (writer.id.includes("backfill-citation-keys.ts")) {
      expected =
        /WITH v\(id, key(?:, family)?\) AS \(VALUES \$\{values\}\)[\s\S]*SET citation_key = v\.key/u;
    } else if (writer.id.includes(":upsertReviewsStatement:")) {
      expected = /FROM \$\{labelValues\(labels,\s*domain\)\}/u;
    } else {
      expected =
        /WITH projected AS \(\s*SELECT \* FROM jsonb_to_recordset\(\$\{projected\}::text::jsonb\)[\s\S]*normalized_identifier_value = projected\.normalized_value/u;
    }
    const subject = writer.id.includes(":sql:")
      ? writer.expression
      : writer.payload;
    return expected.test(subject) ? [] : [writer.id];
  });

const unauthorized = (members: readonly Writer[]) =>
  members
    .filter(({ id }) => !(id in declarations))
    .map(({ id }) => id)
    .toSorted();

test("every citation storage writer has an exercised bounded, copy, null or synthetic disposition", () => {
  expect(unauthorized(writers)).toEqual([]);
  expect(writers.map(({ id }) => id).toSorted()).toEqual(
    Object.keys(declarations).toSorted(),
  );
});

test("new ORM and SQL writers require their own checked producer", () => {
  const cases = [
    `db.execute(sql\`INSERT INTO case_law_citations (normalized_identifier_value) VALUES (\${supplied})\`);`,
    "db.insert(caseLawCitations).values({citationKey: supplied});",
    "db.update(caseLawDecisions).set({citationKey: supplied});",
    'db.update(caseLawDecisions).set({["citationKey"]: supplied});',
    "db.update(caseLawDecisions).set({[column]: supplied});",
    "db.update(caseLawDecisions).set({...supplied});",
    "db.insert(caseLawCitationReviews).values(rows);",
    'import { caseLawCitations as citations } from "@/api/db/schema"; db.insert(citations).values(rows);',
    `db.execute(sql\`INSERT INTO case_law_citations (citation_key) VALUES (\${supplied})\`);`,
    `db.execute(sql\`UPDATE case_law_decisions SET citation_key = \${supplied}\`);`,
    `db.execute(sql\`UPDATE \${sql.raw(table)} SET citation_key = \${supplied}\`);`,
    "db.insert(caseLawDecisions).values(rows).onConflictDoUpdate({target: id, set: {citationKey: supplied}});",
  ];
  for (const text of cases) {
    const found = discoverWriters("src/scripts/new-citation-writer.ts", text);
    expect(found.length).toBeGreaterThan(0);
    expect(unauthorized(found)).toHaveLength(found.length);
  }
});

test("a replay plan's SET is judged by the values the plan was given", () => {
  const plan = (values: string) =>
    discoverWriters(
      "src/scripts/replay-writer.ts",
      `import { replayWrite } from "${REPLAY_WRITE_MODULE}";\nconst write = replayWrite(caseLawDecisions, ${values});\ndb.update(caseLawDecisions).set(write.set).where(write.setWhere);`,
    );
  const writing = plan("{ citationKey: supplied }");
  expect(writing.map(({ payload }) => payload)).toEqual([
    "{ citationKey: supplied }",
  ]);
  expect(unauthorized(writing)).toHaveLength(1);
  expect(plan("{ projectionEpoch: epoch }")).toEqual([]);
  // A `set` that is not a replay plan's stays opaque and must be declared.
  expect(
    discoverWriters(
      "src/scripts/opaque-writer.ts",
      "const write = build();\ndb.update(caseLawDecisions).set(write.set);",
    ).map(({ payload }) => payload),
  ).toEqual(["write.set"]);
});

test("column readers and unrelated updates are not citation writers", () => {
  expect(
    discoverWriters(
      "read.ts",
      [
        "db.select({citationKey: caseLawDecisions.citationKey});",
        "db.update(caseLawDecisions).set({slug: supplied});",
        "db.execute(sql`SELECT citation_key FROM case_law_citations`);",
        `db.execute(sql\`UPDATE case_law_citations SET polarity = NULL WHERE citation_key = \${key}\`);`,
      ].join("\n"),
    ),
  ).toEqual([]);
});

const producerText = (source: string, name: string): string => {
  const file = parseSource("producer.ts", source);
  let result = "";
  walk(file.program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.id.name === name &&
      node.init
    ) {
      result = source.slice(node.init.start, node.init.end);
    }
  });
  return result;
};

const rawCitationKeys = [
  "citationKeyOf",
  "bareCitationKey",
  "caseNumberKeyIn",
  "boundedCitationKey",
];

const citedKeySqlOwners = new Set([
  "src/handlers/case-law/ingestion/decision-identifier-backfill.ts:projectCitationPage:sql:1",
]);

// These SQL fixtures exercise historical or invalid rows, or copy a seeded
// decision's key at rehearsal scale. Ordinary fixtures use the key owner.
const fixtureSqlProbes: ReadonlyMap<string, RegExp> = new Map([
  [
    "src/lib/case-law/citation-resolution.db.test.ts:module:sql:1",
    /INSERT INTO case_law_citations \(id, citing_decision_id, citation_text, citation_key\)\s+VALUES \(\s*EXPR\s*,\s*EXPR\s*, '\?', ''\s*\)/u,
  ],
  [
    "src/db/online-repairs-beside-writer.postgres.test.ts:seed:sql:1",
    /INSERT INTO case_law_citations \(id, citing_decision_id, citation_text, citation_key\) VALUES \('[ ]*EXPR[ ]*', '[ ]*EXPR[ ]*', '21 Cdo 1234\/2019', '21 Cdo 1234\/2019'\)/u,
  ],
  [
    "src/scripts/seed-migration-rehearsal-plan.ts:case_law_citations:sql:1",
    /'sp\. zn\. ' \|\| cited\.case_number,\s+CASE WHEN g\.k % 10 BETWEEN 7 AND 8 THEN cited\.citation_key END,\s+'precedent',/u,
  ],
]);

const isOwnedFixtureQuery = (writer: Writer, source: string) =>
  writer.id ===
    "src/tests/query-plans/citation-arrivals-plan.db.test.ts:module:sql:2" &&
  /'citation ' \|\| g\.n,\s+\(\$1::text\[\]\)\[g\.k\]/u.test(writer.payload) &&
  /const citationKeys = Array\.from\([\s\S]*?return citationFixtureKeyOf\(/u.test(
    source,
  ) &&
  /\x60,\s*\[citationKeys\],\s*\)/u.test(source);

const rawCitationKeyProblems = (
  input: ReadonlyMap<string, string>,
  read: ReadSqlSource = () => undefined,
  discovered = discoverWritersByFile(input, read),
) => {
  const problems = new Set<string>();
  for (const [file, text] of input) {
    const detected = discovered.get(file) ?? [];
    for (const writer of detected) {
      if (
        writer.rawCitedKey &&
        !citedKeySqlOwners.has(writer.id) &&
        !fixtureSqlProbes.get(writer.id)?.test(writer.payload) &&
        !isOwnedFixtureQuery(writer, text)
      ) {
        problems.add(`${writer.id}:raw-sql-citation-key`);
      }
    }
    if (
      file.endsWith(".test.ts") ||
      !rawCitationKeys.some((name) => text.includes(name))
    ) {
      continue;
    }
    const source = parseSource(file, text);
    const aliases = new Map(rawCitationKeys.map((name) => [name, name]));
    for (const statement of source.program.body) {
      if (statement.type !== "ImportDeclaration") {
        continue;
      }
      for (const binding of statement.specifiers) {
        if (binding.type !== "ImportSpecifier") {
          continue;
        }
        const imported = propertyName(binding.imported);
        if (imported !== null && rawCitationKeys.includes(imported)) {
          aliases.set(binding.local.name, imported);
        }
      }
    }
    const writesKeys = detected.length > 0;
    walk(source.program, (node, ancestors) => {
      if (ancestors.some(({ type }) => type === "ImportDeclaration")) {
        return;
      }
      let name: string | null = null;
      if (node.type === "Identifier") {
        name = node.name;
      } else if (node.type === "MemberExpression" && node.computed) {
        name = propertyName(node.property, true);
      }
      const rawKey = name === null ? undefined : aliases.get(name);
      if (rawKey === undefined || (rawKey !== "citationKeyOf" && !writesKeys)) {
        return;
      }
      const owner = ownerOf(ancestors);
      const isCanonicalOwner =
        rawKey === "citationKeyOf" &&
        ((file === "src/handlers/case-law/ingestion/citation-extractor.ts" &&
          (owner === "citationKeyOf" || owner === "decisionCitationKeyOf")) ||
          (file === "src/handlers/case-law/citations/decision-references.ts" &&
            owner === "citationReferenceIdentity"));
      if (!isCanonicalOwner) {
        problems.add(`${file}:${owner}:${rawKey}`);
      }
    });
  }
  return [...problems];
};

const producerProblems = (input: ReadonlyMap<string, string>): string[] => {
  const problems: string[] = [];
  const requireProducer = (
    file: string,
    name: string,
    patterns: readonly RegExp[],
  ) => {
    const body = producerText(input.get(file) ?? "", name);
    for (const pattern of patterns) {
      if (!pattern.test(body)) {
        problems.push(`${file}:${name}:${pattern.source}`);
      }
    }
  };
  const pipeline = "src/handlers/case-law/ingestion/pipeline/";
  requireProducer(
    "src/handlers/case-law/ingestion/citation-extractor.ts",
    "citationKeyOf",
    [/boundedCitationKey\(caseNumberKeyIn\(docketJurisdiction,\s*text\)\)/u],
  );
  requireProducer(
    "src/handlers/case-law/citations/decision-references.ts",
    "citationReferenceIdentity",
    [
      /const key = citationKeyOf\(citationText, docketJurisdiction\)/u,
      /citationKey:\s*key === null \? null : v\.parse\(citationKeySchema, key\)/u,
    ],
  );
  requireProducer(
    "src/handlers/case-law/citations/decision-references.ts",
    "deriveDecisionReferences",
    [/const \{ citationKey, normalizedValue \} = citationReferenceIdentity\(/u],
  );
  requireProducer(
    "src/handlers/case-law/ingestion/citation-extractor.ts",
    "decisionCitationKeyOf",
    [/citationKeyOf\(caseNumber, country\)/u],
  );
  requireProducer(
    `${pipeline}decision-docket-columns.ts`,
    "decisionDocketColumns",
    [
      /citationKey:\s*decisionCitationKeyOf\(\{\s*caseNumber,\s*caseNumberType,\s*country\s*\}\)/u,
    ],
  );
  requireProducer(`${pipeline}citations.ts`, "citationRowOf", [
    /const citationText = yield\* assertCitationStorageField\(\s*"text",\s*reference\.printed\s*,?\s*\)/u,
    /const citationKey = yield\* assertCitationStorageField\(\s*"key",\s*reference\.citationKey\s*,?\s*\)/u,
    /const citedCourtHint = yield\* assertCitationStorageField\(\s*"courtHint",\s*reference\.hints\.court\s*,?\s*\)/u,
    /const normalizedIdentifierValue = yield\* assertCitationStorageField\(\s*"normalizedIdentifier",\s*identifier\.normalizedValue\s*,?\s*\)/u,
  ]);
  requireProducer(`${pipeline}citations.ts`, "planDecisionCitations", [
    /return citationRowsOf\(plan\)\.map\(\(\) => plan\)/u,
  ]);
  requireProducer(`${pipeline}citations.ts`, "citationRowsOf", [
    /references\.map\(\(reference\)\s*=>\s*citationRowOf\(citingDecisionId,\s*reference\)\)/u,
  ]);
  requireProducer(`${pipeline}citations.ts`, "writeDecisionCitations", [
    /const projected = citationRowsOf\(citations\)/u,
    /if \(projected\.isErr\(\)\) \{\s*abortTransaction\(projected\.error\)/u,
    /const rows = projected\.value/u,
    /\.values\(settled\)/u,
  ]);
  // The insert takes a new row's observation columns from their one owner,
  // which carries the planned docket columns: both links are held.
  requireProducer(`${pipeline}decision-row.ts`, "insertedRowValues", [
    /\.\.\.newDecisionRowColumns\(write\)/u,
  ]);
  requireProducer(
    `${pipeline}decision-row-columns.ts`,
    "newDecisionRowColumns",
    [/\.\.\.docketColumns/u],
  );
  requireProducer(
    "src/handlers/case-law/ingestion/pipeline/settled-decision-writer.ts",
    "settledRowValues",
    [/\.\.\.decisionDocketColumns\(row\)/u],
  );
  requireProducer(
    "src/handlers/case-law/ingestion/pipeline/settled-decision-replacer.ts",
    "replacementValues",
    [/\.\.\.decisionDocketColumns\(row\)/u],
  );
  requireProducer(
    "src/handlers/case-law/ingestion/pipeline/settled-decision-replacer.ts",
    "replaceRowsTx",
    [/rows: replacements\.map\(\(replacement\)\s*=>\s*replacementValues\(/u],
  );
  // The write reaches the docket columns through the projection replay
  // reads too: both links are held, so neither can drop the bounded key.
  requireProducer(`${pipeline}decision-plan.ts`, "planDecisionWrite", [
    /planDecisionProjection\(/u,
  ]);
  requireProducer(
    `${pipeline}decision-projection.ts`,
    "planDecisionProjection",
    [/decisionDocketColumns\(/u],
  );
  requireProducer(
    "src/scripts/backfill-citation-keys.ts",
    "readKeyedDecision",
    [/const next = decisionKeysToWrite\(/u, /key:\s*next\.citationKey/u],
  );
  requireProducer(
    "src/scripts/backfill-citation-keys-plan.ts",
    "decisionKeysToWrite",
    [
      /const derived = decisionDocketColumns\(/u,
      /citationKey:\s*row\.storedCitationKey\s*\?\?\s*derived\.citationKey/u,
    ],
  );
  requireProducer(
    "src/scripts/apply-reviewed-citation-labels-plan.ts",
    "labelValues",
    [
      /const checked = assertCitationStorageField\(\s*"key",\s*label\.citationKey\s*,?\s*\)/u,
      /if \(checked\.isErr\(\)\) \{\s*throw checked\.error/u,
      /\$\{checked\.value\}/u,
    ],
  );
  for (const [file, name] of [
    [`${pipeline}decision-row.ts`, "insertedRowValues"],
    [`${pipeline}decision-row-columns.ts`, "newDecisionRowColumns"],
    [`${pipeline}decision-row-update.ts`, "describeRowUpdateTx"],
  ] as const) {
    const body = producerText(input.get(file) ?? "", name);
    if (/\bcitationKey\s*:/u.test(body)) {
      problems.push(`${file}:${name}:unchecked-key-override`);
    }
  }
  requireProducer(
    "src/handlers/case-law/ingestion/decision-identifier-backfill.ts",
    "citationProjectionOfPage",
    [/\.\.\.citationReferenceIdentity\(\{\s*\.\.\.actual,/u],
  );
  requireProducer(
    "src/handlers/case-law/ingestion/decision-identifier-backfill.ts",
    "projectCitationPage",
    [
      /const citationProjection = citationProjectionOfPage\(\)/u,
      /const \{ type, normalizedValue, citationKey \} = citationProjection\(row\)/u,
      /const checked = assertCitationStorageField\(\s*"normalizedIdentifier",\s*normalizedValue\s*,?\s*\)/u,
      /if \(checked\.isErr\(\)\) \{\s*abortTransaction\(checked\.error\)/u,
      /normalized_value:\s*checked\.value/u,
      /citation_key:\s*citationKey\s*\?\?\s*null/u,
      /write_citation_key:\s*citationKey !== undefined/u,
      /\}\s+satisfies CitationPageWriteRow/u,
    ],
  );
  return problems;
};

test("registered writers keep the checked values in their production path", () => {
  expect(
    rawCitationKeyProblems(sources, readApiSqlSource, productionWriters),
  ).toEqual([]);
  expect(producerProblems(sources)).toEqual([]);
  expect(boundedPayloadProblems(writers)).toEqual([]);
  for (const writer of writers) {
    const declaration = declarations[writer.id];
    if (!declaration) {
      continue;
    }
    expect(declaration.reason.length).toBeGreaterThan(0);
    if (declaration.disposition === "null") {
      expect(writer.payload).toMatch(
        /citationKey:\s*null|citation_key\s*=\s*NULL/u,
      );
    }
    if (
      declaration.disposition === "copy" &&
      !writer.id.includes("seed-migration-rehearsal")
    ) {
      expect(writer.payload).not.toMatch(
        /\b(?:citationKey|citationText|citedCourtHint|normalizedIdentifierValue)\s*:/u,
      );
    }
  }
});

test("ordinary citation fixtures mint keys through the same owner", () => {
  const fixtures = new Map(
    [...new Bun.Glob("src/**/*.ts").scanSync({ cwd: apiRoot })].flatMap(
      (file) => {
        if (!file.endsWith(".test.ts") && !file.startsWith("src/tests/")) {
          return [];
        }
        const text = readFileSync(path.join(apiRoot, file), "utf-8");
        return text.includes("caseLawCitations") ||
          text.includes("case_law_citations")
          ? [[file, text]]
          : [];
      },
    ),
  );
  expect(rawCitationKeyProblems(fixtures, readApiSqlSource)).toEqual([]);
});

test("citation key writes reject tagged SQL, SQL fragments and their aliases", () => {
  const file = "src/tests/new-citation-fixture.test.ts";
  const cases = [
    'db.update(caseLawCitations).set({citationKey: sql.raw("unsafe")});',
    "db.insert(caseLawCitations).values({citationKey: sql`unsafe`});",
    'import { sql as fragment } from "drizzle-orm"; const original = fragment`unsafe`; const alias = original; const rows = [{citationKey: alias}]; db.insert(caseLawCitations).values(rows);',
    'import { sql as fragment } from "drizzle-orm"; const helper = () => fragment.empty(); db.update(caseLawCitations).set({["citationKey"]: helper()});',
    "const statement = sql`UPDATE case_law_citations AS cited SET citation_key = 123`; db.execute(statement);",
    'const statement = sql`INSERT INTO "case_law_citations" (citation_key) VALUES (123)`; db.execute(statement);',
  ];
  for (const text of cases) {
    expect(rawCitationKeyProblems(new Map([[file, text]]))).toEqual([
      expect.stringMatching(/:raw-sql-citation-key$/u),
    ]);
  }
  expect(
    rawCitationKeyProblems(
      new Map([
        [
          file,
          "const fragment = sql`open`; db.update(caseLawCitations).set({citationKey: citationFixtureKeyOf(otherText), resolutionStatus: fragment});",
        ],
      ]),
    ),
  ).toEqual([]);
});

test("citation key writers check the arguments passed to their parameters", () => {
  const file = "src/tests/new-citation-fixture.test.ts";
  const seed =
    "const seed = (key) => db.insert(caseLawCitations).values({citationKey: key});";
  expect(
    rawCitationKeyProblems(
      new Map([[file, [seed, 'seed(sql.raw("unsafe"));'].join("\n")]]),
    ),
  ).toEqual([expect.stringMatching(/:raw-sql-citation-key$/u)]);
  expect(
    rawCitationKeyProblems(
      new Map([
        [file, [seed, 'seed(citationFixtureKeyOf("other"));'].join("\n")],
      ]),
    ),
  ).toEqual([]);
});

test("citation key writes follow SQL fragments and helper returns across API imports", () => {
  const file = "src/tests/new-citation-fixture.test.ts";
  const modules = new Map([
    [
      "src/lib/raw-citation-input.ts",
      'import { sql as fragment } from "drizzle-orm"; export const rawKey = fragment.raw("unsafe"); export function rawHelper() { return rawKey; }',
    ],
    [
      "src/lib/citation-key-alias.ts",
      'import { rawKey as local } from "./raw-citation-input"; export { local as renamed }; export { rawHelper as keyFromHelper } from "./raw-citation-input.js";',
    ],
    [
      "src/lib/citation-key-exports.ts",
      'export * from "./citation-key-alias";',
    ],
    [
      "src/lib/safe-citation-input.ts",
      'export function readKey() { return "ordinary text"; }',
    ],
  ]);
  const cases = [
    'import { rawKey as alias } from "@/api/lib/raw-citation-input"; db.insert(caseLawCitations).values({ citationKey: alias });',
    'import { rawHelper as keyFor } from "../lib/raw-citation-input.ts"; db.update(caseLawCitations).set({ citationKey: keyFor() });',
    'import { renamed } from "@/api/lib/citation-key-alias"; db.insert(caseLawCitations).values({ citationKey: renamed });',
    'import { keyFromHelper } from "@/api/lib/citation-key-alias"; db.insert(caseLawCitations).values({ citationKey: keyFromHelper() });',
    'import * as keys from "@/api/lib/citation-key-exports"; db.update(caseLawCitations).set({ citationKey: keys.renamed });',
  ];
  for (const text of cases) {
    expect(
      rawCitationKeyProblems(new Map([[file, text]]), (module) =>
        modules.get(module),
      ),
    ).toEqual([expect.stringMatching(/:raw-sql-citation-key$/u)]);
  }
  expect(
    rawCitationKeyProblems(
      new Map([
        [
          file,
          'import { readKey } from "../lib/safe-citation-input"; db.update(caseLawCitations).set({ citationKey: readKey() });',
        ],
      ]),
      (module) => modules.get(module),
    ),
  ).toEqual([]);
});

test("raw citation keys cannot reach another writer through an alias or helper", () => {
  const extractor = "@/api/handlers/case-law/ingestion/citation-extractor";
  const writer = "src/scripts/new-citation-writer.ts";
  const escaped = "src/scripts/new-citation-key-helper.ts";
  expect(
    rawCitationKeyProblems(
      new Map([
        [
          writer,
          `import { bareCitationKey as rawKey } from "${extractor}"; const key = rawKey(text); db.update(caseLawCitations).set({citationKey: key});`,
        ],
        [
          escaped,
          `import { citationKeyOf as rawKey } from "${extractor}"; export const key = rawKey(text);`,
        ],
      ]),
    ),
  ).toEqual([
    `${writer}:module:bareCitationKey`,
    `${escaped}:module:citationKeyOf`,
  ]);
});

test("a producer bypass cannot hide behind a registered writer", () => {
  const rowFile = "src/handlers/case-law/ingestion/pipeline/decision-row.ts";
  const sourceRow = sources.get(rowFile) ?? "";
  const changedSink = sourceRow.replace(
    ".set(set)",
    ".set({citationKey: supplied})",
  );
  expect(changedSink).not.toBe(sourceRow);
  expect(boundedPayloadProblems(discoverWriters(rowFile, changedSink))).toEqual(
    [`${rowFile}:refreshDecisionRowTx:orm-set-caseLawDecisions:1`],
  );
  const file = "src/handlers/case-law/ingestion/pipeline/citations.ts";
  const source = sources.get(file);
  expect(source).toBeDefined();
  if (source === undefined) {
    throw new Error("Citation producer fixture missing");
  }
  for (const [field, input] of [
    ["text", "reference.printed"],
    ["key", "reference.citationKey"],
    ["courtHint", "reference.hints.court"],
    ["normalizedIdentifier", "identifier.normalizedValue"],
  ] as const) {
    const escapedInput = input.replaceAll(".", "\\.");
    const checked = new RegExp(
      `assertCitationStorageField\\(\\s*"${field}",\\s*${escapedInput}\\s*,?\\s*\\)`,
      "u",
    );
    expect(source).toMatch(checked);
    const changed = new Map(sources);
    changed.set(
      file,
      source.replace(checked, () => input),
    );
    expect(producerProblems(changed).length).toBeGreaterThan(0);
  }
  const extractor = "src/handlers/case-law/ingestion/citation-extractor.ts";
  const changed = new Map(sources);
  changed.set(
    extractor,
    (sources.get(extractor) ?? "").replace(
      "boundedCitationKey(caseNumberKeyIn(docketJurisdiction, text))",
      "caseNumberKeyIn(docketJurisdiction, text)",
    ),
  );
  expect(producerProblems(changed).length).toBeGreaterThan(0);
});
