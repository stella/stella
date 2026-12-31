import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as fc from "fast-check";

import {
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_EXTENSION_STATUS,
} from "@stll/api-contract/browser-control";
import { BROWSER_SITE_NOTE_SITES_MAX } from "@stll/api-contract/browser-site-notes";
import {
  CHAT_CONSULT_MAX_ANSWER_CHARS,
  CHAT_CONSULT_MAX_WORKERS,
  CHAT_CONSULT_WORKER_STATUS,
} from "@stll/api-contract/chat-consult";
import type { ChatConsultWorkerRecord } from "@stll/api-contract/chat-consult";
import { CHAT_MESSAGE_EDIT_TYPE } from "@stll/api-contract/chat-message-revisions";
import { DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH } from "@stll/api-contract/desktop-runner";
import {
  LIBRARY_WORK_AUTHOR_MAX_LENGTH,
  LIBRARY_WORK_AUTHORS_MAX_COUNT,
} from "@stll/api-contract/library";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { nextMacrotask } from "@stll/concurrency/event-loop";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/node";

import { ORGANIZATION_AI_INSTRUCTIONS_MAX_LENGTH } from "@/api/db/organization-settings-constants";
import {
  agentSkills,
  aiMemories,
  caseLawDecisions,
  chatBrowserSiteNotes,
  chatMessageRevisions,
  chatMessages,
  legalReaderAnnotations,
  legislationDocuments,
  legislationSources,
  libraryEditions,
  librarySections,
  libraryWorks,
  properties,
  userFiles,
  workspaces,
} from "@/api/db/schema";
import type { ActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import { BROWSER_EXTENSION_LOCAL_RUN } from "@/api/handlers/chat/browser-extension-capability";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import {
  appendAnonymizedModeHintToChatSafePrompt,
  buildChatSystemPromptParts,
  buildRequestedSkillsSection,
  chatSafePromptText,
  fitChatUntrustedPrompt,
} from "@/api/handlers/chat/chat-prompt";
import type { ChatPromptTarget } from "@/api/handlers/chat/chat-prompt";
import { CHAT_CONTEXT_MATTERS_MAX } from "@/api/handlers/chat/chat-schema";
import { connectorPromptSections } from "@/api/handlers/chat/connector-prompt";
import type { LocalRunOpenFile } from "@/api/handlers/chat/local-run-open-file";
import { buildConsultSynthesisInstructions } from "@/api/handlers/chat/multi-model-consult";
import {
  FIXED_RULES_MAX_CHARS,
  PROMPT_SECTION_LEAST_CHARS,
  promptSection,
} from "@/api/handlers/chat/prompt-sections";
import type {
  PromptSection,
  PromptSectionName,
} from "@/api/handlers/chat/prompt-sections";
import {
  CONSULT_ANSWERS_RESERVED_CHARS,
  consultSynthesisInstructions,
  localConsultAnswersMaxChars,
  localRunInstructions,
  systemPromptMaxChars,
} from "@/api/handlers/chat/run-instructions";
import { chatCodeModeSystemPrompt } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import {
  DOCUMENTABLE_CHAT_READ_NAMES,
  MAX_DOCUMENTED_CHAT_READS,
} from "@/api/handlers/chat/tools/execute/documented-chat-reads";
import type { ChatMessage } from "@/api/handlers/chat/types";
import {
  NO_SKILL_BINDING_SCOPE,
  UNBOUND,
} from "@/api/lib/agent-skills/binding";
import { REQUESTED_SKILLS_PRELOAD_MAX } from "@/api/lib/agent-skills/requested-skills";
import type { LoadedChatSkill } from "@/api/lib/agent-skills/skills";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { fitsRunStartWireFrame } from "@/api/lib/desktop-runner/control";
import type { StartLocalRunInput } from "@/api/lib/desktop-runner/control";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { createUserFileKey } from "@/api/lib/file-key";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import type { LegislationReadTransaction } from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { seedLibraryBook } from "@/api/tests/helpers/library-book";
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
import { toolsNamedIn } from "@/api/tests/helpers/prompt-tool-names";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { EMPTY_FENCE } from "@/api/tests/helpers/whole-prompt";
import { withPublicLawReaderRole } from "@/api/tests/pglite-test-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * Whatever is open, pinned and referenced, a run on the member's computer gets
 * instructions it can take, and they are true about what they leave out.
 */

const START: Omit<StartLocalRunInput, "instructions"> = {
  owner: {
    organizationId: toSafeId<"organization">("org_fit"),
    userId: toSafeId<"user">("user_fit"),
  },
  desktopId: "22222222-2222-4222-8222-222222222222",
  harness: "codex",
  harnessVersion: "0.120.0",
  model: "gpt-5.4",
  reasoningEffort: null,
  approvals: "ask",
  network: { mode: "open" },
  browserSiteGrants: [],
  agentPermissions: { granted: [], offered: [] },
  session: { type: "fresh" },
  messages: [{ role: "user", content: "Summarise what is open." }],
  attachments: [],
  mcp: { serverName: "stella", url: "https://api.example.test/mcp" },
  workspaceIds: [],
  linkedFolderId: null,
};

const RUN_FILES = {
  "in the folder": {
    version: "current",
    copy: {
      type: "in_folder",
      attachment: {
        path: LONGEST_FILE_PATHS[0] ?? panic("A stored file has a path"),
        fileId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        fileName: "Lease agreement.docx",
        s3Key: "unused",
      },
    },
  },
  "too large to copy": { version: "current", copy: { type: "too_large" } },
  "not handed over": null,
} as const satisfies Record<string, LocalRunOpenFile | null>;
type RunFile = keyof typeof RUN_FILES;

/** The reads an active skill may document whose stubs are the longest. */
const LONGEST_READS = DOCUMENTABLE_CHAT_READ_NAMES.map((name) => ({
  chars: chatCodeModeSystemPrompt([name]).length,
  name,
}))
  .toSorted((a, b) => b.chars - a.chars)
  .slice(0, MAX_DOCUMENTED_CHAT_READS)
  .map(({ name }) => name);

/** What the texts for a run name when its MCP server serves everything. */
const STELLA_TOOLS = [
  "list_documents",
  "list_matters",
  "list_properties",
  "read_content_across_matters",
  "read_document",
  "read_library_section",
  "read_site_notes",
  "save_matter",
  "save_site_notes",
  "search_across_matters",
  "search_library",
  "save_document",
] as const;
const READ_TOOL = "read_content_across_matters";

type Place =
  | { reader: "local_run"; file: RunFile; tools: "none" | "read" | "all" }
  | { reader: "consult_answer" };

/** More files than a run is told of, each under the longest name. */
const DELIVERED_FILE_PARTS = Array.from({ length: 25 }, () => ({
  type: "document" as const,
  source: {
    type: "url" as const,
    value: `stella://file::${Bun.randomUUIDv7()}`,
    mimeType: PDF_MIME_TYPE,
  },
  metadata: { filename: "Lease ".repeat(40) },
}));

const SERVED = {
  none: [],
  read: [READ_TOOL],
  all: STELLA_TOOLS,
} as const satisfies Record<string, readonly (typeof STELLA_TOOLS)[number][]>;

const SLUG_MAX_CHARS = columnMaxChars(agentSkills.slug);
/** The slug a message references and the run's server serves. */
const servedSkill = (index: number): string =>
  `skill-${String(index)}-`.padEnd(SLUG_MAX_CHARS, "x");

const targetOf = (place: Place, skillCount: number): ChatPromptTarget => {
  switch (place.reader) {
    case "local_run":
      return {
        type: "local_run",
        openFile: RUN_FILES[place.file],
        skillTools: [
          ...BUILT_IN_SKILL_TOOLS,
          ...Array.from({ length: skillCount }, (_, index) =>
            installedSkillTool(servedSkill(index), SLUG_MAX_CHARS),
          ),
        ],
        stellaTools: new Set(SERVED[place.tools]),
        stellaWrites: "asks",
        webSearch: "asks",
      };
    case "consult_answer":
      return { type: "consult_answer", writtenOn: "computer" };
    default:
      place satisfies never;
      return panic("Unhandled place");
  }
};

/** The room its reader gives the prompt, whatever skills it has. */
const roomOf = (place: Place): number =>
  systemPromptMaxChars(targetOf(place, 0));

type Sizes = {
  blocks: number;
  /** Length of each block's text. */
  blockChars: number;
  /** What the text is made of, some of it longer once escaped. */
  words: string;
  externalChars: number;
  instructionChars: number;
  /** The name of whatever the client names: files, sources, skills. */
  name: string;
  pinnedMatters: number;
  /** The references of the message to skills the turn cannot use. */
  skillReferences: number;
  skillBodyChars: number;
  skillCount: number;
};

const LARGEST = {
  blocks: 900,
  blockChars: 1400,
  words: 'The "Tenant" pays the rent\n',
  externalChars: 40_000,
  instructionChars: ORGANIZATION_AI_INSTRUCTIONS_MAX_LENGTH,
  name: LONGEST_NAME,
  pinnedMatters: CHAT_CONTEXT_MATTERS_MAX,
  skillReferences: 900,
  skillBodyChars: 40_000,
  skillCount: LIMITS.agentSkillsChatMetadataMax,
} as const satisfies Sizes;

const filled = (words: string, length: number): string =>
  words.repeat(Math.ceil(length / words.length)).slice(0, length);

const snapshotOf = ({ blockChars, blocks, words }: Sizes) => ({
  blocks: Array.from({ length: blocks }, (_, index) => ({
    id: `block-${String(index)}`,
    kind: "paragraph" as const,
    text: `${String(index)} ${filled(words, blockChars)}`,
  })),
});

const activeSkill = (name: string, body: string): ActiveChatSkillContext => ({
  binding: UNBOUND,
  body,
  copyVersion: "working-1.0",
  description: "Reviews a lease.",
  displayName: name.slice(0, columnMaxChars(agentSkills.name)),
  documentedChatReads: LONGEST_READS,
  editable: true,
  excludedChatTools: [],
  id: toSafeId<"agentSkill">("skill_active"),
  origin: "authored",
  requiredTools: Array.from({ length: 80 }, (_, index) =>
    `lease_tool_${String(index)}_`.padEnd(90, "x"),
  ),
  resources: Array.from({ length: 120 }, (_, index) => ({
    path: `references/${"position-".repeat(40)}${String(index)}.md`,
  })),
  source: "installed",
  state: "draft",
  toolName: servedSkill(0),
  unpublishedChanges: true,
  version: longestIn(agentSkills.version),
});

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
  resources: [{ path: "references/positions.md" }],
  source: "installed",
  version: null,
});

