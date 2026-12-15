import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  DESKTOP_MATTER_ACCESS,
  desktopMatterResolveBodySchema,
  desktopMatterResolveResponseSchema,
} from "@stll/api-contract/desktop-time-entries";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { workspaces } from "@/api/db/schema";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { resolveSuggestionBillingDefaults } from "@/api/lib/billing/suggestion-billing-default";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";

import { authorizeDesktopTimeEntries } from "./authorize";
import {
  matterCandidateSignals,
  matterCandidatesOn,
  selectMatterCandidates,
} from "./matter-candidate-projection";
import type { MatterBillingDefaults } from "./matter-candidate-projection";

/**
 * Matters the desktop's records name by id, read under the member's own
 * access with the shortlist's projection. A matter the member cannot open,
 * or that is no longer active, answers `inaccessible` without a name, so
 * "not on the shortlist" and "no access" stay distinguishable.
 */
export const createDesktopMatterResolveEndpoint = (
  authorizeAccount: typeof authorizeDesktopAccount = authorizeDesktopAccount,
  resolveDefaults: MatterBillingDefaults = resolveSuggestionBillingDefaults,
) =>
  createSafeBoundedPublicHandler(
    {
      effect: "unverified",
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "auth_plumbing" },
      cache: { kind: "none" },
      aggregateMutation: {
        type: "independent",
        reason: "Reads the caller's matters by id; writes nothing.",
      },
      body: desktopMatterResolveBodySchema,
      response: safePublicHandlerResponseSchemasWithStatusText(
        desktopMatterResolveResponseSchema,
      ),
    },
    async function* ({ request, body }) {
      const account = yield* Result.await(
        authorizeDesktopTimeEntries(request, authorizeAccount),
      );
      const ids = body.ids.map((matterId) => matterId.toLowerCase());
      const signals = matterCandidateSignals(account.userId);
      const rows = yield* Result.await(
        account.safeDb(async (tx) =>
          selectMatterCandidates(tx, signals)
            .where(
              and(
                eq(workspaces.organizationId, account.organizationId),
                eq(workspaces.status, WORKSPACE_STATUS.active),
                // Unbranded: the contract validated these as UUIDs, and the row
                // scope, not the id, decides access.
                sql`${workspaces.id} IN (${sql.join(
                  ids.map((matterId) => sql`${matterId}`),
                  sql`, `,
                )})`,
              ),
            )
            .limit(ids.length),
        ),
      );
      const candidates = yield* matterCandidatesOn({
        rows,
        date: body.date,
        safeDb: account.safeDb,
        userId: account.userId,
        resolveDefaults,
      });
      const accessible = new Map(
        candidates.map((candidate) => [candidate.id, candidate]),
      );
      return Result.ok({
        matters: ids.map((matterId) => {
          const matter = accessible.get(matterId);
          return matter === undefined
            ? { type: DESKTOP_MATTER_ACCESS[1], id: matterId }
            : { type: DESKTOP_MATTER_ACCESS[0], matter };
        }),
      });
    },
  );
export default createDesktopMatterResolveEndpoint();
