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
  type ArrowFunctionExpression,
  type Function as FunctionDeclarationOrExpression,
  type Node,
  type ParsedSource,
  parseSource,
  walk as walkSyntax,
} from "@stll/scripts/src/syntax-tree";

import { guardEnforcesLine } from "../../../scripts/guard-rollouts.ts";

// Registered in scripts/guard-rollouts: enforced on changed lines first.
const GUARD = "one-click-delete";

const WEB_ROOT = import.meta.dirname;
const DESKTOP_ROOT = path.resolve(WEB_ROOT, "../../desktop/src");
const REPOSITORY_ROOT = path.resolve(WEB_ROOT, "../../..");
const DESTRUCTIVE_NAME = /^(?:delete|remove|discard|revoke|erase|void)/iu;
const DESTRUCTIVE_HOOK = /^use(?:Delete|Remove|Discard|Revoke|Erase|Void)/u;
const MUTATE = new Set(["mutate", "mutateAsync"]);
/** Sends a native command by name: `invoke("dictation_learned_delete")`. */
const SEND_COMMAND = /^(?:invoke|onCommand|runCommand)$/u;
const DESTRUCTIVE_COMMAND =
  /(?:^|_)(?:delete|remove|discard|revoke|erase)(?:_|$)/u;
const CLICK_HANDLERS = new Set(["onClick", "onPress", "onSelect"]);
/**
 * What these hold runs only after the person was asked. A dialog's body is not
 * among them: a list inside a dialog has rows of its own to delete.
 */
const CONFIRM_ELEMENT = /^(?:AlertDialog\w*|DestructiveConfirm\w*)$/u;
/** Buttons that answer a question instead of naming what they do. */
const GENERIC_ANSWER = /^(?:ok|okay|yes|confirm|continue|proceed|submit)$/iu;

type Site = { line: number; write: string };

type FunctionNode = ArrowFunctionExpression | FunctionDeclarationOrExpression;

const isComponentName = (name: string) => /^[A-Z]/u.test(name);

const elementName = (node: Node, { sourceText }: ParsedSource) =>
  node.type === "JSXElement"
    ? sourceText.slice(
        node.openingElement.name.start,
        node.openingElement.name.end,
      )
    : undefined;

