import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { caseLawResearchAnswers } from "@/api/db/schema";
import {
  lookupResearchAnswersBodySchema,
  toResearchAnswerResponse,
} from "@/api/handlers/case-law/research/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import type { DecisionTextState } from "@/api/lib/case-law/decision-text-availability";
import { readPublishedDecisionTextStates } from "@/api/lib/case-law/published-decision-text-states";
import { researchTextFailure } from "@/api/lib/case-law/research-answers";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { LIMITS } from "@/api/lib/limits";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "The organization's answer cells for the decisions a client has on " +
    "screen, every question column at once. Bounded by the decisions named " +
    "and the columns the organization holds; the client polls this while any " +
    "cell is pending.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "search_ui" },
  body: lookupResearchAnswersBodySchema,
} satisfies HandlerConfig;

type ReadTextStates = (
  ids: readonly SafeId<"caseLawDecision">[],
) => Promise<ReadonlyMap<SafeId<"caseLawDecision">, DecisionTextState>>;

/**
 * Why a stored answer may no longer stand: only an answer that recorded the
 * revision of the text it was read from can be compared (`researchTextFailure`).
 */
const storedAnswerTextFailure = (
  row: Pick<
    Parameters<typeof toResearchAnswerResponse>[0],
    "run" | "state" | "decisionId"
  >,
  states: ReadonlyMap<SafeId<"caseLawDecision">, DecisionTextState>,
) =>
  row.run?.version === 2 &&
  (row.state === "answered" || row.state === "not_stated")
    ? researchTextFailure(states.get(row.decisionId), row.run.revision)
    : null;

type ReadResearchAnswersOptions = {
  safeDb: SafeDb;
  readCopies?: typeof readWithdrawnCopyProjection | undefined;
  readTextStates?: ReadTextStates | undefined;
  organizationId: SafeId<"organization">;
  decisionIds: SafeId<"caseLawDecision">[];
};

export const readResearchAnswers = async ({
  safeDb,
  readCopies = readWithdrawnCopyProjection,
  readTextStates = readPublishedDecisionTextStates,
  organizationId,
  decisionIds,
}: ReadResearchAnswersOptions) =>
  await Result.gen(async function* () {
    const rows = yield* Result.await(
      safeDb(
        async (tx) =>
          await tx
            .select()
            .from(caseLawResearchAnswers)
            .where(
              and(
                inArray(caseLawResearchAnswers.decisionId, decisionIds),
                eq(caseLawResearchAnswers.organizationId, organizationId),
              ),
            )
            // The held-column ceiling preserves every cell for existing columns.
            .limit(
              decisionIds.length *
                LIMITS.caseLawResearchColumnsPerOrganizationMax,
            ),
      ),
    );
    const withdrawal = yield* Result.await(
      Result.tryPromise(async () => await readCopies({ values: rows })),
    );
    // One read for the decisions whose answers recorded a revision.
    const recorded = [
      ...new Set(
        rows.flatMap((row) => (row.run?.version === 2 ? [row.decisionId] : [])),
      ),
    ];
    const states = yield* Result.await(
      Result.tryPromise(async () => await readTextStates(recorded)),
    );
    const now = new Date();
    return Result.ok(
      rows.map((row) =>
        toResearchAnswerResponse(
          row,
          now,
          withdrawal.marker(row, row.decisionId),
          storedAnswerTextFailure(row, states),
        ),
      ),
    );
  });

export const createLookupResearchAnswers = ({
  readCopies,
  readTextStates,
}: Pick<ReadResearchAnswersOptions, "readCopies" | "readTextStates"> = {}) =>
  createSafeRootHandler(config, async function* ({ body, safeDb, session }) {
    const answers = yield* Result.await(
      readResearchAnswers({
        safeDb,
        readCopies,
        readTextStates,
        organizationId: session.activeOrganizationId,
        decisionIds: [...new Set(body.decisionIds)],
      }),
    );
    return Result.ok({ items: answers });
  });

export default createLookupResearchAnswers();
