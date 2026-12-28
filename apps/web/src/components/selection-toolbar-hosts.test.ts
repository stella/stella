import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";
import {
  type ParsedSource,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

const sourceRoot = path.resolve(import.meta.dirname, "..");
const primitive = path.join(sourceRoot, "components/selection-toolbar.tsx");
const modules = [...new Bun.Glob("**/*.tsx").scanSync({ cwd: sourceRoot })]
  .filter((file) => !file.endsWith(".test.tsx"))
  .map((file) => ({
    file: path.join(sourceRoot, file),
    text: readFileSync(path.join(sourceRoot, file), "utf-8"),
  }));
const resolveImport = (owner: string, specifier: string) =>
  specifier.startsWith("@/")
    ? path.join(sourceRoot, `${specifier.slice(2)}.tsx`)
    : path.resolve(path.dirname(owner), `${specifier}.tsx`);

type ToolbarMount = {
  file: string;
  component: string;
  props: readonly string[];
};
const mountCache = new Map<string, ToolbarMount[]>();
const trees = new Map<string, ParsedSource>();
/** Named imports (type-only included) as local name -> exported name. */
const namedImportsFrom = (
  tree: ParsedSource,
  matches: (specifier: string) => boolean,
): Map<string, string> => {
  const names = new Map<string, string>();
  for (const statement of tree.module.staticImports) {
    if (!matches(statement.moduleRequest.value)) {
      continue;
    }
    for (const entry of statement.entries) {
      // Named bindings carry their exported name; default and namespace
      // bindings carry none.
      if (entry.importName.name !== null) {
        names.set(entry.localName.value, entry.importName.name);
      }
    }
  }
  return names;
};
const mountsOf = (target: string): ToolbarMount[] => {
  const cached = mountCache.get(target);
  if (cached !== undefined) {
    return cached;
  }
  const mounts: ToolbarMount[] = [];
  for (const { file, text } of modules) {
    if (!text.includes(path.basename(target, ".tsx"))) {
      continue;
    }
    const tree = trees.get(file) ?? parseSource(file, text);
    trees.set(file, tree);
    const importedNames = namedImportsFrom(
      tree,
      (specifier) => resolveImport(file, specifier) === target,
    );
    walk(tree.program, (node, ancestors) => {
      if (
        node.type !== "JSXOpeningElement" ||
        node.name.type !== "JSXIdentifier" ||
        !importedNames.has(node.name.name)
      ) {
        return;
      }
      let component = "";
      for (const owner of ancestors.toReversed()) {
        // Local content components can sit behind an exported boundary.
        // The mounting function owns the toolbar regardless of its exports.
        if (
          owner.type === "VariableDeclarator" &&
          owner.id.type === "Identifier" &&
          (owner.init?.type === "ArrowFunctionExpression" ||
            owner.init?.type === "FunctionExpression")
        ) {
          component = owner.id.name;
          break;
        }
        if (owner.type === "FunctionDeclaration") {
          component = owner.id?.name ?? "";
          break;
        }
      }
      mounts.push({
        file,
        component,
        props: node.attributes.flatMap((attribute) =>
          attribute.type === "JSXAttribute"
            ? [tree.sourceText.slice(attribute.name.start, attribute.name.end)]
            : [],
        ),
      });
    });
  }
  mountCache.set(target, mounts);
  return mounts;
};

const wrappers = mountsOf(primitive);
const discoveredHosts = wrappers.flatMap(({ file }) => mountsOf(file));
const hosts = discoveredHosts.filter(
  (host, index) =>
    discoveredHosts.findIndex(
      (candidate) =>
        candidate.file === host.file && candidate.component === host.component,
    ) === index,
);
test("every discovered selection toolbar mount supplies its own clipping boundary", () => {
  expect(wrappers.length).toBeGreaterThan(0);
  // Branches can mount the primitive more than once in the same owner.
  // Compare owners while still checking every primitive mount below.
  const wrapperOwners = wrappers.filter(
    (wrapper, index) =>
      wrappers.findIndex(
        (candidate) =>
          candidate.file === wrapper.file &&
          candidate.component === wrapper.component,
      ) === index,
  );
  expect(hosts.length).toBeGreaterThan(wrapperOwners.length);
  for (const wrapper of wrappers) {
    expect(wrapper.component).not.toBe("");
    expect(wrapper.props).toContain("anchorRect");
    expect(wrapper.props).toContain("boundaryRect");
    const tree = trees.get(wrapper.file);
    expect(tree).toBeDefined();
    const canonicalNames = new Set<string>();
    if (tree !== undefined) {
      for (const [local, exported] of namedImportsFrom(
        tree,
        (specifier) => specifier === "@/components/selection-toolbar.logic",
      )) {
        if (exported === "selectionToolbarAnchor") {
          canonicalNames.add(local);
        }
      }
    }
    expect(canonicalNames.size).toBeGreaterThan(0);
    let callsSharedAnchor = false;
    if (tree !== undefined) {
      walk(tree.program, (node) => {
        if (
          node.type === "CallExpression" &&
          node.callee.type === "Identifier" &&
          canonicalNames.has(node.callee.name)
        ) {
          callsSharedAnchor = true;
        }
      });
    }
    expect(callsSharedAnchor).toBe(true);
    expect(
      hosts.some((host) =>
        mountsOf(wrapper.file).some((consumer) => consumer.file === host.file),
      ),
    ).toBe(true);
  }
});

for (const host of hosts) {
  test(`${repoRelativePath(sourceRoot, host.file)}: ${host.component} inherits the shared bounded selection toolbar`, () => {
    expect(host.component).not.toBe("");
    expect(
      wrappers.some((wrapper) =>
        mountsOf(wrapper.file).some(
          (consumer) =>
            consumer.file === host.file &&
            consumer.component === host.component,
        ),
      ),
    ).toBe(true);
  });
}

// A selection bar's Copy acts on the reader's selected words, so the reader's
// own copy of them (Cmd+C) must confirm it too. `useSelectionCopyControl`
// confirms that; a value control (`CopyControl`, `useCopyControl`) in a bar
// or in a component the bar renders would confirm only an exact match of a
// fixed value, never the words the bar is showing for.
const selectionCopyOwner = path.join(sourceRoot, "components/copy-control.tsx");
const CLICK_ONLY_COPY: readonly {
  specifier: string;
  names: readonly string[] | "module";
}[] = [
  {
    specifier: "@/components/copy-control",
    names: ["CopyControl", "useCopyControl"],
  },
  { specifier: "@stll/ui/copy-button", names: "module" },
  { specifier: "@stll/clipboard", names: "module" },
];
const treeOf = (file: string): ParsedSource => {
  const cached = trees.get(file);
  if (cached !== undefined) {
    return cached;
  }
  const tree = parseSource(file, readFileSync(file, "utf-8"));
  trees.set(file, tree);
  return tree;
};
const sourceFiles = new Set(modules.map(({ file }) => file));
/** The local component modules a file renders as JSX. */
const renderedModules = (file: string): string[] => {
  const tree = treeOf(file);
  const localModules = new Map<string, string>();
  for (const statement of tree.module.staticImports) {
    const specifier = statement.moduleRequest.value;
    if (!specifier.startsWith("@/") && !specifier.startsWith(".")) {
      continue;
    }
    const target = resolveImport(file, specifier);
    if (!sourceFiles.has(target)) {
      continue;
    }
    for (const entry of statement.entries) {
      localModules.set(entry.localName.value, target);
    }
  }
  const rendered = new Set<string>();
  walk(tree.program, (node) => {
    if (
      node.type === "JSXOpeningElement" &&
      node.name.type === "JSXIdentifier"
    ) {
      const target = localModules.get(node.name.name);
      if (target !== undefined) {
        rendered.add(target);
      }
    }
  });
  return [...rendered];
};
const clickOnlyCopyImports = (file: string): string[] =>
  treeOf(file).module.staticImports.flatMap((statement) => {
    const specifier = statement.moduleRequest.value;
    const restricted = CLICK_ONLY_COPY.find(
      (entry) => entry.specifier === specifier,
    );
    if (restricted === undefined) {
      return [];
    }
    return statement.entries.flatMap((entry) => {
      const name = entry.importName.name ?? entry.localName.value;
      return restricted.names === "module" || restricted.names.includes(name)
        ? [`${specifier} ${name}`]
        : [];
    });
  });

test("every selection bar copies through the owner that confirms the reader's own copy", () => {
  const barFiles = new Set(wrappers.map(({ file }) => file));
  const surfaces = new Set(
    [...barFiles].flatMap((file) => [file, ...renderedModules(file)]),
  );
  surfaces.delete(selectionCopyOwner);
  expect(surfaces.size).toBeGreaterThan(barFiles.size);
  const clickOnly = [...surfaces].flatMap((file) =>
    clickOnlyCopyImports(file).map(
      (copyImport) => `${repoRelativePath(sourceRoot, file)}: ${copyImport}`,
    ),
  );
  expect(clickOnly).toEqual([]);
});

// Selection bars offer the AI through one button, `SelectionAIActions`: a
// press explains, its menu asks. A surface that draws an AI control of its own
// puts a second AI button beside it, or a first one that behaves differently.
const selectionActionsOwner = path.join(
  sourceRoot,
  "components/selection-toolbar-actions.tsx",
);
// Over an answer of the chat itself: its words already sit in a conversation,
// and the bar quotes or rewrites them there.
const chatAnswerBar = path.join(
  sourceRoot,
  "components/chat/chat-selection-toolbar.tsx",
);
const BAR_PARTS = new Set([
  "@/components/selection-comment",
  "@/components/selection-toolbar",
  "@/components/selection-toolbar-actions",
  "@/components/selection-toolbar-marks",
]);
const aiControlsIn = (file: string): string[] => {
  const { program, sourceText } = treeOf(file);
  const controls: string[] = [];
  walk(program, (node) => {
    if (
      node.type !== "JSXOpeningElement" ||
      node.name.type !== "JSXIdentifier" ||
      !["AIButton", "CapabilityAction", "SparklesIcon"].includes(node.name.name)
    ) {
      return;
    }
    const element = sourceText.slice(node.start, node.end);
    if (node.name.name !== "CapabilityAction" || element.includes('"ai"')) {
      controls.push(`${repoRelativePath(sourceRoot, file)}: ${element}`);
    }
  });
  return controls;
};

test("every selection bar offers the AI through the one shared button", () => {
  const bars = modules.flatMap(({ file }) =>
    file !== chatAnswerBar &&
    treeOf(file).module.staticImports.some(({ moduleRequest }) =>
      BAR_PARTS.has(moduleRequest.value),
    )
      ? [file]
      : [],
  );
  const surfaces = new Set(
    bars.flatMap((file) => [file, ...renderedModules(file)]),
  );
  expect(aiControlsIn(selectionActionsOwner)).not.toEqual([]);
  surfaces.delete(selectionActionsOwner);
  expect(surfaces.size).toBeGreaterThan(bars.length);
  expect([...surfaces].flatMap(aiControlsIn)).toEqual([]);
});
