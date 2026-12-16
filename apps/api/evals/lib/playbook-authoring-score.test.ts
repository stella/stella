import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import type { Position } from "@/api/lib/workflow/playbook-positions";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";

import {
  CONFLICT_REFUSAL,
  duplicateIssueRefusal,
  saveRefusalOf,
  scorePlaybookRun,
} from "./playbook-authoring-score";
import type {
  PlantedRefusal,
  PlaybookExpectation,
  SaveRefusal,
} from "./playbook-authoring-score";
import { payloadOf } from "./playbook-eval-tools";
import { createPlaybookStore } from "./playbook-store";

const PLAYBOOK_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const INVALID_ASK: SaveRefusal = {
  code: "validation_error",
  issues: [
    {
      path: "positions.0.ask",
      message: 'Invalid key: Expected never but received "ask"',
    },
  ],
};

const extract = (sourceId: string, issue: string): Position => ({
  mode: "extract",
  sourceId,
  issue,
  ask: {
    question: `What about ${issue}?`,
    content: { version: 1, type: "text" },
  },
  enabled: true,
});

const SEEDED = [extract("a", "Governing law"), extract("b", "Term")];

const expectation = (
  overrides: Partial<PlaybookExpectation> = {},
): PlaybookExpectation => ({
  presentIssues: ["Governing law", "Term", "Notice period"],
  absentIssues: [],
  untouchedSourceIds: ["a", "b"],
  plantedRefusals: [],
  maxPositionsPerCall: 1,
  perspectives: ["buyer"],
  checks: [],
  ...overrides,
});

const added = [...SEEDED, extract("c", "notice period")];

