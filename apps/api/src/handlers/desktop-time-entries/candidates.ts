import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  DESKTOP_ACTIVITY_REVIEW_LIMIT,
  desktopMatterCandidatesQuerySchema,
  desktopMatterCandidatesResponseSchema,
} from "@stll/api-contract/desktop-time-entries";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { workspaces } from "@/api/db/schema";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { readTimePolicy } from "@/api/lib/billing-time";
import { resolveSuggestionBillingDefaults } from "@/api/lib/billing/suggestion-billing-default";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import { readCursorPage } from "@/api/lib/db/read-bounded";

import { authorizeDesktopTimeEntries } from "./authorize";
import {
  matterCandidateRanking,
  matterCandidateSignals,
  matterCandidatesOn,
  selectMatterCandidates,
} from "./matter-candidate-projection";
import type { MatterBillingDefaults } from "./matter-candidate-projection";

export const createDesktopMatterCandidatesEndpoint = (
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
      query: desktopMatterCandidatesQuerySchema,
      response: safePublicHandlerResponseSchemasWithStatusText(
        desktopMatterCandidatesResponseSchema,
      ),
    },
    async function* ({ request, query: { date } }) {
      const account = yield* Result.await(
        authorizeDesktopTimeEntries(request, authorizeAccount),
      );
      const signals = matterCandidateSignals(account.userId);
      const page = yield* Result.await(
        account.safeDb(async (tx) =>
          readCursorPage(
            selectMatterCandidates(tx, signals)
              .where(
                and(
                  eq(workspaces.organizationId, account.organizationId),
                  eq(workspaces.status, WORKSPACE_STATUS.active),
                ),
              )
              .orderBy(() => [...matterCandidateRanking(signals)]),
            {
              limit: DESKTOP_ACTIVITY_REVIEW_LIMIT,
              cursorForItem: ({ id }) => String(id),
            },
          ),
        ),
      );
      const policy = yield* Result.await(
        readTimePolicy({
          safeDb: account.safeDb,
          organizationId: account.organizationId,
        }),
      );
      const matters = yield* matterCandidatesOn({
        rows: page.items,
        date,
        safeDb: account.safeDb,
        userId: account.userId,
        resolveDefaults,
      });
      return Result.ok({
        // Matching uses the ranked first page as a shortlist of likely matters.
        matters,
        timeMinimumUnitMinutes: policy.timeMinimumUnitMinutes,
      });
    },
  );
export default createDesktopMatterCandidatesEndpoint();
