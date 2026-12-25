import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { savedSearches } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import { LIMITS } from "@/api/lib/limits";

import {
  validateSavedSearchCriteria,
  validateSavedSearchName,
  validateSavedSearchWorkspaceAccess,
} from "./criteria";
import { toSavedSearchResponse } from "./response";
import { createSavedSearchBodySchema } from "./schema";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  permissions: { savedSearch: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "search_ui" },
  body: createSavedSearchBodySchema,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["personalCatalog"],
  },
} satisfies HandlerConfig;

const createSavedSearch = createSafeRootHandler(
  config,
  async function* ({
    body,
    getActiveWorkspaceIds,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const name = validateSavedSearchName(body.name);
    if (Result.isError(name)) {
      return Result.err(name.error);
    }
    const criteria = validateSavedSearchCriteria(body.criteria);
    if (Result.isError(criteria)) {
      return Result.err(criteria.error);
    }
    let accessibleCriteria = criteria.value;
    if (criteria.value.workspaceIds.length > 0) {
      const activeWorkspaceIds = yield* Result.await(
        Result.tryPromise(async () => await getActiveWorkspaceIds()),
      );
      const accessValidation = validateSavedSearchWorkspaceAccess(
        criteria.value,
        activeWorkspaceIds,
      );
      if (Result.isError(accessValidation)) {
        return Result.err(accessValidation.error);
      }
      accessibleCriteria = accessValidation.value;
    }

    const created = yield* Result.await(
      safeDb(async (tx) => {
        // Serialize the count-and-insert pair so concurrent browser tabs cannot
        // bypass the per-user cap.
        await withAggregateLock({
          aggregate: "personalCatalog",
          id: { organizationId: session.activeOrganizationId, userId: user.id },
          tx,
        });
        const count = await tx.$count(
          savedSearches,
          and(
            eq(savedSearches.organizationId, session.activeOrganizationId),
            eq(savedSearches.userId, user.id),
          ),
        );
        if (count >= LIMITS.savedSearchesPerUser) {
          return null;
        }

        const [savedSearch] = await tx
          .insert(savedSearches)
          .values({
            organizationId: session.activeOrganizationId,
            userId: user.id,
            name: name.value,
            criteria: accessibleCriteria,
          })
          .returning();
        const createdSavedSearch =
          savedSearch ?? panic("Saved search insert returned no row");

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.SAVED_SEARCH,
          resourceId: createdSavedSearch.id,
          changes: {
            created: {
              old: null,
              new: { criteriaVersion: accessibleCriteria.version },
            },
          },
        });
        return createdSavedSearch;
      }),
    );
    if (!created) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Saved search limit reached",
        }),
      );
    }

    return Result.ok(toSavedSearchResponse(created));
  },
  {
    authorize: authorizeOrganizationReplay,
    authorizeReplay: async ({ body, getActiveWorkspaceIds }) => {
      const criteria = validateSavedSearchCriteria(body.criteria);
      return criteria.isErr()
        ? criteria
        : validateSavedSearchWorkspaceAccess(
            criteria.value,
            await getActiveWorkspaceIds(),
          ).map(() => undefined);
    },
  },
);

export default createSavedSearch;
