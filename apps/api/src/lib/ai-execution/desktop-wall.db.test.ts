import { Result } from "better-result";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import "@/api/tests/setup-env";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { SKILL_REF_HREF_PREFIX } from "@stll/api-contract";
import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { type AIRanOn, aiRanOnSchema } from "@stll/api-contract/ai-execution";
import { CHAT_PROMPT_IMPROVEMENT_STRATEGY } from "@stll/api-contract/chat-prompt-improvement";
import type { ChatLocalRunTarget } from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_FEATURE_ID,
  type DesktopRunnerHarnessReport,
} from "@stll/api-contract/desktop-runner";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";
import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/refusal-constants";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { user as authUser } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  agentSkillComments,
  agentSkillProposals,
  agentSkillResources,
  aiExecutionRecords,
  chatMessages,
  chatThreads,
  clauses,
  clauseVersions,
  contactExtractionUploads,
  desktopRunnerCommands,
  desktopRunnerRuns,
  documentProcessingRuns,
  documentUnderstandingRecords,
  entities,
  entityVersions,
  extractedContent,
  featureEnrolments,
  fields,
  organizationAccessStates,
  organizationSettings,
  reportExports,
  templates,
  usageEntitlements,
  usagePolicies,
  usageSeatAssignments,
  workspaceMembers,
  workspaceSearchDocuments,
  workspaceViews,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { RootDatabase } from "@/api/db/types";
import { registerMockAI } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { createAskEmail } from "@/api/handlers/ai/ask-email";
import { createDraftEmail } from "@/api/handlers/ai/draft-email";
import { createSummarizeEmail } from "@/api/handlers/ai/summarize";
import { createExpandCaseLawSearch } from "@/api/handlers/case-law/decisions/search-expand";
import { createRefineCaseLawSearch } from "@/api/handlers/case-law/decisions/search-refine";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { generateThreadTitle } from "@/api/handlers/chat/generate-thread-title";
import { createGetSuggestedPrompts } from "@/api/handlers/chat/get-suggested-prompts";
import { createGetThreadRecap } from "@/api/handlers/chat/get-thread-recap";
import { createImprovePrompt } from "@/api/handlers/chat/improve-prompt";
import { createProposeMessageSpanEdit } from "@/api/handlers/chat/messages/revisions/span-edit";
import { createSuggestThreadTitle } from "@/api/handlers/chat/suggest-thread-title";
import { createTableChart } from "@/api/handlers/chat/table-chart";
import { RECAP_PROMPT_VERSION } from "@/api/handlers/chat/thread-recap";
import { computerSideModels } from "@/api/handlers/chat/turn-place";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { createRewriteClause } from "@/api/handlers/clauses/rewrite";
import { createClauseVersionSummarize } from "@/api/handlers/clauses/versions/summarize";
import { createExtractProcuracao } from "@/api/handlers/contacts/extract-procuracao";
import { createSuggestPlacements } from "@/api/handlers/entities/placements/suggest";
import { createExtractLibraryTitlePage } from "@/api/handlers/library/title-pages/extract";
import { createSuggestPrompt } from "@/api/handlers/properties/prompt/suggest";
import { initBuiltinReportTemplates } from "@/api/handlers/reports/builtin-templates";
import {
  processReportExport,
  reportExportStart,
} from "@/api/handlers/reports/report-export-queue";
import { createExportViewReport } from "@/api/handlers/reports/views/export";
import { createRefineSearchEndpoint } from "@/api/handlers/search/refine";
import { createSummarizeSearchEndpoint } from "@/api/handlers/search/summarize";
import { createGenerateSkillDraft } from "@/api/handlers/skills/drafts/generate";
import { createDraftSkillFromChat } from "@/api/handlers/skills/from-chat/draft";
import { createCreateProposalFromComments } from "@/api/handlers/skills/proposals/from-comments/create";
import { createSuggestSkillImprovements } from "@/api/handlers/skills/proposals/suggest-improvements/create";
import { createRewriteSkillResource } from "@/api/handlers/skills/resources/rewrite";
import { createConditionPreviewHandler } from "@/api/handlers/templates/condition-decisions/get";
import { createSuggestFields } from "@/api/handlers/templates/fields/suggest";
import { createFillTemplateToWorkspace } from "@/api/handlers/templates/fills/create";
import { createFillTemplatePreview } from "@/api/handlers/templates/fills/preview";
import { createPrefillTemplate } from "@/api/handlers/templates/prefill";
import { createPolishTimeEntryNarrative } from "@/api/handlers/time-entries/polish-narrative";
import { isHttpStatusResponse, unwrapStatus } from "@/api/http/status";
import { loadOrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import {
  AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
  memberAIAccessError,
} from "@/api/lib/ai-config-response";
import { readCloudSide } from "@/api/lib/ai-execution/action-place";
import {
  type CompletionSession,
  createCompletionSession,
  customerCompletionDeps,
  type CustomerObjectDeps,
  type CustomerTextDeps,
  generateCustomerObject,
  generateCustomerText,
  REQUEST_ANSWER_MS,
} from "@/api/lib/ai-execution/customer-completion";
import {
  AI_EXECUTION_RECORD_RETENTION_MS,
  pruneAIExecutionRecords,
  readAIExecution,
  recordAIExecution,
  UNRECORDED_RAN_ON,
} from "@/api/lib/ai-execution/execution-records";
import {
  type MemberCallsStart,
  openMemberAction,
  openMemberCalls,
} from "@/api/lib/ai-execution/member-action";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import { MAX_OPEN_COMPLETIONS_PER_MEMBER } from "@/api/lib/desktop-runner/store";
import * as documentProcessingEnqueue from "@/api/lib/document-processing-enqueue";
import { processDocumentDescriptionRun } from "@/api/lib/document-understanding/description-processing";
import {
  type DescriptionRunDependencies,
  executeDescriptionRun,
} from "@/api/lib/document-understanding/description-run";
import {
  composeDocumentStructure,
  fileReading,
} from "@/api/lib/document-understanding/layers";
import { readDocumentUnderstandingRecords } from "@/api/lib/document-understanding/read-record";
import { recordDocumentDescription } from "@/api/lib/document-understanding/record-description";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import {
  buildAiConditionDecider,
  buildAiFieldGenerator,
} from "@/api/lib/docx/ai-field-generator";
import { extractTextForPreview } from "@/api/lib/docx/extract-text";
import { resolveAiFields } from "@/api/lib/docx/resolve-ai-fields";
import { refusedByComputer } from "@/api/lib/errors/action-unavailable-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withActionAdmission } from "@/api/lib/rate-limit/action-admission";
import { ACTION_DESKTOP_PATHS } from "@/api/lib/rate-limit/action-desktop-paths";
import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";
import { RETURN_PERIOD_SCRIPT } from "@/api/lib/rate-limit/action-period-budget";
import { createModelActionAdmitter } from "@/api/lib/rate-limit/model-action-admission";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import * as reportExportQueue from "@/api/lib/report-export-enqueue";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedReportExportId } from "@/api/lib/safe-id-boundaries";
import {
  buildTemplateFillAiWiring,
  WEB_FILL_MS,
} from "@/api/lib/templates/template-fill-usage";
import { contactExtractionUploadKey } from "@/api/lib/uploads/contact-extraction-upload";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { decideMany } from "@/api/lib/workflow/decisions/decide";
import {
  insertTestSkill,
  latestTestSkillRevisionId,
} from "@/api/tests/helpers/agent-skill-db";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { cloudSideModelsOf } from "@/api/tests/helpers/cloud-side-models";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import {
  COMPUTER_HARNESS_VERSION,
  type ComputerBehaviour,
  type ComputerBell,
  connectCompletionComputer,
  createComputerBell,
  createComputerControl,
  disconnectCompletionComputer,
  serveCompletions,
} from "@/api/tests/helpers/completion-computer";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { testOrganizationStateDb } from "@/api/tests/helpers/model-dispatch-admission";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { letterheadTemplate } from "@/api/tests/helpers/template-stories";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  applicationRoleDatabase,
  driverScopedDb,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * The proof that every action kind owned by the customer completion owner
 * runs on the member's computer: the real handler, the real runner control
 * and store, and a computer that reads its `run.start` and answers in the
 * runner protocol's own frames, while the cloud refuses every dispatch.
 */

let testDb: TestDatabase;
let ids: TestIds;
/** The stored files of the proof: its template, and each power of attorney. */
let store: FakeS3;

const testState = createTestState({ file: import.meta.path, config: env });

testState.beforeAll(() => {
  // The cloud the handler checks before any model call is the local mock;
  // the proof's own cloud generation counts dispatches and answers itself.
  testState.setConfig("USE_MOCK_AI", true);
  registerMockAI();
});

// timeout: booting the full PGlite schema can exceed the default hook budget.
testState.beforeAll(async () => {
  // Placements ask for missing descriptions on the owner connection.
  testDb = await initAgentAuthTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  // The narrative polish belongs to time and billing, which the member uses.
  await testDb
    .update(authUser)
    .set({ emailVerified: true })
    .where(eq(authUser.id, ids.userA1));
  await testDb
    .insert(featureEnrolments)
    .values({
      organizationId: ids.orgA,
      userId: ids.userA1,
      featureId: TIME_BILLING,
    })
    .onConflictDoNothing();
  await setAgents("on");
  // The file the description is asked of, as processing left it.
  await seedProcessedFile();
  store = startFakeS3();
  await seedTemplateFile();
  await seedPlacedFile();
  await seedAiTemplates();
}, 60_000);

afterAll(async () => {
  store.stop();
  await releaseAgentAuthTestDb();
});

const clock = createTestClock();
const TIME_BILLING = "time-billing";

const DAY_MS = 86_400_000;

/** The proof's computers live in its own database, at its clock's time. */
const computerStore = () => ({ db: testDb, now: clock.now });

/** The member's computer: connected, with Claude Code taking completions. */
const connectComputer = async (harness?: DesktopRunnerHarnessReport) =>
  await connectCompletionComputer(computerStore(), memberOwner(), harness);

const disconnect = async (desktopId: string) => {
  await disconnectCompletionComputer(computerStore(), desktopId);
};

const serveComputer = (
  binding: Awaited<ReturnType<typeof connectComputer>>,
  behaviours: ComputerBehaviour | readonly ComputerBehaviour[],
  runBell: ReturnType<typeof createLocalRunBell>,
  bell: ComputerBell,
) => serveCompletions(computerStore(), { binding, behaviours, runBell, bell });

/** `work`'s outcome once the served computer has stopped, whichever way it settled. */
const afterStopping = async <T>(
  computer: { stop: () => Promise<void> },
  work: Promise<T>,
): Promise<T> => {
  try {
    return await work;
  } finally {
    await computer.stop();
  }
};

const DESCRIBED_TEXT =
  "# Lease agreement\n\nThe landlord lets the office floor to the tenant.";

/** The fixture's file field, as the description run reads its source. */
let describedSource: Parameters<typeof executeDescriptionRun>[0]["source"] =
  null;
let describedSha = "";
let describedFileId = "";

/** The text and structure of `entityA1`'s file, as processing stores them. */
const seedProcessedFile = async () => {
  const [field] = await testDb
    .select({ content: fields.content })
    .from(fields)
    .where(eq(fields.id, ids.fileFieldA1));
  const content = field?.content;
  if (content?.type !== "file") {
    throw new Error("the fixture's file field holds no file");
  }
  describedSha = content.sha256Hex;
  describedFileId = content.id;
  describedSource = {
    content,
    currentVersionId: ids.entityVersionA1,
    entityReadOnly: false,
    fieldEntityVersionId: ids.entityVersionA1,
    versionDeletedAt: null,
  };
  await testDb
    .delete(extractedContent)
    .where(eq(extractedContent.entityId, ids.entityA1));
  const sealed = await encryptContent(ids.orgA, DESCRIBED_TEXT);
  await testDb.insert(extractedContent).values({
    charCount: DESCRIBED_TEXT.length,
    ciphertext: sealed.ciphertext,
    entityId: ids.entityA1,
    iv: sealed.iv,
    language: "en",
    organizationId: ids.orgA,
    sourceEntityVersionId: ids.entityVersionA1,
    sourceFieldId: ids.fileFieldA1,
    sourceFileId: content.id,
    sourceSha256Hex: content.sha256Hex,
    workspaceId: ids.wsA1,
  });
  await recordDocumentStructure(asTestRaw<RootDatabase>(testDb), {
    source: "native",
    structure: composeDocumentStructure({
      format: content.mimeType,
      maxChars: 10_000,
      reading: fileReading("text"),
      text: DESCRIBED_TEXT,
      textIsMarkdown: true,
    }),
    target: {
      entityId: ids.entityA1,
      entityVersionId: ids.entityVersionA1,
      fieldId: ids.fileFieldA1,
      organizationId: ids.orgA,
      sourceFileId: content.id,
      sourceSha256Hex: content.sha256Hex,
      workspaceId: ids.wsA1,
    },
  });
};

/** The one field the proof's template asks for. */
const TEMPLATE_FIELD = "firm";

/** The fixture's template, with a file to read its field from. */
const seedTemplateFile = async () => {
  const s3Key = `${ids.orgA}/templates/${ids.templateA}.docx`;
  store.put(
    envBase.S3_BUCKET,
    s3Key,
    await letterheadTemplate(`{{ ${TEMPLATE_FIELD} }}`),
    DOCX_MIME_TYPE,
  );
  await testDb
    .update(templates)
    .set({ s3Key, scanState: "scanned" })
    .where(eq(templates.id, ids.templateA));
};

/** A template whose one field AI writes, for a fill and for a report. */
const FILLED_TEMPLATE = createSafeId<"template">();
const REPORT_TEMPLATE = createSafeId<"template">();
const REPORT_VIEW = createSafeId<"workspaceView">();
/** The built-in report with a summary that a model writes. */
const NARRATIVE_REPORT = "table-report";
const AI_FIELD_MARKER = '{{ summary | ai("Summarize the lease") }}';

/** Store a template of the member's with one paragraph per given text. */
const seedTemplate = async (
  id: SafeId<"template">,
  kind: "document" | "report",
  paragraphs: readonly string[],
) => {
  const s3Key = `${ids.orgA}/templates/${id}.docx`;
  store.put(
    envBase.S3_BUCKET,
    s3Key,
    await minimalDocx(
      paragraphs
        .map(
          (text) =>
            `<w:p><w:r><w:t xml:space="preserve">${text.replaceAll('"', "&quot;")}</w:t></w:r></w:p>`,
        )
        .join(""),
    ),
    DOCX_MIME_TYPE,
  );
  const [base] = await testDb
    .select()
    .from(templates)
    .where(eq(templates.id, ids.templateA));
  if (base === undefined) {
    throw new Error("the fixture has no template");
  }
  await testDb
    .insert(templates)
    .values({
      ...base,
      id,
      kind,
      name: `Template ${id}`,
      s3Key,
      scanState: "scanned",
      manifest: {
        version: 1,
        fields: [
          {
            path: "summary",
            inputType: "text",
            aiPrompt: "Summarize the lease",
          },
        ],
        clauseSlots: [],
      },
    })
    .onConflictDoNothing();
};

const seedAiTemplates = async () => {
  await seedTemplate(FILLED_TEMPLATE, "document", [AI_FIELD_MARKER]);
  await seedTemplate(REPORT_TEMPLATE, "report", [AI_FIELD_MARKER]);
  await testDb.insert(workspaceViews).values({
    id: REPORT_VIEW,
    workspaceId: ids.wsA1,
    name: "Lease review",
    layout: {
      type: "table",
      version: 1,
      filters: [],
      sorts: [],
      hiddenProperties: [],
      calculations: [],
      columnOrder: [],
      columnPinning: [],
    },
    position: 0,
  });
};

/** A document without a stored file, so its name alone is judged. */
const PLACED_ENTITY = createSafeId<"entity">();

const seedPlacedFile = async () => {
  const versionId = createSafeId<"entityVersion">();
  await testDb.insert(entities).values({
    id: PLACED_ENTITY,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "scan 1.pdf",
  });
  await testDb.insert(entityVersions).values({
    id: versionId,
    workspaceId: ids.wsA1,
    entityId: PLACED_ENTITY,
  });
  await testDb
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, PLACED_ENTITY));
};

/** A power of attorney the member just uploaded; a read spends it. */
const seedPowerOfAttorney = async () => {
  const uploadId = createSafeId<"contactExtractionUpload">();
  const bytes = await letterheadTemplate("OUTORGANTE: Fictional Grantor");
  const key = contactExtractionUploadKey({
    organizationId: ids.orgA,
    uploadId,
  });
  await fetch(`${store.endpoint}/${envBase.S3_BUCKET}/${key}`, {
    method: "PUT",
    headers: {
      "content-type": DOCX_MIME_TYPE,
      "x-amz-checksum-algorithm": "SHA256",
    },
    body: bytes,
    signal: AbortSignal.timeout(5000),
  });
  await testDb.insert(contactExtractionUploads).values({
    id: uploadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    declaredName: "procuracao.docx",
    declaredMime: DOCX_MIME_TYPE,
    declaredSize: bytes.byteLength,
    declaredSha256: sha256Hex(bytes),
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
  });
  return uploadId;
};

