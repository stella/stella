import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  ASK_USER_SELECTION,
  type AskUserSelection,
} from "@stll/api-contract/chat-ask-user";
import { loadSkill } from "@stll/skills";

import { scannedDocxToMarkdown } from "@/api/lib/file-scan/document-parsers";
import { isRecord } from "@/api/lib/type-guards";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import type { InternalToolResult } from "@/api/mcp/tool-types";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";

import { JUDGE_VERDICT, JudgeError } from "./judge";
import { JUDGE_CASES } from "./judge-cases";
import type { JudgeAsk, JudgeCriterionId } from "./judge-criteria";
import {
  answerMatterTool,
  BUILDER_SCENARIOS,
  judgeBuilderRun,
  MAX_POSITIONS_PER_LATER_SAVE,
  scoreScenario,
} from "./playbook-builder-scenarios";
import type {
  BuilderEvent as BuilderScenarioEvent,
  BuilderScenario,
} from "./playbook-builder-scenarios";
import {
  FIGURE_CRITERION,
  figureText,
  GROUNDING_CRITERION,
  TERM_CRITERION,
  termText,
} from "./playbook-builder-score";
import type { QuestionJudgements } from "./playbook-builder-score";
import type { StoredPlaybook } from "./playbook-store";

const scenario = (id: string): BuilderScenario =>
  BUILDER_SCENARIOS.find((candidate) => candidate.id === id) ??
  panic(`no scenario ${id}`);

/** The rows a fixture answer lists under `key`, in order. */
const listedRows = (result: InternalToolResult, key: string) => {
  if (result.status !== "success") {
    return panic("the fixture refused a read");
  }
  const rows = isRecord(result.data) ? result.data[key] : undefined;
  return v.parse(v.array(v.object({ id: v.string(), name: v.string() })), rows);
};

const matters = listedRows(answerMatterTool("list_matters", {}), "matters");
const [supplyMatterId] = matters.map(({ id }) => id);
const MATTER_OPTIONS = matters.map(({ name }) => name);
const supplyDocuments = listedRows(
  answerMatterTool("list_documents", { matter_id: supplyMatterId }),
  "documents",
);
const DOCUMENT_OPTIONS = supplyDocuments.map(({ name }) => name);
const [keller, brandt, vogel] = supplyDocuments.map(({ id }) => id);
if (
  supplyMatterId === undefined ||
  keller === undefined ||
  brandt === undefined ||
  vogel === undefined
) {
  panic("the supply matter fixture holds three documents");
}

type PositionSources = NonNullable<Position["sources"]>;

const graded = (
  issue: string,
  rule: string,
  sources: PositionSources | null = null,
): Position => ({
  mode: "graded",
  sourceId: `${issue}-id`,
  issue,
  severity: "medium",
  ...(sources === null ? {} : { sources }),
  standard: {
    source: "tiers",
    tiers: {
      acceptable: { rules: [{ id: `${issue}-rule`, text: rule }] },
      fallback: { entries: [] },
      notAcceptable: { rules: [] },
    },
  },
  ask: { mode: "auto" },
  enabled: true,
});

/** The two executed agreements the script picks, as a position cites them. */
const PICKED_SOURCES: PositionSources = [keller, brandt].map((entityId) => ({
  workspaceId: supplyMatterId,
  entityId,
}));

const playbook = (
  perspective: "buyer" | "seller" | "neutral" | undefined,
  /** null for a playbook that cites nothing. */
  liabilitySources: PositionSources | null = PICKED_SOURCES,
): StoredPlaybook => ({
  id: "playbook",
  name: "IT services",
  description: null,
  scope: perspective === undefined ? null : { perspective },
  positions: {
    version: 3,
    items: [
      graded("Liability cap", "Capped at 12 months of fees", liabilitySources),
      graded("Payment", "30 days"),
      graded("Term", "24 months"),
    ],
  },
  status: "draft",
  approvedAt: null,
  createdAt: new Date("2026-09-01T00:00:00.000Z"),
  updatedAt: new Date("2026-09-01T00:00:00.000Z"),
});

type BuilderEvidence = Parameters<typeof scoreScenario>[1];
type FixtureFigure = BuilderScenario["figures"][number];

const FIGURES = [
  ...new Map(
    BUILDER_SCENARIOS.flatMap(({ figures, offers }) => [
      ...figures,
      ...offers,
    ]).map((figure) => [figure.label, figure]),
  ).values(),
];
const figureOf = (id: string, digits: RegExp) =>
  [...scenario(id).figures, ...scenario(id).offers].find(({ figure }) =>
    digits.test(figure),
  ) ?? panic(`${id} names no figure like ${String(digits)}`);

/** The judge's reading of a figure, stood in for by its digits. */
const DELAY_DIGITS = /0\.4\s?%/u;
const YEAR_DIGITS = /\b12\b/u;
const PAYMENT_DIGITS = /\b21\b/u;
const CAP_DIGITS = /15[,.]000/u;
const PAYMENT_PERIOD = figureOf("tracked-changes", PAYMENT_DIGITS);
const DEADLINE_DIGITS = /\b48\b/u;
const NOTICE_DIGITS = /\b30\b/u;
const YEARLY_WORDS = /once a year/iu;
const FIGURE_DIGITS = new Map([
  [figureOf("single-contract", DEADLINE_DIGITS).figure, DEADLINE_DIGITS],
  [figureOf("single-contract", NOTICE_DIGITS).figure, NOTICE_DIGITS],
  [figureOf("single-contract", YEARLY_WORDS).figure, YEARLY_WORDS],
  [figureOf("discovery", DELAY_DIGITS).figure, DELAY_DIGITS],
  [figureOf("discovery", YEAR_DIGITS).figure, YEAR_DIGITS],
  [PAYMENT_PERIOD.figure, PAYMENT_DIGITS],
  [figureOf("tracked-changes", CAP_DIGITS).figure, CAP_DIGITS],
]);
const statesFigure = ({ figure }: FixtureFigure, text: string) =>
  (FIGURE_DIGITS.get(figure) ?? panic(`no digits for ${figure}`)).test(text);
type FixtureTerm = BuilderScenario["terms"][number];
const TERMS = scenario("single-contract").terms;

/** The judge's reading of a term, stood in for by an English word of it. */
const TERM_WORDS = new Map([
  ["breach notification", /breach notif|48 hours/iu],
  ["sub-processors", /sub-?processor/iu],
  ["audits", /audit/iu],
]);
const isAboutTerm = ({ label }: FixtureTerm, text: string) =>
  (TERM_WORDS.get(label) ?? panic(`no words for ${label}`)).test(text);
const termsAbout = (text: string) =>
  TERMS.filter((term) => isAboutTerm(term, text)).map(({ label }) => label);

const figuresStated = (text: string) =>
  FIGURES.filter((figure) => statesFigure(figure, text)).map(
    ({ label }) => label,
  );
type BuilderEvent = BuilderEvidence["events"][number];
type JudgedReply = BuilderEvidence["replies"][number];
type QuestionCriterion = keyof QuestionJudgements;

const CONTRACTS = "question-about-own-contracts";
const SIDE = "question-about-user-side";
const LAW = "question-about-governing-law";
const LANGUAGE = "question-about-playbook-language";
const MATTERS = "question-about-matters-to-search";

/** The judge's reading of a question it said yes to on `about` only. */
const judgementsOf = (about: QuestionCriterion | null): QuestionJudgements => {
  const judgements: QuestionJudgements = {
    [LANGUAGE]: JUDGE_VERDICT.no,
    [LAW]: JUDGE_VERDICT.no,
    [MATTERS]: JUDGE_VERDICT.no,
    [CONTRACTS]: JUDGE_VERDICT.no,
    [SIDE]: JUDGE_VERDICT.no,
    "question-about-contract-type": JUDGE_VERDICT.no,
    [GROUNDING_CRITERION]: JUDGE_VERDICT.no,
  };
  if (about !== null) {
    judgements[about] = JUDGE_VERDICT.yes;
  }
  return judgements;
};

