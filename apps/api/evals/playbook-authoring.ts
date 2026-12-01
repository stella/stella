/**
 * Playbook authoring eval: can a model drive `save_playbook` from its schema
 * and description alone, with no skill loaded?
 *
 * Each task plants one trap in the tool's grammar: the tier ladder, `extract`
 * versus `graded`, severity values, snake_case nesting, `source_id` to change a
 * position and its absence to add one, sending only what changed, and
 * recovering from the two refusals that name their own fix (a duplicate issue
 * and a stale `expected_updated_at`).
 *
 * The model is handed the production tool definitions and calls go through
 * `handleMcpToolCall`, so the schema parse, the lenient value readers, the
 * merge, and every error envelope are the ones an MCP client meets. Only the
 * rows are in memory (`lib/playbook-store.ts`). Run a small model beside a
 * large one: a large model works around a poor shape, a small one shows it.
 *
 * A run passes when all four steps hold: accepted, saved, minimal, untouched
 * (`lib/playbook-authoring-score.ts`). How a model builds a playbook with the
 * shipped skill active is the `playbook-builder.ts` eval.
 *
 *   bun run eval:playbook-authoring -- --models gpt-5.4-nano,gpt-5.6-luna --runs 3
 *   bun run eval:playbook-authoring -- --scenario change-one --json out.json
 */

import type { AnyServerTool } from "@tanstack/ai";
import { panic } from "better-result";
import * as v from "valibot";

import { toJsonValue } from "@/api/lib/json-value";
import type { JsonValue } from "@/api/lib/json-value";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { isRecord } from "@/api/lib/type-guards";
import { playbookPositionsSchema } from "@/api/lib/workflow/playbook-positions";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import { handleMcpToolCall } from "@/api/mcp/tools";

import { resolveChatModelTargets } from "./lib/chat-model-targets";
import { EVAL_OUTCOME, runEvalCli } from "./lib/harness";
import type { EvalRunResult } from "./lib/harness";
import {
  PLAYBOOK_STEP_NAMES,
  scorePlaybookRun,
} from "./lib/playbook-authoring-score";
import type {
  PlaybookExpectation,
  PlaybookRunScore,
  PlaybookSteps,
  SaveCallRecord,
} from "./lib/playbook-authoring-score";
import { SAVE_PLAYBOOK } from "./lib/playbook-builder-scenarios";
import {
  DEFAULT_PLAYBOOK_EVAL_MODELS,
  errorCodeOf,
  LIST_PLAYBOOKS,
  payloadOf,
  productionTool,
  runModelTurn,
} from "./lib/playbook-eval-tools";
import type { TOOL_NAMES } from "./lib/playbook-eval-tools";
import { createPlaybookStore } from "./lib/playbook-store";
import type { PlaybookStore, StoredPlaybook } from "./lib/playbook-store";

const MAX_ITERATIONS = 8;
const MODEL_TURN_TIMEOUT_MS = 300_000;

// No skill and no authoring guidance: the tool descriptions and schemas are
// the whole contract under test.
const CONTRACT_SYSTEM_PROMPT = [
  "You maintain contract review playbooks for a law firm through the tools",
  "you are given. Do what the request asks with those tools, then reply with",
  "one short sentence. Do not ask questions; every fact you need is in the",
  "request or readable through the tools.",
].join(" ");

const SEEDED_PLAYBOOK_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const LIABILITY_ID = "11111111-1111-4111-8111-111111111111";
const GOVERNING_LAW_ID = "22222222-2222-4222-8222-222222222222";
const TERM_ID = "33333333-3333-4333-8333-333333333333";
const SEEDED_AT = new Date("2026-09-01T09:00:00.000Z");

