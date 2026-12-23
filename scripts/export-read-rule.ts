import { panic } from "better-result";
import path from "node:path";

import { pushEach } from "@stll/collections";

import {
  type CallExpression,
  type Node,
  type ObjectExpression,
  parseSource,
  TS_TYPE_NODES,
  walk,
} from "../packages/scripts/src/syntax-tree";

/**
 * A download carries every row or says why not. Its code is found by following
 * the calls of each route that declares an audited delivery or is named an
 * export (a text export may answer without a file), so a new export and the
 * helpers it reads through are covered without a list of files.
 */
const AUDITED_DELIVERY_RE =
  /\bcontentDelivery:\s*\{[^{}]*\btype:\s*["']audited["']/u;

const EXPORT_ROUTE_RE =
  /^apps\/api\/src\/handlers\/.*\/(?:[\w-]+-)?export(?:-[\w-]+)?\.ts$/u;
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

const PAGED_READS = ["readAllPages", "walkAuditLogPages"] as const;

const PAGED_READ_OWNER = "apps/api/src/lib/db/read-all-pages.ts";

/** The only makers of a complete set, by the file that owns each. */
const COMPLETE_READ_OWNERS: ReadonlyMap<string, string> = new Map([
  ["boundedAll", "apps/api/src/lib/db/bounded-all.ts"],
  ...PAGED_READS.map((name) => [name, PAGED_READ_OWNER] as const),
]);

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
  /** `import * as local`: the file whose members `local` names. */
  namespaces: ReadonlyMap<string, string>;
  /** Names exported from a list, under what they stand for. */
  forwarded: ReadonlyMap<string, ImportedName>;
  /** Files whose every export this one passes on. */
  forwardedFiles: readonly string[];
};

type ModuleSource = {
  /** Repository path to source text, or undefined when there is no such file. */
  read: (file: string) => string | undefined;
};

const API_ALIAS = "@/api/";
const DEFAULT_EXPORT = "default";

/**
 * A list of names as the code spells it, copies of it included. Undefined for
 * a list that is not a plain name.
 */
const listName = (node: Node | undefined): string | undefined => {
  switch (node?.type) {
    case "Identifier":
      return node.name;
    case "ArrayExpression": {
      const only = node.elements.length === 1 ? node.elements.at(0) : undefined;
      return only?.type === "SpreadElement"
        ? listName(only.argument)
        : undefined;
    }
    case "MemberExpression": {
      const object = listName(node.object);
      return object === undefined || node.property.type !== "Identifier"
        ? undefined
        : `${object}.${node.property.name}`;
    }
    // A key read off each row of a list: as many keys as rows.
    case "CallExpression":
      return node.callee.type === "MemberExpression" &&
        calledName(node) === "map"
        ? listName(node.callee.object)
        : undefined;
    default:
      return undefined;
  }
};

/** The lists a declaration's reads look their rows up by. */
const lookupKeys = (declaration: Node): ReadonlySet<string> => {
  const keys = new Set<string>();
  walk(declaration, (node) => {
    const list =
      node.type === "CallExpression" && calledName(node) === "inArray"
        ? listName(node.arguments.at(1))
        : undefined;
    const relational =
      node.type === "Property" &&
      node.key.type === "Identifier" &&
      node.key.name === "in"
        ? listName(node.value)
        : undefined;
    for (const name of [list, relational]) {
      if (name !== undefined) {
        keys.add(name);
      }
    }
    return undefined;
  });
  return keys;
};

/**
 * A lookup's own limit: one row, or as many rows as it names keys. It cannot
 * cut a set off, since the keys are the set.
 */
const isLookupLimit = (node: Node, keys: ReadonlySet<string>): boolean => {
  if (node.type === "Literal") {
    return node.value === 1;
  }
  if (node.type === "BinaryExpression") {
    // One more, to tell a second match from the only one.
    return (
      node.operator === "+" &&
      node.left.type !== "BinaryExpression" &&
      isLookupLimit(node.left, keys) &&
      node.right.type === "Literal" &&
      node.right.value === 1
    );
  }
  return (
    node.type === "MemberExpression" &&
    node.property.type === "Identifier" &&
    (node.property.name === "length" || node.property.name === "size") &&
    keys.has(listName(node.object) ?? "")
  );
};

/**
 * The repository path an import of API source names, if it names one. A
 * package import is none: packages hold no database reads.
 */
const importedFile = (
  from: string,
  importer: string,
  { read }: ModuleSource,
): string | undefined => {
  const target = from.startsWith(API_ALIAS)
    ? `apps/api/src/${from.slice(API_ALIAS.length)}`
    : path.posix.join(path.posix.dirname(importer), from);
  if (!from.startsWith(API_ALIAS) && !from.startsWith(".")) {
    return undefined;
  }
  if (target.endsWith(".ts")) {
    return target;
  }
  const index = `${target}/index.ts`;
  return read(`${target}.ts`) === undefined && read(index) !== undefined
    ? index
    : `${target}.ts`;
};

const exportedName = (
  node:
    { type: "Identifier"; name: string } | { type: "Literal"; value: string },
): string => (node.type === "Identifier" ? node.name : node.value);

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
  modules: ModuleSource,
): ExportModule | undefined => {
  const source = modules.read(file);
  if (source === undefined) {
    return undefined;
  }
  const parsed = parseSource(file, source);
  const declarations = new Map<string, Node>();
  const imports = new Map<string, ImportedName>();
  const namespaces = new Map<string, string>();
  const forwarded = new Map<string, ImportedName>();
  const forwardedFiles: string[] = [];
  const declare = (node: Node) => {
    if (
      (node.type === "FunctionDeclaration" ||
        node.type === "ClassDeclaration") &&
      node.id !== null
    ) {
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
        const target = importedFile(statement.source.value, file, modules);
        if (statement.importKind === "type" || target === undefined) {
          break;
        }
        for (const specifier of statement.specifiers) {
          if (specifier.type === "ImportSpecifier") {
            imports.set(specifier.local.name, {
              file: target,
              name: exportedName(specifier.imported),
            });
          } else if (specifier.type === "ImportDefaultSpecifier") {
            imports.set(specifier.local.name, {
              file: target,
              name: DEFAULT_EXPORT,
            });
          } else {
            namespaces.set(specifier.local.name, target);
          }
        }
        break;
      }
      case "ExportNamedDeclaration":
        if (statement.declaration !== null) {
          declare(statement.declaration);
          break;
        }
        for (const { local, exported } of statement.specifiers) {
          if (
            statement.source === null &&
            exportedName(local) === exportedName(exported)
          ) {
            // The name stands for its own declaration or import.
            continue;
          }
          const target =
            statement.source === null
              ? file
              : importedFile(statement.source.value, file, modules);
          if (target !== undefined) {
            forwarded.set(exportedName(exported), {
              file: target,
              name: exportedName(local),
            });
          }
        }
        break;
      case "ExportAllDeclaration": {
        const target = importedFile(statement.source.value, file, modules);
        if (target !== undefined) {
          forwardedFiles.push(target);
        }
        break;
      }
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
    namespaces,
    forwarded,
    forwardedFiles,
  };
};

