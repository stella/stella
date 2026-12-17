import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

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
