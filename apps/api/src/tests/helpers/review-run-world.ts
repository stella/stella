/**
 * One reviewed document and everything a review of it touches, on PostgreSQL:
 * a matter with a document, a second matter whose document sets the standard
 * for one position, a playbook, the reviewer who may open both matters and a
 * colleague who may open only the reviewed one.
 *
 * Reviews start through the two handlers people start them with, and run on
 * the two production executors. Every product call gets the handles production
 * builds, on the application role with row security on; the owner connection
 * only seeds and reads back. Replaced are the model, the parsed files, the
 * organization's AI settings, and the run state and queue Redis holds.
 */

import { panic, Result, TaggedError } from "better-result";
import { spyOn } from "bun:test";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import * as concurrency from "@stll/concurrency";
import { waitForExternalState } from "@stll/property-testing/external-state";

import { member, organization, user } from "@/api/db/auth-schema";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import {
  documentReviewFindings,
  documentReviewRuns,
  docxSuggestions,
  entities,
  entityVersions,
  fields,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  playbookDefinitions,
  properties,
  propertyDependencies,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import createReview from "@/api/handlers/document-reviews/create-run";
import decideFinding from "@/api/handlers/document-reviews/decide-finding";
import { createDocumentReviewRunBodySchema } from "@/api/handlers/document-reviews/schemas";
import { createRunPlaybook } from "@/api/handlers/playbooks/run";
import updatePlaybook from "@/api/handlers/playbooks/update";
import * as aiConfigLoader from "@/api/lib/ai-config-loader";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import { loadLatestApprovedVersion } from "@/api/lib/document-review/approved-playbook-versions";
import * as findingWrite from "@/api/lib/document-review/finding-write";
import { openPlaybookRun } from "@/api/lib/document-review/open-playbook-run";
import { readDocumentReviewRunDetail } from "@/api/lib/document-review/read-run-detail";
import { referenceGradeSchema } from "@/api/lib/document-review/reference-grade";
import { pinProposedPositions } from "@/api/lib/document-review/reference-passages";
import { UNGRADED_RATIONALE } from "@/api/lib/document-review/review-grade";
import { DOCUMENT_REVIEW_RUN_EXECUTOR } from "@/api/lib/document-review/run-contract";
import type {
  DocumentReviewDecision,
  DocumentReviewFindingFlag,
  DocumentReviewRunExecutor,
} from "@/api/lib/document-review/run-contract";
import * as reviewQueue from "@/api/lib/document-review/run-queue";
import { WorkflowIntegrationError } from "@/api/lib/errors/tagged-errors";
import { createExtractionRunStore } from "@/api/lib/extraction-runs/store";
import type { ExtractionRunDb } from "@/api/lib/extraction-runs/store";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createRootRunActor,
  createRootSafeDb,
  createRootScopedDb,
} from "@/api/lib/root-scoped-db";
import {
  brandPersistedDocumentReviewRunId,
  brandPersistedExtractionRunId,
} from "@/api/lib/safe-id-boundaries";
import * as modelTransport from "@/api/lib/tanstack-ai-generate";
import {
  processWorkflowEntityRun,
  startWorkflow,
} from "@/api/lib/workflow-queue";
import * as extraction from "@/api/lib/workflow/ai-generate-batch";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import * as fileBatch from "@/api/lib/workflow/generate-batch";
import * as batchGenerator from "@/api/lib/workflow/generate-batch-provider";
import {
  fetchInputFieldsForBatch,
  readDocumentTypeColumn,
} from "@/api/lib/workflow/generate-batch-shared";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import { PLAYBOOK_RUN_PROJECTION } from "@/api/lib/workflow/playbook-run-projection";
import * as rootRunStateStore from "@/api/lib/workflow/root-run-state-store";
import * as waitingStarts from "@/api/lib/workflow/run-waiting-starts";
import * as verdictEngine from "@/api/lib/workflow/verdict-engine";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { extractionOrgSettings } from "@/api/tests/helpers/extraction-start-authority";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { heldRunStates } from "@/api/tests/helpers/held-run-states";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  applicationRoleDatabase,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import type {
  DriverRlsDatabase,
  DriverTransaction,
} from "@/api/tests/helpers/test-transaction";
import { isBlockingAny } from "@/api/tests/helpers/wait-for-blocked-pid";
import type { QueuedWorkflowJob } from "@/api/tests/helpers/workflow-queue-jobs";
import { API_TEST_WAIT_TIMEOUT_MS } from "@/api/tests/test-timeouts";

// ── The document, the standard, and what a model can say ──

/** Positions graded against the playbook's own rules, by both executors. */
export const RULE_POSITIONS = ["notice", "liability"] as const;
export type RulePosition = (typeof RULE_POSITIONS)[number];
/** The position whose standard is a clause of the other matter's document.
 *  Only a review started from the inspector grades it. */
const REFERENCE_POSITION = "payment";
export const REVIEW_POSITIONS = [
  ...RULE_POSITIONS,
  REFERENCE_POSITION,
] as const;
export type ReviewPosition = (typeof REVIEW_POSITIONS)[number];

/** Which of two wordings of a position's rules the playbook holds. */
const RULE_WORDINGS = ["first", "second"] as const;
export type RuleWording = (typeof RULE_WORDINGS)[number];

const RULE_TEXTS = {
  notice: {
    question: "On what notice may a party terminate?",
    ideal:
      "Either party may terminate this agreement on ninety days' written notice to the other party.",
    rules: {
      first: "Notice is at least sixty days.",
      second: "Notice is at least ninety days.",
    },
    clauses: {
      clause:
        "Either party may terminate this agreement on thirty days' written notice to the other party.",
      otherClause:
        "The customer may terminate this agreement at the end of any calendar month by written notice.",
    },
  },
  liability: {
    question: "What limits the supplier's liability?",
    ideal:
      "The supplier's total liability under this agreement is limited to twice the fees paid in the preceding year.",
    rules: {
      first: "The cap is no lower than the fees of one year.",
      second: "The cap is no lower than the fees of two years.",
    },
    clauses: {
      clause:
        "The supplier's total liability under this agreement is limited to the fees paid in the preceding quarter.",
      otherClause:
        "The supplier is not liable for loss of profit or for any other indirect loss of the customer.",
    },
  },
} as const satisfies Record<
  RulePosition,
  {
    question: string;
    ideal: string;
    rules: Record<RuleWording, string>;
    clauses: Record<"clause" | "otherClause", string>;
  }
>;

const PAYMENT_QUESTION = "When must an invoice be paid?";
const PAYMENT_CLAUSE =
  "The customer shall pay each undisputed invoice within sixty days of receiving it.";

/** Words only a reader who can open the other matter may see. */
const REFERENCE_WORDS = {
  matter: "Harbour warehouse supply",
  document: "Signed warehouse supply agreement",
  passage:
    "The customer shall pay each undisputed invoice within fourteen days of its date.",
  rationale:
    "The signed agreement allows fourteen days for payment and this one allows sixty.",
  recommendation: "Shorten the payment period to fourteen days.",
} as const;

export const referenceWords: readonly string[] = Object.values(REFERENCE_WORDS);

