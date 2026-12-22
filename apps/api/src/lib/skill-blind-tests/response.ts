import type { SkillBlindTestRefusal } from "@stll/api-contract/skill-blind-test";
import { blindTestScore } from "@stll/api-contract/skill-blind-test-score";

import type { Transaction } from "@/api/db/types";
import { matterRefusal } from "@/api/lib/skill-blind-tests/eligibility";
import {
  readBlindTestState,
  readBlindTestStep,
  requireStep,
} from "@/api/lib/skill-blind-tests/store";
import type {
  BlindTestKey,
  BlindTestState,
  listSkillBlindTests,
} from "@/api/lib/skill-blind-tests/store";

type ListedRow = Awaited<
  ReturnType<typeof listSkillBlindTests>
>["tests"][number];

const toBlindTestSummary = (row: ListedRow | BlindTestState) => ({
  id: row.id,
  skillId: row.skillId,
  workspaceId: row.workspaceId,
  workspaceName: row.workspaceName,
  skillContentHash: row.skillContentHash,
  status: row.status,
  errorCode: row.errorCode,
  contaminations: row.contaminations,
  documentCount: row.documentCount,
  createdAt: row.createdAt.toISOString(),
  finishedAt: row.finishedAt?.toISOString() ?? null,
  expiresAt: row.expiresAt.toISOString(),
});

/**
 * A test in the list. Its score stands only where the results could be
 * opened: a refused matter shows none.
 */
export const toListedBlindTest = (row: ListedRow) => ({
  ...toBlindTestSummary(row),
  score:
    row.comparison === null
      ? null
      : blindTestScore(row.comparison.results, row.decisions),
});

/** Why the results may not be opened now; null when they may, or when there
 *  is no such test, which the next read then finds. */
export const readResultRefusal = async (
  tx: Transaction,
  key: BlindTestKey,
): Promise<SkillBlindTestRefusal | null> => {
  const state = await readBlindTestState(tx, key);
  return state === null
    ? null
    : await matterRefusal(tx, { ...key, workspaceId: state.workspaceId });
};

const documentName = ({
  entityId,
  name,
}: {
  entityId: string;
  name: string;
}) => ({
  entityId,
  name,
});

/**
 * A test as its author sees it. The answers and the comparison appear only
 * once the test is finished: before that the author still settles the points.
 */
export const readBlindTestDetail = async (
  tx: Transaction,
  key: BlindTestKey,
) => {
  const state = await readBlindTestState(tx, key);
  if (state === null) {
    return null;
  }
  const base = {
    ...toBlindTestSummary(state),
    modelRef: state.modelRef,
    decisions: state.decisions,
    pointsConfirmedAt: state.pointsConfirmedAt?.toISOString() ?? null,
  };
  const refusal = await matterRefusal(tx, {
    ...key,
    workspaceId: state.workspaceId,
  });
  if (refusal !== null) {
    return { ...base, access: { type: "refused", reason: refusal } } as const;
  }
  const { documents } = requireStep(
    await readBlindTestStep(tx, key, "packet"),
    "packet",
  );
  const outcome = requireStep(
    await readBlindTestStep(tx, key, "outcome"),
    "outcome",
  );
  const [points, comparison] = [
    await readBlindTestStep(tx, key, "points"),
    await readBlindTestStep(tx, key, "comparison"),
  ];
  return {
    ...base,
    access: {
      type: "open",
      documents: documents.map(documentName),
      outcome: documentName(outcome),
      skillPassage: outcome.skillPassage,
      points,
      results:
        comparison === null || state.status !== "completed"
          ? null
          : {
              ...comparison,
              skillAnswer: requireStep(
                await readBlindTestStep(tx, key, "skillAnswer"),
                "skillAnswer",
              ),
              plainAnswer: await readBlindTestStep(tx, key, "plainAnswer"),
            },
    },
  } as const;
};