/** The limits a relational read passes, its eager-loaded relations included. */
const relationalLimits = (
  options: ObjectExpression,
  keys: ReadonlySet<string>,
): Node[] => {
  const limits: Node[] = [];
  walk(options, (node) => {
    if (
      node.type === "Property" &&
      node.key.type === "Identifier" &&
      node.key.name === "limit" &&
      !isLookupLimit(node.value, keys)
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
  /** Members read from a namespace import, by the file that owns them. */
  members: ImportedName[];
};

type ModuleNames = Pick<ExportModule, "imports" | "namespaces">;

/** What a call names: its import's own name, whatever it is called here. */
const calledRead = (
  node: CallExpression,
  { imports, namespaces }: ModuleNames,
): { name: string; file: string | undefined } | undefined => {
  const name = calledName(node);
  if (name === undefined) {
    return undefined;
  }
  const { callee } = node;
  if (callee.type === "Identifier") {
    return imports.get(name) ?? { name, file: undefined };
  }
  return {
    name,
    file:
      callee.type === "MemberExpression" && callee.object.type === "Identifier"
        ? namespaces.get(callee.object.name)
        : undefined,
  };
};

/** The name stands for a property here, not for a binding. */
const isPropertyName = (node: Node, parent: Node | undefined): boolean =>
  (parent?.type === "MemberExpression" &&
    parent.property === node &&
    !parent.computed) ||
  (parent?.type === "Property" &&
    parent.key === node &&
    !parent.computed &&
    !parent.shorthand);

const isCallback = (node: Node) =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";

/** The names a complete read hands to its callbacks, its limit among them. */
const callbackParameters = (owner: CallExpression): ReadonlySet<string> => {
  const names = new Set<string>();
  walk(owner, (node) => {
    if (isCallback(node)) {
      for (const parameter of node.params) {
        if (parameter.type === "Identifier") {
          names.add(parameter.name);
        }
      }
    }
    return undefined;
  });
  return names;
};

const SQL_LIMIT_RE = /\b(?:LIMIT|FETCH\s+(?:FIRST|NEXT))\s*$/iu;
const SQL_FIXED_LIMIT_RE = /\b(?:LIMIT|FETCH\s+(?:FIRST|NEXT))\s+(?!1\b)\d/iu;

/** A `sql` text that limits its rows to anything but one row or its keys. */
const limitsSql = (
  node: Node,
  isAllowedLimit: (limit: Node) => boolean,
): boolean => {
  if (node.type !== "TaggedTemplateExpression") {
    return false;
  }
  const { quasis, expressions } = node.quasi;
  return quasis.some(({ value }, index) => {
    if (SQL_FIXED_LIMIT_RE.test(value.raw)) {
      return true;
    }
    const next = expressions.at(index);
    return (
      next !== undefined &&
      SQL_LIMIT_RE.test(value.raw) &&
      !isAllowedLimit(next)
    );
  });
};

const readsOf = (declaration: Node, names: ModuleNames): DeclarationReads => {
  const partial: DeclarationReads["partial"] = [];
  const references: string[] = [];
  const members: ImportedName[] = [];
  const keys = lookupKeys(declaration);
  /** `given` holds what the enclosing complete read passes its callbacks. */
  const inspect = (root: Node, given: ReadonlySet<string>) => {
    const isGiven = (node: Node) =>
      node.type === "Identifier" && given.has(node.name);
    walk(root, (node, ancestors) => {
      if (node.type in TS_TYPE_NODES) {
        return "skip-children";
      }
      const parent = ancestors.at(-1);
      if (node.type === "Identifier") {
        if (!isPropertyName(node, parent)) {
          references.push(node.name);
        }
        return undefined;
      }
      if (
        node.type === "MemberExpression" &&
        node.object.type === "Identifier" &&
        node.property.type === "Identifier"
      ) {
        const file = names.namespaces.get(node.object.name);
        if (file !== undefined) {
          members.push({ file, name: node.property.name });
        }
      }
      if (
        limitsSql(node, (limit) => isLookupLimit(limit, keys) || isGiven(limit))
      ) {
        partial.push({ read: "LIMIT", node });
      }
      if (node.type !== "CallExpression") {
        return undefined;
      }
      const called = calledRead(node, names);
      if (called === undefined) {
        return undefined;
      }
      if (node !== root) {
        if (PARTIAL_READS.has(called.name)) {
          partial.push({ read: called.name, node });
          // Its limit is the one already listed.
          inspect(node, callbackParameters(node));
          return "skip-children";
        }
        if (
          called.file !== undefined &&
          COMPLETE_READ_OWNERS.get(called.name) === called.file
        ) {
          inspect(node, callbackParameters(node));
          return "skip-children";
        }
      }
      const argument = node.arguments.at(0);
      if (argument === undefined) {
        return undefined;
      }
      if (
        called.name === "limit" &&
        node.callee.type === "MemberExpression" &&
        !isLookupLimit(argument, keys) &&
        !isGiven(argument)
      ) {
        partial.push({ read: "limit", node });
      }
      if (called.name === "findMany") {
        if (argument.type !== "ObjectExpression") {
          // Options built elsewhere may carry a limit.
          partial.push({ read: "findMany", node });
          return undefined;
        }
        for (const limit of relationalLimits(argument, keys)) {
          if (!isGiven(limit)) {
            partial.push({ read: "limit", node: limit });
          }
        }
      }
      return undefined;
    });
  };
  inspect(declaration, new Set());
  return { partial, references, members };
};

const isExportRoute = (file: string, source: string): boolean =>
  EXPORT_ROUTE_RE.test(file) && HANDLER_FACTORY_RE.test(source);

/** Where a route's download starts: its audited handler, or all of an export. */
const deliveringNames = (module: ExportModule): string[] => {
  const { file, source, declarations, textOf } = module;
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
    readsOf(node, module).references.some((reference) => configs.has(reference))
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
    if (visited.has(key) || owner === undefined) {
      continue;
    }
    visited.add(key);
    if (declaration === undefined) {
      const forwarded =
        owner.forwarded.get(next.name) ?? owner.imports.get(next.name);
      pushEach(
        pending,
        forwarded === undefined
          ? owner.forwardedFiles.map((file) => ({ file, name: next.name }))
          : [forwarded],
      );
      continue;
    }
    const reads = readsOf(declaration, owner);
    code.push({ owner, name: next.name, reads });
    pushEach(
      pending,
      reads.members.filter(({ file }) => !OUTSIDE_EXPORT_RE.test(file)),
    );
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
      exportCode({ route, moduleOf, visited: new Set() }).some(
        ({ owner, reads }) =>
          [
            ...reads.references.map((name) => owner.imports.get(name)),
            ...reads.members,
          ].some(
            (read) =>
              read?.file === PAGED_READ_OWNER &&
              PAGED_READS.some((name) => name === read.name),
          ),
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

const namesProof = (file: string, source: string): boolean => {
  if (!source.includes(COMPLETE_ROWS_PROOF)) {
    return false;
  }
  const named = { found: false };
  walk(parseSource(file, source).program, (node) => {
    if (node.type === "Identifier" && node.name === COMPLETE_ROWS_PROOF) {
      named.found = true;
    }
    return undefined;
  });
  return named.found;
};

/** Files that declare a set complete without being an owner of that proof. */
export const completeRowsProofErrors = (
  sources: ReadonlyMap<string, string>,
): string[] =>
  [...sources].flatMap(([file, source]) =>
    !COMPLETE_ROWS_OWNERS.has(file) && namesProof(file, source)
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
