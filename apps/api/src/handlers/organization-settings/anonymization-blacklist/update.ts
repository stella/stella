import { Result } from "better-result";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";

import {
  anonymizationTermLabelSchema,
  anonymizationTermWriteError,
  changeOrganizationAnonymizationBlacklist,
  normalizeAnonymizationBlacklistEntries,
} from "@/api/lib/anonymization-blacklist";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const canonicalSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(512));

const blacklistEntrySchema = v.strictObject({
  canonical: canonicalSchema,
  enabled: v.optional(v.boolean()),
  label: anonymizationTermLabelSchema,
  variants: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(512))),
      v.maxLength(LIMITS.anonymizationBlacklistVariantsPerEntry),
    ),
  ),
});

const updateAnonymizationBlacklistBodySchema = v.strictObject({
  add: v.pipe(
    v.array(blacklistEntrySchema),
    v.maxLength(LIMITS.anonymizationBlacklistEntriesPerOrganization),
    v.description("Terms to add; empty when the change only removes"),
  ),
  remove: v.pipe(
    v.array(canonicalSchema),
    v.maxLength(LIMITS.anonymizationBlacklistEntriesPerOrganization),
    v.description(
      "Canonical forms of the terms to remove; empty when the change only adds",
    ),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Add terms to the organization-wide always-mask list and remove others " +
    "in one change; every term you do not name stays as it is. A term " +
    "already listed (in any case) is skipped, and removing a term that is " +
    "not listed succeeds, so the same change can be sent again. To change a " +
    "listed term, name it in both remove and add. The change is refused " +
    "whole when it would take the list over its limit. Matter-scoped terms " +
    "are managed separately.",
  permissions: { organizationSettings: ["update"] },
  realtime: organizationResourceSetUpdates(RESOURCE_TYPE.ORGANIZATION),
  accountAccess: ACCOUNT_ACCESS.standard,
  mcp: {
    type: "capability",
    reason: "anonymization_admin",
    consumesServices: false,
  },
  aggregateMutation: {
    type: "independent",
    reason:
      "Changes one organization's always-mask terms under that organization's term-set advisory lock; no aggregate state spans organizations.",
  },
  body: updateAnonymizationBlacklistBodySchema,
} satisfies HandlerConfig;

const updateAnonymizationBlacklist = createSafeRootHandler(
  config,
  async function* ({ body, safeDb, session, user, recordAuditEvent }) {
    const add = normalizeAnonymizationBlacklistEntries(body.add);
    if (Result.isError(add)) {
      return Result.err(add.error);
    }

    const change = await safeDb(
      async (tx) =>
        await changeOrganizationAnonymizationBlacklist({
          add: add.value,
          organizationId: session.activeOrganizationId,
          recordAuditEvent,
          remove: body.remove,
          tx,
          userId: user.id,
        }),
    );
    const outcome = yield* change.mapError(anonymizationTermWriteError);

    if (outcome.type === "full") {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "anonymization_term_limit_reached",
          message: `The list holds ${outcome.total} of ${LIMITS.anonymizationBlacklistEntriesPerOrganization} terms; ${outcome.adding} more do not fit`,
          hint: "Remove terms you no longer need, or add fewer.",
        }),
      );
    }

    return Result.ok({
      added: outcome.added,
      removed: outcome.removed,
      skipped: add.value.length - outcome.added,
      total: outcome.total,
    });
  },
);

export default updateAnonymizationBlacklist;
