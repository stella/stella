import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

export const RESOURCE_WRITE_GUIDANCE =
  "Pass updatedAt from skills.get as expectedUpdatedAt. On version_conflict, reload and reconcile your edits. " +
  "If the result includes proposalId, another skill admin must approve the change before it takes effect. ";

export const skillConflict = (
  storedUpdatedAt: Date,
  expectedUpdatedAt: string,
) =>
  enforceWritePrecondition({
    type: "updatedAt",
    field: "expectedUpdatedAt",
    storedUpdatedAt,
    expectedUpdatedAt,
    resource: "Skill",
    recovery: "editor",
  });
