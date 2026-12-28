import * as v from "valibot";

import { anonymizationBlacklistEntries } from "@/api/db/schema";
import createTerms from "@/api/handlers/workspaces/anonymization-terms/create";
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { withAnonymizationWorkflow } from "@/api/tests/helpers/anonymization-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createTerms,
  "a batch past the matter's term limit stores nothing, and the one term that fits is added beside those already listed",
  async (verify, databaseUrl) => {
    await withAnonymizationWorkflow(
      databaseUrl,
      async ({
        read,
        before,
        context,
        organizationId,
        workspaceId,
        scopedDb,
        term,
        countsEvent,
      }) => {
        const seeded = new Set([...before.terms].map(({ id }) => id));
        const listed = [...before.terms].filter(
          (row) => row.workspaceId === workspaceId,
        ).length;
        // Leaves room for exactly one more term in this matter.
        const filler = Array.from(
          {
            length:
              LIMITS.anonymizationBlacklistEntriesPerWorkspace - listed - 1,
          },
          (_, index) => ({
            id: createSafeId<"anonymizationBlacklistEntry">(),
            canonical: `Clause ${index}`,
            label: "organization",
            organizationId,
            workspaceId,
          }),
        );
        await scopedDb(async (tx) => {
          await tx.insert(anonymizationBlacklistEntries).values(filler);
        });
        const fillerIds = new Set(filler.map(({ id }) => id));
        const add = (canonicals: string[]) =>
          createTestHandlerContext<Parameters<typeof createTerms.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/workspaces/${workspaceId}/anonymization-terms`,
                { method: "PUT" },
              ),
              "/v1/workspaces/:workspaceId/anonymization-terms",
            ),
            params: { workspaceId },
            body: v.parse(createTerms.config.body, {
              entries: canonicals.map((canonical) => ({
                canonical,
                label: "organization",
                variants: ["Annex"],
              })),
            }),
          });
        await verify({
          read: async () => {
            const state = await read();
            const terms = [...state.terms];
            return {
              ...state,
              fillerCount: terms.filter(({ id }) => fillerIds.has(id)).length,
              terms: new Set(
                terms.flatMap(({ id, ...row }) => {
                  if (fillerIds.has(id)) {
                    return [];
                  }
                  return seeded.has(id) ? [{ ...row, id }] : [row];
                }),
              ),
            };
          },
          before: { ...before, fillerCount: filler.length },
          refused: add(["Exhibit", "Codicil"]),
          refusal: {
            code: 400,
            response: { message: "Workspace anonymization term limit reached" },
          },
          // A listed term in another case takes no room and stays as it is.
          retry: () => add([" Exhibit ", term.canonical.toUpperCase()]),
          replay: "stored-response",
          success: { inserted: 1 },
          after: {
            ...before,
            fillerCount: filler.length,
            terms: new Set([
              ...before.terms,
              {
                canonical: "Exhibit",
                label: "organization",
                variants: ["Annex"],
                workspaceId,
              },
            ]),
            events: [
              countsEvent({
                field: "anonymizationTerms",
                addedCount: 1,
                deletedCount: 0,
              }),
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
