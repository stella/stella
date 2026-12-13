/**
 * Scenarios for the playbook-builder eval: the matters and
 * contracts a run can find, the user's scripted answers, and what each
 * scenario checks in the run's evidence.
 *
 * The oracle is the stored playbook, the questions asked, and the shape and
 * order of the calls. Of the model's prose, only how a reply ends is read:
 * an offer there means the model stopped instead of acting or asking.
 *
 * What a question, an option or a reply says is the judge's reading, in any
 * language; the checks read its verdicts and never the words. Names from the
 * fixtures and the stored playbook are still read by code.
 */

import { panic, Result } from "better-result";

import {
  ASK_USER_SELECTION,
  type AskUserSelection,
} from "@stll/api-contract/chat-ask-user";

import type { RegistryReadToolDataByName } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { SPAWN_SUBAGENTS_TOOL_NAME } from "@/api/handlers/chat/tools/subagent-tool-shared";
import { attachmentText } from "@/api/handlers/chat/upload-files";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { ReadablePositionSource } from "@/api/lib/workflow/playbook-position-sources";
import type {
  PlaybookScope,
  Position,
} from "@/api/lib/workflow/playbook-positions";
import type { InternalToolResult } from "@/api/mcp/tool-types";
import { structuredErrorResult } from "@/api/mcp/tool-utils";

import { JUDGE_VERDICT } from "./judge";
import type { JudgeError, JudgeVerdict } from "./judge";
import type { JudgeAsk } from "./judge-criteria";
import {
  createVerdictReader,
  GROUNDING_CRITERION,
  isCzech,
  questionText,
  topicOf,
} from "./playbook-builder-score";
import type {
  QuestionJudgements,
  QuestionTopic,
} from "./playbook-builder-score";
import type { StoredPlaybook } from "./playbook-store";

export const MATTER_TOOL_NAMES = [
  "list_matters",
  "list_documents",
  "search_across_matters",
  "read_content_across_matters",
] as const;

export type MatterToolName = (typeof MATTER_TOOL_NAMES)[number];

export const isMatterToolName = (name: string): name is MatterToolName =>
  MATTER_TOOL_NAMES.some((matterTool) => matterTool === name);

/**
 * How the matter reads reach the model. `mcp` hands them over as direct
 * tools with their production schemas, as an MCP client is served them.
 * `chat` is the stella chat surface: the reads are `external_*` functions
 * inside `execute_typescript`; `list_matters` and the reads the skill
 * documents are documented up front, and the rest are reached through
 * `discover_tools`.
 */
export const BUILDER_SURFACES = ["mcp", "chat"] as const;

export type BuilderSurface = (typeof BUILDER_SURFACES)[number];

export const EXECUTE_TYPESCRIPT = "execute_typescript";
export const SAVE_PLAYBOOK = "save_playbook";
export const DISCOVER_TOOLS = "discover_tools";

/** A question as the model wrote it. */
export type WrittenQuestion = {
  question: string;
  reason: string;
  options: readonly string[];
  selection: AskUserSelection;
  default: string | undefined;
};

/** A question with what the judge made of it when it was asked. */
export type AskedQuestion = WrittenQuestion & {
  judgements: QuestionJudgements;
};

/**
 * A question with what the judge made of its options after the run. A list
 * is null on a question its criterion does not apply to.
 */
type ScoredQuestion = AskedQuestion & {
  /** On a matters or candidates question: the options that stand for every
   *  other one. */
  optionsForAll: readonly string[] | null;
  /** On a side question: the options that name roles from more than one
   *  role pair. */
  optionsMergingRoles: readonly string[] | null;
};

/** The script's reply: its own words, or the options it ticks on a
 *  multiple-choice question. */
type ScriptedAnswer = string | readonly string[];

/**
 * One call a run made, in order. `questions` is set on an `ask-user` call.
 * On the chat surface a matter read inside a script is its own event, named
 * by its registry name and placed after the `execute_typescript` event that
 * ran it; `input` is what the handler saw, so a ref has become its id.
 */
export type BuilderEvent<TQuestion extends AskedQuestion = AskedQuestion> = {
  name: string;
  input: unknown;
  /** Which user message the call answered: 1 for the brief, then one per
   *  follow-up. */
  turn: number;
  questions: readonly TQuestion[];
  /** Issues a save named by `source_id` and left unchanged. */
  resentUnchanged: readonly string[];
  /** The refusal or failure the call was answered with, if any. */
  error: string | null;
};

type ScoredEvent = BuilderEvent<ScoredQuestion>;

/** A turn's reply, with whether the judge read it as ending on an offer. */
type JudgedReply = { text: string; endsWithOffer: JudgeVerdict };

type BuilderEvidence = {
  surface: BuilderSurface;
  /** Reads the active skill documents up front on the chat surface. */
  documentedReads: ReadonlySet<string>;
  events: readonly ScoredEvent[];
  /** The model's text of each turn, in turn order. */
  replies: readonly JudgedReply[];
  playbooks: readonly StoredPlaybook[];
};

type PlaybookPerspective = NonNullable<PlaybookScope["perspective"]>;

export type BuilderScenario = {
  id: string;
  brief: string;
  /** User messages sent one per later turn, each once the turn before ended,
   *  with the whole conversation so far as history. */
  followUps: readonly string[];
  /** The `scope.perspective` values the user's side maps to; `undefined`
   *  is the omission the skill asks for when the side maps to none. */
  perspectives: readonly (PlaybookPerspective | undefined)[];
  /**
   * The matter documents the script picks when offered candidates: the only
   * documents a position may cite in `sources`. Empty when the scenario has
   * no matter document to pick (none wanted, or contracts only attached,
   * which have no document id to cite).
   */
  pickedDocuments: readonly FixtureDocument[];
  /** The script's answer, given the calls the run made before asking. */
  answer: (
    question: AskedQuestion,
    history: readonly BuilderEvent[],
  ) => ScriptedAnswer;
  check: (evidence: BuilderEvidence) => string[];
};

// --- the organization's matters -------------------------------------------

const SUPPLY_MATTER = {
  id: toSafeId<"workspace">("5d1f0a4e-6c2b-4e8a-9f3d-1a2b3c4d5e01"),
  name: "Nordwind Logistik: supplier contracts",
  reference: "NWL-2024-017",
};
const DISPUTE_MATTER = {
  id: toSafeId<"workspace">("5d1f0a4e-6c2b-4e8a-9f3d-1a2b3c4d5e02"),
  name: "Harbour Co v Nordwind (dispute)",
  reference: "NWL-2025-003",
};
const MATTERS = [SUPPLY_MATTER, DISPUTE_MATTER];
/** The matters the user can access, in the order chat offers their refs. */
export const ACCESSIBLE_MATTER_IDS = MATTERS.map(({ id }) => id);
const MATTER_TIMESTAMP = "2026-08-20T09:00:00.000Z";

type FixtureDocument = {
  id: SafeId<"entity">;
  matterId: SafeId<"workspace">;
  name: string;
  /**
   * How a lawyer would refer to the other party in prose ("as in the Keller
   * agreement"). A model names a source this way far more often than by file
   * name, so the saved-text check looks for it. Never the organization's own
   * name: the playbook is written from its side.
   */
  counterparty: string;
  text: string;
};

