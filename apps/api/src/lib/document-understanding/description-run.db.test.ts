import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, like } from "drizzle-orm";

import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";

import {
  documentProcessingRuns,
  documentTypes,
  documentUnderstandingRecords,
  extractedContent,
  fields,
} from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import { loadOrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import { readCloudSide } from "@/api/lib/ai-execution/action-place";
import { createSafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { MAX_OPEN_COMPLETIONS_PER_MEMBER } from "@/api/lib/desktop-runner/store";
import { DOCUMENT_OCR_PROCESSOR_VERSION } from "@/api/lib/document-processing-contract";
import { DOCUMENT_DESCRIPTION_LIMITS } from "@/api/lib/document-understanding/description-layer";
import {
  type DescriptionRunDependencies,
  executeDescriptionRun,
} from "@/api/lib/document-understanding/description-run";
import {
  composeDocumentStructure,
  docxReading,
} from "@/api/lib/document-understanding/layers";
import {
  readDocumentDescriptions,
  readDocumentUnderstandingRecords,
} from "@/api/lib/document-understanding/read-record";
import { recordDocumentDescription } from "@/api/lib/document-understanding/record-description";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import { ActionAdmissionError } from "@/api/lib/rate-limit/action-admission";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const SHA = "a".repeat(64);
const TEXT =
  "# Lease agreement\n\nThe landlord lets the office floor to the tenant.\n\n## Rent\n\nThe rent is paid monthly.";
/** Where the member's computer answered; it must land in the stored layer. */
const RUNNER_NONCE = "runner-run-0f3c";

const rootDb = () => asTestRaw<RootDatabase>(testDb);

/** The file of `entityA1`, as processing left it: text and structure. */
const seedProcessedFile = async ({
  entityId,
  entityVersionId,
  fieldId,
  fileId,
  organizationId,
  workspaceId,
  text,
}: {
  entityId: TestIds["entityA1"];
  entityVersionId: TestIds["entityVersionA1"];
  fieldId: TestIds["fileFieldA1"];
  fileId: string;
  organizationId: TestIds["orgA"];
  workspaceId: TestIds["wsA1"];
  text: string;
}) => {
  await testDb
    .delete(extractedContent)
    .where(eq(extractedContent.entityId, entityId));
  const sealed = await encryptContent(organizationId, text);
  await testDb.insert(extractedContent).values({
    charCount: text.length,
    ciphertext: sealed.ciphertext,
    entityId,
    iv: sealed.iv,
    language: "en",
    organizationId,
    sourceEntityVersionId: entityVersionId,
    sourceFieldId: fieldId,
    sourceFileId: fileId,
    sourceSha256Hex: SHA,
    workspaceId,
  });
  await recordDocumentStructure(rootDb(), {
    source: "native",
    structure: composeDocumentStructure({
      format: "application/pdf",
      maxChars: 10_000,
      reading: docxReading([
        { id: "b1", kind: "heading", text: "Lease agreement", headingLevel: 1 },
        { id: "b2", kind: "heading", text: "Rent", headingLevel: 2 },
      ]),
      text,
      textIsMarkdown: true,
    }),
    target: {
      entityId,
      entityVersionId,
      fieldId,
      organizationId,
      sourceFileId: fileId,
      sourceSha256Hex: SHA,
      workspaceId,
    },
  });
};

const runOf = (tenant: "A" | "B") =>
  tenant === "A"
    ? {
        entityId: ids.entityA1,
        entityVersionId: ids.entityVersionA1,
        fieldId: ids.fileFieldA1,
        organizationId: ids.orgA,
        requestedBy: ids.userA1,
        sourceFileId: ids.fileObjectA1,
        sourceSha256Hex: SHA,
        workspaceId: ids.wsA1,
      }
    : {
        entityId: ids.entityB1,
        entityVersionId: ids.entityVersionB1,
        fieldId: ids.fileFieldB1,
        organizationId: ids.orgB,
        requestedBy: ids.userB1,
        sourceFileId: ids.fileObjectB1,
        sourceSha256Hex: SHA,
        workspaceId: ids.wsB1,
      };

const sourceOf = (run: ReturnType<typeof runOf>, fileName: string) => ({
  content: {
    version: 1 as const,
    type: "file" as const,
    id: run.sourceFileId,
    fileName,
    mimeType: "application/pdf",
    sizeBytes: 1024,
    encrypted: false,
    sha256Hex: SHA,
    pdfFileId: null,
  },
  currentVersionId: run.entityVersionId,
  entityReadOnly: false,
  fieldEntityVersionId: run.entityVersionId,
  versionDeletedAt: null,
});

type DescribeOptions = Parameters<DescriptionRunDependencies["describe"]>[0];

/** The owner's answer from the member's computer, recording what it was asked. */
const desktopAnswer = () => {
  const asked: DescribeOptions[] = [];
  const answer: DescriptionRunDependencies["describe"] = async (options) => {
    asked.push(options);
    return await Promise.resolve({
      object: {
        summary: "A lease of an office floor with monthly rent.",
        sections: [
          { locator: "Lease agreement", line: "Who lets what to whom." },
          { locator: "Rent", line: "How and when the rent is paid." },
        ],
        documentTypeKey: "lease",
      },
      execution: {
        target: "desktop",
        actionKind: "documents.describe",
        harness: "claude-code",
        model: "sonnet",
        desktopId: "desk-1",
        runId: RUNNER_NONCE,
      },
    });
  };
  return { asked, describe: answer };
};

const admittedAs =
  (
    organizationId: TestIds["orgA"],
    userId: TestIds["userA1"],
  ): DescriptionRunDependencies["createAdmitter"] =>
  () =>
  async (run) =>
    Result.ok(
      await run({
        signal: new AbortController().signal,
        admission: admitFixtureModelDispatch({
          userId,
          organizationId,
          actionKind: "documents.describe",
          modelTier: MANAGED_MODEL_TIER.standard,
        }),
      }),
    );

/** The real place decision, over what the cloud and the computers say. */
const placeOf = ({
  cloud = readCloudSide,
  openCompletions = 0,
}: {
  cloud?: typeof readCloudSide;
  openCompletions?: number;
} = {}) => {
  const reads = { computers: 0 };
  const placeDeps: DescriptionRunDependencies["placeDeps"] = () => ({
    control: {
      readMemberRunners: async () => {
        reads.computers += 1;
        return await Promise.resolve(
          Result.ok([
            {
              desktopId: "desk-1",
              appVersion: "1.0.0",
              connected: true,
              lastSeenAt: new Date(0),
              harnesses: [
                {
                  id: "claude-code" as const,
                  state: "ready" as const,
                  version: "1.0.0",
                  capabilities: ["completion" as const],
                  approvalModes: [],
                  models: [
                    { id: "sonnet", label: "Sonnet", reasoningEfforts: [] },
                  ],
                },
              ],
              linkedFolders: [],
              approvedFolderIds: [],
            },
          ]),
        );
      },
      countOpenCompletionRuns: async () =>
        await Promise.resolve(Result.ok(openCompletions)),
    },
    readAccess: async () => await Promise.resolve("allowed"),
    readCloud: cloud,
    readSeat: async () => await Promise.resolve(Result.ok(undefined)),
  });
  return { placeDeps, reads };
};

/** An organization's settings without a key, at `status`. */
const settingsAt =
  (
    orgAIConfigStatus: Exclude<OrgAIConfigStatus, "unreadable">,
  ): DescriptionRunDependencies["loadAISettings"] =>
  async () =>
    await Promise.resolve({
      orgAIConfig: null,
      orgAIConfigStatus,
      managedAIResidency: "eu",
      desktopAIActions: "preferred",
      lawSuggestions: "off",
      promptCachingEnabled: false,
    });

const neverAdmitted: DescriptionRunDependencies["createAdmitter"] =
  () => async () =>
    await Promise.reject(new Error("a run nothing can take draws no action"));

const dependenciesWith = (
  overrides: Partial<DescriptionRunDependencies>,
): DescriptionRunDependencies => ({
  createAdmitter: admittedAs(ids.orgA, ids.userA1),
  describe: desktopAnswer().describe,
  loadAISettings: loadOrgSettingsForAuth,
  placeDeps: placeOf({ cloud: () => ({ type: "usable" }) }).placeDeps,
  recordDescription: recordDocumentDescription,
  rlsDatabase: applicationRoleDatabase(testDb),
  ...overrides,
});

const describeAs = async (
  tenant: "A" | "B",
  overrides: Partial<DescriptionRunDependencies> = {},
) => {
  const run = runOf(tenant);
  return (
    await executeDescriptionRun({
      database: rootDb(),
      dependencies: dependenciesWith(overrides),
      run,
      source: sourceOf(run, "lease.pdf"),
    })
  ).unwrap("The description run settles");
};

const storedDescription = async (tenant: "A" | "B") => {
  const run = runOf(tenant);
  const [record] = await readDocumentUnderstandingRecords({
    entityVersionId: run.entityVersionId,
    tx: rootDb(),
    workspaceId: run.workspaceId,
  });
  return record?.description;
};

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  await testDb.insert(documentTypes).values({
    id: createSafeId<"documentType">(),
    organizationId: ids.orgA,
    key: "lease",
    label: "Lease",
  });
  // The other organization holds a file with the very same bytes.
  const [fieldB] = await testDb
    .select({ content: fields.content })
    .from(fields)
    .where(eq(fields.id, ids.fileFieldB1));
  if (fieldB?.content.type === "file") {
    await testDb
      .update(fields)
      .set({ content: { ...fieldB.content, sha256Hex: SHA } })
      .where(eq(fields.id, ids.fileFieldB1));
  }
}, 60_000);