const unservedSkill = (index: number): string =>
  `gone-${String(index)}-`.padEnd(SLUG_MAX_CHARS, "x");

const CONNECTORS = Array.from({ length: 30 }, (_, index) => ({
  connectorId: createSafeId<"mcpConnector">(),
  description: "Searches the register of tenancies. ".repeat(10),
  displayName: `Register ${String(index)}`,
  exposedToolNames: [],
  slug: `register-${String(index)}`,
  toolNames: ["search"],
}));
const CONNECTABLE = {
  connectors: Array.from({ length: 50 }, (_, index) => ({
    displayName: "R".repeat(160),
    slug: `${String(index)}-`.padEnd(80, "s"),
  })),
  continuation: { type: "more-available", afterSlug: "s".repeat(80) },
} as const;

let testDb: TestDatabase;
let ids: TestIds;
const ANSWER_ID = createSafeId<"chatMessage">();
const DECISION_ID = createSafeId<"caseLawDecision">();
const STATUTE_ID = createSafeId<"legislationDocument">();
let library: Awaited<ReturnType<typeof seedLibraryBook>>;

const textContent = (content: string) =>
  toPersistedChatMessageContentV3({ data: [{ type: "text", content }] });

const markRows = (targetType: "decision" | "statute", targetId: string) =>
  Array.from({ length: 60 }, (_, index) => ({
    organizationId: ids.orgA,
    userId: ids.userA1,
    targetType,
    targetId,
    visibility: "private" as const,
    kind: "comment" as const,
    body: "The notice period starts here. ".repeat(20),
    quote: "The tenant pays the rent. ".repeat(20),
    blockAnchorId: "p-1",
    startOffset: 0,
    endOffset: 9,
    createdAt: new Date(Date.UTC(2025, 0, 1, 0, index)),
  }));

