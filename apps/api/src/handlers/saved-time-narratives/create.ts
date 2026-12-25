import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { TIME_ENTRY_NARRATIVE_MAX_LENGTH } from "@stll/api-contract/billing";

import { savedTimeNarratives } from "@/api/db/schema";
import { savedTimeNarrativeRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { narrativeLanguageSchema } from "@/api/lib/billing/narrative-language";
import { displayNameSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import { LIMITS } from "@/api/lib/limits";

import { toSavedTimeNarrativeItem } from "./schema";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Save a personal named time narrative for reuse across matters in the active organization.",
  permissions: { timeEntry: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: savedTimeNarrativeRealtimeUpdates,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  body: v.object({
    name: displayNameSchema({ maxLength: 128 }),
    narrative: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(TIME_ENTRY_NARRATIVE_MAX_LENGTH),
    ),
    narrativeLanguage: v.optional(narrativeLanguageSchema),
  }),
} satisfies HandlerConfig;

const createSavedTimeNarrative = createSafeRootHandler(
  config,
  async function* ({ body, safeDb, session, user, recordAuditEvent }) {
    if (!body.name.trim() || !body.narrative.trim()) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Name and narrative must contain text",
        }),
      );
    }
    const created = yield* Result.await(
      safeDb(async (tx) => {
        // Serialize the count and insert for this user's narratives.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${session.activeOrganizationId}), hashtext(${`saved-time-narratives:${user.id}`}))`,
        );
        const count = await tx.$count(
          savedTimeNarratives,
          and(
            eq(
              savedTimeNarratives.organizationId,
              session.activeOrganizationId,
            ),
            eq(savedTimeNarratives.userId, user.id),
          ),
        );
        if (count >= LIMITS.savedTimeNarrativesPerUser) {
          return null;
        }
        const rows = await tx
          .insert(savedTimeNarratives)
          .values({
            organizationId: session.activeOrganizationId,
            userId: user.id,
            name: body.name,
            narrative: body.narrative,
            narrativeLanguage: body.narrativeLanguage ?? null,
          })
          .returning();
        const row = rows.at(0);
        if (!row) {
          return panic("Saved time narrative insert returned no row");
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.SAVED_TIME_NARRATIVE,
          resourceId: row.id,
          changes: { created: { old: null, new: { id: row.id } } },
        });
        return row;
      }),
    );
    if (!created) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Saved time narrative limit reached",
        }),
      );
    }
    return Result.ok(toSavedTimeNarrativeItem(created));
  },
  { authorize: authorizeOrganizationReplay },
);

export default createSavedTimeNarrative;
