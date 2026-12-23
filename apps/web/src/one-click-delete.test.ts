import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";
import {
  containsJsxTag,
  SOURCE_TREE_SCAN_TIMEOUT_MS,
  sourceFileIndex,
} from "@stll/scripts/src/source-file-index";
import {
  type Node,
  type ParsedSource,
  parseSource,
  walk as walkSyntax,
} from "@stll/scripts/src/syntax-tree";

const WEB_ROOT = import.meta.dirname;
const DESKTOP_ROOT = path.resolve(WEB_ROOT, "../../desktop/src");
const REPOSITORY_ROOT = path.resolve(WEB_ROOT, "../../..");
const DESTRUCTIVE_NAME = /^(?:delete|remove|discard|revoke|erase|void)/iu;
const DESTRUCTIVE_HOOK = /^use(?:Delete|Remove|Discard|Revoke|Erase|Void)/u;
const MUTATE = new Set(["mutate", "mutateAsync"]);
const CLICK_HANDLERS = new Set(["onClick", "onSelect"]);
/**
 * What these hold runs only after the person was asked. A dialog's body is not
 * among them: a list inside a dialog has rows of its own to delete.
 */
const CONFIRM_ELEMENT =
  /^(?:AlertDialog\w*|DestructiveConfirm\w*|DialogFooter)$/u;
/** Buttons that answer a question instead of naming what they do. */
const GENERIC_ANSWER = /^(?:ok|okay|yes|confirm|continue|proceed|submit)$/iu;

type Site = { line: number; write: string };

const elementName = (node: Node, { sourceText }: ParsedSource) =>
  node.type === "JSXElement"
    ? sourceText.slice(
        node.openingElement.name.start,
        node.openingElement.name.end,
      )
    : undefined;

const isAsked = (ancestors: readonly Node[], source: ParsedSource) =>
  ancestors.some((node) => {
    const name = elementName(node, source);
    return (
      (name !== undefined && CONFIRM_ELEMENT.test(name)) ||
      (node.type === "JSXAttribute" && node.name.name === "onConfirm")
    );
  });

const clickHandler = (node: Node): Node | null => {
  if (node.type === "JSXAttribute") {
    return typeof node.name.name === "string" &&
      CLICK_HANDLERS.has(node.name.name)
      ? node.value
      : null;
  }
  return node.type === "Property" &&
    node.key.type === "Identifier" &&
    CLICK_HANDLERS.has(node.key.name)
    ? node.value
    : null;
};

/**
 * Click handlers that send a delete, directly or through functions of the same
 * file, with no confirmation between the click and the write.
 */
const oneClickDeletes = (source: ParsedSource): Site[] => {
  /** Mutations whose own name or hook says that they destroy. */
  const writes = new Set<string>();
  const functions = new Map<string, Node>();
  walkSyntax(source.program, (node) => {
    if (node.type === "FunctionDeclaration" && node.id) {
      functions.set(node.id.name, node);
    }
    if (
      node.type !== "VariableDeclarator" ||
      node.id.type !== "Identifier" ||
      !node.init
    ) {
      return;
    }
    const { init } = node;
    if (
      init.type === "ArrowFunctionExpression" ||
      init.type === "FunctionExpression"
    ) {
      functions.set(node.id.name, init);
    }
    if (
      init.type === "CallExpression" &&
      init.callee.type === "Identifier" &&
      (DESTRUCTIVE_NAME.test(node.id.name) ||
        DESTRUCTIVE_HOOK.test(init.callee.name))
    ) {
      writes.add(node.id.name);
    }
  });

  /** The first delete reached from `root` without asking. */
  const reach = (
    root: Node,
    outer: readonly Node[],
    seen: ReadonlySet<string>,
  ): string | undefined => {
    let found: string | undefined;
    walkSyntax(root, (node, ancestors) => {
      if (found !== undefined || isAsked([...outer, ...ancestors], source)) {
        return;
      }
      if (
        node.type === "MemberExpression" &&
        !node.computed &&
        node.object.type === "Identifier" &&
        node.property.type === "Identifier" &&
        MUTATE.has(node.property.name) &&
        writes.has(node.object.name)
      ) {
        found = node.object.name;
        return;
      }
      if (node.type !== "Identifier" || seen.has(node.name)) {
        return;
      }
      const target = functions.get(node.name);
      // A component renders; only a handler acts.
      if (target && target !== root && !/^[A-Z]/u.test(node.name)) {
        found = reach(target, [], new Set([...seen, node.name]));
      }
    });
    return found;
  };

  const sites: Site[] = [];
  walkSyntax(source.program, (node, ancestors) => {
    const handler = clickHandler(node);
    if (!handler || isAsked(ancestors, source)) {
      return;
    }
    const write = reach(handler, ancestors, new Set());
    if (write !== undefined) {
      sites.push({ line: source.locate(node.start).line, write });
    }
  });
  return sites;
};

/** Deletes that run at once because nothing is lost: each with its reason. */
const IMMEDIATE = new Map([
  [
    "apps/web/src/components/workspaces/tasks/task-metadata.tsx#removeAssignee",
    "Unassigns; the same picker assigns the person again.",
  ],
  [
    "apps/web/src/routes/_protected.settings/-components/account/connections/browser-sites-group.tsx#remove",
    "Withdraws an approval with no saved notes; the site asks again.",
  ],
  [
    "apps/web/src/routes/_protected.settings/organization/-components/organization/data-boxes-card.tsx#remove",
    "One identifier, typed again in the same field.",
  ],
  [
    "apps/web/src/routes/_protected.settings/organization/-components/organization/dictation-vocabulary-card.tsx#remove",
    "One word, typed again in the same field.",
  ],
]);