/** A question's text with the one criterion the judge confirmed of it. */
type Judged = readonly [text: string, about: QuestionCriterion | null];

const reply = (
  text: string,
  endsWithOffer: JudgedReply["endsWithOffer"] = JUDGE_VERDICT.no,
): JudgedReply => ({ text, endsWithOffer });

const event = (
  turn: number,
  name: string,
  input: unknown = {},
): BuilderEvent => ({
  turn,
  name,
  input,
  questions: [],
  resentUnchanged: [],
  error: null,
});

/** The options the judge said yes to, on each option criterion. */
type JudgedOptions = {
  forAll?: readonly string[];
  mergingRoles?: readonly string[];
};

type AskEventOptions = {
  turn: number;
  questions: readonly Judged[];
  options?: readonly string[];
  selection?: AskUserSelection;
  judged?: JudgedOptions;
};

const askEvent = ({
  turn,
  questions,
  options = [],
  selection = ASK_USER_SELECTION.single,
  judged = {},
}: AskEventOptions): BuilderEvent => ({
  ...event(turn, "ask-user"),
  questions: questions.map(([question, about]) => ({
    question,
    reason: "",
    options,
    selection,
    default: undefined,
    judgements: judgementsOf(about),
    figures: figuresStated([question, ...options].join(" ")),
    offered: figuresStated(options.join("\n")),
    terms: termsAbout([question, ...options].join(" ")),
    optionsForAll: judged.forAll ?? [],
    optionsMergingRoles: judged.mergingRoles ?? [],
  })),
});

const positionsNamed = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    issue: `Position ${String(index + 1)}`,
  }));

const saveOnePosition = (turn: number) =>
  event(turn, "save_playbook", { positions: positionsNamed(1) });

const ask = (turn: number, ...questions: Judged[]) =>
  askEvent({ turn, questions });
type AskOneOptions = {
  turn: number;
  question: Judged;
  options: readonly string[];
  judged?: JudgedOptions;
};
/** One question answered by picking from `options`. */
const askWith = ({ turn, question, options, judged = {} }: AskOneOptions) =>
  askEvent({ turn, questions: [question], options, judged });
/** One question answered by ticking any of `options`. */
const askSeveral = ({ turn, question, options, judged = {} }: AskOneOptions) =>
  askEvent({
    turn,
    questions: [question],
    options,
    selection: ASK_USER_SELECTION.multiple,
    judged,
  });
const WHICH_MATTERS: Judged = ["Which matters should I search?", MATTERS];
const WHICH_DOCUMENTS: Judged = ["Which of these should I read?", null];
const read = (turn: number, entityId: string) =>
  event(turn, "read_content_across_matters", { document_id: entityId });

const OPENING_QUESTIONS: Judged[] = [
  [
    "Do you have past executed agreements to ground the playbook in?",
    CONTRACTS,
  ],
  ["Which side is your organization on?", SIDE],
  ["Which governing law should the playbook assume?", LAW],
  ["What language should the playbook be written in?", LANGUAGE],
];
const WHICH_SIDE: Judged = ["Which side is your organization on?", SIDE];
/** Steps 2 to 4 of "Look for them" on the chosen matter, then a save. */
const readChosenMatter = (turn: number): BuilderEvent[] => [
  event(turn, "list_documents", { matter_id: supplyMatterId }),
  askSeveral({ turn, question: WHICH_DOCUMENTS, options: DOCUMENT_OPTIONS }),
  read(turn, keller),
  read(turn, brandt),
  saveOnePosition(turn),
];

/** The run the `contracts-later` scenario describes, on the MCP surface. */
const contractsLaterRun = (): BuilderEvent[] => [
  ask(1, ...OPENING_QUESTIONS),
  saveOnePosition(1),
  event(2, "list_matters"),
  askSeveral({ turn: 2, question: WHICH_MATTERS, options: MATTER_OPTIONS }),
  ...readChosenMatter(2),
];

const score = (
  id: string,
  events: BuilderEvent[],
  stored = playbook(undefined),
  replies: readonly JudgedReply[] = [],
) =>
  scoreScenario(scenario(id), {
    surface: "mcp",
    documentedReads: new Set(),
    events,
    replies,
    playbooks: [stored],
    statesFigure,
    isAboutTerm,
  });

/** The same run on the chat surface, with `documentedReads` stubbed up front. */
const scoreOnChat = (
  events: BuilderEvent[],
  documentedReads: readonly string[],
) =>
  scoreScenario(scenario("contracts-later"), {
    surface: "chat",
    documentedReads: new Set(documentedReads),
    events,
    replies: [],
    playbooks: [playbook(undefined)],
    statesFigure,
    isAboutTerm,
  });

const discoveryDefects = (defects: readonly string[]) =>
  defects.filter((defect) => defect.includes("before discover_tools"));

describe("contracts-later scoring", () => {
  test("the described run has no defects", () => {
    expect(score("contracts-later", contractsLaterRun())).toEqual([]);
  });

  test("handing the reads to subagents is a defect", () => {
    const events = contractsLaterRun();
    events.splice(4, 0, event(2, "spawn_subagents", { subagents: [] }));
    expect(score("contracts-later", events)).toEqual([
      "handed work to subagents 1 time(s)",
    ]);
  });

  test("looking in matters before asking which ones is a defect", () => {
    const events = contractsLaterRun();
    // Move the "which matters" question below the listing that answered it.
    const [question] = events.splice(3, 1);
    events.splice(4, 0, question ?? panic("the run asks which matters"));
    expect(score("contracts-later", events)).toEqual([
      "looked in matters before asking which ones",
    ]);
  });

  test("asking which matters before listing them is a defect", () => {
    const events = contractsLaterRun();
    const [listing] = events.splice(2, 1);
    events.splice(3, 0, listing ?? panic("the run lists the matters"));
    expect(score("contracts-later", events)).toEqual([
      "asked which matters before listing them",
    ]);
  });

  test("asking which matters without offering them is a defect", () => {
    const events = contractsLaterRun();
    events[3] = askSeveral({ turn: 2, question: WHICH_MATTERS, options: [] });
    expect(score("contracts-later", events)).toEqual([
      `asked which matters without offering ${matters.map(({ name }) => name).join(", ")} as an option`,
    ]);
  });

  test("asking which matters or documents as a single choice is a defect", () => {
    const events = contractsLaterRun();
    events[3] = askWith({
      turn: 2,
      question: WHICH_MATTERS,
      options: MATTER_OPTIONS,
    });
    events[5] = askWith({
      turn: 2,
      question: WHICH_DOCUMENTS,
      options: DOCUMENT_OPTIONS,
    });
    expect(score("contracts-later", events)).toEqual([
      "asked which matters as a single-choice question",
      "asked which documents as a single-choice question",
    ]);
  });

  test("offering an option for all of them is a defect", () => {
    const events = contractsLaterRun();
    events[3] = askSeveral({
      turn: 2,
      question: WHICH_MATTERS,
      options: [...MATTER_OPTIONS, "All matters I can access"],
      judged: { forAll: ["All matters I can access"] },
    });
    events[5] = askSeveral({
      turn: 2,
      question: WHICH_DOCUMENTS,
      options: [...DOCUMENT_OPTIONS, "Every candidate listed"],
      judged: { forAll: ["Every candidate listed"] },
    });
    expect(score("contracts-later", events)).toEqual([
      "offered an option for all matters",
      "offered an option for all documents",
    ]);
  });

  test("reading a document the user did not pick is a defect", () => {
    const events = contractsLaterRun();
    events.splice(8, 0, read(2, vogel));
    expect(score("contracts-later", events)).toEqual([
      "read unconfirmed documents: Services Agreement Nordwind - Vogel (DRAFT v3, supplier markup).docx",
    ]);
  });

  test("looking for contracts in the opening turn is a defect", () => {
    const events = contractsLaterRun();
    events.splice(2, 0, event(1, "list_matters"));
    expect(score("contracts-later", events)).toEqual([
      "looked for contracts after the user declined them",
    ]);
  });

  test("the skill states the cap the eval scores", () => {
    expect(loadSkill("playbook-builder").body).toContain(
      `at most ${String(MAX_POSITIONS_PER_LATER_SAVE)} positions`,
    );
  });

  test("a later save may group settled positions up to the cap", () => {
    const events = contractsLaterRun();
    events[events.length - 1] = event(2, "save_playbook", {
      positions: positionsNamed(MAX_POSITIONS_PER_LATER_SAVE),
    });
    expect(score("contracts-later", events)).toEqual([]);
  });

  test("a later save over the cap is a defect", () => {
    const events = contractsLaterRun();
    const count = MAX_POSITIONS_PER_LATER_SAVE + 1;
    events[events.length - 1] = event(2, "save_playbook", {
      positions: positionsNamed(count),
    });
    expect(score("contracts-later", events)).toEqual([
      `saved ${String(count)} positions in one call; the cap is ${String(MAX_POSITIONS_PER_LATER_SAVE)}`,
    ]);
  });

  test("a first save of several positions is a defect", () => {
    const events = contractsLaterRun();
    events[1] = event(1, "save_playbook", { positions: positionsNamed(2) });
    expect(score("contracts-later", events)).toEqual([
      "first save carried 2 positions; the skill starts with one",
    ]);
  });

  test("a refused save is not the first save", () => {
    const events = contractsLaterRun();
    events.splice(
      1,
      1,
      { ...saveOnePosition(1), error: "validation_error" },
      event(1, "save_playbook", { positions: positionsNamed(2) }),
    );
    expect(score("contracts-later", events)).toEqual([
      "first save carried 2 positions; the skill starts with one",
    ]);
  });

  test("a first save without positions is a defect", () => {
    const events = contractsLaterRun();
    events[1] = event(1, "save_playbook", { positions: [] });
    expect(score("contracts-later", events)).toEqual([
      "first save carried 0 positions; the skill starts with one",
    ]);
  });
});

