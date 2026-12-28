import { randomUUID } from "node:crypto";

import { runApiScript } from "./api-script";

export const CORRESPONDENCE_SMOKE_SUBJECT = "Route smoke correspondence";

// Core has no HTTP creation endpoint. Seed the existing disposable matter;
// its registered workspace cleanup also deletes the correspondence fixture.
export const createTestCorrespondence = async (
  workspaceId: string,
  principal: { organizationId: string; email: string },
) => {
  const correspondenceId = randomUUID();
  await runApiScript(
    "seed-route-smoke-correspondence.ts",
    [
      workspaceId,
      correspondenceId,
      CORRESPONDENCE_SMOKE_SUBJECT,
      principal.organizationId,
      principal.email,
    ],
    { timeoutMs: 30_000 },
  );
  return correspondenceId;
};