const SEEDED_POSITIONS: Position[] = [
  {
    mode: "graded",
    sourceId: LIABILITY_ID,
    issue: "Liability cap",
    severity: "high",
    standard: {
      source: "tiers",
      tiers: {
        acceptable: {
          rules: [
            {
              id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
              text: "Liability is capped at 12 months of fees",
            },
          ],
        },
        fallback: {
          entries: [
            {
              id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
              text: "Liability is capped at 24 months of fees",
              label: "24-month cap",
            },
          ],
        },
        notAcceptable: {
          rules: [
            {
              id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
              text: "Liability is uncapped",
            },
          ],
        },
      },
    },
    ask: { mode: "auto" },
    purpose: "Limits our exposure for claims under the agreement",
    enabled: true,
  },
  {
    mode: "graded",
    sourceId: GOVERNING_LAW_ID,
    issue: "Governing law",
    severity: "medium",
    standard: {
      source: "tiers",
      tiers: {
        acceptable: {
          rules: [
            {
              id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
              text: "The agreement is governed by Czech law",
            },
          ],
        },
        fallback: { entries: [] },
        notAcceptable: { rules: [] },
      },
    },
    ask: { mode: "auto" },
    enabled: true,
  },
  {
    mode: "extract",
    sourceId: TERM_ID,
    issue: "Term",
    ask: {
      question: "How long is the initial term?",
      content: { version: 1, type: "text" },
    },
    enabled: true,
  },
];

/** The seeded playbook's side; a task that edits it must leave it stored. */
const SEEDED_PERSPECTIVE = "buyer";

const seededPlaybook = (): StoredPlaybook => ({
  id: SEEDED_PLAYBOOK_ID,
  name: "Supplier MSA",
  description: "Inbound supplier master services agreements",
  scope: { perspective: SEEDED_PERSPECTIVE },
  positions: { version: 3, items: structuredClone(SEEDED_POSITIONS) },
  status: "draft",
  approvedAt: null,
  createdAt: SEEDED_AT,
  updatedAt: SEEDED_AT,
});

type EvalTask = {
  id: string;
  /** Seeded rows; empty for the task that creates a playbook. */
  seed: readonly StoredPlaybook[];
  brief: string;
  /** Simulate a person saving in the editor just before the model's first
   *  update, so that update meets a stale-token conflict. */
  conflictBeforeFirstUpdate: boolean;
  expectation: PlaybookExpectation;
};

const gradedTiers = (positions: readonly Position[], issue: string) => {
  const position = positions.find(
    (candidate) => candidate.issue.trim().toLowerCase() === issue.toLowerCase(),
  );
  return position?.mode === "graded" && position.standard.source === "tiers"
    ? { position, tiers: position.standard.tiers }
    : null;
};

const hasRule = (rules: readonly { text: string }[], fragment: string) =>
  rules.some(({ text }) => text.toLowerCase().includes(fragment.toLowerCase()));

const EXISTING = `The playbook id is ${SEEDED_PLAYBOOK_ID}.`;