/** Under a confirmation, or in the `onConfirm` handed to one. */
const isAsked = (ancestors: readonly Node[], source: ParsedSource) =>
  ancestors.some((node) => {
    const name = elementName(node, source);
    return (
      (name !== undefined && CONFIRM_ELEMENT.test(name)) ||
      (node.type === "JSXAttribute" && node.name.name === "onConfirm") ||
      (node.type === "Property" &&
        node.key.type === "Identifier" &&
        node.key.name === "onConfirm")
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

/** Names a value rather than a member or an object key. */
const isReference = (node: Node, parent: Node | undefined) => {
  if (parent?.type === "MemberExpression") {
    return parent.object === node || parent.computed;
  }
  return parent?.type !== "Property" || parent.value === node;
};

/** What the file declares: its functions, and the writes that destroy. */
const declarationsOf = (source: ParsedSource) => {
  const functions = new Map<string, FunctionNode>();
  /** Mutations whose own name or hook says that they destroy. */
  const mutations = new Set<string>();
  /** Their `mutate`, taken out under a name of its own. */
  const calls = new Set<string>();
  walkSyntax(source.program, (node) => {
    if (node.type === "FunctionDeclaration" && node.id) {
      functions.set(node.id.name, node);
    }
    if (node.type !== "VariableDeclarator" || !node.init) {
      return;
    }
    const { id, init } = node;
    if (
      id.type === "Identifier" &&
      (init.type === "ArrowFunctionExpression" ||
        init.type === "FunctionExpression")
    ) {
      functions.set(id.name, init);
    }
    if (init.type !== "CallExpression" || init.callee.type !== "Identifier") {
      return;
    }
    const fromHook = DESTRUCTIVE_HOOK.test(init.callee.name);
    if (
      id.type === "Identifier" &&
      (fromHook || DESTRUCTIVE_NAME.test(id.name))
    ) {
      mutations.add(id.name);
    }
    if (id.type !== "ObjectPattern") {
      return;
    }
    for (const property of id.properties) {
      if (
        property.type === "Property" &&
        property.key.type === "Identifier" &&
        MUTATE.has(property.key.name) &&
        property.value.type === "Identifier" &&
        (fromHook || DESTRUCTIVE_NAME.test(property.value.name))
      ) {
        calls.add(property.value.name);
      }
    }
  });
  return { calls, functions, mutations };
};

/** The local name a component gives each prop it takes apart. */
const propLocal = (component: FunctionNode, prop: string) => {
  const props = component.params.at(0);
  if (props?.type !== "ObjectPattern") {
    return undefined;
  }
  for (const property of props.properties) {
    if (
      property.type === "Property" &&
      property.key.type === "Identifier" &&
      property.key.name === prop &&
      property.value.type === "Identifier"
    ) {
      return property.value.name;
    }
  }
  return undefined;
};

/**
 * Click handlers that send a delete, directly, through functions of the same
 * file or through a prop of a component in it, with no confirmation between
 * the click and the write.
 *
 * It does not see a keyboard shortcut, a handler that comes from another file,
 * a native command whose name is not written at the call, or a delete called
 * something else. Those are the reviewer's to find.
 */
const oneClickDeletes = (source: ParsedSource): Site[] => {
  const { calls, functions, mutations } = declarationsOf(source);
  /** Props that carry a delete, by the component that receives them. */
  const carried = new Map<Node, Map<string, string>>();

  const componentOf = (ancestors: readonly Node[]) =>
    ancestors.findLast((node) =>
      [...functions].some(([name, fn]) => fn === node && isComponentName(name)),
    );

  /** The native delete this expression sends, or the mutation it reads. */
  const writeOf = (node: Node): string | undefined => {
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      SEND_COMMAND.test(node.callee.name)
    ) {
      const command = node.arguments.at(0);
      return command?.type === "Literal" &&
        typeof command.value === "string" &&
        DESTRUCTIVE_COMMAND.test(command.value)
        ? command.value
        : undefined;
    }
    if (
      node.type !== "MemberExpression" ||
      node.computed ||
      node.property.type !== "Identifier" ||
      !MUTATE.has(node.property.name)
    ) {
      return undefined;
    }
    const { object } = node;
    if (object.type === "Identifier") {
      return mutations.has(object.name) ? object.name : undefined;
    }
    return object.type === "MemberExpression" &&
      !object.computed &&
      object.property.type === "Identifier" &&
      DESTRUCTIVE_NAME.test(object.property.name)
      ? source.sourceText.slice(object.start, object.end)
      : undefined;
  };

  type Reach = {
    outer: readonly Node[];
    props: ReadonlyMap<string, string> | undefined;
    seen: ReadonlySet<string>;
  };
  /** The first delete reached from `root` without asking. */
  const reach = (
    root: Node,
    { outer, props, seen }: Reach,
  ): string | undefined => {
    let found: string | undefined;
    walkSyntax(root, (node, ancestors) => {
      if (found !== undefined || isAsked([...outer, ...ancestors], source)) {
        return;
      }
      found = writeOf(node);
      if (
        found !== undefined ||
        node.type !== "Identifier" ||
        !isReference(node, ancestors.at(-1)) ||
        seen.has(node.name)
      ) {
        return;
      }
      found = calls.has(node.name) ? node.name : props?.get(node.name);
      const target = functions.get(node.name);
      // A component renders; only a handler acts.
      if (
        found === undefined &&
        target &&
        target !== root &&
        !isComponentName(node.name)
      ) {
        found = reach(target, {
          outer: [],
          props,
          seen: new Set([...seen, node.name]),
        });
      }
    });
    return found;
  };
  const reachFrom = (root: Node, ancestors: readonly Node[]) => {
    const component = componentOf(ancestors);
    return reach(root, {
      outer: ancestors,
      props: component && carried.get(component),
      seen: new Set(),
    });
  };

  /** Follows deletes into the props of this file's components. */
  const carry = () => {
    let changed = false;
    walkSyntax(source.program, (node, ancestors) => {
      if (
        node.type !== "JSXAttribute" ||
        typeof node.name.name !== "string" ||
        !node.value ||
        // An object of writes says nothing about which one a click runs.
        (node.value.type === "JSXExpressionContainer" &&
          node.value.expression.type === "ObjectExpression")
      ) {
        return;
      }
      const element = ancestors.findLast(({ type }) => type === "JSXElement");
      const name = element && elementName(element, source);
      const component =
        name !== undefined && isComponentName(name)
          ? functions.get(name)
          : undefined;
      const local = component && propLocal(component, node.name.name);
      if (
        component === undefined ||
        local === undefined ||
        carried.get(component)?.has(local) === true
      ) {
        return;
      }
      const write = reachFrom(node.value, [...ancestors, node]);
      if (write !== undefined) {
        carried.set(
          component,
          new Map([...(carried.get(component) ?? []), [local, write]]),
        );
        changed = true;
      }
    });
    return changed;
  };
  while (carry()) {
    // Each round reaches one component deeper.
  }

  const sites: Site[] = [];
  walkSyntax(source.program, (node, ancestors) => {
    const handler = clickHandler(node);
    if (!handler || isAsked(ancestors, source)) {
      return;
    }
    const write = reachFrom(handler, ancestors);
    if (write !== undefined) {
      sites.push({ line: source.locate(node.start).line, write });
    }
  });
  return sites;
};

/** Deletes that run at once because nothing is lost: each with its reason. */
const IMMEDIATE = new Map([
  [
    "apps/web/src/routes/_protected.settings/-components/account/connections/always-allowed.tsx#remove",
    "Withdraws a permission; AI asks again, and the same card gives it again.",
  ],
  [
    "apps/web/src/components/inspector/anonymization-facet.tsx#deleteAllowlistMutation",
    "An exception from masking; the same list adds it again.",
  ],
  [
    "apps/web/src/routes/law/-law-home/law-recent.tsx#history.remove",
    "A recent search or page; searching or opening it again lists it again.",
  ],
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
  [
    "apps/desktop/src/mainview/LocalLinkedFoldersSection.tsx#local_linked_folders_remove",
    "Unlinks a folder, which stays on disk; the same button adds it again.",
  ],
  [
    "apps/desktop/src/mainview/LocalSkillFoldersSection.tsx#local_skill_folders_remove",
    "Unlinks a folder, which stays on disk; the same button adds it again.",
  ],
  [
    "apps/desktop/src/mainview/SigningDriverSection.tsx#signing_driver_remove",
    "Forgets the path of a file, which stays on disk and is chosen again.",
  ],
]);

/** Deletes sent from a dialog that asks with more than a yes: each with what. */
const ASKED_IN_PLACE = new Map([
  [
    "apps/web/src/features/billing/invoice-removal-action.tsx#remove",
    "The dialog names the invoice and asks for a reason.",
  ],
  [
    "apps/desktop/src/clipboard/ClipboardPinDialog.tsx#clipboard_remove_pins",
    "The dialog names the account and organization the groups leave.",
  ],
]);
const REASONED = new Map([...IMMEDIATE, ...ASKED_IN_PLACE]);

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
        file,
        key: `${file}#${write}`,
        line,
      })),
    );
    expect(
      found.filter(
        ({ file, key, line }) =>
          !REASONED.has(key) && guardEnforcesLine({ guard: GUARD, file, line }),
      ),
    ).toEqual([]);
    const seen = new Set(found.map(({ key }) => key));
    expect([...REASONED.keys()].filter((key) => !seen.has(key))).toEqual([]);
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