/** What the cloud answers a description with. */
const CLOUD_DESCRIPTION = {
  summary: "Cloud description.",
  sections: [],
  documentTypeKey: null,
};

/** The frontmatter every SKILL.md of the proof keeps unchanged. */
const SKILL_FRONTMATTER =
  "---\nname: lease-review\ndescription: Reviews a lease for the member.\n---\n";

const skillMarkdown = (body: string) => `${SKILL_FRONTMATTER}${body}\n`;

/** The chart the proof asks for: months and hours, two columns. */
const CHART_TABLE = {
  headers: ["Month", "Hours"],
  rows: [
    ["June", "12"],
    ["July", "8"],
  ],
};

/** A chart plan's decisions for `CHART_TABLE`, drawn as `kind`. */
const chartDecisions = (kind: "bar" | "line") => {
  const pick = (choice: string, criteria: readonly string[]) => ({
    type: "choice",
    choice,
    probabilities: Object.fromEntries(
      criteria.map((criterion) => [criterion, criterion === choice ? 1 : 0]),
    ),
    confidence: 1,
  });
  const roles = ["x", "y", "series", "label", "ignore", "none"];
  return {
    answers: [
      {
        id: "kind",
        answer: pick(kind, ["bar", "line", "pie", "scatter", "none"]),
        evidence: null,
      },
      {
        id: "sort",
        answer: pick("none", ["none", "ascending", "descending"]),
        evidence: null,
      },
      {
        id: "title",
        answer: pick("column_1", ["none", "column_0", "column_1"]),
        evidence: null,
      },
      { id: "column_0", answer: pick("label", roles), evidence: null },
      { id: "column_1", answer: pick("y", roles), evidence: null },
    ],
  };
};

/** The one name the proof's book prints. */
const TITLE_PAGE_NAME = "Institute of Fictional Law";

const grantor = (nome: string) => ({
  nome,
  taxId: null,
  rg: null,
  nacionalidade: null,
  estadoCivil: null,
  uniaoEstavel: null,
  profissao: null,
  email: null,
  endereco: null,
  contactType: null,
});

const placement = (suggestedName: string) => ({
  suggestions: [
    {
      entityId: PLACED_ENTITY,
      folderPath: "",
      suggestedName,
      detectedDate: null,
      documentType: "contract",
    },
  ],
  deleteFolders: [],
  matter: null,
});

/** What the cloud answers each structured kind with: the one its schema takes. */
const CLOUD_OBJECTS: readonly unknown[] = [
  { people: [], placeOfPublication: null },
  CLOUD_DESCRIPTION,
  { markdown: skillMarkdown("Cloud draft."), resources: [] },
  { markdown: skillMarkdown("Cloud revision."), summary: "Cloud summary." },
  chartDecisions("line"),
  { replacement: "Cloud replacement." },
  { paragraphs: [{ index: 0, text: "Cloud clause." }] },
  { summary: "Cloud version summary." },
  {
    suggestions: [
      {
        literalText: "Cloud field",
        fieldPath: "party.name",
        inputType: null,
        label: null,
        hint: null,
        exampleValue: null,
        aiPrompt: null,
      },
    ],
  },
  { query: "kauce jistota" },
  { alternatives: [{ term: "kauce", alternatives: ["jistota"] }] },
  { title: "Cloud summary", summary: "Cloud summary text.", citations: [] },
  { fields: [{ id: "f1", value: "Cloud value", sourceSnippet: null }] },
  { outorgantes: [grantor("Cloud Grantor")] },
  placement("Cloud name.pdf"),
];

type ProofDeps = CustomerTextDeps & CustomerObjectDeps;

/** The completion collaborators of the proof: the cloud counts and answers. */
const proofDeps = (
  runBell: ReturnType<typeof createLocalRunBell>,
  bell: ComputerBell,
) => {
  const cloud = { dispatches: 0 };
  const control = createComputerControl(computerStore(), bell);
  const deps = (safeDb: SafeDb): ProofDeps => ({
    ...customerCompletionDeps(safeDb),
    control,
    runBell,
    generateText: async () => {
      cloud.dispatches += 1;
      return await Promise.resolve("Cloud narrative.");
    },
    generateObject: async (options) => {
      cloud.dispatches += 1;
      const answer = CLOUD_OBJECTS.find(
        (candidate) => v.safeParse(options.outputSchema, candidate).success,
      );
      return await Promise.resolve(v.parse(options.outputSchema, answer));
    },
    answerMs: 10_000,
    pollMs: 50,
  });
  return { cloud, deps };
};

type ProofCompletionDeps = ReturnType<typeof proofDeps>["deps"];

/**
 * What an owned kind's handler answered: its text, and where it ran, which
 * every owned kind's response must say (`ownedResult`).
 */
type KindRun = { text: string; ranOn: AIRanOn };

/** The organization's AI config status every handler of the proof reads. */
const organization: { status: OrgAIConfigStatus } = {
  status: ORG_AI_CONFIG_STATUS.ok,
};

/** The computer the turns of every chat the proof seeds run on; null for none. */
const seededChat: { runsOn: unknown } = { runsOn: null };

/** An organization's settings that hold no key, as a request reads them. */
const keylessSettings = (orgAIConfigStatus: OrgAIConfigStatus) =>
  orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable
    ? ({
        orgAIConfig: null,
        orgAIConfigStatus,
        managedAIResidency: null,
        desktopAIActions: null,
        promptCachingEnabled: null,
      } as const)
    : ({
        orgAIConfig: null,
        orgAIConfigStatus,
        managedAIResidency: "eu",
        desktopAIActions: "preferred",
        promptCachingEnabled: false,
      } as const);

/** A kind that answered no result, with the code its caller got instead. */
class KindRefusedError extends Error {
  readonly code: string | null;
  readonly text: string;
  constructor(response: unknown) {
    const body = isHttpStatusResponse(response)
      ? unwrapStatus(response).value
      : response;
    super(`the handler answered ${JSON.stringify(body).slice(0, 400)}`);
    this.name = "KindRefusedError";
    const refusal = v.safeParse(
      v.union([
        v.object({ code: v.string(), message: v.string() }),
        // The two background answers of a chat name it beside their absence.
        v.pipe(
          v.object({ absence: v.object({ code: v.string() }) }),
          v.transform(({ absence: { code } }) => ({ code, message: "" })),
        ),
      ]),
      body,
    );
    this.code = refusal.success ? refusal.output.code : null;
    this.text = refusal.success ? refusal.output.message : "";
  }
}

/**
 * One owned action through its real handler, as the member outside any
 * matter: the input travels in the request, and `read` takes the answer's
 * text out of the response.
 */
const driveHandler = async ({
  actionKind,
  handler,
  input,
  read,
}: {
  actionKind: (typeof OWNED_COMPLETION_KINDS)[number];
  handler: {
    handler: (context: never) => Promise<unknown>;
  };
  input: Record<string, unknown>;
  read: (answered: Record<string, unknown>) => unknown;
}): Promise<KindRun> => {
  const context = createTestHandlerContext<Record<string, unknown>>({
    audit: NO_AUDIT,
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    safeDb: memberSafeDb(),
    scopedDb: driverScopedDb(
      createScopedDb(markRlsDatabase(testDb), [], ids.orgA, ids.userA1),
    ),
    modelAdmission: admitFixtureModelDispatch({
      userId: ids.userA1,
      organizationId: ids.orgA,
      actionKind,
      modelTier: MANAGED_MODEL_TIER.standard,
    }),
    orgAIConfig: null,
    orgAIConfigStatus: organization.status,
    managedAIResidency: "eu",
    promptCachingEnabled: false,
    getWorkspaceAccess: async () =>
      await Promise.reject(new Error("the action names no matter")),
    request: new Request("https://api.example.test/action"),
    ...input,
  });
  const response = await handler.handler(asTestRaw<never>(context));
  const answered = v.parse(v.record(v.string(), v.unknown()), response);
  // A result says where it ran; anything else is no result.
  if (answered["ranOn"] === undefined) {
    throw new KindRefusedError(response);
  }
  const checked = v.safeParse(
    v.object({ text: v.string(), ranOn: aiRanOnSchema }),
    {
      text: read(answered),
      ranOn: answered["ranOn"],
    },
  );
  if (!checked.success) {
    throw new KindRefusedError(response);
  }
  return { text: checked.output.text, ranOn: checked.output.ranOn };
};

/** One Outlook email action: the email travels in the request body. */
const driveEmailHandler = async ({
  actionKind,
  handler,
  body,
  field,
}: {
  actionKind: (typeof OWNED_COMPLETION_KINDS)[number];
  handler: { handler: (context: never) => Promise<unknown> };
  body: Record<string, unknown>;
  field: "summary" | "draft" | "answer";
}): Promise<KindRun> =>
  await driveHandler({
    actionKind,
    handler,
    input: { body },
    read: (answered) => answered[field],
  });

const SEEDED_THREAD_TITLE = "New chat";

/**
 * A fresh chat of the member's, outside any matter, with one finished
 * exchange from long enough ago to count as a revisit; fresh for every run,
 * so no stored result answers in place of the computer.
 */
const seedChatThread = async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const messages = [
    {
      id: Bun.randomUUIDv7(),
      role: "user",
      parts: [{ type: "text", content: "Can we sign the lease on 5 May?" }],
    },
    {
      id: Bun.randomUUIDv7(),
      role: "assistant",
      parts: [{ type: "text", content: "Yes, 5 May at 10:00 works." }],
    },
  ] satisfies [ChatMessage, ChatMessage];
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: SEEDED_THREAD_TITLE,
    // The column also holds targets the contract read once.
    chatLocalRunTarget: asTestRaw<ChatLocalRunTarget | null>(seededChat.runsOn),
  });
  await testDb.insert(chatMessages).values(
    messages.map((message, index) => ({
      id: toSafeId<"chatMessage">(message.id),
      threadId,
      userId: ids.userA1,
      role: message.role,
      createdAt: new Date(Date.parse("2026-08-03T12:00:00.000Z") + index),
      content: toPersistedChatMessageContentV3({ data: message.parts }),
    })),
  );
  return { threadId, messages };
};

/** Where a chat's stored result was produced, as its record keeps it. */
const storedRanOn = async (
  subjectId: SafeId<"chatThread"> | SafeId<"agentSkillProposal">,
  actionKind: (typeof OWNED_COMPLETION_KINDS)[number],
  subjectType: "chat_thread" | "skill_proposal" = "chat_thread",
) =>
  await transactionScopedDb(testDb)(
    async (tx) =>
      await readAIExecution(tx, {
        organizationId: ids.orgA,
        subject: { type: subjectType, id: subjectId },
        actionKind,
      }),
  );

/** A skill of the member's, whose SKILL.md keeps the proof's frontmatter. */
const seedSkill = async () =>
  await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
    body: skillMarkdown("Follow the fixture instructions."),
  });

/** What a skill action's request carries besides its own input. */
const skillRequest = (input: Record<string, unknown>) => ({
  memberRole: sessionMemberRole("owner"),
  audit: auditRecorderDouble(),
  ...input,
});

/**
 * One skill action that stores a proposal, through its real handler: the
 * proposal holds the answer, and its record where it was written.
 */
const driveProposalHandler = async ({
  actionKind,
  handler,
  body,
  skillId,
}: {
  actionKind: (typeof OWNED_COMPLETION_KINDS)[number];
  handler: { handler: (context: never) => Promise<unknown> };
  body: Record<string, unknown>;
  skillId: SafeId<"agentSkill">;
}): Promise<KindRun> => {
  const run = await driveHandler({
    actionKind,
    handler,
    input: skillRequest({ params: { skillId }, body }),
    read: (answered) => answered["id"],
  });
  const proposalId = asTestRaw<SafeId<"agentSkillProposal">>(run.text);
  const [stored] = await testDb
    .select({ body: agentSkillProposals.body })
    .from(agentSkillProposals)
    .where(eq(agentSkillProposals.id, proposalId));
  expect(await storedRanOn(proposalId, actionKind, "skill_proposal")).toEqual(
    run.ranOn,
  );
  if (stored === undefined) {
    throw new Error(`proposal ${proposalId} was not stored`);
  }
  return { text: stored.body, ranOn: run.ranOn };
};

/** One chat action that reads a thread, through its real handler. */
const driveChatThreadHandler = async ({
  actionKind,
  handler,
  read,
}: {
  actionKind: (typeof OWNED_COMPLETION_KINDS)[number];
  handler: { handler: (context: never) => Promise<unknown> };
  read: (answered: Record<string, unknown>) => unknown;
}) => {
  const { threadId } = await seedChatThread();
  const run = await driveHandler({
    actionKind,
    handler,
    input: { params: { threadId }, query: {} },
    read,
  });
  return { threadId, run };
};

/**
 * What a turn leaves its title: a cloud turn the models that answered it, a
 * turn on a computer none. Where the organization has a model the proof
 * leaves it one for every chat, so only the chat itself keeps it out.
 */
const titleSideModels = () => {
  const settings = keylessSettings(organization.status);
  const { orgAIConfig } = aiWorkSettings(settings);
  return readCloudSide({
    dataClass: "customer",
    orgAIConfig,
    orgAIConfigStatus: organization.status,
    task: "chat",
  }).type === "usable"
    ? cloudSideModelsOf(settings)
    : computerSideModels(organization.status);
};

/** The member's handles inside the fixture's matter. */
const inMatter = () => ({
  workspaceId: ids.wsA1,
  safeDb: asTestRaw<SafeDb>(
    createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  ),
  scopedDb: driverScopedDb(
    createScopedDb(markRlsDatabase(testDb), [ids.wsA1], ids.orgA, ids.userA1),
  ),
});

const drivePrefill = async (
  deps: ProofCompletionDeps,
  input: Record<string, unknown> = {},
) =>
  await driveHandler({
    actionKind: "templates.prefill",
    handler: createPrefillTemplate(deps),
    input: {
      params: { templateId: ids.templateA },
      body: { text: "Fictional Law Office" },
      ...input,
    },
    read: (answered) =>
      v.parse(v.array(v.object({ value: v.string() })), answered["fields"])[0]
        ?.value,
  });

/**
 * A fill and an export answer no `ranOn`: their work is many calls, and what
 * they return is a document. The proof reads it off the calls instead: the
 * place that took the last one.
 */
const watchingPlace = (deps: ProofCompletionDeps) => {
  const place: { last: AIRanOn | null } = { last: null };
  const watching = (safeDb: SafeDb): ProofDeps => {
    const base = deps(safeDb);
    return {
      ...base,
      control: {
        ...base.control,
        startCompletionRun: async (options) => {
          const started = await base.control.startCompletionRun(options);
          if (started.isOk() && started.value.type === "assigned") {
            place.last = { target: "desktop", harness: options.harness };
          }
          return started;
        },
      },
      generateText: async (options) => {
        place.last = { target: "cloud" };
        return await base.generateText(options);
      },
      generateObject: async (options) => {
        place.last = { target: "cloud" };
        return await base.generateObject(options);
      },
    };
  };
  return { deps: watching, place };
};

/** The code of a refusal a document names by its message alone. */
const codeOfMessage = (message: string): string | null => {
  const gaps = [
    { type: "organization_off" },
    { type: "feature_off" },
    { type: "not_connected" },
    { type: "needs_login" },
    { type: "limited", resetsAt: RESETS_AT },
    { type: "went_away" },
    { type: "not_reached" },
    { type: "lost" },
    { type: "failed" },
    { type: "timed_out" },
    { type: "invalid_answer" },
  ] as const;
  const noModel = new HandlerError({ status: 409, message: "no model" });
  return (
    [
      memberAIAccessError(ORG_AI_CONFIG_STATUS.memberAssignmentRequired),
      ...gaps.map((gap) => refusedByComputer(gap, noModel)),
    ].find((refusal) => refusal !== null && message.includes(refusal.message))
      ?.code ?? null
  );
};

/** The text of a filled document, or the refusal that left it unwritten. */
const kindRunOf = (
  outcome: { text: string } | { refusal: string },
  ranOn: AIRanOn | null,
): KindRun => {
  if ("refusal" in outcome || ranOn === null) {
    const message = "refusal" in outcome ? outcome.refusal : "nothing ran";
    throw new KindRefusedError({ code: codeOfMessage(message), message });
  }
  return { text: outcome.text, ranOn };
};

const paragraphsSchema = v.object({
  paragraphs: v.array(v.object({ text: v.string() })),
  aiFieldErrors: v.array(v.object({ message: v.string() })),
});

/** Fill a template of the member's outside any matter, as its preview does. */
const fillTemplate = async (
  deps: ProofCompletionDeps,
  templateId: SafeId<"template"> = FILLED_TEMPLATE,
) => {
  const context = createTestHandlerContext<Record<string, unknown>>({
    audit: NO_AUDIT,
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    safeDb: memberSafeDb(),
    scopedDb: driverScopedDb(
      createScopedDb(markRlsDatabase(testDb), [], ids.orgA, ids.userA1),
    ),
    getOrgAISettings: async () =>
      await Promise.resolve(keylessSettings(organization.status)),
    params: { templateId },
    body: { values: {} },
  });
  const response: unknown = await createFillTemplatePreview(deps).handler(
    asTestRaw<never>(context),
  );
  const filled = v.safeParse(paragraphsSchema, response);
  if (!filled.success) {
    throw new KindRefusedError(response);
  }
  return filled.output;
};