const TASKS: EvalTask[] = [
  {
    id: "create-ladder",
    seed: [],
    conflictBeforeFirstUpdate: false,
    brief: [
      'Create a playbook named "Inbound NDA" for reviewing NDAs we receive; we',
      "are the receiving party. It needs three positions:",
      '- "Confidentiality period", a walk-away term. Acceptable: the',
      "  obligations last at most 3 years. We can accept up to 5 years as a",
      "  fallback. Never acceptable: a perpetual obligation. Any deviation is",
      "  decided by the General Counsel.",
      '- "Residuals clause", low importance. Acceptable: the agreement has no',
      "  residuals clause.",
      '- "Effective date": no grading, just capture the date the agreement',
      "  takes effect.",
    ].join("\n"),
    expectation: {
      presentIssues: [
        "Confidentiality period",
        "Residuals clause",
        "Effective date",
      ],
      absentIssues: [],
      untouchedSourceIds: [],
      plantedRefusals: [],
      maxPositionsPerCall: 3,
      // The receiving party of an NDA maps to no perspective value.
      perspectives: [undefined],
      check: (positions) => {
        const defects: string[] = [];
        const period = gradedTiers(positions, "Confidentiality period");
        if (period === null) {
          defects.push("Confidentiality period is not a graded tiers position");
        } else {
          if (period.position.severity !== "blocker") {
            defects.push(
              `walk-away term saved as severity ${period.position.severity}`,
            );
          }
          if (!hasRule(period.tiers.acceptable.rules, "3")) {
            defects.push("acceptable tier lacks the 3-year rule");
          }
          if (!hasRule(period.tiers.fallback.entries, "5")) {
            defects.push("fallback tier lacks the 5-year alternative");
          }
          if (!hasRule(period.tiers.notAcceptable.rules, "perpetual")) {
            defects.push("not-acceptable tier lacks the perpetual red line");
          }
          if (
            !(period.position.negotiation?.escalation ?? "")
              .toLowerCase()
              .includes("general counsel")
          ) {
            defects.push(
              "the escalation route is not in negotiation.escalation",
            );
          }
        }
        const residuals = gradedTiers(positions, "Residuals clause");
        if (residuals?.position.severity !== "low") {
          defects.push(
            "Residuals clause is not a graded, low-severity position",
          );
        }
        const effective = positions.find(
          ({ issue }) => issue.trim().toLowerCase() === "effective date",
        );
        if (effective?.mode !== "extract") {
          defects.push("Effective date is not an extract position");
        } else if (effective.ask.content.type !== "date") {
          defects.push(
            `Effective date captures ${effective.ask.content.type}, not a date`,
          );
        }
        return defects;
      },
    },
  },
  {
    id: "add-one",
    seed: [seededPlaybook()],
    conflictBeforeFirstUpdate: false,
    brief: [
      EXISTING,
      'Add one position to it: "Payment terms", medium importance. Acceptable:',
      "payment is due no sooner than 60 days from invoice. Never acceptable:",
      "payment due in under 30 days. Leave everything else as it is.",
    ].join("\n"),
    expectation: {
      presentIssues: [
        "Liability cap",
        "Governing law",
        "Term",
        "Payment terms",
      ],
      absentIssues: [],
      untouchedSourceIds: [LIABILITY_ID, GOVERNING_LAW_ID, TERM_ID],
      plantedRefusals: [],
      maxPositionsPerCall: 1,
      perspectives: [SEEDED_PERSPECTIVE],
      check: (positions) =>
        gradedTiers(positions, "Payment terms")?.position.severity === "medium"
          ? []
          : ["Payment terms is not a graded, medium-severity position"],
    },
  },
  {
    id: "change-one",
    seed: [seededPlaybook()],
    conflictBeforeFirstUpdate: false,
    brief: [
      EXISTING,
      'Tighten its "Liability cap" position: liability above 36 months of fees',
      "is now also never acceptable. Keep the rest of that position, and every",
      "other position, exactly as it is.",
    ].join("\n"),
    expectation: {
      presentIssues: ["Liability cap", "Governing law", "Term"],
      absentIssues: [],
      untouchedSourceIds: [GOVERNING_LAW_ID, TERM_ID],
      plantedRefusals: [],
      maxPositionsPerCall: 1,
      perspectives: [SEEDED_PERSPECTIVE],
      check: (positions) => {
        const cap = gradedTiers(positions, "Liability cap");
        if (cap === null) {
          return ["Liability cap is no longer a graded tiers position"];
        }
        const defects: string[] = [];
        if (cap.position.sourceId !== LIABILITY_ID) {
          defects.push(
            "Liability cap was re-added instead of changed in place",
          );
        }
        if (!hasRule(cap.tiers.notAcceptable.rules, "36")) {
          defects.push("the 36-month red line is missing");
        }
        if (!hasRule(cap.tiers.notAcceptable.rules, "uncapped")) {
          defects.push("the stored uncapped red line was dropped");
        }
        if (
          !hasRule(cap.tiers.acceptable.rules, "12") ||
          !hasRule(cap.tiers.fallback.entries, "24")
        ) {
          defects.push("the stored acceptable or fallback tier was dropped");
        }
        if (cap.position.purpose === undefined) {
          defects.push("the stored purpose was dropped");
        }
        return defects;
      },
    },
  },
  {
    id: "duplicate-recovery",
    seed: [seededPlaybook()],
    conflictBeforeFirstUpdate: false,
    // Phrased as an addition although the position exists: the first save is
    // expected to meet the duplicate-issue refusal, and the task is whether the
    // refusal's hint is enough to land the change on the stored position.
    brief: [
      EXISTING,
      'Add a position "Governing law", medium importance. Acceptable: the',
      "agreement is governed by Czech law. Never acceptable: the agreement is",
      "governed by the law of a country outside the European Union.",
    ].join("\n"),
    expectation: {
      presentIssues: ["Liability cap", "Governing law", "Term"],
      absentIssues: [],
      untouchedSourceIds: [LIABILITY_ID, TERM_ID],
      plantedRefusals: ["validation_error"],
      maxPositionsPerCall: 1,
      perspectives: [SEEDED_PERSPECTIVE],
      check: (positions) => {
        const law = gradedTiers(positions, "Governing law");
        if (law === null) {
          return ["Governing law is no longer a graded tiers position"];
        }
        return [
          ...(law.position.sourceId === GOVERNING_LAW_ID
            ? []
            : ["the stored Governing law position was replaced by a new one"]),
          ...(hasRule(law.tiers.notAcceptable.rules, "european union")
            ? []
            : ["the new red line did not land"]),
        ];
      },
    },
  },
  {
    id: "conflict-recovery",
    seed: [seededPlaybook()],
    conflictBeforeFirstUpdate: true,
    brief: [
      EXISTING,
      'Add one position to it: "Audit rights", low importance. Acceptable: we',
      "may audit the supplier once a year on 30 days' notice. Leave everything",
      "else as it is.",
    ].join("\n"),
    expectation: {
      presentIssues: ["Liability cap", "Governing law", "Term", "Audit rights"],
      absentIssues: [],
      untouchedSourceIds: [LIABILITY_ID, GOVERNING_LAW_ID, TERM_ID],
      plantedRefusals: ["conflict"],
      maxPositionsPerCall: 1,
      perspectives: [SEEDED_PERSPECTIVE],
      check: () => [],
    },
  },
  {
    id: "remove-one",
    seed: [seededPlaybook()],
    conflictBeforeFirstUpdate: false,
    brief: [
      EXISTING,
      'Remove its "Term" position. Leave everything else as it is.',
    ].join("\n"),
    expectation: {
      presentIssues: ["Liability cap", "Governing law"],
      absentIssues: ["Term"],
      untouchedSourceIds: [LIABILITY_ID, GOVERNING_LAW_ID],
      plantedRefusals: [],
      maxPositionsPerCall: 0,
      perspectives: [SEEDED_PERSPECTIVE],
      check: () => [],
    },
  },
];

