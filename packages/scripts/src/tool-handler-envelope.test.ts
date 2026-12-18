import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { type Node, parseSource, walk } from "./syntax-tree";

const API_SOURCE = path.resolve(import.meta.dirname, "../../../apps/api/src");

/** Every map of tool handlers is named so; a lookup in one runs a handler. */
const HANDLER_MAP_SUFFIX = "_TOOL_HANDLERS";
const HANDLER_LOOKUP = "getStaticMcpToolHandler";
const ENVELOPE = "runToolHandlerCall";

/**
 * Handler lookups that run inside another handler, which its own entry point
 * already runs in the envelope. A file here must still hold such a lookup.
 */
const NESTED_IN_A_HANDLER: Readonly<Record<string, string>> = {
  "mcp/research-admin-tools.ts":
    "create_organization's handler runs write_capability as its own step",
  "mcp/document-file-upload.ts":
    "upload_document_version's handler runs write_capability to reserve the upload",
};

const isFunction = (node: Node): boolean =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";

const isHandlerAccess = (node: Node): boolean =>
  (node.type === "MemberExpression" &&
    node.object.type === "Identifier" &&
    node.object.name.endsWith(HANDLER_MAP_SUFFIX)) ||
  (node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === HANDLER_LOOKUP);

/** Whether `ancestors` (nearest last) hold the `run` of an envelope call. */
const insideEnvelopeRun = (ancestors: readonly Node[]): boolean =>
  ancestors.some((node, index) => {
    const property = ancestors[index - 1];
    const object = ancestors[index - 2];
    const call = ancestors[index - 3];
    return (
      isFunction(node) &&
      property?.type === "Property" &&
      property.key.type === "Identifier" &&
      property.key.name === "run" &&
      object?.type === "ObjectExpression" &&
      call?.type === "CallExpression" &&
      call.callee.type === "Identifier" &&
      call.callee.name === ENVELOPE &&
      call.arguments.at(0) === object
    );
  });

/** The name a lookup is kept in (`const handler = lookup(...)`), if any. */
const keptAs = (ancestors: readonly Node[], node: Node): string | undefined => {
  const parent = ancestors.at(-1);
  return parent?.type === "VariableDeclarator" &&
    parent.init === node &&
    parent.id.type === "Identifier"
    ? parent.id.name
    : undefined;
};

/** A use that only asks whether the lookup found a handler. */
const isPresenceCheck = (ancestors: readonly Node[]): boolean => {
  const parent = ancestors.at(-1);
  return (
    (parent?.type === "UnaryExpression" && parent.operator === "!") ||
    (parent?.type === "BinaryExpression" &&
      ["===", "!=="].includes(parent.operator))
  );
};

const isLookupDefinition = (ancestors: readonly Node[]): boolean =>
  ancestors.some(
    (node) =>
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.id.name === HANDLER_LOOKUP,
  );

type Placement = {
  line: number;
  kind: "map" | "lookup" | "envelope" | "kept" | "outside";
  keptAs?: string;
};

/** Where every handler lookup in `source` sits, and every use of one kept. */
export const handlerPlacements = (
  fileName: string,
  source: string,
): readonly Placement[] => {
  const parsed = parseSource(fileName, source);
  const placements: Placement[] = [];
  const kept = new Set<string>();
  walk(parsed.program, (node, ancestors) => {
    if (!isHandlerAccess(node)) {
      return;
    }
    const { line } = parsed.locate(node.start);
    const name = keptAs(ancestors, node);
    if (!ancestors.some(isFunction)) {
      placements.push({ line, kind: "map" });
    } else if (isLookupDefinition(ancestors)) {
      placements.push({ line, kind: "lookup" });
    } else if (insideEnvelopeRun(ancestors)) {
      placements.push({ line, kind: "envelope" });
    } else if (name === undefined) {
      placements.push({ line, kind: "outside" });
    } else {
      kept.add(name);
      placements.push({ line, kind: "kept", keptAs: name });
    }
  });
  walk(parsed.program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (
      node.type !== "Identifier" ||
      !kept.has(node.name) ||
      (parent?.type === "VariableDeclarator" && parent.id === node) ||
      (parent?.type === "MemberExpression" &&
        !parent.computed &&
        parent.property === node) ||
      (parent?.type === "Property" && parent.key === node && !parent.shorthand)
    ) {
      return;
    }
    if (!insideEnvelopeRun(ancestors) && !isPresenceCheck(ancestors)) {
      placements.push({
        line: parsed.locate(node.start).line,
        kind: "outside",
      });
    }
  });
  return placements;
};

const outsideEnvelope = (fileName: string, source: string): number[] =>
  handlerPlacements(fileName, source)
    .filter(({ kind }) => kind === "outside")
    .map(({ line }) => line);

test("every tool handler runs inside the call envelope", () => {
  const sources = new Bun.Glob("**/*.ts").scanSync({ cwd: API_SOURCE });
  const outside = new Map<string, number[]>();
  for (const file of sources) {
    if (file.endsWith(".test.ts") || file.startsWith("tests/")) {
      continue;
    }
    const source = readFileSync(path.join(API_SOURCE, file), "utf-8");
    // Only a file that names a handler map or the lookup can reach a
    // handler; parsing the rest would find nothing.
    if (
      !source.includes(HANDLER_MAP_SUFFIX) &&
      !source.includes(HANDLER_LOOKUP)
    ) {
      continue;
    }
    const lines = outsideEnvelope(file, source);
    if (lines.length > 0) {
      outside.set(file, lines);
    }
  }
  // Each nested lookup is still there, so the list cannot outlive its reason.
  expect([...outside.keys()].toSorted()).toEqual(
    Object.keys(NESTED_IN_A_HANDLER).toSorted(),
  );
});

test.each([
  {
    name: "a lookup run outside the envelope",
    source: `const f = async () => await READ_TOOL_HANDLERS[name]({ args });`,
    outside: [1],
  },
  {
    name: "a lookup handed to another call outside the envelope",
    source: `const f = async () => await later({ handler: WRITE_TOOL_HANDLERS[name] });`,
    outside: [1],
  },
  {
    name: "a lookup kept and run outside the envelope",
    source: [
      "const f = async () => {",
      "  const handler = getStaticMcpToolHandler(name);",
      "  if (!handler) return;",
      "  await runToolHandlerCall({ run: async () => 1 });",
      "  return await handler({ args });",
      "};",
    ].join("\n"),
    outside: [5],
  },
  {
    name: "an envelope call elsewhere in the file",
    source: [
      "const f = async () => {",
      "  await runToolHandlerCall({ run: async () => 1 });",
      "  return await READ_TOOL_HANDLERS[name]({ args });",
      "};",
    ].join("\n"),
    outside: [3],
  },
  {
    name: "a lookup run inside the envelope",
    source: [
      "const f = async () => {",
      "  const handler = getStaticMcpToolHandler(name);",
      "  if (!handler) return;",
      "  return await runToolHandlerCall({",
      "    run: async () => await handler({ args }),",
      "  });",
      "};",
    ].join("\n"),
    outside: [],
  },
  {
    name: "a map built from other maps",
    source: `export const READ_TOOL_HANDLERS = { a: DOCUMENT_TOOL_HANDLERS.a };`,
    outside: [],
  },
])("the envelope guard reads $name", ({ source, outside }) => {
  expect(outsideEnvelope("source.ts", source)).toEqual([...outside]);
});