test("finds a delete behind a row action, a native command or a plain dialog", () => {
  const source = parse(`
    const Row = () => {
      const remove = useMutation(options);
      return <>
        <ItemRow actions={[{ kind: "button", onPress: () => remove.mutate(id) }]} />
        <Button onClick={() => void send(async () => invoke("words_delete"))} />
        <Button onClick={() => onCommand("words_delete_all", {}, onClose)} />
        <Button onClick={() => invoke("deleted_words_read")} />
        <Dialog><DialogFooter>
          <Button onClick={() => remove.mutate(id)} />
        </DialogFooter></Dialog>
      </>;
    };
  `);
  expect(oneClickDeletes(source).map(({ write }) => write)).toEqual([
    "remove",
    "words_delete",
    "words_delete_all",
    "remove",
  ]);
});

test("finds a delete behind a nested mutation, a destructured mutate or a prop", () => {
  const source = parse(`
    const Row = ({ onRemove }) => <Button onClick={() => onRemove(1)} />;
    const Rows = ({ onRemove: run }) => <Row onRemove={run} />;
    const List = () => {
      const history = useHistory();
      const removeRow = useMutation(options);
      const { mutate: deleteItem } = useMutation(options);
      const { mutate } = useDeleteRate();
      return <>
        <Button onClick={() => history.remove.mutate(entry)} />
        <Button onClick={() => deleteItem(id)} />
        <Button onClick={() => mutate(id)} />
        <Rows onRemove={removeRow.mutate} />
      </>;
    };
  `);
  expect(
    oneClickDeletes(source)
      .map(({ write }) => write)
      .toSorted(),
  ).toEqual(["deleteItem", "history.remove", "mutate", "removeRow"]);
});

