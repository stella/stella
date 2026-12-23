import { panic } from "better-result";
import path from "node:path";

import {
  type CallExpression,
  type Node,
  type ObjectExpression,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree";

/**
 * A download carries every row or says why not. Its code is found by following
 * the calls of each route that declares an audited delivery or is named an
 * export (a text export may answer without a file), so a new export and the
 * helpers it reads through are covered without a list of files.
 */
const AUDITED_DELIVERY_RE = /\bcontentDelivery:\s*\{\s*type:\s*"audited"/u;

const EXPORT_ROUTE_RE =
  /^apps\/api\/src\/handlers\/.*\/export(?:-[\w-]+)?\.ts$/u;
const HANDLER_FACTORY_RE = /\bcreate\w*Handler\(/u;

/** Reads that can stop before the last row. */
const PARTIAL_READS: ReadonlySet<string> = new Set([
  "readBounded",
  "readBoundedByGroup",
  "readCapped",
  "readCappedByGroup",
  "readCursorPage",
  "readLeading",
]);

const PAGED_READ = "readAllPages";

/** The only makers of a complete set; the limit inside them is theirs. */
const COMPLETE_READS: ReadonlySet<string> = new Set(["boundedAll", PAGED_READ]);

/** Shared by every route and not part of what one download carries. */
const OUTSIDE_EXPORT_RE =
  /^apps\/api\/src\/(?:db\/|lib\/(?:db|auth|load|observability|legal-search)\/|lib\/(?:api-handlers|audit-log|auth|limits)(?:\.|-))/u;

export type ExportRead = {
  file: string;
  function: string;
  read: string;
  line: number;
  /** The route file whose download reads through this. */
  route: string;
};

type ImportedName = { file: string; name: string };

type ExportModule = {
  file: string;
  source: string;
  lineOf: (node: Node) => number;
  textOf: (node: Node) => string;
  declarations: ReadonlyMap<string, Node>;
  imports: ReadonlyMap<string, ImportedName>;
};

type ModuleSource = {
  /** Repository path to source text, or undefined when there is no such file. */
  read: (file: string) => string | undefined;
};

const API_ALIAS = "@/api/";
const DEFAULT_EXPORT = "default";

/**
 * A lookup's own limit: one row, or as many rows as it names keys. It cannot
 * cut a set off, since the keys are the set.
 */
const isLookupLimit = (node: Node): boolean => {
  if (node.type === "Literal") {
    return node.value === 1;
  }
  if (node.type === "BinaryExpression") {
    return (
      node.operator === "+" &&
      isLookupLimit(node.left) &&
      isLookupLimit(node.right)
    );
  }
  return (
    node.type === "MemberExpression" &&
    node.property.type === "Identifier" &&
    (node.property.name === "length" || node.property.name === "size")
  );
};

/** The repository path an import of API source names, if it names one. */
const importedFile = (from: string, importer: string): string | undefined => {
  if (from.startsWith(API_ALIAS)) {
    return `apps/api/src/${from.slice(API_ALIAS.length)}.ts`;
  }
  return from.startsWith(".")
    ? `${path.posix.join(path.posix.dirname(importer), from)}.ts`
    : undefined;
};

const calledName = (node: CallExpression): string | undefined => {
  const { callee } = node;
  if (callee.type === "Identifier") {
    return callee.name;
  }
  return callee.type === "MemberExpression" &&
    callee.property.type === "Identifier"
    ? callee.property.name
    : undefined;
};

const parseModule = (
  file: string,
  { read }: ModuleSource,
): ExportModule | undefined => {
  const source = read(file);
  if (source === undefined) {
    return undefined;
  }
  const parsed = parseSource(file, source);
  const declarations = new Map<string, Node>();
  const imports = new Map<string, ImportedName>();
  const declare = (node: Node) => {
    if (node.type === "FunctionDeclaration" && node.id !== null) {
      declarations.set(node.id.name, node);
      return;
    }
    if (node.type === "VariableDeclaration") {
      for (const { id, init } of node.declarations) {
        if (id.type === "Identifier" && init !== null) {
          declarations.set(id.name, init);
        }
      }
    }
  };
  for (const statement of parsed.program.body) {
    switch (statement.type) {
      case "ImportDeclaration": {
        const target = importedFile(statement.source.value, file);
        if (statement.importKind === "type" || target === undefined) {
          break;
        }
        for (const specifier of statement.specifiers) {
          if (specifier.type === "ImportSpecifier") {
            imports.set(specifier.local.name, {
              file: target,
              name:
                specifier.imported.type === "Identifier"
                  ? specifier.imported.name
                  : specifier.imported.value,
            });
          } else if (specifier.type === "ImportDefaultSpecifier") {
            imports.set(specifier.local.name, {
              file: target,
              name: DEFAULT_EXPORT,
            });
          }
        }
        break;
      }
      case "ExportNamedDeclaration":
        if (statement.declaration !== null) {
          declare(statement.declaration);
        }
        break;
      case "ExportDefaultDeclaration":
        declarations.set(DEFAULT_EXPORT, statement.declaration);
        break;
      default:
        declare(statement);
    }
  }
  return {
    file,
    source,
    textOf: (node) => source.slice(node.start, node.end),
    lineOf: (node) => parsed.locate(node.start).line,
    declarations,
    imports,
  };
};

/** The limits a relational read passes, its eager-loaded relations included. */
const relationalLimits = (options: ObjectExpression): Node[] => {
  const limits: Node[] = [];
  walk(options, (node) => {
    if (
      node.type === "Property" &&
      node.key.type === "Identifier" &&
      node.key.name === "limit" &&
      !isLookupLimit(node.value)
    ) {
      limits.push(node.value);
    }
    return undefined;
  });
  return limits;
};

type DeclarationReads = {
  partial: { read: string; node: Node }[];
  references: string[];
};

const readsOf = (declaration: Node): DeclarationReads => {
  const partial: DeclarationReads["partial"] = [];
  const references: string[] = [];
  const inspect = (root: Node, insideOwner: boolean) => {
    walk(root, (node) => {
      if (node.type === "Identifier") {
        references.push(node.name);
        return undefined;
      }
      if (node.type !== "CallExpression") {
        return undefined;
      }
      const called = calledName(node);
      if (called === undefined) {
        return undefined;
      }
      const partialRead = PARTIAL_READS.has(called);
      if ((partialRead || COMPLETE_READS.has(called)) && node !== root) {
        if (partialRead) {
          partial.push({ read: called, node });
        }
        // The owner passes the limit; the query inside only receives it.
        inspect(node, true);
        return "skip-children";
      }
      const argument = node.arguments.at(0);
      if (insideOwner || argument === undefined) {
        return undefined;
      }
      if (
        called === "limit" &&
        node.callee.type === "MemberExpression" &&
        !isLookupLimit(argument)
      ) {
        partial.push({ read: "limit", node });
      }
      if (called === "findMany" && argument.type === "ObjectExpression") {
        for (const limit of relationalLimits(argument)) {
          partial.push({ read: "limit", node: limit });
        }
      }
      return undefined;
    });
  };
  inspect(declaration, false);
  return { partial, references };
};

const isExportRoute = (file: string, source: string): boolean =>
  EXPORT_ROUTE_RE.test(file) && HANDLER_FACTORY_RE.test(source);

/** Where a route's download starts: its audited handler, or all of an export. */
const deliveringNames = ({
  file,
  source,
  declarations,
  textOf,
}: ExportModule): string[] => {
  if (isExportRoute(file, source)) {
    return [...declarations.keys()];
  }
  const configs = new Set(
    [...declarations].flatMap(([name, node]) =>
      AUDITED_DELIVERY_RE.test(textOf(node)) ? [name] : [],
    ),
  );
  return [...declarations].flatMap(([name, node]) =>
    configs.has(name) ||
    readsOf(node).references.some((reference) => configs.has(reference))
      ? [name]
      : [],
  );
};

type ExportFilesOptions = ModuleSource & { files: readonly string[] };

const createModuleReader = ({ read }: ModuleSource) => {
  const modules = new Map<string, ExportModule | undefined>();
  return (file: string) => {
    if (!modules.has(file)) {
      modules.set(file, parseModule(file, { read }));
    }
    return modules.get(file);
  };
};

const exportRoutes = ({ files, read }: ExportFilesOptions): string[] =>
  files.filter((file) => {
    const source = read(file);
    return (
      source !== undefined &&
      (AUDITED_DELIVERY_RE.test(source) || isExportRoute(file, source))
    );
  });

type ExportCode = {
  owner: ExportModule;
  name: string;
  reads: DeclarationReads;
};

type ExportCodeOptions = {
  route: string;
  moduleOf: (file: string) => ExportModule | undefined;
  /** Declarations already followed; they are not returned again. */
  visited: Set<string>;
};

/** Every declaration the download of `route` runs through. */
const exportCode = ({
  route,
  moduleOf,
  visited,
}: ExportCodeOptions): ExportCode[] => {
  const code: ExportCode[] = [];
  const routeModule = moduleOf(route) ?? panic("An export route has a source");
  const pending = deliveringNames(routeModule).map((name) => ({
    file: route,
    name,
  }));
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const key = `${next.file}::${next.name}`;
    const owner = moduleOf(next.file);
    const declaration = owner?.declarations.get(next.name);
    if (visited.has(key) || owner === undefined || !declaration) {
      continue;
    }
    visited.add(key);
    const reads = readsOf(declaration);
    code.push({ owner, name: next.name, reads });
    for (const name of new Set(reads.references)) {
      const imported = owner.imports.get(name);
      if (imported !== undefined) {
        if (!OUTSIDE_EXPORT_RE.test(imported.file)) {
          pending.push(imported);
        }
      } else if (owner.declarations.has(name)) {
        pending.push({ file: next.file, name });
      }
    }
  }
  return code;
};

/** Every read a download reaches that can leave rows out. */
export const findExportReads = (options: ExportFilesOptions): ExportRead[] => {
  const moduleOf = createModuleReader(options);
  const visited = new Set<string>();
  return exportRoutes(options).flatMap((route) =>
    exportCode({ route, moduleOf, visited }).flatMap(({ owner, name, reads }) =>
      reads.partial.map(({ read, node }) => ({
        file: owner.file,
        function: name,
        read,
        line: owner.lineOf(node),
        route,
      })),
    ),
  );
};

/** The exports that read page by page, so a page border can lose a row. */
export const pagedExportRoutes = (options: ExportFilesOptions): string[] => {
  const moduleOf = createModuleReader(options);
  return exportRoutes(options)
    .filter((route) =>
      exportCode({ route, moduleOf, visited: new Set() }).some(({ reads }) =>
        reads.references.includes(PAGED_READ),
      ),
    )
    .toSorted();
};

export type ExportReadWaiver = {
  file: string;
  function: string;
  /** Why this read may stop early. */
  reason: string;
  /** What the person who asked for the file is told past the limit. */
  told: string;
  /**
   * Code the reason rests on: the limit with its value, and the check that
   * acts on it. Changing either asks for the waiver to be judged again.
   */
  holds: { file: string; text: string }[];
};

const isHold = (value: unknown): value is ExportReadWaiver["holds"][number] =>
  typeof value === "object" &&
  value !== null &&
  "file" in value &&
  isText(value.file) &&
  "text" in value &&
  isText(value.text);

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isExportReadWaiver = (value: unknown): value is ExportReadWaiver =>
  typeof value === "object" &&
  value !== null &&
  "file" in value &&
  isText(value.file) &&
  "function" in value &&
  isText(value.function) &&
  "reason" in value &&
  isText(value.reason) &&
  "told" in value &&
  isText(value.told) &&
  "holds" in value &&
  Array.isArray(value.holds) &&
  value.holds.length > 0 &&
  value.holds.every(isHold);

export const parseExportReadWaivers = (
  text: string,
  label: string,
): ExportReadWaiver[] => {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed) && parsed.every(isExportReadWaiver)
    ? parsed
    : panic(
        `${label} must list a file, function, reason, told and holds for each read`,
      );
};

export const exportReadWaiverKeys = (text: string, label: string): string[] =>
  parseExportReadWaivers(text, label).map(waiverKey);

const waiverKey = (read: Pick<ExportReadWaiver, "file" | "function">) =>
  `${read.file}::${read.function}`;

const COMPLETE_ROWS_PROOF = "isCompleteWithin";
const COMPLETE_ROWS_OWNERS: ReadonlySet<string> = new Set([
  "apps/api/src/lib/db/bounded-all.ts",
  "apps/api/src/lib/db/complete-rows.ts",
  "apps/api/src/lib/db/read-all-pages.ts",
]);

/** Files that declare a set complete without being an owner of that proof. */
export const completeRowsProofErrors = (
  sources: ReadonlyMap<string, string>,
): string[] =>
  [...sources].flatMap(([file, source]) =>
    source.includes(COMPLETE_ROWS_PROOF) && !COMPLETE_ROWS_OWNERS.has(file)
      ? [
          `${file}: only readAllPages and boundedAll prove that a set is complete; read through them.`,
        ]
      : [],
  );

/** Waivers whose limit or check is no longer the code they were judged on. */
export const waiverHoldErrors = (
  waivers: readonly ExportReadWaiver[],
  read: (file: string) => string | undefined,
): string[] =>
  waivers.flatMap((waiver) =>
    waiver.holds.flatMap(({ file, text }) =>
      read(file)?.includes(text) === true
        ? []
        : [
            `${waiverKey(waiver)}: ${file} no longer says \`${text}\`; judge the waiver again.`,
          ],
    ),
  );

/** Reads without a waiver, and waivers without a read. */
export const exportReadErrors = (
  found: readonly ExportRead[],
  waivers: readonly ExportReadWaiver[],
): string[] => {
  const waived = new Set(waivers.map(waiverKey));
  const read = new Set(found.map(waiverKey));
  return [
    ...found.flatMap((item) =>
      waived.has(waiverKey(item))
        ? []
        : [
            `${item.file}:${String(item.line)}: ${item.read} in ${item.function} can leave rows out of the file ${item.route} delivers. Read every row with readAllPages, or with boundedAll where a write cap or key bounds the set.`,
          ],
    ),
    ...waivers.flatMap((waiver) =>
      read.has(waiverKey(waiver))
        ? []
        : [`${waiverKey(waiver)}: remove the stale export waiver.`],
    ),
  ];
};