const EDITS = 32;

/** One member's matter and library with every stored name at its longest. */
beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  await testDb
    .update(workspaces)
    .set({ name: longestIn(workspaces.name) })
    .where(eq(workspaces.id, ids.wsA1));
  await testDb.insert(properties).values(
    Array.from({ length: 60 }, () => ({
      id: createSafeId<"property">(),
      workspaceId: ids.wsA1,
      name: longestIn(properties.name),
      content: { version: 1 as const, type: "text" as const },
      tool: { version: 1 as const, type: "manual-input" as const },
      status: "fresh" as const,
    })),
  );
  await testDb.insert(aiMemories).values(
    Array.from({ length: 15 }, (_, index) => {
      const content = `${String(index)} ${"Quotes the lease by article. ".repeat(20)}`;
      return {
        organizationId: ids.orgA,
        userId: ids.userA1,
        scope: "user" as const,
        kind: "preference" as const,
        content,
        dedupKey: sha256Hex(content),
        source: "user" as const,
        status: "active" as const,
        createdBy: ids.userA1,
      };
    }),
  );
  await testDb.insert(agentSkills).values(
    Array.from({ length: LIMITS.agentSkillsPerUser }, (_, index) => {
      const slug = `lease-review-${String(index)}-`.padEnd(SLUG_MAX_CHARS, "x");
      return {
        id: createSafeId<"agentSkill">(),
        organizationId: ids.orgA,
        userId: ids.userA1,
        scope: "private" as const,
        origin: "authored" as const,
        slug,
        name: slug,
        description: "Reviews a lease. ".repeat(60),
        metadata: {},
        contentHash: sha256Hex(slug),
        body: "Read the lease first.",
        enabled: true,
      };
    }),
  );
  await testDb.insert(chatBrowserSiteNotes).values(
    Array.from({ length: BROWSER_SITE_NOTE_SITES_MAX }, (_, index) => ({
      id: createSafeId<"chatBrowserSiteNote">(),
      organizationId: ids.orgA,
      userId: ids.userA1,
      origin: `https://register-${String(index)}.${"tenancies.".repeat(40)}example.test`,
      kind: "works" as const,
      step: "Open the search form",
      text: "The form takes a parcel number.",
    })),
  );
  await testDb.insert(chatMessages).values({
    id: ANSWER_ID,
    threadId: ids.chatThreadWorkspaceA1,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    role: "assistant",
    content: toPersistedChatMessageContentV3({
      data: [
        { type: "text", content: "The lease ends in month 0." },
        ...DELIVERED_FILE_PARTS,
      ],
    }),
    revision: EDITS,
  });
  // One stored file is enough for the chat's answers to be searched.
  const storedFileId = createSafeId<"userFile">();
  await testDb.insert(userFiles).values({
    id: storedFileId,
    threadId: ids.chatThreadWorkspaceA1,
    userId: ids.userA1,
    fileName: "Lease.pdf",
    mimeType: PDF_MIME_TYPE,
    sizeBytes: 1,
    sha256Hex: sha256Hex(storedFileId),
    s3Key: createUserFileKey({
      fileId: storedFileId,
      mimeType: PDF_MIME_TYPE,
      organizationId: ids.orgA,
    }),
  });
  await testDb.insert(chatMessageRevisions).values(
    Array.from({ length: EDITS }, (_, index) => ({
      messageId: ANSWER_ID,
      threadId: ids.chatThreadWorkspaceA1,
      workspaceId: ids.wsA1,
      revision: index,
      content: textContent(
        `The lease ends in ${`month ${String(EDITS - index)} `.repeat(40)}.`,
      ),
      edit: { type: CHAT_MESSAGE_EDIT_TYPE.revert, toRevision: 0 },
      createdBy: ids.userA1,
    })),
  );
  await testDb.insert(caseLawDecisions).values({
    id: DECISION_ID,
    sourceId: ids.caseLawSourceId,
    caseNumber: longestIn(caseLawDecisions.caseNumber),
    court: longestIn(caseLawDecisions.court),
    country: "CZE",
    decisionDate: "2025-01-31",
    decisionType: longestIn(caseLawDecisions.decisionType),
    language: "cs",
    fulltext: "The court dismissed the claim. ".repeat(2000),
  });
  const statuteSourceId = createSafeId<"legislationSource">();
  await testDb.insert(legislationSources).values({
    id: statuteSourceId,
    adapterKey: `fit-${statuteSourceId}`,
    name: "Collection of laws",
  });
  await testDb.insert(legislationDocuments).values({
    id: STATUTE_ID,
    sourceId: statuteSourceId,
    eli: longestIn(legislationDocuments.eli),
    title: LONGEST_NAME,
    country: "CZE",
    documentType: longestIn(legislationDocuments.documentType),
    language: "cs",
    fulltext: "The tenant pays the rent. ".repeat(3000),
    status: "current",
  });
  await testDb
    .insert(legalReaderAnnotations)
    .values([
      ...markRows("decision", DECISION_ID),
      ...markRows("statute", STATUTE_ID),
    ]);
  library = await seedLibraryBook({
    organizationId: ids.orgA,
    revisions: [
      Array.from({ length: 50 }, () => ({
        title: longestIn(librarySections.title),
        plainText: "The rent is due monthly. ".repeat(400),
      })),
    ],
    scopedDb: memberScopedDb(testDb, member()),
    title: longestIn(libraryWorks.title),
    userId: ids.userA1,
  });
  await testDb
    .update(libraryWorks)
    .set({
      authors: Array.from({ length: LIBRARY_WORK_AUTHORS_MAX_COUNT }, () =>
        "a".repeat(LIBRARY_WORK_AUTHOR_MAX_LENGTH),
      ),
      primaryActEli: longestIn(libraryWorks.primaryActEli),
    })
    .where(eq(libraryWorks.id, library.workId));
  await testDb
    .update(libraryEditions)
    .set({
      editionLabel: longestIn(libraryEditions.editionLabel),
      publisher: longestIn(libraryEditions.publisher),
    })
    .where(eq(libraryEditions.id, library.editionId));
});