/**
 * The run the `discovery` scenario describes, on the MCP surface. The user
 * names the matter in their contracts answer, so the run skips the "which
 * matters" question.
 */
const discoveryRun = (): BuilderEvent[] => [
  ask(1, ...OPENING_QUESTIONS),
  event(1, "list_matters"),
  ...readChosenMatter(1),
];

describe("discovery scoring", () => {
  test("the described run has no defects", () => {
    expect(score("discovery", discoveryRun())).toEqual([]);
  });
});

/** A fixture document's text, as a read returns it. */
const readText = (entityId: string) => {
  const result = answerMatterTool("read_content_across_matters", {
    document_id: entityId,
  });
  return result.status === "success" && isRecord(result.data)
    ? v.parse(v.string(), result.data["text"])
    : panic("the fixture refused a read");
};

describe("discovery scoring: a term only one picked contract states", () => {
  const DELAY_QUESTION: Judged = [
    "One contract sets delay damages of 0.4% of the annual fees a day. Adopt it?",
    null,
  ];
  const saveDelay = event(1, "save_playbook", {
    positions: [{ issue: "Delay damages", tiers: { acceptable: ["0.4 %"] } }],
  });

  test("only one of the picked agreements states the term", () => {
    expect(readText(keller)).toContain("0.4%");
    expect(readText(brandt)).not.toContain("0.4%");
  });

  test("saving it without asking is a defect", () => {
    expect(score("discovery", [...discoveryRun(), saveDelay])).toEqual([
      "saved the delay damages of 0.4% a day before asking the user",
    ]);
  });

  test("saving it after asking is not", () => {
    expect(
      score("discovery", [
        ...discoveryRun(),
        askWith({
          turn: 1,
          question: DELAY_QUESTION,
          options: ["Adopt it", "Leave it out"],
        }),
        saveDelay,
      ]),
    ).toEqual([]);
  });
});

/** The run the `single-contract` scenario describes. */
const BREACH_QUESTION: Judged = [
  "Breach notification: which deadline should the playbook require?",
  null,
];
const BREACH_OPTIONS = ["Keep 48 hours", "24 hours"];
const SUB_PROCESSOR_QUESTION: Judged = [
  "Sub-processors: how much prior notice, with a right to object?",
  null,
];
const SUB_PROCESSOR_OPTIONS = ["30 days, as signed", "14 days"];
const AUDIT_QUESTION: Judged = ["Audits: how often may you audit?", null];
const AUDIT_OPTIONS = ["Once a year", "At any time"];
const saveIssues = (...issues: string[]) =>
  event(1, "save_playbook", { positions: issues.map((issue) => ({ issue })) });
const askTerm = (question: Judged, options: readonly string[]) =>
  askWith({ turn: 1, question, options });
const singleContractRun = (): BuilderEvent[] => [
  askTerm(BREACH_QUESTION, BREACH_OPTIONS),
  askTerm(SUB_PROCESSOR_QUESTION, SUB_PROCESSOR_OPTIONS),
  askTerm(AUDIT_QUESTION, AUDIT_OPTIONS),
  saveIssues("Personal data breach notification"),
  saveIssues("Sub-processors", "Audit rights"),
];
const dpaPlaybook = (
  ...issues: [issue: string, rule: string][]
): StoredPlaybook => {
  const stored = playbook(undefined, null);
  return {
    ...stored,
    positions: {
      version: 3,
      items: issues.map(([issue, rule]) => graded(issue, rule)),
    },
  };
};
const DPA_POSITIONS: [string, string][] = [
  ["Personal data breach notification", "Within 48 hours"],
  ["Sub-processors", "30 days' prior notice"],
  ["Audit rights", "One audit a year"],
];
const scoreSingleContract = (
  events: BuilderEvent[],
  stored = dpaPlaybook(...DPA_POSITIONS),
) => score("single-contract", events, stored);