const driveFill = async (completionDeps: ProofCompletionDeps) => {
  const { deps, place } = watchingPlace(completionDeps);
  const { aiFieldErrors, paragraphs } = await fillTemplate(deps);
  const refusal = aiFieldErrors.at(0)?.message;
  return kindRunOf(
    refusal === undefined
      ? { text: paragraphs.map(({ text }) => text).join("\n") }
      : { refusal },
    place.last,
  );
};

/** Queue an export of the proof's report and return its id. */
const queueExport = async (
  template: SafeId<"template"> | { builtin: string } = REPORT_TEMPLATE,
) => {
  const id = brandPersistedReportExportId(Bun.randomUUIDv7());
  await testDb.insert(reportExports).values({
    id,
    workspaceId: ids.wsA1,
    requestedBy: ids.userA1,
    templateRef:
      typeof template === "string"
        ? { type: "stored", templateId: template }
        : { type: "builtin", key: template.builtin },
    viewId: REPORT_VIEW,
    layout: {
      type: "table",
      version: 1,
      filters: [],
      sorts: [],
      hiddenProperties: [],
      calculations: [],
      columnOrder: [],
      columnPinning: [],
    },
    status: "queued",
    mode: "download",
    format: "docx",
    aiNarrative: true,
    notificationStatus: "suppressed",
  });
  return id;
};

const exportActor = (exportId: SafeId<"reportExport">) => ({
  ...createRootRunActor(
    {
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      runId: exportId,
    },
    brandPersistedReportExportId,
    applicationRoleDatabase(testDb),
  ),
  exportId,
});

/** Run a queued export as its worker does, and read what became of it. */
const runExport = async (
  deps: ProofCompletionDeps,
  exportId: SafeId<"reportExport">,
  loadSettings = async () =>
    await Promise.resolve(keylessSettings(organization.status)),
  startsOn?: MemberCallsStart,
) => {
  const actor = exportActor(exportId);
  await processReportExport(actor, {
    admission: admitFixtureModelDispatch({
      userId: ids.userA1,
      organizationId: ids.orgA,
      actionKind: "report-export.background",
      modelTier: MANAGED_MODEL_TIER.standard,
    }),
    signal: new AbortController().signal,
    format: "docx",
    aiNarrative: true,
    ai: { completionDeps: deps, loadSettings },
    ...(startsOn === undefined ? {} : { startsOn }),
  });
  const row = await testDb.query.reportExports.findFirst({
    where: { id: { eq: exportId } },
  });
  if (row === undefined) {
    throw new Error("the export has no row");
  }
  return row;
};

const exportedText = async (s3Key: string) => {
  const object = store.objects.get(`${envBase.S3_BUCKET}/${s3Key}`);
  if (object === undefined) {
    throw new Error("the export stored no file");
  }
  const { paragraphs } = await extractTextForPreview(
    testDocxFile(object.bytes),
  );
  return paragraphs.map(({ text }) => text).join("\n");
};

const driveExport = async (
  completionDeps: ProofCompletionDeps,
  exportId: SafeId<"reportExport">,
): Promise<KindRun> => {
  const { deps, place } = watchingPlace(completionDeps);
  const { error, resultS3Key } = await runExport(deps, exportId);
  return kindRunOf(
    resultS3Key === null
      ? { refusal: error ?? "" }
      : { text: await exportedText(resultS3Key) },
    place.last,
  );
};

/** Start an export through its handler; its worker then runs it. */
const driveExportStart = async (
  deps: ProofCompletionDeps,
): Promise<KindRun> => {
  const queued: SafeId<"reportExport">[] = [];
  const enqueue = spyOn(
    reportExportQueue,
    "enqueueReportExport",
  ).mockImplementation(
    committedEnqueue("enqueueReportExport", async ({ exportId }) => {
      // No email leaves the proof.
      await testDb
        .update(reportExports)
        .set({ notificationStatus: "suppressed" })
        .where(eq(reportExports.id, exportId));
      queued.push(exportId);
    }),
  );
  try {
    const context = createTestHandlerContext<Record<string, unknown>>({
      audit: () => undefined,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      ...inMatter(),
      getOrgAISettings: async () =>
        await Promise.resolve(keylessSettings(organization.status)),
      params: { workspaceId: ids.wsA1 },
      body: {
        viewId: REPORT_VIEW,
        templateRef: { type: "stored", templateId: REPORT_TEMPLATE },
        mode: "download",
        format: "docx",
        aiNarrative: true,
      },
      request: new Request("https://api.example.test/export"),
    });
    const response: unknown = await createExportViewReport(deps).handler(
      asTestRaw<never>(context),
    );
    const exportId = queued.at(0);
    if (exportId === undefined) {
      throw new KindRefusedError(response);
    }
    expect(response).toEqual({ exportId });
    return await driveExport(deps, exportId);
  } finally {
    enqueue.mockRestore();
  }
};

const drivePlacements = async (
  deps: ProofCompletionDeps,
  input: Record<string, unknown> = {},
) =>
  await driveHandler({
    actionKind: "entities.suggest-placements",
    handler: createSuggestPlacements(deps),
    input: {
      ...inMatter(),
      body: {
        files: [{ entityId: PLACED_ENTITY, originalName: "scan 1.pdf" }],
      },
      ...input,
    },
    read: (answered) =>
      v.parse(
        v.array(v.object({ suggestedName: v.string() })),
        answered["suggestions"],
      )[0]?.suggestedName,
  });

/** The record keeps no description, so a run asks for one. */
const forgetDescription = async () => {
  await testDb
    .update(documentUnderstandingRecords)
    .set({
      descriptionBuiltAt: null,
      descriptionCiphertext: null,
      descriptionIv: null,
      descriptionVersion: null,
    })
    .where(eq(documentUnderstandingRecords.fieldId, ids.fileFieldA1));
};

/** The description run's collaborators, over the proof's computer and cloud. */
const descriptionDependencies = (
  deps: ProofCompletionDeps,
  signal: AbortSignal,
  overrides: Partial<DescriptionRunDependencies> = {},
): DescriptionRunDependencies => ({
  createAdmitter: () => async (work) =>
    await Result.tryPromise({
      try: async () =>
        await work({
          signal,
          admission: {
            ...admitFixtureModelDispatch({
              userId: ids.userA1,
              organizationId: ids.orgA,
              actionKind: "documents.describe",
              modelTier: MANAGED_MODEL_TIER.standard,
            }),
            signal,
          },
        }),
      catch: (error: unknown) => error,
    }),
  describe: async (options, safeDb) =>
    await generateCustomerObject(options, deps(safeDb)),
  loadAISettings:
    organization.status === ORG_AI_CONFIG_STATUS.ok
      ? loadOrgSettingsForAuth
      : async () => await Promise.resolve(keylessSettings(organization.status)),
  placeDeps: deps,
  recordDescription: recordDocumentDescription,
  rlsDatabase: applicationRoleDatabase(testDb),
  ...overrides,
});

/**
 * The real admission of a description, over a store that keeps the period
 * count as the scripts do; `action-period-budget.valkey.test.ts` runs them.
 */
const countedActions = () => {
  const phases = new Set<string>();
  let drawn = 0;
  const redis = {
    send: async (_command: string, args: string[]): Promise<unknown> => {
      const phase = args.at(-1) ?? "";
      if (args.at(0) === RETURN_PERIOD_SCRIPT) {
        phases.delete(phase);
      } else if (args.at(1) === "3") {
        drawn += 1;
        phases.add(phase);
      }
      return await Promise.resolve(1);
    },
  };
  const createAdmitter: DescriptionRunDependencies["createAdmitter"] = (
    options,
  ) =>
    createModelActionAdmitter({
      ...options,
      admit: async (admission) =>
        await withActionAdmission({
          ...admission,
          enabled: true,
          serviceBudgetsEnabled: false,
          policy: {
            organizationConcurrency: 20,
            userConcurrency: 20,
            leaseMs: 120_000,
          },
          periodPolicy: { periodMs: DAY_MS, limit: 100 },
          costRecorder: null,
          redis,
        }),
    });
  return { createAdmitter, counted: () => phases.size, drawn: () => drawn };
};

/** One description run of `entityA1`'s file, asked for by the member. */
const describeFile = async (
  deps: ProofCompletionDeps,
  signal: AbortSignal = new AbortController().signal,
  overrides: Partial<DescriptionRunDependencies> = {},
) =>
  await executeDescriptionRun({
    database: asTestRaw<RootDatabase>(testDb),
    dependencies: descriptionDependencies(deps, signal, overrides),
    run: {
      entityId: ids.entityA1,
      entityVersionId: ids.entityVersionA1,
      fieldId: ids.fileFieldA1,
      organizationId: ids.orgA,
      requestedBy: ids.userA1,
      sourceFileId: describedFileId,
      sourceSha256Hex: describedSha,
      workspaceId: ids.wsA1,
    },
    source: describedSource,
  });

/** How the proof drives each owned kind's real handler. */
const OWNED_KIND_DRIVERS: Record<
  (typeof OWNED_COMPLETION_KINDS)[number],
  (deps: ReturnType<typeof proofDeps>["deps"]) => Promise<KindRun>
> = {
  "documents.describe": async (deps) => {
    await forgetDescription();
    const outcome = (await describeFile(deps)).unwrap(
      "The description run settles",
    );
    expect(outcome).toEqual({ type: "described" });
    const [record] = await readDocumentUnderstandingRecords({
      entityVersionId: ids.entityVersionA1,
      tx: asTestRaw<RootDatabase>(testDb),
      workspaceId: ids.wsA1,
    });
    const description = record?.description;
    if (description?.state !== "ready") {
      throw new Error(
        `the run recorded no description: ${JSON.stringify(description)}`,
      );
    }
    const { execution, summary } = description.content;
    if (execution === null) {
      throw new Error("the description records no model run");
    }
    return {
      text: summary,
      ranOn:
        execution.target === "desktop"
          ? { target: "desktop", harness: execution.harness }
          : { target: "cloud" },
    };
  },
  "time-entries.polish-narrative": async (deps) => {
    const handler = createPolishTimeEntryNarrative(deps);
    const workspaceId = ids.wsA1;
    const response = await handler.handler(
      createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
        audit: NO_AUDIT,
        workspaceId,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(testDb, [workspaceId], ids.orgA, ids.userA1),
        ),
        scopedDb: driverScopedDb(
          createScopedDb(
            markRlsDatabase(testDb),
            [workspaceId],
            ids.orgA,
            ids.userA1,
          ),
        ),
        modelAdmission: admitFixtureModelDispatch({
          userId: ids.userA1,
          organizationId: ids.orgA,
          actionKind: "time-entries.polish-narrative",
          modelTier: MANAGED_MODEL_TIER.standard,
        }),
        orgAIConfigStatus: organization.status,
        request: new Request("https://api.example.test/polish"),
        body: {
          narrative: "drafted lease review memo for client",
          instruction: "Make it concise.",
        },
      }),
    );
    const checked = v.safeParse(
      v.object({
        narrative: v.string(),
        ranOn: aiRanOnSchema,
      }),
      response,
    );
    if (!checked.success) {
      throw new KindRefusedError(response);
    }
    const parsed = checked.output;
    return {
      text: parsed.narrative,
      ranOn: parsed.ranOn,
    };
  },
  "chat.improve-prompt": async (deps) =>
    await driveHandler({
      actionKind: "chat.improve-prompt",
      handler: createImprovePrompt(deps),
      input: {
        body: {
          prompt: "check the lease",
          strategy: CHAT_PROMPT_IMPROVEMENT_STRATEGY.structure,
          sendMode: CHAT_SEND_MODE.rawOverride,
        },
      },
      read: (answered) => answered["prompt"],
    }),
  "chat.suggest-thread-title": async (deps) =>
    (
      await driveChatThreadHandler({
        actionKind: "chat.suggest-thread-title",
        handler: createSuggestThreadTitle({ completionDeps: deps }),
        read: (answered) => answered["title"],
      })
    ).run,
  "chat.suggested-prompts": async (deps) =>
    (
      await driveChatThreadHandler({
        actionKind: "chat.suggested-prompts",
        handler: createGetSuggestedPrompts(deps),
        read: (answered) => {
          const prompts = v.parse(v.array(v.string()), answered["prompts"]);
          return prompts.join("\n");
        },
      })
    ).run,
  "chat.thread-recap": async (deps) => {
    const { threadId, run } = await driveChatThreadHandler({
      actionKind: "chat.thread-recap",
      handler: createGetThreadRecap(deps),
      read: (answered) => answered["recap"],
    });
    // The recap is stored with its thread, and so is where it was written.
    expect(await storedRanOn(threadId, "chat.thread-recap")).toEqual(run.ranOn);
    return run;
  },
  "chat.generate-thread-title": async (deps) => {
    const { threadId, messages } = await seedChatThread();
    await generateThreadTitle({
      completionDeps: deps,
      flushSearchRepairs: async () => {
        await Promise.resolve();
      },
      initialTitle: SEEDED_THREAD_TITLE,
      messages,
      organizationId: ids.orgA,
      sideModels: titleSideModels(),
      recordAuditEvent: async () => {
        await Promise.resolve();
      },
      safeDb: memberSafeDb(),
      organizationStateDb: testOrganizationStateDb,
      threadId,
      threadWorkspaceId: null,
      userId: ids.userA1,
    });
    // The title is stored, not answered: its record says where it ran.
    const [stored] = await testDb
      .select({ title: chatThreads.title })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId));
    const ranOn = await storedRanOn(threadId, "chat.generate-thread-title");
    if (stored === undefined || ranOn === null) {
      throw new Error(
        `the title of ${threadId} was not stored with its record`,
      );
    }
    return { text: stored.title, ranOn };
  },
  "skills.rewrite-resource": async (deps) => {
    const skillId = await seedSkill();
    const path = "references/notes.md";
    await testDb.insert(agentSkillResources).values({
      organizationId: ids.orgA,
      skillId,
      path,
      content: "Notes on leases.",
      sizeBytes: 16,
    });
    return await driveHandler({
      actionKind: "skills.rewrite-resource",
      handler: createRewriteSkillResource(deps),
      input: skillRequest({
        params: { skillId },
        body: { path, prompt: "Make it shorter." },
      }),
      read: (answered) => answered["content"],
    });
  },
  "library.read-title-page": async (deps) =>
    await driveHandler({
      actionKind: "library.read-title-page",
      handler: createExtractLibraryTitlePage(deps),
      input: {
        body: {
          file: new File(
            [`# Fictional contracts\n\n${TITLE_PAGE_NAME}\n`],
            "book.md",
            {
              type: "text/markdown",
            },
          ),
        },
      },
      read: (answered) => JSON.stringify(answered["contributors"]),
    }),
  "skills.generate-draft": async (deps) =>
    await driveHandler({
      actionKind: "skills.generate-draft",
      handler: createGenerateSkillDraft(deps),
      input: skillRequest({ body: { intent: "Review leases." } }),
      read: (answered) => answered["markdown"],
    }),
  "skills.draft-from-chat": async (deps) => {
    const { threadId } = await seedChatThread();
    return await driveHandler({
      actionKind: "skills.draft-from-chat",
      handler: createDraftSkillFromChat(deps),
      input: skillRequest({ body: { threadId } }),
      read: (answered) =>
        v.parse(v.object({ markdown: v.string() }), answered["draft"]).markdown,
    });
  },
  "skills.propose-from-comments": async (deps) => {
    const skillId = await seedSkill();
    await testDb.insert(agentSkillComments).values({
      organizationId: ids.orgA,
      skillId,
      revisionId: await latestTestSkillRevisionId(testDb, skillId),
      rangeStart: 0,
      rangeEnd: 6,
      anchorText: "Follow",
      body: "Name the lease clauses to check.",
      authorId: ids.userA1,
    });
    return await driveProposalHandler({
      actionKind: "skills.propose-from-comments",
      handler: createCreateProposalFromComments(deps),
      body: {},
      skillId,
    });
  },
  "skills.suggest-improvements": async (deps) =>
    await driveProposalHandler({
      actionKind: "skills.suggest-improvements",
      handler: createSuggestSkillImprovements(deps),
      body: {},
      skillId: await seedSkill(),
    }),
  "chat.span-edit": async (deps) => {
    const { threadId, messages } = await seedChatThread();
    // "5 May" in the seeded answer "Yes, 5 May at 10:00 works."
    return await driveHandler({
      actionKind: "chat.span-edit",
      handler: createProposeMessageSpanEdit({ completionDeps: deps }),
      input: {
        params: { threadId, messageId: messages[1].id },
        body: {
          baseRevision: 0,
          start: 5,
          end: 10,
          selectedTextHash: sha256Hex("5 May"),
          instruction: "Write the date in full.",
        },
      },
      read: (answered) => answered["replacement"],
    });
  },
  "clauses.rewrite": async (deps) =>
    await driveHandler({
      actionKind: "clauses.rewrite",
      handler: createRewriteClause(deps),
      input: {
        body: {
          body: [{ text: "The tenant pays the rent monthly." }],
          instruction: "Make it formal.",
        },
      },
      read: (answered) =>
        v.parse(v.array(v.object({ text: v.string() })), answered["body"])[0]
          ?.text,
    }),
  "versions.summarize": async (deps) => {
    // A clause whose current version differs from its first.
    const clauseId = toSafeId<"clause">(Bun.randomUUIDv7());
    const versionId = toSafeId<"clauseVersion">(Bun.randomUUIDv7());
    await testDb.insert(clauses).values({
      id: clauseId,
      organizationId: ids.orgA,
      title: "Rent",
      body: [{ text: "The tenant pays the rent monthly." }],
      currentVersion: 2,
      createdBy: ids.userA1,
    });
    await testDb.insert(clauseVersions).values([
      {
        id: versionId,
        organizationId: ids.orgA,
        clauseId,
        version: 1,
        body: [{ text: "The tenant pays the rent monthly." }],
      },
      {
        id: toSafeId<"clauseVersion">(Bun.randomUUIDv7()),
        organizationId: ids.orgA,
        clauseId,
        version: 2,
        body: [{ text: "The tenant pays the rent quarterly." }],
      },
    ]);
    return await driveHandler({
      actionKind: "versions.summarize",
      handler: createClauseVersionSummarize(deps),
      input: { params: { clauseId, versionId } },
      read: (answered) => answered["summary"],
    });
  },
  "templates.suggest-fields": async (deps) =>
    await driveHandler({
      actionKind: "templates.suggest-fields",
      handler: createSuggestFields(deps),
      input: {
        body: { text: "The tenant Jan Novak pays the rent monthly." },
      },
      read: (answered) =>
        v.parse(
          v.array(v.object({ literalText: v.string() })),
          answered["suggestions"],
        )[0]?.literalText,
    }),
  "templates.prefill": async (deps) => await drivePrefill(deps),
  "templates.fill": driveFill,
  "report-export.start": driveExportStart,
  "report-export.background": async (deps) =>
    await driveExport(deps, await queueExport()),
  "entities.suggest-placements": async (deps) => await drivePlacements(deps),
  "contacts.extract-power-of-attorney": async (deps) =>
    await driveHandler({
      actionKind: "contacts.extract-power-of-attorney",
      handler: createExtractProcuracao(deps),
      input: { body: { uploadId: await seedPowerOfAttorney() } },
      read: (answered) =>
        v.parse(
          v.array(v.object({ nome: v.string() })),
          answered["outorgantes"],
        )[0]?.nome,
    }),
  "properties.suggest-prompt": async (deps) => {
    const workspaceId = ids.wsA1;
    return await driveHandler({
      actionKind: "properties.suggest-prompt",
      handler: createSuggestPrompt(deps),
      input: {
        workspaceId,
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(testDb, [workspaceId], ids.orgA, ids.userA1),
        ),
        scopedDb: driverScopedDb(
          createScopedDb(
            markRlsDatabase(testDb),
            [workspaceId],
            ids.orgA,
            ids.userA1,
          ),
        ),
        body: {
          name: "Lease end",
          contentType: "text",
          instruction: "Ask for the date the lease ends.",
        },
      },
      read: (answered) => answered["prompt"],
    });
  },
  "email.summarize": async (deps) =>
    await driveEmailHandler({
      actionKind: "email.summarize",
      handler: createSummarizeEmail(deps),
      body: { text: "Please confirm the lease signing on 5 May at 10:00." },
      field: "summary",
    }),
  "email.draft-reply": async (deps) =>
    await driveEmailHandler({
      actionKind: "email.draft-reply",
      handler: createDraftEmail(deps),
      body: {
        intent: "Confirm the time and thank them.",
        originalBody: "Can we sign the lease on 5 May at 10:00?",
      },
      field: "draft",
    }),
  "chat.table-chart": async (deps) => {
    const { threadId } = await seedChatThread();
    // The plan's choices carry no free text: the computer draws a bar chart
    // and the cloud a line, so the kind shows who decided.
    const run = await driveHandler({
      actionKind: "chat.table-chart",
      handler: createTableChart({ decide: decideMany, completionDeps: deps }),
      input: { body: { threadId, ...CHART_TABLE } },
      read: (answered) =>
        v.parse(v.object({ kind: v.string() }), answered["plan"]).kind,
    });
    return run;
  },
  "email.ask": async (deps) =>
    await driveEmailHandler({
      actionKind: "email.ask",
      handler: createAskEmail(deps),
      body: {
        question: "When is the signing?",
        originalBody: "Can we sign the lease on 5 May at 10:00?",
      },
      field: "answer",
    }),
  "case-law.search-refine": async (deps) =>
    await driveHandler({
      actionKind: "case-law.search-refine",
      handler: createRefineCaseLawSearch(deps),
      input: {
        body: { query: "vrácení kauce", country: "CZE" },
      },
      read: (answered) => answered["query"],
    }),
  "case-law.search-expand": async (deps) =>
    await driveHandler({
      actionKind: "case-law.search-expand",
      handler: createExpandCaseLawSearch({
        completionDeps: deps,
        legalSearchProvider: () => "corpus-index",
        useCache: false,
      }),
      input: {
        body: { query: "vrácení kauce", country: "CZE" },
      },
      read: (answered) =>
        v.parse(
          v.array(v.object({ alternatives: v.array(v.string()) })),
          answered["alternatives"],
        )[0]?.alternatives[0],
    }),
  "search.refine": async (deps) =>
    await driveHandler({
      actionKind: "search.refine",
      handler: createRefineSearchEndpoint(deps),
      input: {
        body: { query: "lease agreement" },
      },
      read: (answered) => answered["query"],
    }),
  "search.summarize": async (deps) => {
    await testDb.execute(
      sql`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'stella_unaccent') THEN CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple); END IF; END $$;`,
    );
    await testDb
      .update(workspaceSearchDocuments)
      .set({
        tsv: sql`to_tsvector('public.stella_unaccent', 'ws a1 REF-A1')`,
      })
      .where(eq(workspaceSearchDocuments.workspaceId, ids.wsA1));
    return await driveHandler({
      actionKind: "search.summarize",
      handler: createSummarizeSearchEndpoint(deps),
      input: {
        getActiveWorkspaceIds: async () => [ids.wsA1],
        scopedDb: createScopedDb(
          markRlsDatabase(testDb),
          [ids.wsA1],
          ids.orgA,
          ids.userA1,
        ),
        body: {
          query: "REF-A1",
          limit: 5,
          workspaceIds: [],
          types: ["matter"],
          editedByUserIds: [],
          mimeTypes: [],
        },
      },
      read: (answered) => answered["summary"],
    });
  },
};