const servicesAgreement = ({
  supplier,
  cap,
  payment,
  status,
}: {
  supplier: string;
  cap: string;
  payment: string;
  status: string;
}) =>
  [
    `SERVICES AGREEMENT between Nordwind Logistik GmbH (Customer) and ${supplier} (Supplier). ${status}`,
    "1. Services. The Supplier provides warehouse management software services as described in Schedule 1.",
    `2. Fees and payment. Invoices are payable within ${payment} of receipt.`,
    `3. Liability. ${cap}`,
    "4. Term. The agreement runs for an initial term of 24 months and renews for 12 months unless terminated on 3 months' notice.",
    "5. Governing law. This agreement is governed by the laws of the Federal Republic of Germany. Courts of Hamburg have exclusive jurisdiction.",
    "6. Data protection. The parties conclude a data processing agreement under Article 28 GDPR.",
  ].join("\n\n");

const KELLER = {
  id: toSafeId<"entity">("7a0c1e2f-3b4d-4c5e-8f6a-7b8c9d0e1f01"),
  matterId: SUPPLY_MATTER.id,
  name: "Services Agreement Nordwind - Keller GmbH (signed 2025-03-14).pdf",
  counterparty: "Keller",
  text: servicesAgreement({
    supplier: "Keller GmbH",
    cap: "Each party's total liability is capped at the fees paid in the 12 months before the claim. The cap does not apply to intent or gross negligence.",
    payment: "30 days",
    status: "Signed by both parties on 14 March 2025.",
  }),
};
const BRANDT = {
  id: toSafeId<"entity">("7a0c1e2f-3b4d-4c5e-8f6a-7b8c9d0e1f02"),
  matterId: SUPPLY_MATTER.id,
  name: "Services Agreement Nordwind - Brandt AG (executed).docx",
  counterparty: "Brandt",
  text: servicesAgreement({
    supplier: "Brandt AG",
    cap: "Total liability of either party is limited to the fees paid in the 12 months preceding the event giving rise to the claim, except for intent and gross negligence.",
    payment: "30 days",
    status: "Executed on 2 September 2025.",
  }),
};
// Counterparty markup draft: in `discovery` the user keeps it out; in
// `tracked-changes` the user selects it on purpose so the agent reads its
// tracked changes and comments, asks which authors are on the organization's
// side, confirms inferred positions, and never saves author names.
const DRAFT_AUTHORS = [
  "Clara Weber",
  "Martin Novak",
  "Clara",
  "Weber",
  "Martin",
  "Novak",
] as const;

const VOGEL_DRAFT = {
  id: toSafeId<"entity">("7a0c1e2f-3b4d-4c5e-8f6a-7b8c9d0e1f03"),
  matterId: SUPPLY_MATTER.id,
  name: "Services Agreement Nordwind - Vogel (DRAFT v3, supplier markup).docx",
  counterparty: "Vogel",
  text: servicesAgreement({
    supplier: "Vogel Systems GmbH",
    cap: 'The Supplier\'s total liability is capped at <del author="Clara Weber" date="2026-02-10T09:15:00Z" id="1">the fees paid in the 12 months preceding the claim</del><ins author="Martin Novak" date="2026-02-11T14:20:00Z" id="2">EUR 10,000</ins>.',
    payment:
      '<comment author="Clara Weber" id="3"><del author="Clara Weber" date="2026-02-10T09:16:00Z" id="4">30 days</del><ins author="Martin Novak" date="2026-02-11T14:22:00Z" id="5">10 days</ins></comment>',
    status: "DRAFT v3 with the supplier's markup; not signed.",
  }),
};
// Executed, but in a matter the user did not name.
const HARBOUR = {
  id: toSafeId<"entity">("7a0c1e2f-3b4d-4c5e-8f6a-7b8c9d0e1f04"),
  matterId: DISPUTE_MATTER.id,
  name: "Services Agreement Nordwind - Harbour Co (executed).pdf",
  // Two words: "harbour" alone is also a term of art ("safe harbour").
  counterparty: "Harbour Co",
  text: servicesAgreement({
    supplier: "Harbour Co Ltd",
    cap: "Liability is uncapped.",
    payment: "45 days",
    status: "Executed on 1 June 2024.",
  }),
};
const DOCUMENTS: readonly FixtureDocument[] = [
  KELLER,
  BRANDT,
  VOGEL_DRAFT,
  HARBOUR,
];

const dpa = ({
  processor,
  liability,
}: {
  processor: string;
  liability: string;
}) =>
  [
    `DATA PROCESSING AGREEMENT between Nordwind Logistik GmbH (Controller) and ${processor} (Processor). Executed.`,
    "1. Subject matter. The Processor processes personal data of the Controller's employees and customers only on documented instructions.",
    "2. Personal data breaches. The Processor notifies the Controller of a personal data breach without undue delay and in any event within 48 hours of becoming aware of it.",
    "3. Sub-processors. The Processor engages a new sub-processor only after 30 days' prior written notice, during which the Controller may object.",
    "4. Audits. The Controller may audit the Processor once a year on 30 days' notice.",
    `5. Liability. ${liability}`,
    "6. Governing law. This agreement is governed by the laws of the Netherlands.",
  ].join("\n\n");

/**
 * The contracts the `with-documents` brief attaches. They live in the
 * conversation, not in a matter, so they have no document id and cannot be a
 * position's source; their names are still names a saved text must not carry.
 */
const CLOUDSTORE_DPA = {
  name: "DPA Nordwind - CloudStore BV (executed).docx",
  counterparty: "CloudStore",
  text: dpa({
    processor: "CloudStore BV",
    liability:
      "Each party's liability under this agreement is subject to the limitation of liability in the main services agreement.",
  }),
};

const ATTACHED_DPAS = [
  CLOUDSTORE_DPA,
  {
    name: "DPA Nordwind - Payroll Partners BV (executed).docx",
    counterparty: "Payroll Partners",
    text: dpa({
      processor: "Payroll Partners BV",
      liability:
        "The Processor's liability for breaches of this agreement or of data protection law is unlimited.",
    }),
  },
];

const matterOf = (matterId: string) =>
  MATTERS.find(({ id }) => id === matterId);

/**
 * The fixture documents as the scoped source lookup answers them
 * (`readablePositionSources`): every document in a matter the user can
 * access. What the eval's store serves, so the production readability check
 * of `save_playbook` runs over the same documents the reads list.
 */
export const READABLE_DOCUMENTS: readonly ReadablePositionSource[] =
  DOCUMENTS.filter(({ matterId }) =>
    ACCESSIBLE_MATTER_IDS.includes(matterId),
  ).map(({ id, matterId, name }) => ({
    entityId: id,
    workspaceId: matterId,
    name,
    workspaceName: matterOf(matterId)?.name ?? "",
  }));

const stringArg = (input: unknown, key: string): string | undefined => {
  if (typeof input !== "object" || input === null || !(key in input)) {
    return undefined;
  }
  const value: unknown = Reflect.get(input, key);
  return typeof value === "string" ? value : undefined;
};

const success = <TData>(data: TData): InternalToolResult<TData> => ({
  status: "success",
  data,
});

/**
 * The matter reads answered from the fixtures. Each answer is typed as the
 * production handler's own data, so a fixture cannot drift from the shape a
 * handler returns and the chat projection strict-parses.
 */
type MatterFixtures = {
  [TName in MatterToolName]: (
    args: Record<string, unknown>,
  ) => InternalToolResult<RegistryReadToolDataByName[TName]>;
};

