import { panic, Result } from "better-result";
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db";
import { toSafeId } from "@/api/lib/branded-types";
import { NEUTRAL_PERSPECTIVE } from "@/api/lib/document-review/contract";
import {
  type gradeReferencePositions,
  insufficientEvidenceGrading,
  REFERENCE_GRADE_BATCH_SIZE,
  type ReferenceGrading,
  type ReferenceStandardPosition,
} from "@/api/lib/document-review/reference-grade";
import type { AskOutcome } from "@/api/lib/document-review/review-extract";
import { buildFindings } from "@/api/lib/document-review/review-grade";
import { WorkflowIntegrationError } from "@/api/lib/errors/tagged-errors";
import * as modelTransport from "@/api/lib/tanstack-ai-generate";
import type { PreparedDocxFile } from "@/api/lib/workflow/generate-batch";
import type {
  DeterministicCheck,
  Position,
} from "@/api/lib/workflow/playbook-positions";
import { isTierStandard } from "@/api/lib/workflow/position-runtime";
import { resolveTiers } from "@/api/lib/workflow/resolve-standards";
import {
  CUT_DOCUMENT_RATIONALE,
  gradeTierMatches,
  TIER_MATCH_BATCH_SIZE,
  tierMatchBatchSchema,
} from "@/api/lib/workflow/verdict-engine";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";

let modelCallCount = 0;
let abortAfterFirstCall: AbortController | null = null;
let returnVerdicts = true;
const gradeTierMatchesMock = mock(
  async ({ items }: Parameters<typeof gradeTierMatches>[0]) => {
    modelCallCount += 1;
    if (modelCallCount === 1) {
      abortAfterFirstCall?.abort();
    }
    const verdicts = returnVerdicts
      ? new Map(
          items.map(({ key }) => [
            key,
            {
              tier: "deviation" as const,
              rationale: "The extracted value differs from the standard.",
            },
          ]),
        )
      : new Map();
    return await Promise.resolve(Result.ok(verdicts));
  },
);

/** One call the reference grader made, still unresolved: the test decides
 *  when (and in what order) it lands. */
type ReferenceGradeCall = {
  positions: Parameters<typeof gradeReferencePositions>[0]["positions"];
  resolve: (value: Awaited<ReturnType<typeof gradeReferencePositions>>) => void;
};

let referenceGradeCalls: ReferenceGradeCall[] = [];
const gradeReferencePositionsMock = mock(
  async ({ positions }: Parameters<typeof gradeReferencePositions>[0]) =>
    await new Promise<Awaited<ReturnType<typeof gradeReferencePositions>>>(
      (resolve) => {
        referenceGradeCalls.push({ positions, resolve });
      },
    ),
);

const ORGANIZATION_ID = toSafeId<"organization">(
  "11111111-1111-4111-8111-111111111111",
);
const WORKSPACE_ID = toSafeId<"workspace">(
  "22222222-2222-4222-8222-222222222222",
);
const ENTITY_VERSION_ID = toSafeId<"entityVersion">(
  "33333333-3333-4333-8333-333333333333",
);
const FILE_FIELD_ID = toSafeId<"field">("44444444-4444-4444-8444-444444444444");

const sourceId = (index: number): string =>
  `55555555-5555-4555-8555-${String(index).padStart(12, "0")}`;

const position = (index: number): Position => ({
  mode: "graded",
  sourceId: sourceId(index),
  issue: `Position ${index}`,
  severity: "high",
  standard: {
    source: "tiers",
    tiers: {
      acceptable: {
        rules: [],
        ideal: { source: "inline", text: "Thirty days' written notice." },
      },
      fallback: { entries: [] },
      notAcceptable: { rules: [] },
    },
  },
  ask: {
    mode: "manual",
    question: "What is the notice period?",
    content: { version: 1, type: "text" },
  },
  enabled: true,
});

/** The words behind every passage `referencePosition` mints, keyed by id: the
 *  position itself carries only the id now, so `buildFindings` needs this
 *  handed alongside it as `passageTextById`. */
const referencePassageTextById = new Map<string, string>();

const referencePassageId = (index: number): string =>
  `ref-passage-${String(index)}`;