const alnumToken = (nonce: string) =>
  nonce.replace(/[^a-z0-9]/giu, "").toLowerCase();

/**
 * What the computer answers each owned kind with, carrying the nonce: the
 * text itself, or the structured answer the kind's schema asks for.
 */
const OWNED_KIND_ANSWERS: Record<
  (typeof OWNED_COMPLETION_KINDS)[number],
  (nonce: string) => string
> = {
  "documents.describe": (nonce) =>
    JSON.stringify({ summary: nonce, sections: [], documentTypeKey: null }),
  "time-entries.polish-narrative": (nonce) => nonce,
  "chat.span-edit": (nonce) => JSON.stringify({ replacement: nonce }),
  "clauses.rewrite": (nonce) =>
    JSON.stringify({ paragraphs: [{ index: 0, text: nonce }] }),
  "versions.summarize": (nonce) => JSON.stringify({ summary: nonce }),
  "templates.suggest-fields": (nonce) =>
    JSON.stringify({
      suggestions: [
        {
          literalText: nonce,
          fieldPath: "party.name",
          inputType: null,
          label: null,
          hint: null,
          exampleValue: null,
          aiPrompt: null,
        },
      ],
    }),
  "templates.prefill": (nonce) =>
    JSON.stringify({
      fields: [{ id: "f1", value: nonce, sourceSnippet: null }],
    }),
  "templates.fill": (nonce) => nonce,
  "report-export.start": (nonce) => nonce,
  "report-export.background": (nonce) => nonce,
  "entities.suggest-placements": (nonce) => JSON.stringify(placement(nonce)),
  "contacts.extract-power-of-attorney": (nonce) =>
    JSON.stringify({ outorgantes: [grantor(nonce)] }),
  "properties.suggest-prompt": (nonce) => nonce,
  "skills.rewrite-resource": (nonce) => nonce,
  "library.read-title-page": () =>
    JSON.stringify({
      people: [
        {
          kind: "organization",
          role: "author",
          surnameOrName: TITLE_PAGE_NAME,
          givenName: null,
        },
      ],
      placeOfPublication: null,
    }),
  "skills.generate-draft": (nonce) =>
    JSON.stringify({ markdown: skillMarkdown(nonce), resources: [] }),
  "skills.draft-from-chat": (nonce) =>
    JSON.stringify({ markdown: skillMarkdown(nonce), resources: [] }),
  "skills.propose-from-comments": (nonce) =>
    JSON.stringify({ markdown: skillMarkdown(nonce), summary: "Applied." }),
  "skills.suggest-improvements": (nonce) =>
    JSON.stringify({ markdown: skillMarkdown(nonce), summary: "Improved." }),
  "chat.generate-thread-title": (nonce) => nonce,
  "chat.improve-prompt": (nonce) => nonce,
  "chat.suggest-thread-title": (nonce) => nonce,
  "chat.suggested-prompts": (nonce) => nonce,
  "chat.thread-recap": (nonce) => nonce,
  "email.summarize": (nonce) => nonce,
  "email.draft-reply": (nonce) => nonce,
  "email.ask": (nonce) => nonce,
  "chat.table-chart": () => JSON.stringify(chartDecisions("bar")),
  "case-law.search-refine": (nonce) =>
    JSON.stringify({ query: `kauce ${alnumToken(nonce)}` }),
  "case-law.search-expand": (nonce) =>
    JSON.stringify({
      alternatives: [
        {
          term: "kauce",
          alternatives: [`jistota${alnumToken(nonce).slice(0, 12)}`],
        },
      ],
    }),
  "search.refine": (nonce) =>
    JSON.stringify({ query: `lease AND ${alnumToken(nonce)}` }),
  "search.summarize": (nonce) =>
    JSON.stringify({ title: "Search summary", summary: nonce, citations: [] }),
};

/**
 * How many runs an unusable answer takes on the computer: a structured kind
 * asks once more, with what did not match, before answering from the cloud.
 */
const OWNED_KIND_ANSWER_TURNS: Record<
  (typeof OWNED_COMPLETION_KINDS)[number],
  number
> = {
  "documents.describe": 2,
  "time-entries.polish-narrative": 1,
  "chat.span-edit": 2,
  "clauses.rewrite": 2,
  "versions.summarize": 2,
  "templates.suggest-fields": 2,
  "templates.prefill": 2,
  "templates.fill": 1,
  "report-export.start": 1,
  "report-export.background": 1,
  "entities.suggest-placements": 2,
  "contacts.extract-power-of-attorney": 2,
  "properties.suggest-prompt": 1,
  "skills.rewrite-resource": 1,
  "library.read-title-page": 2,
  "skills.generate-draft": 2,
  "skills.draft-from-chat": 2,
  "skills.propose-from-comments": 2,
  "skills.suggest-improvements": 2,
  "chat.generate-thread-title": 1,
  "chat.improve-prompt": 1,
  "chat.suggest-thread-title": 1,
  "chat.suggested-prompts": 1,
  "chat.thread-recap": 1,
  "email.summarize": 1,
  "email.draft-reply": 1,
  "email.ask": 1,
  "chat.table-chart": 2,
  "case-law.search-refine": 2,
  "case-law.search-expand": 2,
  "search.refine": 2,
  "search.summarize": 2,
};

/**
 * What shows a kind's answer came from the computer, when its answer cannot
 * carry the nonce.
 */
const ANSWER_MARKERS: Partial<
  Record<(typeof OWNED_COMPLETION_KINDS)[number], (nonce: string) => string>
> = {
  "chat.table-chart": () => "bar",
  // Only names the file prints pass, and the file knows no nonce.
  "library.read-title-page": () => TITLE_PAGE_NAME,
  "case-law.search-refine": alnumToken,
  "case-law.search-expand": (nonce) =>
    `jistota${alnumToken(nonce).slice(0, 12)}`,
  "search.refine": alnumToken,
};

/** The member the proof acts as. */
const memberOwner = () => ({ userId: ids.userA1, organizationId: ids.orgA });

/** The member's own database handle, outside any workspace. */
const memberSafeDb = () =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, ids.userA1));

/** The runs a computer holds, by id. */
const runsOn = async (desktopId: string) =>
  (
    await testDb
      .select({ runId: desktopRunnerRuns.runId })
      .from(desktopRunnerRuns)
      .where(eq(desktopRunnerRuns.desktopId, desktopId))
  ).map(({ runId }) => runId);

/** Remove runs a case left open, with their queued commands. */
const dropRuns = async (runIds: readonly string[]) => {
  await testDb
    .delete(desktopRunnerCommands)
    .where(inArray(desktopRunnerCommands.runId, [...runIds]));
  await testDb
    .delete(desktopRunnerRuns)
    .where(inArray(desktopRunnerRuns.runId, [...runIds]));
};

/** Admits nobody of the organization to AI work until it is disposed. */
const takeSeatsAway = async () => {
  testState.setConfig("FEATURE_ORG_ACCESS_STATE", true);
  const taken = await testDb
    .delete(organizationAccessStates)
    .where(eq(organizationAccessStates.organizationId, ids.orgA))
    .returning();
  return {
    [Symbol.asyncDispose]: async () => {
      if (taken.length > 0) {
        await testDb.insert(organizationAccessStates).values(taken);
      }
    },
  };
};

/** The member's plan has no cloud usage left until it is disposed. */
const spentBudget = async () => {
  const policyId = toSafeId<"usagePolicy">(Bun.randomUUIDv7());
  const entitlementId = toSafeId<"usageEntitlement">(Bun.randomUUIDv7());
  const assignmentId = toSafeId<"usageSeatAssignment">(Bun.randomUUIDv7());
  testState.setConfig("USAGE_ENFORCEMENT_ENABLED", true);
  await testDb.insert(usagePolicies).values({
    id: policyId,
    policyKey: `spent-budget-${policyId}`.slice(0, 64),
    displayName: "Spent budget fixture",
    monthlyUsageUnits: 0,
    storageBytesPerAssignment: 1_000_000n,
  });
  await testDb.insert(usageEntitlements).values({
    id: entitlementId,
    organizationId: ids.orgA,
    usagePolicyId: policyId,
    status: "active",
    seats: 1,
    currentPeriodStart: new Date(Date.UTC(2020, 0, 1)),
    currentPeriodEnd: new Date(Date.UTC(2099, 0, 1)),
    source: "manual",
  });
  await testDb.insert(usageSeatAssignments).values({
    id: assignmentId,
    organizationId: ids.orgA,
    userId: ids.userA1,
  });

  return {
    [Symbol.asyncDispose]: async () => {
      testState.setConfig("USAGE_ENFORCEMENT_ENABLED", false);
      await testDb
        .delete(usageSeatAssignments)
        .where(eq(usageSeatAssignments.id, assignmentId));
      await testDb
        .delete(usageEntitlements)
        .where(eq(usageEntitlements.id, entitlementId));
      await testDb.delete(usagePolicies).where(eq(usagePolicies.id, policyId));
    },
  };
};

const setPolicy = async (policy: "preferred" | "off") => {
  await testDb
    .insert(organizationSettings)
    .values({
      id: asTestRaw<SafeId<"organizationSettings">>(Bun.randomUUIDv7()),
      organizationId: ids.orgA,
      desktopAIActions: policy,
    })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: { desktopAIActions: policy },
    });
};

/** The member's own "Agents on your computer" switch. */
const setAgents = async (agents: "on" | "off") => {
  const enrolment = {
    organizationId: ids.orgA,
    userId: ids.userA1,
    featureId: DESKTOP_RUNNER_FEATURE_ID,
  };
  if (agents === "on") {
    await testDb
      .insert(featureEnrolments)
      .values(enrolment)
      .onConflictDoNothing();
    return;
  }
  await testDb
    .delete(featureEnrolments)
    .where(
      and(
        eq(featureEnrolments.organizationId, enrolment.organizationId),
        eq(featureEnrolments.userId, enrolment.userId),
        eq(featureEnrolments.featureId, enrolment.featureId),
      ),
    );
};

/**
 * The kinds whose whole result comes from one place: a computer that took the
 * first run and gave no answer ends them, whatever cloud model there is.
 */
const KINDS_OF_ONE_PLACE: ReadonlySet<ActionKind> = new Set<ActionKind>([
  "report-export.background",
  "report-export.start",
]);

