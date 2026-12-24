import { pushEach } from "@stll/collections";

import type {
  McpStructuredTextField,
  McpTextFieldSpec,
} from "@/api/mcp/tool-types";

/**
 * Foundation helpers for `McpTextFieldSpec` (design brief plan 049, Phase 1
 * of Option B). A tool would author one `McpTextFieldSpec<TPayload>[]` per
 * response shape; `deriveTextFieldPaths` turns that list into the
 * documentation-only path list a registry entry declares today, and
 * `runTextFieldSpecs` turns it into the `McpStructuredTextField[]` push list
 * `finalizeToolEgress` already consumes, replacing the four duplicated
 * `pushTextField`/`collectAnonymizableField` helpers module by module.
 *
 * No tool module is migrated to this in this commit (see plan 049 Phases
 * 2+); this file has no consumer yet beyond its own unit tests.
 */

/**
 * A spec list's documented `textFields` path list, mechanically derived from
 * the specs so the declaration cannot name a field the specs don't cover,
 * nor omit one they do. Typed structurally on just `path` (not the full
 * `McpTextFieldSpec<TPayload>`): `path` does not depend on `TPayload`, and
 * requiring one shared `TPayload` here would reject the realistic case of
 * inspecting specs from more than one tool (each with its own payload shape)
 * in the same call, over the contravariant-parameter variance of `items`.
 */
export const deriveTextFieldPaths = (
  specs: readonly { path: string }[],
): readonly string[] => specs.map((spec) => spec.path);

/**
 * Runs every spec's `items` extractor against the live payload and collects
 * one `McpStructuredTextField` per non-null, non-empty value (P4 skip-null,
 * centralized here instead of duplicated per module). `apply` closes over
 * the exact item `items` produced, so the write-back lands on the same
 * object reference `items` read from - as long as `items` itself reads from
 * the payload the caller is about to serve (not a copy of it), the anonymized
 * value is guaranteed to reach the served response.
 */
export const runTextFieldSpecs = <TPayload>(
  specs: readonly McpTextFieldSpec<TPayload>[],
  payload: TPayload,
): McpStructuredTextField[] => {
  const fields: McpStructuredTextField[] = [];

  for (const spec of specs) {
    pushEach(fields, spec.collect(payload));
  }

  return fields;
};

/**
 * Specs written for one shape, applied where that shape sits inside a larger
 * payload (a record's `detail` inside a page). `views` hands each spec the
 * inner shapes, built from the very objects the payload serves so a
 * write-back lands in the response; `path` says where a spec's path now is.
 */
export const nestTextFieldSpecs = <TOuter, TInner>(
  specs: readonly McpTextFieldSpec<TInner>[],
  {
    path,
    views,
  }: {
    path: (inner: string) => string;
    views: (payload: TOuter) => readonly TInner[];
  },
): McpTextFieldSpec<TOuter>[] =>
  specs.map((spec) => ({
    path: path(spec.path),
    collect: (payload) => views(payload).flatMap((view) => spec.collect(view)),
  }));

/**
 * Authors one `McpTextFieldSpec` with a concrete item shape (`TItem`), then
 * stores it item-shape-erased as `McpTextFieldSpec<TPayload>` so a tool's
 * spec list can mix fields over different item shapes (a matter, a recent
 * entity, a contact card, ...) in one array.
 *
 * SAFETY: the erasure only ever discards the `TItem` parameter type on
 * `scope`/`read`/`apply` (from `TItem` to `unknown`) and only ever widens
 * `items`'s return element type the same way. Every value `runTextFieldSpecs`
 * later hands back into `scope`/`read`/`apply` came from calling this same
 * spec's own `items(payload)`, so it is always genuinely a `TItem`; nothing
 * outside this module ever constructs an `unknown` value and feeds it
 * through the erased type. Type erasure over a closed pair of a producer and
 * its own consumers (never an argument to attacker-controlled or otherwise
 * unrelated code) is a standard, sound existential-type encoding. (A
 * bivariant method-shorthand signature would avoid the cast entirely, but
 * this repo's `method-signature-style` lint rule forbids method shorthand in
 * type literals, so the cast is the sanctioned way to express this here.)
 */
export const defineTextFieldSpec = <TPayload, TItem>({
  path,
  items: listItems,
  scope,
  read,
  apply,
}: {
  path: string;
  items: (payload: TPayload) => readonly TItem[];
  scope: (item: TItem, index: number) => string;
  read: (item: TItem, index: number) => string | null | undefined;
  apply: (item: TItem, value: string, index: number) => void;
}): McpTextFieldSpec<TPayload> => ({
  path,
  collect: (payload) => {
    const fields: McpStructuredTextField[] = [];
    const items = listItems(payload);
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item === undefined) {
        continue;
      }
      const value = read(item, index);
      if (typeof value !== "string" || value.length === 0) {
        continue;
      }
      fields.push({
        apply: (next) => apply(item, next, index),
        value,
        workspaceId: scope(item, index),
      });
    }
    return fields;
  },
});

/**
 * Normalized read/write pair over one text. A shape's text is not always a
 * lone scalar: a multi-select holds several array values, a paragraph holds
 * its text and its runs, a condition holds a tree. Every text becomes one unit
 * apiece, so a spec iterates units without re-deriving the shape.
 */
export type TextUnit = {
  read: () => string | null | undefined;
  write: (value: string) => void;
};

export const textUnit = (
  read: TextUnit["read"],
  write: TextUnit["write"],
): TextUnit => ({ read, write });

/** One unit per element, written back into the same array. */
export const listTextUnits = (values: string[]): TextUnit[] =>
  values.map((_value, index) =>
    textUnit(
      () => values[index],
      (value) => {
        values[index] = value;
      },
    ),
  );

/** One spec over a flat list of units that share an anonymization scope. */
export const textUnitTextFieldSpec = <TPayload>({
  path,
  scopeId,
  units,
}: {
  path: string;
  scopeId: string;
  units: (payload: TPayload) => readonly TextUnit[];
}): McpTextFieldSpec<TPayload> =>
  defineTextFieldSpec({
    path,
    items: units,
    scope: () => scopeId,
    read: (unit: TextUnit) => unit.read(),
    apply: (unit: TextUnit, value) => {
      unit.write(value);
    },
  });
