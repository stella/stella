import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

type TaskLinkEndpoints = {
  workspaceId: SafeId<"workspace">;
  sourceEntityId: SafeId<"entity">;
  targetEntityId: SafeId<"entity">;
};

export const taskLinkAccess = async (
  tx: Transaction,
  { workspaceId, sourceEntityId, targetEntityId }: TaskLinkEndpoints,
) => {
  const foundEntities = await tx.query.entities.findMany({
    where: {
      id: { in: [sourceEntityId, targetEntityId] },
      workspaceId: { eq: workspaceId },
    },
    columns: { id: true, kind: true, readOnly: true },
    limit: 2,
  });
  const sourceEntity = foundEntities.find((e) => e.id === sourceEntityId);
  const targetEntity = foundEntities.find((e) => e.id === targetEntityId);

  if (!sourceEntity || !targetEntity) {
    return { status: "not-found" as const };
  }
  if (sourceEntity.kind !== "task" && targetEntity.kind !== "task") {
    return { status: "no-task" as const };
  }
  if (
    (sourceEntity.kind === "task" && sourceEntity.readOnly) ||
    (targetEntity.kind === "task" && targetEntity.readOnly)
  ) {
    return { status: "read-only" as const };
  }

  return {
    status: "writable" as const,
    taskEntityId:
      sourceEntity.kind === "task" ? sourceEntityId : targetEntityId,
  };
};