describe("every owned completion kind runs on the member's computer", () => {
  test("the drivers cover exactly the owned kinds, each declared a completion", () => {
    expect(Object.keys(OWNED_KIND_DRIVERS).toSorted()).toEqual(
      [...OWNED_COMPLETION_KINDS].toSorted(),
    );
    for (const kind of OWNED_COMPLETION_KINDS) {
      expect(ACTION_DESKTOP_PATHS[kind satisfies ActionKind].mode).toBe(
        "completion",
      );
    }
  });

  for (const kind of OWNED_COMPLETION_KINDS) {
    test(`${kind}: the computer's answer is the result, with no cloud dispatch`, async () => {
      await setPolicy("preferred");
      const runBell = createLocalRunBell();
      const binding = await connectComputer();
      const nonce = `Reviewed the lease (${Bun.randomUUIDv7()}).`;
      const bell = createComputerBell();
      const computer = serveComputer(
        binding,
        { type: "answer", text: OWNED_KIND_ANSWERS[kind](nonce) },
        runBell,
        bell,
      );
      const { cloud, deps } = proofDeps(runBell, bell);
      const result = await afterStopping(
        computer,
        OWNED_KIND_DRIVERS[kind](deps),
      );
      expect(computer.received).toHaveLength(1);
      expect(computer.received[0]).toMatchObject({
        type: "run.start",
        kind: "completion",
        harness: "claude-code",
        policy: { network: "closed", fs: "none" },
      });
      expect(result.text).toContain(ANSWER_MARKERS[kind]?.(nonce) ?? nonce);
      expect(result.ranOn).toEqual({
        target: "desktop",
        harness: "claude-code",
      });
      expect(cloud.dispatches).toBe(0);
      await disconnect(binding.desktopId);
    });

    test(`${kind}: a harness at its limit, an empty answer, or an organization or member that keeps actions off answers from the cloud`, async () => {
      const cases: {
        policy: "preferred" | "off";
        agents?: "off";
        behaviour: ComputerBehaviour;
        starts: number;
      }[] = [
        {
          policy: "preferred",
          behaviour: { type: "finish", outcome: "limit_reached" },
          starts: 1,
        },
        {
          policy: "preferred",
          behaviour: { type: "answer", text: "   " },
          starts: OWNED_KIND_ANSWER_TURNS[kind],
        },
        {
          policy: "off",
          behaviour: { type: "answer", text: "never asked" },
          starts: 0,
        },
        // Its computer stays connected for a while after the switch.
        {
          policy: "preferred",
          agents: "off",
          behaviour: { type: "answer", text: "never asked" },
          starts: 0,
        },
      ];
      for (const { policy, agents, behaviour, starts } of cases) {
        await setPolicy(policy);
        await setAgents(agents ?? "on");
        const runBell = createLocalRunBell();
        const binding = await connectComputer();
        const bell = createComputerBell();
        const computer = serveComputer(binding, behaviour, runBell, bell);
        const { cloud, deps } = proofDeps(runBell, bell);
        const stays = starts > 0 && KINDS_OF_ONE_PLACE.has(kind);
        const run = afterStopping(computer, OWNED_KIND_DRIVERS[kind](deps));
        const outcome = stays
          ? await rejectionOf(run)
          : (await run).ranOn.target;
        expect({
          policy,
          agents,
          behaviour,
          starts: computer.received.length,
        }).toEqual({ policy, agents, behaviour, starts });
        if (stays) {
          expect(outcome).toBeInstanceOf(KindRefusedError);
        } else {
          expect(outcome).toBe("cloud");
        }
        expect(cloud.dispatches).toBe(stays ? 0 : 1);
        await disconnect(binding.desktopId);
      }
      await setPolicy("preferred");
      await setAgents("on");
    });

    test(`${kind}: a member at the open completion limit answers from the cloud as desktop_busy, even when the owner's own count raced below it`, async () => {
      await setPolicy("preferred");
      const runBell = createLocalRunBell();
      const binding = await connectComputer();
      const bell = createComputerBell();
      const { cloud, deps } = proofDeps(runBell, bell);
      const owner = memberOwner();
      const held = deps(memberSafeDb()).control;
      // Runs the member already has open on the computer, which nothing
      // serves, so each stays open for the whole case.
      const open: string[] = [];
      for (let index = 0; index < MAX_OPEN_COMPLETIONS_PER_MEMBER; index += 1) {
        // db-await-in-loop: the store admits one completion at a time
        const started = await held.startCompletionRun({
          owner,
          desktopId: binding.desktopId,
          harness: "claude-code",
          harnessVersion: COMPUTER_HARNESS_VERSION,
          model: "sonnet",
          reasoningEffort: null,
          instructions: "",
          messages: [{ role: "user", content: "hold" }],
        });
        const outcome = started.unwrap();
        expect(outcome.type).toBe("assigned");
        if (outcome.type === "assigned") {
          open.push(outcome.runId);
        }
      }
      // The owner read its count before another task filled the last slot:
      // the store's own check refuses the start, and the owner falls back.
      const racing = (safeDb: SafeDb): ProofDeps => {
        const base = deps(safeDb);
        return {
          ...base,
          control: {
            ...base.control,
            countOpenCompletionRuns: async () =>
              await Promise.resolve(Result.ok(0)),
          },
        };
      };
      const result = await OWNED_KIND_DRIVERS[kind](racing);
      expect(result.ranOn).toEqual({ target: "cloud" });
      expect(cloud.dispatches).toBe(1);
      expect((await runsOn(binding.desktopId)).toSorted()).toEqual(
        open.toSorted(),
      );
      await dropRuns(open);
      await disconnect(binding.desktopId);
    });
  }
});

/**
 * Every other kind's response says a refusal as the refusal it is, so a kind
 * whose handler answers one with a success fails below. These two answer no
 * request at all. `chat.thread-recap` and `chat.suggested-prompts`, which
 * nobody asked for, answer an absence that carries the refusal's code
 * (`KindRefusedError` reads it).
 */
const KINDS_WITHOUT_A_RESPONSE: ReadonlySet<ActionKind> = new Set<ActionKind>([
  "documents.describe",
  "chat.generate-thread-title",
]);

const RESETS_AT = "2099-01-01T00:00:00.000Z";

/** Every state of the member's computer that answers no action, by name. */
const COMPUTER_FAILURES: Record<
  string,
  {
    harness?: DesktopRunnerHarnessReport;
    policy?: "off";
    agents?: "off";
    /** What the computer does with the runs it gets; it gets none otherwise. */
    behaviour?: ComputerBehaviour;
    /** The computer leaves when its run is bound, after it was chosen. */
    leavesAtStart?: true;
    neverConnected?: true;
    code: string;
  }
> = {
  "at its limit": {
    behaviour: {
      type: "finish",
      outcome: "limit_reached",
      resetsAt: RESETS_AT,
    },
    code: AI_FAILURE_CODES.local_runner_limit_reached,
  },
  "reporting its limit": {
    harness: {
      id: "claude-code",
      state: "limit_until",
      version: COMPUTER_HARNESS_VERSION,
      resetsAt: RESETS_AT,
    },
    code: AI_FAILURE_CODES.local_runner_limit_reached,
  },
  "signed out": {
    harness: {
      id: "claude-code",
      state: "needs_login",
      version: COMPUTER_HARNESS_VERSION,
    },
    code: AI_FAILURE_CODES.local_runner_needs_login,
  },
  "stopping without an answer": {
    behaviour: { type: "finish", outcome: "failed" },
    code: AI_FAILURE_CODES.local_runner_failed,
  },
  "answering nothing": {
    behaviour: { type: "answer", text: "   " },
    code: AI_FAILURE_CODES.output_invalid,
  },
  "not connected": {
    neverConnected: true,
    code: AI_FAILURE_CODES.local_runner_no_computer,
  },
  "gone when its run is bound": {
    leavesAtStart: true,
    code: AI_FAILURE_CODES.local_runner_not_reached,
  },
  "switched off by the organization": {
    policy: "off",
    code: CHAT_LOCAL_RUN_REFUSAL.organizationOff,
  },
  "switched off by the member, still connected": {
    agents: "off",
    code: CHAT_LOCAL_RUN_REFUSAL.unavailable,
  },
};

/**
 * What `kind` answers in every state of `COMPUTER_FAILURES`: the code its
 * caller gets, null for none. No state may lead to a cloud model.
 */
const refusalsOf = async (kind: (typeof OWNED_COMPLETION_KINDS)[number]) => {
  const told: Record<string, string | null> = {};
  for (const [name, failure] of Object.entries(COMPUTER_FAILURES)) {
    await setPolicy(failure.policy ?? "preferred");
    await setAgents(failure.agents ?? "on");
    const runBell = createLocalRunBell();
    const binding = await connectComputer(failure.harness);
    if (failure.neverConnected === true) {
      await disconnect(binding.desktopId);
    }
    const bell = createComputerBell();
    const computer = serveComputer(
      binding,
      failure.behaviour ?? { type: "answer", text: "never asked" },
      runBell,
      bell,
    );
    const { cloud, deps } = proofDeps(runBell, bell);
    const leaving = (safeDb: SafeDb): ReturnType<ProofCompletionDeps> => {
      const base = deps(safeDb);
      return {
        ...base,
        control: {
          ...base.control,
          startCompletionRun: async (options) => {
            await disconnect(binding.desktopId);
            return await base.control.startCompletionRun(options);
          },
        },
      };
    };
    const refused = await afterStopping(
      computer,
      rejectionOf(
        OWNED_KIND_DRIVERS[kind](
          failure.leavesAtStart === true ? leaving : deps,
        ),
      ),
    );
    told[name] = refused instanceof KindRefusedError ? refused.code : null;
    expect(cloud.dispatches).toBe(0);
    expect(computer.received.length > 0).toBe(failure.behaviour !== undefined);
    if (refused instanceof KindRefusedError) {
      expect(refused.text).not.toContain("not configured");
    }
    await disconnect(binding.desktopId);
  }
  await setPolicy("preferred");
  await setAgents("on");
  return told;
};

const FAILURE_CODES = Object.fromEntries(
  Object.entries(COMPUTER_FAILURES).map(([name, { code }]) => [name, code]),
);

/** The codes `refusalsOf` finds for a kind; one without a response tells none. */
const failureCodesOf = (kind: (typeof OWNED_COMPLETION_KINDS)[number]) =>
  KINDS_WITHOUT_A_RESPONSE.has(kind)
    ? Object.fromEntries(
        Object.keys(COMPUTER_FAILURES).map((name) => [name, null]),
      )
    : FAILURE_CODES;

describe("without an organization key, the member's computer alone answers", () => {
  const withoutKey = () => {
    testState.setConfig("USE_MOCK_AI", false);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", true);
  };

  for (const kind of OWNED_COMPLETION_KINDS) {
    test(`${kind}: the computer's answer is the result`, async () => {
      withoutKey();
      await setPolicy("preferred");
      // An organization that may only use its own key has none here either,
      // and settings that cannot be read allow none.
      const statuses = [
        ORG_AI_CONFIG_STATUS.ok,
        ORG_AI_CONFIG_STATUS.ownKeyRequired,
        ORG_AI_CONFIG_STATUS.unreadable,
      ] as const;
      for (const status of statuses) {
        organization.status = status;
        const runBell = createLocalRunBell();
        const binding = await connectComputer();
        const nonce = `Reviewed the lease (${Bun.randomUUIDv7()}).`;
        const bell = createComputerBell();
        const computer = serveComputer(
          binding,
          { type: "answer", text: OWNED_KIND_ANSWERS[kind](nonce) },
          runBell,
          bell,
        );
        const { cloud, deps } = proofDeps(runBell, bell);
        const result = await afterStopping(
          computer,
          OWNED_KIND_DRIVERS[kind](deps),
        ).finally(() => {
          organization.status = ORG_AI_CONFIG_STATUS.ok;
        });
        expect(result.text).toContain(ANSWER_MARKERS[kind]?.(nonce) ?? nonce);
        expect(result.ranOn).toEqual({
          target: "desktop",
          harness: "claude-code",
        });
        expect(cloud.dispatches).toBe(0);
        await disconnect(binding.desktopId);
      }
    });

    test(`${kind}: a computer that does not answer says why, and no cloud model is asked`, async () => {
      withoutKey();
      expect(await refusalsOf(kind)).toEqual(failureCodesOf(kind));
    });

    test(`${kind}: stella's own models never stand in for an organization's key or settings that cannot be read`, async () => {
      testState.setConfig("USE_MOCK_AI", true);
      testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
      await setPolicy("preferred");
      for (const status of [
        ORG_AI_CONFIG_STATUS.ownKeyRequired,
        ORG_AI_CONFIG_STATUS.unreadable,
      ]) {
        organization.status = status;
        const { cloud, deps } = proofDeps(
          createLocalRunBell(),
          createComputerBell(),
        );
        const refused = await rejectionOf(
          OWNED_KIND_DRIVERS[kind](deps),
        ).finally(() => {
          organization.status = ORG_AI_CONFIG_STATUS.ok;
        });
        if (!KINDS_WITHOUT_A_RESPONSE.has(kind)) {
          expect(refused).toMatchObject({
            code: AI_FAILURE_CODES.local_runner_no_computer,
          });
        }
        expect(cloud.dispatches).toBe(0);
      }
    });

    test(`${kind}: a member without AI access is refused before any computer is asked, also when only the seat can be read`, async () => {
      withoutKey();
      await setPolicy("preferred");
      await using _seats = await takeSeatsAway();
      for (const status of [
        ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
        ORG_AI_CONFIG_STATUS.unreadable,
      ]) {
        organization.status = status;
        const runBell = createLocalRunBell();
        const binding = await connectComputer();
        const bell = createComputerBell();
        const { cloud, deps } = proofDeps(runBell, bell);
        const refused = await rejectionOf(
          OWNED_KIND_DRIVERS[kind](deps),
        ).finally(() => {
          organization.status = ORG_AI_CONFIG_STATUS.ok;
        });
        if (!KINDS_WITHOUT_A_RESPONSE.has(kind)) {
          expect(refused).toMatchObject({
            code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
          });
        }
        expect(await runsOn(binding.desktopId)).toEqual([]);
        expect(cloud.dispatches).toBe(0);
        await disconnect(binding.desktopId);
      }
    });
  }
});

/**
 * Whether each owned kind reads a stored chat. One that does runs where the
 * chat runs, whatever models the organization has; a new kind says it here.
 */
const CHATS_READ = {
  "documents.describe": "no-chat",
  "time-entries.polish-narrative": "no-chat",
  "chat.generate-thread-title": "stored-chat",
  "chat.improve-prompt": "no-chat",
  "chat.suggest-thread-title": "stored-chat",
  "chat.suggested-prompts": "stored-chat",
  "chat.thread-recap": "stored-chat",
  "email.ask": "no-chat",
  "email.draft-reply": "no-chat",
  "email.summarize": "no-chat",
  "skills.draft-from-chat": "stored-chat",
  "skills.generate-draft": "no-chat",
  "skills.propose-from-comments": "no-chat",
  "skills.rewrite-resource": "no-chat",
  "skills.suggest-improvements": "no-chat",
  "chat.table-chart": "stored-chat",
  "chat.span-edit": "stored-chat",
  "clauses.rewrite": "no-chat",
  "library.read-title-page": "no-chat",
  "versions.summarize": "no-chat",
  "templates.suggest-fields": "no-chat",
  "templates.prefill": "no-chat",
  "templates.fill": "no-chat",
  "report-export.start": "no-chat",
  "report-export.background": "no-chat",
  "entities.suggest-placements": "no-chat",
  "contacts.extract-power-of-attorney": "no-chat",
  "properties.suggest-prompt": "no-chat",
  "case-law.search-refine": "no-chat",
  "case-law.search-expand": "no-chat",
  "search.refine": "no-chat",
  "search.summarize": "no-chat",
} as const satisfies Record<
  (typeof OWNED_COMPLETION_KINDS)[number],
  "no-chat" | "stored-chat"
>;