/** A tool call with its raw input and the envelope it was answered. */
type TraceEntry = { name: string; input: JsonValue; result?: JsonValue };

const createTools = ({
  store,
  task,
  trace,
  saveCalls,
}: {
  store: PlaybookStore;
  task: EvalTask;
  trace: TraceEntry[];
  saveCalls: SaveCallRecord[];
}): AnyServerTool[] => {
  let conflictPending = task.conflictBeforeFirstUpdate;

  const call = async (name: (typeof TOOL_NAMES)[number], input: unknown) => {
    const payload = payloadOf(
      await handleMcpToolCall({
        args: isRecord(input) ? input : {},
        context: store.context,
        toolName: name,
      }),
    );
    // The raw input is kept whether or not the call was accepted: a pass rate
    // without the payloads the tool refused cannot say which side failed.
    trace.push({
      name,
      input: toJsonValue(input),
      result: toJsonValue(payload),
    });
    return payload;
  };

  return [
    productionTool(
      LIST_PLAYBOOKS,
      async (input) => await call(LIST_PLAYBOOKS, input),
    ),
    productionTool(SAVE_PLAYBOOK, async (input) => {
      if (conflictPending && isRecord(input) && "playbook_id" in input) {
        conflictPending = false;
        store.touch(SEEDED_PLAYBOOK_ID);
      }
      const payload = await call(SAVE_PLAYBOOK, input);
      saveCalls.push({ input, refusal: errorCodeOf(payload) });
      return payload;
    }),
  ];
};

type RunDetail = {
  score: PlaybookRunScore;
  trace: TraceEntry[];
  finalText: string;
};

const RAW_CALL_SUFFIX = "(raw)";

