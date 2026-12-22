import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { auditLogs, entityVersions } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  type ContendingWriters,
  withContendingWriters,
  type WriterRace,
} from "@/api/tests/helpers/contending-writers";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";

const prepareVersionAnnotation = async (
  {
    workspaceId,
    organizationId,
    userId,
    target,
    sibling,
    before,
    scopedDb,
    context,
    read,
  }: EntityWorkflow,
  { holder, waiter, block, pending }: ContendingWriters & WriterRace,
  field: "description" | "label",
) => {
  const prior =
    [...before.versions].find(
      (row) => row.entityId === target.id && row.id !== target.currentVersionId,
    ) ?? panic("Missing historical version");
  const original = { label: "Review", description: "Pending signatures" };
  await scopedDb(async (tx) => {
    await tx
      .update(entityVersions)
      .set(original)
      .where(
        and(
          eq(entityVersions.workspaceId, workspaceId),
          eq(entityVersions.id, prior.id),
        ),
      );
  });
  const annotations = (value: string | null) =>
    new Set(
      [...before.versions].map(({ id }) =>
        id === prior.id
          ? { id, ...original, [field]: value }
          : { id, label: null, description: null },
      ),
    );
  const input = ({
    entityId,
    id: versionId,
  }: Pick<typeof prior, "entityId" | "id">) => ({
    ...context(
      new Request(
        `https://example.test/v1/entities/${workspaceId}/entity/${entityId}/versions/${versionId}/${field}`,
        { method: "PATCH" },
      ),
      `/v1/entities/:workspaceId/entity/:entityId/versions/:versionId/${field}`,
    ),
    params: { workspaceId, entityId, versionId },
  });
  const edit = (compete?: () => Promise<unknown>) => {
    const database = markRlsDatabase((compete ? holder : waiter).db);
    const base = input(prior);
    const audit: typeof base.audit = async (tx, event) => {
      if (compete) {
        await block(compete);
      }
      await base.audit(tx, event);
    };
    return {
      ...base,
      audit,
      safeDb: createSafeDb(database, [workspaceId], organizationId, userId),
      scopedDb: createScopedDb(database, [workspaceId], organizationId, userId),
    };
  };
  const change = (oldValue: string | null, newValue: string | null) => ({
    action: AUDIT_ACTION.UPDATE,
    resourceId: prior.id,
    userId,
    changes: { [field]: { old: oldValue, new: newValue } },
  });
  return {
    locked: input({ entityId: sibling.id, id: sibling.currentVersionId }),
    edit,
    read: async () => {
      await Promise.all(pending);
      return {
        ...(await read()),
        ...(await scopedDb(async (tx) => ({
          annotations: new Set(
            await tx
              .select({
                id: entityVersions.id,
                label: entityVersions.label,
                description: entityVersions.description,
              })
              .from(entityVersions)
              .where(eq(entityVersions.workspaceId, workspaceId)),
          ),
          updates: new Set(
            await tx
              .select({
                action: auditLogs.action,
                resourceId: auditLogs.resourceId,
                userId: auditLogs.userId,
                changes: auditLogs.changes,
              })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.organizationId, organizationId),
                  eq(auditLogs.workspaceId, workspaceId),
                  eq(
                    auditLogs.resourceType,
                    AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
                  ),
                ),
              ),
          ),
        }))),
      };
    },
    before: {
      ...before,
      annotations: annotations(original[field]),
      updates: new Set(),
    },
    after: (first: string | null, second: string | null) => ({
      ...before,
      annotations: annotations(second),
      updates: new Set([change(original[field], first), change(first, second)]),
    }),
  };
};

export const withVersionAnnotation = async (
  databaseUrl: string,
  run: (
    fixture: Awaited<ReturnType<typeof prepareVersionAnnotation>>,
  ) => Promise<void>,
  field: "description" | "label",
) =>
  await withEntityWorkflow(databaseUrl, async (fixture) => {
    await withContendingWriters(databaseUrl, async (writers) => {
      const response = await writers.race(async (race) => {
        await run(
          await prepareVersionAnnotation(
            fixture,
            { ...writers, ...race },
            field,
          ),
        );
      });
      deepStrictEqual(response, { updated: true });
    });
  });
