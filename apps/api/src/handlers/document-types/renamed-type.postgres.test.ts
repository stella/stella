/** A playbook run leaves a matter as it is when its type has another name. */
import { describe, expect, test } from "bun:test";

import {
  type ClassifiedMatter,
  withClassifiedMatter,
} from "@/api/tests/helpers/classified-matter";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const RENAMED = {
  code: 409,
  response: { code: "playbook_document_type_renamed", retryable: false },
};
/** The refusal names both names, so that the person can go back. */
const RENAMED_TO_TENANCY = {
  code: 409,
  response: {
    ...RENAMED.response,
    playbookType: { current: "Tenancy", columns: "Lease" },
  },
};
const NOT_OFFERED = {
  code: 400,
  response: { code: "playbook_scope_unresolved", retryable: false },
};
const NAME_TAKEN = {
  code: 409,
  response: { code: "document_type_name_taken", retryable: false },
};

/** Two leases with stored answers; a person has fixed those of one of them. */
const answeredLeases = async (matter: ClassifiedMatter) => {
  await matter.addDocument("Office", "Lease");
  await matter.addDocument("Warehouse", "Lease");
  await matter.addDocument("Secrecy", "NDA");
  expect(await matter.run("lease")).toMatchObject({ documentRunCount: 2 });
  expect(await matter.answered()).toEqual(["Office", "Warehouse"]);
  await matter.lockAnswers("Warehouse");
};

type Stored = Awaited<ReturnType<ClassifiedMatter["stored"]>>;

/** What the documents were answered. A run writes its answers as new rows, and
 *  one without a verdict yet has no answer to lose. */
const answersOf = ({ answers }: Stored) =>
  answers.flatMap(({ entityVersionId, propertyId, content }) =>
    content.type === "unsupported"
      ? []
      : [{ entityVersionId, propertyId, content }],
  );

/** What each column waits for. A run writes that as new rows too. */
const gatesOf = ({ gates }: Stored) =>
  gates
    .flatMap(({ propertyId, condition }) =>
      condition === null ? [] : [{ propertyId, condition }],
    )
    .toSorted((left, right) => (left.propertyId < right.propertyId ? -1 : 1));