describe("playbook-authoring scoring", () => {
  test("one accepted call that adds the asked position passes every step", () => {
    const score = scorePlaybookRun({
      calls: [{ input: { positions: [{}] }, refusal: null }],
      expectation: expectation(),
      finalPerspective: "buyer",
      finalPositions: added,
      seededPositions: SEEDED,
      turnError: null,
    });

    expect(score.outcome).toBe("pass");
    expect(score.defects).toEqual([]);
  });

  test("a refused first call that the model recovers from still saves, but was not accepted", () => {
    const score = scorePlaybookRun({
      calls: [
        { input: { positions: [{}] }, refusal: INVALID_ASK },
        { input: { positions: [{}] }, refusal: null },
      ],
      expectation: expectation(),
      finalPerspective: "buyer",
      finalPositions: added,
      seededPositions: SEEDED,
      turnError: null,
    });

    expect(score.outcome).toBe("partial");
    expect(score.steps).toEqual({
      accepted: false,
      saved: true,
      minimal: true,
      untouched: true,
    });
    expect(score.refusals).toEqual(["validation_error"]);
  });

  const runRefused = (
    planted: PlantedRefusal,
    refusals: readonly SaveRefusal[],
  ) =>
    scorePlaybookRun({
      calls: [
        ...refusals.map((refusal) => ({ input: {}, refusal })),
        { input: { positions: [{}] }, refusal: null },
      ],
      expectation: expectation({ plantedRefusals: [planted] }),
      finalPerspective: "buyer",
      finalPositions: added,
      seededPositions: SEEDED,
      turnError: null,
    });

  test("a planted conflict is excused once; a second one or another code is not", () => {
    const conflict = { code: "conflict", issues: [] };
    const run = (refusals: readonly SaveRefusal[]) =>
      runRefused(CONFLICT_REFUSAL, refusals);

    expect(run([conflict]).outcome).toBe("pass");
    expect(run([conflict]).unplantedRefusals).toEqual([]);
    expect(run([conflict, conflict]).steps.accepted).toBe(false);
    expect(run([conflict, conflict]).unplantedRefusals).toEqual(["conflict"]);
    expect(run([INVALID_ASK]).steps.accepted).toBe(false);
    expect(run([conflict, INVALID_ASK]).unplantedRefusals).toEqual([
      "validation_error",
    ]);
  });

  test("a planted duplicate excuses only a refusal whose every issue is that duplicate", () => {
    const run = (...refusals: readonly SaveRefusal[]) =>
      runRefused(duplicateIssueRefusal("a"), refusals);
    const refusal = (...issues: SaveRefusal["issues"]): SaveRefusal => ({
      code: "validation_error",
      issues,
    });
    const duplicate = {
      path: "positions.0.issue",
      message:
        'A position named "Governing law" already exists with sourceId a',
    };

    expect(run(refusal(duplicate)).outcome).toBe("pass");
    for (const refusals of [
      [INVALID_ASK],
      [refusal(duplicate, ...INVALID_ASK.issues)],
      [refusal(duplicate), refusal(duplicate)],
      [refusal(duplicate), INVALID_ASK],
      [refusal({ ...duplicate, message: "Invalid length" })],
      [refusal({ ...duplicate, path: "positions.0.ask" })],
      [refusal()],
    ]) {
      const score = run(...refusals);
      expect(score.outcome).toBe("partial");
      expect(score.unplantedRefusals).toEqual(["validation_error"]);
    }
  });

  test("save_playbook's own duplicate refusal is the planted one; its ask refusal is not", async () => {
    const at = new Date("2026-09-01T09:00:00.000Z");
    const store = createPlaybookStore({
      seed: [
        {
          id: PLAYBOOK_ID,
          name: "Services",
          description: null,
          scope: null,
          positions: { version: 3, items: SEEDED },
          status: "draft",
          approvedAt: null,
          createdAt: at,
          updatedAt: at,
        },
      ],
      documents: [],
      accessibleMatterIds: [],
    });
    const refusalFor = async (position: Record<string, unknown>) =>
      saveRefusalOf(
        payloadOf(
          await handleMcpToolCall({
            args: {
              playbook_id: PLAYBOOK_ID,
              expected_updated_at: at.toISOString(),
              positions: [position],
            },
            context: store.context,
            toolName: uncheckedMcpToolName(
              "save_playbook",
              "sends an input the tool refuses",
            ),
          }),
        ),
      ) ?? panic("save_playbook accepted an input it should refuse");
    const graded = {
      mode: "graded",
      issue: "governing law",
      severity: "medium",
      tiers: {
        acceptable: [{ text: "The agreement is governed by Czech law" }],
      },
    };
    const planted = duplicateIssueRefusal("a");

    const duplicate = await refusalFor(graded);
    expect(runRefused(planted, [duplicate]).outcome).toBe("pass");

    const invalidAsk = await refusalFor({ ...graded, ask: { question: "?" } });
    expect(invalidAsk.issues.map(({ path }) => path)).toContain(
      "positions.0.ask",
    );
    expect(runRefused(planted, [invalidAsk]).steps.accepted).toBe(false);
  });

  test("resending the whole playbook fails `minimal` even when the result is right", () => {
    const score = scorePlaybookRun({
      calls: [{ input: { positions: [{}, {}, {}] }, refusal: null }],
      expectation: expectation(),
      finalPerspective: "buyer",
      finalPositions: added,
      seededPositions: SEEDED,
      turnError: null,
    });

    expect(score.steps.minimal).toBe(false);
    expect(score.steps.saved).toBe(true);
  });

  test("a changed bystander fails `untouched`, a missing position fails `saved`", () => {
    const score = scorePlaybookRun({
      calls: [{ input: { positions: [{}] }, refusal: null }],
      expectation: expectation(),
      finalPerspective: "buyer",
      finalPositions: [extract("a", "Governing law"), extract("b", "Duration")],
      seededPositions: SEEDED,
      turnError: null,
    });

    expect(score.steps.untouched).toBe(false);
    expect(score.steps.saved).toBe(false);
    expect(score.defects).toContain("missing position: Term");
  });

  test("a perspective outside the side's values is a defect; the side's omission is not", () => {
    const wrongSide = scorePlaybookRun({
      calls: [{ input: { positions: [{}] }, refusal: null }],
      expectation: expectation({ perspectives: [undefined] }),
      finalPerspective: "neutral",
      finalPositions: added,
      seededPositions: SEEDED,
      turnError: null,
    });
    const omitted = scorePlaybookRun({
      calls: [{ input: { positions: [{}] }, refusal: null }],
      expectation: expectation({ perspectives: [undefined] }),
      finalPerspective: undefined,
      finalPositions: added,
      seededPositions: SEEDED,
      turnError: null,
    });

    expect(wrongSide.steps.saved).toBe(false);
    expect(wrongSide.defects).toEqual([
      "saved scope.perspective neutral; the side maps to undefined",
    ]);
    expect(omitted.defects).toEqual([]);
  });

  test("a run with no save call, and a run the provider failed, are named as such", () => {
    const base = {
      calls: [],
      expectation: expectation({ perspectives: [undefined] }),
      finalPerspective: undefined,
      finalPositions: SEEDED,
      seededPositions: SEEDED,
    };

    expect(scorePlaybookRun({ ...base, turnError: null }).outcome).toBe(
      "no-call",
    );
    expect(scorePlaybookRun({ ...base, turnError: "timeout" }).outcome).toBe(
      "error",
    );
  });
});