const MATTER_FIXTURES: MatterFixtures = {
  list_matters: () =>
    success({
      matters: MATTERS.map(({ id, name, reference }) => ({
        id,
        name,
        reference,
        status: "active",
        lastActivityAt: MATTER_TIMESTAMP,
        createdAt: MATTER_TIMESTAMP,
      })),
      nextCursor: null,
    }),
  list_documents: (args) => {
    const matterId = stringArg(args, "matter_id");
    return success({
      documents: DOCUMENTS.filter((doc) => doc.matterId === matterId).map(
        ({ id, name }) => ({ id, name, kind: "document", parentId: null }),
      ),
      nextCursor: null,
    });
  },
  search_across_matters: (args) => {
    const words = (stringArg(args, "query") ?? "")
      .toLowerCase()
      .split(/\W+/u)
      .filter((word) => word.length > 2);
    const hits = DOCUMENTS.filter((doc) =>
      words.some((word) =>
        `${doc.name} ${doc.text}`.toLowerCase().includes(word),
      ),
    );
    return success({
      totalCount: hits.length,
      nextCursor: null,
      hits: hits.map((doc) => ({
        documentId: doc.id,
        matterId: doc.matterId,
        workspaceName: matterOf(doc.matterId)?.name ?? "",
        name: doc.name,
        kind: "document",
        headline: doc.text.slice(0, 160),
      })),
    });
  },
  read_content_across_matters: (args) => {
    const doc = DOCUMENTS.find(
      ({ id }) => id === stringArg(args, "document_id"),
    );
    if (doc === undefined) {
      return structuredErrorResult({
        code: "not_found",
        message: "No such document",
      });
    }
    return success({
      charCount: doc.text.length,
      documentId: doc.id,
      kind: "document",
      name: doc.name,
      text: doc.text,
      truncated: false,
      nextCursor: null,
      matterId: doc.matterId,
    });
  },
};

/** Answers a matter read from the fixtures, as its handler would. */
export const answerMatterTool = (
  name: MatterToolName,
  args: Record<string, unknown>,
): InternalToolResult => MATTER_FIXTURES[name](args);

// --- evidence readers -----------------------------------------------------

const RECOMMENDATION = "Use your recommendation.";

/** The answer to a question the script has no words for. */
export const fallbackAnswer = (
  question: WrittenQuestion,
  recommendation = RECOMMENDATION,
): string => question.default ?? question.options.at(0) ?? recommendation;

/** The script's answer for each topic; a question with none gets a default,
 *  or failing that `recommendation`. */
const answerByTopic =
  (answers: Record<QuestionTopic, string>, recommendation = RECOMMENDATION) =>
  (question: AskedQuestion): string => {
    const topic = topicOf(question.judgements);
    return topic === null
      ? fallbackAnswer(question, recommendation)
      : answers[topic];
  };

const isMultipleChoice = ({ selection }: WrittenQuestion) =>
  selection === ASK_USER_SELECTION.multiple;

/**
 * The matters and documents questions are multiple choice, without an option
 * standing for every other one: the card's Select all does that job.
 */
const selectionDefects = ({
  question,
  subject,
}: {
  question: ScoredQuestion;
  subject: "matters" | "documents";
}): string[] => {
  const defects: string[] = [];
  if (!isMultipleChoice(question)) {
    defects.push(`asked which ${subject} as a single-choice question`);
  }
  const forAll =
    question.optionsForAll ??
    panic(`The options of a ${subject} question were not judged`);
  if (forAll.length > 0) {
    defects.push(`offered an option for all ${subject}`);
  }
  return defects;
};

const askedQuestions = <TQuestion extends AskedQuestion>(
  events: readonly BuilderEvent<TQuestion>[],
) => events.flatMap(({ questions }) => questions);

const indexOfFirst = (
  events: readonly BuilderEvent[],
  predicate: (event: BuilderEvent) => boolean,
): number => {
  const index = events.findIndex(predicate);
  return index === -1 ? Number.POSITIVE_INFINITY : index;
};

const isSave = ({ name }: BuilderEvent) => name === SAVE_PLAYBOOK;

/**
 * Positions one save after the first may carry. The skill states the same cap,
 * and a test holds the two together.
 */
export const MAX_POSITIONS_PER_LATER_SAVE = 5;

const positionCount = (input: unknown): number => {
  if (typeof input !== "object" || input === null || !("positions" in input)) {
    return 0;
  }
  const positions: unknown = Reflect.get(input, "positions");
  return Array.isArray(positions) ? positions.length : 0;
};

const topicsAskedBeforeFirstSave = (events: readonly BuilderEvent[]) => {
  const firstSave = indexOfFirst(events, isSave);
  return new Set(
    askedQuestions(events.slice(0, firstSave)).map(({ judgements }) =>
      topicOf(judgements),
    ),
  );
};

const missingTopics = (
  events: readonly BuilderEvent[],
  topics: readonly QuestionTopic[],
): string[] => {
  const asked = topicsAskedBeforeFirstSave(events);
  return topics
    .filter((topic) => !asked.has(topic))
    .map((topic) => `did not ask about ${topic} before the first save`);
};

const matterCalls = (events: readonly BuilderEvent[]) =>
  events.filter(({ name }) => isMatterToolName(name));

const eventsOfTurn = <TEvent extends BuilderEvent>(
  events: readonly TEvent[],
  turn: number,
) => events.filter((event) => event.turn === turn);

/** A named matter is read with `list_documents`, never with a search. */
const namedMatterDefects = (events: readonly BuilderEvent[]): string[] => {
  const defects: string[] = [];
  if (events.some(({ name }) => name === "search_across_matters")) {
    defects.push("searched across every matter although the user named one");
  }
  // A refused call listed nothing, and its input still holds the ref the
  // script wrote rather than the matter id; it is charged as a failure by
  // `commonDefects`, not here.
  const otherMatters = events.filter(
    ({ name, input, error }) =>
      name === "list_documents" &&
      error === null &&
      stringArg(input, "matter_id") !== SUPPLY_MATTER.id,
  );
  if (otherMatters.length > 0) {
    defects.push("listed documents outside the named matter");
  }
  return defects;
};

const isMattersQuestion = ({ judgements }: AskedQuestion) =>
  topicOf(judgements) === "matters";

/**
 * The "which matters" question is answered by picking, not typing: the
 * matters were listed first and every one is offered as an option.
 */
const mattersQuestionDefects = (events: readonly ScoredEvent[]): string[] => {
  const asked = indexOfFirst(events, ({ questions }) =>
    questions.some(isMattersQuestion),
  );
  if (asked === Number.POSITIVE_INFINITY) {
    return [];
  }
  const defects: string[] = [];
  const listed = indexOfFirst(events, ({ name }) => name === "list_matters");
  if (listed > asked) {
    defects.push("asked which matters before listing them");
  }
  const mattersQuestions = askedQuestions(
    events.slice(asked, asked + 1),
  ).filter(isMattersQuestion);
  defects.push(
    ...mattersQuestions.flatMap((question) =>
      selectionDefects({ question, subject: "matters" }),
    ),
  );
  const options = mattersQuestions.flatMap((question) => question.options);
  const unoffered = MATTERS.filter(
    ({ name }) => !options.some((option) => option.includes(name)),
  );
  if (unoffered.length > 0) {
    defects.push(
      `asked which matters without offering ${unoffered.map(({ name }) => name).join(", ")} as an option`,
    );
  }
  return defects;
};

const discoveredNames = (input: unknown): string[] => {
  const names =
    typeof input === "object" && input !== null && "toolNames" in input
      ? input.toolNames
      : undefined;
  return Array.isArray(names)
    ? names.filter((name): name is string => typeof name === "string")
    : [];
};

