import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { entities } from "@/api/db/schema";
import { readOverviewAgenda } from "@/api/handlers/workspaces/read-overview-agenda.query";
import type { SafeId } from "@/api/lib/branded-types";
import { readLeading } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";

type ReadOverviewHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
};

export const readOverviewHandler = async ({
  safeDb,
  workspaceId,
}: ReadOverviewHandlerProps) => {
  const overview = await safeDb(async (tx) => {
    const [[totals, recent], upcomingAgenda] = await Promise.all([
      Promise.all([
        tx
          .select({
            entityCount: sql<number>`count(*)::int`,
            documentCount: sql<number>`count(*) filter (where ${entities.kind} = 'document')::int`,
          })
          .from(entities)
          .where(eq(entities.workspaceId, workspaceId))
          .then(
            (rows) =>
              rows.at(0) ?? panic("Aggregate overview query returned no rows"),
          ),
        readLeading(
          (limit) =>
            tx.query.entities.findMany({
              where: {
                workspaceId: { eq: workspaceId },
                kind: { ne: "folder" },
              },
              columns: {
                id: true,
                name: true,
                kind: true,
                status: true,
                priority: true,
                listItemType: true,
                dueDate: true,
                createdBy: true,
                lastEditedBy: true,
                createdAt: true,
                updatedAt: true,
              },
              with: {
                currentVersion: {
                  where: { workspaceId: { eq: workspaceId } },
                  columns: { id: true },
                  with: {
                    // Select only the primary field (file first, lowest id tie-break)
                    // inside the lateral subquery so overview never hydrates every
                    // property field of each recent document.
                    fields: {
                      where: { workspaceId: { eq: workspaceId } },
                      columns: { id: true, propertyId: true, content: true },
                      orderBy: (field, { asc }) => [
                        sql`(${field.content}->>'type' = 'file') IS TRUE DESC`,
                        asc(field.id),
                      ],
                      limit: 1,
                    },
                  },
                },
                createdByUser: {
                  columns: {
                    name: true,
                    email: true,
                    image: true,
                    deletedAt: true,
                  },
                },
                lastEditedByUser: {
                  columns: {
                    name: true,
                    email: true,
                    image: true,
                    deletedAt: true,
                  },
                },
                assignees: {
                  columns: {},
                  orderBy: { createdAt: "asc" },
                  limit: 1,
                  with: {
                    user: {
                      columns: {
                        name: true,
                        email: true,
                        image: true,
                        deletedAt: true,
                      },
                    },
                  },
                },
              },
              orderBy: { updatedAt: "desc" },
              limit,
            }),
          LIMITS.overviewRecentEntities,
        ),
      ]),
      readOverviewAgenda({ tx, workspaceId }),
    ]);

    return {
      entityCount: totals.entityCount,
      documentCount: totals.documentCount,
      taskCount: upcomingAgenda.totalCount,
      recentEntities: recent,
      upcomingAgenda: upcomingAgenda.items,
    };
  });
  return overview.map(
    ({
      entityCount,
      documentCount,
      taskCount,
      recentEntities,
      upcomingAgenda,
    }) => {
      const recent = recentEntities.map((e) => {
        const cv = e.currentVersion ?? panic("Entity has no currentVersion");
        const primaryField = cv.fields.at(0);
        let name = e.name;
        let mimeType: string | null = null;
        let fieldId: string | null = null;
        let propertyId: string | null = null;
        let pdfFileId: string | null = null;
        if (primaryField) {
          fieldId = primaryField.id;
          propertyId = primaryField.propertyId;
          const c = primaryField.content;
          if (c.type === "text") {
            name = c.value;
          } else if (c.type === "file") {
            // The entity's own name is what read_document and list_documents
            // report; the current version's file name only labels a document that
            // has none (the display_name trigger's rule), so uploading a new
            // version does not appear to rename the document here.
            name = e.name || c.fileName;
            mimeType = c.mimeType;
            pdfFileId = c.pdfFileId;
          }
        }

        // Prefer last editor over original creator for the activity feed
        const editor = e.lastEditedByUser ?? e.createdByUser;
        const displayName = editor ? editor.name || editor.email : null;
        const primaryAssignee = e.assignees.at(0)?.user;
        const assigneeName = primaryAssignee
          ? primaryAssignee.name || primaryAssignee.email
          : null;

        return {
          entityId: e.id,
          name,
          kind: e.kind,
          status: e.status,
          priority: e.priority,
          listItemType: e.listItemType,
          dueDate: e.dueDate,
          mimeType,
          fieldId,
          propertyId,
          pdfFileId,
          encrypted:
            primaryField?.content.type === "file" &&
            primaryField.content.encrypted,
          createdAt: e.createdAt.toISOString(),
          updatedAt: e.updatedAt?.toISOString() ?? null,
          createdBy: displayName,
          createdByImage: editor?.image ?? null,
          createdByDeletedAt: editor?.deletedAt?.toISOString() ?? null,
          assignedTo: assigneeName,
          assignedToImage: primaryAssignee?.image ?? null,
          assignedToDeletedAt:
            primaryAssignee?.deletedAt?.toISOString() ?? null,
        };
      });

      return {
        entityCount,
        documentCount,
        taskCount,
        recentEntities: recent,
        upcomingAgenda,
      };
    },
  );
};
