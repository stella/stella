import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  documentTypeHoldingName,
  documentTypesNamed,
  isSameDocumentType,
} from "@stll/api-contract/document-type-names";
import type { NamedDocumentType } from "@stll/api-contract/document-type-names";
import { assertProperty } from "@stll/property-testing";

import { renameDocumentType } from "@/api/lib/document-types/rename-type";
import { LIMITS } from "@/api/lib/limits";

const type = (
  id: string,
  label: string,
  ...formerNames: string[]
): NamedDocumentType => ({ id, label, formerNames });

const idsNamed = (types: readonly NamedDocumentType[], name: string) =>
  documentTypesNamed(types, name).map(({ id }) => id);

describe("what a document type's name means", () => {
  test("a former name leads to the type that had it, in any case", () => {
    const types = [type("a", "Tenancy", "Lease"), type("b", "Loan")];

    expect(idsNamed(types, "Tenancy")).toEqual(["a"]);
    expect(idsNamed(types, " LEASE ")).toEqual(["a"]);
    expect(isSameDocumentType(types, "Lease", "tenancy")).toBe(true);
    expect(isSameDocumentType(types, "Lease", "Loan")).toBe(false);
  });

  test("a name two types share means both, also after one of them is renamed", () => {
    const first = type("a", "Lease");
    const second = type("b", "lease");
    expect(idsNamed([first, second], "Lease")).toEqual(["a", "b"]);

    const renamed = renameDocumentType([first, second], first, "Tenancy");
    expect(renamed).toEqual({
      type: "renamed",
      label: "Tenancy",
      formerNames: ["Lease"],
    });
    const types = [type("a", "Tenancy", "Lease"), second];
    // The type called so today comes first.
    expect(idsNamed(types, "Lease")).toEqual(["b", "a"]);
    expect(isSameDocumentType(types, "Lease", "Tenancy")).toBe(true);
    expect(idsNamed(types, "Tenancy")).toEqual(["a"]);
  });

  test("a name of no type is the same as itself only", () => {
    const types = [type("a", "Lease")];

    expect(isSameDocumentType(types, "Will", "Will")).toBe(true);
    expect(isSameDocumentType(types, "Will", "WILL")).toBe(false);
    expect(isSameDocumentType(types, "Will", "Lease")).toBe(false);
  });
});

describe("renaming a document type", () => {
  test("remembers the old name, and forgets it when the type takes it back", () => {
    const lease = type("a", "Lease");
    const there = renameDocumentType([lease], lease, "Tenancy");

    expect(there).toEqual({
      type: "renamed",
      label: "Tenancy",
      formerNames: ["Lease"],
    });

    const tenancy = type("a", "Tenancy", "Lease");
    expect(renameDocumentType([tenancy], tenancy, "Lease")).toEqual({
      type: "renamed",
      label: "Lease",
      formerNames: ["Tenancy"],
    });
  });

  test("another case is the same name", () => {
    const lease = type("a", "Lease");

    expect(renameDocumentType([lease], lease, "LEASE")).toEqual({
      type: "renamed",
      label: "LEASE",
      formerNames: [],
    });
  });

  test("names the type that has, or had, the name", () => {
    const loan = type("b", "Loan");
    const tenancy = type("a", "Tenancy", "Lease");

    for (const name of ["tenancy", "LEASE"]) {
      expect(renameDocumentType([tenancy, loan], loan, name)).toEqual({
        type: "name-taken",
        by: tenancy,
      });
    }
  });

  test("keeps a name it shares with an older type", () => {
    const first = type("a", "Lease");
    const second = type("b", "Lease");

    expect(renameDocumentType([first, second], second, "Lease")).toEqual({
      type: "renamed",
      label: "Lease",
      formerNames: [],
    });
  });

  test("refuses rather than forgets once the former names are full", () => {
    const former = Array.from(
      { length: LIMITS.documentTypeFormerNamesCount },
      (_, index) => `Name ${String(index)}`,
    );
    const full = type("a", "Lease", ...former);

    expect(renameDocumentType([full], full, "Tenancy")).toEqual({
      type: "former-names-full",
    });
    // A name it had before frees the place the old one takes.
    expect(renameDocumentType([full], full, "Name 3")).toEqual({
      type: "renamed",
      label: "Name 3",
      formerNames: [...former.filter((name) => name !== "Name 3"), "Lease"],
    });
  });

  test("stores each name once, also where today's name is among the former", () => {
    const repeated = type("a", "Lease", "lease", "Deed", "DEED");

    expect(renameDocumentType([repeated], repeated, "Tenancy")).toEqual({
      type: "renamed",
      label: "Tenancy",
      formerNames: ["lease", "Deed"],
    });
  });
});

const NAMES = ["Lease", "LEASE", " lease", "Loan", "loan", "Will", "Deed"];

const step = fc.record({
  action: fc.constantFrom("create", "rename", "rename", "delete"),
  at: fc.nat({ max: 5 }),
  name: fc.constantFrom(...NAMES),
});

test("every name a living document type ever had leads to it and to no other", async () => {
  await assertProperty(
    "every name a living document type ever had leads to it and to no other",
    fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
      const living = new Map<string, NamedDocumentType>();
      const everHad = new Map<string, Set<string>>();
      for (const [index, { action, at, name }] of steps.entries()) {
        const before = [...living.values()];
        const target = before.at(at);
        if (action === "create") {
          if (documentTypeHoldingName(before, name) === undefined) {
            const id = String(index);
            living.set(id, type(id, name));
            everHad.set(id, new Set([name]));
          }
        } else if (target !== undefined && action === "delete") {
          living.delete(target.id);
          everHad.delete(target.id);
        } else if (target !== undefined) {
          const outcome = renameDocumentType(before, target, name);
          if (outcome.type === "renamed") {
            living.set(
              target.id,
              type(target.id, outcome.label, ...outcome.formerNames),
            );
            everHad.get(target.id)?.add(name);
          }
        }
        const types = [...living.values()];

        for (const [id, names] of everHad) {
          for (const had of names) {
            expect(idsNamed(types, had)).toEqual([id]);
          }
        }
        for (const left of NAMES) {
          for (const right of NAMES) {
            expect(isSameDocumentType(types, left, right)).toBe(
              isSameDocumentType(types, right, left),
            );
          }
        }
      }
    }),
  );
});
