import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";

import { libraryEditions } from "@/api/db/schema";
import create from "@/api/handlers/library/imports/create";
import { runWithinRequestLatencyBudget } from "@/api/lib/load/request-latency-budget";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { seedLibraryEditions } from "@/api/tests/helpers/library-editions";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "importing a Markdown book as a new edition",
  () => {
    test("keeps the act and the day the file states, and an unreadable file stores nothing", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] || panic("Missing Postgres test database");
      await withLibraryActors(databaseUrl, async (actors) => {
        const { scope, context, organizationId } = actors;
        const { workId, primaryActEli } = await seedLibraryEditions(actors);
        const commit = async (text: string) =>
          await create.handler(
            createTestHandlerContext<Parameters<typeof create.handler>[0]>({
              ...context(
                "owner",
                new Request("https://example.test/v1/library/imports/commit", {
                  method: "POST",
                }),
              ),
              body: v.parse(create.config.body, {
                files: new File([text], "kniha.md", {
                  type: MARKDOWN_MIME_TYPE,
                }),
                manifestJson: JSON.stringify({
                  mode: "new_edition",
                  workId,
                  parts: [
                    {
                      fileIndex: 0,
                      logicalPartId: "kniha",
                      partLabel: "Kniha",
                    },
                  ],
                }),
              }),
            }),
          );
        const importEdition = async (commentsOn: string) => {
          const { editionId } = v.parse(
            v.object({ editionId: v.string() }),
            await commit(
              `---\ncomments-on: ${commentsOn}\nlaw-as-of: 2091-01-01\n---\n\n# § 1 Úvod\n`,
            ),
          );
          const [edition] = await scope(
            async (tx) =>
              await tx
                .select({
                  override: libraryEditions.primaryActEliOverride,
                  editorialCutoffDate: libraryEditions.editorialCutoffDate,
                })
                .from(libraryEditions)
                .where(
                  and(
                    eq(libraryEditions.organizationId, organizationId),
                    sql`${libraryEditions.id} = ${editionId}`,
                  ),
                ),
          );
          return edition;
        };
        const store = startFakeS3();
        try {
          expect(
            await importEdition("https://www.e-sbirka.cz/eli/cz/sb/2090/12"),
          ).toEqual({
            override: "eli/cz/sb/2090/12",
            editorialCutoffDate: "2091-01-01",
          });
          expect(
            await importEdition(`https://www.e-sbirka.cz/${primaryActEli}`),
          ).toEqual({ override: null, editorialCutoffDate: "2091-01-01" });
          const editionCount = async () =>
            (
              await scope(
                async (tx) =>
                  await tx
                    .select({ id: libraryEditions.id })
                    .from(libraryEditions)
                    .where(eq(libraryEditions.organizationId, organizationId)),
              )
            ).length;
          const before = await editionCount();
          await commit("---\ntitle: Kniha\n---\n");
          expect(await editionCount()).toBe(before);
          // No time left to read the law the book links to.
          const objects = store.objects.size;
          const refused = await runWithinRequestLatencyBudget(
            { label: "test", budgetMs: 1000 },
            async () =>
              await commit(
                "# Úvod\n\n[Zákon](https://www.e-sbirka.cz/eli/cz/sb/2090/12)\n",
              ),
          );
          expect(refused).toMatchObject({
            code: 503,
            response: { code: "upstream_unavailable" },
          });
          expect(await editionCount()).toBe(before);
          expect(store.objects.size).toBe(objects);
        } finally {
          store.stop();
        }
      });
    });
  },
);