afterAll(async () => {
  await releaseRlsFixture();
});

const member = () => ({
  organizationId: ids.orgA,
  userId: ids.userA1,
  workspaceIds: [ids.wsA1, ids.wsA2],
});

const featureAccess = () =>
  createFeatureAccessSnapshot({
    organizationId: ids.orgA,
    userId: ids.userA1,
    decisions: new Map([
      [
        AI_MEMORY_FEATURE_ID,
        decideFeatureAccess({
          registry: FEATURE_REGISTRY,
          featureId: AI_MEMORY_FEATURE_ID,
          organizationId: ids.orgA,
          userId: ids.userA1,
          membership: true,
          user: { email: "member@example.test", emailVerified: true },
          grants: {
            [AI_MEMORY_FEATURE_ID]: [
              { type: "organization", organizationId: ids.orgA },
            ],
          },
        }),
      ],
    ]),
  });

type OpenDocument = "file" | "draft" | "template";
const DOCUMENTS = [
  "file",
  "draft",
  "template",
] as const satisfies OpenDocument[];
/** What a turn takes from storage beside an open document. */
const STORED = [
  "matter",
  "memories",
  "edits",
  "decision",
  "statute",
  "library",
  "site notes",
  "connectors",
] as const;
type Stored = (typeof STORED)[number];

