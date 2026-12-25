import { setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { REVIEW_FLAG } from "@stll/api-contract";

import { cellMetadata, fields } from "@/api/db/schema";
import update from "@/api/handlers/fields/cell-metadata/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  update,
  "a lawyer who flags and locks one cell keeps the flag a colleague set meanwhile, and its value and the cell beside it stay as they were",
  async (verify, fixture) => {
    const { people, request, eventsAbout, ids, testDb } =
      await rlsActors(fixture);
    const colleaguesAt = "2026-03-02T08:00:00.000Z";
    const markedAt = "2026-03-02T09:00:00.000Z";
    const cell = {
      entityVersionId: ids.entityVersionA1,
      propertyId: ids.propertyA1,
    };
    const colleagues = {
      ...cell,
      metadata: {
        version: 1 as const,
        manualFlags: [REVIEW_FLAG.FOLLOW_UP],
        flagProvenance: {
          [REVIEW_FLAG.FOLLOW_UP]: {
            addedBy: people.owner.userId,
            addedAt: colleaguesAt,
          },
        },
      },
    };
    const beside = {
      ...colleagues,
      propertyId: ids.filePropertyA1,
    };
    await testDb.insert(cellMetadata).values(
      [colleagues, beside].map((mark) => ({
        ...mark,
        workspaceId: ids.wsA1,
        createdBy: people.owner.userId,
        updatedBy: people.owner.userId,
      })),
    );
    const input = (by: keyof typeof people, propertyId = ids.propertyA1) => {
      const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(update, {
        by,
        matter,
        method: "PATCH",
        route: "/v1/fields/:workspaceId/metadata",
        body: v.parse(update.config.body, {
          entityId: ids.entityA1,
          propertyId,
          // The cell as the lawyer read it, before the colleague's flag.
          baseManualFlags: [],
          manualFlags: [REVIEW_FLAG.IMPORTANT],
          locked: true,
        }),
      });
    };
    const read = async () => ({
      marks: new Set(
        await testDb
          .select({
            entityVersionId: cellMetadata.entityVersionId,
            propertyId: cellMetadata.propertyId,
            metadata: cellMetadata.metadata,
          })
          .from(cellMetadata)
          .where(eq(cellMetadata.workspaceId, ids.wsA1)),
      ),
      values: new Set(
        await testDb
          .select({ id: fields.id, content: fields.content })
          .from(fields)
          .where(eq(fields.workspaceId, ids.wsA1)),
      ),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.FIELD),
    });
    const { values } = await read();
    setSystemTime(new Date(markedAt));
    try {
      await expectRefusals(update, read, [
        { input: input("intern"), refusal: FORBIDDEN },
        { input: input("stranger"), refusal: NOT_FOUND },
      ]);
      await verify({
        read,
        before: {
          marks: new Set([colleagues, beside]),
          values,
          events: new Set(),
        },
        refused: input("lawyer", ids.propertyB1),
        refusal: {
          code: 404,
          response: { message: "Property not found in workspace" },
        },
        retry: input("lawyer"),
        success: { success: true },
        after: {
          marks: new Set([
            {
              ...cell,
              metadata: {
                version: 1,
                manualFlags: [REVIEW_FLAG.FOLLOW_UP, REVIEW_FLAG.IMPORTANT],
                flagProvenance: {
                  ...colleagues.metadata.flagProvenance,
                  [REVIEW_FLAG.IMPORTANT]: {
                    addedBy: people.lawyer.userId,
                    addedAt: markedAt,
                  },
                },
                locked: true,
                lockProvenance: {
                  lockedBy: people.lawyer.userId,
                  lockedAt: markedAt,
                  reason: "explicit",
                },
              },
            },
            beside,
          ]),
          values,
          events: new Set([
            {
              userId: people.lawyer.userId,
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.FIELD,
              resourceId: `${cell.entityVersionId}:${cell.propertyId}`,
            },
          ]),
        },
      });
    } finally {
      setSystemTime();
    }
  },
);