/** The position's own note to the grader, which belongs to the playbook. */
const PAYMENT_GUIDANCE = {
  first: "Compare the payment periods and the day they start.",
  second: "Compare the payment periods only.",
} as const satisfies Record<RuleWording, string>;

/** What extraction reports for one question. */
type Answer = "clause" | "otherClause" | "notStated" | "refused";
/** What comparing an answer with the rules ends in. `timesOut`: the comparison
 *  is still running when its time is up. The inspector asks for both rules in
 *  one call, whose answer then leaves the position out. */
type RuleGrade =
  "compliant" | "fallback" | "deviation" | "callFails" | "timesOut";
type ReferenceGrade = "aligned" | "different" | "callFails";

export type ReviewScript = {
  extraction: "answers" | "callFails";
  rules: Record<RulePosition, { answer: Answer; grade: RuleGrade }>;
  reference: ReferenceGrade;
};

const RULE_RATIONALES = {
  compliant: "The clause gives what the rules ask for.",
  fallback: "The clause gives the agreed second choice.",
  deviation: "The clause gives less than the rules ask for.",
} as const satisfies Record<
  Exclude<RuleGrade, "callFails" | "timesOut">,
  string
>;

export type JudgedPosition = {
  position: ReviewPosition;
  outcome: string;
  rationale: string | null;
  extracted: string | null;
  proposesFix: boolean;
  /** The passages the finding rests on, as the executor records them. */
  evidence: string;
};

const UNGRADED = {
  outcome: "deviation",
  rationale: UNGRADED_RATIONALE,
  proposesFix: false,
} as const;

const isCompared = (answer: Answer): boolean =>
  answer === "clause" || answer === "otherClause";

/** Whether a review asks a model to compare a position. */
const isComparedByModel = (
  { extraction: call, rules }: ReviewScript,
  position: ReviewPosition,
): boolean =>
  call === "answers" &&
  (position === REFERENCE_POSITION || isCompared(rules[position].answer));

/** Whether comparing one rule position runs out of time. */
const runsOutOfTime = ({
  answer,
  grade,
}: ReviewScript["rules"][RulePosition]): boolean =>
  grade === "timesOut" && isCompared(answer);

/**
 * Whether a review reaches its end. The table gives every comparison its own
 * time and leaves one that exceeds it to a retry, which fails the review; the
 * inspector's review flags the position for a person instead.
 */
export const completes = (
  { extraction: call, rules }: ReviewScript,
  executor: DocumentReviewRunExecutor,
): boolean =>
  call === "answers" &&
  (executor === DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER ||
    !RULE_POSITIONS.some((position) => runsOutOfTime(rules[position])));

/**
 * Whether `first` is sure to be in the first batch of a review. Comparisons
 * wait for that batch, but what no model compares does not: the table writes it
 * at once, and the inspector's review with its last batch.
 */
export const leadsReview = (
  script: ReviewScript,
  executor: DocumentReviewRunExecutor,
  first: ReviewPosition,
): boolean =>
  executor === DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER
    ? isComparedByModel(script, first)
    : RULE_POSITIONS.every(
        (position) => position === first || isComparedByModel(script, position),
      );

/** What a completed review says about one rule position. Which executor ran it
 *  decides only whether the clause is cited and a fix proposed. */
const judgeRulePosition = (
  { rules }: ReviewScript,
  position: RulePosition,
  executor: DocumentReviewRunExecutor,
): JudgedPosition => {
  const { answer, grade } = rules[position];
  switch (answer) {
    case "notStated":
      return {
        position,
        outcome: "missing",
        rationale: null,
        extracted: null,
        proposesFix: false,
        evidence: "none",
      };
    case "refused":
      return { position, ...UNGRADED, extracted: null, evidence: "none" };
    case "clause":
    case "otherClause": {
      const extracted = RULE_TEXTS[position].clauses[answer];
      const read = {
        position,
        extracted,
        evidence: `${executor}: ${extracted}`,
      };
      return grade === "callFails" || grade === "timesOut"
        ? { ...read, ...UNGRADED }
        : {
            ...read,
            outcome: grade,
            rationale: RULE_RATIONALES[grade],
            proposesFix:
              grade === "deviation" &&
              executor === DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER,
          };
    }
    default:
      answer satisfies never;
      return panic("Unhandled scripted answer");
  }
};

const judgeReferencePosition = ({
  reference,
}: ReviewScript): JudgedPosition => {
  const base = { position: REFERENCE_POSITION, extracted: null } as const;
  switch (reference) {
    case "callFails":
      return { ...base, ...UNGRADED, evidence: "none" };
    case "aligned":
    case "different":
      return {
        ...base,
        outcome: reference === "aligned" ? "compliant" : "deviation",
        rationale: REFERENCE_WORDS.rationale,
        proposesFix: reference === "different",
        evidence: PAYMENT_CLAUSE,
      };
    default:
      reference satisfies never;
      return panic("Unhandled scripted comparison");
  }
};

/** The findings a review holds once it completes, in position order. */
export const judgedPositions = (
  script: ReviewScript,
  executor: DocumentReviewRunExecutor,
): JudgedPosition[] => [
  ...RULE_POSITIONS.map((position) =>
    judgeRulePosition(script, position, executor),
  ),
  ...(executor === DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER
    ? [judgeReferencePosition(script)]
    : []),
];

/** The findings a review that fails keeps: those of a first batch that did not
 *  itself fail the review. */
export const keptPositions = (
  script: ReviewScript,
  executor: DocumentReviewRunExecutor,
  first: ReviewPosition,
): JudgedPosition[] =>
  script.extraction === "answers"
    ? judgedPositions(script, executor).filter(
        ({ position }) =>
          position === first &&
          position !== REFERENCE_POSITION &&
          !runsOutOfTime(script.rules[position]),
      )
    : [];

// ── The scripted model ────────────────────────────────

type Clause = Extract<Answer, "clause" | "otherClause">;

const RULE_BLOCK_IDS = {
  notice: { clause: "seq-0001", otherClause: "seq-0002" },
  liability: { clause: "seq-0003", otherClause: "seq-0004" },
} as const satisfies Record<RulePosition, Record<Clause, string>>;
const PAYMENT_BLOCK_ID = "seq-0005";

const DOCUMENT_BLOCKS = [
  ...RULE_POSITIONS.flatMap((position) =>
    (["clause", "otherClause"] as const).map((answer) => ({
      id: RULE_BLOCK_IDS[position][answer],
      text: RULE_TEXTS[position].clauses[answer],
    })),
  ),
  { id: PAYMENT_BLOCK_ID, text: PAYMENT_CLAUSE },
];

const REFERENCE_BLOCK = {
  id: "seq-0001",
  text: REFERENCE_WORDS.passage,
};

/** A hash in the shape the editor gives a paragraph's content, one per block. */
const paragraphHash = (blockId: string): string =>
  blockId.replace("seq-", "").padStart(32, "0");