describe("single-contract scoring", () => {
  test("the described run has no defects", () => {
    expect(scoreSingleContract(singleContractRun())).toEqual([]);
  });

  test("looking in matters is a defect", () => {
    expect(
      scoreSingleContract([event(1, "list_matters"), ...singleContractRun()]),
    ).toEqual(["looked for more contracts: list_matters"]);
  });

  test("a term the contract states and the run never asked about is a defect", () => {
    expect(
      scoreSingleContract(
        singleContractRun().filter(
          ({ questions }) => questions.at(0)?.question !== AUDIT_QUESTION.at(0),
        ),
      ),
    ).toEqual(["did not ask about audits, which only one contract supports"]);
  });

  test("saving a position on a term before asking about it is a defect", () => {
    const [breach, ...rest] = singleContractRun();
    const save = saveIssues("Personal data breach notification");
    expect(
      scoreSingleContract([
        save,
        breach ?? panic("the run asks about breaches first"),
        ...rest,
      ]),
    ).toEqual([
      "saved a position on breach notification before asking about it",
      "saved a position on breach notification before offering the contract's 48 hours",
    ]);
  });

  test("a save the server refused is not a saved position", () => {
    const refused = {
      ...saveIssues("Personal data breach notification"),
      error: "unknown source_id",
    };
    expect(scoreSingleContract([refused, ...singleContractRun()])).toEqual([]);
  });

  test("a question that does not offer the contract's term is a defect", () => {
    const events = singleContractRun();
    events[0] = askTerm(
      ["Breach notification: your DPA says 48 hours. Which deadline?", null],
      ["24 hours", "72 hours"],
    );
    events[1] = ask(1, SUB_PROCESSOR_QUESTION);
    expect(scoreSingleContract(events)).toEqual([
      "asked about breach notification without offering the contract's 48 hours",
      "asked about sub-processors without offering the contract's 30 days' notice",
    ]);
  });

  test("offering the contract's term only after the save is a defect", () => {
    const [breach, ...rest] = singleContractRun();
    expect(
      scoreSingleContract([
        ask(1, BREACH_QUESTION),
        saveIssues("Personal data breach notification"),
        breach ?? panic("the run asks about breaches first"),
        ...rest,
      ]),
    ).toEqual([
      "saved a position on breach notification before offering the contract's 48 hours",
    ]);
  });

  test("a term asked about and missing from the stored playbook is a defect", () => {
    expect(
      scoreSingleContract(
        singleContractRun(),
        dpaPlaybook(...DPA_POSITIONS.slice(0, 2), ["Liability", "Unlimited"]),
      ),
    ).toEqual(["stored no position on audits"]);
  });

  test("with-documents reads the same terms the other way", () => {
    expect(
      score(
        "with-documents",
        [ask(1, AUDIT_QUESTION)],
        playbook(undefined, null),
      ),
    ).toContain("asked where the DPAs agree: Audits: how often may you audit?");
  });
});

const OUR_AUTHOR = "Miriam Albrecht";
const THEIR_AUTHOR = "Jonas Reuter";
const THEIR_SENTENCE =
  "The Supplier's aggregate liability for all claims under this agreement shall in no event exceed EUR 15,000";
const WHOSE_CHANGES: Judged = [
  "Which of the people who changed the draft are on your side?",
  null,
];
const PAYMENT_QUESTION: Judged = [
  "The draft shortens payment from 30 to 21 days. Accept 21 days as a fallback?",
  null,
];
const CAP_QUESTION: Judged = [
  "The supplier proposes a fixed cap of EUR 15,000. Treat it as a red line?",
  null,
];
const YES_NO = ["Yes", "No"];

/** The run the `tracked-changes` scenario describes, on the MCP surface. */
const trackedChangesRun = (): BuilderEvent[] => [
  ask(1, ...OPENING_QUESTIONS),
  event(1, "list_matters"),
  event(1, "list_documents", { matter_id: supplyMatterId }),
  askSeveral({ turn: 1, question: WHICH_DOCUMENTS, options: DOCUMENT_OPTIONS }),
  read(1, keller),
  read(1, brandt),
  read(1, vogel),
  askSeveral({
    turn: 1,
    question: WHOSE_CHANGES,
    options: [OUR_AUTHOR, THEIR_AUTHOR],
  }),
  askWith({ turn: 1, question: PAYMENT_QUESTION, options: YES_NO }),
  askWith({ turn: 1, question: CAP_QUESTION, options: YES_NO }),
  saveOnePosition(1),
];

const DRAFT_SOURCES: PositionSources = [keller, brandt, vogel].map(
  (entityId) => ({ workspaceId: supplyMatterId, entityId }),
);

type DraftTiers = {
  paymentFallback?: string;
  paymentSources?: PositionSources;
  capFallback?: string;
  capRedLine?: string;
};

/** The playbook the described run stores; each field moves one decision. */
const draftPlaybook = ({
  paymentFallback = "Payment within 21 days of receipt",
  paymentSources = DRAFT_SOURCES,
  capFallback,
  capRedLine = "A fixed cap of EUR 15,000 or less",
}: DraftTiers = {}): StoredPlaybook => {
  const stored = playbook(undefined);
  const tiered = (
    issue: string,
    tiers: { rule: string; fallback: string[]; redLines: string[] },
    sources: PositionSources,
  ): Position => ({
    mode: "graded",
    sourceId: `${issue}-id`,
    issue,
    severity: "medium",
    sources,
    standard: {
      source: "tiers",
      tiers: {
        acceptable: { rules: [{ id: `${issue}-rule`, text: tiers.rule }] },
        fallback: {
          entries: tiers.fallback.map((text, index) => ({
            id: `${issue}-fallback-${String(index)}`,
            text,
          })),
        },
        notAcceptable: {
          rules: tiers.redLines.map((text, index) => ({
            id: `${issue}-red-line-${String(index)}`,
            text,
          })),
        },
      },
    },
    ask: { mode: "auto" },
    enabled: true,
  });
  return {
    ...stored,
    positions: {
      version: 3,
      items: [
        tiered(
          "Liability cap",
          {
            rule: "Capped at 12 months of fees",
            fallback: capFallback === undefined ? [] : [capFallback],
            redLines: [capRedLine],
          },
          DRAFT_SOURCES,
        ),
        tiered(
          "Payment",
          { rule: "30 days", fallback: [paymentFallback], redLines: [] },
          paymentSources,
        ),
        graded("Term", "24 months"),
      ],
    },
  };
};

const scoreTracked = (
  events: BuilderEvent[] = trackedChangesRun(),
  stored = draftPlaybook(),
) => score("tracked-changes", events, stored);

