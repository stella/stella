import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import path from "node:path";

import {
  SOURCE_TREE_SCAN_TIMEOUT_MS,
  sourceFileIndex,
} from "@stll/scripts/src/source-file-index";
import {
  identifierKeyName,
  isKeyValueProperty,
  type Node,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

// Every form that creates something submits through `useSingleFlight`, so a
// second click or Enter in the same frame cannot create twice. This finds the
// create forms from the code: a new one fails until it uses the guard or is
// listed below with the reason it does not need it.

const SRC = path.resolve(import.meta.dir, "..");

/** Shrink-only: each entry says why the form cannot submit twice. */
const UNGUARDED_CREATE_FORMS: Record<string, string> = {
  "components/workspaces/create-matter-dialog.tsx":
    "rewritten in the open new-matter change; it adopts the guard there",
};

const FLIGHT_HOOKS: ReadonlySet<string> = new Set([
  "@/hooks/use-single-flight#useSharedFlight",
  "@/hooks/use-single-flight#useSingleFlight",
]);

/** Forms that run their `onSubmit` under a flight of their own. */
const BLOCKING_FORMS: ReadonlyMap<string, string> = new Map([
  ["@/components/blocking-form#BlockingForm", "components/blocking-form.tsx"],
  [
    "@/components/comments/comment-box#CommentBox",
    "components/comments/comment-box.tsx",
  ],
]);

const CREATE_HOOK_DEFINITION =
  /^export const (use(?:Create|Add)[A-Z]\w*) = /gmu;
const FORM_MARKER = /<(?:Dialog|Form)\b|onSubmit=/u;

// Bind each local callback to its component. Some dialogs pass the mutation,
// the flight or a save callback to a view in the same file.
const submissionBindings = (program: Node) => {
  const imports = new Map<string, string>();
  const bindings = new Map<string, Node>();
  const owner = new Map<Node, string>();
  const handlers: { body: Node; guarded: boolean }[] = [];
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    const scope = parent ? (owner.get(parent) ?? "") : "";
    owner.set(node, scope);
    if (node.type === "ImportDeclaration") {
      for (const specifier of node.specifiers) {
        if (
          specifier.type === "ImportSpecifier" &&
          specifier.imported.type === "Identifier"
        ) {
          imports.set(
            specifier.local.name,
            `${node.source.value}#${specifier.imported.name}`,
          );
        }
      }
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init
    ) {
      bindings.set(`${scope}:${node.id.name}`, node.init);
      if (!scope && node.init.type === "ArrowFunctionExpression") {
        owner.set(node, node.id.name);
      }
    }
    if (node.type === "FunctionDeclaration" && node.id) {
      bindings.set(`${scope}:${node.id.name}`, node);
      owner.set(node, node.id.name);
    }
    if (
      node.type !== "JSXOpeningElement" ||
      node.name.type !== "JSXIdentifier"
    ) {
      return;
    }
    const tag = node.name.name;
    for (const attr of node.attributes) {
      if (
        attr.type !== "JSXAttribute" ||
        attr.name.type !== "JSXIdentifier" ||
        attr.value?.type !== "JSXExpressionContainer"
      ) {
        continue;
      }
      const body = attr.value.expression;
      const name = attr.name.name;
      if (/^on[A-Z]|^action$/u.test(name)) {
        handlers.push({
          body,
          guarded:
            name === "onSubmit" && BLOCKING_FORMS.has(imports.get(tag) ?? ""),
        });
      } else {
        bindings.set(`${tag}:${name}`, body);
      }
    }
  });

  const lookup = (node: Node) => {
    if (node.type !== "Identifier") {
      return node;
    }
    const scope = owner.get(node) ?? panic("Expected an indexed identifier");
    return bindings.get(`${scope}:${node.name}`);
  };
  const resolve = (node: Node) => {
    const binding = lookup(node);
    // A view can receive the caller's flight or mutation under the same name.
    return binding?.type === "Identifier" ? lookup(binding) : binding;
  };
  return { imports, handlers, resolve };
};