type TurnOptions = {
  open: readonly OpenDocument[];
  place: Place;
  /** The skills the message references. */
  requested: number;
  sizes: Sizes;
  stored: readonly Stored[];
};

/** The turn's sections as the send puts them together. */
const turnSections = async ({
  open,
  place,
  requested,
  sizes,
  stored,
}: TurnOptions) => {
  // Bun collects garbage when the event loop turns, and the test database
  // answers without a turn: without this one, the text of every prompt built
  // here would stay in memory until the last test.
  await nextMacrotask();
  const promptTarget = targetOf(place, sizes.skillCount);
  const docxEditSnapshot = snapshotOf(sizes);
  const skillBody = filled("Read the lease first.\n", sizes.skillBodyChars);
  const parts = (
    await buildChatSystemPromptParts({
      activeDecision: stored.includes("decision")
        ? { decisionId: DECISION_ID }
        : undefined,
      activeDraft: open.includes("draft")
        ? {
            originChatMessageId: toSafeId<"chatMessage">("message_origin"),
            originChatThreadId: toSafeId<"chatThread">("thread_origin"),
            toolCallId: "tool-draft",
            fileName: sizes.name,
            docxEditSnapshot,
          }
        : undefined,
      activeExternal: {
        connectorSlug: sizes.name,
        provider: sizes.name,
        snippet: filled("One tenancy. ", sizes.externalChars),
        sourceToolName: sizes.name,
        title: sizes.name,
        url: `https://register.example.test/${"t".repeat(600)}`,
        text: filled("The register lists one tenancy. ", sizes.externalChars),
      },
      activeFile: open.includes("file")
        ? {
            docxEditSnapshot,
            entityId: ids.entityA1,
            fileName: sizes.name,
            supportsDocxEdits: true,
          }
        : undefined,
      activeLibraryEdition: stored.includes("library")
        ? {
            editionId: library.editionId,
            sectionId:
              library.sectionIds.at(0)?.at(0) ??
              panic("The book has a section"),
          }
        : undefined,
      activeSkillContext: activeSkill(sizes.name, skillBody),
      activeStatute: stored.includes("statute")
        ? { documentId: STATUTE_ID }
        : undefined,
      activeTemplate: open.includes("template")
        ? {
            templateId: ids.templateA,
            fileName: sizes.name,
            docxEditSnapshot,
          }
        : undefined,
      browserExtension:
        place.reader === "local_run"
          ? BROWSER_EXTENSION_LOCAL_RUN
          : {
              protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
              status: BROWSER_EXTENSION_STATUS.connected,
            },
      caseLawDb: Object.assign(
        async <T>(fn: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
          await withPublicLawReaderRole(
            testDb,
            async (tx) => await fn(asTestRaw<CaseLawPublicReadTransaction>(tx)),
          ),
        caseLawPublicReadDb,
      ),
      legislationDb: Object.assign(
        async <T>(fn: (tx: LegislationReadTransaction) => Promise<T>) =>
          await withPublicLawReaderRole(
            testDb,
            async (tx) => await fn(asTestRaw<LegislationReadTransaction>(tx)),
          ),
        legislationPublicReadDb,
      ),
      contextMatterIds: Array.from(
        { length: sizes.pinnedMatters },
        (_, index) =>
          toSafeId<"workspace">(
            `33333333-3333-4333-8333-${String(index).padStart(12, "0")}`,
          ),
      ),
      ...(stored.includes("memories")
        ? { featureAccessContext: { featureAccessSnapshot: featureAccess() } }
        : {}),
      hasReachableMatter: true,
      messages: stored.includes("edits")
        ? [
            asTestRaw<ChatMessage>({
              id: ANSWER_ID,
              role: "assistant",
              parts: [],
            }),
          ]
        : [],
      offeredToolNamesForSkills: () => new Set(),
      organizationAIInstructions: filled(
        "Answer in Czech. ",
        sizes.instructionChars,
      ),
      organizationId: ids.orgA,
      practiceJurisdictions: LONGEST_JURISDICTIONS,
      promptTarget,
      refRegistry: createChatRefRegistry(),
      requestedSkillNames: new Set(),
      safeDb: memberSafeDb(testDb, member()),
      skillBindingScope: NO_SKILL_BINDING_SCOPE,
      threadId: ids.chatThreadWorkspaceA1,
      userContext: LONGEST_USER_CONTEXT,
      userId: ids.userA1,
      workspaceId:
        stored.includes("matter") || open.includes("file") ? ids.wsA1 : null,
    })
  ).unwrap();
  const sections: readonly PromptSection[] = [
    ...parts.untrustedParts,
    ...connectorPromptSections(promptTarget, {
      connectable: stored.includes("connectors") ? CONNECTABLE : undefined,
      connected: stored.includes("connectors") ? CONNECTORS : [],
    }),
    promptSection("requestedSkills", (maxChars) =>
      buildRequestedSkillsSection(
        {
          loaded: Array.from({ length: requested }, (_, index) =>
            requestedSkill(servedSkill(index), skillBody),
          ),
          // The run serves the first of them, as many as it has skills.
          notPreloaded: Array.from(
            { length: sizes.skillReferences },
            (_, index) => servedSkill(requested + index),
          ),
          unavailable: Array.from(
            { length: sizes.skillReferences },
            (_, index) => unservedSkill(index),
          ),
        },
        promptTarget,
        maxChars,
      ),
    ),
  ];
  return { parts, sections };
};

/** The turn's prompt as the send fits it for its reader. */
const systemPrompt = async (options: TurnOptions): Promise<string> => {
  const { parts, sections } = await turnSections(options);
  const untrusted = fitChatUntrustedPrompt({
    maxChars: roomOf(options.place),
    parts: sections,
    safeLayers: parts.safeLayers,
  });
  return `${chatSafePromptText(parts.safeLayers)}${untrusted}`;
};

const BLOCK_LIST = /(?:Open|Editable) \w+ blocks:\n```json\n(.*)\n```/gu;

/** The paragraphs each open document's list holds, by their index. */
const listedParagraphs = (prompt: string): number[][] =>
  [...prompt.matchAll(BLOCK_LIST)].map(([, list = ""]) => {
    const blocks = asTestRaw<{ blockId: string; text: string }[]>(
      JSON.parse(list),
    );
    return blocks.map(({ blockId, text }) => {
      const index = Number(blockId.replace("block-", ""));
      expect(text.startsWith(`${String(index)} `)).toBe(true);
      return index;
    });
  });

const LONGEST_ANSWERS: ChatConsultWorkerRecord[] = Array.from(
  { length: CHAT_CONSULT_MAX_WORKERS },
  (_, index) => ({
    id: `worker-${String(index)}`,
    target: {
      kind: "cloud",
      provider: "anthropic",
      modelId: "claude-sonnet-5",
    },
    actualProvider: "anthropic",
    actualModelId: "claude-sonnet-5",
    status: CHAT_CONSULT_WORKER_STATUS.done,
    answer: "a".repeat(CHAT_CONSULT_MAX_ANSWER_CHARS),
  }),
);

const expectTakenByTheReader = (place: Place, system: string) => {
  switch (place.reader) {
    case "local_run":
      expect(
        fitsRunStartWireFrame({
          ...START,
          instructions: localRunInstructions(system),
        }),
      ).toBe(true);
      return;
    case "consult_answer":
      // It can call nothing, so no section may tell it to.
      expect(toolsNamedIn(system)).toEqual([]);
      expect(
        consultSynthesisInstructions(
          system,
          buildConsultSynthesisInstructions(
            LONGEST_ANSWERS,
            localConsultAnswersMaxChars(system.length),
          ),
        ).length,
      ).toBeLessThanOrEqual(DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH);
      return;
    default:
      place satisfies never;
      panic("Unhandled place");
  }
};

/** What the prompt says of a document whose list ends early. */
const cutSentence = (
  where: Place,
  open: OpenDocument,
  { listed, total }: { listed: number; total: number },
): string => {
  const noun = open === "file" ? "document" : open;
  const count =
    listed === 0
      ? `The editor showed ${String(total)} paragraphs when the user sent the message, and none of them fits here.`
      : `the list holds its first ${String(listed)} of ${String(total)} paragraphs. Never say that the ${noun} ends where the list ends.`;
  const unseen = `${count} You cannot see the rest of the ${noun} in this run`;
  if (open !== "file" || where.reader === "consult_answer") {
    return unseen;
  }
  if (where.file === "in the folder") {
    return `${count} The rest is in the file in your folder, as last saved`;
  }
  return where.tools === "none"
    ? unseen
    : `${count} The rest is in the saved document: read it with \`${READ_TOOL}\``;
};

const PLACES = [
  { reader: "local_run", file: "in the folder", tools: "all" },
  { reader: "local_run", file: "too large to copy", tools: "all" },
  { reader: "local_run", file: "too large to copy", tools: "none" },
  { reader: "local_run", file: "not handed over", tools: "read" },
  { reader: "consult_answer" },
] as const satisfies Place[];

/** The sections the reader's prompt has. */
const sectionsOf = (reader: Place["reader"]): string[] =>
  Object.entries(PROMPT_SECTION_LEAST_CHARS).flatMap(([section, least]) =>
    least[reader] === 0 ? [] : [section],
  );

const place: fc.Arbitrary<Place> = fc.oneof(
  fc.record({
    reader: fc.constant("local_run" as const),
    file: fc.constantFrom<RunFile>(
      "in the folder",
      "too large to copy",
      "not handed over",
    ),
    tools: fc.constantFrom("none" as const, "read" as const, "all" as const),
  }),
  fc.record({ reader: fc.constant("consult_answer" as const) }),
);

/** From nothing to the largest, and the largest often. */
const upTo = (max: number): fc.Arbitrary<number> =>
  fc.oneof(fc.constant(max), fc.nat({ max: 5 }), fc.nat({ max }));

const sizes: fc.Arbitrary<Sizes> = fc.record({
  blocks: upTo(LARGEST.blocks),
  blockChars: upTo(LARGEST.blockChars),
  words: fc.constantFrom(
    LARGEST.words,
    "Nájemce uhradí nájemné. ",
    "clause\u2028",
    "\\",
    "賃借人は賃料を支払う。",
    "😀",
  ),
  externalChars: upTo(LARGEST.externalChars),
  instructionChars: upTo(LARGEST.instructionChars),
  name: fc.constantFrom<string>(
    LARGEST.name,
    "Lease agreement.docx",
    "\\".repeat(600),
  ),
  pinnedMatters: upTo(LARGEST.pinnedMatters),
  skillReferences: upTo(LARGEST.skillReferences),
  skillBodyChars: upTo(LARGEST.skillBodyChars),
  skillCount: upTo(LARGEST.skillCount),
});

/** One open document of any size, for any reader and with any stored content. */
const instructionsFit = (open: OpenDocument) =>
  fc.property(
    place,
    sizes,
    fc.nat({ max: REQUESTED_SKILLS_PRELOAD_MAX }),
    fc.oneof(fc.constant([...STORED]), fc.subarray([...STORED])),
    async (where, amounts, requested, stored) => {
      const system = await systemPrompt({
        open: [open],
        place: where,
        requested,
        sizes: amounts,
        stored,
      });
      expectTakenByTheReader(where, system);
      expect(system.length).toBeLessThanOrEqual(roomOf(where));
      expect(system.isWellFormed()).toBe(true);

      const [listed = []] = listedParagraphs(system);
      // The first paragraphs, whole and in order.
      expect(listed).toEqual(listed.map((_, index) => index));
      if (listed.length < amounts.blocks) {
        expect(system).toContain(
          cutSentence(where, open, {
            listed: listed.length,
            total: amounts.blocks,
          }),
        );
      } else {
        expect(system).not.toMatch(
          /the list holds its first|only the first \d+ blocks|none of them fits/u,
        );
      }
    },
  );

describe("the instructions of a run on the member's computer", () => {
  test.each(PLACES)(
    "every section is no longer than its stated least when it has no room: %o",
    async (where) => {
      const { parts, sections } = await turnSections({
        open: DOCUMENTS,
        place: where,
        requested: REQUESTED_SKILLS_PRELOAD_MAX,
        sizes: LARGEST,
        stored: STORED,
      });
      const opened = sections.filter(
        ({ fit }) => fit(Number.POSITIVE_INFINITY) !== "",
      );
      // A section this test leaves closed is not proven to keep to its number.
      if (where.reader === "consult_answer" || where.tools === "all") {
        expect(new Set<string>(opened.map(({ section }) => section))).toEqual(
          new Set(sectionsOf(where.reader)),
        );
      }
      const wrong = opened.flatMap(({ fit, section }) => {
        const text = fit(0);
        const stated = PROMPT_SECTION_LEAST_CHARS[section][where.reader];
        return text.length > stated || EMPTY_FENCE.test(text)
          ? [{ section, stated, text }]
          : [];
      });
      expect(wrong).toEqual([]);
      expect(
        chatSafePromptText(
          appendAnonymizedModeHintToChatSafePrompt(
            parts.safeLayers,
            targetOf(where, LARGEST.skillCount),
          ),
        ).length,
      ).toBeLessThanOrEqual(FIXED_RULES_MAX_CHARS[where.reader]);
    },
  );

  test("a run's instructions fit and count the paragraphs they list of an open file", async () => {
    await assertProperty(
      "a run's instructions fit and count the paragraphs they list of an open file",
      instructionsFit("file"),
      { numRuns: 20 },
    );
  });

  test("a run's instructions fit and count the paragraphs they list of an open draft", async () => {
    await assertProperty(
      "a run's instructions fit and count the paragraphs they list of an open draft",
      instructionsFit("draft"),
      { numRuns: 20 },
    );
  });

  test("a run's instructions fit and count the paragraphs they list of an open template", async () => {
    await assertProperty(
      "a run's instructions fit and count the paragraphs they list of an open template",
      instructionsFit("template"),
      { numRuns: 20 },
    );
  });

  test.each(PLACES)(
    "fit with everything open at once at its largest: %o",
    async (where) => {
      const system = await systemPrompt({
        open: DOCUMENTS,
        place: where,
        requested: REQUESTED_SKILLS_PRELOAD_MAX,
        sizes: LARGEST,
        stored: STORED,
      });
      expectTakenByTheReader(where, system);
      expect(listedParagraphs(system).length).toBeLessThanOrEqual(3);
      // The room is used, not only kept.
      expect(system.length).toBeGreaterThan(roomOf(where) - 8000);
    },
  );

  test("a list that gives way counts what it shows and says how to go on", async () => {
    const { sections } = await turnSections({
      open: [],
      place: PLACES[0],
      requested: 0,
      sizes: LARGEST,
      stored: ["matter", "connectors"],
    });
    const cut = (name: PromptSectionName): string =>
      sections.find(({ section }) => section === name)?.fit(3000) ??
      panic(`No ${name} section`);

    const matterProperties = cut("matterProperties");
    const names = matterProperties.match(/"(?:[^"\\]|\\.)*" \(\w+\)/gu) ?? [];
    expect(names.length).toBeGreaterThan(0);
    expect(matterProperties).toContain(
      `These are the first ${String(names.length)}; the matter has more.`,
    );

    const connectable = cut("connectableConnectors");
    const last = CONNECTABLE.connectors.findLast(({ slug }) =>
      connectable.includes(slug),
    );
    expect(last).toBeDefined();
    expect(last).not.toEqual(CONNECTABLE.connectors.at(-1));
    expect(connectable).toEndWith(
      `with ${JSON.stringify({ afterSlug: last?.slug })} to continue the catalog.`,
    );
  });

  test("what a consult's answers take without any of their text fits the room kept for them", () => {
    const withoutText = buildConsultSynthesisInstructions(LONGEST_ANSWERS, 0);
    expect(withoutText.length).toBeLessThan(CONSULT_ANSWERS_RESERVED_CHARS / 4);
  });
});