const referencePosition = (index: number): Position => {
  const passageId = referencePassageId(index);
  referencePassageTextById.set(passageId, `Standard clause ${String(index)}.`);
  return {
    mode: "graded",
    sourceId: sourceId(index),
    issue: `Reference position ${index}`,
    severity: "high",
    standard: {
      source: "reference",
      termKind: "language",
      passages: [
        {
          id: passageId,
          workspaceId: WORKSPACE_ID,
          entityId: toSafeId<"entity">("77777777-7777-4777-8777-777777777777"),
          fileFieldId: FILE_FIELD_ID,
          entityVersionId: ENTITY_VERSION_ID,
          blockId: `ref-block-${index}`,
        },
      ],
    },
    ask: { mode: "auto" },
    enabled: true,
  };
};

const extraction = (): AskOutcome => ({
  type: "answered",
  content: { version: 1, type: "text", value: "Ten days" },
  citations: [
    {
      kind: "docx-folio",
      fileFieldId: FILE_FIELD_ID,
      blockId: "paragraph-1",
      text: "Ten days' written notice.",
      blockContentHash: "a".repeat(32),
      statement: "Ten days' written notice.",
    },
  ],
});

// Even tests running the real grader stop at the model transport.
const unreachableSafeDb: SafeDb = () =>
  panic("review grading metered a call the test did not expect");

const target: PreparedDocxFile = {
  kind: "docx",
  fileFieldId: FILE_FIELD_ID,
  fileId: "file-1",
  blocks: [
    {
      kind: "paragraph",
      statedNumbering: { kind: "inherit" },
      id: "paragraph-1",
      text: "Ten days' written notice.",
    },
  ],
  paragraphHashes: new Map([["paragraph-1", "a".repeat(32)]]),
  simplifiedName: "F0",
};

/** What a caller was handed, batch by batch, while the pass was still
 *  running: the run worker commits exactly this, so progress is durable
 *  before the last model call returns. */
let gradedBatches: string[][] = [];

const buildArgs = (
  positions: readonly Position[],
  abortSignal: AbortSignal,
) => ({
  positions,
  onGraded: async (findings: readonly { positionId: string }[]) => {
    gradedBatches.push(findings.map(({ positionId }) => positionId));
    await Promise.resolve();
  },
  askOutcomes: new Map(positions.map(({ sourceId: id }) => [id, extraction()])),
  tiersBySourceId: new Map(
    positions
      .filter(isTierStandard)
      .map((item) => [item.sourceId, resolveTiers(item, new Map())]),
  ),
  abortSignal,
  admission: testModelAdmission(ORGANIZATION_ID),
  organizationId: ORGANIZATION_ID,
  workspaceId: WORKSPACE_ID,
  entityVersionId: ENTITY_VERSION_ID,
  orgAIConfig: null,
  managedAIResidency: "eu" as const,
  promptCachingEnabled: false,
  serviceTier: "standard" as const,
  usageMetering: {
    actionType: "doc_review" as const,
    organizationId: ORGANIZATION_ID,
    safeDb: unreachableSafeDb,
    serviceTier: "standard" as const,
    userId: toSafeId<"user">("66666666-6666-4666-8666-666666666666"),
    workspaceId: WORKSPACE_ID,
  },
  target,
  perspective: NEUTRAL_PERSPECTIVE,
  referenceEntityVersionIds: [],
  passageTextById: referencePassageTextById,
  documentRead: "whole" as const,
  gradeTierMatches: gradeTierMatchesMock,
  gradeReferencePositions: gradeReferencePositionsMock,
});

beforeEach(() => {
  gradeReferencePositionsMock.mockClear();
  gradeTierMatchesMock.mockClear();
  modelCallCount = 0;
  abortAfterFirstCall = null;
  returnVerdicts = true;
  gradedBatches = [];
  gradeTierMatchesMock.mockClear();
  referenceGradeCalls = [];
  gradeReferencePositionsMock.mockClear();
});

