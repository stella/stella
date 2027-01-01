import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { NamedDocumentType } from "@stll/api-contract/document-type-names";
import type { ConditionNode } from "@stll/conditions";
import { assertProperty } from "@stll/property-testing";

import type { FieldContent } from "@/api/db/schema-validators";
import {
  areColumnGatesOpen,
  isColumnUndecided,
} from "@/api/lib/document-types/column-gate";
import type { DocumentTypeColumn } from "@/api/lib/document-types/column-gate";
import { renameDocumentType } from "@/api/lib/document-types/rename-type";

const COLUMN = "document-type-column";

const type = (
  id: string,
  label: string,
  ...formerNames: string[]
): NamedDocumentType => ({ id, label, formerNames });

const equals = (name: string, propertyId = COLUMN): ConditionNode => ({
  type: "compare",
  left: { type: "property", propertyId },
  op: "eq",
  right: { type: "literal", value: name },
});
const equalsReversed = (name: string): ConditionNode => ({
  type: "compare",
  left: { type: "literal", value: name },
  op: "eq",
  right: { type: "property", propertyId: COLUMN },
});
const differs = (name: string): ConditionNode => ({
  type: "compare",
  left: { type: "property", propertyId: COLUMN },
  op: "neq",
  right: { type: "literal", value: name },
});
const isOneOf = (...names: string[]): ConditionNode => ({
  type: "predicate",
  operand: { type: "property", propertyId: COLUMN },
  op: "in",
  value: names,
});
const reads = (
  op: "contains" | "not_contains" | "starts_with" | "ends_with",
  value: string,
): ConditionNode => ({
  type: "predicate",
  operand: { type: "property", propertyId: COLUMN },
  op,
  value,
});
const every = (...children: ConditionNode[]): ConditionNode => ({
  type: "group",
  combinator: "and",
  children,
});
const none = (...children: ConditionNode[]): ConditionNode => ({
  type: "group",
  combinator: "or",
  negated: true,
  children,
});

const opens = (
  condition: ConditionNode | null,
  documentName: string | null,
  documentTypes: DocumentTypeColumn | null,
  propertyId = COLUMN,
) =>
  areColumnGatesOpen({
    dependencies: [{ dependsOnPropertyId: propertyId, condition }],
    contents: new Map<string, FieldContent>([
      [propertyId, { version: 1, type: "single-select", value: documentName }],
    ]),
    documentTypes,
  });

/** "Lease" is called "Tenancy" now; "NDA" kept its name. */
const RENAMED: DocumentTypeColumn = {
  propertyId: COLUMN,
  types: [type("lease", "Tenancy", "Lease"), type("nda", "NDA")],
};