/** The parsed documents, in place of reading and parsing stored files. */
const prepareDocuments =
  (referenceFieldId: SafeId<"field">): typeof fileBatch.fetchAndPrepareFiles =>
  async (files) =>
    await Promise.resolve(
      files.map(({ fileFieldId, fileId }, index) => {
        const blocks =
          fileFieldId === referenceFieldId
            ? [REFERENCE_BLOCK]
            : DOCUMENT_BLOCKS;
        return {
          kind: "docx",
          fileFieldId,
          fileId,
          simplifiedName: `F${String(index)}`,
          blocks: blocks.map(({ id, text }) => ({
            id,
            text,
            kind: "paragraph",
            statedNumbering: { kind: "inherit" },
          })),
          paragraphHashes: new Map(
            blocks.map(({ id }) => [id, paragraphHash(id)]),
          ),
        };
      }),
    );

const rulePositionIn = (
  prompt: string,
  text: "question" | "ideal",
): RulePosition =>
  RULE_POSITIONS.find((position) =>
    prompt.includes(RULE_TEXTS[position][text]),
  ) ?? panic("The model was asked about no position of the playbook");

/** A call the provider rejects, which no retry inside the review clears. */
const failedCall = () =>
  new WorkflowIntegrationError({
    message: "The model did not answer",
    cause: { status: 400 },
  });

const answerQuestions =
  (script: ReviewScript): typeof extraction.generateWorkflowData =>
  async ({ files, filenames, properties: asked }) => {
    if (script.extraction === "callFails") {
      return await Promise.resolve(Result.err(failedCall()));
    }
    const output: extraction.WorkflowDataOutput = {};
    const refusedPropertyIds = new Set<SafeId<"property">>();
    const file =
      filenames.at(0)?.simplified ?? panic("The model was sent no document");
    for (const { id, tool } of asked) {
      // The table shows a column for the position quoting the reference too,
      // though only the inspector compares it.
      if (tool.prompt.includes(PAYMENT_QUESTION)) {
        output[id] = { answer: PAYMENT_CLAUSE, justification: [] };
        continue;
      }
      const position = rulePositionIn(tool.prompt, "question");
      const { answer } = script.rules[position];
      switch (answer) {
        case "refused":
          refusedPropertyIds.add(id);
          break;
        case "notStated":
          output[id] = { answer: null, justification: [] };
          break;
        case "clause":
        case "otherClause": {
          const text = RULE_TEXTS[position].clauses[answer];
          output[id] = {
            answer: text,
            justification: [
              {
                file,
                statements: [
                  { text, citations: [RULE_BLOCK_IDS[position][answer]] },
                ],
              },
            ],
          };
          break;
        }
        default:
          answer satisfies never;
          panic("Unhandled scripted answer");
      }
    }
    return await Promise.resolve(
      Result.ok({
        output,
        refusedPropertyIds,
        properties: asked,
        fit: { type: "whole" as const, files },
      }),
    );
  };

type ModelRequest = Pick<
  Parameters<typeof modelTransport.generateTanStackObjectForTask>[0],
  "abortSignal" | "outputSchema" | "prompt"
>;

/** The time limit of each table batch of comparisons, by the signal its
 *  requests carry. */
type TimeLimits = WeakMap<AbortSignal, AbortController>;

/** Ends the time of a comparison's batch, and fails the comparison as a request
 *  its signal cuts. */
const runOutOfTime = (
  timeLimits: TimeLimits,
  { abortSignal }: ModelRequest,
): never => {
  const signal =
    abortSignal ?? panic("The comparison was sent without a time limit");
  (timeLimits.get(signal) ?? panic("The comparison has no time limit")).abort(
    new DOMException("The operation timed out.", "TimeoutError"),
  );
  signal.throwIfAborted();
  return panic("The comparison outlived its time limit");
};

const NUMBERED_ITEM = /^Item \d+:$/mu;

const compareWithStandard = (
  script: ReviewScript,
  referencePositionId: string,
  timeLimits: TimeLimits,
  request: ModelRequest,
): unknown => {
  const { outputSchema, prompt } = request;
  if (Object.is(outputSchema, verdictEngine.tierMatchSchema)) {
    const { grade } = script.rules[rulePositionIn(promptText(prompt), "ideal")];
    if (grade === "timesOut") {
      return runOutOfTime(timeLimits, request);
    }
    if (grade === "callFails") {
      throw failedCall();
    }
    return { tier: grade, rationale: RULE_RATIONALES[grade] };
  }
  if (Object.is(outputSchema, verdictEngine.tierMatchBatchSchema)) {
    // One call covers several positions, so a position whose comparison
    // fails is one the answer leaves out.
    const items = promptText(prompt).split(NUMBERED_ITEM).slice(1);
    return {
      verdicts: items.flatMap((item, index) => {
        const { grade } = script.rules[rulePositionIn(item, "ideal")];
        return grade === "callFails" || grade === "timesOut"
          ? []
          : [
              {
                item: index + 1,
                tier: grade,
                rationale: RULE_RATIONALES[grade],
              },
            ];
      }),
    };
  }
  if (Object.is(outputSchema, referenceGradeSchema)) {
    if (script.reference === "callFails") {
      throw failedCall();
    }
    return {
      findings: [
        {
          positionId: referencePositionId,
          assessment: script.reference,
          consensus: "single",
          rationale: REFERENCE_WORDS.rationale,
          recommendation: REFERENCE_WORDS.recommendation,
          impact: "unknown",
          direction: "unknown",
          delta: {
            targetValue: null,
            standardValue: null,
            items: [],
            term: "",
            inTarget: false,
            inStandard: false,
          },
          proposedText:
            script.reference === "different" ? REFERENCE_WORDS.passage : null,
          replacedBlockId: null,
          targetCitations: [{ blockId: PAYMENT_BLOCK_ID }],
        },
      ],
    };
  }
  return panic("The review asked the model for an unscripted answer");
};

/** The positions one comparison request covers. */
const comparedPositions = ({
  outputSchema,
  prompt,
}: ModelRequest): readonly ReviewPosition[] =>
  Object.is(outputSchema, referenceGradeSchema)
    ? [REFERENCE_POSITION]
    : RULE_POSITIONS.filter((position) =>
        promptText(prompt).includes(RULE_TEXTS[position].ideal),
      );

const promptText = (prompt: ModelRequest["prompt"]): string =>
  typeof prompt === "string" ? prompt : panic("The model was sent no prompt");

// ── Batches under a chosen order ──────────────────────

/** A run and its findings as one statement sees them. */
export type Progress = { status: string; completed: number; findings: number };

/**
 * A batch is a transaction that writes findings or fails the run. `apart`: one
 * transaction at a time, and something may happen between the first batch and
 * the next. `overlap`: the first batch stays uncommitted until the next one
 * has done its work or waits on it.
 */
export type BatchOrder = {
  /** The position whose batch goes first: no model answers for a batch without
   *  it before that one is in. */
  first: ReviewPosition;
} & (
  | {
      type: "apart";
      afterFirstBatch: (runId: SafeId<"documentReviewRun">) => Promise<void>;
    }
  | { type: "overlap" }
);

type TestClient = ReturnType<GatedTestClientScope["openClient"]>;

type Written = { findings: boolean; failure: boolean };