if (!databaseUrl || !runPostgresTests) {
  describe.skip("a renamed document type on Postgres", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("a renamed document type on Postgres", () => {
    test.each([
      ["only the former name", ["Lease", "NDA"], "Lease"],
      ["both names", ["Lease", "Tenancy", "NDA"], "Tenancy"],
      ["only the new name", ["Tenancy", "NDA"], "Tenancy"],
      ["the former name in capitals", ["LEASE", "NDA"], "LEASE"],
    ] as const)(
      "a playbook goes on after its type is renamed in a matter that offers %s",
      async (_offer, offered, garageType) => {
        await withClassifiedMatter(databaseUrl, async (matter) => {
          await answeredLeases(matter);
          await matter.rename("lease", "Tenancy");
          await matter.offer(offered);
          const before = await matter.stored();

          expect(await matter.upload("Garage", garageType)).toEqual({
            status: "started",
          });
          expect(await matter.answered()).toEqual([
            "Garage",
            "Office",
            "Warehouse",
          ]);
          expect(await matter.runColumnsOf("lease")).toEqual({
            status: "started",
          });
          expect(await matter.retryCell("lease", "Office")).toEqual({
            status: "started",
          });
          expect(await matter.run("lease")).toMatchObject({
            runPropertyCount: 2,
          });

          const after = await matter.stored();
          expect(await matter.answered()).toEqual([
            "Garage",
            "Office",
            "Warehouse",
          ]);
          expect(answersOf(after)).toEqual(
            expect.arrayContaining(answersOf(before)),
          );
          expect(after.cells).toEqual(before.cells);
          expect(gatesOf(after)).toEqual(gatesOf(before));
        });
      },
    );

    test.each(["ai-model", "playbook-verdict"] as const)(
      "each column keeps the name it waits for when the %s column has another one",
      async (column) => {
        await withClassifiedMatter(databaseUrl, async (matter) => {
          await answeredLeases(matter);
          await matter.rename("lease", "Tenancy");
          await matter.waitFor("lease", column, "Tenancy");
          const before = await matter.stored();

          expect(await matter.run("lease")).toMatchObject({
            runPropertyCount: 2,
          });
          const after = await matter.stored();
          expect(gatesOf(after)).toEqual(gatesOf(before));
          expect(answersOf(after)).toEqual(
            expect.arrayContaining(answersOf(before)),
          );
        });
      },
    );

    test("a position added after the rename waits for the name the playbook's columns have", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.rename("lease", "Tenancy");
        await matter.addPosition("lease");

        expect(await matter.run("lease")).toMatchObject({
          runPropertyCount: 4,
        });
        expect(
          gatesOf(await matter.stored()).map(({ condition }) =>
            condition.type === "compare" && condition.right.type === "literal"
              ? condition.right.value
              : null,
          ),
        ).toEqual(["Lease", "Lease", "Lease", "Lease"]);
        expect(await matter.answered()).toEqual([
          "Office",
          "Office",
          "Warehouse",
          "Warehouse",
        ]);
      });
    });

    test.each([
      ["ai-model", "Tenancy"],
      ["playbook-verdict", "Lease"],
    ] as const)(
      "a position added when the %s column has another name takes the first column's, %s",
      async (column, firstName) => {
        await withClassifiedMatter(databaseUrl, async (matter) => {
          await answeredLeases(matter);
          await matter.rename("lease", "Tenancy");
          await matter.waitFor("lease", column, "Tenancy");
          const before = gatesOf(await matter.stored());
          await matter.addPosition("lease");
          await matter.run("lease");

          const known = new Set(before.map(({ propertyId }) => propertyId));
          expect(
            gatesOf(await matter.stored())
              .filter(({ propertyId }) => !known.has(propertyId))
              .map(({ condition }) =>
                condition.type === "compare" &&
                condition.right.type === "literal"
                  ? condition.right.value
                  : null,
              ),
          ).toEqual([firstName, firstName]);
        });
      },
    );

    test("a run reviews the documents of the type under every name they have", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await matter.addDocument("Office", "Lease");
        await matter.addDocument("Secrecy", "NDA");
        await matter.rename("lease", "Tenancy");
        await matter.addDocument("Garage", "Tenancy");
        await matter.addDocument("Warehouse", "LEASE");
        await matter.addDocument("Letter", "Leasehold");

        expect(await matter.run("lease")).toEqual({
          runPropertyCount: 2,
          documentRunCount: 3,
          documentsWithoutRun: 0,
        });
        expect(await matter.answered()).toEqual([
          "Garage",
          "Office",
          "Warehouse",
        ]);
      });
    });

    test.each(["Lease", "LEASE", "Tenancy"])(
      "the run of every matching playbook includes a renamed type's when its document is called %s",
      async (typeName) => {
        await withClassifiedMatter(databaseUrl, async (matter) => {
          await matter.addDocument("Secrecy", "NDA");
          await matter.rename("lease", "Tenancy");
          await matter.addDocument("Office", typeName);

          expect(await matter.runAll()).toEqual({
            playbooksRun: 2,
            runPropertyCount: 4,
            documentRunCount: 2,
            refusals: [],
          });
          expect(await matter.answered()).toEqual(["Office", "Secrecy"]);
        });
      },
    );

    test("the run of every matching playbook leaves out a type no document has under any name", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await matter.addDocument("Secrecy", "NDA");
        await matter.addDocument("Letter", "Leasehold");
        await matter.rename("lease", "Tenancy");

        expect(await matter.runAll()).toMatchObject({
          playbooksRun: 1,
          documentRunCount: 1,
        });
      });
    });

    test("a playbook starts under the former name while the matter offers no other", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await matter.addDocument("Office", "Lease");
        await matter.rename("lease", "Tenancy");

        expect(await matter.run("lease")).toMatchObject({
          runPropertyCount: 2,
        });
        expect(await matter.answered()).toEqual(["Office"]);
      });
    });

    test("no run of the playbook changes what is stored after a rename nobody kept", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.renameUnremembered("lease", "Tenancy");
        const before = await matter.stored();

        const answers = {
          columns: await matter.run("lease"),
          reviewOnly: await matter.run("lease", "none"),
        };

        expect(await matter.answered()).toEqual(["Office", "Warehouse"]);
        expect(await matter.stored()).toEqual(before);
        expect(answers).toMatchObject({
          columns: RENAMED_TO_TENANCY,
          reviewOnly: RENAMED_TO_TENANCY,
        });
      });
    });

    test.each([
      [
        "renamed",
        async (matter: ClassifiedMatter) => {
          await matter.rename("lease", "Tenancy");
        },
      ],
      [
        "deleted",
        async (matter: ClassifiedMatter) => {
          await matter.deleteType("lease");
        },
      ],
    ] as const)(
      "the columns go on under the name the matter offers after the type is %s",
      async (_change, change) => {
        await withClassifiedMatter(databaseUrl, async (matter) => {
          await answeredLeases(matter);
          await change(matter);
          const before = await matter.stored();

          expect(await matter.upload("Garage", "Lease")).toEqual({
            status: "started",
          });
          expect(await matter.sorted()).toMatchObject({ Garage: "Lease" });
          expect(await matter.answered()).toEqual([
            "Garage",
            "Office",
            "Warehouse",
          ]);
          const after = await matter.stored();
          expect(after.answers).toEqual(expect.arrayContaining(before.answers));
          expect(after.gates).toEqual(before.gates);

          const started = {
            edit: await matter.runDocument("Office", "Lease"),
            ownColumns: await matter.runColumnsOf("lease"),
            cell: await matter.retryCell("lease", "Office"),
          };
          expect(started).toEqual({
            edit: { status: "started" },
            ownColumns: { status: "started" },
            cell: { status: "started" },
          });
          expect(await matter.answered()).toEqual([
            "Garage",
            "Office",
            "Warehouse",
          ]);
          const last = await matter.stored();
          expect(last.cells).toEqual(before.cells);
          expect(last.gates).toEqual(before.gates);
        });
      },
    );

    test.each([
      ["both names", ["Lease", "Tenancy", "NDA"]],
      ["only the new name", ["Tenancy", "NDA"]],
    ] as const)(
      "after a rename nobody kept, a matter that offers %s keeps the columns that wait for the former one and runs the rest",
      async (_offer, offered) => {
        await withClassifiedMatter(databaseUrl, async (matter) => {
          await answeredLeases(matter);
          expect(await matter.run("nda")).toMatchObject({
            documentRunCount: 1,
          });
          await matter.renameUnremembered("lease", "Tenancy");
          await matter.offer(offered);
          const before = await matter.stored();

          expect(await matter.runColumnsOf("lease")).toMatchObject(
            RENAMED_TO_TENANCY,
          );
          expect(await matter.retryCell("lease", "Office")).toMatchObject(
            RENAMED_TO_TENANCY,
          );
          expect(await matter.stored()).toEqual(before);

          expect(await matter.upload("Second secrecy", "NDA")).toEqual({
            status: "started",
          });
          expect(await matter.upload("Garage", "Tenancy")).toEqual({
            status: "started",
          });
          expect((await matter.stored()).answers).toEqual(
            expect.arrayContaining(before.answers),
          );
          // Sorted under the new name, the document keeps its earlier answer.
          expect(await matter.runDocument("Office", "Tenancy")).toEqual({
            status: "started",
          });
          expect(await matter.sorted()).toMatchObject({
            Garage: "Tenancy",
            Office: "Tenancy",
          });
          expect(await matter.answered()).toEqual([
            "Office",
            "Second secrecy",
            "Secrecy",
            "Warehouse",
          ]);
          for (const body of [{}, { propertyIds: [] as [] }]) {
            // db-await-in-loop: two starts of one test matter, one after another
            await matter.offer(offered);
            // db-await-in-loop: two starts of one test matter, one after another
            expect(await matter.runMatter(body)).toEqual({ status: "started" });
          }
          // One that named the columns and waited while the names changed.
          expect(await matter.runColumnsOf("lease", "earlier")).toEqual({
            status: "skipped",
          });
          expect(await matter.answered()).toEqual([
            "Office",
            "Second secrecy",
            "Secrecy",
            "Warehouse",
          ]);
        });
      },
    );

    test("columns whose type name the matter no longer offers are left as they are", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.offer(["NDA"]);
        const before = await matter.stored();

        expect(await matter.runColumnsOf("lease")).toMatchObject(NOT_OFFERED);
        expect(await matter.retryCell("lease", "Office")).toMatchObject(
          NOT_OFFERED,
        );
        expect(await matter.stored()).toEqual(before);

        expect(await matter.runDocument("Office", "NDA")).toEqual({
          status: "started",
        });
        expect(await matter.sorted()).toMatchObject({ Office: "NDA" });
        expect(await matter.answered()).toEqual(["Office", "Warehouse"]);

        // The columns of a deleted playbook stay, with the name they wait for.
        await matter.deletePlaybook("lease");
        expect(await matter.runDocument("Office", "NDA")).toEqual({
          status: "started",
        });
        expect(await matter.answered()).toEqual(["Office", "Warehouse"]);
      });
    });

    test("following the advice for one playbook keeps the answers of another of the same type", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.scopePlaybook("nda", "lease");
        await matter.renameUnremembered("lease", "Tenancy");
        expect(await matter.run("nda")).toMatchObject(NOT_OFFERED);

        await matter.offer(["Lease", "Tenancy", "NDA"]);
        await matter.runDocument("Office", "Tenancy");
        await matter.runDocument("Warehouse", "Tenancy");
        expect(await matter.answered()).toEqual(["Office", "Warehouse"]);

        const { answers } = await matter.stored();
        expect(await matter.run("nda")).toMatchObject({ documentRunCount: 2 });
        expect((await matter.stored()).answers).toEqual(
          expect.arrayContaining(answers),
        );
      });
    });

    test("columns that do not wait for the renamed type still run", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await matter.addDocument("Office", "Lease");
        await matter.addDocument("Secrecy", "NDA");
        await matter.rename("lease", "Tenancy");
        // Every document has its type already, so nothing is left to do.
        expect(await matter.runMatter()).toEqual({ status: "skipped" });

        expect(await matter.run("nda")).toMatchObject({ documentRunCount: 1 });
        await matter.addDocument("Second secrecy", "NDA");
        expect(await matter.runColumnsOf("nda")).toEqual({ status: "started" });
        expect(await matter.answered()).toEqual(["Second secrecy", "Secrecy"]);
      });
    });

    test("the run of every playbook names the refused one and runs the others", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.renameUnremembered("lease", "Tenancy");

        expect(await matter.runAll()).toMatchObject({
          playbooksRun: 1,
          documentRunCount: 1,
          refusals: [
            {
              code: RENAMED.response.code,
              playbookName: "Lease review",
              playbookType: { current: "Tenancy", columns: "Lease" },
            },
          ],
        });
        expect(await matter.answered()).toEqual([
          "Office",
          "Secrecy",
          "Warehouse",
        ]);
      });
    });

    test("offering the new name does not let a run past the stored one", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.renameUnremembered("lease", "Tenancy");
        await matter.offer(["Lease", "Tenancy", "NDA"]);
        const before = await matter.stored();

        expect(await matter.run("lease")).toMatchObject(RENAMED);
        expect(await matter.stored()).toEqual(before);
      });
    });

    test("the playbook runs again once the type has its name back", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.renameUnremembered("lease", "Tenancy");
        expect(await matter.run("lease")).toMatchObject(RENAMED);
        await matter.rename("lease", "Lease");
        await matter.addDocument("Garage", "Lease");

        expect(await matter.run("lease")).toMatchObject({
          runPropertyCount: 2,
        });
        expect(await matter.answered()).toEqual([
          "Garage",
          "Office",
          "Warehouse",
        ]);
      });
    });

    test("two types that swapped names through a third do not take over each other's columns", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        expect(await matter.run("nda")).toMatchObject({ documentRunCount: 1 });
        await matter.rename("lease", "Between");
        expect(await matter.rename("nda", "Lease")).toMatchObject({
          code: 409,
          response: {
            code: "document_type_former_name_taken",
            documentTypeName: "Between",
          },
        });
        // Swapped where the types kept no former names. The first one still
        // has "Lease" from above, so its columns are its own.
        await matter.renameUnremembered("nda", "Lease");
        await matter.renameUnremembered("lease", "NDA");
        const before = await matter.stored();

        expect(await matter.run("nda")).toMatchObject(RENAMED);
        expect(await matter.stored()).toEqual(before);
        expect(await matter.run("lease")).toMatchObject({
          runPropertyCount: 2,
        });
        const after = await matter.stored();
        expect(answersOf(after)).toEqual(
          expect.arrayContaining(answersOf(before)),
        );
        expect(gatesOf(after)).toEqual(gatesOf(before));
      });
    });

    test("two types that shared a name keep their answers when one of them is renamed", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        // Named alike before a name could belong to one type only.
        await matter.renameUnremembered("nda", "Lease");
        expect(await matter.run("nda")).toMatchObject({ documentRunCount: 2 });
        await matter.rename("lease", "Tenancy");
        const before = await matter.stored();

        await matter.addDocument("Garage", "Lease");
        for (const key of ["lease", "nda"] as const) {
          // db-await-in-loop: two starts of one test matter, one after another
          expect(await matter.runColumnsOf(key)).toEqual({ status: "started" });
        }
        await matter.runDocument("Office", "Lease");
        const after = await matter.stored();
        expect(after.gates).toEqual(before.gates);
        expect(answersOf(after)).toEqual(
          expect.arrayContaining(answersOf(before)),
        );
        expect(after.answers.length).toBeGreaterThan(before.answers.length);
      });
    });

    test("columns two types shared keep their answers when the other type is renamed as well", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.renameUnremembered("nda", "Lease");
        expect(await matter.run("nda")).toMatchObject({ documentRunCount: 2 });
        await matter.rename("lease", "Tenancy");
        await matter.offer(["Lease", "Tenancy", "Secrecy"]);
        // Its answers in the columns of the other type were given to "Lease".
        await matter.sortAgain("Office", "Tenancy");
        await matter.rename("nda", "Secrecy");
        const before = await matter.stored();

        expect(await matter.run("nda")).toMatchObject({ runPropertyCount: 2 });
        expect(await matter.run("lease")).toMatchObject({
          runPropertyCount: 2,
        });
        const after = await matter.stored();
        expect(answersOf(after)).toEqual(
          expect.arrayContaining(answersOf(before)),
        );
        expect(gatesOf(after)).toEqual(gatesOf(before));
      });
    });

    test("a playbook given another type keeps the columns of the first one", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.scopePlaybook("lease", "nda");
        const before = await matter.stored();

        expect(await matter.run("lease")).toMatchObject(RENAMED);
        expect(await matter.stored()).toEqual(before);

        await matter.deleteColumnsOf("lease");
        expect(await matter.run("lease")).toMatchObject({
          runPropertyCount: 2,
        });
        expect(await matter.answered()).toEqual(["Secrecy"]);
      });
    });

    test("without its columns the playbook starts over once the matter offers the new name", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.renameUnremembered("lease", "Tenancy");
        await matter.deleteColumnsOf("lease");
        expect(await matter.run("lease")).toMatchObject(NOT_OFFERED);

        await matter.offer(["Lease", "Tenancy", "NDA"]);
        await matter.sortAgain("Office", "Tenancy");
        expect(await matter.run("lease")).toMatchObject({
          runPropertyCount: 2,
        });
        // Nobody kept that "Lease" is this type.
        expect(await matter.answered()).toEqual(["Office"]);
      });
    });

    test("the names of a deleted type are free again and its answers stay", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.rename("lease", "Tenancy");
        await matter.deleteType("lease");
        const before = await matter.stored();

        for (const name of ["Lease", "Tenancy"]) {
          expect(await matter.createType(name)).toMatchObject({ label: name });
        }
        await matter.runColumnsOf("lease");
        const after = await matter.stored();
        expect(answersOf(after)).toEqual(
          expect.arrayContaining(answersOf(before)),
        );
        expect(gatesOf(after)).toEqual(gatesOf(before));
      });
    });

    test.each([
      { created: [], gone: [] },
      { created: ["Tenancy"], gone: [] },
      { created: ["Lease"], gone: [] },
      // Accepted: the organization has made them two types.
      { created: ["Lease", "Tenancy"], gone: ["Garage"] },
    ] as const)(
      "a deleted type's documents keep their answers unless both names are new types: %j",
      async ({ created, gone }) => {
        await withClassifiedMatter(databaseUrl, async (matter) => {
          await answeredLeases(matter);
          await matter.rename("lease", "Tenancy");
          await matter.offer(["Lease", "Tenancy", "NDA"]);
          await matter.addDocument("Garage", "Tenancy");
          await matter.run("lease");
          const answered = await matter.answered();
          expect(answered).toEqual(["Garage", "Office", "Warehouse"]);

          await matter.deleteType("lease");
          for (const name of created) {
            await matter.createType(name);
          }
          await matter.addDocument("Shed", "Tenancy");
          expect(await matter.runColumnsOf("lease")).toEqual({
            status: "started",
          });
          // "Shed" has no answer to lose, so nothing runs for it.
          expect(await matter.answered()).toEqual(
            answered.filter((name) => !gone.some((lost) => lost === name)),
          );
        });
      },
    );

    test("a type deleted while its columns run takes no answer from that run", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.rename("lease", "Tenancy");
        await matter.offer(["Lease", "Tenancy", "NDA"]);
        await matter.addDocument("Garage", "Tenancy");
        await matter.run("lease");
        const answered = await matter.answered();
        expect(answered).toEqual(["Garage", "Office", "Warehouse"]);
        const verdicts = await matter.verdictsOf("Garage");
        expect(verdicts).toMatchObject([{ type: "single-select" }]);

        let deleted = false;
        matter.onceClaimed(async () => {
          await matter.deleteType("lease");
          deleted = true;
        });
        await matter.retryCell("lease", "Garage");
        expect(deleted).toBe(true);
        expect(await matter.answered()).toEqual(answered);
        expect(await matter.verdictsOf("Garage")).toEqual(verdicts);
      });
    });

    test("a type renamed while its columns run takes no answer from a document sorted under the new name", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await matter.addDocument("Office", "Lease");
        await matter.run("lease");
        expect(await matter.answered()).toEqual(["Office"]);

        matter.onceClaimed(async () => {
          await matter.rename("lease", "Tenancy");
          await matter.sortAgain("Office", "Tenancy");
        });
        await matter.retryCell("lease", "Office");
        expect(await matter.sorted()).toMatchObject({ Office: "Tenancy" });
        expect(await matter.answered()).toEqual(["Office"]);
      });
    });

    test("a review ends with its reason when a run leaves one of its verdicts as it is", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await matter.addDocument("Office", "Lease");
        await matter.addDocument("Garage", "Lease");
        await matter.run("lease");
        const reviewed = (await matter.stored()).reviews.map(({ id }) => id);
        const verdicts = await matter.verdictsOf("Office");
        expect(verdicts).toMatchObject([{ type: "single-select" }]);

        matter.onceClaimed(async () => {
          await matter.sortAgain("Office", "Memo");
        });
        await matter.run("lease");
        expect(await matter.verdictsOf("Office")).toEqual(verdicts);
        const reviews = (await matter.stored()).reviews.filter(
          ({ id }) => !reviewed.includes(id),
        );
        expect(
          reviews
            .map(({ status, errorCode }) => ({ status, errorCode }))
            .toSorted((a, b) => (a.status < b.status ? -1 : 1)),
        ).toEqual([
          { status: "completed", errorCode: null },
          { status: "failed", errorCode: "playbook_check_failed" },
        ]);
      });
    });

    test("a playbook approved for a deleted type does not take a new type of the same name", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.approvePlaybook("lease");
        await matter.deleteType("lease");
        expect(await matter.createType("Lease")).toMatchObject({
          label: "Lease",
        });
        await matter.addDocument("Garage", "Lease");
        const before = await matter.stored();

        expect(await matter.run("lease")).toMatchObject(NOT_OFFERED);
        expect(await matter.stored()).toEqual(before);
        expect(await matter.runAll()).toMatchObject({
          playbooksRun: 1,
          documentRunCount: 1,
        });
        expect(await matter.answered()).toEqual([
          "Office",
          "Secrecy",
          "Warehouse",
        ]);
      });
    });

    test("answers stay when a column waits for something that cannot be read", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.rename("lease", "Tenancy");
        await matter.garbleGates("lease");
        const before = await matter.stored();

        await matter.runColumnsOf("lease");
        expect(await matter.answered()).toEqual(
          expect.arrayContaining(["Office", "Warehouse"]),
        );
        await matter.run("lease");
        expect(answersOf(await matter.stored())).toEqual(
          expect.arrayContaining(answersOf(before)),
        );
      });
    });

    test("answers stay under every name once people fill in the Document Type column", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await answeredLeases(matter);
        await matter.rename("lease", "Tenancy");
        await matter.offer(["Lease", "Tenancy", "NDA"]);
        await matter.addDocument("Garage", "Tenancy");
        await matter.run("lease");
        const answered = await matter.answered();
        expect(answered).toEqual(["Garage", "Office", "Warehouse"]);

        await matter.fillInByHand();
        await matter.runColumnsOf("lease");
        expect(await matter.answered()).toEqual(answered);
        await matter.runMatter();
        expect(await matter.answered()).toEqual(answered);
      });
    });

    test("a type the matter does not offer yet refuses the run and writes nothing", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        await matter.addDocument("Office", "Lease");
        const created = await matter.createType("Addendum");
        expect(created).toMatchObject({ key: "addendum" });
        await matter.scopePlaybook("lease", "addendum");
        const before = await matter.stored();

        expect(await matter.run("lease")).toMatchObject(NOT_OFFERED);
        expect(await matter.stored()).toEqual(before);

        await matter.offer(["Lease", "NDA", "Addendum"]);
        await matter.addDocument("First addendum", "Addendum");
        expect(await matter.run("lease")).toMatchObject({
          documentRunCount: 1,
        });
        expect(await matter.answered()).toEqual(["First addendum"]);
      });
    });

    test("a name another type has is refused for a new type and for a rename", async () => {
      await withClassifiedMatter(databaseUrl, async (matter) => {
        expect(await matter.createType(" nda ")).toMatchObject(NAME_TAKEN);
        expect(await matter.rename("lease", "NDA")).toMatchObject(NAME_TAKEN);
        expect(await matter.rename("lease", "LEASE")).toMatchObject({
          label: "LEASE",
        });
      });
    });

    test.each(["rename", "create"] as const)(
      "a %s waits for a name being given to another type and is then refused",
      async (action) => {
        await withClassifiedMatter(databaseUrl, async (matter) => {
          const second = await matter.whileNaming(
            "nda",
            "Contract",
            async () =>
              action === "rename"
                ? await matter.rename("lease", "Contract")
                : await matter.createType("Contract"),
          );
          expect(second).toEqual({
            waited: true,
            answer: expect.objectContaining({ code: NAME_TAKEN.code }),
          });
        });
      },
    );
  });
}
