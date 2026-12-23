import { panic } from "better-result";
import { setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, libraryEditions, libraryWorks } from "@/api/db/schema";
import update from "@/api/handlers/library/editions/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { seedLibraryEditions } from "@/api/tests/helpers/library-editions";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "an editor corrects one edition together with its book, and the book's other edition stays as it was",
  async (verify, databaseUrl) => {
    await withLibraryActors(databaseUrl, async (actors) => {
      const { scope, context, organizationId, actorUserId } = actors;
      const { editionId, siblingId, title } = await seedLibraryEditions(actors);
      const readBook = async () =>
        await scope(async (tx) => ({
          works: await tx
            .select()
            .from(libraryWorks)
            .where(eq(libraryWorks.organizationId, organizationId)),
          editions: await tx
            .select()
            .from(libraryEditions)
            .where(eq(libraryEditions.organizationId, organizationId)),
        }));
      const seeded = await readBook();
      const work = seeded.works.at(0);
      const edition = seeded.editions.find(({ id }) => id === editionId);
      const sibling = seeded.editions.find(({ id }) => id === siblingId);
      if (!work || !edition || !sibling) {
        return panic("The book of the workflow was not stored");
      }
      const details = {
        title: "Fiktivní smlouvy",
        contributors: [
          {
            role: "editor",
            name: { type: "organization", name: "Ústav fiktivního práva" },
          },
          {
            role: "author",
            name: { type: "person", family: "Zkušebná", given: "Žofie" },
          },
        ],
        editionLabel: "2. vydání",
        publicationYear: 2090,
        publisher: "Nakladatelství Vzor",
        publicationPlace: "Praha",
        isbn: "978-80-00-00000-2",
      };
      const { title: newTitle, contributors, ...editionDetails } = details;
      const changedAt = new Date("2091-01-02T10:00:00Z");
      const stamp = { updatedAt: changedAt, updatedBy: actorUserId };
      const changedWork = {
        ...work,
        title: newTitle,
        titleKey: "fiktivni-smlouvy",
        authors: ["Žofie Zkušebná"],
        contributors,
        ...stamp,
      };
      const changedEdition = {
        ...edition,
        ...editionDetails,
        isbnKey: "9788000000002",
        ...stamp,
      };
      const input = (role: "intern" | "owner") =>
        createTestHandlerContext<Parameters<typeof update.handler>[0]>({
          ...context(
            role,
            new Request(
              `https://example.test/v1/library/editions/${editionId}`,
              { method: "PATCH" },
            ),
          ),
          params: v.parse(update.config.params, { editionId }),
          body: v.parse(update.config.body, details),
        });
      setSystemTime(changedAt);
      try {
        await verify({
          read: async () => {
            const { works, editions } = await readBook();
            return {
              works,
              editions: new Set(editions),
              events: await scope(
                async (tx) =>
                  await tx
                    .select({
                      action: auditLogs.action,
                      resourceType: auditLogs.resourceType,
                      id: auditLogs.resourceId,
                      userId: auditLogs.userId,
                      changes: auditLogs.changes,
                    })
                    .from(auditLogs)
                    .where(eq(auditLogs.organizationId, organizationId)),
              ),
            };
          },
          before: {
            works: [work],
            editions: new Set([edition, sibling]),
            events: [],
          },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: { edition: changedEdition, work: changedWork },
          after: {
            works: [changedWork],
            editions: new Set([changedEdition, sibling]),
            events: [
              {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
                id: editionId,
                userId: actorUserId,
                changes: {
                  details: {
                    old: {
                      title,
                      contributors: [],
                      editionLabel: "1",
                      publicationYear: null,
                      publisher: null,
                      publicationPlace: null,
                      isbn: null,
                    },
                    new: details,
                  },
                },
              },
            ],
          },
        });
      } finally {
        setSystemTime();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
