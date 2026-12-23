import {
  SKILL_BLIND_TEST_ANSWER_DECISIONS,
  SKILL_BLIND_TEST_DECISIONS,
  SKILL_BLIND_TEST_VERDICTS,
} from "@stll/api-contract/skill-blind-test";
import type {
  SkillBlindTestCause,
  SkillBlindTestContamination,
  SkillBlindTestDecision,
  SkillBlindTestDecisionChange,
  SkillBlindTestDocumentProblem,
  SkillBlindTestErrorCode,
  SkillBlindTestPoint,
  SkillBlindTestPointKind,
  SkillBlindTestRefusal,
  SkillBlindTestResult,
  SkillBlindTestStatus,
  SkillBlindTestTooLong,
  SkillBlindTestVerdict,
} from "@stll/api-contract/skill-blind-test";
import {
  blindTestDecisionsOn,
  blindTestStandings,
} from "@stll/api-contract/skill-blind-test-score";
import type {
  SkillBlindTestDecisions,
  SkillBlindTestStanding,
} from "@stll/api-contract/skill-blind-test-score";
import type { StatusTone } from "@stll/ui/list";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";

import { documentsAddedAfter } from "@/components/workspaces/matter-document-picker.logic";
import type { TranslationKey } from "@/i18n/types";

export const STATUS_VIEW = {
  queued: {
    labelKey: "knowledge.agentSkills.blindTests.statusQueued",
    tone: "neutral",
  },
  running: { labelKey: "common.running", tone: "neutral" },
  awaiting_points: {
    labelKey: "knowledge.agentSkills.blindTests.statusAwaitingPoints",
    tone: "warning",
  },
  completed: {
    labelKey: "knowledge.agentSkills.blindTests.statusCompleted",
    tone: "success",
  },
  failed: { labelKey: "common.failed", tone: "destructive" },
  stopped: {
    labelKey: "knowledge.agentSkills.blindTests.statusStopped",
    tone: "neutral",
  },
} as const satisfies Record<
  SkillBlindTestStatus,
  { labelKey: TranslationKey; tone: StatusTone }
>;

export const REFUSAL_KEY = {
  not_matter_member: "knowledge.agentSkills.blindTests.refusedNotMember",
  legal_hold: "knowledge.agentSkills.blindTests.refusedLegalHold",
  matter_deleting: "knowledge.agentSkills.blindTests.refusedMatterDeleting",
  skill_unavailable: "knowledge.agentSkills.blindTests.refusedSkillUnavailable",
  skill_bound_elsewhere:
    "knowledge.agentSkills.blindTests.refusedSkillElsewhere",
} as const satisfies Record<SkillBlindTestRefusal, TranslationKey>;

export const TOO_LONG_KEY = {
  documents: "knowledge.agentSkills.blindTests.documentsTooLong",
  outcome: "knowledge.agentSkills.blindTests.outcomeTooLong",
  model: "knowledge.agentSkills.blindTests.modelTooSmall",
} as const satisfies Record<SkillBlindTestTooLong, TranslationKey>;

export const ERROR_KEY = {
  ...REFUSAL_KEY,
  skill_changed: "knowledge.agentSkills.blindTests.failedSkillChanged",
  ai_unavailable: "knowledge.agentSkills.blindTests.failedNoModel",
  token_limit: "knowledge.agentSkills.blindTests.failedTooLarge",
  no_points: "knowledge.agentSkills.blindTests.failedNoPoints",
  answer_failed: "knowledge.agentSkills.blindTests.failedAnswer",
  enqueue_failed: "knowledge.agentSkills.blindTests.failedInternal",
  internal: "knowledge.agentSkills.blindTests.failedInternal",
} as const satisfies Record<SkillBlindTestErrorCode, TranslationKey>;

export const PROBLEM_KEY = {
  not_found: "knowledge.agentSkills.blindTests.documentNotFound",
  is_outcome: "knowledge.agentSkills.blindTests.documentIsOutcome",
  unsupported_format: "knowledge.agentSkills.blindTests.documentFormat",
  no_text: "knowledge.agentSkills.blindTests.documentNoText",
  tracked_changes: "knowledge.agentSkills.blindTests.documentTrackedChanges",
  unreadable: "knowledge.agentSkills.blindTests.documentUnreadable",
  near_duplicate: "knowledge.agentSkills.blindTests.documentNearDuplicate",
  shared_passage: "knowledge.agentSkills.blindTests.documentSharedPassage",
} as const satisfies Record<SkillBlindTestDocumentProblem, TranslationKey>;

export const CONTAMINATION_KEY = {
  skill_shares_passage: "knowledge.agentSkills.blindTests.skillSharesPassage",
  build_chat_read_matter: "knowledge.agentSkills.blindTests.chatReadMatter",
} as const satisfies Record<SkillBlindTestContamination, TranslationKey>;

export const KIND_KEY = {
  conclusion: "knowledge.agentSkills.blindTests.kindConclusion",
  citation: "knowledge.agentSkills.blindTests.kindCitation",
  deadline: "knowledge.agentSkills.blindTests.kindDeadline",
} as const satisfies Record<SkillBlindTestPointKind, TranslationKey>;

