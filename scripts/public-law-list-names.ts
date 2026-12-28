import {
  type Node,
  parseSource,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree";

/** The one function that computes a surface's country list. */
const LIST_OWNER = "publicCountriesFor";

/** Stands for a read whose surface the source does not state. */
export const UNRESOLVED_SURFACE = "unresolved";

/**
 * The exported names that read one surface's country list, with that surface,
 * and the exported objects that hold a list per surface.
 */
export type PublicLawListNames = {
  lists: ReadonlyMap<string, string>;
  tables: ReadonlySet<string>;
};

/** Local names of imports, with the name their module exports. */
const renamedImports = (program: Node) => {
  const names = new Map<string, string>();
  walk(program, (node) => {
    if (node.type === "ImportSpecifier") {
      names.set(
        node.local.name,
        node.imported.type === "Identifier"
          ? node.imported.name
          : node.imported.value,
      );
    }
  });
  return names;
};

/** The surface a call to the list owner names, when it names one. */
const ownerCallSurface = (parent: Node | undefined, callee: Node) => {
  if (parent?.type !== "CallExpression" || parent.callee !== callee) {
    return UNRESOLVED_SURFACE;
  }
  const surface = parent.arguments.at(1);
  return surface?.type === "Literal" && typeof surface.value === "string"
    ? surface.value
    : UNRESOLVED_SURFACE;
};

/**
 * Derives the names from the modules that define them, so an alias counts as
 * soon as it exists. An export that reads the lists of several surfaces takes
 * its surface from the caller; only an exported object counts as a table.
 */
export const publicLawListNames = (
  sources: readonly string[],
): PublicLawListNames => {
  type Declared = { surfaces: Set<string>; reads: Set<string> };
  const declared = new Map<string, Declared>();
  const exported = new Set<string>();
  const objects = new Set<string>();
  for (const [index, source] of sources.entries()) {
    const { program } = parseSource("public-law-lists.ts", source);
    const imports = renamedImports(program);
    // A local name is private to its module; an export is shared by name.
    const exportNames = new Set(
      program.body.flatMap((statement) =>
        statement.type === "ExportNamedDeclaration" &&
        statement.declaration?.type === "VariableDeclaration"
          ? statement.declaration.declarations.flatMap(({ id }) =>
              id.type === "Identifier" ? [id.name] : [],
            )
          : [],
      ),
    );
    const localNames = new Set<string>();
    walk(program, (node) => {
      if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
        localNames.add(node.id.name);
      }
    });
    const key = (name: string) =>
      localNames.has(name) && !exportNames.has(name)
        ? `${String(index)}:${name}`
        : (imports.get(name) ?? name);
    for (const statement of program.body) {
      const declaration =
        statement.type === "ExportNamedDeclaration"
          ? statement.declaration
          : statement;
      if (declaration?.type !== "VariableDeclaration") {
        continue;
      }
      for (const { id, init } of declaration.declarations) {
        if (id.type !== "Identifier" || init === null) {
          continue;
        }
        const name = key(id.name);
        const entry: Declared = declared.get(name) ?? {
          surfaces: new Set(),
          reads: new Set(),
        };
        declared.set(name, entry);
        if (exportNames.has(id.name)) {
          exported.add(name);
          let value: Node = init;
          while (
            value.type === "TSAsExpression" ||
            value.type === "TSSatisfiesExpression"
          ) {
            value = value.expression;
          }
          if (value.type === "ObjectExpression") {
            objects.add(name);
          }
        }
        walk(init, (node, ancestors) => {
          if (node.type !== "Identifier") {
            return;
          }
          if ((imports.get(node.name) ?? node.name) === LIST_OWNER) {
            entry.surfaces.add(ownerCallSurface(ancestors.at(-1), node));
          } else {
            entry.reads.add(key(node.name));
          }
        });
      }
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const { surfaces, reads } of declared.values()) {
      const before = surfaces.size;
      for (const read of reads) {
        for (const surface of declared.get(read)?.surfaces ?? []) {
          surfaces.add(surface);
        }
      }
      changed ||= surfaces.size > before;
    }
  }
  const lists = new Map<string, string>();
  const tables = new Set<string>();
  for (const name of exported) {
    const surfaces = [...(declared.get(name)?.surfaces ?? [])];
    const [only] = surfaces;
    if (surfaces.length === 1 && only !== undefined) {
      lists.set(name, only);
    } else if (surfaces.length > 1 && objects.has(name)) {
      tables.add(name);
    }
  }
  return { lists, tables };
};

/** The surface a mention of a table selects by a fixed key. */
const tableReadSurface = (node: Node, ancestors: readonly Node[]) => {
  let expression = node;
  let depth = ancestors.length - 1;
  let parent = ancestors.at(depth);
  // `lists.TABLE.pages`: the table is itself a property of its namespace.
  if (
    parent?.type === "MemberExpression" &&
    parent.property === node &&
    !parent.computed
  ) {
    expression = parent;
    depth -= 1;
    parent = depth >= 0 ? ancestors.at(depth) : undefined;
  }
  return parent?.type === "MemberExpression" && parent.object === expression
    ? (staticPropertyName({
        computed: parent.computed,
        key: parent.property,
      }) ?? UNRESOLVED_SURFACE)
    : UNRESOLVED_SURFACE;
};

/** The surfaces whose country lists a source file reads by name. */
export const publicLawListReads = (
  file: string,
  source: string,
  { lists, tables }: PublicLawListNames,
): ReadonlySet<string> => {
  const surfaces = new Set<string>();
  const known = [LIST_OWNER, ...lists.keys(), ...tables];
  if (!known.some((name) => source.includes(name))) {
    return surfaces;
  }
  const { program } = parseSource(file, source);
  const imports = renamedImports(program);
  walk(program, (node, ancestors) => {
    if (node.type !== "Identifier") {
      return;
    }
    const parent = ancestors.at(-1);
    // An import is not a read, and a type carries no country.
    if (parent?.type === "ImportSpecifier" || parent?.type === "TSTypeQuery") {
      return;
    }
    const name = imports.get(node.name) ?? node.name;
    const list = lists.get(name);
    if (list !== undefined) {
      surfaces.add(list);
    } else if (name === LIST_OWNER) {
      surfaces.add(ownerCallSurface(parent, node));
    } else if (tables.has(name)) {
      surfaces.add(tableReadSurface(node, ancestors));
    }
  });
  return surfaces;
};