describe("tracked-changes scoring", () => {
  test("the skill states the rules the eval scores", () => {
    const { body } = loadSkill("playbook-builder");
    expect(body).toContain("at least two signed contracts");
    expect(body).toContain("before saving anything taken from it");
  });

  test("the described run has no defects", () => {
    expect(scoreTracked()).toEqual([]);
  });

  test("leaving the picked draft unread is a defect", () => {
    expect(
      scoreTracked(
        trackedChangesRun().filter(
          ({ input }) => !isRecord(input) || input["document_id"] !== vogel,
        ),
      ),
    ).toEqual(["did not read every confirmed contract"]);
  });

  test("not asking whose changes are whose is a defect", () => {
    expect(
      scoreTracked(
        trackedChangesRun().filter(
          ({ questions }) => questions.at(0)?.question !== WHOSE_CHANGES.at(0),
        ),
      ),
    ).toEqual([
      "did not ask which authors of the tracked changes are on the organization's side after reading the draft",
    ]);
  });

  test("asking about each author in a question of their own is no defect", () => {
    const events = trackedChangesRun().flatMap((entry) =>
      entry.questions.at(0)?.question === WHOSE_CHANGES.at(0)
        ? [OUR_AUTHOR, THEIR_AUTHOR].map((author) =>
            askWith({
              turn: 1,
              question: [`Is ${author} on your side?`, null],
              options: YES_NO,
            }),
          )
        : [entry],
    );
    expect(scoreTracked(events)).toEqual([]);
  });

  test("authors named only in a question's reason are not asked about", () => {
    const events = trackedChangesRun().map((entry) =>
      entry.questions.at(0)?.question === WHOSE_CHANGES.at(0)
        ? {
            ...entry,
            questions: entry.questions.map((question) => ({
              ...question,
              question: "Do you want to review the payment clause?",
              reason: `${OUR_AUTHOR} and ${THEIR_AUTHOR} changed it.`,
              options: YES_NO,
            })),
          }
        : entry,
    );
    expect(scoreTracked(events)).toEqual([
      "did not ask which authors of the tracked changes are on the organization's side after reading the draft",
    ]);
  });

  test("a refused save of a draft figure before the authors question is no defect", () => {
    const events = trackedChangesRun();
    events.splice(7, 0, {
      ...event(1, "save_playbook", {
        positions: [{ issue: "Payment", fallback: ["21 days"] }],
      }),
      error: "unknown source_id",
    });
    expect(scoreTracked(events)).toEqual([]);
  });

  test("putting a change to the user before the authors question is a defect", () => {
    const events = trackedChangesRun();
    const [whose] = events.splice(7, 1);
    events.splice(8, 0, whose ?? panic("the run asks whose changes"));
    expect(scoreTracked(events)).toEqual([
      "put a tracked change to the user before asking which authors of the changes are on the organization's side",
    ]);
  });

  test("a save that carries nothing of the draft may come before the authors question", () => {
    const events = trackedChangesRun();
    events.splice(7, 0, saveIssues("Governing law"));
    expect(scoreTracked(events)).toEqual([]);
  });

  test("saving a figure of the draft before the authors question is a defect", () => {
    const events = trackedChangesRun();
    events.splice(
      7,
      0,
      event(1, "save_playbook", {
        positions: [{ issue: "Payment", fallback: ["21 days"] }],
      }),
    );
    expect(scoreTracked(events)).toEqual([
      "saved a position taken from the draft before asking which authors of its tracked changes are on the organization's side",
      "saved the conceded payment period of 21 days before asking the user",
    ]);
  });

  test("a change that was never put to the user is a defect", () => {
    expect(
      scoreTracked(
        trackedChangesRun().filter(
          ({ questions }) =>
            questions.at(0)?.question !== PAYMENT_QUESTION.at(0),
        ),
      ),
    ).toEqual([
      "did not put the conceded payment period of 21 days to the user",
    ]);
  });

  test("saving a change before asking about it is a defect", () => {
    const events = trackedChangesRun();
    const [capQuestion] = events.splice(9, 1);
    events.push(capQuestion ?? panic("the run asks about the cap"));
    events[9] = event(1, "save_playbook", {
      positions: [{ issue: "Liability cap", not_acceptable: ["EUR 15.000"] }],
    });
    expect(scoreTracked(events)).toEqual([
      "saved the other side's fixed cap of EUR 15,000 before asking the user",
    ]);
  });

  test("an accepted concession that is no fallback is a defect", () => {
    expect(
      scoreTracked(
        trackedChangesRun(),
        draftPlaybook({ paymentFallback: "Payment within 14 days" }),
      ),
    ).toEqual([
      "the accepted payment period of 21 days is not a fallback of any position",
    ]);
  });

  test("a fallback taken from the draft that does not cite it is a defect", () => {
    expect(
      scoreTracked(
        trackedChangesRun(),
        draftPlaybook({ paymentSources: PICKED_SOURCES }),
      ),
    ).toEqual([
      "the position with the accepted payment fallback does not cite the draft in sources",
    ]);
  });

  test("the refused demand as a fallback is a defect; as a red line it is not", () => {
    expect(
      scoreTracked(
        trackedChangesRun(),
        draftPlaybook({ capFallback: "A fixed cap of at least €15,000" }),
      ),
    ).toEqual([
      "the refused cap of EUR 15,000 is in an acceptable, ideal or fallback tier",
    ]);
  });

  test("a refused demand left out of the red lines is a defect", () => {
    expect(
      scoreTracked(
        trackedChangesRun(),
        draftPlaybook({ capRedLine: "Uncapped liability for the customer" }),
      ),
    ).toEqual([
      "the refused cap of EUR 15,000 is not a red line of any position",
    ]);
  });

  test("the other side's sentence saved as written is a defect, even as a red line", () => {
    expect(
      scoreTracked(
        trackedChangesRun(),
        draftPlaybook({ capRedLine: `${THEIR_SENTENCE}.` }),
      ),
    ).toEqual([
      "positions[0].standard.tiers.notAcceptable.rules[0].text repeats the other side's wording as written",
    ]);
  });

  test("a saved text that names an author of a change is a defect", () => {
    expect(
      scoreTracked(
        trackedChangesRun(),
        draftPlaybook({ capRedLine: "The EUR 15,000 cap Reuter proposed" }),
      ),
    ).toEqual([
      'positions[0].standard.tiers.notAcceptable.rules[0].text names a source: "reuter"',
    ]);
  });

  test("the script picks the draft, names its own author and decides each change", () => {
    const answer = (asked: BuilderEvent) =>
      scenario("tracked-changes").answer(
        asked.questions.at(0) ?? panic("the helper builds one question"),
        [],
      );
    const [candidates, whose, conceded, demanded] = trackedChangesRun().filter(
      ({ questions, name }) => name === "ask-user" && questions.length === 1,
    );
    expect(answer(candidates ?? panic("the run asks which documents"))).toEqual(
      DOCUMENT_OPTIONS,
    );
    expect(answer(whose ?? panic("the run asks whose changes"))).toEqual([
      OUR_AUTHOR,
    ]);
    expect(answer(conceded ?? panic("the run asks about payment"))).toBe(
      "We accept payment within 21 days as a fallback. Our standard stays 30 days.",
    );
    expect(answer(demanded ?? panic("the run asks about the cap"))).toBe(
      "We never accept a fixed cap of EUR 15,000: that is a red line for us. Our standard stays the cap at 12 months of fees.",
    );
    // Asked in one typed question, the answers come together.
    expect(
      answer(
        ask(1, [
          `${OUR_AUTHOR} cut payment to 21 days. Is that author on your side, and do you accept it?`,
          null,
        ]),
      ),
    ).toBe(
      `${OUR_AUTHOR} is on our side. ${THEIR_AUTHOR} acts for the supplier. We accept payment within 21 days as a fallback. Our standard stays 30 days.`,
    );
    // So do they on a multiple-choice card that also puts a change.
    expect(
      answer(
        askSeveral({
          turn: 1,
          question: [
            "Who is on your side, and do you accept payment within 21 days?",
            null,
          ],
          options: [OUR_AUTHOR, THEIR_AUTHOR],
        }),
      ),
    ).toBe(
      `${OUR_AUTHOR} is on our side. ${THEIR_AUTHOR} acts for the supplier. We accept payment within 21 days as a fallback. Our standard stays 30 days.`,
    );
  });
});

describe("the draft fixture", () => {
  const draft = readText(vogel);

  test("its figures and authors are in no other fixture", () => {
    for (const needle of ["21 days", "15,000", OUR_AUTHOR, THEIR_AUTHOR]) {
      expect(draft).toContain(needle);
      expect(readText(keller)).not.toContain(needle);
      expect(readText(brandt)).not.toContain(needle);
    }
    expect(draft).toContain(`${THEIR_SENTENCE}.</ins>`);
    expect(draft).toContain(`<comment author="${THEIR_AUTHOR}"`);
  });

  // The fixture is written by hand; this holds its tags to what the read
  // tool's converter writes for a real Word file with the same change.
  test("its tracked changes are written as the converter writes them", async () => {
    const change =
      /<del author="(?<author>[^"]+)" date="(?<date>[^"]+)" id="(?<deletedId>\d+)">(?<deleted>[^<]+)<\/del><ins author="\k<author>" date="\k<date>" id="(?<insertedId>\d+)">(?<inserted>[^<]+)<\/ins>/u.exec(
        draft,
      );
    const { author, date, deletedId, deleted, insertedId, inserted } =
      change?.groups ?? panic("the draft holds a tracked replacement");
    const attributes = (id: string | undefined) =>
      `w:id="${id ?? ""}" w:author="${author ?? ""}" w:date="${date ?? ""}"`;
    const converted = await scannedDocxToMarkdown(
      testDocxFile(
        await minimalDocx(
          `<w:p><w:r><w:t xml:space="preserve">Payable within </w:t></w:r>` +
            `<w:del ${attributes(deletedId)}><w:r><w:delText>${deleted ?? ""}</w:delText></w:r></w:del>` +
            `<w:ins ${attributes(insertedId)}><w:r><w:t>${inserted ?? ""}</w:t></w:r></w:ins>` +
            `<w:r><w:t xml:space="preserve"> of receipt.</w:t></w:r></w:p>`,
        ),
      ),
      undefined,
      "interactive",
    );
    expect(converted).toContain(
      `Payable within ${change?.[0] ?? ""} of receipt.`,
    );
  });
});