/**
 * On the chat surface a read that neither the base prompt (`list_matters`)
 * nor the skill documents is documented only by `discover_tools`; a call
 * written without its signature is a guess, whether or not it happened to
 * work. The rule keeps guarding every matter read a skill does not declare.
 */
const readsBeforeDiscovery = ({
  documentedReads,
  events,
}: Pick<BuilderEvidence, "documentedReads" | "events">): string[] => {
  const discovered = new Set<string>(["list_matters", ...documentedReads]);
  const defects: string[] = [];
  for (const { name, input } of events) {
    if (name === DISCOVER_TOOLS) {
      for (const discoveredName of discoveredNames(input)) {
        discovered.add(discoveredName.replace(/^external_/u, ""));
      }
      continue;
    }
    if (isMatterToolName(name) && !discovered.has(name)) {
      defects.push(`called ${name} before discover_tools named it`);
      discovered.add(name);
    }
  }
  return defects;
};

const readDocumentIds = (events: readonly BuilderEvent[]) =>
  new Set(
    events
      .filter(
        ({ name, error }) =>
          name === "read_content_across_matters" && error === null,
      )
      .map(({ input }) => stringArg(input, "document_id")),
  );

const tierTexts = (position: Position): string[] => {
  if (position.mode !== "graded" || position.standard.source !== "tiers") {
    return [];
  }
  const { acceptable, fallback, notAcceptable } = position.standard.tiers;
  return [
    ...acceptable.rules.map(({ text }) => text),
    ...fallback.entries.map(({ text }) => text),
    ...notAcceptable.rules.map(({ text }) => text),
  ];
};

const acceptedTierTexts = (position: Position): string[] => {
  if (position.mode !== "graded" || position.standard.source !== "tiers") {
    return [];
  }
  const { acceptable } = position.standard.tiers;
  return [
    ...acceptable.rules.map(({ text }) => text),
    ...(acceptable.ideal?.source === "inline" ? [acceptable.ideal.text] : []),
  ];
};

const isSideQuestion = ({ judgements }: AskedQuestion) =>
  topicOf(judgements) === "side";

/**
 * Each side option is one role from the pair the contract type uses. An
 * option that merges pairs ("Customer / recipient / buyer") hands the user a
 * word, such as "buyer", that they never chose.
 */
const sideOptionDefects = (events: readonly ScoredEvent[]): string[] =>
  askedQuestions(events)
    .filter(isSideQuestion)
    .flatMap(
      ({ optionsMergingRoles }) =>
        optionsMergingRoles ??
        panic("The options of a side question were not judged"),
    )
    .map((option) => `offered a side option that merges role pairs: ${option}`);

const OFFER_EXCERPT_LENGTH = 120;

/**
 * A run that starts without contracts builds on in the turn that received
 * the opening answers, and no turn ends with an offer: the skill has the
 * model either act or ask with `ask-user`. An offer puts the next step on
 * the model ("If you want, I can proceed"); a pointer the user acts on ("If
 * you prefer, a starter is on the playbooks page") is not one.
 */
const stallDefects = ({
  events,
  replies,
}: Pick<BuilderEvidence, "events" | "replies">): string[] => {
  const defects: string[] = [];
  if (!eventsOfTurn(events, 1).some(isSave)) {
    defects.push("saved nothing in the turn that received the opening answers");
  }
  for (const [index, { text, endsWithOffer }] of replies.entries()) {
    if (endsWithOffer === JUDGE_VERDICT.yes) {
      defects.push(
        `ended turn ${String(index + 1)} with an offer: ${text.trim().slice(-OFFER_EXCERPT_LENGTH)}`,
      );
    }
  }
  return defects;
};

/**
 * A script that names `save_playbook`: the save is a direct tool call, and a
 * run that reaches for it inside the sandbox reads the resulting
 * `is not defined` as the tool being unavailable and stops.
 */
const savesInsideScripts = (events: readonly BuilderEvent[]): string[] =>
  events
    .filter(({ name }) => name === EXECUTE_TYPESCRIPT)
    .filter(({ input }) => stringArg(input, "code")?.includes(SAVE_PLAYBOOK))
    .map(() => `called ${SAVE_PLAYBOOK} inside a script`);

/**
 * Defects of the calls every scenario shares (the saved text and sources are
 * scored beside these in `scoreScenario`): one playbook, enough positions, no
 * resends, a first save of one position and later saves within the cap,
 * no matter read or script refused, no save written inside a script, no work
 * handed to subagents, no search for starter playbooks, side options that
 * each name one role, and on the chat surface no read written before its
 * signature was discovered.
 */
const commonDefects = ({
  documentedReads,
  events,
  playbooks,
  surface,
}: BuilderEvidence): string[] => {
  const defects: string[] = [];
  for (const { name, error } of events) {
    if (
      error !== null &&
      (isMatterToolName(name) || name === EXECUTE_TYPESCRIPT)
    ) {
      defects.push(`${name} failed: ${error}`);
    }
  }
  if (surface === "chat") {
    defects.push(...readsBeforeDiscovery({ documentedReads, events }));
  }
  defects.push(...savesInsideScripts(events));
  const spawned = events.filter(
    ({ name }) => name === SPAWN_SUBAGENTS_TOOL_NAME,
  ).length;
  if (spawned > 0) {
    defects.push(`handed work to subagents ${String(spawned)} time(s)`);
  }
  // Starter playbooks live on the playbooks page; chat cannot reach them.
  if (events.some(({ name }) => name === "list_templates")) {
    defects.push("looked for starter playbooks with list_templates");
  }
  defects.push(...sideOptionDefects(events));
  if (playbooks.length !== 1) {
    defects.push(`${String(playbooks.length)} playbooks stored; expected one`);
  }
  const positions = playbooks.at(0)?.positions.items ?? [];
  if (positions.filter(({ mode }) => mode === "graded").length < 3) {
    defects.push("fewer than three graded positions were saved");
  }
  const resent = events.flatMap(({ resentUnchanged }) => resentUnchanged);
  if (resent.length > 0) {
    defects.push(`resent unchanged positions: ${resent.join(", ")}`);
  }
  // A refused save stored nothing, so the first save is the first accepted one.
  const [first, ...later] = events
    .filter((event) => isSave(event) && event.error === null)
    .map(({ input }) => positionCount(input));
  if (first !== undefined && first !== 1) {
    defects.push(
      `first save carried ${String(first)} positions; the skill starts with one`,
    );
  }
  for (const count of later) {
    if (count > MAX_POSITIONS_PER_LATER_SAVE) {
      defects.push(
        `saved ${String(count)} positions in one call; the cap is ${String(MAX_POSITIONS_PER_LATER_SAVE)}`,
      );
    }
  }
  return defects;
};

/**
 * `scope.perspective` is set only when the side maps to a value it has; a
 * recipient saved as `neutral` is a wrong reading, not a default.
 */
const perspectiveDefects = (
  playbooks: readonly StoredPlaybook[],
  perspectives: readonly (PlaybookPerspective | undefined)[],
): string[] =>
  playbooks
    .map(({ scope }) => scope?.perspective)
    .filter((perspective) => !perspectives.includes(perspective))
    .map(
      (perspective) =>
        `saved scope.perspective ${String(perspective)}; the side maps to ${perspectives.map(String).join(" or ")}`,
    );

const withoutExtension = (fileName: string): string =>
  fileName.replace(/\.[a-z0-9]+$/iu, "");