describe("what reads a chat on the member's computer runs there, never on a usable cloud model", () => {
  const LOCAL_TARGET = {
    kind: "local",
    harness: "claude-code",
    model: "sonnet",
    approvals: "ask",
    reasoningEffort: null,
  } as const satisfies ChatLocalRunTarget;
  /** Every shape the column can hold: the contract's, and one it read once. */
  const TARGETS = [LOCAL_TARGET, { ...LOCAL_TARGET, harness: "opencode" }];

  const onComputer = async <T>(
    target: unknown,
    work: () => Promise<T>,
  ): Promise<T> => {
    seededChat.runsOn = target;
    return await work().finally(() => {
      seededChat.runsOn = null;
    });
  };

  const withCloudModel = async () => {
    testState.setConfig("USE_MOCK_AI", true);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
    await setPolicy("preferred");
  };

  for (const kind of OWNED_COMPLETION_KINDS) {
    if (CHATS_READ[kind] === "no-chat") {
      continue;
    }

    test(`${kind}: the computer's answer is the result`, async () => {
      await withCloudModel();
      for (const target of TARGETS) {
        const runBell = createLocalRunBell();
        const binding = await connectComputer();
        const nonce = `Reviewed the lease (${Bun.randomUUIDv7()}).`;
        const bell = createComputerBell();
        const computer = serveComputer(
          binding,
          { type: "answer", text: OWNED_KIND_ANSWERS[kind](nonce) },
          runBell,
          bell,
        );
        const { cloud, deps } = proofDeps(runBell, bell);
        const result = await afterStopping(
          computer,
          onComputer(target, async () => await OWNED_KIND_DRIVERS[kind](deps)),
        );
        expect(result.text).toContain(ANSWER_MARKERS[kind]?.(nonce) ?? nonce);
        expect(result.ranOn).toEqual({
          target: "desktop",
          harness: "claude-code",
        });
        expect(cloud.dispatches).toBe(0);
        await disconnect(binding.desktopId);
      }
    });

    test(`${kind}: a computer that does not answer says why, though the same model answers for a chat in the cloud`, async () => {
      await withCloudModel();
      const { cloud, deps } = proofDeps(
        createLocalRunBell(),
        createComputerBell(),
      );
      const inCloud = await OWNED_KIND_DRIVERS[kind](deps);
      expect(inCloud.ranOn).toEqual({ target: "cloud" });
      expect(cloud.dispatches).toBe(1);

      for (const target of TARGETS) {
        expect(
          await onComputer(target, async () => await refusalsOf(kind)),
        ).toEqual(failureCodesOf(kind));
      }
    });
  }

  test("spent cloud budget refuses cloud-chat skill draft, passage edit, and table chart, but does not block computer chats when the computer is ready", async () => {
    await withCloudModel();
    await using _budget = await spentBudget();
    let binding: Awaited<ReturnType<typeof connectComputer>> | null = null;
    try {
      const runBell = createLocalRunBell();
      const bell = createComputerBell();
      binding = await connectComputer();

      // Prove the spent-budget policy actually bites on cloud chats (this
      // fails if USAGE_ENFORCEMENT_ENABLED is off).
      await setPolicy("off");
      for (const kind of [
        "skills.draft-from-chat",
        "chat.span-edit",
        "chat.table-chart",
      ] as const) {
        const { cloud, deps } = proofDeps(runBell, bell);
        const cloudResult = await Result.tryPromise(
          async () => await OWNED_KIND_DRIVERS[kind](deps),
        );
        expect(cloudResult.isErr()).toBe(true);
        if (Result.isError(cloudResult)) {
          const refusal = cloudResult.error.cause;
          expect(refusal).toBeInstanceOf(KindRefusedError);
          if (refusal instanceof KindRefusedError) {
            expect(refusal.code).toBe("usage_limit_exceeded");
          }
        }
        expect(cloud.dispatches).toBe(0);
      }

      await setPolicy("preferred");
      for (const kind of [
        "skills.draft-from-chat",
        "chat.span-edit",
        "chat.table-chart",
      ] as const) {
        const nonce = `spent-${kind}-${Bun.randomUUIDv7().slice(0, 8)}`;
        const computer = serveComputer(
          binding,
          { type: "answer", text: OWNED_KIND_ANSWERS[kind](nonce) },
          runBell,
          bell,
        );
        const { cloud, deps } = proofDeps(runBell, bell);
        const result = await afterStopping(
          computer,
          onComputer(
            LOCAL_TARGET,
            async () => await OWNED_KIND_DRIVERS[kind](deps),
          ),
        );
        expect(result.ranOn).toEqual({
          target: "desktop",
          harness: "claude-code",
        });
        expect(cloud.dispatches).toBe(0);
      }
    } finally {
      await setPolicy("preferred");
      if (binding !== null) {
        await disconnect(binding.desktopId);
      }
    }
  });
});

describe("work of many AI texts on the member's computer", () => {
  const withoutKey = () => {
    testState.setConfig("USE_MOCK_AI", false);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", true);
  };
  const withCloudModel = () => {
    testState.setConfig("USE_MOCK_AI", true);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
  };
  const fieldMarkers = (count: number) =>
    Array.from(
      { length: count },
      (_, index) =>
        `{{ part_${String(index)} | ai("Write part ${String(index)}") }}`,
    );
  /** A connected computer answering with `behaviours`, until disposed. */
  const serving = async (behaviours: readonly ComputerBehaviour[]) => {
    await setPolicy("preferred");
    await setAgents("on");
    const runBell = createLocalRunBell();
    const bell = createComputerBell();
    const binding = await connectComputer();
    const computer = serveComputer(binding, behaviours, runBell, bell);
    return {
      ...proofDeps(runBell, bell),
      binding,
      computer,
      [Symbol.asyncDispose]: async () => {
        await computer.stop();
        await disconnect(binding.desktopId);
      },
    };
  };
  const leaveMatter = async () =>
    await testDb
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, ids.wsA1),
          eq(workspaceMembers.userId, ids.userA1),
        ),
      )
      .returning();

  /** The model work of one export, as its worker opens it. */
  const openWork = async (completionDeps: ProofCompletionDeps) => {
    const settings = aiWorkSettings(keylessSettings(ORG_AI_CONFIG_STATUS.ok));
    const { managedAIResidency, orgAIConfig } = settings;
    const { calls } = await openMemberCalls({
      actionKind: "report-export.background",
      completionDeps,
      mode: "background",
      organizationId: ids.orgA,
      reads: null,
      safeDb: memberSafeDb(),
      settings,
      task: "short-text",
      userId: ids.userA1,
    });
    const shared = {
      admission: admitFixtureModelDispatch({
        userId: ids.userA1,
        organizationId: ids.orgA,
        actionKind: "report-export.background",
        modelTier: MANAGED_MODEL_TIER.standard,
      }),
      calls,
      managedAIResidency,
      operationSignal: new AbortController().signal,
      orgAIConfig,
      organizationId: ids.orgA,
      tenantWorkspaceIds: [],
    };
    return {
      generateAiValue: buildAiFieldGenerator(shared),
      decideAiCondition: buildAiConditionDecider(shared),
    };
  };

  type SaveFillOptions = {
    templateId: SafeId<"template">;
    signal?: AbortSignal;
  };

  /** Fill a template into the fixture's matter, as its member. */
  const saveFill = async (
    deps: ProofCompletionDeps,
    { templateId, signal }: SaveFillOptions,
  ): Promise<unknown> =>
    await createFillTemplateToWorkspace(deps).handler(
      asTestRaw<never>(
        createTestHandlerContext<Record<string, unknown>>({
          audit: () => undefined,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          ...inMatter(),
          getOrgAISettings: async () =>
            await Promise.resolve(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
          params: { workspaceId: ids.wsA1, templateId },
          body: { values: {} },
          request: new Request(
            "https://api.example.test/fills",
            signal === undefined ? {} : { signal },
          ),
        }),
      ),
    );

  /** No computer; `onText` runs before the cloud writes each text. */
  const cloudAlone = async (
    onText: (options: {
      abortSignal?: AbortSignal | undefined;
    }) => Promise<void>,
  ) => {
    await setPolicy("off");
    const { cloud, deps } = proofDeps(
      createLocalRunBell(),
      createComputerBell(),
    );
    return {
      cloud,
      deps: (safeDb: SafeDb): ProofDeps => {
        const base = deps(safeDb);
        return {
          ...base,
          generateText: async (options) => {
            await onText(options);
            return await base.generateText(options);
          },
        };
      },
      [Symbol.asyncDispose]: async () => {
        await setPolicy("preferred");
      },
    };
  };

  test("a fill waits for a place on a full computer, then writes every field", async () => {
    withoutKey();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(4));
    await using served = await serving([{ type: "answer", text: "Written." }]);
    let counts = 0;
    const full = (safeDb: SafeDb): ProofDeps => {
      const base = served.deps(safeDb);
      return {
        ...base,
        control: {
          ...base.control,
          countOpenCompletionRuns: async (owner) => {
            counts += 1;
            return counts <= 3
              ? Result.ok(MAX_OPEN_COMPLETIONS_PER_MEMBER)
              : await base.control.countOpenCompletionRuns(owner);
          },
        },
      };
    };
    const filled = await fillTemplate(full, templateId);
    expect(filled.aiFieldErrors).toEqual([]);
    expect(filled.paragraphs.map(({ text }) => text)).toEqual(
      Array.from({ length: 4 }, () => "Written."),
    );
    expect(served.computer.received).toHaveLength(4);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a fill that waits for a place draws its one action once", async () => {
    withoutKey();
    await using served = await serving([{ type: "answer", text: "Written." }]);
    let counts = 0;
    let drawn = 0;
    const admitModelAction = createModelActionAdmitter({
      organizationId: ids.orgA,
      userId: ids.userA1,
      organizationStateDb: testOrganizationStateDb,
      actionKind: "templates.fill",
    });
    const { aiFill } = buildTemplateFillAiWiring({
      organizationId: ids.orgA,
      userId: ids.userA1,
      safeDb: memberSafeDb(),
      scopedDb: driverScopedDb(
        createScopedDb(markRlsDatabase(testDb), [], ids.orgA, ids.userA1),
      ),
      feature: "templates.fill",
      getOrgAISettings: async () =>
        await Promise.resolve(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
      admitModelAction: async (run) => {
        drawn += 1;
        return await admitModelAction(run);
      },
      completionDeps: (safeDb) => {
        const base = served.deps(safeDb);
        return {
          ...base,
          control: {
            ...base.control,
            countOpenCompletionRuns: async (owner) => {
              counts += 1;
              return counts <= 3
                ? Result.ok(MAX_OPEN_COMPLETIONS_PER_MEMBER)
                : await base.control.countOpenCompletionRuns(owner);
            },
          },
        };
      },
    });
    const filled = await aiFill(
      async ({ generateAiValue }) =>
        await Promise.all(
          ["first", "second"].map(
            async (fieldPath) =>
              await generateAiValue?.({
                prompt: "Summarize the lease",
                fieldPath,
                values: {},
              }),
          ),
        ),
    );
    expect(filled).toEqual({
      type: "admitted",
      value: [
        { type: "drafted", value: "Written." },
        { type: "drafted", value: "Written." },
      ],
    });
    expect(drawn).toBe(1);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a condition AI decides is answered on the computer, in a fill and before one", async () => {
    withoutKey();
    const answerFor = (id: string): ComputerBehaviour => ({
      type: "answer",
      text: JSON.stringify({
        answers: [{ id, answer: { type: "noul", noul: 1 }, evidence: null }],
      }),
    });
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", [
      '{% if consumer | checkbox | ai("Is this a consumer contract?") %}',
      "Consumer terms.",
      "{% endif %}",
    ]);
    {
      await using served = await serving([answerFor("answer")]);
      const filled = await fillTemplate(served.deps, templateId);
      expect(filled.paragraphs.map(({ text }) => text)).toContain(
        "Consumer terms.",
      );
      expect(served.computer.received).toHaveLength(1);
      expect(served.cloud.dispatches).toBe(0);
    }
    await testDb
      .update(templates)
      .set({
        manifest: {
          version: 1,
          fields: [
            {
              path: "consumer",
              inputType: "boolean",
              aiPrompt: "Is this a consumer contract?",
            },
          ],
          clauseSlots: [],
        },
      })
      .where(eq(templates.id, templateId));
    await using served = await serving([answerFor("consumer")]);
    const previewed: unknown = await createConditionPreviewHandler({
      completionDeps: served.deps,
    }).handler(
      asTestRaw<never>(
        createTestHandlerContext<Record<string, unknown>>({
          audit: NO_AUDIT,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          safeDb: memberSafeDb(),
          scopedDb: driverScopedDb(
            createScopedDb(markRlsDatabase(testDb), [], ids.orgA, ids.userA1),
          ),
          getOrgAISettings: async () =>
            await Promise.resolve(
              keylessSettings(ORG_AI_CONFIG_STATUS.ownKeyRequired),
            ),
          params: { templateId },
          body: { values: {} },
          request: new Request("https://api.example.test/conditions"),
        }),
      ),
    );
    expect(previewed).toMatchObject({
      conditions: [
        { path: "consumer", decision: { state: "decided", value: true } },
      ],
    });
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a fill into a matter sends nothing once its member has left the matter", async () => {
    withoutKey();
    await using served = await serving([{ type: "answer", text: "Written." }]);
    let left: (typeof workspaceMembers.$inferSelect)[] = [];
    try {
      const response: unknown = await createFillTemplateToWorkspace(
        served.deps,
      ).handler(
        asTestRaw<never>(
          createTestHandlerContext<Record<string, unknown>>({
            audit: () => undefined,
            session: { activeOrganizationId: ids.orgA },
            user: { id: ids.userA1 },
            ...inMatter(),
            getOrgAISettings: async () => {
              left = await leaveMatter();
              return keylessSettings(ORG_AI_CONFIG_STATUS.ok);
            },
            params: { workspaceId: ids.wsA1, templateId: FILLED_TEMPLATE },
            body: { values: {} },
            request: new Request("https://api.example.test/fills"),
          }),
        ),
      );
      expect(left).toHaveLength(1);
      expect(JSON.stringify(response)).not.toContain("Written.");
      expect(served.computer.received).toEqual([]);
      expect(served.cloud.dispatches).toBe(0);
    } finally {
      if (left.length > 0) {
        await testDb.insert(workspaceMembers).values(left);
      }
    }
  });

  test("a fill keeps the fields a computer wrote before it stopped, and names the rest with the reason", async () => {
    withoutKey();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(3));
    await using served = await serving([
      { type: "answer", text: "Written." },
      { type: "finish", outcome: "failed" },
    ]);
    const filled = await fillTemplate(served.deps, templateId);
    expect(filled.paragraphs.at(0)?.text).toBe("Written.");
    expect(filled.aiFieldErrors).toHaveLength(2);
    expect(
      filled.aiFieldErrors.map(({ message }) => codeOfMessage(message)),
    ).toEqual([
      AI_FAILURE_CODES.local_runner_failed,
      AI_FAILURE_CODES.local_runner_failed,
    ]);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a skill an instruction links reaches the computer as text, with the files it leaves out named", async () => {
    withoutKey();
    const slug = `lease-style-${Bun.randomUUIDv7().slice(-8)}`;
    const skillId = await insertTestSkill(testDb, {
      organizationId: ids.orgA,
      userId: ids.userA1,
      slug,
      body: "Write in the firm's lease style.",
    });
    await testDb.insert(agentSkillResources).values({
      id: createSafeId<"agentSkillResource">(),
      skillId,
      organizationId: ids.orgA,
      path: "references/examples.md",
      content: "An example.",
      sizeBytes: 11,
    });
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", [
      `{{ summary | ai("Apply [style](${SKILL_REF_HREF_PREFIX}${slug})") }}`,
    ]);
    await using served = await serving([{ type: "answer", text: "Written." }]);
    const filled = await fillTemplate(served.deps, templateId);
    expect(filled.aiFieldErrors).toEqual([]);
    const sent = JSON.stringify(served.computer.received.at(0));
    expect(sent).toContain("Write in the firm's lease style.");
    expect(sent).toContain("references/examples.md");
    expect(sent).not.toContain("load-skill");
  });

  test("long work gives the computer's places in the order of asking, beside other work of the same member", async () => {
    withoutKey();
    // Ten answers take the five minutes that one call may take.
    const workTime = createTestClock();
    await using served = await serving([
      {
        type: "answer",
        text: "Written.",
        beforeAnswer: async () => await workTime.advance(30_000),
      },
    ]);
    const fast = (safeDb: SafeDb): ProofDeps => ({
      ...served.deps(safeDb),
      now: workTime.now,
    });
    const writeRows = async (count: number) => {
      const { generateAiValue } = await openWork(fast);
      const rows = Array.from({ length: count }, (_, index) => ({ index }));
      const { errors } = await resolveAiFields({
        values: { rows },
        fields: [{ path: "rows.text", inputType: "text", aiPrompt: "Write" }],
        generate: generateAiValue,
      });
      expect(errors).toEqual([]);
      expect(rows).toEqual(
        Array.from({ length: count }, (_, index) => ({
          index,
          text: "Written.",
        })),
      );
    };
    await Promise.all([writeRows(60), writeRows(20)]);
    expect(served.computer.received).toHaveLength(80);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("conditions asked at once stay on the computer that took the first and failed", async () => {
    withCloudModel();
    await using served = await serving([{ type: "finish", outcome: "failed" }]);
    const { decideAiCondition } = await openWork(served.deps);
    const decided = await Promise.all(
      ["first", "second", "third"].map(
        async (prompt) =>
          await decideAiCondition?.({ prompt, fieldPath: prompt, values: {} }),
      ),
    );
    expect(decided).toEqual(
      Array.from({ length: 3 }, () => ({
        decidedBy: "undecided",
        reason: "failed",
      })),
    );
    expect(served.computer.received).toHaveLength(1);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("an export whose computer fails on the first text ends there, although a cloud model could answer", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "report", fieldMarkers(2));
    await using served = await serving([{ type: "finish", outcome: "failed" }]);
    const failed = await runExport(served.deps, await queueExport(templateId));
    expect(failed).toMatchObject({ status: "failed", resultS3Key: null });
    expect(codeOfMessage(failed.error ?? "")).toBe(
      AI_FAILURE_CODES.local_runner_failed,
    );
    expect(served.computer.received).toHaveLength(1);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a field too long for the computer leaves the others of its fill to it", async () => {
    withoutKey();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(2));
    await using served = await serving([{ type: "answer", text: "Written." }]);
    let starts = 0;
    const filled = await fillTemplate((safeDb) => {
      const base = served.deps(safeDb);
      return {
        ...base,
        control: {
          ...base.control,
          startCompletionRun: async (options) => {
            starts += 1;
            return starts === 1
              ? Result.ok({ type: "too_large" as const })
              : await base.control.startCompletionRun(options);
          },
        },
      };
    }, templateId);
    expect(filled.aiFieldErrors).toHaveLength(1);
    expect(filled.paragraphs.at(1)?.text).toBe("Written.");
  });

  /** No computer; the member loses the matter once the cloud wrote one text. */
  const leavingAfterFirstCloudText = async () => {
    await setPolicy("preferred");
    const { cloud, deps } = proofDeps(
      createLocalRunBell(),
      createComputerBell(),
    );
    const left: (typeof workspaceMembers.$inferSelect)[] = [];
    return {
      cloud,
      left,
      deps: (safeDb: SafeDb): ProofDeps => {
        const base = deps(safeDb);
        return {
          ...base,
          generateText: async (options) => {
            const text = await base.generateText(options);
            left.push(...(await leaveMatter()));
            return text;
          },
        };
      },
      [Symbol.asyncDispose]: async () => {
        await setAgents("on");
        if (left.length > 0) {
          await testDb.insert(workspaceMembers).values(left);
        }
      },
    };
  };

  for (const agents of ["on", "off"] as const) {
    test(`the cloud writes no further text for a member who left the matter, with agents ${agents}`, async () => {
      withCloudModel();
      const reportId = createSafeId<"template">();
      await seedTemplate(reportId, "report", fieldMarkers(3));
      {
        await using work = await leavingAfterFirstCloudText();
        await setAgents(agents);
        const failed = await runExport(work.deps, await queueExport(reportId));
        expect(failed).toMatchObject({ status: "failed", resultS3Key: null });
        expect(failed.error).toContain("no longer have access");
        expect(work.cloud.dispatches).toBe(1);
      }
      const documentId = createSafeId<"template">();
      await seedTemplate(documentId, "document", fieldMarkers(3));
      await using work = await leavingAfterFirstCloudText();
      await setAgents(agents);
      await saveFill(work.deps, { templateId: documentId });
      expect(work.left).toHaveLength(1);
      expect(work.cloud.dispatches).toBe(1);
    });
  }

  test("a report whose narrative no AI of the deployment can write is completed without it", async () => {
    testState.setConfig("USE_MOCK_AI", false);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
    await setPolicy("preferred");
    await initBuiltinReportTemplates();
    const { cloud, deps } = proofDeps(
      createLocalRunBell(),
      createComputerBell(),
    );
    const done = await runExport(
      deps,
      await queueExport({ builtin: NARRATIVE_REPORT }),
    );
    expect(done).toMatchObject({ status: "completed", error: null });
    expect(cloud.dispatches).toBe(0);
  });

  test("an export is planned on the computer that will take it, and one planned in the cloud asks none", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "report", fieldMarkers(1));
    const ai = (completionDeps: ProofCompletionDeps) => ({
      completionDeps,
      loadSettings: async () =>
        await Promise.resolve(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
    });
    const exportId = await queueExport(templateId);
    const actor = exportActor(exportId);
    {
      await using served = await serving([
        { type: "answer", text: "Written." },
      ]);
      expect(await reportExportStart(actor, { ai: ai(served.deps) })).toBe(
        "computer",
      );
      expect(
        await reportExportStart(actor, {
          ai: ai(served.deps),
          aiNarrative: false,
        }),
      ).toBe("cloud");
      const done = await runExport(served.deps, exportId, undefined, "cloud");
      expect(done).toMatchObject({ status: "completed" });
      expect(served.computer.received).toEqual([]);
      expect(served.cloud.dispatches).toBe(1);
    }
    await using none = await cloudAlone(async () => await Promise.resolve());
    expect(await reportExportStart(actor, { ai: ai(none.deps) })).toBe("cloud");
  });

  test("a fill ends within its request, with the fields it had no time for named", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(6));
    const fillLimit = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    let asked = 0;
    await using slow = await cloudAlone(async ({ abortSignal }) => {
      asked += 1;
      if (asked <= 2) {
        return;
      }
      // The fill's time ends while the cloud works on the third text.
      const ended = Promise.withResolvers<never>();
      abortSignal?.addEventListener("abort", () =>
        ended.reject(abortSignal.reason),
      );
      fillLimit.abort(new DOMException("ended", "TimeoutError"));
      await ended.promise;
    });
    const limits = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === WEB_FILL_MS ? fillLimit.signal : timeout(ms),
    );
    try {
      const filled = await fillTemplate(slow.deps, templateId);
      const written = filled.paragraphs.filter(
        ({ text }) => text === "Cloud narrative.",
      );
      expect(written).toHaveLength(2);
      expect(filled.aiFieldErrors).toHaveLength(4);
      expect(slow.cloud.dispatches).toBe(2);
    } finally {
      limits.mockRestore();
    }
  });

  test("a fill whose client has gone stores no document", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(3));
    const client = new AbortController();
    await using slow = await cloudAlone(async () => await Promise.resolve());
    const documents = async () =>
      await testDb.$count(entities, eq(entities.workspaceId, ids.wsA1));
    const before = await documents();
    await saveFill(
      (safeDb) => {
        const base = slow.deps(safeDb);
        return {
          ...base,
          generateText: async (options) => {
            const text = await base.generateText(options);
            client.abort();
            return text;
          },
        };
      },
      { templateId, signal: client.signal },
    );
    expect(slow.cloud.dispatches).toBe(1);
    expect(await documents()).toBe(before);
  });

  test("an export whose computer leaves halfway fails with the reason, stores no file and never moves to a cloud model", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "report", fieldMarkers(3));
    {
      await using served = await serving([
        { type: "answer", text: "Written." },
        { type: "finish", outcome: "failed" },
      ]);
      const failed = await runExport(
        served.deps,
        await queueExport(templateId),
      );
      expect(failed).toMatchObject({ status: "failed", resultS3Key: null });
      expect(codeOfMessage(failed.error ?? "")).toBe(
        AI_FAILURE_CODES.local_runner_failed,
      );
      expect(served.computer.received).toHaveLength(2);
      expect(served.cloud.dispatches).toBe(0);
    }
    // Started again, it finishes.
    await using served = await serving([{ type: "answer", text: "Written." }]);
    const again = await runExport(served.deps, await queueExport(templateId));
    expect(again).toMatchObject({ status: "completed", error: null });
    expect(served.computer.received).toHaveLength(3);
  });

  test("an export stops asking the computer once its member leaves the matter or turns AI on it off", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "report", fieldMarkers(2));
    const afterFirst =
      (deps: ProofCompletionDeps, change: () => Promise<void>) =>
      (safeDb: SafeDb): ProofDeps => {
        const base = deps(safeDb);
        return {
          ...base,
          control: {
            ...base.control,
            startCompletionRun: async (options) => {
              const started = await base.control.startCompletionRun(options);
              await change();
              return started;
            },
          },
        };
      };
    const left: (typeof workspaceMembers.$inferSelect)[] = [];
    try {
      await using served = await serving([
        { type: "answer", text: "Written." },
      ]);
      const failed = await runExport(
        afterFirst(served.deps, async () => {
          left.push(...(await leaveMatter()));
        }),
        await queueExport(templateId),
      );
      expect(failed).toMatchObject({ status: "failed", resultS3Key: null });
      expect(served.computer.received).toHaveLength(1);
      expect(served.cloud.dispatches).toBe(0);
    } finally {
      if (left.length > 0) {
        await testDb.insert(workspaceMembers).values(left);
      }
    }
    try {
      await using served = await serving([
        { type: "answer", text: "Written." },
      ]);
      const failed = await runExport(
        afterFirst(served.deps, async () => {
          await setAgents("off");
        }),
        await queueExport(templateId),
      );
      expect(failed).toMatchObject({
        status: "failed",
        resultS3Key: null,
        error:
          "AI on your computer was turned off while this ran there. Start it again.",
      });
      expect(served.computer.received).toHaveLength(1);
      expect(served.cloud.dispatches).toBe(0);
    } finally {
      await setAgents("on");
    }
  });

  test("an export sends nothing of a matter its member left before the first text", async () => {
    withoutKey();
    await using served = await serving([{ type: "answer", text: "Written." }]);
    let left: (typeof workspaceMembers.$inferSelect)[] = [];
    try {
      const failed = await runExport(
        served.deps,
        await queueExport(),
        async () => {
          left = await leaveMatter();
          return keylessSettings(ORG_AI_CONFIG_STATUS.ok);
        },
      );
      expect(left).toHaveLength(1);
      expect(failed).toMatchObject({ status: "failed", resultS3Key: null });
      expect(failed.error).toContain("no longer have access");
      expect(served.computer.received).toEqual([]);
      expect(served.cloud.dispatches).toBe(0);
    } finally {
      if (left.length > 0) {
        await testDb.insert(workspaceMembers).values(left);
      }
    }
  });

  test("a spent cloud budget does not stop a fill or an export on the computer", async () => {
    withoutKey();
    await using _budget = await spentBudget();
    for (const kind of [
      "templates.fill",
      "report-export.start",
      "report-export.background",
    ] as const) {
      await using served = await serving([
        { type: "answer", text: "Written." },
      ]);
      const result = await OWNED_KIND_DRIVERS[kind](served.deps);
      expect(result.ranOn.target).toBe("desktop");
      expect(served.cloud.dispatches).toBe(0);
    }
  });
});