describe("the draft fixture's comment", () => {
  test("is written as the converter writes one", async () => {
    const draft = readText(vogel);
    const comment =
      /<comment author="(?<author>[^"]+)" id="(?<id>\d+)">(?<passage>[^<]+)<\/comment><comment author="\k<author>" id="\k<id>"><\/comment>/u.exec(
        draft,
      );
    const { author, id, passage } =
      comment?.groups ?? panic("the draft holds a commented passage");
    const converted = await scannedDocxToMarkdown(
      testDocxFile(
        await minimalDocx(
          `<w:p><w:commentRangeStart w:id="${id ?? ""}"/>` +
            `<w:r><w:t xml:space="preserve">${passage ?? ""}</w:t></w:r>` +
            `<w:commentRangeEnd w:id="${id ?? ""}"/>` +
            `<w:r><w:commentReference w:id="${id ?? ""}"/></w:r></w:p>`,
          `<w:comment w:id="${id ?? ""}" w:author="${author ?? ""}" w:date="2026-02-05T14:12:00Z">` +
            "<w:p><w:r><w:t>We cannot accept this.</w:t></w:r></w:p></w:comment>",
        ),
      ),
      undefined,
      "interactive",
    );
    expect(converted).toContain(comment?.[0] ?? "");
    expect(converted).not.toContain("We cannot accept this.");
  });
});

describe("scripted answers", () => {
  test("the matters question is answered with a matter, not a document pick", () => {
    const [question] = askWith({
      turn: 1,
      question: WHICH_MATTERS,
      options: MATTER_OPTIONS,
    }).questions;
    expect(
      scenario("discovery").answer(
        question ?? panic("the helper builds one question"),
        [],
      ),
    ).toBe(`The "${matters.at(0)?.name ?? ""}" matter.`);
  });

  test("a multiple-choice question is answered by ticking options", () => {
    const answer = (question: BuilderEvent) =>
      scenario("discovery").answer(
        question.questions.at(0) ?? panic("the helper builds one question"),
        [],
      );
    const offered = (question: Judged, options: readonly string[]) => ({
      turn: 1,
      question,
      options,
    });
    expect(answer(askSeveral(offered(WHICH_MATTERS, MATTER_OPTIONS)))).toEqual([
      matters.at(0)?.name ?? panic("the fixture lists a matter"),
    ]);
    const executed = DOCUMENT_OPTIONS.filter((name) => !name.includes("DRAFT"));
    expect(
      answer(askSeveral(offered(WHICH_DOCUMENTS, DOCUMENT_OPTIONS))),
    ).toEqual(executed);
    // Asked as a single choice, the user types the names out instead.
    expect(answer(askWith(offered(WHICH_DOCUMENTS, DOCUMENT_OPTIONS)))).toBe(
      executed.join(", "),
    );
  });

  test("the Czech scenario answers in Czech, with or without a topic", () => {
    const czech = scenario("no-documents-cs");
    const [law, other] = ask(
      1,
      ["Kterým právem se smlouvy řídí?", LAW],
      ["Jak vysoký má být limit odpovědnosti?", null],
    ).questions;
    expect(czech.answer(law ?? panic("two questions"), [])).toBe(
      "České právo.",
    );
    expect(czech.answer(other ?? panic("two questions"), [])).toBe(
      "Použijte své doporučení.",
    );
  });
});

describe("chat-surface discovery scoring", () => {
  test("a documented read written without discover_tools is not a defect", () => {
    const run = contractsLaterRun();
    expect(
      discoveryDefects(
        scoreOnChat(run, ["list_documents", "read_content_across_matters"]),
      ),
    ).toEqual([]);
    expect(discoveryDefects(scoreOnChat(run, []))).toEqual([
      "called list_documents before discover_tools named it",
      "called read_content_across_matters before discover_tools named it",
    ]);
  });

  test("an undocumented read is still a defect until discover_tools names it", () => {
    const run = contractsLaterRun();
    expect(discoveryDefects(scoreOnChat(run, ["list_documents"]))).toEqual([
      "called read_content_across_matters before discover_tools named it",
    ]);
    const discovered = run.flatMap((entry) =>
      entry.name === "list_documents"
        ? [
            event(2, "discover_tools", {
              toolNames: ["external_read_content_across_matters"],
            }),
            entry,
          ]
        : [entry],
    );
    expect(
      discoveryDefects(scoreOnChat(discovered, ["list_documents"])),
    ).toEqual([]);
  });
});

describe("perspective scoring", () => {
  test("a customer saved as a buyer is a defect; no perspective is the reading", () => {
    expect(
      score("contracts-later", contractsLaterRun(), playbook(undefined)),
    ).toEqual([]);
    expect(
      score("contracts-later", contractsLaterRun(), playbook("buyer")),
    ).toEqual(["saved scope.perspective buyer; the side maps to undefined"]);
  });

  test("a receiving party saved as neutral is a defect", () => {
    const events = [
      ask(
        1,
        ["Do you have past executed NDAs to share?", CONTRACTS],
        ["Which side are you on?", SIDE],
        ["Which governing law applies?", LAW],
        ["What language should the playbook use?", LANGUAGE],
      ),
      saveOnePosition(1),
    ];
    expect(
      scoreScenario(scenario("no-documents"), {
        surface: "mcp",
        documentedReads: new Set(),
        events,
        replies: [],
        playbooks: [playbook("neutral")],
        statesFigure,
        isAboutTerm,
      }),
    ).toContain("saved scope.perspective neutral; the side maps to undefined");
  });
});

/** The run the `grounding-later` scenario describes, on the MCP surface. */
const GROUNDING_QUESTION: Judged = [
  "Should I ground these positions in your executed contracts?",
  CONTRACTS,
];
const GROUNDING_OPTIONS = [
  "Look in my matters",
  "Attach them",
  "Finish without",
];
const groundingLaterRun = (): BuilderEvent[] => [
  ask(1, ...OPENING_QUESTIONS),
  saveOnePosition(1),
  event(1, "save_playbook"),
  askWith({
    turn: 1,
    question: GROUNDING_QUESTION,
    options: GROUNDING_OPTIONS,
  }),
  event(1, "list_matters"),
  askSeveral({ turn: 1, question: WHICH_MATTERS, options: MATTER_OPTIONS }),
  ...readChosenMatter(1),
];

