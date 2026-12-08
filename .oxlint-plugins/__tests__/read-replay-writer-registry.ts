import { panic } from "better-result";
import { parseSync } from "oxc-parser";

import type { ReplayWriterOwner } from "../case-law-replay-writer-registry.ts";
import {
  getPropertyName,
  isAstNode,
  staticStringValue,
  unwrapExpression,
} from "../utils.ts";
import type { AstNode } from "../utils.ts";

/** The unguarded writes one registry entry accounts for. */
export type ReplayWriterDebt = {
  file: string;
  kind: ReplayWriterOwner["kind"];
  sites: number;
};

const fieldsOf = (value: unknown) => {
  const object = unwrapExpression(value);
  if (
    object?.type !== "ObjectExpression" ||
    !Array.isArray(object.properties)
  ) {
    return panic("Replay registry must contain literal records");
  }
  const fields: Record<string, AstNode> = {};
  for (const property of object.properties) {
    if (
      !isAstNode(property) ||
      property.type !== "Property" ||
      property.computed
    ) {
      return panic("Replay registry fields must be static");
    }
    const key = getPropertyName(property.key);
    if (
      key === null ||
      !isAstNode(property.value) ||
      Object.hasOwn(fields, key)
    ) {
      return panic("Replay registry has an invalid or duplicate field");
    }
    fields[key] = property.value;
  }
  return fields;
};

/** An entry's site count: one unless it states more. */
const sitesOf = (value: AstNode | undefined) => {
  if (value === undefined) {
    return 1;
  }
  const sites = value.type === "Literal" ? value.value : undefined;
  return typeof sites === "number" && Number.isSafeInteger(sites) && sites > 1
    ? sites
    : panic("Replay owner sites must be an integer above one when stated");
};

/**
 * Read the debt a registry revision declares, without evaluating code from
 * that revision. Only what the ratchet compares is read: the file, the
 * classification and the site count, whatever the entry is keyed by.
 */
export const readReplayWriterDebt = (source: string): ReplayWriterDebt[] => {
  const parsed = parseSync("registry.ts", source, { range: true });
  if (parsed.errors.length > 0) {
    return panic("Cannot parse replay registry");
  }
  const declarations = parsed.program.body.flatMap((statement) =>
    statement.type === "ExportNamedDeclaration" &&
    statement.declaration?.type === "VariableDeclaration"
      ? statement.declaration.declarations
      : [],
  );
  const declaration = declarations.find(
    (value) =>
      value.id.type === "Identifier" &&
      value.id.name === "REPLAY_WRITER_REGISTRY",
  );
  const array = unwrapExpression(declaration?.init);
  if (array?.type !== "ArrayExpression" || !Array.isArray(array.elements)) {
    return panic("Replay registry must export a literal array");
  }
  return array.elements.map((element) => {
    const fields = fieldsOf(element);
    const file = staticStringValue(fields.file);
    const kind = staticStringValue(fields.kind);
    if (file === null) {
      return panic("Replay owner requires a file");
    }
    if (kind !== "pending" && kind !== "transition") {
      return panic("Unknown replay owner classification");
    }
    return { file, kind, sites: sitesOf(fields.sites) };
  });
};

/** The debt the current registry declares, in the reader's shape. */
export const replayWriterDebt = (
  owners: readonly ReplayWriterOwner[],
): ReplayWriterDebt[] =>
  owners.map(({ file, kind, sites }) => ({ file, kind, sites: sites ?? 1 }));

/**
 * Pending sites a file gained. Debt is counted per file: moving a pending
 * write to another function in its file adds none, while a new pending write
 * raises its file's count wherever it lands. A file Git reports moved
 * (`renames`, old path to new) keeps its prior count under its new path.
 */
export const addedPendingSites = (
  current: readonly ReplayWriterDebt[],
  previous: readonly ReplayWriterDebt[],
  renames: ReadonlyMap<string, string> = new Map(),
) => {
  const pendingByFile = (
    debts: readonly ReplayWriterDebt[],
    rename: (file: string) => string,
  ) => {
    const totals = new Map<string, number>();
    for (const { file, kind, sites } of debts) {
      if (kind === "pending") {
        const key = rename(file);
        totals.set(key, (totals.get(key) ?? 0) + sites);
      }
    }
    return totals;
  };
  const prior = pendingByFile(previous, (file) => renames.get(file) ?? file);
  return [...pendingByFile(current, (file) => file)]
    .map(([file, sites]) => ({ file, added: sites - (prior.get(file) ?? 0) }))
    .filter(({ added }) => added > 0);
};