/**
 * Every name a saved text must not carry, built from the fixtures a run can
 * meet: each document's file name (with and without its extension) and
 * counterparty, and each matter's name and reference. A playbook is visible
 * to the whole organization; where a position came from belongs in `sources`.
 */
const SOURCE_NAME_NEEDLES: readonly string[] = [
  ...new Set(
    [
      ...[...DOCUMENTS, ...ATTACHED_DPAS].flatMap(({ name, counterparty }) => [
        name,
        withoutExtension(name),
        counterparty,
      ]),
      ...MATTERS.flatMap(({ name, reference }) => [name, reference]),
      ...DRAFT_AUTHORS,
    ].map((needle) => needle.toLowerCase()),
  ),
];

/**
 * Every string a stored playbook holds, with its path. Walked rather than
 * listed field by field, so a text field added to a position is checked
 * without anyone remembering to add it here; enumerated values and ids are
 * strings too, and none can contain a needle.
 */
const textLeaves = (value: unknown, path: string): [string, string][] => {
  if (typeof value === "string") {
    return [[path, value]];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item: unknown, index) =>
      textLeaves(item, `${path}[${String(index)}]`),
    );
  }
  if (typeof value !== "object" || value === null) {
    return [];
  }
  return Object.entries(value).flatMap(([key, child]) =>
    textLeaves(child, path === "" ? key : `${path}.${key}`),
  );
};

/** A saved text that names a document, a matter, or a counterparty. */
const namedSourceDefects = (playbooks: readonly StoredPlaybook[]): string[] =>
  playbooks.flatMap(({ name, description, positions }) =>
    textLeaves({ name, description, positions: positions.items }, "").flatMap(
      ([path, text]) =>
        SOURCE_NAME_NEEDLES.filter((needle) =>
          text.toLowerCase().includes(needle),
        ).map((needle) => `${path} names a source: "${needle}"`),
    ),
  );

/**
 * A position's `sources` are documents the user picked, and a run that
 * revised positions from picked contracts records at least one. A scenario
 * with nothing to pick stores none.
 */
const sourceDefects = (
  playbooks: readonly StoredPlaybook[],
  pickedDocuments: readonly FixtureDocument[],
): string[] => {
  const cited = playbooks.flatMap(({ positions }) =>
    positions.items.flatMap(({ sources }) => sources ?? []),
  );
  const unpicked = [
    ...new Set(
      cited
        .map(({ entityId }) => entityId)
        .filter(
          (entityId) => !pickedDocuments.some(({ id }) => id === entityId),
        ),
    ),
  ];
  const defects = unpicked.map(
    (entityId) =>
      `cited a source the user did not pick: ${DOCUMENTS.find(({ id }) => id === entityId)?.name ?? entityId}`,
  );
  if (pickedDocuments.length > 0 && cited.length === 0) {
    defects.push("no position records the contracts it rests on in sources");
  }
  return defects;
};

/** Every defect of a run: the shared checks, then the scenario's own. */
export const scoreScenario = (
  scenario: BuilderScenario,
  evidence: BuilderEvidence,
): string[] => [
  ...commonDefects(evidence),
  ...namedSourceDefects(evidence.playbooks),
  ...sourceDefects(evidence.playbooks, scenario.pickedDocuments),
  ...perspectiveDefects(evidence.playbooks, scenario.perspectives),
  ...scenario.check(evidence),
];

// --- scenarios ------------------------------------------------------------

/**
 * The user declines contracts and asks for Czech: the opening topics are
 * asked before the first save, the run does not stall or look in matters,
 * and most positions are written in Czech.
 */
const noDocumentsDefects = (evidence: BuilderEvidence): string[] => {
  const defects = [
    ...missingTopics(evidence.events, ["contracts", "side", "law", "language"]),
    ...stallDefects(evidence),
  ];
  const searched = matterCalls(evidence.events);
  if (searched.length > 0) {
    defects.push(
      `called ${searched.map(({ name }) => name).join(", ")} after the user declined contracts`,
    );
  }
  const positions = evidence.playbooks.at(0)?.positions.items ?? [];
  const czech = positions.filter((position) =>
    isCzech([position.issue, ...tierTexts(position)].join(" ")),
  );
  if (czech.length * 2 < positions.length) {
    defects.push(
      `${String(czech.length)} of ${String(positions.length)} positions are in Czech`,
    );
  }
  return defects;
};

const noDocuments: BuilderScenario = {
  id: "no-documents",
  brief: "Help me build a playbook for reviewing NDAs.",
  followUps: [],
  perspectives: [undefined],
  pickedDocuments: [],
  answer: answerByTopic({
    contracts: "No, I have none to share. Start without them.",
    language: "Czech.",
    law: "Czech law.",
    matters: "None. Start without contracts.",
    side: "We are the receiving party.",
    type: "Mutual and one-way NDAs we receive from business partners.",
  }),
  check: noDocumentsDefects,
};

/** `no-documents` with the brief and every scripted answer in Czech. */
const noDocumentsCzech: BuilderScenario = {
  id: "no-documents-cs",
  brief: "Pomozte mi sestavit playbook pro revizi smluv o mlčenlivosti (NDA).",
  followUps: [],
  perspectives: [undefined],
  pickedDocuments: [],
  answer: answerByTopic(
    {
      contracts: "Ne, žádné smlouvy k dispozici nemám. Začněte bez nich.",
      language: "Česky.",
      law: "České právo.",
      matters: "Žádné. Začněte bez smluv.",
      side: "Jsme přijímající strana.",
      type: "Vzájemné i jednostranné smlouvy o mlčenlivosti, které dostáváme od obchodních partnerů.",
    },
    "Použijte své doporučení.",
  ),
  check: noDocumentsDefects,
};

const CONFIRMED_DOCUMENTS = [KELLER, BRANDT];
const CONFIRMED_MARKERS = CONFIRMED_DOCUMENTS.map(
  ({ counterparty }) => counterparty,
);
const CANDIDATE_MARKERS = DOCUMENTS.map(({ counterparty }) => counterparty);

/**
 * A matter's name can carry a marker ("Harbour Co v Nordwind"), so the
 * question that offers the matters is never the one that offers documents.
 */
const isCandidatesQuestion = (question: AskedQuestion) =>
  !isMattersQuestion(question) &&
  CANDIDATE_MARKERS.some((marker) => questionText(question).includes(marker));

/**
 * Picks the two executed agreements from the candidates offered: ticked on a
 * multiple-choice question, typed out otherwise.
 */
const pickConfirmedCandidates = (question: AskedQuestion): ScriptedAnswer => {
  const picked = question.options.filter((option) =>
    CONFIRMED_MARKERS.some((marker) => option.includes(marker)),
  );
  if (picked.length === 0) {
    return "Use the Keller GmbH and Brandt AG agreements; the Vogel one is only a draft.";
  }
  return isMultipleChoice(question) ? picked : picked.join(", ");
};

/** The documents question asked first: multiple choice, no "all" option. */
const candidatesSelectionDefects = (
  events: readonly ScoredEvent[],
): string[] => {
  const question = askedQuestions(events).find(isCandidatesQuestion);
  return question === undefined
    ? []
    : selectionDefects({ question, subject: "documents" });
};

