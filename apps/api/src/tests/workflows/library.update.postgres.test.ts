import { panic } from "better-result";
import { setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, libraryWorks } from "@/api/db/schema";
import update from "@/api/handlers/library/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "an editor states the people of a book in a new order with their roles, and the other fields and books stay as they were",
  async (verify, databaseUrl) => {
    await withLibraryActors(databaseUrl, async (actors) => {
      const { scope, context, organizationId, actorUserId } = actors;
      const workId = createSafeId<"libraryWork">();
      const siblingId = createSafeId<"libraryWork">();
      const title = "Fiktivní smlouvy";
      const primaryActEli = "eli/cz/sb/2090/12";
      const readWorks = async () =>
        await scope(
          async (tx) =>
            await tx
              .select()
              .from(libraryWorks)
              .where(eq(libraryWorks.organizationId, organizationId)),
        );
      await scope(async (tx) => {
        await tx.insert(libraryWorks).values(
          [workId, siblingId].map((id) => ({
            id,
            organizationId,
            createdBy: actorUserId,
            title,
            authors: ["Adam Vzorný", "Žofie Zkušebná"],
            jurisdiction: "CZE",
            language: "cs",
            primaryActEli,
          })),
        );
      });
      const seeded = await readWorks();
      const old = seeded.find(({ id }) => id === workId);
      const sibling = seeded.find(({ id }) => id === siblingId);
      if (!old || !sibling) {
        return panic("The books of the workflow were not stored");
      }
      const contributors = [
        {
          role: "author",
          name: { type: "person", family: "Zkušebná", given: "Žofie" },
        },
        {
          role: "author",
          name: { type: "person", family: "Vzorný", given: "Adam" },
        },
        {
          role: "editor",
          name: { type: "organization", name: "Ústav fiktivního práva" },
        },
      ];
      const changedAt = new Date("2091-01-02T10:00:00Z");
      const changed = {
        ...old,
        authors: ["Žofie Zkušebná", "Adam Vzorný"],
        contributors,
        updatedAt: changedAt,
        updatedBy: actorUserId,
      };
      const input = (role: "intern" | "owner") =>
        createTestHandlerContext<Parameters<typeof update.handler>[0]>({
          ...context(
            role,
            new Request(`https://example.test/v1/library/works/${workId}`, {
              method: "PATCH",
            }),
          ),
          params: v.parse(update.config.params, { workId }),
          body: v.parse(update.config.body, { contributors }),
        });
      const kept = <T>(value: T) => ({ old: value, new: value });
      setSystemTime(changedAt);
      try {
        await verify({
          read: async () => ({
            works: new Set(await readWorks()),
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
          }),
          before: { works: new Set([old, sibling]), events: [] },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: changed,
          after: {
            works: new Set([changed, sibling]),
            events: [
              {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
                id: workId,
                userId: actorUserId,
                changes: {
                  title: kept(title),
                  contributors: {
                    old: ["Adam Vzorný", "Žofie Zkušebná"].map((name) => ({
                      role: "author",
                      name: { type: "unsplit", name },
                    })),
                    new: contributors,
                  },
                  workKind: kept("commentary"),
                  primaryActEli: kept(primaryActEli),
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
