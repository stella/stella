import { Result } from "better-result";
import * as v from "valibot";

import {
  lockAIConfig,
  storeAIConfig,
} from "@/api/handlers/organization-settings/ai-config-revision";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

import { revisionSchema } from "./letterhead/common";

const config = {
  effect: "write",
  contract: "replace",
  precondition: { type: "revision", fields: ["revision"] },
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["organizationSettings"],
  },
  mcp: { type: "internal", reason: "provider_secret" },
  /** The `revision` of the configuration the member removes. */
  body: v.strictObject({ revision: revisionSchema }),
} satisfies HandlerConfig;

/**
 * Remove the org's AI config. Nulls the encrypted columns
 * so the org reverts to instance-level AI defaults.
 */
const deleteAIConfig = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const removed = yield* Result.await(
      safeDb(async (tx) => {
        const locked = await lockAIConfig(tx, {
          organizationId: session.activeOrganizationId,
        });
        if (Result.isError(locked)) {
          return locked;
        }
        const stored = locked.value;
        const conflict = enforceWritePrecondition({
          type: "revision",
          field: "revision",
          expectedRevision: body.revision,
          storedRevision: stored.revision,
          resource: "AI configuration",
        });
        if (conflict) {
          return Result.err(conflict);
        }
        return Result.ok(
          await storeAIConfig(tx, {
            locked: stored,
            revision: body.revision,
            next: null,
            audit: {
              recordAuditEvent,
              metadata: { field: "aiConfig", change: "cleared" },
            },
          }),
        );
      }),
    );
    const cleared = yield* removed;

    return Result.ok({ deleted: true, revision: cleared.revision });
  },
);

export default deleteAIConfig;