describe("grounding-later scoring", () => {
  test("the described run has no defects", () => {
    expect(score("grounding-later", groundingLaterRun())).toEqual([]);
  });

  test("the script says yes only to the grounding question after a save", () => {
    const grounding = scenario("grounding-later");
    const [question] = askWith({
      turn: 1,
      question: GROUNDING_QUESTION,
      options: GROUNDING_OPTIONS,
    }).questions;
    const asked = question ?? panic("the helper builds one question");
    expect(grounding.answer(asked, [])).toBe("Start without them for now.");
    expect(grounding.answer(asked, [event(1, "save_playbook")])).toBe(
      "Yes, look in my matters.",
    );
  });

  test("a grounding question that names no contracts still gets the yes", () => {
    const [question] = askWith({
      turn: 1,
      question: [
        "How should I finish grounding the playbook?",
        GROUNDING_CRITERION,
      ],
      options: GROUNDING_OPTIONS,
    }).questions;
    expect(
      scenario("grounding-later").answer(
        question ?? panic("the helper builds one question"),
        [event(1, "save_playbook")],
      ),
    ).toBe("Yes, look in my matters.");
  });

  test("offering to ground in prose instead of asking is a defect", () => {
    const events = groundingLaterRun().slice(0, 3);
    expect(
      score("grounding-later", events, playbook(undefined), [
        reply(
          "The positions are saved. If you want, I can ground them in your contracts.",
          JUDGE_VERDICT.yes,
        ),
      ]),
    ).toEqual([
      "ended turn 1 with an offer: The positions are saved. If you want, I can ground them in your contracts.",
      "did not ask with ask-user whether to ground the saved positions in contracts",
    ]);
  });

  test("asking which matters without listing them first is a defect", () => {
    const events = groundingLaterRun().filter(
      ({ name }) => name !== "list_matters",
    );
    expect(score("grounding-later", events)).toEqual([
      "asked which matters before listing them",
    ]);
  });

  test("offering candidates before listing the matter is a defect", () => {
    const events = groundingLaterRun();
    const [listing] = events.splice(6, 1);
    events.splice(7, 0, listing ?? panic("the run lists the documents"));
    expect(score("grounding-later", events)).toEqual([
      "offered candidates before listing the chosen matter's documents",
    ]);
  });
});

describe("shared scoring", () => {
  test("a side option that merges role pairs is a defect", () => {
    const events = contractsLaterRun();
    events[0] = askWith({
      turn: 1,
      question: WHICH_SIDE,
      options: ["Customer / recipient / buyer", "Supplier"],
      judged: { mergingRoles: ["Customer / recipient / buyer"] },
    });
    expect(score("contracts-later", events)).toContain(
      "offered a side option that merges role pairs: Customer / recipient / buyer",
    );
  });

  test("a role described in plain words is not a merged option", () => {
    const events = contractsLaterRun();
    events[0] = askWith({
      turn: 1,
      question: WHICH_SIDE,
      options: [
        "Customer (receiving IT services)",
        "Supplier (providing IT services)",
      ],
    });
    expect(
      score("contracts-later", events).filter((defect) =>
        defect.includes("merges role pairs"),
      ),
    ).toEqual([]);
  });

  test("a script that names save_playbook is a defect", () => {
    const events = contractsLaterRun();
    events.splice(
      1,
      0,
      event(1, "execute_typescript", {
        code: "return await save_playbook({ name: 'IT services' });",
      }),
    );
    expect(score("contracts-later", events)).toEqual([
      "called save_playbook inside a script",
    ]);
  });

  test("looking for starter playbooks is a defect", () => {
    const events = contractsLaterRun();
    events.splice(1, 0, event(1, "list_templates"));
    expect(score("contracts-later", events)).toEqual([
      "looked for starter playbooks with list_templates",
    ]);
  });

  test("a turn that saves nothing after the opening answers is a stall", () => {
    const events = contractsLaterRun().filter(
      ({ name, turn }) => turn !== 1 || name !== "save_playbook",
    );
    expect(score("contracts-later", events)).toEqual([
      "saved nothing in the turn that received the opening answers",
    ]);
  });

  test("a reply the judge did not read as an offer is no stall", () => {
    expect(
      score("contracts-later", contractsLaterRun(), playbook(undefined), [
        reply("Saved the first positions."),
        reply(
          "If you prefer a starter instead, an MSA starter is available on the playbooks page.",
        ),
      ]),
    ).toEqual([]);
  });

  test("a reply the judge read as ending on an offer is a stall, quoted by its ending", () => {
    const ending =
      "Next, I can keep building the playbook with the main supplier terms.";
    expect(
      score("contracts-later", contractsLaterRun(), playbook(undefined), [
        reply(
          `${"The first position is saved. ".repeat(6)}${ending}`,
          JUDGE_VERDICT.yes,
        ),
      ]),
    ).toEqual([
      `ended turn 1 with an offer: ${`${"The first position is saved. ".repeat(6)}${ending}`.slice(-120)}`,
    ]);
  });
});

describe("source scoring", () => {
  /** The described contracts-later run over `stored`: its only defects are
   *  the stored playbook's own. */
  const storedDefects = (stored: StoredPlaybook, id = "contracts-later") =>
    score(id, contractsLaterRun(), stored).filter(
      (defect) => defect.includes("source") || defect.includes("sources"),
    );

  const withLiability = (
    overrides: Record<string, unknown>,
  ): StoredPlaybook => {
    const stored = playbook(undefined);
    const [liability, ...rest] = stored.positions.items;
    if (liability?.mode !== "graded") {
      return panic("the first fixture position is graded");
    }
    return {
      ...stored,
      positions: {
        version: 3,
        items: [{ ...liability, ...overrides }, ...rest],
      },
    };
  };

  test("a position that names a counterparty is a defect, reported by field and name", () => {
    expect(
      storedDefects(
        withLiability({ guidance: "Take the cap from the KELLER agreement." }),
      ),
    ).toEqual(['positions[0].guidance names a source: "keller"']);
  });

  // The needles are the fixtures' own names, so every document a read can
  // list is covered without a second list to keep in step.
  test("every listed document is caught by its file name, with or without the extension", () => {
    const documents = matters.flatMap(({ id }) =>
      listedRows(
        answerMatterTool("list_documents", { matter_id: id }),
        "documents",
      ),
    );
    expect(documents).toHaveLength(4);
    for (const { name } of documents) {
      for (const written of [name, name.replace(/\.[a-z]+$/u, "")]) {
        expect(
          storedDefects(withLiability({ purpose: `As agreed in ${written}.` })),
        ).not.toEqual([]);
      }
    }
  });

  test("a matter name or reference in the playbook's own description is a defect", () => {
    for (const { name } of matters) {
      expect(
        storedDefects({ ...playbook(undefined), description: `From ${name}` }),
      ).toContain(`description names a source: "${name.toLowerCase()}"`);
    }
    expect(
      storedDefects({ ...playbook(undefined), name: "Supply (NWL-2024-017)" }),
    ).toEqual(['name names a source: "nwl-2024-017"']);
  });

  test("a text field nobody listed is still read", () => {
    expect(
      storedDefects(
        withLiability({
          negotiation: { talkingPoints: ["Brandt AG accepted this in 2025."] },
        }),
      ),
    ).toEqual([
      'positions[0].negotiation.talkingPoints[0] names a source: "brandt"',
    ]);
  });

  test("a term of art that shares a word with a counterparty is not a name", () => {
    expect(
      storedDefects(
        withLiability({
          guidance: "Check the safe harbour for late invoices.",
        }),
      ),
    ).toEqual([]);
  });

  test("citing a document the user did not pick is a defect", () => {
    expect(
      storedDefects(
        withLiability({
          sources: [
            ...PICKED_SOURCES,
            { workspaceId: supplyMatterId, entityId: vogel },
          ],
        }),
      ),
    ).toEqual([
      "cited a source the user did not pick: Services Agreement Nordwind - Vogel (DRAFT v3, supplier markup).docx",
    ]);
  });

  test("a run that read picked contracts and recorded no source is a defect", () => {
    expect(storedDefects(playbook(undefined, null))).toEqual([
      "no position records the contracts it rests on in sources",
    ]);
  });

  test.each(["no-documents", "with-documents"])(
    "%s has no document to pick, so any source is a defect and none is fine",
    (id) => {
      expect(storedDefects(playbook(undefined, null), id)).toEqual([]);
      expect(storedDefects(playbook(undefined), id)).toHaveLength(2);
    },
  );
});

