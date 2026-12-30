import { panic } from "better-result";

import {
  CHAT_LOCAL_RUN_HARNESSES,
  type ChatLocalRunHarness,
} from "@stll/api-contract/chat-run-target";
import type { DesktopRunnerHarnessCapability } from "@stll/api-contract/desktop-runner";
import type { ChatRunMcpToolName } from "@stll/api-contract/mcp-tool-names";
import type { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";
import { Temporal } from "@stll/time";

// Everything a run on the member's computer can do, and per harness the test
// that proves it or the reason none does. The actions, tools and capabilities
// are keyed by the lists that own them, so a new one fails the type check
// until it has an entry here.

/** What a test shows beyond its own assertions (`proveLocalRun`). */
export const LOCAL_RUN_EVIDENCE = {
  /** The agent's own log holds what this run handed it. */
  agentRan: "agent-ran",
  /** stella's record names the computer: no silent run in the cloud. */
  ranOnComputer: "ran-on-computer",
  /** The API returns the result after the page has loaded again. */
  readBack: "read-back",
} as const;
export type LocalRunEvidence =
  (typeof LOCAL_RUN_EVIDENCE)[keyof typeof LOCAL_RUN_EVIDENCE];
/** The type of the test annotation that records one. */
export const LOCAL_RUN_EVIDENCE_ANNOTATION = "local-run-evidence";
/** What it says: one test may run several harnesses, so each shows its own. */
export const evidenceNote = (
  harness: ChatLocalRunHarness,
  evidence: LocalRunEvidence,
) => `${harness} ${evidence}`;

/** Why a scenario has no test yet. */
type GapReason =
  /** The scripted agents and the stand-in can play it; no test does. */
  | "no-test"
  /** No scripted agent the model menu offers plays it. */
  | "no-script"
  /** The stand-in computer cannot play it. */
  | "no-stand-in"
  /** Offered only on a platform this suite does not run on. */
  | "other-platform";

type OpenGap = {
  type: "open";
  reason: GapReason;
  /**
   * The last day the gap may stay open, at most `MAX_GAP_DAYS` ahead. Only
   * the nightly verdict compares it with the clock (`localRunGapResult`).
   */
  until: string;
};

type Coverage =
  | {
      type: "tested";
      evidence: readonly LocalRunEvidence[];
      /** The outcomes proven one test each; one unnamed when it has no other. */
      cases: readonly [string | null, ...(string | null)[]];
    }
  | OpenGap
  | {
      type: "not-needed";
      because:
        /** Its adapter reports that the harness cannot do it. */
        | "not-offered"
        /** stella never asks this harness for it. */
        | "not-used"
        /** The harness takes no part in it; another one's row proves it. */
        | "harness-independent";
    };

type ScenarioRow = Readonly<Record<ChatLocalRunHarness, Coverage>>;

export const MAX_GAP_DAYS = 30;

const ONE_CASE = [null] as const;
const PROVEN = {
  type: "tested",
  evidence: Object.values(LOCAL_RUN_EVIDENCE),
  cases: ONE_CASE,
} as const satisfies Coverage;
/** Rests on what the test itself asserts, without the shared evidence. */
const ASSERTED = {
  type: "tested",
  evidence: [],
  cases: ONE_CASE,
} as const satisfies Coverage;

const NOT_OFFERED = {
  type: "not-needed",
  because: "not-offered",
} as const satisfies Coverage;
const NOT_USED = {
  type: "not-needed",
  because: "not-used",
} as const satisfies Coverage;
const HARNESS_INDEPENDENT = {
  type: "not-needed",
  because: "harness-independent",
} as const satisfies Coverage;

const GAPS_UNTIL = { until: "2027-01-22" } as const;
const NO_TEST = {
  type: "open",
  reason: "no-test",
  ...GAPS_UNTIL,
} as const satisfies Coverage;
const NO_SCRIPT = {
  type: "open",
  reason: "no-script",
  ...GAPS_UNTIL,
} as const satisfies Coverage;
const NO_STAND_IN = {
  type: "open",
  reason: "no-stand-in",
  ...GAPS_UNTIL,
} as const satisfies Coverage;
const OTHER_PLATFORM = {
  type: "open",
  reason: "other-platform",
  ...GAPS_UNTIL,
} as const satisfies Coverage;

const ACTION_OPEN = {
  codex: NO_SCRIPT,
  "claude-code": NO_SCRIPT,
  // `chooseCompletionTarget` picks Codex or Claude Code only.
  antigravity: NOT_USED,
} as const satisfies ScenarioRow;

const ACTIONS = {
  "documents.describe": ACTION_OPEN,
  "time-entries.polish-narrative": ACTION_OPEN,
  "chat.generate-thread-title": ACTION_OPEN,
  "chat.improve-prompt": ACTION_OPEN,
  "chat.suggest-thread-title": ACTION_OPEN,
  "chat.suggested-prompts": ACTION_OPEN,
  "chat.thread-recap": ACTION_OPEN,
  "email.ask": ACTION_OPEN,
  "email.draft-reply": ACTION_OPEN,
  "email.summarize": ACTION_OPEN,
  "skills.draft-from-chat": ACTION_OPEN,
  "skills.generate-draft": ACTION_OPEN,
  "skills.propose-from-comments": ACTION_OPEN,
  "skills.rewrite-resource": ACTION_OPEN,
  "skills.suggest-improvements": ACTION_OPEN,
  "skills.suggest-law-change": ACTION_OPEN,
  "chat.table-chart": ACTION_OPEN,
  "chat.span-edit": ACTION_OPEN,
  "clauses.rewrite": ACTION_OPEN,
  "library.read-title-page": ACTION_OPEN,
  "versions.summarize": ACTION_OPEN,
  "templates.suggest-fields": ACTION_OPEN,
  "templates.prefill": ACTION_OPEN,
  "templates.fill": ACTION_OPEN,
  "report-export.start": ACTION_OPEN,
  "report-export.background": ACTION_OPEN,
  "entities.suggest-placements": ACTION_OPEN,
  "contacts.extract-power-of-attorney": ACTION_OPEN,
  "properties.suggest-prompt": ACTION_OPEN,
  "case-law.search-refine": ACTION_OPEN,
  "case-law.search-expand": ACTION_OPEN,
  "search.refine": ACTION_OPEN,
  "search.summarize": ACTION_OPEN,
} as const satisfies Record<
  (typeof OWNED_COMPLETION_KINDS)[number],
  ScenarioRow
>;

/** No scripted agent calls a tool with arguments its handler accepts. */
const TOOL_OPEN = {
  codex: NO_SCRIPT,
  "claude-code": NO_SCRIPT,
  antigravity: NO_STAND_IN,
} as const satisfies ScenarioRow;

const TOOLS = {
  search: TOOL_OPEN,
  fetch: TOOL_OPEN,
  list_matters: TOOL_OPEN,
  search_across_matters: TOOL_OPEN,
  search_case_law: TOOL_OPEN,
  preview_case_law_results: TOOL_OPEN,
  case_law_coverage: TOOL_OPEN,
  read_content_across_matters: TOOL_OPEN,
  read_case_law_decision: TOOL_OPEN,
  read_case_law_citations: TOOL_OPEN,
  read_contact: TOOL_OPEN,
  verify_quote: TOOL_OPEN,
  search_legislation: TOOL_OPEN,
  read_statute: TOOL_OPEN,
  read_statute_provisions: TOOL_OPEN,
  read_provision_history: TOOL_OPEN,
  search_guidance: TOOL_OPEN,
  read_guidance: TOOL_OPEN,
  resolve_case_law_decision: TOOL_OPEN,
  resolve_law_citation: TOOL_OPEN,
  list_templates: TOOL_OPEN,
  fill_template: TOOL_OPEN,
  save_filled_template: TOOL_OPEN,
  create_template: TOOL_OPEN,
  configure_template_fields: TOOL_OPEN,
  preview_template_conditions: TOOL_OPEN,
  reformat_into_template_download: TOOL_OPEN,
  reformat_into_template: TOOL_OPEN,
  read_file_delivery_text: TOOL_OPEN,
  list_documents: TOOL_OPEN,
  read_document: TOOL_OPEN,
  save_document: TOOL_OPEN,
  upload_document_version: TOOL_OPEN,
  open_document_version_upload: TOOL_OPEN,
  compare_documents: TOOL_OPEN,
  compare_documents_download: TOOL_OPEN,
  prepare_file_comparison: TOOL_OPEN,
  prepare_file_comparison_from_links: TOOL_OPEN,
  open_file_comparison: TOOL_OPEN,
  list_properties: TOOL_OPEN,
  set_field_value: TOOL_OPEN,
  save_matter: TOOL_OPEN,
  list_contacts: TOOL_OPEN,
  lookup_business_registry: TOOL_OPEN,
  lookup_court_proceeding: TOOL_OPEN,
  check_counterparty: TOOL_OPEN,
  list_tasks: TOOL_OPEN,
  save_task: TOOL_OPEN,
  link_matter_contact: TOOL_OPEN,
  list_clauses: TOOL_OPEN,
  save_clause: TOOL_OPEN,
  list_playbooks: TOOL_OPEN,
  save_playbook: TOOL_OPEN,
  run_playbook: TOOL_OPEN,
  list_reader_annotations: TOOL_OPEN,
  create_reader_annotation: TOOL_OPEN,
  update_reader_annotation: TOOL_OPEN,
  read_site_notes: TOOL_OPEN,
  save_site_notes: TOOL_OPEN,
  search_memory: TOOL_OPEN,
  remember: TOOL_OPEN,
  suggest_changes: TOOL_OPEN,
  search_library: TOOL_OPEN,
  read_library_section: TOOL_OPEN,
  list_time_entries: TOOL_OPEN,
  resolve_rate: TOOL_OPEN,
  list_invoices: TOOL_OPEN,
  get_usage: TOOL_OPEN,
  search_boe_legislation: TOOL_OPEN,
  add_matter_member: TOOL_OPEN,
} as const satisfies Record<ChatRunMcpToolName, ScenarioRow>;

const APPROVED_AND_DENIED = {
  ...ASSERTED,
  cases: ["approved", "denied"],
} as const satisfies Coverage;
const STEERED = {
  ...ASSERTED,
  cases: ["while-working", "while-the-chat-opens", "over-a-request"],
} as const satisfies Coverage;

// `not-offered` says what each adapter reports, and
// scripts/local-run-capabilities.test.ts holds it to the adapters.
const CAPABILITIES = {
  approvals: {
    codex: APPROVED_AND_DENIED,
    "claude-code": APPROVED_AND_DENIED,
    antigravity: NO_STAND_IN,
  },
  interrupt: {
    codex: ASSERTED,
    "claude-code": NO_TEST,
    antigravity: NO_STAND_IN,
  },
  resume: {
    codex: NO_TEST,
    "claude-code": NO_TEST,
    antigravity: NO_STAND_IN,
  },
  image_input: {
    codex: NO_SCRIPT,
    "claude-code": NO_SCRIPT,
    antigravity: NO_STAND_IN,
  },
  steer: { codex: STEERED, "claude-code": STEERED, antigravity: NO_STAND_IN },
  fork: {
    codex: NO_SCRIPT,
    "claude-code": NO_SCRIPT,
    antigravity: NOT_OFFERED,
  },
  completion: {
    codex: NO_SCRIPT,
    "claude-code": NO_SCRIPT,
    antigravity: NOT_USED,
  },
  completion_attachments: {
    codex: NOT_OFFERED,
    "claude-code": NO_SCRIPT,
    antigravity: NOT_OFFERED,
  },
  network_policy: {
    codex: NOT_OFFERED,
    "claude-code": OTHER_PLATFORM,
    antigravity: NOT_OFFERED,
  },
  network_ask: {
    codex: NOT_OFFERED,
    "claude-code": OTHER_PLATFORM,
    antigravity: NOT_OFFERED,
  },
  partial_answers: {
    codex: NO_SCRIPT,
    "claude-code": NO_SCRIPT,
    antigravity: NOT_OFFERED,
  },
} as const satisfies Record<DesktopRunnerHarnessCapability, ScenarioRow>;

const FEATURE_OPEN = {
  codex: NO_SCRIPT,
  "claude-code": NO_SCRIPT,
  antigravity: NO_STAND_IN,
} as const satisfies ScenarioRow;

/** What a member sees a chat do. No list owns these, so they are kept here. */
const CHAT = {
  "first-send": {
    codex: PROVEN,
    "claude-code": PROVEN,
    antigravity: NO_STAND_IN,
  },
  /** An organization without an AI key: nothing in the cloud answers. */
  "no-cloud-model": {
    codex: { ...PROVEN, cases: ["on-its-page", "beside-a-page"] },
    "claude-code": HARNESS_INDEPENDENT,
    antigravity: HARNESS_INDEPENDENT,
  },
  "model-menu": {
    codex: ASSERTED,
    "claude-code": ASSERTED,
    antigravity: NO_STAND_IN,
  },
  "elapsed-time": {
    codex: ASSERTED,
    "claude-code": HARNESS_INDEPENDENT,
    antigravity: HARNESS_INDEPENDENT,
  },
  "new-chat-defaults": {
    codex: HARNESS_INDEPENDENT,
    "claude-code": ASSERTED,
    antigravity: HARNESS_INDEPENDENT,
  },
  steps: {
    codex: ASSERTED,
    "claude-code": ASSERTED,
    antigravity: NO_STAND_IN,
  },
  question: {
    codex: ASSERTED,
    "claude-code": ASSERTED,
    antigravity: NO_STAND_IN,
  },
  "queued-message": {
    codex: ASSERTED,
    "claude-code": NO_SCRIPT,
    antigravity: NO_STAND_IN,
  },
  "usage-limit": {
    codex: ASSERTED,
    "claude-code": NO_TEST,
    antigravity: NO_STAND_IN,
  },
  /** The agent does not keep to the member's permissions. */
  permissions: {
    codex: { ...ASSERTED, cases: ["not-started", "stopped"] },
    "claude-code": NO_SCRIPT,
    antigravity: NO_STAND_IN,
  },
  "limit-resume": {
    codex: NO_SCRIPT,
    "claude-code": NO_SCRIPT,
    antigravity: NO_STAND_IN,
  },
  "undo-files": {
    codex: {
      ...ASSERTED,
      cases: ["asks-first", "undone", "refused-while-offline"],
    },
    "claude-code": NO_SCRIPT,
    antigravity: NO_STAND_IN,
  },
  "plan-mode": {
    codex: NOT_OFFERED,
    "claude-code": NO_SCRIPT,
    antigravity: NOT_OFFERED,
  },
  "auto-mode": FEATURE_OPEN,
  "full-auto-mode": {
    codex: NO_SCRIPT,
    "claude-code": OTHER_PLATFORM,
    antigravity: NOT_OFFERED,
  },
  subagents: FEATURE_OPEN,
  "background-work": FEATURE_OPEN,
  /** A file the agent wrote for the member, downloaded from the chat. */
  "output-files": {
    codex: PROVEN,
    "claude-code": NO_SCRIPT,
    antigravity: NO_STAND_IN,
  },
  skills: FEATURE_OPEN,
  browser: FEATURE_OPEN,
  "linked-folder": {
    codex: NO_STAND_IN,
    "claude-code": NO_STAND_IN,
    antigravity: NO_STAND_IN,
  },
} as const satisfies Record<string, ScenarioRow>;

const COMPUTER_OPEN = {
  codex: NO_STAND_IN,
  "claude-code": NO_STAND_IN,
  antigravity: NO_STAND_IN,
} as const satisfies ScenarioRow;

/** Nothing reaches the harness while the computer is away. */
const WITHOUT_A_RUN = {
  codex: ASSERTED,
  "claude-code": HARNESS_INDEPENDENT,
  antigravity: HARNESS_INDEPENDENT,
} as const satisfies ScenarioRow;

const ONLY_ON_CODEX = {
  codex: ASSERTED,
  "claude-code": NO_SCRIPT,
  antigravity: NO_STAND_IN,
} as const satisfies ScenarioRow;

/** States of the computer. No list owns these either. */
const COMPUTER = {
  "first-send-offline": WITHOUT_A_RUN,
  "send-offline": WITHOUT_A_RUN,
  "desktop-opened-after-failure": WITHOUT_A_RUN,
  "send-waits-for-desktop": WITHOUT_A_RUN,
  "back-online-mid-turn": ONLY_ON_CODEX,
  "linked-again": ONLY_ON_CODEX,
  sleep: COMPUTER_OPEN,
  "app-restart": COMPUTER_OPEN,
  "app-update": COMPUTER_OPEN,
} as const satisfies Record<string, ScenarioRow>;

/** Every scenario, by group: a test's tag names both (`localRunTags`). */
const LOCAL_RUN_SCENARIOS = {
  action: ACTIONS,
  tool: TOOLS,
  capability: CAPABILITIES,
  chat: CHAT,
  computer: COMPUTER,
} as const satisfies Record<string, Readonly<Record<string, ScenarioRow>>>;
type LocalRunScenarios = typeof LOCAL_RUN_SCENARIOS;

const rowsOf = (rows: Readonly<Record<string, ScenarioRow>>) =>
  Object.entries(rows);

/** One scenario on one harness. */
type ScenarioCell = {
  group: string;
  scenario: string;
  harness: ChatLocalRunHarness;
  coverage: Coverage;
};

export const scenarioCells = (): ScenarioCell[] =>
  Object.entries(LOCAL_RUN_SCENARIOS).flatMap(([group, rows]) =>
    rowsOf(rows).flatMap(([scenario, row]) =>
      CHAT_LOCAL_RUN_HARNESSES.map((harness) => ({
        group,
        scenario,
        harness,
        coverage: row[harness],
      })),
    ),
  );

// ── Tags ───────────────────────────────────────────────────────────────

export const SCENARIO_TAG_PREFIX = "@local-";
/** Carried by the suite's render budgets, which prove no scenario. */
export const RENDER_BUDGET_TAG = "@local-render-budget";

export const harnessTag = (harness: ChatLocalRunHarness) => `@agent-${harness}`;

const caseTag = (group: string, scenario: string, name: string | null) =>
  `${SCENARIO_TAG_PREFIX}${group}-${scenario}${name === null ? "" : `:${name}`}`;

/** The one test the list expects of a case on a harness. */
export type ExpectedTest = {
  tag: string;
  harness: ChatLocalRunHarness;
  evidence: readonly LocalRunEvidence[];
};

export const expectedTests = (): ExpectedTest[] =>
  scenarioCells().flatMap(({ group, scenario, harness, coverage }) =>
    coverage.type === "tested"
      ? coverage.cases.map((name) => ({
          tag: caseTag(group, scenario, name),
          harness,
          evidence: coverage.evidence,
        }))
      : [],
  );

type LocalRunTagsOptions<TGroup extends keyof LocalRunScenarios> = {
  group: TGroup;
  scenario: keyof LocalRunScenarios[TGroup] & string;
  harnesses: readonly ChatLocalRunHarness[];
  /** Which case, for a scenario that has several. */
  case?: string;
};

/**
 * The tags of the test that proves a scenario on `harnesses`. Panics, which
 * fails the suite as it loads, when the list expects no such test.
 */
export const localRunTags = <TGroup extends keyof LocalRunScenarios>({
  group,
  scenario,
  harnesses,
  case: name,
}: LocalRunTagsOptions<TGroup>) => {
  const tag = caseTag(group, scenario, name ?? null);
  const expected = expectedTests().filter((test) => test.tag === tag);
  for (const harness of harnesses) {
    if (!expected.some((test) => test.harness === harness)) {
      panic(`The local run scenarios list no test ${tag} on ${harness}`);
    }
  }
  return [tag, ...harnesses.map(harnessTag)];
};

// ── Gaps ───────────────────────────────────────────────────────────────

export type ScenarioGap = Omit<ScenarioCell, "coverage"> & OpenGap;

export const openGaps = (): ScenarioGap[] =>
  scenarioCells().flatMap(({ coverage, ...cell }) =>
    coverage.type === "open" ? [{ ...cell, ...coverage }] : [],
  );

/** The gaps whose last day is before `today`, a day as `YYYY-MM-DD`. */
export const expiredGaps = (gaps: readonly ScenarioGap[], today: string) => {
  const day = Temporal.PlainDate.from(today);
  return gaps.filter(
    ({ until }) =>
      Temporal.PlainDate.compare(Temporal.PlainDate.from(until), day) < 0,
  );
};