// Follow the same callback separately on each path. A guarded click cannot
// excuse an unguarded Enter, even if they both call the very same save().
const submitsOnce = (program: Node, hooks: ReadonlySet<string>) => {
  const { imports, handlers, resolve } = submissionBindings(program);
  const guarded = { visited: new Set<Node>(), writes: 0 };
  const plain = { visited: new Set<Node>(), writes: 0 };
  const visit = (root: Node | undefined, route: typeof plain) => {
    const { visited } = route;
    if (!root || visited.has(root)) {
      return;
    }
    visited.add(root);
    walk(root, (node) => {
      if (
        node.type === "CallExpression" &&
        node.callee.type === "MemberExpression" &&
        !node.callee.computed &&
        node.callee.property.type === "Identifier"
      ) {
        const method = node.callee.property.name;
        const flight = resolve(node.callee.object);
        if (
          (method === "run" || method === "runSettled") &&
          flight?.type === "CallExpression" &&
          flight.callee.type === "Identifier" &&
          FLIGHT_HOOKS.has(imports.get(flight.callee.name) ?? "")
        ) {
          const callback = node.arguments.at(0);
          if (
            callback &&
            (callback.type === "Identifier" ||
              callback.type === "ArrowFunctionExpression" ||
              callback.type === "FunctionExpression")
          ) {
            visit(callback, guarded);
            return "skip-children";
          }
        }
      }
      if (node.type === "Identifier" && node === root) {
        visit(resolve(node), route);
      }
      if (node.type === "CallExpression" && node.callee.type === "Identifier") {
        visit(resolve(node.callee), route);
      }
      if (
        node.type !== "MemberExpression" ||
        node.computed ||
        node.property.type !== "Identifier"
      ) {
        return undefined;
      }
      const binding = resolve(node.object);
      if (
        binding?.type !== "CallExpression" ||
        binding.callee.type !== "Identifier"
      ) {
        return undefined;
      }
      const method = node.property.name;
      const name = binding.callee.name;
      if (
        hooks.has(name) &&
        (method === "mutate" || method === "mutateAsync")
      ) {
        route.writes += 1;
      }
      const ownsFlight =
        (method === "submit" &&
          imports.get(name) ===
            "@/components/blocking-form#useBlockingSubmission") ||
        (method === "save" &&
          imports.get(name) ===
            "@/hooks/use-text-submission#useTextSubmission");
      if (ownsFlight || method === "handleSubmit") {
        walk(binding, (property, parent) => {
          if (
            isKeyValueProperty(property, parent.at(-1)) &&
            identifierKeyName(property) === "onSubmit"
          ) {
            visit(property.value, ownsFlight ? guarded : route);
          }
        });
      }
      return undefined;
    });
  };
  for (const handler of handlers) {
    visit(handler.body, handler.guarded ? guarded : plain);
  }
  return guarded.writes > 0 && plain.writes === 0;
};

type Source = Pick<
  ReturnType<typeof sourceFileIndex>[number],
  "relativePath" | "sourceText" | "sourceFile"
>;

const createHooks = (sources: readonly Source[]) =>
  new Set(
    sources.flatMap(({ sourceText }) =>
      [...sourceText.matchAll(CREATE_HOOK_DEFINITION)].flatMap((match) =>
        match[1] === undefined ? [] : [match[1]],
      ),
    ),
  );

/** Keep the text prefilter cheap and parse only enrolled create forms. */
const unguardedCreateForms = (
  sources: readonly Source[],
  hooks: ReadonlySet<string>,
): string[] => {
  const hookCall = new RegExp(`\\b(?:${[...hooks].join("|")})\\(`, "u");
  return sources
    .filter(
      ({ relativePath, sourceText, sourceFile }) =>
        relativePath.endsWith(".tsx") &&
        hookCall.test(sourceText) &&
        FORM_MARKER.test(sourceText) &&
        !submitsOnce(sourceFile().program, hooks),
    )
    .map(({ relativePath }) => relativePath)
    .toSorted();
};