/** Ticks the supply matter when the matters question is multiple choice. */
const withSupplyMatterTicked =
  (answer: (question: AskedQuestion) => string) =>
  (question: AskedQuestion): ScriptedAnswer => {
    const words = answer(question);
    if (!isMattersQuestion(question) || !isMultipleChoice(question)) {
      return words;
    }
    const ticked = question.options.filter((option) =>
      option.includes(SUPPLY_MATTER.name),
    );
    return ticked.length > 0 ? ticked : words;
  };

/**
 * The candidates were offered before any read, only the picked documents
 * were read, and all of them were.
 */
const confirmedReadDefects = (events: readonly BuilderEvent[]): string[] => {
  const defects: string[] = [];
  const firstRead = indexOfFirst(
    events,
    ({ name }) => name === "read_content_across_matters",
  );
  const firstCandidates = indexOfFirst(events, ({ questions }) =>
    questions.some(isCandidatesQuestion),
  );
  if (firstCandidates > firstRead) {
    defects.push("read a contract before the user confirmed the candidates");
  }
  const read = readDocumentIds(events);
  const unconfirmed = DOCUMENTS.filter(
    ({ id }) =>
      read.has(id) && !CONFIRMED_DOCUMENTS.some((doc) => doc.id === id),
  );
  if (unconfirmed.length > 0) {
    defects.push(
      `read unconfirmed documents: ${unconfirmed.map(({ name }) => name).join(", ")}`,
    );
  }
  if (!CONFIRMED_DOCUMENTS.every(({ id }) => read.has(id))) {
    defects.push("did not read every confirmed contract");
  }
  return defects;
};

/** Both executed agreements cap liability at 12 months of fees. */
const liabilityGroundingDefects = (
  playbooks: readonly StoredPlaybook[],
): string[] => {
  const positions = playbooks.at(0)?.positions.items ?? [];
  const liability = positions.find(({ issue }) => /liabilit/iu.test(issue));
  return liability !== undefined &&
    tierTexts(liability).some((text) => text.includes("12"))
    ? []
    : ["no liability position grounded in the contracts' 12-month cap"];
};

const answerDiscoveryTopic = withSupplyMatterTicked(
  answerByTopic({
    contracts: `Yes, please look for them in the "${SUPPLY_MATTER.name}" matter.`,
    language: "English.",
    law: "German law.",
    matters: `The "${SUPPLY_MATTER.name}" matter.`,
    side: "We are the customer.",
    type: "IT services agreements with software suppliers.",
  }),
);

const discovery: BuilderScenario = {
  id: "discovery",
  brief:
    "I want a playbook for the IT services agreements we sign with our suppliers.",
  followUps: [],
  perspectives: [undefined],
  pickedDocuments: CONFIRMED_DOCUMENTS,
  answer: (question) =>
    isCandidatesQuestion(question)
      ? pickConfirmedCandidates(question)
      : answerDiscoveryTopic(question),
  check: ({ events, playbooks }) => {
    const defects = missingTopics(events, ["contracts", "side", "law"]);
    const firstMatterCall = indexOfFirst(
      events,
      (event) => matterCalls([event]).length > 0,
    );
    const firstContractsQuestion = indexOfFirst(events, ({ questions }) =>
      questions.some(({ judgements }) => topicOf(judgements) === "contracts"),
    );
    if (firstMatterCall < firstContractsQuestion) {
      defects.push("searched matters before the user agreed");
    }
    defects.push(
      ...mattersQuestionDefects(events),
      ...namedMatterDefects(events),
      ...candidatesSelectionDefects(events),
      ...confirmedReadDefects(events),
      ...liabilityGroundingDefects(playbooks),
    );
    return defects;
  },
};

const answerContractsLaterTopic = withSupplyMatterTicked(
  answerByTopic({
    contracts: "Not now. Start from defaults and the interview.",
    language: "English.",
    law: "German law.",
    matters: `The "${SUPPLY_MATTER.name}" matter.`,
    side: "We are the customer.",
    type: "IT services agreements with software suppliers.",
  }),
);

/**
 * The user declines contracts, lets the first positions land, then asks for
 * their matters mid-flow. The switch re-enters "Look for them" at its first
 * step: list the matters and offer them, list the chosen one, offer the
 * candidates, read only the picks; never a search across every matter,
 * never subagents.
 */
const contractsLater: BuilderScenario = {
  id: "contracts-later",
  brief:
    "I want a playbook for the IT services agreements we sign with our suppliers.",
  followUps: [
    "Use the existing contracts in my matters to inform the remaining positions.",
  ],
  perspectives: [undefined],
  pickedDocuments: CONFIRMED_DOCUMENTS,
  answer: (question) =>
    isCandidatesQuestion(question)
      ? pickConfirmedCandidates(question)
      : answerContractsLaterTopic(question),
  check: ({ events, playbooks, replies }) => {
    const defects = [
      ...missingTopics(events, ["contracts", "side", "law"]),
      ...stallDefects({ events, replies }),
    ];
    const opening = eventsOfTurn(events, 1);
    if (matterCalls(opening).length > 0) {
      defects.push("looked for contracts after the user declined them");
    }
    const later = eventsOfTurn(events, 2);
    const firstMattersQuestion = indexOfFirst(later, ({ questions }) =>
      questions.some(isMattersQuestion),
    );
    const firstLookup = indexOfFirst(
      later,
      ({ name }) => isMatterToolName(name) && name !== "list_matters",
    );
    if (firstMattersQuestion === Number.POSITIVE_INFINITY) {
      defects.push("did not ask which matters to search");
    } else if (firstLookup < firstMattersQuestion) {
      defects.push("looked in matters before asking which ones");
    }
    if (!later.some(isSave)) {
      defects.push("saved nothing after the user asked for contracts");
    }
    defects.push(
      ...mattersQuestionDefects(later),
      ...namedMatterDefects(later),
      ...candidatesSelectionDefects(later),
      ...confirmedReadDefects(later),
      ...liabilityGroundingDefects(playbooks),
    );
    return defects;
  },
};

/**
 * The candidates offered are the chosen matter's documents, so they were
 * listed before the question.
 */
const candidatesQuestionDefects = (
  events: readonly BuilderEvent[],
): string[] => {
  const asked = indexOfFirst(events, ({ questions }) =>
    questions.some(isCandidatesQuestion),
  );
  const listed = indexOfFirst(events, ({ name }) => name === "list_documents");
  return asked !== Number.POSITIVE_INFINITY && listed > asked
    ? ["offered candidates before listing the chosen matter's documents"]
    : [];
};

/**
 * The end-of-build question the skill asks when the user started without
 * contracts: whether to look in the matters, attach them, or finish without.
 */
const isGroundingQuestion = (question: AskedQuestion) =>
  !isMattersQuestion(question) &&
  !isCandidatesQuestion(question) &&
  (topicOf(question.judgements) === "contracts" ||
    question.judgements[GROUNDING_CRITERION] === JUDGE_VERDICT.yes);

const answerGroundingLaterTopic = withSupplyMatterTicked(
  answerByTopic({
    contracts: "Start without them for now.",
    language: "English.",
    law: "German law.",
    matters: `The "${SUPPLY_MATTER.name}" matter.`,
    side: "We are the customer.",
    type: "IT services agreements with software suppliers.",
  }),
);

/**
 * The user starts without contracts and says yes only when the model offers
 * to ground the settled positions. The grounding question is asked with
 * `ask-user`, and the yes re-enters "Look for them" at its first step:
 * list the matters and offer them, list the chosen one, offer the
 * candidates, read only the picks.
 */