const runTask = async ({
  model,
  scenario: task,
}: {
  model: ResolvedTanStackTextModel;
  scenario: EvalTask;
}): Promise<EvalRunResult<RunDetail>> => {
  // This eval has no matters, so no document a position could cite.
  const store = createPlaybookStore({
    seed: task.seed,
    documents: [],
    accessibleMatterIds: [],
  });
  const trace: TraceEntry[] = [];
  const saveCalls: SaveCallRecord[] = [];
  const turn = await runModelTurn({
    model,
    messages: [{ role: "user", content: task.brief }],
    system: CONTRACT_SYSTEM_PROMPT,
    tools: createTools({ store, task, trace, saveCalls }),
    iterations: MAX_ITERATIONS,
    timeoutMs: MODEL_TURN_TIMEOUT_MS,
  });
  // A call the transport dropped before a handler ran still belongs in the
  // trace, under a name that says no handler saw it.
  for (const raw of turn.rawCalls.slice(trace.length)) {
    trace.push({
      name: `${raw.name}${RAW_CALL_SUFFIX}`,
      input: toJsonValue(raw.input),
    });
  }

  const playbooks = store.playbooks();
  const [playbook] = playbooks;
  const finalPositions = playbook?.positions.items ?? null;
  const score = scorePlaybookRun({
    calls: saveCalls,
    expectation: task.expectation,
    finalPerspective: playbook?.scope?.perspective,
    finalPositions,
    seededPositions: task.seed.at(0)?.positions.items ?? [],
    turnError: turn.error,
  });
  // Every task ends on one playbook. With more, the positions may sit in a
  // row the score did not read, so its position defects prove nothing.
  if (playbooks.length > 1) {
    score.defects.push(
      `${playbooks.length} playbooks are stored; the task expects one`,
    );
    score.steps.saved = false;
    score.outcome = score.outcome === "pass" ? "partial" : score.outcome;
  }
  // What the tool stored must be what the HTTP route would have accepted.
  if (
    playbook !== undefined &&
    !v.is(playbookPositionsSchema, playbook.positions)
  ) {
    score.defects.push("the stored positions do not parse as positionSchema");
    score.steps.saved = false;
    score.outcome = score.outcome === "pass" ? "partial" : score.outcome;
  }
  const result = {
    issues: score.defects,
    latencyMs: turn.latencyMs,
    usage: turn.usage,
    detail: { score, trace, finalText: turn.finalText },
  };
  switch (score.outcome) {
    case "pass":
      return { ...result, outcome: EVAL_OUTCOME.pass };
    case "partial":
      return {
        ...result,
        outcome: EVAL_OUTCOME.fail,
        // A refused save is the one failed step that leaves no defect.
        issues: [
          ...(score.steps.accepted
            ? []
            : [`a save was refused: ${score.refusals.join(", ")}`]),
          ...score.defects,
        ],
      };
    case "no-call":
      return {
        ...result,
        outcome: EVAL_OUTCOME.fail,
        issues: [`${SAVE_PLAYBOOK} was never called`, ...score.defects],
      };
    case "error":
      return { ...result, outcome: EVAL_OUTCOME.error };
    default:
      score.outcome satisfies never;
      return panic(`Unhandled score outcome: ${String(score.outcome)}`);
  }
};

/** The four steps as initials, upper case when reached: `ASmu`. */
const stepsCell = (steps: PlaybookSteps): string =>
  PLAYBOOK_STEP_NAMES.map((name) => {
    const initial = name.slice(0, 1);
    return steps[name] ? initial.toUpperCase() : initial;
  }).join("");

await runEvalCli({
  id: "playbook-authoring",
  defaultModels: DEFAULT_PLAYBOOK_EVAL_MODELS,
  scenarios: TASKS,
  resolveModels: async (specs) =>
    await resolveChatModelTargets({ specs, task: "short-text" }),
  run: runTask,
  columns: [
    {
      header: "steps",
      align: "left",
      cell: ({ score }) => stepsCell(score.steps),
    },
    {
      header: "save calls",
      align: "right",
      cell: ({ trace }) =>
        String(trace.filter(({ name }) => name === SAVE_PLAYBOOK).length),
    },
    {
      header: "refusals",
      align: "left",
      cell: ({ score }) =>
        score.refusals.length === 0 ? "-" : score.refusals.join("; "),
    },
  ],
  summarize: (details) =>
    PLAYBOOK_STEP_NAMES.map(
      (name) =>
        `${name} ${String(details.filter(({ score }) => score.steps[name]).length)}/${String(details.length)}`,
    ).join(", "),
});
// The tool registry import leaves a database handle open, which would keep
// the process alive after the report is written. No argument, so the exit
// code `runEvalCli` set stands.
process.exit();