describe("create forms submit once", () => {
  const sources = sourceFileIndex(SRC).filter(
    ({ relativePath }) =>
      !relativePath.includes(".test.") && !relativePath.endsWith(".gen.ts"),
  );
  const hooks = createHooks(sources);
  // A store, not a mutation: it opens the dialog rather than creating.
  hooks.delete("useCreateMatterStore");

  test("finds the create hooks it guards", () => {
    expect(hooks.has("useCreateContact")).toBe(true);
    expect(hooks.has("useCreateTimeEntry")).toBe(true);
  });

  test("every form trusted to block a second submit does", () => {
    for (const file of BLOCKING_FORMS.values()) {
      const source = sources.find(({ relativePath }) => relativePath === file);
      expect(source?.sourceText).toContain("useBlockingSubmission(");
    }
  });

  test("a write under a shared flight keeps its request id as long as the flight", () => {
    const shortLived = sources
      .filter(
        ({ sourceText }) =>
          sourceText.includes("useSharedFlight(") &&
          /useIdempotentSubmit\(\s*\)/u.test(sourceText),
      )
      .map(({ relativePath }) => relativePath);
    expect(shortLived).toEqual([]);
  });

  // timeout: The web source inventory and parsing its candidate forms are CPU-bound.
  test(
    "every create form uses the guard or says why it need not",
    () => {
      expect(unguardedCreateForms(sources, hooks)).toEqual(
        Object.keys(UNGUARDED_CREATE_FORMS).toSorted(),
      );
    },
    SOURCE_TREE_SCAN_TIMEOUT_MS,
  );

  const check = (body: string, sibling = "") => {
    const relativePath = "fixture.tsx";
    const sourceText = `
      import { useSingleFlight } from "@/hooks/use-single-flight";
      import { useTextSubmission } from "@/hooks/use-text-submission";
      import { BlockingForm, useBlockingSubmission } from "@/components/blocking-form";
      const Editor = () => {
        const create = useCreateThing();
        const save = async () => await create.mutateAsync();
        ${body}
      };
      ${sibling}
    `;
    return unguardedCreateForms(
      [
        {
          relativePath,
          sourceText,
          sourceFile: () => parseSource(relativePath, sourceText),
        },
      ],
      new Set(["useCreateThing"]),
    );
  };

  test("requires the create callback itself to run under a flight", () => {
    expect(check("return <Dialog onSubmit={() => create.mutate()} />")).toEqual(
      ["fixture.tsx"],
    );
    expect(
      check(
        "const once = useSingleFlight(); return <Dialog onSubmit={save} />",
      ),
    ).toEqual(["fixture.tsx"]);
    expect(
      check(`
      const once = useSingleFlight();
      return <Form onSubmit={() => { once.run(lookup); save(); }} />;
    `),
    ).toEqual(["fixture.tsx"]);
    expect(
      check(`
      const once = useSingleFlight();
      return <Form onSubmit={() => client.run(save)} />;
    `),
    ).toEqual(["fixture.tsx"]);
    expect(
      check(`
      const once = useSingleFlight();
      return <Form onSubmit={() => once.run(async () => await create.mutateAsync())} />;
    `),
    ).toEqual([]);
    expect(
      check(`
      const once = useSingleFlight();
      const submit = () => once.runSettled(start);
      const start = settled => create.mutate({}, { onSettled: settled });
      return <Dialog onSubmit={submit} />;
    `),
    ).toEqual([]);
  });

  test("an editable text draft submits through its own save action", () => {
    const draft = `
      const draft = useTextSubmission({
        onSubmit: async (value) => {
          if (!value) return false;
          await create.mutateAsync(value);
          return true;
        },
      });
    `;
    expect(
      check(`${draft}
        return <Form onSubmit={(event) => {
          event.preventDefault();
          draft.save();
        }} />;
      `),
    ).toEqual([]);
    expect(check(`${draft}return <Form onSubmit={save} />;`)).toEqual([
      "fixture.tsx",
    ]);
  });

  test("a blocking submit protects only the handler wired to it", () => {
    expect(check("return <BlockingForm onSubmit={save} />")).toEqual([]);
    expect(
      check(
        "return <Form onSubmit={save} />",
        `const Sibling = () => {
        const create = useCreateThing();
        const save = async () => await create.mutateAsync();
        const once = useSingleFlight();
        return <Form onSubmit={() => once.run(save)} />;
      };`,
      ),
    ).toEqual(["fixture.tsx"]);
    expect(
      check(`
      const form = useForm(schemaFormOptions({ onSubmit: save }));
      const submission = useBlockingSubmission({ onSubmit: () => form.handleSubmit() });
      return <Form onSubmit={submission.submit} />;
    `),
    ).toEqual([]);
    expect(
      check(`
      const submission = useBlockingSubmission({ onSubmit: save });
      return <Form onSubmit={save} />;
    `),
    ).toEqual(["fixture.tsx"]);
    expect(
      check(`
      const once = useSingleFlight();
      return <>
        <BlockingForm onSubmit={save} />
        <Form onSubmit={save} onClick={() => once.run(lookup)} />
      </>;
    `),
    ).toEqual(["fixture.tsx"]);
  });
});