describe("a condition on the document type column", () => {
  test.each([
    ["eq", equals("Lease"), true],
    ["eq, the other way round", equalsReversed("Lease"), true],
    ["in", isOneOf("Loan", "Lease"), true],
    ["eq in a group", every(equals("Lease")), true],
    ["neq in a group that excludes", none(differs("Lease")), true],
    ["eq of another type", equals("NDA"), false],
    ["neq of another type", differs("NDA"), true],
  ] as const)(
    "%s means the type whichever of its names a document has",
    (_operator, condition, expected) => {
      for (const documentName of ["Lease", "Tenancy", "tenancy "]) {
        expect(opens(condition, documentName, RENAMED)).toBe(expected);
      }
    },
  );

  test.each([
    ["neq", differs("Lease")],
    ["neq in a group", every(every(differs("Lease")))],
    ["eq in a group that excludes", none(equals("Lease"))],
    ["in in a group that excludes", none(isOneOf("Loan", "Lease"))],
  ] as const)(
    "%s keeps out only the name that was written",
    (_operator, condition) => {
      expect(opens(condition, "Lease", RENAMED)).toBe(false);
      expect(opens(condition, "Tenancy", RENAMED)).toBe(true);
    },
  );

  test("a condition on the new name takes documents that have the former one", () => {
    expect(opens(equals("Tenancy"), "Lease", RENAMED)).toBe(true);
  });

  test("a name of no type is a name of its own", () => {
    expect(opens(equals("Memo"), "Memo", RENAMED)).toBe(true);
    expect(opens(equals("Memo"), "memo", RENAMED)).toBe(false);
    expect(opens(equals("Lease"), "Memo", RENAMED)).toBe(false);
    expect(opens(differs("Memo"), "Lease", RENAMED)).toBe(true);
  });

  test("a name two types shared leads to both once one of them is renamed", () => {
    const shared: DocumentTypeColumn = {
      propertyId: COLUMN,
      types: [type("first", "Tenancy", "Lease"), type("second", "Lease")],
    };
    expect(opens(equals("Lease"), "Lease", shared)).toBe(true);
    expect(opens(equals("Tenancy"), "Lease", shared)).toBe(true);
    expect(opens(equals("Lease"), "Tenancy", shared)).toBe(true);
  });

  test("operators on the text read the name as it is written", () => {
    expect(opens(reads("contains", "Lea"), "Lease", RENAMED)).toBe(true);
    expect(opens(reads("contains", "Lease"), "Tenancy", RENAMED)).toBe(false);
    expect(opens(reads("not_contains", "Lease"), "Tenancy", RENAMED)).toBe(
      true,
    );
    expect(opens(reads("starts_with", "Ten"), "Lease", RENAMED)).toBe(false);
    expect(opens(reads("ends_with", "ase"), "Lease", RENAMED)).toBe(true);
  });

  test.each([
    ["another column", { ...RENAMED, propertyId: "new-document-type-column" }],
    ["a matter without the column", { ...RENAMED, propertyId: null }],
  ] as const)(
    "in %s a shared type gives a column and never keeps a document from one",
    (_column, documentTypes) => {
      for (const giving of [
        equals("Lease"),
        equalsReversed("Lease"),
        isOneOf("Loan", "Lease"),
        none(differs("Lease")),
      ]) {
        expect(opens(giving, "Tenancy", documentTypes)).toBe(true);
        expect(opens(giving, "NDA", documentTypes)).toBe(false);
      }
      for (const excluding of [
        differs("Lease"),
        none(equals("Lease")),
        none(isOneOf("Lease")),
      ]) {
        expect(opens(excluding, "Tenancy", documentTypes)).toBe(true);
        expect(opens(excluding, "Lease", documentTypes)).toBe(false);
      }
    },
  );

  test("a type that takes a name written by hand closes no column", () => {
    // Before the rename "Memo" named no type, so the document had the column.
    const renamed = {
      propertyId: COLUMN,
      types: [type("lease", "Memo", "Lease")],
    };
    expect(opens(differs("Lease"), "Memo", renamed)).toBe(true);
  });

  test.each([
    ["another type", equals("Lease"), "NDA", false],
    ["a name that means no type", equals("Lease"), "Memo", true],
    ["a type, in a column for a name of no type", equals("Memo"), "NDA", true],
    ["one more type, in a list", isOneOf("Lease", "Loan"), "NDA", true],
    ["the name itself, in a column for it", equals("Memo"), "Memo", false],
    ["the name a column keeps out", differs("Memo"), "Memo", false],
    ["no name", equals("Memo"), null, false],
  ] as const)(
    "a closed column is undecided only between two names of which one means no type: %s",
    (_name, condition, documentName, expected) => {
      const gates = {
        dependencies: [
          { dependsOnPropertyId: "file", condition: null },
          { dependsOnPropertyId: COLUMN, condition },
        ],
        contents: new Map<string, FieldContent>([
          [COLUMN, { version: 1, type: "single-select", value: documentName }],
        ]),
      };
      expect(isColumnUndecided({ ...gates, documentTypes: RENAMED })).toBe(
        expected,
      );
      expect(isColumnUndecided({ ...gates, documentTypes: null })).toBe(false);
    },
  );

  test("values that name no type are compared as they are", () => {
    expect(opens(equals("Prague"), "prague", RENAMED)).toBe(false);
    expect(opens(equals("Lease"), "Tenancy", null)).toBe(false);
  });

  test("a document without a type and a column without a gate stay as they were", () => {
    expect(opens(equals("Lease"), null, RENAMED)).toBe(false);
    expect(opens(null, "Lease", RENAMED)).toBe(true);
  });

  test("a rename never closes a column a document gets", async () => {
    // Two of the types share a name.
    const TYPE_NAMES = ["Lease", "NDA", "Loan", "Lease"] as const;
    const HANDWRITTEN = ["Memo", "Letter"] as const;
    const written = fc
      .constantFrom(...TYPE_NAMES, ...HANDWRITTEN)
      .chain((name) =>
        fc.constantFrom(name, name.toUpperCase(), ` ${name.toLowerCase()}`),
      );
    const { condition } = fc.letrec<{ condition: ConditionNode }>((tie) => ({
      condition: fc.oneof(
        { maxDepth: 3 },
        written.map(equals),
        written.map(equalsReversed),
        written.map(differs),
        fc
          .array(written, { minLength: 1, maxLength: 3 })
          .map((names) => isOneOf(...names)),
        fc.record({
          type: fc.constant("group" as const),
          combinator: fc.constantFrom("and" as const, "or" as const),
          negated: fc.boolean(),
          children: fc.array(tie("condition"), { minLength: 1, maxLength: 3 }),
        }),
      ),
    }));
    const renames = fc.array(
      fc.record({
        at: fc.nat({ max: TYPE_NAMES.length - 1 }),
        label: fc.constantFrom(
          ...TYPE_NAMES,
          "Tenancy",
          "Secrecy",
          "LEASE",
          "Credit",
          // A type may take a name somebody wrote by hand before.
          ...HANDWRITTEN,
        ),
      }),
      { maxLength: 6 },
    );

    await assertProperty(
      "a rename never closes a column a document gets",
      fc.property(condition, written, renames, (gate, documentName, steps) => {
        let types = TYPE_NAMES.map((name, index) => type(String(index), name));
        const before = opens(gate, documentName, {
          propertyId: COLUMN,
          types,
        });
        for (const { at, label } of steps) {
          const renamed = types.at(at) ?? panic("No such type");
          const outcome = renameDocumentType(types, renamed, label);
          if (outcome.type === "renamed") {
            types = types.map((other) =>
              other.id === renamed.id
                ? type(renamed.id, outcome.label, ...outcome.formerNames)
                : other,
            );
          }
          if (before) {
            expect(
              opens(gate, documentName, { propertyId: COLUMN, types }),
            ).toBe(true);
          }
        }
      }),
    );
  });
});