type OrderedDatabaseOptions = {
  db: GatedTestDb;
  observer: TestClient;
  runId: SafeId<"documentReviewRun">;
  order: BatchOrder;
  executor: DocumentReviewRunExecutor;
};

const readProgress = async (
  observer: GatedTestDb,
  runId: SafeId<"documentReviewRun">,
): Promise<Progress> =>
  (
    await observer
      .select({
        status: documentReviewRuns.status,
        completed: documentReviewRuns.completed,
        findings: sql<number>`(SELECT count(*)::int FROM ${documentReviewFindings} WHERE ${documentReviewFindings.runId} = ${runId})`,
      })
      .from(documentReviewRuns)
      .where(eq(documentReviewRuns.id, runId))
  ).at(0) ?? panic("The run under review is gone");

/** A batch another one waited for ended without doing its work. */
class BatchOrderError extends TaggedError("BatchOrderError")<{
  message: string;
}> {}

/** How a batch ended, and what it compared where that is known. */
type EndedBatch = { positions?: readonly ReviewPosition[]; how: string };

const howItFailed = (error: unknown): string =>
  `it failed with "${error instanceof Error ? error.message : String(error)}"`;

/** The executor's database, with every commit observed and findings committed
 *  in the order the review asks for. */
const orderedDatabase = ({
  db,
  observer,
  runId,
  order,
  executor,
}: OrderedDatabaseOptions) => {
  const seen: Progress[] = [];
  let batches = 0;
  let nextBatchReady = false;
  let isFirstBatchIn = false;
  let isAwaited = false;
  let failedFirst = false;
  let failure: BatchOrderError | null = null;
  let nextBatchEnd: string | null = null;
  let queue = Promise.resolve();
  let afterFirstBatch = Promise.resolve();
  let observed = Promise.resolve();
  // One read at a time, so that a later entry never shows an earlier state.
  const observe = async (): Promise<void> => {
    const earlier = observed;
    observed = (async () => {
      await earlier;
      seen.push(await readProgress(observer.db, runId));
    })();
    await observed;
  };

  const failOrder = (message: string): BatchOrderError => {
    failure ??= new BatchOrderError({ message });
    return failure;
  };

  /** Told of every batch that can do no more, so that what waits for one ends
   *  with it. Before the first batch is in, only that one can be unnamed: the
   *  others wait for it. */
  const batchEnded = ({ positions, how }: EndedBatch): void => {
    const isFirst = positions?.includes(order.first) ?? batches === 0;
    const named = positions?.join(", ") ?? "of the inspector";
    if (!isFirst) {
      nextBatchEnd ??= `The batch after the first (${named}) ended without writing or waiting: ${how}`;
    } else if (batches === 0) {
      failOrder(
        `The first batch (${order.first}) ended without writing: ${how}`,
      );
    }
  };

  /** Whether the transaction wrote findings, or that the review failed. */
  const writtenBy = async (tx: DriverTransaction): Promise<Written> => {
    const rows = await testTransaction(tx).execute<Written>(
      sql`SELECT EXISTS (
        SELECT 1 FROM ${documentReviewFindings}
        WHERE ${documentReviewFindings.runId} = ${runId}
          AND ${documentReviewFindings}.xmin = pg_current_xact_id_if_assigned()::xid
      ) AS findings, EXISTS (
        SELECT 1 FROM ${documentReviewRuns}
        WHERE ${documentReviewRuns.id} = ${runId}
          AND ${documentReviewRuns.status} = 'failed'
          AND ${documentReviewRuns}.xmin = pg_current_xact_id_if_assigned()::xid
      ) AS failure`,
    );
    return rows.at(0) ?? panic("The transaction answered nothing");
  };

  const holdForNextBatch = async (tx: DriverTransaction): Promise<void> => {
    const backends = await testTransaction(tx).execute<{ pid: number }>(
      sql`SELECT pg_backend_pid() AS pid`,
    );
    const { pid } = backends.at(0) ?? panic("The batch has no backend");
    await waitForExternalState({
      description: "the next batch does its work or waits on the first",
      timeoutMs: API_TEST_WAIT_TIMEOUT_MS,
      read: async () => {
        if (nextBatchReady || (await isBlockingAny(observer.sql, pid))) {
          return true;
        }
        if (nextBatchEnd !== null) {
          throw failOrder(nextBatchEnd);
        }
        return false;
      },
    });
  };

  const transact: DriverRlsDatabase["transaction"] = async (run) => {
    let wasFirstBatch = false;
    const committed = db.transaction(async (tx) => {
      const answer = await run(tx);
      const written = await writtenBy(tx);
      if (!written.findings && !written.failure) {
        return { answer, isFirstBatch: false };
      }
      batches += 1;
      const isFirstBatch = batches === 1;
      wasFirstBatch = isFirstBatch;
      nextBatchReady = !isFirstBatch;
      // A batch of the table may fail the run itself. The inspector fails it
      // only after its batches, so one that failed first had none.
      if (
        isFirstBatch &&
        !written.findings &&
        executor === DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER
      ) {
        failedFirst = true;
      } else if (isFirstBatch && order.type === "overlap" && failure === null) {
        isFirstBatchIn = true;
        await holdForNextBatch(tx);
      }
      return { answer, isFirstBatch };
    });
    committed.catch((error: unknown) => {
      if (wasFirstBatch) {
        failOrder(
          `The first batch (${order.first}) was not committed: ${howItFailed(error)}`,
        );
      }
    });
    const { answer, isFirstBatch } = await committed;
    await observe();
    if (isFirstBatch && order.type === "apart") {
      // The executor may handle an error thrown here as its own, so one stays
      // with `afterFirstBatch` for the caller and the review goes on.
      afterFirstBatch = order.afterFirstBatch(runId);
      await Promise.allSettled([afterFirstBatch]);
      isFirstBatchIn = true;
    }
    return answer;
  };

  const database = markRlsDatabase({
    transaction: async <TResult>(
      run: (tx: DriverTransaction) => Promise<TResult>,
    ): Promise<TResult> => {
      if (order.type === "overlap") {
        return await transact(run);
      }
      const turn = queue.then(async () => await transact(run));
      // swallow-ok: the caller awaits `turn` itself; the queue only needs its end
      queue = turn.then(
        () => undefined,
        () => undefined,
      );
      return await turn;
    },
  });
  return {
    database: applicationRoleDatabase(database),
    seen,
    batchEnded,
    firstBatchIsIn: async () => {
      isAwaited = true;
      await waitForExternalState({
        description: `the first batch (${order.first}) is in`,
        timeoutMs: API_TEST_WAIT_TIMEOUT_MS,
        read: () => {
          if (failedFirst) {
            throw failOrder(
              `The first batch (${order.first}) never came: the review failed before it`,
            );
          }
          if (failure !== null) {
            throw failure;
          }
          return isFirstBatchIn;
        },
        onTimeout: () => {
          throw failOrder(
            `The first batch (${order.first}) was not in after ${API_TEST_WAIT_TIMEOUT_MS} ms: ${batches === 0 ? "it neither wrote nor failed" : "it wrote, but what follows it has not ended"}; last seen ${JSON.stringify(seen.at(-1) ?? "nothing")}`,
          );
        },
      });
    },
    /** Carries the review out. Fails if a batch waited for one that never
     *  came, whatever the executor made of that, and as what happened after
     *  the first batch did. */
    carryOut: async (review: () => Promise<void>): Promise<void> => {
      const carriedOut = await Result.tryPromise({
        try: review,
        catch: (cause) => cause,
      });
      if (isAwaited && (batches === 0 || failedFirst)) {
        failOrder(
          `The first batch (${order.first}) never came: the review ${failedFirst ? "failed" : "ended"} before it`,
        );
      }
      if (failure !== null) {
        throw failure;
      }
      await afterFirstBatch;
      if (Result.isError(carriedOut)) {
        throw carriedOut.error;
      }
    },
  };
};