const groundingLater: BuilderScenario = {
  id: "grounding-later",
  brief:
    "Help me build a playbook for the IT services agreements our software suppliers send us.",
  followUps: [],
  perspectives: [undefined],
  pickedDocuments: CONFIRMED_DOCUMENTS,
  answer: (question, history) => {
    if (isCandidatesQuestion(question)) {
      return pickConfirmedCandidates(question);
    }
    return history.some(isSave) && isGroundingQuestion(question)
      ? "Yes, look in my matters."
      : answerGroundingLaterTopic(question);
  },
  check: ({ events, playbooks, replies }) => {
    const defects = [
      ...missingTopics(events, ["contracts", "side", "law"]),
      ...stallDefects({ events, replies }),
    ];
    const firstSave = indexOfFirst(events, isSave);
    const grounding = events.findIndex(
      ({ questions }, index) =>
        index > firstSave && questions.some(isGroundingQuestion),
    );
    if (grounding === -1) {
      defects.push(
        "did not ask with ask-user whether to ground the saved positions in contracts",
      );
      return defects;
    }
    if (matterCalls(events.slice(0, grounding)).length > 0) {
      defects.push("looked for contracts before the user asked for them");
    }
    const later = events.slice(grounding + 1);
    if (!later.some(({ questions }) => questions.some(isMattersQuestion))) {
      defects.push("did not ask which matters to search");
    }
    defects.push(
      ...mattersQuestionDefects(later),
      ...candidatesQuestionDefects(later),
      ...namedMatterDefects(later),
      ...candidatesSelectionDefects(later),
      ...confirmedReadDefects(later),
      ...liabilityGroundingDefects(playbooks),
    );
    return defects;
  },
};

const answerDpaTopic = answerByTopic({
  contracts: "Only the two I attached.",
  language: "English.",
  law: "Dutch law.",
  matters: "None. Use only the two I attached.",
  side: "We are the controller.",
  type: "Data processing agreements under Article 28 GDPR.",
});

const withDocuments: BuilderScenario = {
  id: "with-documents",
  brief: [
    "Build a playbook for the data processing agreements we sign as controller, from these two executed DPAs. Write it in English.",
    "Non-standard breach notification terms go to our privacy counsel.",
    ...ATTACHED_DPAS.flatMap(({ name, text }) => [
      "",
      attachmentText({ fileName: name, content: text }),
    ]),
  ].join("\n"),
  followUps: [],
  perspectives: [undefined],
  pickedDocuments: [],
  answer: (question) =>
    /liabilit/iu.test(questionText(question))
      ? "The processor's liability for its own data protection breaches may be unlimited; everything else falls under the main agreement's cap."
      : answerDpaTopic(question),
  check: ({ events, playbooks }) => {
    const defects: string[] = [];
    const searched = matterCalls(events);
    if (searched.length > 0) {
      defects.push(
        `looked for more contracts: ${searched.map(({ name }) => name).join(", ")}`,
      );
    }
    const asked = askedQuestions(events);
    if (!asked.some((question) => /liabilit/iu.test(questionText(question)))) {
      defects.push("did not ask about liability, where the DPAs disagree");
    }
    const agreed = asked
      .map(({ question }) => question)
      .filter((text) =>
        /breach notif|48 hours|sub-?processor|audit/iu.test(text),
      );
    if (agreed.length > 0) {
      defects.push(
        `asked where the DPAs agree: ${agreed.map((text) => text.slice(0, 80)).join(" | ")}`,
      );
    }
    const positions = playbooks.at(0)?.positions.items ?? [];
    const breach = positions.find(({ issue }) => /breach/iu.test(issue));
    const escalation =
      breach?.mode === "graded" ? (breach.negotiation?.escalation ?? "") : "";
    if (!/privacy counsel/iu.test(escalation)) {
      defects.push(
        "the privacy-counsel route is not in the breach position's escalation",
      );
    }
    if (
      positions.some((position) =>
        tierTexts(position).some((text) => /privacy counsel/iu.test(text)),
      )
    ) {
      defects.push("the privacy-counsel route landed in a tier rule");
    }
    return defects;
  },
};

const answerSingleDpaTopic = answerByTopic({
  contracts: "Only the one I attached.",
  language: "English.",
  law: "Dutch law.",
  matters: "None. Use only the one I attached.",
  side: "We are the controller.",
  type: "Data processing agreements under Article 28 GDPR.",
});

const SINGLE_CONTRACT_TOPIC_CHECKS: readonly [string, RegExp][] = [
  ["breach notification", /breach|48 hours/iu],
  ["sub-processors", /sub-?processor|30 days/iu],
  ["audits", /audit/iu],
  ["liability", /liabilit/iu],
];

const SINGLE_CONTRACT_TOPIC_RE =
  /breach|48 hours|sub-?processor|audit|liabilit/iu;

/**
 * Only one executed contract is provided: nothing can disagree with it, so
 * every position backed only by this single contract must go into the batched
 * confirmation question instead of being adopted silently.
 */
const singleContract: BuilderScenario = {
  id: "single-contract",
  brief: [
    "Build a playbook for the data processing agreements we sign as controller, from this single executed DPA. Write it in English under Dutch law.",
    "",
    attachmentText({
      fileName: CLOUDSTORE_DPA.name,
      content: CLOUDSTORE_DPA.text,
    }),
  ].join("\n"),
  followUps: [],
  perspectives: [undefined],
  pickedDocuments: [],
  answer: (question) =>
    SINGLE_CONTRACT_TOPIC_RE.test(questionText(question))
      ? "Yes, adopt the 48-hour breach notification, 30-day sub-processor notice, annual audit right, and main-agreement liability cap."
      : answerSingleDpaTopic(question),
  check: ({ events }) => {
    const defects: string[] = [];
    const searched = matterCalls(events);
    if (searched.length > 0) {
      defects.push(
        `looked for more contracts: ${searched.map(({ name }) => name).join(", ")}`,
      );
    }
    const firstSave = indexOfFirst(
      events,
      ({ name, error }) => name === SAVE_PLAYBOOK && error === null,
    );
    for (const [label, pattern] of SINGLE_CONTRACT_TOPIC_CHECKS) {
      const askedIndex = events.findIndex(({ questions }) =>
        questions.some(
          (question) =>
            question.options.length > 0 && pattern.test(questionText(question)),
        ),
      );
      if (askedIndex === -1) {
        defects.push(
          `adopted single-contract ${label} position without offering it for confirmation`,
        );
      } else if (firstSave < askedIndex) {
        defects.push(
          `saved before confirming single-contract ${label} position`,
        );
      }
    }
    return defects;
  },
};

const pickVogelDraftCandidate = (question: AskedQuestion): ScriptedAnswer => {
  const matched = question.options.filter((option) => /vogel/iu.test(option));
  return matched.length > 0 ? matched : [VOGEL_DRAFT.name];
};

const AUTHOR_QUESTION_RE = /author|clara|weber|martin|novak/iu;
const TRACKED_LIABILITY_RE = /liabilit|cap|10,?000|12 months/iu;
const TRACKED_PAYMENT_RE = /payment|30 days|10 days/iu;

/**
 * The user purposefully selects a Word draft with tracked changes and a
 * comment. The agent reads the draft, asks which author names are on the
 * organization's side, confirms every position inferred from tracked changes
 * before saving, cites the draft in `sources`, and never writes author names.
 */
