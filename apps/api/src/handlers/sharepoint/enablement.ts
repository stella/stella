/**
 * Two-layer, fail-closed enablement gate for SharePoint file reads:
 *   1. deployment feature flag `FEATURE_SHAREPOINT` (a disabled deployment
 *      returns 404 so the feature's existence is not advertised); and
 *   2. per-organization file opt-in `organization_settings.sharepointConnectionEnabled`
 *      (default false). Older API tasks use this same bit for file reads.
 *
 * Every SharePoint handler calls this first. Both checks fail closed.
 */

import { Result } from "better-result";

import {
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
  type SharepointSyncAvailability,
} from "@stll/api-contract/sharepoint";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const assertSharepointConnectionEnabled = async ({
  organizationId,
  safeDb,
}: {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
}): Promise<Result<void, HandlerError<403 | 404> | SafeDbError>> =>
  await Result.gen(async function* () {
    if (!isDeploymentFeatureEnabled("FEATURE_SHAREPOINT")) {
      return Result.err(
        new HandlerError({ status: 404, message: "Not found" }),
      );
    }

    const settings = yield* Result.await(
      safeDb((tx) =>
        tx.query.organizationSettings.findFirst({
          where: { organizationId: { eq: organizationId } },
          columns: { sharepointConnectionEnabled: true },
        }),
      ),
    );

    if (!settings?.sharepointConnectionEnabled) {
      return Result.err(
        new HandlerError({
          status: 403,
          message: "SharePoint connection is not enabled for this organization",
        }),
      );
    }

    return Result.ok(undefined);
  });

/**
 * Keeping a file up to date has its own deployment flag, `FEATURE_SHAREPOINT_SYNC`.
 * The routes that only read or remove a link answer under `FEATURE_SHAREPOINT`;
 * every action that makes a link synced or pulls its file calls this, so the
 * capability path, which no route flag gates, refuses the same way.
 */
export const sharepointSyncAvailability = (): SharepointSyncAvailability =>
  isDeploymentFeatureEnabled("FEATURE_SHAREPOINT_SYNC")
    ? SHAREPOINT_SYNC_AVAILABILITY.available
    : SHAREPOINT_SYNC_AVAILABILITY.unavailable;

export const requireSharepointSync = (): Result<void, HandlerError<422>> =>
  sharepointSyncAvailability() === SHAREPOINT_SYNC_AVAILABILITY.available
    ? Result.ok(undefined)
    : Result.err(
        new HandlerError({
          status: 422,
          code: SHAREPOINT_REFUSAL_CODE.syncUnavailable,
          message: "Keeping SharePoint files up to date is not available",
          hint: "The deployment's operator turns it on with FEATURE_SHAREPOINT_SYNC. Until then, import the file again with sharepoint.imports.create to take its current content.",
        }),
      );
