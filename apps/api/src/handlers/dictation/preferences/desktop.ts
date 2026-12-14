import { Result } from "better-result";

import type { DesktopFeatureId } from "@stll/api-contract/desktop-feature-access";
import { dictationPreferencesSchema } from "@stll/api-contract/dictation-preferences";
import type { PermissionInput } from "@stll/permissions";

import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import {
  readSyncedDictationPreferences,
  writeSyncedDictationPreferences,
} from "@/api/lib/dictation/learned-fixes";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const REQUIRED_FEATURE_ID = "desktop-dictation" satisfies DesktopFeatureId;

type DesktopPreferencesOptions = {
  authorizeAccount?: typeof authorizeDesktopAccount;
};

const authorizePreferences = async (
  request: Request,
  permission: PermissionInput,
  { authorizeAccount = authorizeDesktopAccount }: DesktopPreferencesOptions,
) =>
  await Result.gen(async function* () {
    const account = yield* Result.await(authorizeAccount(request));
    if (
      !isFeatureEnabled(
        account.featureAccessSnapshot,
        REQUIRED_FEATURE_ID,
        account,
      )
    ) {
      return Result.err(
        new HandlerError({ status: 403, message: "Dictation is unavailable" }),
      );
    }
    if (!hasMemberPermission(account.memberRole, permission)) {
      return Result.err(
        new HandlerError({
          status: 403,
          message: "Dictation preferences are not permitted",
        }),
      );
    }
    return Result.ok({
      safeDb: safeDbFromScoped(account.scopedDb),
      owner: { organizationId: account.organizationId, userId: account.userId },
    });
  });

const response = safePublicHandlerResponseSchemasWithStatusText(
  dictationPreferencesSchema,
);

export const createDesktopDictationPreferencesReadEndpoint = (
  options: DesktopPreferencesOptions = {},
) =>
  createSafeBoundedPublicHandler(
    {
      effect: "unverified",
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "auth_plumbing" },
      cache: { kind: "none" },
      response,
    },
    async function* ({ request }) {
      const { safeDb, owner } = yield* Result.await(
        authorizePreferences(
          request,
          { dictationLearnedFix: ["read"] },
          options,
        ),
      );
      return Result.ok(
        yield* Result.await(
          safeDb(async (tx) => await readSyncedDictationPreferences(tx, owner)),
        ),
      );
    },
  );

export const createDesktopDictationPreferencesUpdateEndpoint = (
  options: DesktopPreferencesOptions = {},
) =>
  createSafeBoundedPublicHandler(
    {
      effect: "write",
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      realtime: noResourceSetUpdates(
        "Each device syncs dictation preferences on launch and after its own changes",
      ),
      mcp: { type: "internal", reason: "auth_plumbing" },
      body: dictationPreferencesSchema,
      response,
      aggregateMutation: {
        type: "independent",
        reason:
          "One row per member, replaced only at the revision it read with monotonic updatedAt LWW.",
      },
    },
    async function* ({ body, request }) {
      const { safeDb, owner } = yield* Result.await(
        authorizePreferences(
          request,
          { dictationLearnedFix: ["update"] },
          options,
        ),
      );
      return Result.ok(
        yield* Result.await(
          safeDb(
            async (tx) =>
              await writeSyncedDictationPreferences(tx, owner, body),
          ),
        ),
      );
    },
  );

export const readDesktopDictationPreferences =
  createDesktopDictationPreferencesReadEndpoint();
export const updateDesktopDictationPreferences =
  createDesktopDictationPreferencesUpdateEndpoint();
