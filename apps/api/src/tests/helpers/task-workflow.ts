import { eq } from "drizzle-orm";

import { TASK_STATUS } from "@stll/api-contract/entity-options";

import { entities, entityLinks, taskAssignees } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { insertEntityVersion } from "@/api/lib/entity-versions/insert-entity-version";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";

const seedTask = async (
  { scopedDb, workspaceId, userId, target }: EntityWorkflow,
  readOnly: boolean,
) => {
  const task = {
    id: createSafeId<"entity">(),
    kind: "task" as const,
    currentVersionId: createSafeId<"entityVersion">(),
    readOnly,
  };
  const version = {
    id: task.currentVersionId,
    entityId: task.id,
    versionNumber: 1,
  };
  const link = {
    id: createSafeId<"entityLink">(),
    sourceEntityId: task.id,
    targetEntityId: target.id,
    linkType: "related",
  };
  const assignee = {
    id: createSafeId<"taskAssignee">(),
    entityId: task.id,
    role: "assignee" as const,
    userId,
  };
  await scopedDb(async (tx) => {
    await tx.insert(entities).values({
      id: task.id,
      workspaceId,
      kind: task.kind,
      status: TASK_STATUS.OPEN,
      name: "Check agreement",
    });
    await insertEntityVersion(tx, { workspaceId, ...version });
    await tx.insert(entityLinks).values({ workspaceId, ...link });
    await tx.insert(taskAssignees).values({ workspaceId, ...assignee });
    await tx
      .update(entities)
      .set({ currentVersionId: version.id, readOnly })
      .where(eq(entities.id, task.id));
  });
  return { task, version, link, assignee };
};

const taskWorkflow = async (documents: EntityWorkflow) => {
  const { database, scopedDb, workspaceId, userId, context, target } =
    documents;
  const writable = await seedTask(documents, false);
  const locked = await seedTask(documents, true);
  const read = async () => ({
    ...(await documents.read()),
    ...(await scopedDb(async (tx) => ({
      links: new Set(
        await tx
          .select({
            id: entityLinks.id,
            sourceEntityId: entityLinks.sourceEntityId,
            targetEntityId: entityLinks.targetEntityId,
            linkType: entityLinks.linkType,
          })
          .from(entityLinks)
          .where(eq(entityLinks.workspaceId, workspaceId)),
      ),
      assignees: new Set(
        await tx
          .select({
            id: taskAssignees.id,
            entityId: taskAssignees.entityId,
            role: taskAssignees.role,
            userId: taskAssignees.userId,
          })
          .from(taskAssignees)
          .where(eq(taskAssignees.workspaceId, workspaceId)),
      ),
    }))),
  });
  const retained = {
    ...documents.before,
    entities: new Set([...documents.before.entities, locked.task]),
    versions: new Set([...documents.before.versions, locked.version]),
    links: new Set([locked.link]),
    assignees: new Set([locked.assignee]),
  };
  const before = {
    ...retained,
    entities: new Set([...retained.entities, writable.task]),
    versions: new Set([...retained.versions, writable.version]),
    links: new Set([...retained.links, writable.link]),
    assignees: new Set([...retained.assignees, writable.assignee]),
  };
  return {
    workspaceId,
    userId,
    context,
    database,
    scopedDb,
    documentId: target.id,
    writable,
    locked,
    read,
    before,
    retained,
  };
};

export const withTaskWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof taskWorkflow>>) => Promise<void>,
) =>
  await withEntityWorkflow(databaseUrl, async (documents) => {
    await run(await taskWorkflow(documents));
  });