test("accepts a delete that a confirmation runs", () => {
  const source = parse(`
    const Asking = ({ onRemove }) => (
      <DestructiveConfirm onConfirm={onRemove} trigger={<Button />} />
    );
    const Row = () => {
      const remove = useMutation(options);
      const handle = () => remove.mutateAsync(id);
      return <>
        <DestructiveConfirm onConfirm={handle} trigger={<Button />} />
        <AlertDialogFooter><Button onClick={handle} /></AlertDialogFooter>
        <Button onClick={() => ask({ onConfirm: () => remove.mutate(id) })} />
        <Asking onRemove={handle} />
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

type ButtonLabel = { line: number } & (
  { type: "key"; key: string } | { type: "text"; text: string }
);

/** Every wording a label can take: message keys, literals and plain text. */
const labelsIn = (root: Node, source: ParsedSource): ButtonLabel[] => {
  const labels: ButtonLabel[] = [];
  walkSyntax(root, (node, ancestors) => {
    const { line } = source.locate(node.start);
    if (node.type === "JSXText" && node.value.trim() !== "") {
      labels.push({ line, type: "text", text: node.value.trim() });
    }
    if (
      node.type !== "Literal" ||
      typeof node.value !== "string" ||
      // A condition's operand and a message's values are not wording.
      ancestors.some(({ type }) =>
        ["BinaryExpression", "ObjectExpression", "JSXAttribute"].includes(type),
      )
    ) {
      return;
    }
    labels.push(
      ancestors.some(({ type }) => type === "CallExpression")
        ? { line, type: "key", key: node.value }
        : { line, type: "text", text: node.value.trim() },
    );
  });
  return labels;
};

/** The labels of the buttons that run what a confirmation asks about. */
const confirmButtonLabels = (source: ParsedSource): ButtonLabel[] => {
  const labels: ButtonLabel[] = [];
  walkSyntax(source.program, (node, ancestors) => {
    if (
      node.type === "JSXAttribute" &&
      node.name.name === "confirmLabel" &&
      node.value
    ) {
      labels.push(...labelsIn(node.value, source));
    }
    if (
      node.type === "JSXElement" &&
      ancestors.some((parent) =>
        elementName(parent, source)?.startsWith("AlertDialog"),
      ) &&
      source.sourceText
        .slice(node.openingElement.start, node.openingElement.end)
        .includes('variant="destructive"')
    ) {
      for (const child of node.children) {
        labels.push(...labelsIn(child, source));
      }
    }
  });
  return labels;
};

test("reads every wording of a confirmation button", () => {
  const source = parse(`
    const Ask = () => <>
      <DestructiveConfirm confirmLabel={t(refund ? "a.refund" : "a.payment")} />
      <DestructiveConfirm confirmLabel="Confirm" />
      <DestructiveConfirm confirmLabel={kind === "x" ? t("a.x", { by: "me" }) : "Yes"} />
      <AlertDialog>
        <Button variant="destructive">{common("confirm")}</Button>
        <AlertDialogClose render={<Button variant="destructive" />}>OK</AlertDialogClose>
        <Button variant="ghost">{t("cancel")}</Button>
      </AlertDialog>
    </>;
  `);
  expect(
    confirmButtonLabels(source).map((label) =>
      label.type === "key" ? label.key : `"${label.text}"`,
    ),
  ).toEqual([
    "a.refund",
    "a.payment",
    '"Confirm"',
    "a.x",
    '"Yes"',
    "confirm",
    '"OK"',
  ]);
});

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
    const labels = componentSources()
      .filter(({ entry }) =>
        /confirmLabel|<AlertDialog/u.test(entry.sourceText),
      )
      .flatMap(({ entry, file, root }) =>
        confirmButtonLabels(entry.sourceFile()).map((label) => ({
          file,
          line: label.line,
          label: label.type === "key" ? label.key : label.text,
          // A translator may be scoped, so the key can be the end of the path.
          texts:
            label.type === "text"
              ? [label.text]
              : (texts.get(root) ?? [])
                  .filter(
                    ([at]) => at === label.key || at.endsWith(`.${label.key}`),
                  )
                  .map(([, text]) => text),
        })),
      );
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.filter((label) => label.texts.length === 0)).toEqual([]);
    expect(
      labels.filter(
        ({ file, line, texts: shown }) =>
          shown.some((text) => GENERIC_ANSWER.test(text.trim())) &&
          guardEnforcesLine({ guard: GUARD, file, line }),
      ),
    ).toEqual([]);
  },
  SOURCE_TREE_SCAN_TIMEOUT_MS,
);
