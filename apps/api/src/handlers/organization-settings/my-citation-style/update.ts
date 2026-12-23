import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";

import { citationStyleUserChoices } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Choose the citation style your own copied citations use in this " +
    "organization, or null to follow the organization's style again.",
  // permissions-exempt: the write reaches nothing but the caller's own
  // preference row (user + organization RLS), so workspace:read is the grant,
  // not a floor under a missing one.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  aggregateMutation: {
    type: "independent",
    reason: "Upserts or deletes the caller's one preference row.",
  },
  realtime: noResourceSetUpdates(
    "Only the caller's own copies read it, and their settings query takes the answer",
  ),
  access: "write",
  mcp: {
    type: "capability",
    reason: "personal_preference",
    consumesServices: false,
  },
  body: v.strictObject({
    style: v.nullable(v.picklist(RELEASED_CITATION_STYLE_IDS)),
  }),
} satisfies HandlerConfig;

const updateMyCitationStyle = createSafeRootHandler(
  config,
  async function* ({ body: { style }, safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    yield* Result.await(
      safeDb(async (tx) => {
        // audit: skip - a personal formatting preference no colleague can
        // observe; the organization's own style is the audited decision.
        if (style === null) {
          await tx
            .delete(citationStyleUserChoices)
            .where(
              and(
                eq(citationStyleUserChoices.organizationId, organizationId),
                eq(citationStyleUserChoices.userId, user.id),
              ),
            );
          return;
        }
        await tx
          .insert(citationStyleUserChoices)
          .values({ organizationId, style, userId: user.id })
          .onConflictDoUpdate({
            target: [
              citationStyleUserChoices.organizationId,
              citationStyleUserChoices.userId,
            ],
            set: { style, updatedAt: new Date() },
          });
      }),
    );
    return Result.ok({ style });
  },
);

export default updateMyCitationStyle;
