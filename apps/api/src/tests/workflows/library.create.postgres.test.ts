import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, libraryWorks } from "@/api/db/schema";
import create from "@/api/handlers/library/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { seedLibraryEditions } from "@/api/tests/helpers/library-editions";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "an editor adds a book with its people in the order given, and the books already there stay as they were",
  async (verify, databaseUrl) => {
    await withLibraryActors(databaseUrl, async (actors) => {
      const { scope, context, organizationId, actorUserId } = actors;
      const seeded = await seedLibraryEditions(actors);
      const title = "Fiktivní smlouvy";
      const contributors = [
        {
          role: "author",
          name: { type: "person", family: "Zkušebná", given: "Žofie" },
        },
        {
          role: "editor",
          name: { type: "organization", name: "Ústav fiktivního práva" },
        },
        {
          role: "author",
          name: { type: "person", family: "Vzorný", given: "Adam" },
        },
      ];
      const details = {
        title,
        workKind: "monograph",
        jurisdiction: "CZE",
        primaryActEli: null,
      };
      const book = {
        ...details,
        organizationId,
        authors: ["Žofie Zkušebná", "Adam Vzorný"],
        contributors,
        language: "cs",
        createdBy: actorUserId,
        updatedBy: actorUserId,
      };
      const retained = {
        id: seeded.workId,
        organizationId,
        title: seeded.title,
        authors: [],
        contributors: null,
        workKind: "commentary",
        language: "cs",
        jurisdiction: "CZE",
        primaryActEli: seeded.primaryActEli,
        createdBy: actorUserId,
        updatedBy: null,
      };
      const input = (role: "intern" | "owner") =>
        createTestHandlerContext<Parameters<typeof create.handler>[0]>({
          ...context(
            role,
            new Request("https://example.test/v1/library/works", {
              method: "POST",
            }),
          ),
          body: v.parse(create.config.body, {
            title,
            contributors,
            workKind: details.workKind,
            language: "cs",
            jurisdiction: details.jurisdiction,
          }),
        });
      await verify({
        read: async () =>
          await scope(async (tx) => ({
            works: new Set(
              await tx
                .select({
                  id: libraryWorks.id,
                  organizationId: libraryWorks.organizationId,
                  title: libraryWorks.title,
                  authors: libraryWorks.authors,
                  contributors: libraryWorks.contributors,
                  workKind: libraryWorks.workKind,
                  language: libraryWorks.language,
                  jurisdiction: libraryWorks.jurisdiction,
                  primaryActEli: libraryWorks.primaryActEli,
                  createdBy: libraryWorks.createdBy,
                  updatedBy: libraryWorks.updatedBy,
                })
                .from(libraryWorks)
                .where(eq(libraryWorks.organizationId, organizationId)),
            ),
            events: await tx
              .select({
                action: auditLogs.action,
                resourceType: auditLogs.resourceType,
                id: auditLogs.resourceId,
                userId: auditLogs.userId,
                changes: auditLogs.changes,
              })
              .from(auditLogs)
              .where(eq(auditLogs.organizationId, organizationId)),
          })),
        before: { works: new Set([retained]), events: [] },
        refused: input("intern"),
        refusal: {
          code: 403,
          response: { code: "forbidden", message: "Forbidden" },
        },
        retry: input("owner"),
        seededIds: [seeded.workId],
        createdResponse: {
          idKey: "id",
          expected: (id) => ({ ...book, id, titleKey: "fiktivni-smlouvy" }),
          readStoredTimestamps: async (id) =>
            await scope(async (tx) => {
              const rows = await tx
                .select({
                  id: libraryWorks.id,
                  createdAt: libraryWorks.createdAt,
                  updatedAt: libraryWorks.updatedAt,
                })
                .from(libraryWorks)
                .where(eq(libraryWorks.organizationId, organizationId));
              const row = rows.find((work) => work.id === id);
              if (!row) {
                return panic("The created book was not stored");
              }
              return { createdAt: row.createdAt, updatedAt: row.updatedAt };
            }),
        },
        created: (id) => ({
          works: new Set([retained, { ...book, id }]),
          events: [
            {
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
              id,
              userId: actorUserId,
              changes: { created: { old: null, new: details } },
            },
          ],
        }),
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