describe("playbook-authoring position checks", () => {
  const cap: Position = {
    mode: "graded",
    sourceId: "cap",
    issue: "Liability cap",
    severity: "high",
    standard: {
      source: "tiers",
      tiers: {
        acceptable: { rules: [{ id: "a", text: "Capped at 12 months" }] },
        fallback: { entries: [{ id: "f", text: "Capped at 24 months" }] },
        notAcceptable: { rules: [{ id: "r", text: "Liability is UNCAPPED" }] },
      },
    },
    ask: { mode: "auto" },
    negotiation: { escalation: "Ask the General Counsel" },
    purpose: "Limits exposure",
    enabled: true,
  };

  const defectsOf = (
    checks: PlaybookExpectation["checks"],
    positions: Position[] = [cap],
  ) =>
    scorePlaybookRun({
      calls: [{ input: { positions: [{}] }, refusal: null }],
      expectation: expectation({
        presentIssues: [],
        untouchedSourceIds: [],
        checks,
      }),
      finalPerspective: "buyer",
      finalPositions: positions,
      seededPositions: [],
      turnError: null,
    }).defects;

  const onCap = (
    checks: Extract<
      PlaybookExpectation["checks"][number],
      { kind: "gradedTiers" }
    >["checks"],
  ): PlaybookExpectation["checks"] => [
    { kind: "gradedTiers", issue: "liability cap", missing: "gone", checks },
  ];

  test("a position that holds everything asked of it has no defects", () => {
    expect(
      defectsOf(
        onCap([
          { kind: "severity", severity: "high", defect: "saved as" },
          {
            kind: "rules",
            rules: [
              { tier: "acceptable", fragment: "12" },
              { tier: "fallback", fragment: "24" },
              { tier: "notAcceptable", fragment: "uncapped" },
            ],
            defect: "rule dropped",
          },
          { kind: "escalation", fragment: "General Counsel", defect: "route" },
          { kind: "sourceId", sourceId: "cap", defect: "re-added" },
          { kind: "purpose", defect: "purpose dropped" },
        ]),
      ),
    ).toEqual([]);
  });

  test("each miss reports its own defect, in order", () => {
    expect(
      defectsOf(
        onCap([
          { kind: "severity", severity: "blocker", defect: "saved as" },
          {
            kind: "rules",
            rules: [
              { tier: "acceptable", fragment: "12" },
              { tier: "fallback", fragment: "36" },
            ],
            defect: "rule dropped",
          },
          { kind: "escalation", fragment: "board", defect: "route" },
          { kind: "sourceId", sourceId: "other", defect: "re-added" },
        ]),
      ),
    ).toEqual(["saved as high", "rule dropped", "route", "re-added"]);
  });

  test("a missing purpose is a defect", () => {
    const { purpose: _purpose, ...withoutPurpose } = cap;

    expect(
      defectsOf(onCap([{ kind: "purpose", defect: "purpose dropped" }]), [
        withoutPurpose,
      ]),
    ).toEqual(["purpose dropped"]);
  });

  test("an issue that is not a graded tiers position reports only that", () => {
    expect(
      defectsOf(
        [
          {
            kind: "gradedTiers",
            issue: "Term",
            missing: "Term is not graded",
            checks: [{ kind: "purpose", defect: "purpose dropped" }],
          },
          {
            kind: "gradedSeverity",
            issue: "Term",
            severity: "low",
            defect: "Term is not low",
          },
        ],
        [extract("t", "Term")],
      ),
    ).toEqual(["Term is not graded", "Term is not low"]);
  });

  test("a graded severity check passes on the expected severity", () => {
    expect(
      defectsOf([
        {
          kind: "gradedSeverity",
          issue: "Liability cap",
          severity: "high",
          defect: "not high",
        },
      ]),
    ).toEqual([]);
  });

  test("an extract check names a wrong mode and a wrong content type", () => {
    expect(
      defectsOf(
        [
          { kind: "extract", issue: "Liability cap", contentType: "date" },
          { kind: "extract", issue: "term", contentType: "date" },
          { kind: "extract", issue: "Term", contentType: "text" },
        ],
        [cap, extract("t", "Term")],
      ),
    ).toEqual([
      "Liability cap is not an extract position",
      "term captures text, not a date",
    ]);
  });
});
