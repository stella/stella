import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { entityVersions } from "@/api/db/schema";
import { readVersionsHandler } from "@/api/handlers/entities/versions/list";
import { comparisonVersionId } from "@/api/lib/entity-versions/comparison-version-id";
import { seedComparedDocument } from "@/api/tests/helpers/document-compare-workflow";
import { docxWithKeptChanges } from "@/api/tests/helpers/docx-with-kept-changes";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { templateFillFixture } from "@/api/tests/helpers/template-fill-workflow";

import compareDocuments from "./compare";

type CompareContext = Parameters<typeof compareDocuments.handler>[0];
type Disposition = CompareContext["body"]["baseTrackedChanges"];

const withStorage = templateFillFixture("download");

type SaveComparisonOptions = {
  keptChanges: boolean;
  baseTrackedChanges: Disposition;
  targetTrackedChanges: Disposition;
};

/** Saves the comparison of two versions and reads it back, as a reload does. */
const saveComparison = async ({
  baseTrackedChanges,
  keptChanges,
  targetTrackedChanges,
}: SaveComparisonOptions) => {
  const outcomes: {
    answered: unknown;
    changeKinds: string[];
    listed: unknown;
    /** The saved version is found again by the comparison's inputs alone. */
    namedByInputs: boolean;
    storedKeys: string[];
  }[] = [];
  await withStorage(
    async ({ context, store, organizationId, userId, workspaceId }) => {
      const { documentId, propertyId, original, revision } =
        await seedComparedDocument({
          scopedDb: context.scopedDb,
          store,
          organizationId,
          workspaceId,
          fileFor: async (term) =>
            new Uint8Array(await docxWithKeptChanges({ keptChanges, term })),
        });
      const compared = await compareDocuments.handler(
        createTestHandlerContext<CompareContext>({
          ...context,
          params: { workspaceId, documentId },
          body: {
            filePropertyId: propertyId,
            selection: {
              type: "versions",
              baseVersionId: original,
              targetVersionIds: [revision],
            },
            mode: "strict",
            granularity: "word",
            baseTrackedChanges,
            targetTrackedChanges,
            output: { type: "version" },
          },
        }),
      );
      const saved = "results" in compared ? compared.results.at(0) : undefined;
      if (saved?.status !== "created") {
        throw new TypeError("Expected a saved comparison", { cause: compared });
      }
      const [stored] = await context.scopedDb(
        async (tx) =>
          await tx
            .select({ source: entityVersions.source })
            .from(entityVersions)
            .where(eq(entityVersions.id, saved.redlineVersionId)),
      );
      const listed = (
        await Result.gen(() =>
          readVersionsHandler({
            safeDb: context.safeDb,
            workspaceId,
            entityId: documentId,
            before: undefined,
            filePropertyId: undefined,
          }),
        )
      ).unwrap();
      outcomes.push({
        answered: saved.unresolvedTrackedChanges,
        changeKinds: saved.changes.map(({ kind }) => kind),
        listed: listed.versions.find(({ id }) => id === saved.redlineVersionId)
          ?.unresolvedTrackedChanges,
        namedByInputs:
          saved.redlineVersionId ===
          comparisonVersionId({
            organizationId,
            workspaceId,
            entityId: documentId,
            userId,
            filePropertyId: propertyId,
            source: {
              kind: "comparison",
              baseVersionId: original,
              targetVersionId: revision,
              mode: "strict",
              granularity: "word",
              baseTrackedChanges,
              targetTrackedChanges,
            },
          }),
        storedKeys: Object.keys(stored?.source ?? {}).filter(
          (key) => key === "unresolvedTrackedChanges",
        ),
      });
    },
  );
  return outcomes.at(0) ?? panic("The comparison did not run");
};

test("a saved comparison tells, also after a reload, what stayed in each version", async () => {
  for (const [baseTrackedChanges, targetTrackedChanges, counts] of [
    ["accept", "accept", { base: 3, target: 3 }],
    ["reject", "reject", { base: 3, target: 3 }],
    // Changes kept on request are no failure to resolve them.
    ["accept", "keep", { base: 3, target: 0 }],
  ] as const) {
    const outcome = await saveComparison({
      keptChanges: true,
      baseTrackedChanges,
      targetTrackedChanges,
    });
    expect(outcome).toEqual({
      answered: counts,
      changeKinds: expect.arrayContaining(["replace"]),
      listed: counts,
      namedByInputs: true,
      storedKeys: ["unresolvedTrackedChanges"],
    });
  }
});

test("a comparison that resolved every tracked change has nothing to tell", async () => {
  expect(
    await saveComparison({
      keptChanges: false,
      baseTrackedChanges: "accept",
      targetTrackedChanges: "accept",
    }),
  ).toEqual({
    answered: { base: 0, target: 0 },
    changeKinds: ["replace"],
    listed: null,
    namedByInputs: true,
    storedKeys: [],
  });
});