export const VERDICT_VIEW = {
  missed: {
    labelKey: "knowledge.agentSkills.blindTests.verdictMissed",
    tone: "destructive",
  },
  different: {
    labelKey: "knowledge.agentSkills.blindTests.verdictDifferent",
    tone: "warning",
  },
  undecided: {
    labelKey: "knowledge.agentSkills.blindTests.verdictUndecided",
    tone: "neutral",
  },
  found: {
    labelKey: "knowledge.agentSkills.blindTests.verdictFound",
    tone: "success",
  },
} as const satisfies Record<
  SkillBlindTestVerdict,
  { labelKey: TranslationKey; tone: ReviewStatusTone }
>;

/** How a point stands once the author's view replaced the verdict. */
export const CORRECTED_VIEW = {
  found: {
    labelKey: "knowledge.agentSkills.blindTests.countsAsFound",
    tone: "success",
  },
  not_found: {
    labelKey: "knowledge.agentSkills.blindTests.countsAsNotFound",
    tone: "destructive",
  },
  not_counted: {
    labelKey: "knowledge.agentSkills.blindTests.notScored",
    tone: "neutral",
  },
} as const satisfies Record<
  SkillBlindTestStanding,
  { labelKey: TranslationKey; tone: ReviewStatusTone }
>;

/** The causes that name a file take its `path`. */
export const CAUSE_KEY = {
  not_in_skill: "knowledge.agentSkills.blindTests.causeNotInSkill",
  file_not_opened: "knowledge.agentSkills.blindTests.causeFileNotOpened",
  opened_not_applied: "knowledge.agentSkills.blindTests.causeNotApplied",
  fact_not_in_documents: "knowledge.agentSkills.blindTests.causeFactMissing",
  undecided: "knowledge.agentSkills.blindTests.causeUndecided",
  not_examined: "knowledge.agentSkills.blindTests.causeNotExamined",
} as const satisfies Record<SkillBlindTestCause, TranslationKey>;

export const DECISION_KEY = {
  found: "knowledge.agentSkills.blindTests.decisionFound",
  missed: "knowledge.agentSkills.blindTests.decisionMissed",
  outcome_wrong: "knowledge.agentSkills.blindTests.decisionOutcomeWrong",
  only_this_case: "knowledge.agentSkills.blindTests.decisionOnlyThisCase",
} as const satisfies Record<SkillBlindTestDecision, TranslationKey>;

/** The views on each answer; a view of the point is taken once, on the first. */
export const ANSWER_VIEWS = {
  withSkill: SKILL_BLIND_TEST_DECISIONS,
  withoutSkill: SKILL_BLIND_TEST_ANSWER_DECISIONS,
} as const satisfies Record<
  SkillBlindTestDecisionChange["answer"],
  readonly SkillBlindTestDecision[]
>;

/** The views an author can take: every one but what stella already says. */
export const viewsAgainst = <TView extends SkillBlindTestDecision>(
  verdict: SkillBlindTestVerdict,
  views: readonly TView[],
): TView[] => views.filter((view) => view !== verdict);

/** What needs the author's eye first; the outcome's own order within each. */
export const resultsByUrgency = (
  results: readonly SkillBlindTestResult[],
): SkillBlindTestResult[] =>
  SKILL_BLIND_TEST_VERDICTS.flatMap((verdict) =>
    results.filter(({ withSkill }) => withSkill.verdict === verdict),
  );

/**
 * Points whose fact no document holds are listed apart, until the author says
 * the answer has one after all and it counts.
 */
export const splitByDocuments = (
  results: readonly SkillBlindTestResult[],
  decisions: SkillBlindTestDecisions,
) => {
  const isOutsideDocuments = (result: SkillBlindTestResult) =>
    result.cause?.type === "fact_not_in_documents" &&
    blindTestStandings(result, blindTestDecisionsOn(result, decisions))
      .withSkill === "not_counted";
  return {
    inDocuments: results.filter((result) => !isOutsideDocuments(result)),
    notInDocuments: results.filter(isOutsideDocuments),
  };
};

/** Whether a quotation only repeats the point it stands under. */
export const repeatsPoint = (text: string, quote: string) =>
  text.trim() === quote.trim();

/** The author's own point, under an id no other point has. */
export const withAddedPoint = (
  points: readonly SkillBlindTestPoint[],
): SkillBlindTestPoint[] => {
  const taken = new Set(points.map(({ id }) => id));
  let number = points.length + 1;
  while (taken.has(`p${String(number)}`)) {
    number += 1;
  }
  return [
    ...points,
    {
      id: `p${String(number)}`,
      kind: "conclusion",
      text: "",
      quote: null,
    },
  ];
};

/** The points to send: trimmed, without those left empty. */
export const pointsToConfirm = (
  points: readonly SkillBlindTestPoint[],
): SkillBlindTestPoint[] =>
  points.flatMap((point) => {
    const text = point.text.trim();
    return text === "" ? [] : [{ ...point, text }];
  });

/**
 * The documents that stay ticked once an outcome is chosen. What was added
 * after it may tell how the matter ended, so the author ticks it on purpose or
 * not at all.
 */
export const documentsBesideOutcome = ({
  documentIds,
  files,
  outcomeId,
}: {
  documentIds: readonly string[];
  files: Parameters<typeof documentsAddedAfter>[0];
  outcomeId: string | null;
}): string[] => {
  const later = documentsAddedAfter(files, outcomeId);
  return documentIds.filter((id) => id !== outcomeId && !later.has(id));
};