const componentSources = () =>
  [...sourceFileIndex(WEB_ROOT), ...sourceFileIndex(DESKTOP_ROOT)]
    .filter(
      ({ relativePath, sourceText }) =>
        relativePath.endsWith(".tsx") &&
        !/\.(?:test|spec)\.tsx$/u.test(relativePath) &&
        containsJsxTag(sourceText),
    )
    .map((entry) => ({
      file: repoRelativePath(REPOSITORY_ROOT, entry.filePath),
      root: entry.filePath.startsWith(DESKTOP_ROOT) ? DESKTOP_ROOT : WEB_ROOT,
      entry,
    }));

// timeout: parses every component of two apps, as SOURCE_TREE_SCAN_TIMEOUT_MS documents.
test(
  "a click deletes only after asking, unless nothing is lost",
  () => {
    const found = componentSources().flatMap(({ entry, file }) =>
      oneClickDeletes(entry.sourceFile()).map(({ line, write }) => ({
        key: `${file}#${write}`,
        line,
      })),
    );
    expect(found.filter(({ key }) => !IMMEDIATE.has(key))).toEqual([]);
    const seen = new Set(found.map(({ key }) => key));
    expect([...IMMEDIATE.keys()].filter((key) => !seen.has(key))).toEqual([]);
  },
  SOURCE_TREE_SCAN_TIMEOUT_MS,
);

const parse = (sourceText: string) => parseSource("fixture.tsx", sourceText);

test("finds a delete behind a click, through functions of the same file", () => {
  const source = parse(`
    const Row = () => {
      const remove = useMutation(options);
      const { id } = useRow();
      const erase = useDeleteRate();
      const handle = () => remove.mutate(id);
      const outer = () => handle();
      return <>
        <Button onClick={() => remove.mutate(id)} />
        <Button onClick={outer} />
        <MenuItem onSelect={() => erase.mutateAsync(id)} />
      </>;
    };
  `);
  expect(oneClickDeletes(source).map(({ write }) => write)).toEqual([
    "remove",
    "remove",
    "erase",
  ]);
});

test("accepts a delete that a confirmation runs", () => {
  const source = parse(`
    const Row = () => {
      const remove = useMutation(options);
      const handle = () => remove.mutateAsync(id);
      return <>
        <DestructiveConfirm onConfirm={handle} trigger={<Button />} />
        <AlertDialogFooter><Button onClick={handle} /></AlertDialogFooter>
        <DialogFooter><Button onClick={handle} /></DialogFooter>
      </>;
    };
  `);
  expect(oneClickDeletes(source)).toEqual([]);
});

const flatten = (value: unknown, prefix: string, out: Map<string, string>) => {
  if (typeof value === "string") {
    out.set(prefix, value);
    return;
  }
  if (typeof value !== "object" || value === null) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    flatten(child, prefix === "" ? key : `${prefix}.${key}`, out);
  }
};

const englishTexts = (files: readonly string[]) => {
  const out = new Map<string, string>();
  for (const file of files) {
    const catalog: unknown = JSON.parse(readFileSync(file, "utf-8"));
    flatten(catalog, "", out);
  }
  return [...out];
};

// timeout: parses every component of two apps, as SOURCE_TREE_SCAN_TIMEOUT_MS documents.
test(
  "a confirmation button names its action",
  () => {
    const webCatalogs = path.join(WEB_ROOT, "i18n/namespaces/en");
    const texts = new Map([
      [
        WEB_ROOT,
        englishTexts(
          readdirSync(webCatalogs).map((name) => path.join(webCatalogs, name)),
        ),
      ],
      [
        DESKTOP_ROOT,
        englishTexts([path.join(DESKTOP_ROOT, "i18n/langs/en.json")]),
      ],
    ]);
    const labels: { key: string; texts: string[] }[] = [];
    for (const { entry, file, root } of componentSources()) {
      if (!entry.sourceText.includes("<DestructiveConfirm")) {
        continue;
      }
      walkSyntax(entry.sourceFile().program, (node, ancestors) => {
        if (
          node.type !== "CallExpression" ||
          !ancestors.some(
            (parent) =>
              parent.type === "JSXAttribute" &&
              parent.name.name === "confirmLabel",
          )
        ) {
          return;
        }
        const key = node.arguments.at(0);
        if (key?.type !== "Literal" || typeof key.value !== "string") {
          return;
        }
        // A translator may be scoped, so the key can be the end of the path.
        const name = key.value;
        labels.push({
          key: `${file}: ${name}`,
          texts: (texts.get(root) ?? [])
            .filter(([at]) => at === name || at.endsWith(`.${name}`))
            .map(([, text]) => text),
        });
      });
    }
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.filter((label) => label.texts.length === 0)).toEqual([]);
    expect(
      labels.filter((label) =>
        label.texts.some((text) => GENERIC_ANSWER.test(text.trim())),
      ),
    ).toEqual([]);
  },
  SOURCE_TREE_SCAN_TIMEOUT_MS,
);
