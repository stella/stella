/** What a run may do to answers after types were renamed, created or deleted. */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  documentTypeHoldingName,
  isSameDocumentTypeName,
} from "@stll/api-contract/document-type-names";
import type { NamedDocumentType } from "@stll/api-contract/document-type-names";
import { assertProperty } from "@stll/property-testing";

import type { FieldContent } from "@/api/db/schema-validators";
import {
  areColumnGatesOpen,
  isColumnUndecided,
} from "@/api/lib/document-types/column-gate";
import { heldColumnReason } from "@/api/lib/document-types/held-column";
import { renameDocumentType } from "@/api/lib/document-types/rename-type";

const COLUMN = "document-type-column";
/** The column of the first type's playbook waits for the name it had then. */
const WAITS_FOR = "Lease";
const NAMES = [WAITS_FOR, "Tenancy", "Memo", "LEASE", "NDA"] as const;

type Document = {
  name: string;
  answered: boolean;
  /** Names given to a type since the document got its answer. */
  namesGiven: string[];
};

type Step =
  | { type: "rename"; at: number; name: string }
  | { type: "create"; name: string }
  | { type: "delete"; at: number }
  | { type: "classify"; at: number; name: string };

/** A matter with one playbook column, in memory; the rules are the real ones. */
class Matter {
  types: NamedDocumentType[] = [
    { id: "lease", label: WAITS_FOR, formerNames: [] },
    { id: "nda", label: "NDA", formerNames: [] },
  ];
  documents: Document[] = [WAITS_FOR, "Tenancy", "Memo"].map((name) => ({
    name,
    answered: false,
    namesGiven: [],
  }));
  private created = 0;

  private give(name: string) {
    for (const document of this.documents) {
      document.namesGiven.push(name);
    }
  }

  rename(at: number, name: string) {
    const renamed = this.types.at(at % Math.max(this.types.length, 1));
    if (renamed === undefined) {
      return;
    }
    const outcome = renameDocumentType(this.types, renamed, name);
    if (outcome.type !== "renamed") {
      return;
    }
    this.types = this.types.map((type) =>
      type.id === renamed.id
        ? {
            id: type.id,
            label: outcome.label,
            formerNames: outcome.formerNames,
          }
        : type,
    );
    this.give(name);
  }

  create(name: string) {
    if (documentTypeHoldingName(this.types, name) !== undefined) {
      return;
    }
    this.created += 1;
    this.types = [
      ...this.types,
      { id: `created-${this.created}`, label: name, formerNames: [] },
    ];
    this.give(name);
  }

  delete(at: number) {
    const deleted = this.types.at(at % Math.max(this.types.length, 1));
    this.types = this.types.filter(({ id }) => id !== deleted?.id);
  }

  classify(at: number, name: string) {
    const document =
      this.documents.at(at % this.documents.length) ?? panic("No document");
    if (document.name !== name) {
      document.name = name;
      // Another type said by a person or the model may well close the column.
      document.answered = false;
    }
  }

  /** The documents that lost their answer in this run. */
  run(): Document[] {
    const held = heldColumnReason({
      types: this.types,
      playbookType: this.types.find(({ id }) => id === "lease"),
      typeName: WAITS_FOR,
      offeredNames: NAMES,
    });
    if (held !== null) {
      return [];
    }
    const lost: Document[] = [];
    for (const document of this.documents) {
      const gates = {
        dependencies: [
          {
            dependsOnPropertyId: COLUMN,
            condition: {
              type: "compare",
              left: { type: "property", propertyId: COLUMN },
              op: "eq",
              right: { type: "literal", value: WAITS_FOR },
            },
          },
        ],
        contents: new Map<string, FieldContent>([
          [COLUMN, { version: 1, type: "single-select", value: document.name }],
        ]),
        documentTypes: { propertyId: COLUMN, types: this.types },
      } as const;
      if (document.answered && isColumnUndecided(gates)) {
        continue;
      }
      const open = areColumnGatesOpen(gates);
      if (document.answered && !open) {
        lost.push({ ...document });
      }
      if (open !== document.answered) {
        document.answered = open;
        document.namesGiven = [];
      }
    }
    return lost;
  }

  apply(step: Step): void {
    switch (step.type) {
      case "rename":
        this.rename(step.at, step.name);
        return;
      case "create":
        this.create(step.name);
        return;
      case "delete":
        this.delete(step.at);
        return;
      case "classify":
        this.classify(step.at, step.name);
        return;
      default:
        step satisfies never;
        return panic("Unhandled step", step);
    }
  }
}

const isGiven = (document: Document, name: string): boolean =>
  document.namesGiven.some((given) => isSameDocumentTypeName(given, name));

/** Lease became Tenancy, documents of both names have answers, the type goes. */
const deletedAfterRename = (): Matter => {
  const matter = new Matter();
  matter.rename(0, "Tenancy");
  matter.run();
  expect(matter.documents.map(({ answered }) => answered)).toEqual([
    true,
    true,
    false,
  ]);
  matter.delete(0);
  return matter;
};

describe("answers after types were renamed, created or deleted", () => {
  test.each([
    ["nothing", []],
    ["the other name", ["Tenancy"]],
    ["the column's name", [WAITS_FOR]],
  ] as const)(
    "a deleted type's answers all stay when new types have %s",
    (_names, created) => {
      const matter = deletedAfterRename();
      for (const name of created) {
        matter.create(name);
      }
      expect(matter.run()).toEqual([]);
    },
  );

  test("once both names are given to two new types, they are two types", () => {
    const matter = deletedAfterRename();
    matter.create(WAITS_FOR);
    matter.create("Tenancy");
    // Accepted: the organization has said that "Tenancy" is not a "Lease".
    expect(matter.run().map(({ name }) => name)).toEqual(["Tenancy"]);
  });

  test("an answer goes only when both names were given to types since", async () => {
    const at = fc.nat({ max: 2 });
    const name = fc.constantFrom(...NAMES);
    const always = <TValue extends Step["type"]>(value: TValue) =>
      fc.constant(value);
    const change = fc.oneof(
      { weight: 4, arbitrary: fc.record({ type: always("rename"), at, name }) },
      { weight: 3, arbitrary: fc.record({ type: always("create"), name }) },
      { weight: 3, arbitrary: fc.record({ type: always("delete"), at }) },
      {
        weight: 1,
        arbitrary: fc.record({ type: always("classify"), at, name }),
      },
    );
    await assertProperty(
      "an answer goes only when both names were given to types since",
      // An answer goes only in a run, so every change is followed by one.
      fc.property(fc.array(change, { maxLength: 24 }), (changes) => {
        const matter = new Matter();
        for (const next of changes) {
          matter.apply(next);
          for (const document of matter.run()) {
            expect(isGiven(document, WAITS_FOR)).toBe(true);
            expect(isGiven(document, document.name)).toBe(true);
          }
        }
      }),
    );
  });
});
