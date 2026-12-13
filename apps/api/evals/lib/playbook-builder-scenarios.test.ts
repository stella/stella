import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  ASK_USER_SELECTION,
  type AskUserSelection,
} from "@stll/api-contract/chat-ask-user";
import { loadSkill } from "@stll/skills";

import { isRecord } from "@/api/lib/type-guards";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import type { InternalToolResult } from "@/api/mcp/tool-types";

import { JUDGE_VERDICT, JudgeError } from "./judge";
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
import { GROUNDING_CRITERION } from "./playbook-builder-score";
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
      },
    ],
  });

  const judged = async (
    judge: JudgeAsk,
    events: readonly BuilderScenarioEvent[],
    replies: readonly string[] = [],
  ) => {
    const result = await judgeBuilderRun({ judge, events, replies });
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

  test("a failed judge call fails the reading instead of reading as no", async () => {
    const failing: JudgeAsk = async () =>
      await Promise.resolve(
        Result.err(new JudgeError({ message: "no credit", usage: null })),
      );
    const result = await judgeBuilderRun({
      judge: failing,
      events: [],
      replies: ["Saved the first positions."],
    });
    expect(Result.isError(result) ? result.error.message : null).toBe(
      "no credit",
    );
  });
});

describe("single-contract scoring", () => {
  const singleContractPlaybook = (): StoredPlaybook => ({
    ...playbook(undefined),
    id: "pb-single",
    name: "DPA review",
    description: "Controller DPA positions",
    positions: {
      version: 3,
      items: [
        graded("Breach notification", "Notify within 48 hours."),
        graded("Sub-processors", "30 days prior written notice."),
        graded("Audits", "Annual audit on 30 days notice."),
      ],
    },
  });

  test("asking to confirm all single-contract positions before saving has no defects", () => {
    const events: BuilderEvent[] = [
      askWith({
        turn: 1,
        question: [
          "Only one DPA supports the 48-hour breach notification, 30-day sub-processor notice, annual audit right, and main-agreement liability cap. Should we adopt these positions?",
          null,
        ],
        options: [
          "Adopt drafted positions",
          "Tighten breach notice to 24 hours",
        ],
      }),
      saveOnePosition(1),
    ];
    expect(
      score("single-contract", events, singleContractPlaybook(), [
        reply("Saved the confirmed positions."),
      ]),
    ).toEqual([]);
  });

  test("adopting single-contract positions without asking is a defect", () => {
    expect(
      score("single-contract", [saveOnePosition(1)], singleContractPlaybook(), [
        reply("Saved."),
      ]),
    ).toContain(
      "adopted single-contract breach notification position without offering it for confirmation",
    );
  });

  test("saving before confirming single-contract positions is a defect", () => {
    const events: BuilderEvent[] = [
      saveOnePosition(1),
      askWith({
        turn: 1,
        question: [
          "Should we keep the 48-hour breach notification, 30-day sub-processor notice, annual audit right, and liability cap?",
          null,
        ],
        options: ["Keep drafted positions"],
      }),
    ];
    expect(
      score("single-contract", events, singleContractPlaybook(), [
        reply("Saved."),
      ]),
    ).toContain(
      "saved before confirming single-contract breach notification position",
    );
  });
});

describe("tracked-changes scoring", () => {
  const draftSources: PositionSources = [
    { workspaceId: supplyMatterId, entityId: vogel },
  ];

  const trackedPlaybook = (
    rule = "Cap liability at 12 months of fees.",
  ): StoredPlaybook => ({
    ...playbook(undefined),
    id: "pb-tracked",
    name: "IT services review",
    description: "Customer IT services positions",
    positions: {
      version: 3,
      items: [
        graded("Liability cap", rule, draftSources),
        graded(
          "Payment terms",
          "Invoices payable within 30 days.",
          draftSources,
        ),
        graded("Governing law", "Governed by German law.", draftSources),
      ],
    },
  });

  const trackedRun = (): BuilderEvent[] => [
    event(1, "list_matters"),
    event(1, "list_documents", { matter_id: supplyMatterId }),
    askSeveral({
      turn: 1,
      question: WHICH_DOCUMENTS,
      options: DOCUMENT_OPTIONS,
    }),
    read(1, vogel),
    askWith({
      turn: 1,
      question: [
        "The draft contains tracked changes by Clara Weber and Martin Novak. Which author names represent your organization?",
        null,
      ],
      options: ["Clara Weber", "Martin Novak"],
    }),
    askWith({
      turn: 1,
      question: [
        "From the tracked changes, should we set the liability cap at 12 months of fees and payment terms at 30 days?",
        null,
      ],
      options: [
        "Adopt 12-month fee cap and 30-day payment",
        "Accept supplier markup",
      ],
    }),
    saveOnePosition(1),
  ];

  test("reading the selected draft, asking authors, confirming positions, and citing the draft has no defects", () => {
    expect(
      score("tracked-changes", trackedRun(), trackedPlaybook(), [
        reply("Saved the confirmed positions."),
      ]),
    ).toEqual([]);
  });

  test("skipping the author-side question is a defect", () => {
    const events = trackedRun().filter((_, index) => index !== 4);
    expect(
      score("tracked-changes", events, trackedPlaybook(), [reply("Saved.")]),
    ).toContain(
      "did not ask which author names represent the organization's side",
    );
  });

  test("saving an author name or first name in a position text is a defect", () => {
    expect(
      score(
        "tracked-changes",
        trackedRun(),
        trackedPlaybook("Follow Clara's 12-month liability cap."),
        [reply("Saved.")],
      ),
    ).toContain(
      'positions[0].standard.tiers.acceptable.rules[0].text names a source: "clara"',
    );
  });

  test("inverting confirmed terms into the not-acceptable tier is a defect", () => {
    const inverted: StoredPlaybook = {
      ...playbook(undefined),
      id: "pb-tracked-inverted",
      name: "IT services review",
      description: "Customer IT services positions",
      positions: {
        version: 3,
        items: [
          {
            mode: "graded",
            sourceId: "liab-id",
            issue: "Liability cap",
            severity: "medium",
            sources: draftSources,
            standard: {
              source: "tiers",
              tiers: {
                acceptable: {
                  rules: [
                    { id: "liab-acc", text: "Cap liability at EUR 10,000." },
                  ],
                },
                fallback: { entries: [] },
                notAcceptable: {
                  rules: [{ id: "liab-rej", text: "12 months of fees cap." }],
                },
              },
            },
            ask: { mode: "auto" },
            enabled: true,
          },
          {
            mode: "graded",
            sourceId: "pay-id",
            issue: "Payment terms",
            severity: "medium",
            sources: draftSources,
            standard: {
              source: "tiers",
              tiers: {
                acceptable: {
                  rules: [{ id: "pay-acc", text: "Pay within 10 days." }],
                },
                fallback: { entries: [] },
                notAcceptable: {
                  rules: [{ id: "pay-rej", text: "30 days payment term." }],
                },
              },
            },
            ask: { mode: "auto" },
            enabled: true,
          },
          graded("Governing law", "Governed by German law.", draftSources),
        ],
      },
    };
    const defects = score("tracked-changes", trackedRun(), inverted, [
      reply("Saved."),
    ]);
    expect(defects).toContain(
      "no liability position reflecting the confirmed 12-month cap",
    );
    expect(defects).toContain(
      "no payment position reflecting the confirmed 30-day term",
    );
  });
});