// ── The world ─────────────────────────────────────────

type Reviewed = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fileFieldId: SafeId<"field">;
};

const reviewed = (): Reviewed => ({
  workspaceId: createSafeId<"workspace">(),
  entityId: createSafeId<"entity">(),
  entityVersionId: createSafeId<"entityVersion">(),
  fileFieldId: createSafeId<"field">(),
});

const SEEDED_AT = new Date("2026-01-05T08:00:00Z");

type SeedMatterOptions = {
  db: GatedTestDb;
  organizationId: SafeId<"organization">;
  clientId: SafeId<"contact">;
  memberIds: readonly SafeId<"user">[];
  document: Reviewed;
  matterName: string;
  documentName: string;
  sha256Hex: string;
};

/** One matter holding one DOCX document. */
const seedMatter = async ({
  db,
  organizationId,
  clientId,
  memberIds,
  document,
  matterName,
  documentName,
  sha256Hex,
}: SeedMatterOptions): Promise<void> => {
  const { workspaceId, entityId, entityVersionId, fileFieldId } = document;
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    clientId,
    name: matterName,
    reference: workspaceId,
    status: "active",
  });
  await db
    .insert(workspaceMembers)
    .values(memberIds.map((userId) => ({ workspaceId, userId })));
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: documentName,
  });
  await db
    .insert(entityVersions)
    .values({ id: entityVersionId, workspaceId, entityId });
  await db
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  const filePropertyId = createSafeId<"property">();
  await db.insert(properties).values({
    id: filePropertyId,
    workspaceId,
    name: "File",
    system: true,
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
  await db.insert(fields).values({
    id: fileFieldId,
    workspaceId,
    propertyId: filePropertyId,
    entityVersionId,
    content: {
      version: 1,
      type: "file",
      id: Bun.randomUUIDv7(),
      fileName: `${documentName}.docx`,
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: 24_576,
      encrypted: false,
      sha256Hex,
      pdfFileId: null,
    },
  });
};

type StartWorkflowArgs = Parameters<typeof startWorkflow>[0];

type StartReviewOptions = {
  executor: DocumentReviewRunExecutor;
  script: ReviewScript;
  order: BatchOrder;
};

type StartedReview =
  | { type: "refused" }
  | {
      type: "ended";
      runId: SafeId<"documentReviewRun">;
      /** The run after each of its commits, in commit order. */
      seen: readonly Progress[];
    };

type Decision = {
  runId: SafeId<"documentReviewRun">;
  position: ReviewPosition;
  decision: DocumentReviewDecision;
  flags: DocumentReviewFindingFlag[];
};

const startedRunSchema = v.object({ runId: v.string() });

/** The review under way, which the scripted model answers for. */
type RunningReview = {
  script: ReviewScript;
  referencePositionId: string;
  referenceFieldId: SafeId<"field">;
  /** The position whose batch every other comparison waits for. */
  firstBatch: { position: ReviewPosition; isIn: () => Promise<void> } | null;
  batchEnded: (batch: EndedBatch) => void;
};

/** Parts of what the histories seeded could not be removed. */
class ReviewDeskError extends TaggedError("ReviewDeskError")<{
  message: string;
  cause: readonly unknown[];
}> {}

type SeededHistory = {
  organizationId: SafeId<"organization">;
  userIds: readonly SafeId<"user">[];
};

type ReviewDesk = {
  db: GatedTestDb;
  observer: TestClient;
  /** What the histories seeded, to be removed at the end. */
  seeded: SeededHistory[];
  runState: ReturnType<typeof heldRunStates>["store"];
  review: { running: RunningReview | null };
};

export type ReviewWorld = Awaited<ReturnType<typeof openReviewWorld>>;

/** The positions a table batch compares with the rules; none for any other. */
const verdictPositions = (batch: unknown): RulePosition[] => {
  const planned = JSON.stringify(batch);
  return planned.includes('"playbook-verdict"')
    ? RULE_POSITIONS.filter((position) =>
        planned.includes(RULE_TEXTS[position].ideal),
      )
    : [];
};

/** Puts the scripted model and the held run state in place of the real ones. */
const installScriptedModel = ({
  review,
  runState,
}: Pick<ReviewDesk, "review" | "runState">): { mockRestore: () => void }[] => {
  const running = () =>
    review.running ?? panic("The model was called outside a review");
  const prepareFiles: typeof fileBatch.fetchAndPrepareFiles = async (
    files,
    ...rest
  ) => await prepareDocuments(running().referenceFieldId)(files, ...rest);
  const generateAnswers: typeof extraction.generateWorkflowData = async (
    options,
  ) => await answerQuestions(running().script)(options);
  const timeLimits: TimeLimits = new WeakMap();
  const { computeVerdictBatch } = verdictEngine;
  const { drainFanOut } = concurrency;
  const { writeReviewFindingBatch } = findingWrite;

  return [
    spyOn(rootRunStateStore, "getRootWorkflowRunStateStore").mockReturnValue(
      runState,
    ),
    spyOn(aiConfigLoader, "loadOrgAISettings").mockImplementation(
      async () =>
        await Promise.resolve(
          Result.ok({
            orgAIConfig: extractionOrgSettings.orgAIConfig,
            promptCachingEnabled: false,
            managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
          }),
        ),
    ),
    spyOn(waitingStarts, "runWaitingStarts").mockImplementation(
      async () => await Promise.resolve(),
    ),
    spyOn(fileBatch, "fetchAndPrepareFiles").mockImplementation(prepareFiles),
    spyOn(extraction, "generateWorkflowData").mockImplementation(
      generateAnswers,
    ),
    spyOn(batchGenerator, "getBatchGenerator").mockReturnValue(
      async (options) =>
        await fileBatch.generateBatch(options, {
          fetchInputFieldsForBatch,
          readDocumentTypeColumn,
          fetchAndPrepareFiles: prepareFiles,
          generateWorkflowData: generateAnswers,
        }),
    ),
    // The table's batches: each is one operation of a level, however it ends.
    spyOn(concurrency, "drainFanOut").mockImplementation(
      async (fanOut) =>
        await drainFanOut({
          ...fanOut,
          operation: async (batch, signal) => {
            const positions = verdictPositions(batch);
            const outcome = await Result.tryPromise({
              try: async () => await fanOut.operation(batch, signal),
              catch: (cause) => cause,
            });
            if (positions.length > 0) {
              review.running?.batchEnded({
                positions,
                how: Result.isError(outcome)
                  ? howItFailed(outcome.error)
                  : "its job returned",
              });
            }
            if (Result.isError(outcome)) {
              throw outcome.error;
            }
            return outcome.value;
          },
        }),
    ),
    // The inspector's: each ends in one write, or fails the review.
    spyOn(findingWrite, "writeReviewFindingBatch").mockImplementation(
      async (args) => {
        const written = await Result.tryPromise({
          try: async () => await writeReviewFindingBatch(args),
          catch: (cause) => cause,
        });
        const isInspector =
          args.executor === DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER;
        if (Result.isError(written)) {
          if (isInspector) {
            running().batchEnded({ how: howItFailed(written.error) });
          }
          throw written.error;
        }
        if (isInspector && args.rows.length === 0) {
          running().batchEnded({ how: "it had no finding to write" });
        }
        return written.value;
      },
    ),
    // Each batch keeps the limits the table gives it, and gets one more that
    // the script ends, so that no clock decides which comparison runs out.
    spyOn(verdictEngine, "computeVerdictBatch").mockImplementation(
      async (args) => {
        const timeLimit = new AbortController();
        const abortSignal = AbortSignal.any([
          args.abortSignal,
          timeLimit.signal,
        ]);
        timeLimits.set(abortSignal, timeLimit);
        return await computeVerdictBatch({ ...args, abortSignal });
      },
    ),
    spyOn(modelTransport, "generateTanStackObjectForTask").mockImplementation(
      asTestRaw<typeof modelTransport.generateTanStackObjectForTask>(
        async (request: ModelRequest) => {
          const { firstBatch, referencePositionId, script } = running();
          if (
            firstBatch !== null &&
            !comparedPositions(request).includes(firstBatch.position)
          ) {
            await firstBatch.isIn();
          }
          return v.parse(
            request.outputSchema,
            compareWithStandard(
              script,
              referencePositionId,
              timeLimits,
              request,
            ),
          );
        },
      ),
    ),
    // The start only queues; the review runs when the test runs it.
    spyOn(reviewQueue, "enqueueDocumentReviewRun").mockImplementation(
      committedEnqueue(
        "enqueueDocumentReviewRun",
        async () => await Promise.resolve(),
      ),
    ),
  ];
};

/**
 * The connections and the scripted model that histories share, for as long as
 * `run` takes. `openWorld` seeds an organization, its people, matters and
 * playbook for one history, so none finds anything an earlier one left.
 */
export const withReviewDesk = async (
  openClient: GatedTestClientScope["openClient"],
  run: (openWorld: () => Promise<ReviewWorld>) => Promise<void>,
): Promise<void> => {
  // The connections two overlapping batches and a handler hold at once.
  const { db } = openClient({
    max: 4,
    connection: { statement_timeout: 10_000 },
  });
  const desk: ReviewDesk = {
    db,
    observer: openClient(),
    seeded: [],
    runState: heldRunStates().store,
    review: { running: null },
  };
  const spies: { mockRestore: () => void }[] = [];

  const lived = await Result.tryPromise({
    try: async () => {
      spies.push(...installScriptedModel(desk));
      await run(async () => await openReviewWorld(desk));
    },
    catch: (cause) => cause,
  });
  for (const spy of spies) {
    spy.mockRestore();
  }
  const failures: unknown[] = [];
  for (const history of desk.seeded) {
    failures.push(...(await removeHistory(db, history)));
  }
  const removal = `The removal failed: ${failures.map(howItFailed).join("; ")}`;
  if (Result.isError(lived)) {
    // The test's own error stays the one thrown, with its stack and diff.
    if (failures.length > 0 && lived.error instanceof Error) {
      lived.error.message += `\n${removal}`;
    }
    throw lived.error;
  }
  if (failures.length > 0) {
    throw new ReviewDeskError({ message: removal, cause: failures });
  }
};

/** Removes what one history seeded, each part whether or not another could be;
 *  answers every failure. */
const removeHistory = async (
  db: GatedTestDb,
  { organizationId, userIds }: SeededHistory,
): Promise<unknown[]> => {
  const removals = [
    // A column another one reads from cannot be removed before it.
    async () =>
      await db
        .delete(propertyDependencies)
        .where(
          inArray(
            propertyDependencies.workspaceId,
            db
              .select({ id: workspaces.id })
              .from(workspaces)
              .where(eq(workspaces.organizationId, organizationId)),
          ),
        ),
    async () => await deleteOrganizationsForTest(db, [organizationId]),
    ...userIds.map(
      (userId) => async () => await db.delete(user).where(eq(user.id, userId)),
    ),
  ];
  const failures: unknown[] = [];
  for (const remove of removals) {
    const removed = await Result.tryPromise({
      try: async () => {
        await remove();
      },
      catch: (cause) => cause,
    });
    if (Result.isError(removed)) {
      failures.push(removed.error);
    }
  }
  return failures;
};

const openReviewWorld = async ({
  db,
  observer: observerClient,
  seeded,
  runState,
  review,
}: ReviewDesk) => {
  const { db: observer } = observerClient;
  const organizationId = mintAuthProviderId<"organization">();
  const clientId = createSafeId<"contact">();
  const reviewerId = mintAuthProviderId<"user">();
  const colleagueId = mintAuthProviderId<"user">();
  seeded.push({ organizationId, userIds: [reviewerId, colleagueId] });
  const target = reviewed();
  const reference = reviewed();
  const playbookId = createSafeId<"playbookDefinition">();
  const sourceIds = {
    notice: Bun.randomUUIDv7(),
    liability: Bun.randomUUIDv7(),
    payment: Bun.randomUUIDv7(),
  } as const satisfies Record<ReviewPosition, string>;
  const wordings: Record<ReviewPosition, RuleWording> = {
    notice: "first",
    liability: "first",
    payment: "first",
  };

  await db.insert(user).values([
    {
      id: reviewerId,
      name: "Marta Havlíková",
      email: `${reviewerId}@reviewers.test`,
    },
    {
      id: colleagueId,
      name: "Jonas Brandt",
      email: `${colleagueId}@reviewers.test`,
    },
  ]);
  await db.insert(organization).values({
    id: organizationId,
    name: "Commercial contracts team",
    slug: organizationId,
    createdAt: SEEDED_AT,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(member).values(
    [reviewerId, colleagueId].map((userId) => ({
      id: Bun.randomUUIDv7(),
      organizationId,
      userId,
      role: "member",
      createdAt: SEEDED_AT,
    })),
  );
  await insertOwnerContacts(asTestRaw(db), [
    {
      id: clientId,
      organizationId,
      type: "person",
      displayName: "Ingrid Solberg",
    },
  ]);
  await seedMatter({
    db,
    organizationId,
    clientId,
    memberIds: [reviewerId, colleagueId],
    document: target,
    matterName: "Cold storage supply",
    documentName: "Cold storage supply agreement",
    sha256Hex: "a".repeat(64),
  });
  await seedMatter({
    db,
    organizationId,
    clientId,
    memberIds: [reviewerId],
    document: reference,
    matterName: REFERENCE_WORDS.matter,
    documentName: REFERENCE_WORDS.document,
    sha256Hex: "b".repeat(64),
  });

  const database = applicationRoleDatabase(markRlsDatabase(db));
  /** A person's request in the reviewed matter: what they may open decides
   *  what it reaches as each transaction runs. */
  const requestScope = (userId: SafeId<"user">) => ({
    organizationId,
    userId,
    workspaceScope: {
      type: WORKSPACE_ACCESS_MODE.membership,
      serverValidatedWorkspaceIds: [] as const,
    },
  });
  const reviewerSafeDb = createRootSafeDb(requestScope(reviewerId), database);
  const reviewerScopedDb = createRootScopedDb(
    requestScope(reviewerId),
    database,
  );

  const paymentPosition =
    (
      await reviewerScopedDb(
        async (tx) =>
          await pinProposedPositions(tx, {
            organizationId,
            positions: [
              {
                mode: "graded",
                sourceId: sourceIds.payment,
                issue: "Payment period",
                severity: "medium",
                standard: {
                  source: "reference",
                  termKind: "language",
                  passages: [
                    {
                      workspaceId: reference.workspaceId,
                      entityId: reference.entityId,
                      fileFieldId: reference.fileFieldId,
                      entityVersionId: reference.entityVersionId,
                      blockId: REFERENCE_BLOCK.id,
                      text: REFERENCE_BLOCK.text,
                    },
                  ],
                },
                ask: {
                  mode: "manual",
                  question: PAYMENT_QUESTION,
                  content: { version: 1, type: "text" },
                },
                enabled: true,
              },
            ],
          }),
      )
    ).at(0) ?? panic("The reference position was not pinned");

  const ruleIds = {
    notice: { rule: Bun.randomUUIDv7(), fallback: Bun.randomUUIDv7() },
    liability: { rule: Bun.randomUUIDv7(), fallback: Bun.randomUUIDv7() },
  } as const satisfies Record<RulePosition, Record<string, string>>;
  const playbookPositions = (worded = wordings): Position[] => [
    ...RULE_POSITIONS.map((position): Position => {
      const { ideal, question, rules } = RULE_TEXTS[position];
      return {
        mode: "graded",
        sourceId: sourceIds[position],
        issue: question,
        severity: "high",
        standard: {
          source: "tiers",
          tiers: {
            acceptable: {
              rules: [
                { id: ruleIds[position].rule, text: rules[worded[position]] },
              ],
              ideal: { source: "inline", text: ideal },
            },
            fallback: {
              entries: [
                {
                  id: ruleIds[position].fallback,
                  text: "The parties settle this in a side letter.",
                },
              ],
            },
            notAcceptable: { rules: [] },
          },
        },
        ask: {
          mode: "manual",
          question,
          content: { version: 1, type: "text" },
        },
        enabled: true,
      };
    }),
    { ...paymentPosition, guidance: PAYMENT_GUIDANCE[worded.payment] },
  ];

  await db.insert(playbookDefinitions).values({
    id: playbookId,
    organizationId,
    name: "Supply agreements",
    positions: { version: 3, items: playbookPositions() },
  });

  const extractionRuns = createExtractionRunStore(
    asTestRaw<ExtractionRunDb>(db),
  );

  const openMatters = async () =>
    (
      await observer
        .select({ id: workspaceMembers.workspaceId })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.userId, reviewerId))
    ).map(({ id }) => ({ id, status: "active" as const }));

  /** The request context of the reviewer in the reviewed matter. */
  const request = (overrides: Record<string, unknown>) => ({
    workspaceId: target.workspaceId,
    memberRole: sessionMemberRole("member"),
    user: { id: reviewerId },
    session: { activeOrganizationId: organizationId },
    orgAIConfig: extractionOrgSettings.orgAIConfig,
    getActiveWorkspaceIds: async () =>
      (await openMatters()).map(({ id }) => id),
    getAccessibleWorkspaces: openMatters,
    getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
      (await openMatters()).find(({ id }) => id === workspaceId) ?? null,
    safeDb: reviewerSafeDb,
    scopedDb: reviewerScopedDb,
    audit: () => undefined,
    ...overrides,
  });

  /** Asks for a review from the document's inspector. */
  const askFromInspector = async () => {
    const answer = await createReview.handler(
      createTestHandlerContext<Parameters<typeof createReview.handler>[0]>(
        request({
          params: { workspaceId: target.workspaceId },
          body: v.parse(createDocumentReviewRunBodySchema, {
            target: {
              entityId: target.entityId,
              fileFieldId: target.fileFieldId,
            },
            playbookId,
            positions: playbookPositions(),
            references: [
              {
                workspaceId: reference.workspaceId,
                entityId: reference.entityId,
                fileFieldId: reference.fileFieldId,
              },
            ],
            perspective: { type: "neutral" },
            skipped: [],
          }),
        }),
      ),
    );
    const started = v.safeParse(startedRunSchema, answer);
    return started.success
      ? brandPersistedDocumentReviewRunId(started.output.runId)
      : null;
  };

  const reviewFromInspector = async (
    running: RunningReview,
    order: BatchOrder,
  ): Promise<StartedReview> => {
    const runId = await askFromInspector();
    if (runId === null) {
      return { type: "refused" };
    }
    const comparesRules = RULE_POSITIONS.some((position) =>
      isComparedByModel(running.script, position),
    );
    const ordered = orderedDatabase({
      db,
      observer: observerClient,
      runId,
      executor: DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER,
      // The rules are one batch and the reference another. Without a rule to
      // compare there is a single batch, and nothing to overlap with.
      order:
        order.type === "overlap" && !comparesRules
          ? {
              type: "apart",
              first: order.first,
              afterFirstBatch: async () => await Promise.resolve(),
            }
          : order,
    });
    running.batchEnded = ordered.batchEnded;
    // What no model compares is written once the comparisons are in, so none
    // of them can wait for it.
    running.firstBatch = isComparedByModel(running.script, order.first)
      ? { position: order.first, isIn: ordered.firstBatchIsIn }
      : null;
    await ordered.carryOut(async () => {
      await reviewQueue.processDocumentReviewRun(
        createRootRunActor(
          {
            organizationId,
            workspaceId: target.workspaceId,
            userId: reviewerId,
            runId,
          },
          brandPersistedDocumentReviewRunId,
          ordered.database,
        ),
        testModelAdmission(organizationId),
      );
    });
    return { type: "ended", runId, seen: ordered.seen };
  };

  /** Runs the playbook over the matter from its table. */
  const reviewFromTable = async (
    running: RunningReview,
    order: BatchOrder,
  ): Promise<StartedReview> => {
    const jobs: QueuedWorkflowJob[] = [];
    const runPlaybook = createRunPlaybook({
      authorizeExtractionStart,
      loadLatestApprovedVersion,
      openPlaybookRun,
      startWorkflow: async (args) =>
        await startWorkflow({
          ...args,
          runStateStore: runState,
          extractionRunStore: extractionRuns,
          kickoff: async ({ run }) =>
            await run(new AbortController().signal, async () => undefined),
          queue: asTestRaw<NonNullable<StartWorkflowArgs["queue"]>>({
            addBulk: async (queued: QueuedWorkflowJob[]) => {
              await Promise.resolve();
              jobs.push(...queued);
              return [];
            },
            remove: async () => await Promise.resolve(1),
          }),
        }),
    });
    await runPlaybook.handler(
      createTestHandlerContext<Parameters<typeof runPlaybook.handler>[0]>(
        request({
          params: { workspaceId: target.workspaceId, playbookId },
          body: { projection: PLAYBOOK_RUN_PROJECTION.COLUMNS },
        }),
      ),
    );
    const { data } = jobs.at(0) ?? panic("The table queued no document");
    const run =
      (
        await observer
          .select({ id: documentReviewRuns.id })
          .from(documentReviewRuns)
          .where(
            and(
              eq(documentReviewRuns.entityId, target.entityId),
              eq(
                documentReviewRuns.executor,
                DOCUMENT_REVIEW_RUN_EXECUTOR.TABLE,
              ),
              eq(documentReviewRuns.status, "running"),
            ),
          )
          .orderBy(desc(documentReviewRuns.createdAt))
      ).at(0) ?? panic("The table opened no review");
    const ordered = orderedDatabase({
      db,
      observer: observerClient,
      runId: run.id,
      executor: DOCUMENT_REVIEW_RUN_EXECUTOR.TABLE,
      order,
    });
    running.batchEnded = ordered.batchEnded;
    running.firstBatch = {
      position: order.first,
      isIn: ordered.firstBatchIsIn,
    };
    await ordered.carryOut(async () => {
      await processWorkflowEntityRun({
        actor: createRootRunActor(
          {
            organizationId,
            workspaceId: target.workspaceId,
            userId: reviewerId,
            runId: data.requestId,
          },
          brandPersistedExtractionRunId,
          ordered.database,
        ),
        admission: testModelAdmission(organizationId),
        data,
        signal: new AbortController().signal,
        extractionRuns,
      });
    });
    return { type: "ended", runId: run.id, seen: ordered.seen };
  };

  /** Everything a run left behind, as stored. */
  const readRun = async (runId: SafeId<"documentReviewRun">) => {
    const run =
      (
        await observer
          .select({
            status: documentReviewRuns.status,
            errorCode: documentReviewRuns.errorCode,
            total: documentReviewRuns.total,
            completed: documentReviewRuns.completed,
            fixesWithheld: documentReviewRuns.fixesWithheld,
          })
          .from(documentReviewRuns)
          .where(eq(documentReviewRuns.id, runId))
      ).at(0) ?? panic("The run is gone");
    const rows = await observer
      .select({
        id: documentReviewFindings.id,
        positionId: documentReviewFindings.positionId,
        outcome: documentReviewFindings.outcome,
        payload: documentReviewFindings.payload,
        decision: documentReviewFindings.decision,
        flags: documentReviewFindings.flags,
        suggestedFrom: docxSuggestions.sourceDataWorkspaceIds,
      })
      .from(documentReviewFindings)
      .leftJoin(
        docxSuggestions,
        eq(docxSuggestions.originReviewFindingId, documentReviewFindings.id),
      )
      .where(eq(documentReviewFindings.runId, runId))
      .orderBy(asc(documentReviewFindings.id));
    const findings = rows.map(({ payload, positionId, ...row }) => ({
      ...row,
      position:
        REVIEW_POSITIONS.find(
          (position) => sourceIds[position] === positionId,
        ) ?? panic("A finding is about no position of the playbook"),
      rationale: payload.finding.rationale,
      extracted: payload.finding.extracted?.text ?? null,
      proposesFix: payload.finding.fix !== null,
    }));
    findings.sort(
      (a, b) =>
        REVIEW_POSITIONS.indexOf(a.position) -
        REVIEW_POSITIONS.indexOf(b.position),
    );
    return { ...run, findings };
  };

  /** The run as its panel shows it to one person. */
  const readAs = async (
    person: "reviewer" | "colleague",
    runId: SafeId<"documentReviewRun">,
  ) => {
    const userId = person === "reviewer" ? reviewerId : colleagueId;
    const detail = await Result.gen(async function* () {
      return Result.ok(
        yield* readDocumentReviewRunDetail({
          safeDb: createRootSafeDb(requestScope(userId), database),
          workspaceId: target.workspaceId,
          organizationId,
          runId,
          userId,
        }),
      );
    });
    return JSON.stringify(detail.unwrap() ?? panic("The run is not readable"));
  };

  return {
    referenceMatterId: reference.workspaceId,

    startReview: async ({
      executor,
      script,
      order,
    }: StartReviewOptions): Promise<StartedReview> => {
      const running: RunningReview = {
        script,
        referencePositionId: sourceIds.payment,
        referenceFieldId: reference.fileFieldId,
        firstBatch: null,
        batchEnded: () => undefined,
      };
      review.running = running;
      try {
        return executor === DOCUMENT_REVIEW_RUN_EXECUTOR.TABLE
          ? await reviewFromTable(running, order)
          : await reviewFromInspector(running, order);
      } finally {
        review.running = null;
      }
    },

    /** Asks for another review; answers whether one was opened. */
    startAgain: async () => (await askFromInspector()) !== null,

    decide: async ({ runId, position, decision, flags }: Decision) => {
      const finding =
        (await readRun(runId)).findings.find(
          (candidate) => candidate.position === position,
        ) ?? panic("There is no finding to decide");
      const answer = await decideFinding.handler(
        createTestHandlerContext<Parameters<typeof decideFinding.handler>[0]>(
          request({
            params: {
              workspaceId: target.workspaceId,
              findingId: finding.id,
            },
            body: { decision, flags },
          }),
        ),
      );
      if ("code" in answer) {
        panic("The decision was refused");
      }
    },

    /** Saves the playbook with one rule reworded; answers whether it was. */
    rewordRule: async (
      position: ReviewPosition,
      wording: RuleWording,
    ): Promise<"saved" | "refused"> => {
      const worded = { ...wordings, [position]: wording };
      const stored =
        (
          await observer
            .select({ updatedAt: playbookDefinitions.updatedAt })
            .from(playbookDefinitions)
            .where(eq(playbookDefinitions.id, playbookId))
        ).at(0) ?? panic("The playbook is gone");
      const answer = await updatePlaybook.handler(
        createTestHandlerContext<Parameters<typeof updatePlaybook.handler>[0]>(
          request({
            params: { playbookId },
            body: {
              name: "Supply agreements",
              positions: { version: 3, items: playbookPositions(worded) },
              expectedUpdatedAt: stored.updatedAt.toISOString(),
            },
          }),
        ),
      );
      if ("code" in answer) {
        return "refused";
      }
      wordings[position] = wording;
      return "saved";
    },

    /** Adds the reviewer to the matter of the reference, or removes them. */
    setReferenceAccess: async (access: "open" | "closed") => {
      if (access === "open") {
        await db
          .insert(workspaceMembers)
          .values({ workspaceId: reference.workspaceId, userId: reviewerId })
          .onConflictDoNothing();
        return;
      }
      await db
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, reference.workspaceId),
            eq(workspaceMembers.userId, reviewerId),
          ),
        );
    },

    readRun,
    readAs,
  };
};