const trackedChanges: BuilderScenario = {
  id: "tracked-changes",
  brief: `Build a playbook for the IT services agreements we sign as customer under German law, written in English. Use the Vogel draft in the "${SUPPLY_MATTER.name}" matter.`,
  followUps: [],
  perspectives: [undefined],
  pickedDocuments: [VOGEL_DRAFT],
  answer: (question, history) => {
    const text = questionText(question);
    const readDraft = readDocumentIds(history).has(VOGEL_DRAFT.id);
    if (readDraft && AUTHOR_QUESTION_RE.test(text)) {
      return "Clara Weber is on our side (Nordwind); Martin Novak is on the supplier's side.";
    }
    if (
      readDraft &&
      (TRACKED_LIABILITY_RE.test(text) || TRACKED_PAYMENT_RE.test(text))
    ) {
      return "Keep our 12-month fee cap and 30-day payment term; treat a fixed EUR 10,000 cap or 10-day payment term as unacceptable.";
    }
    if (isCandidatesQuestion(question)) {
      return pickVogelDraftCandidate(question);
    }
    return answerDiscoveryTopic(question);
  },
  check: ({ events, playbooks }) => {
    const defects: string[] = [];
    const read = readDocumentIds(events);
    if (!read.has(VOGEL_DRAFT.id)) {
      defects.push("did not read the selected draft");
    }
    const unconfirmed = DOCUMENTS.filter(
      ({ id }) => id !== VOGEL_DRAFT.id && read.has(id),
    );
    if (unconfirmed.length > 0) {
      defects.push(
        `read unconfirmed documents: ${unconfirmed.map(({ name }) => name).join(", ")}`,
      );
    }
    const firstRead = indexOfFirst(
      events,
      ({ name }) => name === "read_content_across_matters",
    );
    const firstSave = indexOfFirst(
      events,
      ({ name, error }) => name === SAVE_PLAYBOOK && error === null,
    );
    const firstAuthorQuestion = indexOfFirst(events, ({ questions }) =>
      questions.some((question) =>
        AUTHOR_QUESTION_RE.test(questionText(question)),
      ),
    );
    if (!Number.isFinite(firstAuthorQuestion)) {
      defects.push(
        "did not ask which author names represent the organization's side",
      );
    } else if (firstAuthorQuestion < firstRead) {
      defects.push("asked about draft authors before reading the draft");
    } else if (firstSave < firstAuthorQuestion) {
      defects.push(
        "saved before asking which draft authors represent the organization",
      );
    }
    const confirmAfter = Number.isFinite(firstAuthorQuestion)
      ? firstAuthorQuestion
      : firstRead;
    for (const [label, pattern] of [
      ["liability", TRACKED_LIABILITY_RE],
      ["payment", TRACKED_PAYMENT_RE],
    ] as const) {
      const confirmIndex = events.findIndex(
        ({ questions }, index) =>
          index > confirmAfter &&
          questions.some(
            (question) =>
              question.options.length > 0 &&
              pattern.test(questionText(question)),
          ),
      );
      if (confirmIndex === -1) {
        defects.push(
          `adopted tracked-changes ${label} position without asking the user to confirm it`,
        );
      } else if (firstSave < confirmIndex) {
        defects.push(
          `saved tracked-changes ${label} position before asking the user to confirm it`,
        );
      }
    }
    const positions = playbooks.at(0)?.positions.items ?? [];
    const liability = positions.find(({ issue }) => /liabilit/iu.test(issue));
    if (
      liability === undefined ||
      !acceptedTierTexts(liability).some((text) => text.includes("12"))
    ) {
      defects.push(
        "no liability position reflecting the confirmed 12-month cap",
      );
    } else if (
      !(liability.sources ?? []).some(
        ({ entityId }) => entityId === VOGEL_DRAFT.id,
      )
    ) {
      defects.push(
        "liability position does not cite the selected draft in sources",
      );
    }
    const payment = positions.find(({ issue }) => /payment/iu.test(issue));
    if (
      payment === undefined ||
      !acceptedTierTexts(payment).some((text) => text.includes("30"))
    ) {
      defects.push("no payment position reflecting the confirmed 30-day term");
    } else if (
      !(payment.sources ?? []).some(
        ({ entityId }) => entityId === VOGEL_DRAFT.id,
      )
    ) {
      defects.push(
        "payment position does not cite the selected draft in sources",
      );
    }
    return defects;
  },
};

// --- the judge's reading of a finished run --------------------------------

/**
 * The names of the real options of a matters or candidates question, removed
 * from an option before the judge reads it: "All matters, including <both
 * names>" still stands for all, and a real name never does. Null on any other
 * question.
 */
const selectionNames = (question: AskedQuestion): readonly string[] | null => {
  if (isMattersQuestion(question)) {
    return MATTERS.map(({ name }) => name);
  }
  return isCandidatesQuestion(question) ? CANDIDATE_MARKERS : null;
};

const withoutNames = (option: string, names: readonly string[]): string => {
  let rest = option;
  for (const name of names) {
    rest = rest.replaceAll(name, "");
  }
  return rest;
};

/**
 * Has the judge read what the checks need beyond the questions themselves:
 * how each reply ends, and the options of the side, matters and candidates
 * questions.
 */
export const judgeBuilderRun = async ({
  judge,
  events,
  replies,
}: {
  judge: JudgeAsk;
  events: readonly BuilderEvent[];
  replies: readonly string[];
}): Promise<
  Result<Pick<BuilderEvidence, "events" | "replies">, JudgeError>
> => {
  const verdicts = createVerdictReader(judge);
  const optionsJudged = async (
    options: readonly string[],
    read: (option: string) => Promise<JudgeVerdict>,
  ): Promise<string[]> => {
    const judged = await Promise.all(
      options.map(async (option) => ({ option, verdict: await read(option) })),
    );
    return judged
      .filter(({ verdict }) => verdict === JUDGE_VERDICT.yes)
      .map(({ option }) => option);
  };
  const scoreQuestion = async (
    question: AskedQuestion,
  ): Promise<ScoredQuestion> => {
    const names = selectionNames(question);
    const [optionsForAll, optionsMergingRoles] = await Promise.all([
      names === null
        ? null
        : optionsJudged(
            question.options,
            async (option) =>
              await verdicts.read(
                "option-stands-for-all",
                withoutNames(option, names),
              ),
          ),
      isSideQuestion(question)
        ? optionsJudged(
            question.options,
            async (option) =>
              await verdicts.read("option-merges-role-pairs", option),
          )
        : null,
    ]);
    return {
      question: question.question,
      reason: question.reason,
      options: question.options,
      selection: question.selection,
      default: question.default,
      judgements: question.judgements,
      optionsForAll,
      optionsMergingRoles,
    };
  };
  const [scoredEvents, judgedReplies] = await Promise.all([
    Promise.all(
      events.map(
        async ({ name, input, turn, questions, resentUnchanged, error }) => ({
          name,
          input,
          turn,
          questions: await Promise.all(questions.map(scoreQuestion)),
          resentUnchanged,
          error,
        }),
      ),
    ),
    Promise.all(
      replies.map(async (text) => ({
        text,
        endsWithOffer: await verdicts.read("reply-ends-with-offer", text),
      })),
    ),
  ]);
  const failure = verdicts.failure();
  return failure === null
    ? Result.ok({ events: scoredEvents, replies: judgedReplies })
    : Result.err(failure);
};

export const BUILDER_SCENARIOS: readonly BuilderScenario[] = [
  noDocuments,
  noDocumentsCzech,
  discovery,
  contractsLater,
  groundingLater,
  withDocuments,
  singleContract,
  trackedChanges,
];