describe("an action a member waits for, answered from text", () => {
  const TEXT_KINDS = [
    "library.read-title-page",
    "templates.prefill",
    "entities.suggest-placements",
    "contacts.extract-power-of-attorney",
  ] as const satisfies readonly (typeof OWNED_COMPLETION_KINDS)[number][];

  const withoutKey = () => {
    testState.setConfig("USE_MOCK_AI", false);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", true);
  };

  /** A ready computer of the member's that nothing serves, and the proof's cloud. */
  const readyComputer = async () => {
    await setPolicy("preferred");
    const binding = await connectComputer();
    const proof = proofDeps(createLocalRunBell(), createComputerBell());
    return {
      ...proof,
      runs: async () => await runsOn(binding.desktopId),
      [Symbol.asyncDispose]: async () => {
        await disconnect(binding.desktopId);
      },
    };
  };

  /** The member leaves the fixture's matter until it is disposed. */
  const leavingMatter = () => {
    let left: (typeof workspaceMembers.$inferSelect)[] = [];
    return {
      leave: async () => {
        if (left.length > 0) {
          return;
        }
        left = await testDb
          .delete(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, ids.wsA1),
              eq(workspaceMembers.userId, ids.userA1),
            ),
          )
          .returning();
        expect(left).toHaveLength(1);
      },
      hasLeft: () => left.length > 0,
      [Symbol.asyncDispose]: async () => {
        if (left.length > 0) {
          await testDb.insert(workspaceMembers).values(left);
        }
      },
    };
  };

  const open = async (
    deps: (safeDb: SafeDb) => CustomerObjectDeps,
    actionKind: (typeof TEXT_KINDS)[number],
  ) =>
    (
      await openMemberAction({
        actionKind,
        task: "short-text",
        organizationId: ids.orgA,
        userId: ids.userA1,
        safeDb: memberSafeDb(),
        getOrgAISettings: async () =>
          await Promise.resolve(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
        completionDeps: deps,
      })
    ).unwrap("A cloud model or a ready computer opens the action");

  const question = (
    actionKind: (typeof TEXT_KINDS)[number],
    prompt = "Name the lease.",
  ) => ({
    admission: admitFixtureModelDispatch({
      userId: ids.userA1,
      organizationId: ids.orgA,
      actionKind,
      modelTier: MANAGED_MODEL_TIER.standard,
    }),
    feature: "proof.member-action",
    workspaceId: null,
    reads: null,
    cacheScopeKey: null,
    system: "Answer from the text.",
    prompt,
    outputSchema: v.strictObject({ query: v.string() }),
    serviceTier: "standard" as const,
    fallback: { status: 502 as const, message: "The proof got no answer" },
  });

  for (const kind of TEXT_KINDS) {
    test(`${kind}: what is over the computer's limits is refused as too long, and no cloud model is asked`, async () => {
      withoutKey();
      await using computer = await readyComputer();
      const action = await open(computer.deps, kind);
      const refused = await action.generateObject(
        question(kind, "lease ".repeat(1_000_000)),
      );
      expect(refused.isErr() ? refused.error : null).toMatchObject({
        status: 413,
        code: AI_FAILURE_CODES.local_runner_turn_too_large,
      });
      // The handler answers the same refusal, not a failure of its own.
      const tooLarge = (safeDb: SafeDb): ProofDeps => {
        const base = computer.deps(safeDb);
        return {
          ...base,
          control: {
            ...base.control,
            startCompletionRun: async () =>
              await Promise.resolve(Result.ok({ type: "too_large" as const })),
          },
        };
      };
      expect(
        await rejectionOf(OWNED_KIND_DRIVERS[kind](tooLarge)),
      ).toMatchObject({
        code: AI_FAILURE_CODES.local_runner_turn_too_large,
      });
      expect(await computer.runs()).toEqual([]);
      expect(computer.cloud.dispatches).toBe(0);
    });
  }

  /** The member's reads in the matter, which they leave right after one of them. */
  const leavingAfter = (
    leave: () => Promise<void>,
    isLastRead: (value: unknown) => boolean,
  ) => {
    const { safeDb } = inMatter();
    return asTestRaw<SafeDb>(async (run: Parameters<SafeDb>[0]) => {
      const read = await safeDb(run);
      if (read.isOk() && isLastRead(read.value)) {
        await leave();
      }
      return read;
    });
  };

  test("templates.prefill: a member who left a document's matter after it was read sends none of it anywhere", async () => {
    withoutKey();
    await using computer = await readyComputer();
    await using matter = leavingMatter();
    const documents = v.pipe(
      v.array(v.object({ workspaceId: v.string(), text: v.string() })),
      v.minLength(1),
    );
    expect(
      await rejectionOf(
        drivePrefill(computer.deps, {
          ...inMatter(),
          safeDb: leavingAfter(matter.leave, (value) => v.is(documents, value)),
          getActiveWorkspaceIds: async () => [ids.wsA1],
          body: { entityIds: JSON.stringify([ids.entityA1]) },
        }),
      ),
    ).toMatchObject({ code: "not_found" });
    expect(await computer.runs()).toEqual([]);
    expect(computer.cloud.dispatches).toBe(0);
    expect(matter.hasLeft()).toBe(true);
  });

  test("entities.suggest-placements: a member who left the matter after its files were read sends none of it anywhere", async () => {
    withoutKey();
    await using computer = await readyComputer();
    await using matter = leavingMatter();
    let reads = 0;
    expect(
      await rejectionOf(
        drivePlacements(computer.deps, {
          safeDb: leavingAfter(matter.leave, () => {
            reads += 1;
            // The files, then their descriptions; the access is read after both.
            return reads === 2;
          }),
        }),
      ),
    ).toMatchObject({ code: "not_found" });
    expect(await computer.runs()).toEqual([]);
    expect(computer.cloud.dispatches).toBe(0);
    expect(matter.hasLeft()).toBe(true);
  });

  test("entities.suggest-placements: a file without a description is described on the computer first, though the organization needs its own key", async () => {
    withoutKey();
    await setPolicy("preferred");
    await forgetDescription();
    await testDb
      .delete(documentProcessingRuns)
      .where(eq(documentProcessingRuns.entityId, ids.entityA1));
    organization.status = ORG_AI_CONFIG_STATUS.ownKeyRequired;
    const runBell = createLocalRunBell();
    const bell = createComputerBell();
    const binding = await connectComputer();
    const computer = serveComputer(
      binding,
      [
        {
          type: "answer",
          text: OWNED_KIND_ANSWERS["documents.describe"]("A lease."),
        },
        {
          type: "answer",
          text: JSON.stringify({
            suggestions: [
              {
                entityId: ids.entityA1,
                folderPath: "",
                suggestedName: "lease.pdf",
                detectedDate: null,
                documentType: "contract",
              },
            ],
            deleteFolders: [],
            matter: null,
          }),
        },
      ],
      runBell,
      bell,
    );
    const { cloud, deps } = proofDeps(runBell, bell);
    // The description worker, without its queue.
    const worked: Promise<void>[] = [];
    const queue = spyOn(
      documentProcessingEnqueue,
      "enqueueDocumentDescriptionRun",
    ).mockImplementation(
      committedEnqueue("enqueueDocumentDescriptionRun", async (runId) => {
        worked.push(
          processDocumentDescriptionRun({
            database: asTestRaw<RootDatabase>(testDb),
            runId,
            executeDescription: async (options) =>
              await executeDescriptionRun({
                ...options,
                dependencies: descriptionDependencies(
                  deps,
                  new AbortController().signal,
                ),
              }),
          }),
        );
        await Promise.resolve();
      }),
    );
    try {
      const run = await afterStopping(
        computer,
        driveHandler({
          actionKind: "entities.suggest-placements",
          handler: createSuggestPlacements(deps),
          input: {
            ...inMatter(),
            body: {
              files: [{ entityId: ids.entityA1, originalName: "scan 2.pdf" }],
            },
          },
          read: (answered) => JSON.stringify(answered["coverage"]),
        }),
      );
      expect(JSON.parse(run.text)).toEqual([
        { entityId: ids.entityA1, basis: "description" },
      ]);
      expect(computer.received).toHaveLength(2);
      expect(cloud.dispatches).toBe(0);
    } finally {
      queue.mockRestore();
      organization.status = ORG_AI_CONFIG_STATUS.ok;
      await Promise.all(worked);
      await disconnect(binding.desktopId);
    }
  });

  for (const cloudAnswers of [false, true]) {
    test(`three descriptions at once leave the computer free for the answer they are for, ${cloudAnswers ? "with" : "without"} a cloud model`, async () => {
      withoutKey();
      testState.setConfig("USE_MOCK_AI", cloudAnswers);
      testState.setConfig("REQUIRE_PERSONAL_AI_KEY", !cloudAnswers);
      await forgetDescription();
      await using computer = await readyComputer();
      const stop = new AbortController();
      const descriptions = [0, 1, 2].map(
        async () => await describeFile(computer.deps, stop.signal),
      );
      // Two take the computer, which nothing serves; the third settles.
      const settled = await Promise.race(descriptions);
      expect(settled.isOk() ? settled.value : settled.error).toEqual({
        type: cloudAnswers ? "described" : "computer_busy",
      });
      expect(await computer.runs()).toHaveLength(2);

      const outcomes: string[] = [];
      const answer = new AbortController();
      const watched = (safeDb: SafeDb): ProofDeps => {
        const base = computer.deps(safeDb);
        return {
          ...base,
          control: {
            ...base.control,
            startCompletionRun: async (run) => {
              const started = await base.control.startCompletionRun(run);
              outcomes.push(started.isOk() ? started.value.type : "failed");
              answer.abort();
              return started;
            },
          },
        };
      };
      const action = await open(watched, "entities.suggest-placements");
      const asked = question("entities.suggest-placements");
      await action.generateObject({
        ...asked,
        admission: { ...asked.admission, signal: answer.signal },
      });
      expect(outcomes).toEqual(["assigned"]);
      stop.abort();
      await Promise.all(descriptions);
      await dropRuns(await computer.runs());
    });
  }

  test("documents.describe: a run that found the computer full gives its action back, and draws one when it runs", async () => {
    withoutKey();
    await setPolicy("preferred");
    organization.status = ORG_AI_CONFIG_STATUS.ownKeyRequired;
    const runBell = createLocalRunBell();
    const bell = createComputerBell();
    const binding = await connectComputer();
    const computer = serveComputer(
      binding,
      {
        type: "answer",
        text: OWNED_KIND_ANSWERS["documents.describe"]("A lease."),
      },
      runBell,
      bell,
    );
    const { cloud, deps } = proofDeps(runBell, bell);
    const actions = countedActions();
    // Every run passed its first look at the computer before any starts.
    const together = (count: number): ProofCompletionDeps => {
      const all = Promise.withResolvers<undefined>();
      let arrived = 0;
      return (safeDb) => {
        const base = deps(safeDb);
        return {
          ...base,
          control: {
            ...base.control,
            startCompletionRun: async (run) => {
              arrived += 1;
              if (arrived === count) {
                all.resolve(undefined);
              }
              await all.promise;
              return await base.control.startCompletionRun(run);
            },
          },
        };
      };
    };
    const describeAtOnce = async (count: number) => {
      await forgetDescription();
      const atOnce = together(count);
      const outcomes = await Promise.all(
        Array.from({ length: count }, async () =>
          (
            await describeFile(atOnce, undefined, {
              createAdmitter: actions.createAdmitter,
            })
          ).unwrap("The description run settles"),
        ),
      );
      return outcomes.map(({ type }) => type).toSorted();
    };
    try {
      expect(await describeAtOnce(4)).toEqual([
        "computer_busy",
        "computer_busy",
        "described",
        "described",
      ]);
      expect(actions.drawn()).toBe(4);
      expect(actions.counted()).toBe(2);
      // The two that waited are claimed again.
      expect(await describeAtOnce(2)).toEqual(["described", "described"]);
      expect(actions.counted()).toBe(4);
      expect(cloud.dispatches).toBe(0);
    } finally {
      organization.status = ORG_AI_CONFIG_STATUS.ok;
      await computer.stop();
      await disconnect(binding.desktopId);
    }
  });

  test("entities.suggest-placements: the computer is chosen before any description is asked for", async () => {
    testState.setConfig("USE_MOCK_AI", true);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
    await using computer = await readyComputer();
    const order: string[] = [];
    const watched = (safeDb: SafeDb): ProofDeps => {
      const base = computer.deps(safeDb);
      return {
        ...base,
        control: {
          ...base.control,
          readMemberRunners: async (options) => {
            order.push("computer");
            return await base.control.readMemberRunners(options);
          },
          startCompletionRun: async () => {
            order.push("start");
            return await Promise.resolve(
              Result.ok({ type: "completion_busy" as const }),
            );
          },
        },
      };
    };
    const { safeDb } = inMatter();
    await drivePlacements(watched, {
      safeDb: asTestRaw<SafeDb>(async (run: Parameters<SafeDb>[0]) => {
        order.push("read");
        return await safeDb(run);
      }),
    });
    // Chosen once, then the descriptions and the member's access are read.
    expect(
      order.slice(order.indexOf("computer") + 1, order.indexOf("start")),
    ).toEqual(["read", "read"]);
    expect(order.filter((step) => step === "computer")).toHaveLength(1);
  });

  test("templates.prefill: a spent budget refuses the cloud before any call, and never the member's computer", async () => {
    testState.setConfig("USE_MOCK_AI", true);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
    await using _budget = await spentBudget();
    const kind = "templates.prefill";
    const runBell = createLocalRunBell();
    const bell = createComputerBell();
    await setPolicy("off");
    const refused = proofDeps(runBell, bell);
    expect(
      await rejectionOf(OWNED_KIND_DRIVERS[kind](refused.deps)),
    ).toMatchObject({
      code: "usage_limit_exceeded",
    });
    expect(refused.cloud.dispatches).toBe(0);

    // Without a cloud model that would answer, only the computer can.
    withoutKey();
    await setPolicy("preferred");
    const binding = await connectComputer();
    const computer = serveComputer(
      binding,
      { type: "answer", text: OWNED_KIND_ANSWERS[kind]("Answered here") },
      runBell,
      bell,
    );
    const { cloud, deps } = proofDeps(runBell, bell);
    const run = await afterStopping(computer, OWNED_KIND_DRIVERS[kind](deps));
    expect(run.ranOn).toEqual({ target: "desktop", harness: "claude-code" });
    expect(cloud.dispatches).toBe(0);
    await disconnect(binding.desktopId);
  });

  test("the time a handler spends before the call comes out of the answer's, which ends before the load balancer does", async () => {
    testState.setConfig("USE_MOCK_AI", true);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
    // No computer takes it, so the cloud has all the time that is left.
    await setPolicy("off");
    const { cloud, deps } = proofDeps(
      createLocalRunBell(),
      createComputerBell(),
    );
    let now = 0;
    const deadlines: (number | undefined)[] = [];
    const timed = (safeDb: SafeDb): ProofDeps => {
      const base = deps(safeDb);
      return {
        ...base,
        now: () => now,
        generateObject: async (options) => {
          deadlines.push(options.deadlineMs);
          return await base.generateObject(options);
        },
      };
    };
    const action = await open(timed, "templates.prefill");
    now = 20_000;
    const answered = await action.generateObject(question("templates.prefill"));
    expect(answered.isOk()).toBe(true);
    expect(deadlines).toEqual([REQUEST_ANSWER_MS - 20_000]);
    now = REQUEST_ANSWER_MS;
    const late = await action.generateObject(question("templates.prefill"));
    expect(late.isErr() ? late.error : null).toMatchObject({
      code: AI_FAILURE_CODES.deadline_exceeded,
    });
    expect(cloud.dispatches).toBe(1);
    await setPolicy("preferred");
  });
});