beforeEach(async () => {
  await testDb
    .delete(documentUnderstandingRecords)
    .where(eq(documentUnderstandingRecords.fieldId, ids.fileFieldA1));
  await testDb
    .delete(documentUnderstandingRecords)
    .where(eq(documentUnderstandingRecords.fieldId, ids.fileFieldB1));
  await seedProcessedFile({
    ...runOf("A"),
    fileId: ids.fileObjectA1,
    text: TEXT,
  });
  await seedProcessedFile({
    ...runOf("B"),
    fileId: ids.fileObjectB1,
    text: TEXT,
  });
});

afterAll(releaseTestDb);

describe("a description run", () => {
  test("describes the file as the member and stores where it ran", async () => {
    const answer = desktopAnswer();
    expect(await describeAs("A", { describe: answer.describe })).toEqual({
      type: "described",
    });

    // Asked once, as the member who asked, with the text and the outline.
    expect(answer.asked).toHaveLength(1);
    const [asked] = answer.asked;
    expect(asked?.admission.userId).toBe(ids.userA1);
    expect(asked?.admission.actionKind).toBe("documents.describe");
    expect(asked?.prompt).toContain("The rent is paid monthly.");
    expect(asked?.prompt).toContain("# Lease agreement");
    expect(asked?.prompt).toContain("- lease: Lease");
    // The file's text reaches the model fenced as data.
    expect(asked?.prompt).toContain(
      `${UNTRUSTED_CONTENT_OPEN}\n${TEXT}\n${UNTRUSTED_CONTENT_CLOSE}`,
    );
    expect(asked?.system).toContain(UNTRUSTED_CONTENT_OPEN);

    const description = await storedDescription("A");
    expect(description).toMatchObject({
      state: "ready",
      content: {
        summary: "A lease of an office floor with monthly rent.",
        documentType: { key: "lease", label: "Lease" },
        input: { textChars: TEXT.length, readChars: TEXT.length },
        execution: { target: "desktop", runId: RUNNER_NONCE },
      },
    });

    // Encrypted at rest like every layer.
    const [raw] = await testDb
      .select({
        ciphertext: documentUnderstandingRecords.descriptionCiphertext,
      })
      .from(documentUnderstandingRecords)
      .where(eq(documentUnderstandingRecords.fieldId, ids.fileFieldA1));
    expect(raw?.ciphertext?.includes(Buffer.from("monthly rent"))).toBe(false);
  });

  test("waits for the file's OCR instead of describing it as unread", async () => {
    // A scanned PDF: its native reading found no text and OCR is queued.
    await seedProcessedFile({
      ...runOf("A"),
      fileId: ids.fileObjectA1,
      text: "",
    });
    const ocrRunId = createSafeId<"documentProcessingRun">();
    await testDb.insert(documentProcessingRuns).values({
      ...runOf("A"),
      id: ocrRunId,
      kind: "ocr",
      processorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
      requestedBy: null,
      requestSource: "upload",
    });
    try {
      const answer = desktopAnswer();
      expect(await describeAs("A", { describe: answer.describe })).toEqual({
        type: "text_pending",
      });
      expect(await storedDescription("A")).toEqual({ state: "missing" });

      // OCR ended and found no text either: the file is described as
      // unread, with no model call.
      await testDb
        .update(documentProcessingRuns)
        .set({
          finishedAt: new Date("2026-12-01T10:00:00Z"),
          status: "succeeded",
        })
        .where(eq(documentProcessingRuns.id, ocrRunId));
      expect(await describeAs("A", { describe: answer.describe })).toEqual({
        type: "described",
      });
      expect(await storedDescription("A")).toMatchObject({
        state: "ready",
        content: { summary: "", input: { readChars: 0 } },
      });
      expect(answer.asked).toHaveLength(0);
    } finally {
      await testDb
        .delete(documentProcessingRuns)
        .where(eq(documentProcessingRuns.id, ocrRunId));
    }
  });

  test("does not ask again once the record holds the current description", async () => {
    await describeAs("A");
    const again = desktopAnswer();
    expect(await describeAs("A", { describe: again.describe })).toEqual({
      type: "current",
    });
    expect(again.asked).toHaveLength(0);
  });

  test("records what the stated budget cut from a long text", async () => {
    const long = `# Schedule\n\n${"Clause text. ".repeat(DOCUMENT_DESCRIPTION_LIMITS.inputTextChars / 10)}`;
    await seedProcessedFile({
      ...runOf("A"),
      fileId: ids.fileObjectA1,
      text: long,
    });
    const answer = desktopAnswer();
    await describeAs("A", { describe: answer.describe });
    expect((await storedDescription("A"))?.state).toBe("ready");
    const description = await storedDescription("A");
    expect(
      description?.state === "ready" ? description.content.input : null,
    ).toEqual({
      textChars: long.length,
      readChars: DOCUMENT_DESCRIPTION_LIMITS.inputTextChars,
      textTruncated: true,
      headingsOmitted: 0,
      documentTypes: "listed",
    });
  });

  test("records that the types were not offered when the organization has too many", async () => {
    const extra = Array.from(
      { length: DOCUMENT_DESCRIPTION_LIMITS.documentTypes },
      (_, index) => ({
        id: createSafeId<"documentType">(),
        organizationId: ids.orgA,
        key: `extra-${String(index)}`,
        label: `Extra ${String(index)}`,
      }),
    );
    await testDb.insert(documentTypes).values(extra);
    try {
      // The model names a real type; with the list cut it must not stick.
      const answer = desktopAnswer();
      expect(await describeAs("A", { describe: answer.describe })).toEqual({
        type: "described",
      });
      expect(answer.asked[0]?.prompt).toContain("Document types: not listed");
      expect(answer.asked[0]?.prompt).not.toContain("- lease: Lease");
      const description = await storedDescription("A");
      expect(
        description?.state === "ready"
          ? {
              documentType: description.content.documentType,
              offered: description.content.input.documentTypes,
            }
          : "missing",
      ).toEqual({ documentType: null, offered: "too_many" });
    } finally {
      await testDb
        .delete(documentTypes)
        .where(like(documentTypes.key, "extra-%"));
    }
  });

  test("waits for the period to reset when the allowance is exhausted", async () => {
    const resetAtMs = Date.UTC(2099, 0, 1);
    const answer = desktopAnswer();
    const outcome = await describeAs("A", {
      describe: answer.describe,
      createAdmitter: () => async () =>
        await Promise.resolve(
          Result.err(
            new ActionAdmissionError({
              message: "Period exhausted",
              reason: "period_exhausted",
              retryAtMs: resetAtMs,
            }),
          ),
        ),
    });
    expect(outcome).toEqual({
      type: "period_exhausted",
      until: new Date(resetAtMs),
    });
    expect(answer.asked).toHaveLength(0);
    expect((await storedDescription("A"))?.state).toBe("missing");
  });

  test("needs the member who asked to read the file still", async () => {
    const answer = desktopAnswer();
    // A member of the other organization cannot have this file described.
    expect(
      (
        await executeDescriptionRun({
          database: rootDb(),
          dependencies: dependenciesWith({
            describe: answer.describe,
          }),
          run: { ...runOf("A"), requestedBy: ids.userB1 },
          source: sourceOf(runOf("A"), "lease.pdf"),
        })
      ).unwrap("The description run settles"),
    ).toEqual({ type: "no_actor" });
    expect(answer.asked).toHaveLength(0);
  });

  test("describes a prefetched file with no acting member, metered as a matter member", async () => {
    const answer = desktopAnswer();
    const run = { ...runOf("A"), requestedBy: null };
    expect(
      (
        await executeDescriptionRun({
          database: rootDb(),
          dependencies: dependenciesWith({ describe: answer.describe }),
          run,
          source: sourceOf(runOf("A"), "lease.pdf"),
        })
      ).unwrap("The description run settles"),
    ).toEqual({ type: "described" });
    const [asked] = answer.asked;
    // The owner sees no acting member, so it answers from the cloud.
    expect(asked?.admission.userId).toBeNull();
    // The matter's member it is metered as, as the deadline scout picks one.
    expect(asked?.userId).toBe(ids.userA1);
  });

  test("makes no model call when the organization's AI settings refuse it", async () => {
    const answer = desktopAnswer();
    expect(
      await describeAs("A", {
        describe: answer.describe,
        createAdmitter: neverAdmitted,
        loadAISettings: settingsAt(
          ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
        ),
        placeDeps: placeOf().placeDeps,
      }),
    ).toEqual({ type: "ai_unavailable" });
    expect(answer.asked).toHaveLength(0);
  });

  test("runs on the member's computer when the organization needs its own key", async () => {
    const answer = desktopAnswer();
    expect(
      await describeAs("A", {
        describe: answer.describe,
        loadAISettings: settingsAt(ORG_AI_CONFIG_STATUS.ownKeyRequired),
        placeDeps: placeOf().placeDeps,
      }),
    ).toEqual({ type: "described" });
    // The owner decides again with the organization's real status.
    expect(answer.asked[0]?.orgAIConfigStatus).toBe(
      ORG_AI_CONFIG_STATUS.ownKeyRequired,
    );
    expect(answer.asked[0]?.admission.userId).toBe(ids.userA1);
  });

  test("a prefetched file waits for nobody's computer when the organization needs its own key", async () => {
    const answer = desktopAnswer();
    const { placeDeps, reads } = placeOf();
    expect(
      (
        await executeDescriptionRun({
          database: rootDb(),
          dependencies: dependenciesWith({
            describe: answer.describe,
            createAdmitter: neverAdmitted,
            loadAISettings: settingsAt(ORG_AI_CONFIG_STATUS.ownKeyRequired),
            placeDeps,
          }),
          run: { ...runOf("A"), requestedBy: null },
          source: sourceOf(runOf("A"), "lease.pdf"),
        })
      ).unwrap("The description run settles"),
    ).toEqual({ type: "ai_unavailable" });
    expect(reads.computers).toBe(0);
    expect(answer.asked).toHaveLength(0);
  });

  test("waits for a place on a full computer before it draws an action", async () => {
    const answer = desktopAnswer();
    expect(
      await describeAs("A", {
        describe: answer.describe,
        createAdmitter: neverAdmitted,
        loadAISettings: settingsAt(ORG_AI_CONFIG_STATUS.ownKeyRequired),
        placeDeps: placeOf({
          openCompletions: MAX_OPEN_COMPLETIONS_PER_MEMBER - 1,
        }).placeDeps,
      }),
    ).toEqual({ type: "computer_busy" });
    expect(answer.asked).toHaveLength(0);
  });

  test("never reuses another organization's description of the same bytes", async () => {
    await describeAs("A");
    expect((await storedDescription("A"))?.state).toBe("ready");
    expect((await storedDescription("B"))?.state).toBe("missing");
    const read = await readDocumentDescriptions({
      entityVersionIds: [ids.entityVersionA1, ids.entityVersionB1],
      tx: rootDb(),
      workspaceId: ids.wsB1,
    });
    expect(
      read.map((record) => [record.entityVersionId, record.description.state]),
    ).toEqual([[ids.entityVersionB1, "missing"]]);
    // Its own run describes it under its own key, with no type of the other.
    const answer = desktopAnswer();
    expect(
      await describeAs("B", {
        describe: answer.describe,
        createAdmitter: admittedAs(ids.orgB, ids.userB1),
      }),
    ).toEqual({ type: "described" });
    expect(answer.asked[0]?.prompt).toContain("Document types: none");
    const description = await storedDescription("B");
    expect(
      description?.state === "ready"
        ? description.content.documentType
        : "missing",
    ).toBeNull();
    const rows = await testDb
      .select({ organizationId: documentUnderstandingRecords.organizationId })
      .from(documentUnderstandingRecords)
      .where(
        and(
          eq(documentUnderstandingRecords.sourceSha256Hex, SHA),
          eq(documentUnderstandingRecords.descriptionVersion, 1),
        ),
      );
    expect(rows.map((row) => row.organizationId).toSorted()).toEqual(
      [ids.orgA, ids.orgB].toSorted(),
    );
  });
});