describe("document review grading", () => {
  test("flags a position with no answer in a cut document, never missing", async () => {
    const answered = position(1);
    const unanswered = position(2);
    const args = buildArgs(
      [answered, unanswered],
      new AbortController().signal,
    );
    args.askOutcomes.set(unanswered.sourceId, { type: "not-stated" });

    const findings = await buildFindings({ ...args, documentRead: "cut" });

    expect(
      findings.find(({ positionId }) => positionId === unanswered.sourceId),
    ).toMatchObject({
      verdict: "deviation",
      rationale: CUT_DOCUMENT_RATIONALE,
    });
    expect(findings.map(({ verdict }) => verdict)).not.toContain("missing");
  });

  test("flags a refused ask for review, in a whole or a cut document", async () => {
    const refused = position(1);
    const args = buildArgs([refused], new AbortController().signal);
    args.askOutcomes.set(refused.sourceId, { type: "refused" });

    for (const documentRead of ["whole", "cut"] as const) {
      const [finding] = await buildFindings({ ...args, documentRead });

      expect(finding).toMatchObject({
        verdict: "deviation",
        rationale:
          "Automated comparison against the standard could not be completed.",
      });
    }
  });

  // Every way a graded position can be decided without a model. A position
  // extraction settled nothing for learned nothing about the document, so
  // whichever check it carries, it must be flagged rather than read as absent.
  const CHECKS = {
    "tier match": undefined,
    "required presence": { kind: "presence", expectation: "required" },
    "restricted presence": { kind: "presence", expectation: "restricted" },
    constraint: {
      kind: "constraint",
      condition: {
        type: "compare",
        left: { type: "property", propertyId: sourceId(1) },
        op: "eq",
        right: { type: "literal", value: "Ten days" },
      },
    },
  } as const satisfies Record<string, DeterministicCheck | undefined>;
  const withCheck = (check: DeterministicCheck | undefined): Position => {
    const graded = position(1);
    return graded.mode === "graded" && check !== undefined
      ? { ...graded, check }
      : graded;
  };

  test.each(Object.entries(CHECKS))(
    "%s: a position extraction settled nothing for is flagged, never missing",
    async (_, check) => {
      const unextracted = withCheck(check);
      const args = buildArgs([unextracted], new AbortController().signal);
      args.askOutcomes.delete(unextracted.sourceId);

      for (const documentRead of ["whole", "cut"] as const) {
        const [finding] = await buildFindings({ ...args, documentRead });

        expect(finding).toMatchObject({
          verdict: "deviation",
          rationale:
            "Automated comparison against the standard could not be completed.",
          fix: null,
        });
      }
      expect(gradeTierMatchesMock).not.toHaveBeenCalled();
    },
  );

  test("a value the model stated is absent in a whole document still grades as missing", async () => {
    const stated = position(1);
    const args = buildArgs([stated], new AbortController().signal);
    args.askOutcomes.set(stated.sourceId, { type: "not-stated" });

    const [finding] = await buildFindings(args);

    expect(finding?.verdict).toBe("missing");
  });

  test("does not propose a fix when model grading produced no verdict", async () => {
    returnVerdicts = false;

    const findings = await buildFindings(
      buildArgs([position(1)], new AbortController().signal),
    );

    expect(findings.at(0)).toMatchObject({
      verdict: "deviation",
      standardSource: "tiers",
      delta: { kind: "language" },
      rationale:
        "Automated comparison against the standard could not be completed.",
      fix: null,
    });
  });

  test("a document review scopes guidance to its position even with shared evidence", async () => {
    const first =
      "Verificare che il contratto preveda la competenza esclusiva del tribunale concordato tra le parti e che la scelta della legge applicabile sia espressamente indicata.";
    const last =
      "Check whether the arbitration exception applies to the parties under the terms of this agreement.";
    const positions = [first, undefined, last].map((guidance, i) => ({
      ...position(i + 1),
      guidance,
    }));
    const model = spyOn(modelTransport, "generateTanStackObjectForTask");
    try {
      const verdicts = positions.map(({ issue }, index) => ({
        item: index + 1,
        tier: "deviation",
        rationale: issue,
      }));
      model.mockResolvedValue(v.parse(tierMatchBatchSchema, { verdicts }));
      const findings = await buildFindings({
        ...buildArgs(positions, new AbortController().signal),
        gradeTierMatches,
      });
      expect(findings.map(({ rationale }) => rationale)).toEqual(
        positions.map(({ issue }) => issue),
      );
      expect(model).toHaveBeenCalledTimes(1);
      const prompt =
        model.mock.calls.at(0)?.at(0)?.prompt ??
        panic("Expected a grading prompt");
      const [, one, two, three] = prompt.split(/Item [0-9]+:/u);
      expect(one).toContain(first);
      expect(one).toContain("Reviewer language: Italian");
      expect(two).not.toContain("Reviewer language: Italian");
      expect(three).toContain("Reviewer language: British English");
      expect(model.mock.calls.at(0)?.at(0)?.system).toContain(
        "ranks, item numbers or passage labels",
      );
      expect(three).toContain(last);
      expect(two).not.toContain("Reviewer guidance");
      expect(prompt.split(first)).toHaveLength(2);
      expect(prompt.split(last)).toHaveLength(2);
    } finally {
      model.mockRestore();
    }
  });

  describe("a clause cited across several paragraphs", () => {
    const EXCLUSION = "Neither party may waive the notice.";
    const PERIOD = "Ten days' written notice.";
    const gradeCiting = async (
      cited: readonly string[],
      deviatingPassage: string | undefined,
    ) => {
      const graded = position(1);
      const args = buildArgs([graded], new AbortController().signal);
      args.askOutcomes.set(graded.sourceId, {
        type: "answered",
        content: { version: 1, type: "text", value: "Ten days" },
        citations: cited.map((text, index) => ({
          kind: "docx-folio",
          fileFieldId: FILE_FIELD_ID,
          blockId: `paragraph-${index + 1}`,
          text,
          blockContentHash: String(index + 1).repeat(32),
          statement: text,
        })),
      });
      const model = spyOn(modelTransport, "generateTanStackObjectForTask");
      try {
        model.mockResolvedValue(
          v.parse(tierMatchBatchSchema, {
            verdicts: [
              {
                item: 1,
                tier: "deviation",
                rationale: "Too short.",
                ...(deviatingPassage === undefined ? {} : { deviatingPassage }),
              },
            ],
          }),
        );
        const [finding] = await buildFindings({ ...args, gradeTierMatches });
        return finding ?? panic("Expected a finding");
      } finally {
        model.mockRestore();
      }
    };

    test("proposes the ideal wording for the paragraph the grader names", async () => {
      expect(await gradeCiting([EXCLUSION, PERIOD], "P2")).toMatchObject({
        verdict: "deviation",
        fix: {
          kind: "replaceBlock",
          blockId: "paragraph-2",
          text: "Thirty days' written notice.",
          blockContentHash: "2".repeat(32),
        },
      });
    });

    test("an empty label names nothing, so one cited paragraph keeps its fix", async () => {
      expect(await gradeCiting([PERIOD], " ")).toMatchObject({
        fix: { kind: "replaceBlock", blockId: "paragraph-1" },
      });
    });

    test.each([
      ["none is named", [EXCLUSION, PERIOD], undefined],
      ["the label is not listed", [EXCLUSION, PERIOD], "P3"],
      ["the only cited paragraph is not the named one", [PERIOD], "P2"],
      ["two paragraphs share the named wording", [PERIOD, PERIOD], "P1"],
    ] as const)(
      "keeps the finding without a fix when %s",
      async (_, cited, named) => {
        expect(await gradeCiting(cited, named)).toMatchObject({
          verdict: "deviation",
          fix: null,
        });
      },
    );
  });

  test("a batch resolves each passage label within its own item", async () => {
    const positions = [position(1), position(2), position(3)];
    const args = buildArgs(positions, new AbortController().signal);
    const cited = [
      ["First lead-in.", "First period."],
      ["Second lead-in.", "Second period."],
      ["Third lead-in.", "Third period."],
    ];
    for (const [item, { sourceId: id }] of positions.entries()) {
      args.askOutcomes.set(id, {
        type: "answered",
        content: { version: 1, type: "text", value: "Ten days" },
        citations: (cited.at(item) ?? []).map((text, index) => ({
          kind: "docx-folio",
          fileFieldId: FILE_FIELD_ID,
          blockId: `item-${item + 1}-${index + 1}`,
          text,
          blockContentHash: "a".repeat(32),
          statement: text,
        })),
      });
    }
    // The first position has nothing to compare against, so the model's
    // numbering starts at the second.
    args.tiersBySourceId.delete(sourceId(1));
    const model = spyOn(modelTransport, "generateTanStackObjectForTask");
    try {
      model.mockResolvedValue(
        v.parse(tierMatchBatchSchema, {
          verdicts: [
            { item: 1, label: "P2" },
            { item: 2, label: "P1" },
          ].map(({ item, label }) => ({
            item,
            tier: "deviation",
            rationale: "Too short.",
            deviatingPassage: label,
          })),
        }),
      );
      const findings = await buildFindings({ ...args, gradeTierMatches });
      expect(findings.map(({ fix }) => fix)).toMatchObject([
        null,
        { kind: "replaceBlock", blockId: "item-2-2" },
        null,
      ]);
    } finally {
      model.mockRestore();
    }
  });

  test("hands the grader the exact wording of the citations the answer verified", async () => {
    await buildFindings(buildArgs([position(1)], new AbortController().signal));

    expect(gradeTierMatchesMock.mock.calls.at(0)?.at(0)?.items).toMatchObject([
      { askValue: "Ten days", passages: ["Ten days' written notice."] },
    ]);
  });

  test("records the cited wording as the text behind a tier-match summary", async () => {
    const findings = await buildFindings(
      buildArgs([position(1)], new AbortController().signal),
    );

    expect(findings.at(0)?.extracted).toEqual({
      value: "Ten days",
      text: "Ten days' written notice.",
    });
  });

  test("stops after cancellation and preserves completed-batch grading", async () => {
    const controller = new AbortController();
    abortAfterFirstCall = controller;
    const positions = Array.from(
      { length: TIER_MATCH_BATCH_SIZE + 1 },
      (_, index) => position(index + 1),
    );

    const findings = await buildFindings(
      buildArgs(positions, controller.signal),
    );

    expect(modelCallCount).toBe(1);
    expect(findings.at(0)).toMatchObject({
      rationale: "The extracted value differs from the standard.",
      fix: {
        kind: "replaceBlock",
        blockId: "paragraph-1",
        text: "Thirty days' written notice.",
        blockContentHash: "a".repeat(32),
      },
    });
    expect(findings.at(-1)).toMatchObject({
      rationale:
        "Automated comparison against the standard could not be completed.",
      fix: null,
    });
  });

  // The reviewer polls `completed/total`. A pass that hands nothing over until
  // its last model call returns leaves that number at zero for the whole run.
  test("hands each batch over as it is graded, not once at the end", async () => {
    const positions = Array.from(
      { length: TIER_MATCH_BATCH_SIZE + 1 },
      (_, index) => position(index + 1),
    );

    const findings = await buildFindings(
      buildArgs(positions, new AbortController().signal),
    );

    expect(modelCallCount).toBe(2);
    expect(gradedBatches).toHaveLength(2);
    expect(gradedBatches.at(0)).toHaveLength(TIER_MATCH_BATCH_SIZE);
    expect(gradedBatches.at(1)).toHaveLength(1);
    // Every position reaches a caller before the pass returns, and the return
    // value is still the whole set in position order.
    expect(gradedBatches.flat()).toEqual(
      positions.map(({ sourceId: id }) => id),
    );
    expect(findings.map(({ positionId }) => positionId)).toEqual(
      positions.map(({ sourceId: id }) => id),
    );
  });

  // Reference-standard batches run with bounded concurrency: several model
  // calls are in flight together, so they do not necessarily land in the
  // order they were launched. `onGraded` still has to fire once per batch as
  // it lands, and the pass's return value still has to read as one ordered
  // set regardless of which model call happened to finish first.
  test("hands reference batches over as each resolves, out of launch order, but keeps the final findings in position order", async () => {
    const positions = Array.from(
      { length: REFERENCE_GRADE_BATCH_SIZE * 2 + 1 },
      (_, index) => referencePosition(index + 1),
    );

    const resultPromise = buildFindings(
      buildArgs(positions, new AbortController().signal),
    );

    // Bounded concurrency (3) means all three batches launch before any of
    // them resolves.
    expect(referenceGradeCalls).toHaveLength(3);

    const gradingFor = (
      call: (typeof referenceGradeCalls)[number],
    ): Awaited<ReturnType<typeof gradeReferencePositions>> =>
      Result.ok(
        new Map(
          call.positions.map((referencedPosition) => [
            referencedPosition.sourceId,
            insufficientEvidenceGrading(referencedPosition),
          ]),
        ),
      );

    // Resolve out of the order the batches were launched in.
    const [first, second, third] = referenceGradeCalls;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("expected three reference-grading batches");
    }
    third.resolve(gradingFor(third));
    first.resolve(gradingFor(first));
    second.resolve(gradingFor(second));

    const findings = await resultPromise;

    const expectedOrder = positions.map(({ sourceId: id }) => id);
    expect(gradedBatches).toHaveLength(3);
    // The hand-off order tracked completion, not launch order.
    expect(gradedBatches.flat()).not.toEqual(expectedOrder);
    expect(gradedBatches.flat().toSorted()).toEqual(
      [...expectedOrder].toSorted(),
    );
    // The final findings are still in the positions' original order.
    expect(findings.map(({ positionId }) => positionId)).toEqual(expectedOrder);
  });
  /** Runs a pass over reference positions, answering every grading call with
   *  `answer` as it is made. */
  const gradeReferences = async (
    positions: readonly Position[],
    answer: (
      call: (typeof referenceGradeCalls)[number],
    ) => Awaited<ReturnType<typeof gradeReferencePositions>>,
    documentRead: "whole" | "cut" = "whole",
  ) => {
    const pass = buildFindings({
      ...buildArgs(positions, new AbortController().signal),
      documentRead,
    });
    for (const call of referenceGradeCalls) {
      call.resolve(answer(call));
    }
    return await pass;
  };

  const gradingWith = (
    reference: ReferenceStandardPosition,
    overrides: Partial<ReferenceGrading>,
  ): ReferenceGrading => ({
    ...insufficientEvidenceGrading(reference),
    ...overrides,
  });

  const FLAGGED_REFERENCE = {
    standardSource: "reference",
    verdict: "deviation",
    rationale:
      "Automated comparison against the standard could not be completed.",
    fix: null,
  } as const;

  test("a reference grading call that fails is flagged, never read as not applicable", async () => {
    const referenced = referencePosition(1);
    const [finding] = await gradeReferences([referenced], () =>
      Result.err(
        new WorkflowIntegrationError({
          message: "Reference position grading failed",
        }),
      ),
    );

    expect(finding).toMatchObject(FLAGGED_REFERENCE);
    expect(finding?.explanation).toBeUndefined();
    // The standard it was to be compared with is still shown.
    expect(finding?.referenceCitations).toEqual([
      {
        fileFieldId: FILE_FIELD_ID,
        passages: [{ id: referencePassageId(1), blockId: "ref-block-1" }],
      },
    ]);
  });

  test("a reference position the model left out is flagged, never read as not applicable", async () => {
    const [finding] = await gradeReferences([referencePosition(1)], () =>
      Result.ok(new Map()),
    );

    expect(finding).toMatchObject(FLAGGED_REFERENCE);
    expect(finding?.explanation).toBeUndefined();
  });

  test("a reference term missing from a document read in part is flagged, from one read whole it is missing", async () => {
    const answerMissing = (call: (typeof referenceGradeCalls)[number]) =>
      Result.ok(
        new Map(
          call.positions.map((reference) => [
            reference.sourceId,
            gradingWith(reference, {
              verdict: "missing",
              explanation: {
                type: "comparison",
                text: "The target has no such clause.",
              },
            }),
          ]),
        ),
      );

    const [cut] = await gradeReferences(
      [referencePosition(1)],
      answerMissing,
      "cut",
    );
    expect(cut).toMatchObject({
      verdict: "deviation",
      rationale: CUT_DOCUMENT_RATIONALE,
      fix: null,
    });

    referenceGradeCalls = [];
    const [whole] = await gradeReferences(
      [referencePosition(1)],
      answerMissing,
      "whole",
    );
    expect(whole).toMatchObject({
      verdict: "missing",
      rationale: "The target has no such clause.",
    });
  });
});
