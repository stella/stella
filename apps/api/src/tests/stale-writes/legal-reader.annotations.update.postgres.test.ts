import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { legalReaderAnnotations } from "@/api/db/schema";
import subject from "@/api/handlers/legal-reader/annotations/update";
import { withReaderAnnotations } from "@/api/tests/helpers/annotation-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  subject,
  "editing a reader comment checks the version originally read",
  async (verify, databaseUrl) => {
    await withReaderAnnotations(
      databaseUrl,
      async ({ context, first, read }) => {
        const annotationId = first.id;
        const request = () =>
          new Request(
            `https://example.test/v1/reader/annotations/${annotationId}`,
            { method: "PATCH" },
          );
        const { scopedDb } = context(request());
        await verify({
          read,
          countWrites: async () => (await read()).events.length,
          open: async () => {
            const row = await scopedDb(
              async (tx) =>
                await tx
                  .select({ updatedAt: legalReaderAnnotations.updatedAt })
                  .from(legalReaderAnnotations)
                  .where(eq(legalReaderAnnotations.id, annotationId)),
            );
            return (
              row.at(0)?.updatedAt.toISOString() ?? panic("Missing comment")
            );
          },
          write: async (value, opened) =>
            await subject.handler(
              createTestHandlerContext<Parameters<typeof subject.handler>[0]>({
                ...context(request()),
                route: "/v1/reader/annotations/:annotationId",
                params: { annotationId },
                body: {
                  expectedUpdatedAt: opened,
                  change: "body",
                  body: value,
                },
              }),
            ),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
