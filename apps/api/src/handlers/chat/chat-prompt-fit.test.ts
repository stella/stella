import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { CHAT_EDIT_APPLY_MODE } from "@stll/api-contract";
import {
  CHAT_CONSULT_MAX_ANSWER_CHARS,
  CHAT_CONSULT_MAX_WORKERS,
  CHAT_CONSULT_WORKER_STATUS,
} from "@stll/api-contract/chat-consult";
import type { ChatConsultWorkerRecord } from "@stll/api-contract/chat-consult";
import { DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH } from "@stll/api-contract/desktop-runner";
import { assertProperty } from "@stll/property-testing";

import type { SafeDb } from "@/api/db/safe-db";
import type { ActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import {
  buildActiveFileSection,
  buildChatSystemPromptParts,
  buildRequestedSkillsSection,
  chatSafePromptText,
  fitChatUntrustedPrompt,
} from "@/api/handlers/chat/chat-prompt";
import type { ChatPromptTarget } from "@/api/handlers/chat/chat-prompt";
import type { LocalRunOpenFile } from "@/api/handlers/chat/local-run-open-file";
import { buildConsultSynthesisInstructions } from "@/api/handlers/chat/multi-model-consult";
import {
  consultSynthesisInstructions,
  localConsultAnswersMaxChars,
  localRunInstructions,
  systemPromptMaxChars,
} from "@/api/handlers/chat/run-instructions";
import type { SystemPromptReader } from "@/api/handlers/chat/run-instructions";
import {
  NO_SKILL_BINDING_SCOPE,
  UNBOUND,
} from "@/api/lib/agent-skills/binding";
import type { LoadedChatSkill } from "@/api/lib/agent-skills/skills";
import { toSafeId } from "@/api/lib/branded-types";
import { fittedPart } from "@/api/lib/chat/prompt-parts";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { fitsRunStartWireFrame } from "@/api/lib/desktop-runner/control";
import type { StartLocalRunInput } from "@/api/lib/desktop-runner/control";
import { LIMITS } from "@/api/lib/limits";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * Whatever is open and pinned, a run on the member's computer gets
 * instructions it can take, and they are true about what they leave out.
 */

const MATTER_ID = toSafeId<"workspace">("11111111-1111-4111-8111-111111111111");
const ENTITY_ID = toSafeId<"entity">("66666666-6666-4666-8666-666666666666");
const FILE_PATH =
  "attachments/dddddddd-dddd-4ddd-8ddd-dddddddddddd/Lease agreement.docx";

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
        path: FILE_PATH,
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

const READ_TOOL = "read_content_across_matters";

type Place =
  | { reader: "local_run"; file: RunFile; tools: "none" | "read" }
  | { reader: "local_consult_synthesizer" };

const targetOf = (place: Place, skillCount: number): ChatPromptTarget => {
  switch (place.reader) {
    case "local_run":
      return {
        type: "local_run",
        openFile: RUN_FILES[place.file],
        skillTools: Array.from({ length: skillCount }, (_, index) => ({
          name: `skill-${String(index)}`,
          toolName: `skill__${String(index).padStart(3, "0")}_${"x".repeat(53)}`,
          description: "Reviews a lease against the firm's positions. ".repeat(
            20,
          ),
          source: "installed" as const,
        })),
        stellaTools: new Set(place.tools === "read" ? [READ_TOOL] : []),
        stellaWrites: "asks",
        webSearch: "asks",
      };
    case "local_consult_synthesizer":
      return {
        type: "cloud",
        tools: {
          docxEditMode: CHAT_EDIT_APPLY_MODE.manual,
          templateAuthoring: true,
          documentReview: true,
          webResearch: true,
          folioAgentDocTools: true,
          library: true,
          subagents: true,
        },
      };
    default:
      place satisfies never;
      return panic("Unhandled place");
  }
};

type Sizes = {
  blocks: number;
  /** Length of each block's text. */
  blockChars: number;
  /** What the text is made of, some of it longer once escaped. */
  words: string;
  externalChars: number;
  instructionChars: number;
  pinnedMatters: number;
  skillBodyChars: number;
  skillCount: number;
};

const LARGEST = {
  blocks: 900,
  blockChars: 1400,
  words: 'The "Tenant" pays the rent\n',
  externalChars: 40_000,
  instructionChars: 3000,
  pinnedMatters: 256,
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

const activeSkill = (body: string): ActiveChatSkillContext => ({
  binding: UNBOUND,
  body,
  copyVersion: "working-1.0",
  description: "Reviews a lease.",
  displayName: "Lease review",
  documentedChatReads: [],
  editable: true,
  excludedChatTools: [],
  id: toSafeId<"agentSkill">("skill_active"),
  origin: "authored",
  requiredTools: [],
  resources: Array.from({ length: 120 }, (_, index) => ({
    path: `references/${"position-".repeat(40)}${String(index)}.md`,
  })),
  source: "installed",
  state: "published",
  toolName: "skill-0",
  unpublishedChanges: false,
  version: "1.0",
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

type OpenDocument = "file" | "draft" | "template";

type TurnOptions = {
  open: readonly OpenDocument[];
  place: Place;
  /** The skills the message references. */
  requested: number;
  sizes: Sizes;
};

/** The turn's prompt as the send assembles and fits it. */
const systemPrompt = async ({
  open,
  place,
  requested,
  sizes,
}: TurnOptions): Promise<string> => {
  const promptTarget = targetOf(place, sizes.skillCount);
  const refRegistry = createChatRefRegistry();
  const docxEditSnapshot = snapshotOf(sizes);
  const skillBody = filled("Read the lease first.\n", sizes.skillBodyChars);
  const parts = (
    await buildChatSystemPromptParts({
      activeDecision: undefined,
      activeDraft: open.includes("draft")
        ? {
            originChatMessageId: toSafeId<"chatMessage">("message_origin"),
            originChatThreadId: toSafeId<"chatThread">("thread_origin"),
            toolCallId: "tool-draft",
            fileName: "Notice of termination.docx",
            docxEditSnapshot,
          }
        : undefined,
      activeExternal: {
        title: "Tenancy register",
        url: "https://register.example.test/tenancies",
        text: filled("The register lists one tenancy. ", sizes.externalChars),
      },
      activeFile: undefined,
      activeSkillContext: activeSkill(skillBody),
      activeStatute: undefined,
      activeTemplate: open.includes("template")
        ? {
            templateId: toSafeId<"template">("template_open"),
            fileName: "Power of attorney.docx",
            docxEditSnapshot,
          }
        : undefined,
      contextMatterIds: Array.from(
        { length: sizes.pinnedMatters },
        (_, index) =>
          toSafeId<"workspace">(
            `33333333-3333-4333-8333-${String(index).padStart(12, "0")}`,
          ),
      ),
      hasReachableMatter: true,
      messages: [],
      offeredToolNamesForSkills: () => new Set(),
      organizationAIInstructions: filled(
        "Answer in Czech. ",
        sizes.instructionChars,
      ),
      organizationId: toSafeId<"organization">("org_fit"),
      practiceJurisdictions: [],
      promptTarget,
      refRegistry,
      requestedSkillNames: new Set(),
      // The one read a turn without a member makes is the open template's.
      safeDb: asTestRaw<SafeDb>(async () => Result.ok([])),
      skillBindingScope: NO_SKILL_BINDING_SCOPE,
      threadId: toSafeId<"chatThread">("thread_fit"),
      userContext: undefined,
      workspaceId: null,
    })
  ).unwrap();
  const untrusted = fitChatUntrustedPrompt({
    maxChars: systemPromptMaxChars(place.reader satisfies SystemPromptReader),
    parts: [
      ...parts.untrustedParts,
      fittedPart((maxChars) =>
        buildActiveFileSection({
          activeFile: {
            docxEditSnapshot,
            entityId: ENTITY_ID,
            fileFieldId: toSafeId<"field">("field_open"),
            fileName: "Lease agreement.docx",
            supportsDocxEdits: true,
          },
          entityExists: open.includes("file"),
          maxChars,
          promptTarget,
          refRegistry,
          workspaceId: MATTER_ID,
        }),
      ),
      fittedPart((maxChars) =>
        buildRequestedSkillsSection(
          {
            loaded: Array.from({ length: requested }, (_, index) =>
              requestedSkill(`skill-${String(index)}`, skillBody),
            ),
            notPreloaded: [],
            unavailable: [],
          },
          promptTarget,
          maxChars,
        ),
      ),
    ],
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
    case "local_consult_synthesizer":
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
  place: Place,
  open: OpenDocument,
  { listed, total }: { listed: number; total: number },
): string => {
  if (place.reader === "local_consult_synthesizer") {
    return `only the first ${String(listed)} blocks (of ${String(total)}) are listed below`;
  }
  const count =
    listed === 0
      ? `The editor showed ${String(total)} paragraphs when the user sent the message, and none of them fits here.`
      : `the list holds its first ${String(listed)} of ${String(total)} paragraphs. Never say that the ${open === "file" ? "document" : open} ends where the list ends.`;
  if (open !== "file") {
    return `${count} You cannot see the rest of the ${open} in this run`;
  }
  if (place.file === "in the folder") {
    return `${count} The rest is in the file in your folder, as last saved`;
  }
  return place.tools === "read"
    ? `${count} The rest is in the saved document: read it with \`${READ_TOOL}\``
    : `${count} You cannot see the rest of the document in this run`;
};

const place: fc.Arbitrary<Place> = fc.oneof(
  fc.record({
    reader: fc.constant("local_run" as const),
    file: fc.constantFrom<RunFile>(
      "in the folder",
      "too large to copy",
      "not handed over",
    ),
    tools: fc.constantFrom("none" as const, "read" as const),
  }),
  fc.record({ reader: fc.constant("local_consult_synthesizer" as const) }),
);

const sizes: fc.Arbitrary<Sizes> = fc.record({
  blocks: fc.oneof(fc.nat({ max: 5 }), fc.nat({ max: LARGEST.blocks })),
  blockChars: fc.nat({ max: LARGEST.blockChars }),
  words: fc.constantFrom(
    LARGEST.words,
    "Nájemce uhradí nájemné. ",
    "clause\u2028",
    "\\",
    "賃借人は賃料を支払う。",
  ),
  externalChars: fc.nat({ max: LARGEST.externalChars }),
  instructionChars: fc.nat({ max: LARGEST.instructionChars }),
  pinnedMatters: fc.nat({ max: LARGEST.pinnedMatters }),
  skillBodyChars: fc.nat({ max: LARGEST.skillBodyChars }),
  skillCount: fc.nat({ max: LARGEST.skillCount }),
});

describe("the instructions of a run on the member's computer", () => {
  test("fit whatever is open, and state how much of the document they list", async () => {
    await assertProperty(
      "a run's instructions fit and count the paragraphs they list",
      fc.asyncProperty(
        place,
        fc.constantFrom<OpenDocument>("file", "draft", "template"),
        sizes,
        fc.nat({ max: 3 }),
        async (where, open, amounts, requested) => {
          const system = await systemPrompt({
            open: [open],
            place: where,
            requested,
            sizes: amounts,
          });
          expectTakenByTheReader(where, system);
          expect(system.length).toBeLessThanOrEqual(
            systemPromptMaxChars(where.reader),
          );

          const [listed = []] = listedParagraphs(system);
          // The first paragraphs, whole and in order.
          expect(listed).toEqual(listed.map((_, index) => index));
          const sentence = cutSentence(where, open, {
            listed: listed.length,
            total: amounts.blocks,
          });
          if (listed.length < amounts.blocks) {
            expect(system).toContain(sentence);
          } else {
            expect(system).not.toMatch(
              /the list holds its first|only the first \d+ blocks|none of them fits/u,
            );
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  test.each([
    { reader: "local_run", file: "in the folder", tools: "read" },
    { reader: "local_run", file: "too large to copy", tools: "none" },
    { reader: "local_consult_synthesizer" },
  ] as const satisfies Place[])(
    "fit with everything open at once at its largest: %o",
    async (where) => {
      const system = await systemPrompt({
        open: ["file", "draft", "template"],
        place: where,
        requested: 3,
        sizes: LARGEST,
      });
      expectTakenByTheReader(where, system);
      const lists = listedParagraphs(system);
      expect(lists.length).toBeLessThanOrEqual(3);
      // The room is used, not only kept.
      expect(system.length).toBeGreaterThan(
        systemPromptMaxChars(where.reader) - 8000,
      );
    },
  );
});
