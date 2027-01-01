import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  CHAT_LOCAL_RUN_STELLA_WRITES,
  CHAT_LOCAL_RUN_WEB_SEARCH,
} from "@stll/api-contract/chat-run-target";
import {
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";
import { listSkillMetadata } from "@stll/skills";

import {
  agentSkills,
  caseLawDecisions,
  legislationDocuments,
} from "@/api/db/schema";
import type { ActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import {
  appendAnonymizedModeHintToChatSafePrompt,
  buildActiveDecisionPrompt,
  buildActiveDraftPrompt,
  buildActiveFileSection,
  buildActiveSkillSection,
  buildActiveStatutePrompt,
  buildActiveTemplatePrompt,
  buildContextMatterScopeSection,
  buildRequestedSkillsSection,
  buildWorkspacePromptParts,
  chatSafePromptText,
  STATUTE_FIGURES_RULE,
} from "@/api/handlers/chat/chat-prompt";
import type { ChatPromptTarget } from "@/api/handlers/chat/chat-prompt";
import { CHAT_CONTEXT_MATTERS_MAX } from "@/api/handlers/chat/chat-schema";
import type { LocalRunOpenFile } from "@/api/handlers/chat/local-run-open-file";
import {
  buildDeliveredFilesSection,
  deliveredFilesOf,
} from "@/api/handlers/chat/local-run-prompt";
import type { LocalRunEditorText } from "@/api/handlers/chat/local-run-prompt";
import type { LocalRunSkillTool } from "@/api/handlers/chat/local-run-skills";
import {
  FIXED_RULES_MAX_CHARS,
  fixedPromptSection,
  PROMPT_SECTION_LEAST_CHARS,
  redactAuthoredSections,
} from "@/api/handlers/chat/prompt-sections";
import type { PromptSectionName } from "@/api/handlers/chat/prompt-sections";
import { systemPromptMaxChars } from "@/api/handlers/chat/run-instructions";
import { UNBOUND } from "@/api/lib/agent-skills/binding";
import { REQUESTED_SKILLS_PRELOAD_MAX } from "@/api/lib/agent-skills/requested-skills";
import { CHAT_SKILL_SOURCE } from "@/api/lib/agent-skills/skills";
import type { LoadedChatSkill } from "@/api/lib/agent-skills/skills";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { TENANT_ID_REDACTION_PLACEHOLDER } from "@/api/lib/chat/model-ingress-guard";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { LIMITS } from "@/api/lib/limits";
import {
  BUILT_IN_SKILL_TOOLS,
  columnMaxChars,
  installedSkillTool,
  LONGEST_FILE_PATHS,
  LONGEST_JURISDICTIONS,
  LONGEST_NAME,
  LONGEST_USER_CONTEXT,
  longestIn,
} from "@/api/tests/helpers/longest-prompt-text";
import { EMPTY_FENCE } from "@/api/tests/helpers/whole-prompt";

/**
 * The stated least length of a section holds for every wording it has. Each
 * list below walks a closed set in full, or is a total record of a union, so
 * a new member is measured or does not compile.
 */

type Wording = keyof typeof FIXED_RULES_MAX_CHARS;
type LocalRunTarget = Extract<ChatPromptTarget, { type: "local_run" }>;

const FLAGS = [true, false] as const;
const NO_ROOM = 0;
const WORKSPACE_ID = createSafeId<"workspace">();
const ENTITY_ID = createSafeId<"entity">();

const SLUG_MAX_CHARS = columnMaxChars(agentSkills.slug);
const INSTALLED_SKILL_TOOLS = Array.from(
  { length: LIMITS.agentSkillsChatMetadataMax },
  (_, index) => installedSkillTool(`skill-${String(index)}-`, SLUG_MAX_CHARS),
);
const [SERVED_SKILL, REACHABLE_SKILL] = INSTALLED_SKILL_TOOLS;

/** The skills a run's server serves: none, stella's own, or all there can be. */
const SKILL_TOOLS: readonly (readonly LocalRunSkillTool[])[] = [
  [],
  BUILT_IN_SKILL_TOOLS,
  [...BUILT_IN_SKILL_TOOLS, ...INSTALLED_SKILL_TOOLS],
];

const OPEN_FILE_VERSIONS = {
  current: "current",
  historical: "historical",
} as const satisfies {
  [Version in LocalRunOpenFile["version"]]: Version;
};
const OPEN_FILE_COPIES = {
  in_folder: LONGEST_FILE_PATHS.map((path) => ({
    type: "in_folder" as const,
    attachment: {
      path,
      fileId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      fileName: "unused",
      s3Key: "unused",
    },
  })),
  too_large: [{ type: "too_large" as const }],
} satisfies {
  [Type in LocalRunOpenFile["copy"]["type"]]: Extract<
    LocalRunOpenFile["copy"],
    { type: Type }
  >[];
};
const OPEN_FILES: readonly (LocalRunOpenFile | null)[] = [
  null,
  ...Object.values(OPEN_FILE_VERSIONS).flatMap((version) =>
    Object.values(OPEN_FILE_COPIES)
      .flat()
      .map((copy) => ({ version, copy })),
  ),
];

/** Every subset of the stella tools a text asks about, in any of them. */
const everyServedSet = (
  build: (stellaTools: ReadonlySet<string>) => unknown,
): ReadonlySet<string>[] => {
  const asked = new Set<string>();
  const subsets: ReadonlySet<string>[] = [new Set()];
  // The list grows while it is walked: a tool may be asked about only when
  // another is served.
  for (const subset of subsets) {
    const recording = new Set(subset);
    recording.has = (name) => {
      if (!asked.has(name)) {
        asked.add(name);
        subsets.push(...subsets.map((known) => new Set([...known, name])));
      }
      return subset.has(name);
    };
    build(recording);
  }
  return subsets;
};

const LOCAL_TARGET = {
  type: "local_run",
  openFile: null,
  skillTools: [],
  stellaTools: new Set<string>(),
  stellaWrites: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
  webSearch: CHAT_LOCAL_RUN_WEB_SEARCH.asks,
} as const satisfies LocalRunTarget;

/** `build` for every set of tools the run may be served. */
const perServedSet = (
  target: LocalRunTarget,
  build: (target: LocalRunTarget) => string,
): string[] =>
  everyServedSet((stellaTools) => build({ ...target, stellaTools })).map(
    (stellaTools) => build({ ...target, stellaTools }),
  );

const CONSULT_TARGET = {
  type: "consult_answer",
  writtenOn: "computer",
} as const satisfies ChatPromptTarget;

/** `build` for every place its wording is for. */
const perTarget = (
  wording: Wording,
  build: (target: ChatPromptTarget) => string,
): string[] =>
  wording === "consult_answer"
    ? [build(CONSULT_TARGET)]
    : perServedSet(LOCAL_TARGET, build);

const BLOCK_COUNTS = [0, 1, 900] as const;
type BlockCount = (typeof BLOCK_COUNTS)[number];
const snapshotOf = (blocks: BlockCount) => ({
  blocks: Array.from({ length: blocks }, (_, index) => ({
    id: `block-${String(index)}`,
    kind: "paragraph" as const,
    text: `${String(index)} ${LONGEST_NAME}`,
  })),
});
const SNAPSHOTS = BLOCK_COUNTS.map(snapshotOf);

const draftOf = (
  docxEditSnapshot: ReturnType<typeof snapshotOf>,
  target: ChatPromptTarget,
  maxChars: number,
) =>
  buildActiveDraftPrompt(
    {
      originChatMessageId: toSafeId<"chatMessage">("message_origin"),
      originChatThreadId: toSafeId<"chatThread">("thread_origin"),
      toolCallId: "tool-draft",
      fileName: LONGEST_NAME,
      docxEditSnapshot,
    },
    target,
    maxChars,
  );

const templateOf = (
  docxEditSnapshot: ReturnType<typeof snapshotOf> | undefined,
  target: ChatPromptTarget,
  maxChars: number,
) =>
  buildActiveTemplatePrompt(
    {
      templateId: toSafeId<"template">("template_open"),
      fileName: LONGEST_NAME,
      ...(docxEditSnapshot === undefined ? {} : { docxEditSnapshot }),
    },
    target,
    maxChars,
  );

type OpenFileText = {
  docxEditSnapshot?: ReturnType<typeof snapshotOf>;
  supportsDocxEdits: boolean;
};
/** What an open file sends of its text, by what the prompt makes of it. */
const FILE_TEXTS = {
  none: [{ supportsDocxEdits: false }],
  unseen: [{ supportsDocxEdits: true }],
  listed: SNAPSHOTS.map((docxEditSnapshot) => ({
    docxEditSnapshot,
    supportsDocxEdits: true,
  })),
} as const satisfies Record<
  LocalRunEditorText["type"],
  readonly OpenFileText[]
>;

const fileOf = (
  text: OpenFileText,
  target: ChatPromptTarget,
  maxChars: number,
) =>
  buildActiveFileSection({
    activeFile: { entityId: ENTITY_ID, fileName: LONGEST_NAME, ...text },
    entityExists: true,
    maxChars,
    promptTarget: target,
    refRegistry: createChatRefRegistry(),
    workspaceId: WORKSPACE_ID,
  });

const BODIES = ["Read the lease first.", LONGEST_NAME] as const;
/** A skill package may hold no instructions, and an act no wording: the fence
 *  is empty by itself. */
const NO_TEXT = [""] as const;
const MANY_FILES = Array.from({ length: 5000 }, (_, index) => ({
  path: `references/${String(index)}.md`,
}));
const FILE_LISTS: LoadedChatSkill["resources"][] = [[], MANY_FILES];
const MISSING_TOOLS = [
  [],
  Array.from({ length: 80 }, (_, index) => `lease_tool_${String(index)}`),
] as const;

/** An open skill of every source, in every state it can be in. */
const activeSkillsOf = (body: string): ActiveChatSkillContext[] =>
  FILE_LISTS.flatMap((resources): ActiveChatSkillContext[] => {
    const shared = {
      binding: UNBOUND,
      body,
      description: "Reviews a lease.",
      documentedChatReads: [],
      excludedChatTools: [],
      requiredTools: [],
      resources,
      version: "1".repeat(columnMaxChars(agentSkills.version)),
    };
    const bySource = {
      [CHAT_SKILL_SOURCE.builtIn]: BUILT_IN_SKILL_TOOLS.map(({ name }) => ({
        ...shared,
        displayName: name,
        editable: false as const,
        id: null,
        origin: CHAT_SKILL_SOURCE.builtIn,
        source: CHAT_SKILL_SOURCE.builtIn,
        toolName: name,
      })),
      [CHAT_SKILL_SOURCE.installed]: FLAGS.flatMap((editable) =>
        FLAGS.map((unpublishedChanges) => ({
          ...shared,
          copyVersion: "working-1.0",
          displayName: longestIn(agentSkills.name),
          editable,
          id: createSafeId<"agentSkill">(),
          origin: "authored" as const,
          source: CHAT_SKILL_SOURCE.installed,
          state: "draft" as const,
          toolName: SERVED_SKILL?.name ?? "",
          unpublishedChanges,
        })),
      ),
    } satisfies Record<ActiveChatSkillContext["source"], unknown>;
    return Object.values(bySource).flat();
  });

const activeSkillTexts = (
  wording: Wording,
  bodies: readonly string[],
): string[] =>
  bodies
    .flatMap(activeSkillsOf)
    .flatMap((skill) =>
      MISSING_TOOLS.flatMap((missing) =>
        wording === "consult_answer"
          ? [buildActiveSkillSection(skill, missing, CONSULT_TARGET, NO_ROOM)]
          : SKILL_TOOLS.map((skillTools) =>
              buildActiveSkillSection(
                skill,
                missing,
                { ...LOCAL_TARGET, skillTools },
                NO_ROOM,
              ),
            ),
      ),
    );

const requestedSkill = (name: string, body: string): LoadedChatSkill => ({
  body,
  compatibility: null,
  contentHash: null,
  copyVersion: null,
  description: "Reviews a lease.",
  id: toSafeId<"agentSkill">("skill_requested"),
  license: null,
  metadata: {},
  name,
  origin: "authored",
  resources: MANY_FILES,
  source: "installed",
  version: null,
});

const unservedSkill = (index: number): string =>
  `gone-${String(index)}-`.padEnd(SLUG_MAX_CHARS, "x");

/** What a message can reference beside the loaded skills. */
const SKILL_REFERENCES = [
  { notPreloaded: [], unavailable: [] },
  {
    notPreloaded: [REACHABLE_SKILL?.name ?? ""],
    unavailable: [unservedSkill(0)],
  },
  {
    notPreloaded: INSTALLED_SKILL_TOOLS.map(({ name }) => name),
    unavailable: Array.from({ length: 900 }, (_, index) =>
      unservedSkill(index),
    ),
  },
] as const;

/** The loaded skills with a tool of the run, or without one. */
const LOADED_SKILL_NAMES = [
  INSTALLED_SKILL_TOOLS.slice(-REQUESTED_SKILLS_PRELOAD_MAX).map(
    ({ name }) => name,
  ),
  Array.from({ length: REQUESTED_SKILLS_PRELOAD_MAX }, (_, index) =>
    unservedSkill(index),
  ),
];

const requestedSkillsOf = (
  target: ChatPromptTarget,
  bodies: readonly string[],
): string[] =>
  LOADED_SKILL_NAMES.flatMap((names) =>
    bodies.flatMap((body) =>
      SKILL_REFERENCES.map((references) =>
        buildRequestedSkillsSection(
          {
            loaded: names.map((name) => requestedSkill(name, body)),
            notPreloaded: [...references.notPreloaded],
            unavailable: [...references.unavailable],
          },
          target,
          NO_ROOM,
        ),
      ),
    ),
  );

const requestedSkillTexts = (
  wording: Wording,
  bodies: readonly string[],
): string[] =>
  wording === "consult_answer"
    ? requestedSkillsOf(CONSULT_TARGET, bodies)
    : SKILL_TOOLS.flatMap((skillTools) =>
        requestedSkillsOf({ ...LOCAL_TARGET, skillTools }, bodies),
      );

const DATE = "2025-01-31";
const OPTIONAL_DATES = [DATE, null] as const;
/** The basis that changes a line of the prompt, and none. */
const WINDOW_BASES = ["missing-end", null] as const;

const statuteTexts = (fulltexts: readonly string[]): string[] =>
  LEGISLATION_EXPRESSION_KINDS.flatMap((expressionKind) =>
    LEGISLATION_WINDOW_DISPOSITIONS.flatMap((windowDisposition) =>
      WINDOW_BASES.flatMap((windowDispositionBasis) =>
        OPTIONAL_DATES.flatMap((versionValidFrom) =>
          OPTIONAL_DATES.flatMap((versionValidTo) =>
            OPTIONAL_DATES.flatMap((claimCutoff) =>
              fulltexts.flatMap((fulltext) =>
                [0, 9999].flatMap((omittedProvisionCount) =>
                  [null, false, true].map((powerInMarks) =>
                    buildActiveStatutePrompt({
                      powerInMarks,
                      country: longestIn(legislationDocuments.country),
                      documentId: createSafeId<"legislationDocument">(),
                      documentType: longestIn(
                        legislationDocuments.documentType,
                      ),
                      eli: longestIn(legislationDocuments.eli),
                      expressionKind,
                      fulltext,
                      language: longestIn(legislationDocuments.language),
                      maxTextChars: NO_ROOM,
                      selection: {
                        omittedProvisionCount,
                        partial: omittedProvisionCount > 0,
                        provisions: [],
                        shownBlocks: [],
                        text: "",
                        textGaps: {
                          here: omittedProvisionCount,
                          elsewhere: omittedProvisionCount,
                        },
                      },
                      sourceUrl: longestIn(legislationDocuments.sourceUrl),
                      status: longestIn(legislationDocuments.status),
                      title: LONGEST_NAME,
                      versionValidFrom,
                      versionValidTo,
                      claimCutoff,
                      windowDisposition,
                      windowDispositionBasis,
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );

/** The chat's own matter beside as many as a message can pin. */
const PINNED_MATTERS = Array.from({ length: CHAT_CONTEXT_MATTERS_MAX }, () =>
  createSafeId<"workspace">(),
);

const matterScopeTexts = (wording: Wording): string[] => {
  const refRegistry = createChatRefRegistry();
  const pinned = perTarget(wording, (promptTarget) =>
    buildContextMatterScopeSection({
      contextMatterIds: PINNED_MATTERS,
      promptTarget,
      refRegistry,
      scope: "workspace",
      workspaceId: WORKSPACE_ID,
    }),
  );
  const unpinned = FLAGS.flatMap((hasReachableMatter) =>
    perTarget(wording, (promptTarget) =>
      buildContextMatterScopeSection({
        contextMatterIds: [],
        hasReachableMatter,
        promptTarget,
        refRegistry,
        scope: "global",
      }),
    ),
  );
  return [...pinned, ...unpinned];
};

/** The sections about the matter and the member, and the fixed rules. */
const matterParts = (promptTarget: ChatPromptTarget) =>
  buildWorkspacePromptParts({
    entityCount: Number.MAX_SAFE_INTEGER,
    extractedProperties: Array.from({ length: 40 }, () => ({
      name: LONGEST_NAME,
      propertyId: createSafeId<"property">(),
      valueType: "single-select",
    })),
    moreExtractedProperties: true,
    practiceJurisdictions: LONGEST_JURISDICTIONS,
    promptTarget,
    refRegistry: createChatRefRegistry(),
    skillMetadata: listSkillMetadata().map((skill) => ({
      ...skill,
      source: CHAT_SKILL_SOURCE.builtIn,
    })),
    userContext: LONGEST_USER_CONTEXT,
    workspaceId: WORKSPACE_ID,
    workspaceName: LONGEST_NAME,
  });

const matterSection =
  (section: PromptSectionName) =>
  (target: ChatPromptTarget): string =>
    matterParts(target)
      .untrustedParts.find((part) => part.section === section)
      ?.fit(NO_ROOM) ?? "";

const DELIVERED_FILES = Array.from({ length: 20 }, () => ({
  id: createSafeId<"userFile">(),
  name: LONGEST_NAME,
}));

/** Whole turns measure these: `chat-prompt-fit.db.test.ts` opens each one. */
const ONE_WORDING = "one_wording";

/** Every wording of a section that a closed set decides, with no room. */
const VARIANTS = {
  connectedMatter: (wording) =>
    perTarget(wording, matterSection("connectedMatter")),
  matterProperties: (wording) =>
    perTarget(wording, matterSection("matterProperties")),
  member: (wording) => perTarget(wording, matterSection("member")),
  openDecision: () => [
    buildActiveDecisionPrompt({
      caseNumber: longestIn(caseLawDecisions.caseNumber),
      country: longestIn(caseLawDecisions.country),
      court: longestIn(caseLawDecisions.court),
      decisionDate: DATE,
      decisionId: createSafeId<"caseLawDecision">(),
      decisionText: { type: "omitted" },
      decisionType: longestIn(caseLawDecisions.decisionType),
      maxTextChars: NO_ROOM,
    }),
  ],
  openStatute: () => statuteTexts(["The tenant pays the rent."]),
  activeSkill: (wording) => activeSkillTexts(wording, BODIES),
  matterScope: matterScopeTexts,
  openDraft: (wording) =>
    SNAPSHOTS.flatMap((snapshot) =>
      perTarget(wording, (target) => draftOf(snapshot, target, NO_ROOM)),
    ),
  openFile: (wording) =>
    Object.values(FILE_TEXTS)
      .flat()
      .flatMap((text) =>
        wording === "consult_answer"
          ? [fileOf(text, CONSULT_TARGET, NO_ROOM)]
          : OPEN_FILES.flatMap((openFile) =>
              perServedSet({ ...LOCAL_TARGET, openFile }, (target) =>
                fileOf(text, target, NO_ROOM),
              ),
            ),
      ),
  openTemplate: (wording) =>
    [undefined, ...SNAPSHOTS].flatMap((snapshot) =>
      perTarget(wording, (target) => templateOf(snapshot, target, NO_ROOM)),
    ),
  requestedSkills: (wording) => requestedSkillTexts(wording, BODIES),
  deliveredFiles: (wording) =>
    wording === "consult_answer"
      ? [""]
      : [[], DELIVERED_FILES].flatMap((files) =>
          [false, true].flatMap((more) =>
            [new Set<string>(), new Set(["save_document"])].map((tools) =>
              buildDeliveredFilesSection({
                files,
                maxChars: NO_ROOM,
                more,
                tools,
              }),
            ),
          ),
        ),
  organizationInstructions: ONE_WORDING,
  installedSkills: ONE_WORDING,
  browser: ONE_WORDING,
  siteNotes: ONE_WORDING,
  decisionMarks: ONE_WORDING,
  statuteMarks: ONE_WORDING,
  openLibraryBook: ONE_WORDING,
  externalSource: ONE_WORDING,
  memories: ONE_WORDING,
  acceptedEdits: ONE_WORDING,
  connectors: ONE_WORDING,
  connectableConnectors: ONE_WORDING,
} as const satisfies Record<
  PromptSectionName,
  ((wording: Wording) => readonly string[]) | typeof ONE_WORDING
>;

const STATED = new Map(Object.entries(PROMPT_SECTION_LEAST_CHARS));
/** Each section with variants beside its stated lengths. */
const MEASURED_SECTIONS = Object.entries(VARIANTS).flatMap(
  ([section, variants]) =>
    variants === ONE_WORDING
      ? []
      : [
          {
            section,
            stated: STATED.get(section) ?? panic(`${section} states no length`),
            variants,
          },
        ],
);

const WORDINGS = ["consult_answer", "local_run"] as const satisfies Wording[];
const TARGETS = {
  consult_answer: CONSULT_TARGET,
  local_run: LOCAL_TARGET,
} as const satisfies Record<Wording, ChatPromptTarget>;

/** The rules and catalogs a turn opens with, for every place and setting. */
const FIXED_RULES = {
  consult_answer: () => [
    chatSafePromptText(
      appendAnonymizedModeHintToChatSafePrompt(
        matterParts(CONSULT_TARGET).safeLayers,
        CONSULT_TARGET,
      ),
    ),
  ],
  local_run: () =>
    SKILL_TOOLS.flatMap((skillTools) =>
      Object.values(CHAT_LOCAL_RUN_STELLA_WRITES).flatMap((stellaWrites) =>
        Object.values(CHAT_LOCAL_RUN_WEB_SEARCH).map((webSearch) =>
          chatSafePromptText(
            appendAnonymizedModeHintToChatSafePrompt(
              matterParts({
                ...LOCAL_TARGET,
                skillTools,
                stellaWrites,
                webSearch,
              }).safeLayers,
              LOCAL_TARGET,
            ),
          ),
        ),
      ),
    ),
} as const satisfies Record<Wording, () => string[]>;

const longestOf = (texts: readonly string[]): number =>
  Math.max(...texts.map((text) => text.length));

describe.each(WORDINGS)("the stated lengths of the %s wording", (wording) => {
  test.each(MEASURED_SECTIONS)(
    "$section keeps to its own in every variant",
    ({ stated, variants }) => {
      const texts = variants(wording);
      expect(longestOf(texts)).toBeLessThanOrEqual(stated[wording]);
      expect(texts.filter((text) => EMPTY_FENCE.test(text))).toEqual([]);
    },
  );

  test("a skill without instructions and an act without wording keep to them", () => {
    expect(longestOf(statuteTexts(NO_TEXT))).toBeLessThanOrEqual(
      PROMPT_SECTION_LEAST_CHARS.openStatute[wording],
    );
    expect(longestOf(activeSkillTexts(wording, NO_TEXT))).toBeLessThanOrEqual(
      PROMPT_SECTION_LEAST_CHARS.activeSkill[wording],
    );
    expect(
      longestOf(requestedSkillTexts(wording, NO_TEXT)),
    ).toBeLessThanOrEqual(PROMPT_SECTION_LEAST_CHARS.requestedSkills[wording]);
  });

  test("the fixed rules keep to theirs in every place", () => {
    expect(longestOf(FIXED_RULES[wording]())).toBeLessThanOrEqual(
      FIXED_RULES_MAX_CHARS[wording],
    );
  });

  test("the fixed rules say once when a note on figures reaches the person", () => {
    for (const rules of FIXED_RULES[wording]()) {
      expect(rules.split(STATUTE_FIGURES_RULE)).toHaveLength(2);
    }
  });

  test("the fixed rules and every section are together below the reader's room", () => {
    const separator = "\n\n".length;
    let least: number = FIXED_RULES_MAX_CHARS[wording];
    for (const section of Object.values(PROMPT_SECTION_LEAST_CHARS)) {
      least += section[wording] + separator;
    }
    expect(least).toBeLessThanOrEqual(systemPromptMaxChars(TARGETS[wording]));
  });
});

test("a run is told which referenced skills it can load and which it cannot", () => {
  const section = buildRequestedSkillsSection(
    {
      loaded: INSTALLED_SKILL_TOOLS.slice(-REQUESTED_SKILLS_PRELOAD_MAX).map(
        ({ name }) => requestedSkill(name, "Read the lease first."),
      ),
      notPreloaded: [REACHABLE_SKILL?.name ?? ""],
      unavailable: [unservedSkill(0)],
    },
    { ...LOCAL_TARGET, skillTools: INSTALLED_SKILL_TOOLS },
  );

  expect(section).toContain(
    `call each one's stella MCP tool before answering: ${REACHABLE_SKILL?.toolName ?? ""}.`,
  );
  expect(section).toContain(
    `that are not available in this run (removed, disabled, not shared with the user, or needing a tool this run does not have): ${unservedSkill(0)}.`,
  );
  expect(section).toContain(
    "and read the files the task depends on before you answer.",
  );
});

test("requested skills intro asks to read files only when a loaded skill has a tool", () => {
  const loaded = [requestedSkill(unservedSkill(0), "Read the lease first.")];
  for (const target of [
    { type: "consult_answer", writtenOn: "stella" },
    { type: "consult_answer", writtenOn: "computer" },
    { ...LOCAL_TARGET, skillTools: [] },
  ] satisfies readonly ChatPromptTarget[]) {
    const section = buildRequestedSkillsSection(
      { loaded, notPreloaded: [], unavailable: [] },
      target,
    );
    expect(section).toContain(
      "Their instructions are loaded below: apply them to the request.",
    );
    expect(section).not.toContain("read the files the task depends on");
  }
});

type OpenText = {
  noun: string;
  build: (
    snapshot: ReturnType<typeof snapshotOf>,
    target: ChatPromptTarget,
    maxChars: number,
  ) => string;
};
const OPEN_TEXTS: OpenText[] = [
  { noun: "draft", build: draftOf },
  {
    noun: "document",
    build: (docxEditSnapshot, target, maxChars) =>
      fileOf({ docxEditSnapshot, supportsDocxEdits: true }, target, maxChars),
  },
  { noun: "template", build: templateOf },
];
const LIST = "```json";

describe.each(OPEN_TEXTS)("the text of an open $noun", ({ build, noun }) => {
  /** With room for all of it, in the wording of each reader on a computer. */
  const readings = (blocks: BlockCount): string[] => {
    const snapshot = snapshotOf(blocks);
    return Object.values(TARGETS).map((target) =>
      build(snapshot, target, Number.POSITIVE_INFINITY),
    );
  };

  test("is one sentence when it has no paragraphs", () => {
    for (const text of readings(0)) {
      expect(text).toContain(
        `TEXT: The ${noun} had no text when the user sent the message.`,
      );
      expect(text).not.toContain(LIST);
      expect(text).not.toContain("block list below");
      expect(text).not.toContain("CITE THE OPEN DOCUMENT");
    }
  });

  test("is a whole list when it has one paragraph", () => {
    for (const text of readings(1)) {
      expect(text.split(LIST)).toHaveLength(2);
      expect(text).toContain('"blockId":"block-0"');
      expect(text).not.toContain("the list holds its first");
      expect(text).not.toContain("had no text");
    }
  });

  test("is a counted list when it has more than fit", () => {
    for (const text of readings(900)) {
      expect(text.split(LIST)).toHaveLength(2);
      expect(text).toMatch(/the list holds its first \d+ of 900 paragraphs/u);
      expect(text).not.toContain("had no text");
    }
  });
});

describe("saving a file the run delivered", () => {
  const SAVES = new Set(["save_document"]);
  const filePart = (id: string, filename: string) => ({
    type: "document" as const,
    source: {
      type: "url" as const,
      value: `stella://file::${id}`,
      mimeType: "application/pdf",
    },
    metadata: { filename },
  });

  test("names each delivered file once, newest first, and never one the member attached", () => {
    const [first, second, attached] = Array.from({ length: 3 }, () =>
      createSafeId<"userFile">(),
    );
    const files = deliveredFilesOf([
      { role: "user", parts: [filePart(attached ?? "", "attached.pdf")] },
      { role: "assistant", parts: [filePart(first ?? "", "lease.pdf")] },
      {
        role: "assistant",
        parts: [
          filePart(second ?? "", "summary.pdf"),
          filePart(first ?? "", "lease.pdf"),
        ],
      },
    ]);

    expect(files.map(({ name }) => name)).toEqual(["summary.pdf", "lease.pdf"]);
    const section = buildDeliveredFilesSection({
      files,
      maxChars: 10_000,
      more: false,
      tools: SAVES,
    });
    expect(section).toContain(`"lease.pdf": stella://chat-file/${first ?? ""}`);
    expect(section).toContain("`save_document`");
    expect(section).not.toContain(attached ?? "");
  });

  test("lists the newest twenty and says that there may be more", () => {
    const parts = Array.from({ length: 21 }, (_, index) =>
      filePart(createSafeId<"userFile">(), `lease-${index}.pdf`),
    );
    const sectionOf = (count: number) =>
      buildDeliveredFilesSection({
        files: deliveredFilesOf([
          { role: "assistant", parts: parts.slice(0, count) },
        ]),
        maxChars: 100_000,
        more: false,
        tools: SAVES,
      });

    const everyFile = sectionOf(20);
    expect(everyFile).toContain("The files earlier answers delivered");
    expect(everyFile).not.toContain("there may be more");
    const cut = sectionOf(21);
    expect(cut).toContain(
      "The newest delivered files (there may be more; the user can save those from their cards):",
    );
    expect(cut.split("stella://chat-file/")).toHaveLength(21);
    expect(cut).not.toContain("lease-20.pdf");
  });

  test("lists a long name with its ending", () => {
    const name = `${"lease ".repeat(35)}final.pdf`;
    const section = buildDeliveredFilesSection({
      files: [{ id: createSafeId<"userFile">(), name }],
      maxChars: 10_000,
      more: false,
      tools: SAVES,
    });
    expect(name.length).toBeGreaterThan(120);
    expect(section).toContain(`"${name}": stella://chat-file/`);
  });

  test("says how to save a new document, and that a version takes only its document and the address", () => {
    const section = buildDeliveredFilesSection({
      files: [{ id: createSafeId<"userFile">(), name: "lease.pdf" }],
      maxChars: 10_000,
      more: false,
      tools: SAVES,
    });
    expect(section).toContain(
      "To save it as a new version of a document, pass only that document's id as `document_id` and the address.",
    );
  });

  test("says nothing without the tool, and names no tool without a delivered file", () => {
    expect(
      buildDeliveredFilesSection({
        files: DELIVERED_FILES,
        maxChars: 10_000,
        more: false,
        tools: new Set(),
      }),
    ).toBe("");
    expect(
      buildDeliveredFilesSection({
        files: [],
        maxChars: 10_000,
        more: false,
        tools: SAVES,
      }),
    ).not.toContain("save_document");
  });
});

describe("redactAuthoredSections", () => {
  const MATTER = toSafeId<"workspace">("0dc54d0c-10d7-501d-897e-e801dbd0998c");
  const rendered = (section: PromptSectionName) =>
    redactAuthoredSections(
      [fixedPromptSection(section, `See ${MATTER}.`)],
      [MATTER],
    ).map((part) => part.fit(Number.POSITIVE_INFINITY));

  test.each([
    "organizationInstructions",
    "activeSkill",
    "openFile",
    "requestedSkills",
  ] as const)("redacts a matter id in %s", (section) => {
    expect(rendered(section)).toEqual([
      `See ${TENANT_ID_REDACTION_PLACEHOLDER}.`,
    ]);
  });

  test.each(["browser", "connectedMatter", "matterScope"] as const)(
    "leaves %s as it is for the prompt guard",
    (section) => {
      expect(rendered(section)).toEqual([`See ${MATTER}.`]);
    },
  );
});
