import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { isTestFile } from "../../../.oxlint-plugins/utils";
import { guardEnforcesFile } from "../../../scripts/guard-rollouts.ts";
import { type Node, parseSource, walk } from "./syntax-tree";
import { workspaceSources } from "./workspace-source-files.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
/** The module that draws document blocks and declares what their links need. */
const DRAWING_MODULE = /(?:^|\/)document-ast-text(?:\.tsx)?$/u;
const GUARD = "reader-document-targets";
const TARGETS_PROVIDER = "ReaderDocumentTargets";
/** Contexts of the module; every other component it exports draws text. */
const CONTEXTS = new Set([TARGETS_PROVIDER, "ReaderNoteTargets"]);
const COMPONENT_NAME = /^\p{Lu}/u;

const importedName = (node: Node): string | null => {
  if (node.type === "Identifier") {
    return node.name;
  }
  return node.type === "Literal" && typeof node.value === "string"
    ? node.value
    : null;
};

/**
 * The document components `source` draws without giving them the targets of
 * their links. A fragment link outside the provider fails the whole page.
 */
const drawnWithoutTargets = (fileName: string, source: string): string[] => {
  const local = new Map<string, string>();
  const namespaces = new Set<string>();
  const drawn = new Set<string>();
  const { program } = parseSource(fileName, source);
  walk(program, (node) => {
    if (
      node.type !== "ImportDeclaration" ||
      !DRAWING_MODULE.test(node.source.value)
    ) {
      return;
    }
    for (const specifier of node.specifiers) {
      if (specifier.type === "ImportSpecifier") {
        const name = importedName(specifier.imported);
        if (name !== null && COMPONENT_NAME.test(name)) {
          local.set(specifier.local.name, name);
        }
      } else {
        namespaces.add(specifier.local.name);
      }
    }
  });
  walk(program, (node) => {
    if (node.type !== "JSXOpeningElement") {
      return;
    }
    const tag = node.name;
    let name: string | undefined;
    if (tag.type === "JSXIdentifier") {
      name = local.get(tag.name);
    } else if (
      tag.type === "JSXMemberExpression" &&
      tag.object.type === "JSXIdentifier"
    ) {
      name = namespaces.has(tag.object.name)
        ? tag.property.name
        : local.get(tag.object.name);
    }
    if (name !== undefined) {
      drawn.add(name);
    }
  });
  return drawn.has(TARGETS_PROVIDER)
    ? []
    : [...drawn].filter((name) => !CONTEXTS.has(name)).toSorted();
};

test("every product file that draws document blocks gives their links targets", () => {
  const drawing: string[] = [];
  const missing: Record<string, string[]> = {};
  for (const file of workspaceSources(REPO_ROOT)) {
    if (!file.endsWith(".tsx") || isTestFile(file)) {
      continue;
    }
    const source = readFileSync(path.join(REPO_ROOT, file), "utf-8");
    if (!source.includes("document-ast-text")) {
      continue;
    }
    drawing.push(file);
    const components = drawnWithoutTargets(file, source);
    if (components.length > 0 && guardEnforcesFile({ guard: GUARD, file })) {
      missing[file] = components;
    }
  }
  expect(drawing).toContain("packages/decision-reader/src/decision-text.tsx");
  expect(drawing).toContain(
    "apps/web/src/features/statutes/components/statute-text.tsx",
  );
  expect(missing).toEqual({});
});

test("a drawing component is found under an alias and a namespace", () => {
  const from = `from "@stll/decision-reader/document-ast-text";`;
  const block = "block={block} />;";
  const cases = [
    [`import { BlockRenderer } ${from}\nconst a = <BlockRenderer ${block}`, 1],
    [`import { InlineContent as Text } ${from}\nconst a = <Text ${block}`, 1],
    [`import * as reader ${from}\nconst a = <reader.BlockRenderer ${block}`, 1],
    [
      `import { BlockRenderer, ReaderDocumentTargets } ${from}\nconst a = <ReaderDocumentTargets value={t}><BlockRenderer block={block} /></ReaderDocumentTargets>;`,
      0,
    ],
    [
      `import { InlineContent } from "./other";\nconst a = <InlineContent />;`,
      0,
    ],
  ] as const;
  for (const [source, count] of cases) {
    expect(drawnWithoutTargets("case.tsx", source)).toHaveLength(count);
  }
});