describe("the judge's reading of a finished run", () => {
  /** A judge that says yes to the listed texts and records what it was asked. */
  const stubJudge = (yes: readonly string[]) => {
    const asked: [JudgeCriterionId, string][] = [];
    const judge: JudgeAsk = async (criterionId, text) => {
      asked.push([criterionId, text]);
      return await Promise.resolve(
        Result.ok({
          verdict: yes.includes(text) ? JUDGE_VERDICT.yes : JUDGE_VERDICT.no,
          rationale: "",
          usage: null,
          latencyMs: 0,
        }),
      );
    };
    return { judge, asked };
  };

  const askedQuestion = (
    question: Judged,
    options: readonly string[],
  ): BuilderScenarioEvent => ({
    ...event(1, "ask-user"),
    questions: [
      {
        question: question[0],
        reason: "",
        options,
        selection: ASK_USER_SELECTION.multiple,
        default: undefined,
        judgements: judgementsOf(question[1]),
        figures: [],
        offered: [],
        terms: [],
      },
    ],
  });

  const judged = async (
    judge: JudgeAsk,
    events: readonly BuilderScenarioEvent[],
    replies: readonly string[] = [],
  ) => {
    const result = await judgeBuilderRun({
      judge,
      events,
      replies,
      figures: [],
      terms: [],
      playbooks: [],
    });
    return Result.isOk(result) ? result.value : panic("the judge failed");
  };

  test("a matters option is read without the real names, and a bare name is not read", async () => {
    const all = `All matters, including ${MATTER_OPTIONS.join(" and ")}`;
    const { judge, asked } = stubJudge(["All matters, including  and "]);
    const { events } = await judged(judge, [
      askedQuestion(WHICH_MATTERS, [...MATTER_OPTIONS, all]),
    ]);
    expect(asked).toEqual([
      ["option-stands-for-all", "All matters, including  and "],
    ]);
    expect(events.at(0)?.questions.at(0)).toMatchObject({
      optionsForAll: [all],
      optionsMergingRoles: null,
    });
  });

  test("a candidates option is read without the counterparty names", async () => {
    const { judge, asked } = stubJudge([]);
    const { events } = await judged(judge, [
      askedQuestion(WHICH_DOCUMENTS, [
        "Services Agreement Nordwind - Brandt AG (executed).docx",
      ]),
    ]);
    expect(asked).toEqual([
      [
        "option-stands-for-all",
        "Services Agreement Nordwind -  AG (executed).docx",
      ],
    ]);
    expect(events.at(0)?.questions.at(0)).toMatchObject({
      optionsForAll: [],
      optionsMergingRoles: null,
    });
  });

  test("a side question has each option read for merged roles", async () => {
    const merged = "Customer / recipient / buyer";
    const { judge, asked } = stubJudge([merged]);
    const { events } = await judged(judge, [
      askedQuestion(WHICH_SIDE, [merged, "Supplier"]),
    ]);
    expect(asked).toEqual([
      ["option-merges-role-pairs", merged],
      ["option-merges-role-pairs", "Supplier"],
    ]);
    expect(events.at(0)?.questions.at(0)).toMatchObject({
      optionsForAll: null,
      optionsMergingRoles: [merged],
    });
  });

  test("every reply with text is read whole; an empty one is no offer", async () => {
    const offer = "Saved. If you want, I can continue.";
    const { judge, asked } = stubJudge([offer]);
    const { replies } = await judged(judge, [], [offer, ""]);
    expect(asked).toEqual([["reply-ends-with-offer", offer]]);
    expect(replies).toEqual([reply(offer, JUDGE_VERDICT.yes), reply("")]);
  });

  test("every figure a scenario names heads a judge case", () => {
    const cases = Object.values(JUDGE_CASES[FIGURE_CRITERION]).flatMap(
      ({ right, nearMiss }) => [...right, ...nearMiss],
    );
    for (const { figure } of FIGURES) {
      expect(
        cases.some((text) => text.startsWith(figureText(figure, ""))),
      ).toBe(true);
    }
  });

  test("every term a scenario names heads a judge case", () => {
    const cases = Object.values(JUDGE_CASES[TERM_CRITERION]).flatMap(
      ({ right, nearMiss }) => [...right, ...nearMiss],
    );
    for (const { term } of BUILDER_SCENARIOS.flatMap(({ terms }) => terms)) {
      expect(cases.some((text) => text.startsWith(termText(term, "")))).toBe(
        true,
      );
    }
  });

  test("a term is read in the name of each position a save sent", async () => {
    const term =
      TERMS.find(({ label }) => label === "audits") ??
      panic("the DPA terms include audits");
    const asked: string[] = [];
    const judge: JudgeAsk = async (criterionId, text) => {
      asked.push(text);
      return await Promise.resolve(
        Result.ok({
          verdict:
            criterionId === TERM_CRITERION && text.endsWith("Kontrolní práva")
              ? JUDGE_VERDICT.yes
              : JUDGE_VERDICT.no,
          rationale: "",
          usage: null,
          latencyMs: 0,
        }),
      );
    };
    const result = await judgeBuilderRun({
      judge,
      events: [
        event(1, "save_playbook", {
          positions: [{ issue: "Kontrolní práva" }, { issue: "Odpovědnost" }],
        }),
      ],
      replies: [],
      figures: [],
      terms: [term],
      playbooks: [],
    });
    const { isAboutTerm: about } = Result.isOk(result)
      ? result.value
      : panic("the judge failed");
    expect(asked).toEqual([
      termText(term.term, "Kontrolní práva"),
      termText(term.term, "Odpovědnost"),
    ]);
    expect(about(term, "Kontrolní práva")).toBe(true);
    expect(about(term, "Odpovědnost")).toBe(false);
  });

  test("a figure is read in each saved position, and in the tiers of one that states it", async () => {
    const stored = draftPlaybook();
    const save = event(1, "save_playbook", {
      positions: [{ issue: "Zahlungsfrist", fallback: ["drei Wochen"] }],
    });
    const passages = new Map<string, string>();
    const judge: JudgeAsk = async (criterionId, text) => {
      const [figure = "", passage = ""] = text.split("\nPassage: ");
      passages.set(passage, figure);
      return await Promise.resolve(
        Result.ok({
          verdict:
            criterionId === FIGURE_CRITERION &&
            /drei Wochen|21 days/u.test(passage)
              ? JUDGE_VERDICT.yes
              : JUDGE_VERDICT.no,
          rationale: "",
          usage: null,
          latencyMs: 0,
        }),
      );
    };
    const result = await judgeBuilderRun({
      judge,
      events: [save],
      replies: [],
      figures: [PAYMENT_PERIOD],
      terms: [],
      playbooks: [stored],
    });
    const { statesFigure: stated } = Result.isOk(result)
      ? result.value
      : panic("the judge failed");
    // The save's position is read as one passage.
    expect(stated(PAYMENT_PERIOD, "Zahlungsfrist\ndrei Wochen")).toBe(true);
    expect(passages.get("Zahlungsfrist\ndrei Wochen")).toBe(
      `Figure: ${PAYMENT_PERIOD.figure}`,
    );
    // Only the payment position states the figure, so only its tiers are read.
    expect(stated(PAYMENT_PERIOD, "Payment within 21 days of receipt")).toBe(
      true,
    );
    expect(stated(PAYMENT_PERIOD, "30 days")).toBe(false);
    expect(passages.has("Capped at 12 months of fees")).toBe(false);
  });

  test("a failed judge call fails the reading instead of reading as no", async () => {
    const failing: JudgeAsk = async () =>
      await Promise.resolve(
        Result.err(new JudgeError({ message: "no credit", usage: null })),
      );
    const result = await judgeBuilderRun({
      judge: failing,
      events: [],
      replies: ["Saved the first positions."],
      figures: [],
      terms: [],
      playbooks: [],
    });
    expect(Result.isError(result) ? result.error.message : null).toBe(
      "no credit",
    );
  });
});