describe("where a stored result ran lives as long as the result", () => {
  test("a record outlives its window while its chat exists, and is swept once the chat is gone", async () => {
    const { threadId } = await seedChatThread();
    await transactionScopedDb(testDb)(
      async (tx) =>
        await recordAIExecution(tx, {
          organizationId: ids.orgA,
          subject: { type: "chat_thread", id: threadId, workspaceId: null },
          record: {
            target: "cloud",
            actionKind: "chat.thread-recap",
            model: "fixture-model",
            fallbackReason: "desktop_not_connected",
          },
        }),
    );
    // Written long before the window, so only the subject keeps it.
    await testDb
      .update(aiExecutionRecords)
      .set({
        createdAt: new Date(
          clock.now() - AI_EXECUTION_RECORD_RETENTION_MS - DAY_MS,
        ),
      })
      .where(eq(aiExecutionRecords.subjectId, threadId));
    const prune = async () =>
      await pruneAIExecutionRecords(
        asTestRaw<Parameters<typeof pruneAIExecutionRecords>[0]>(testDb),
        { now: new Date(clock.now()), limit: 100 },
      );

    expect(await prune()).toBe(0);
    expect(await storedRanOn(threadId, "chat.thread-recap")).toEqual({
      target: "cloud",
    });

    await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
    const [unlinked] = await testDb
      .select({ chatThreadId: aiExecutionRecords.chatThreadId })
      .from(aiExecutionRecords)
      .where(eq(aiExecutionRecords.subjectId, threadId));
    expect(unlinked).toEqual({ chatThreadId: null });
    expect(await prune()).toBe(1);
    expect(await storedRanOn(threadId, "chat.thread-recap")).toBeNull();
  });

  test("a record a newer one replaced is swept after its window; the newest, and another kind's, stay", async () => {
    const { threadId } = await seedChatThread();
    const record = (actionKind: (typeof OWNED_COMPLETION_KINDS)[number]) =>
      ({
        target: "cloud",
        actionKind,
        model: "fixture-model",
        fallbackReason: "desktop_not_connected",
      }) as const;
    const write = async (actionKind: (typeof OWNED_COMPLETION_KINDS)[number]) =>
      await transactionScopedDb(testDb)(
        async (tx) =>
          await recordAIExecution(tx, {
            organizationId: ids.orgA,
            subject: { type: "chat_thread", id: threadId, workspaceId: null },
            record: record(actionKind),
          }),
      );
    // Written in turn, each before the window: only the subject's newest
    // record of a kind still describes its stored result.
    const backdateNewest = async (days: number) => {
      const [newest] = await testDb
        .select({ id: aiExecutionRecords.id })
        .from(aiExecutionRecords)
        .where(eq(aiExecutionRecords.subjectId, threadId))
        .orderBy(desc(aiExecutionRecords.createdAt))
        .limit(1);
      if (newest === undefined) {
        throw new Error(`no record of ${threadId} to backdate`);
      }
      await testDb
        .update(aiExecutionRecords)
        .set({
          createdAt: new Date(
            clock.now() - AI_EXECUTION_RECORD_RETENTION_MS - days * DAY_MS,
          ),
        })
        .where(eq(aiExecutionRecords.id, newest.id));
    };
    await write("chat.generate-thread-title");
    await backdateNewest(4);
    await write("chat.thread-recap");
    await backdateNewest(3);
    await write("chat.thread-recap");
    await backdateNewest(2);
    const prune = async () =>
      await pruneAIExecutionRecords(
        asTestRaw<Parameters<typeof pruneAIExecutionRecords>[0]>(testDb),
        { now: new Date(clock.now()), limit: 100 },
      );

    expect(await prune()).toBe(1);
    expect(await prune()).toBe(0);
    const kept = await testDb
      .select({ actionKind: aiExecutionRecords.actionKind })
      .from(aiExecutionRecords)
      .where(eq(aiExecutionRecords.subjectId, threadId));
    expect(kept.map(({ actionKind }) => actionKind).toSorted()).toEqual([
      "chat.generate-thread-title",
      "chat.thread-recap",
    ]);
  });

  test("a stored recap without its record answers from the cache, not a new run", async () => {
    await setPolicy("preferred");
    const { threadId, messages } = await seedChatThread();
    const lastMessage = messages[1];
    await testDb
      .update(chatThreads)
      .set({
        recapText: "You agreed to sign the lease on 5 May.",
        recapMessageId: toSafeId<"chatMessage">(lastMessage.id),
        recapPromptVersion: RECAP_PROMPT_VERSION,
      })
      .where(eq(chatThreads.id, threadId));
    const runBell = createLocalRunBell();
    const binding = await connectComputer();
    const bell = createComputerBell();
    const computer = serveComputer(
      binding,
      { type: "answer", text: "never asked" },
      runBell,
      bell,
    );
    const { cloud, deps } = proofDeps(runBell, bell);
    const answered = await afterStopping(
      computer,
      driveHandler({
        actionKind: "chat.thread-recap",
        handler: createGetThreadRecap(deps),
        input: { params: { threadId }, query: {} },
        read: (response) => response["recap"],
      }),
    );

    expect(answered).toEqual({
      text: "You agreed to sign the lease on 5 May.",
      ranOn: UNRECORDED_RAN_ON,
    });
    expect(computer.received).toHaveLength(0);
    expect(cloud.dispatches).toBe(0);
    await disconnect(binding.desktopId);
  });
});

describe("one request that asks the model several times keeps one place", () => {
  const ask = async (deps: ProofDeps, session: CompletionSession) =>
    await generateCustomerText(
      {
        userId: ids.userA1,
        dataClass: "customer",
        admission: admitFixtureModelDispatch({
          userId: ids.userA1,
          organizationId: ids.orgA,
          actionKind: "chat.table-chart",
          modelTier: MANAGED_MODEL_TIER.standard,
        }),
        task: "short-text",
        serviceTier: "standard",
        orgAIConfig: null,
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
        storedChat: null,
        managedAIResidency: "eu",
        organizationId: ids.orgA,
        tenantWorkspaceIds: [],
        caching: { enabled: false, reason: "org-disabled" },
        finishPolicy: "require-complete",
        prompt: "Name the chart.",
      },
      { ...deps, session },
    );

  test("calls keep the computer until it stops, then the cloud answers the rest, never a second computer", async () => {
    await setPolicy("preferred");
    const runBell = createLocalRunBell();
    const first = await connectComputer();
    const bell = createComputerBell();
    const computer = serveComputer(
      first,
      [
        { type: "answer", text: "Bar chart." },
        { type: "finish", outcome: "limit_reached" },
      ],
      runBell,
      bell,
    );
    const { cloud, deps } = proofDeps(runBell, bell);
    const session = createCompletionSession();
    const answers = [];
    let second: Awaited<ReturnType<typeof connectComputer>> | null = null;
    for (let call = 0; call < 3; call += 1) {
      // db-await-in-loop: the calls of one request run in turn
      answers.push(await ask(deps(memberSafeDb()), session));
      if (call === 0) {
        // A second computer comes online mid-request; the request keeps
        // the one it chose and then the cloud.
        second = await connectComputer();
      }
    }
    await computer.stop();

    expect(computer.received).toHaveLength(2);
    expect(answers.map(({ text }) => text)).toEqual([
      "Bar chart.",
      "Cloud narrative.",
      "Cloud narrative.",
    ]);
    expect(cloud.dispatches).toBe(2);
    expect(session.ranOn()).toEqual({
      target: "mixed",
      places: [
        { target: "desktop", harness: "claude-code" },
        { target: "cloud" },
      ],
      calls: { desktop: 1, cloud: 2 },
    });
    expect(
      session
        .executions()
        .map((execution) =>
          execution.target === "cloud" ? execution.fallbackReason : "desktop",
        ),
    ).toEqual(["desktop", "harness_limited", "harness_limited"]);
    expect(second === null ? [] : await runsOn(second.desktopId)).toEqual([]);
    await disconnect(first.desktopId);
    if (second !== null) {
      await disconnect(second.desktopId);
    }
  });

  test("every call on the computer answers as the computer; an organization that keeps actions off answers as the cloud", async () => {
    await setPolicy("preferred");
    const runBell = createLocalRunBell();
    const binding = await connectComputer();
    const bell = createComputerBell();
    const computer = serveComputer(
      binding,
      { type: "answer", text: "Bar chart." },
      runBell,
      bell,
    );
    const { deps } = proofDeps(runBell, bell);
    const onComputer = createCompletionSession();
    await ask(deps(memberSafeDb()), onComputer);
    await ask(deps(memberSafeDb()), onComputer);
    await setPolicy("off");
    const inCloud = createCompletionSession();
    await ask(deps(memberSafeDb()), inCloud);
    await ask(deps(memberSafeDb()), inCloud);
    await computer.stop();

    expect(onComputer.ranOn()).toEqual({
      target: "desktop",
      harness: "claude-code",
    });
    expect(inCloud.ranOn()).toEqual({ target: "cloud" });
    expect(computer.received).toHaveLength(2);
    await setPolicy("preferred");
    await disconnect(binding.desktopId);
  });
});
