import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import {
  collectReviewCitations,
  extractAskContents,
  keepNavigableReviewCitations,
} from "@/api/lib/document-review/review-extract";
import type {
  ExtractAskContentsArgs,
  ReviewAsk,
} from "@/api/lib/document-review/review-extract";
import { DOCX_TEXT_INSTRUCTION } from "@/api/lib/docx-text-instruction";
import { WorkflowIntegrationError } from "@/api/lib/errors/tagged-errors";
import { brandDerivedPropertyId } from "@/api/lib/safe-id-boundaries";
import { generateWorkflowData } from "@/api/lib/workflow/ai-generate-batch";
import type { WorkflowDataOutput } from "@/api/lib/workflow/ai-generate-batch";
import type { PreparedInputFile } from "@/api/lib/workflow/generate-batch";
import type { ResolvedFile } from "@/api/lib/workflow/generate-batch-shared";
import type {
  AIJustificationOutput,
  JustificationFilenames,
} from "@/api/lib/workflow/parse-justifications";
import { normalizeJustification } from "@/api/lib/workflow/parse-justifications";
import { createScriptedTextAdapter } from "@/api/tests/helpers/chat-round-trip";
import { testUsageMetering } from "@/api/tests/helpers/model-analytics";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { createTestModelPdf } from "@/api/tests/helpers/model-pdf";

const modelPdf = await createTestModelPdf();

const field = (id: string): SafeId<"field"> => toSafeId<"field">(id);

const PARAGRAPH_HASH = "a".repeat(32);
const preparedFiles: PreparedInputFile[] = [
  {
    kind: "docx",
    fileFieldId: field("f-docx"),
    fileId: "docx-file",
    blocks: [],
    paragraphHashes: new Map([["AAAA0001", PARAGRAPH_HASH]]),
    simplifiedName: "brief",
  },
];

describe("review extraction citations", () => {
  test("keeps trusted PDF locators and verified DOCX anchors with ownership", () => {
    const filenames: JustificationFilenames = [
      {
        kind: "pdf-bates",
        original: "Contract.pdf",
        simplified: "contract",
        fileFieldId: field("f-pdf"),
      },
      {
        kind: "docx-folio",
        original: "Brief.docx",
        simplified: "brief",
        fileFieldId: field("f-docx"),
        blocksById: new Map([["AAAA0001", "The verified paragraph."]]),
      },
    ];
    const justification: AIJustificationOutput = [
      {
        file: "contract",
        statements: [{ text: "payment", citations: ["contract-7"] }],
      },
      {
        file: "brief",
        statements: [
          {
            text: "breach",
            citations: ["AAAA0001", "unverified prose quote"],
          },
        ],
      },
    ];

    const normalized = normalizeJustification({ justification, filenames });
    const parsed = normalized.unwrap();
    expect(parsed).not.toBeNull();
    if (parsed === null) {
      throw new Error("expected a normalized justification");
    }

    expect(collectReviewCitations(parsed.content, preparedFiles)).toEqual([
      {
        kind: "pdf-bates",
        fileFieldId: field("f-pdf"),
        bates: "contract-7",
        pageNumber: 7,
        statement: "payment",
      },
      {
        kind: "docx-folio",
        fileFieldId: field("f-docx"),
        blockId: "AAAA0001",
        text: "The verified paragraph.",
        blockContentHash: PARAGRAPH_HASH,
        statement: "breach",
      },
    ]);
  });

  test("keeps statement associations while omitting unverified hints", () => {
    expect(
      collectReviewCitations(
        {
          version: 1,
          blocks: [
            {
              kind: "docx-folio",
              fileFieldId: field("f-docx"),
              statements: [
                {
                  text: "claim one",
                  citations: [
                    {
                      citationStatus: "verified",
                      blockId: "AAAA0001",
                      text: "Paragraph",
                    },
                    {
                      citationStatus: "verified",
                      blockId: "AAAA0001",
                      text: "Paragraph",
                    },
                    {
                      citationStatus: "unverified",
                      text: "model hint",
                    },
                  ],
                },
                {
                  text: "claim two",
                  citations: [
                    {
                      citationStatus: "verified",
                      blockId: "AAAA0001",
                      text: "Paragraph",
                    },
                  ],
                },
              ],
            },
          ],
        },
        preparedFiles,
      ),
    ).toEqual([
      {
        kind: "docx-folio",
        fileFieldId: field("f-docx"),
        blockId: "AAAA0001",
        text: "Paragraph",
        blockContentHash: PARAGRAPH_HASH,
        statement: "claim one",
      },
      {
        kind: "docx-folio",
        fileFieldId: field("f-docx"),
        blockId: "AAAA0001",
        text: "Paragraph",
        blockContentHash: PARAGRAPH_HASH,
        statement: "claim two",
      },
    ]);
  });

  test("rejects PDF locators beyond the prepared file page count", () => {
    expect(
      keepNavigableReviewCitations(
        [
          {
            kind: "pdf-bates",
            fileFieldId: field("f-pdf"),
            bates: "F0-0002",
            pageNumber: 2,
            statement: "inside",
          },
          {
            kind: "pdf-bates",
            fileFieldId: field("f-pdf"),
            bates: "F0-9999",
            pageNumber: 9999,
            statement: "outside",
          },
        ],
        [
          {
            kind: "pdf",
            fileFieldId: field("f-pdf"),
            fileId: "pdf-file",
            content: modelPdf,
            mimeType: "application/pdf",
            pageCount: 2,
            simplifiedName: "F0",
          },
        ],
      ),
    ).toEqual([
      {
        kind: "pdf-bates",
        fileFieldId: field("f-pdf"),
        bates: "F0-0002",
        pageNumber: 2,
        statement: "inside",
      },
    ]);
  });
});

describe("review extraction outcomes", () => {
  const ORGANIZATION_ID = toSafeId<"organization">(
    "11111111-1111-4111-8111-111111111111",
  );
  const SOURCE_ID = "55555555-5555-4555-8555-000000000001";
  const ask: ReviewAsk = {
    sourceId: SOURCE_ID,
    question: "What is the notice period?",
    content: { version: 1, type: "text" },
    answerShape: "value",
  };
  const docx: ResolvedFile = {
    fileFieldId: field("field_docx"),
    fileId: "file-docx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    sha256Hex: "a".repeat(64),
    encrypted: false,
    pdfFileId: null,
  };
  const preparedDocx: PreparedInputFile = {
    kind: "docx",
    fileFieldId: docx.fileFieldId,
    fileId: docx.fileId,
    simplifiedName: "F0",
    paragraphHashes: new Map(),
    blocks: [
      {
        kind: "paragraph",
        statedNumbering: { kind: "inherit" },
        id: "paragraph-1",
        text: "Thirty days' written notice.",
      },
    ],
  };

  const extractWith = async (
    resolvedFiles: ResolvedFile[],
    generate: NonNullable<ExtractAskContentsArgs["generateWorkflowData"]>,
    abortSignal: AbortSignal = new AbortController().signal,
  ) =>
    await extractAskContents({
      usageMetering: testUsageMetering(),
      asks: [ask],
      resolvedFiles,
      abortSignal,
      organizationId: ORGANIZATION_ID,
      admission: testModelAdmission(ORGANIZATION_ID),
      workspaceId: toSafeId<"workspace">(
        "22222222-2222-4222-8222-222222222222",
      ),
      entityVersionId: toSafeId<"entityVersion">(
        "33333333-3333-4333-8333-333333333333",
      ),
      orgAIConfig: null,
      managedAIResidency: "eu",
      promptCachingEnabled: false,
      serviceTier: "standard",
      fetchAndPrepareFiles: async (_files, _organization, _matter, signal) => {
        signal?.throwIfAborted();
        return await Promise.resolve([preparedDocx]);
      },
      generateWorkflowData: generate,
    });

  const extract = async (
    resolvedFiles: ResolvedFile[],
    output: WorkflowDataOutput,
    abortSignal?: AbortSignal,
  ) =>
    await extractWith(
      resolvedFiles,
      async ({ properties }) =>
        await Promise.resolve(
          Result.ok({
            output,
            refusedPropertyIds: new Set(),
            properties,
            fit: { type: "whole", files: [preparedDocx] },
          }),
        ),
      abortSignal,
    );

  // Derived from the ask, exactly as extraction names it in the request.
  const propertyId = brandDerivedPropertyId(SOURCE_ID);

  test("the model is told what DOCX text holds and is promised no review marks", async () => {
    const sentRequests: unknown[] = [];
    const data = {
      [propertyId]: { answer: "Thirty days", justification: [] },
    };
    const scripted = createScriptedTextAdapter([
      { type: "text", text: JSON.stringify(data), finishReason: "stop" },
    ]);
    const extraction = Result.unwrap(
      await extractWith(
        [docx],
        async (args) =>
          await generateWorkflowData({
            ...args,
            decisionModel: null,
            resolveTextModel: async () =>
              await Promise.resolve({
                adapter: {
                  ...scripted,
                  async *chatStream(request) {
                    sentRequests.push(request);
                    yield* scripted.chatStream(request);
                  },
                  structuredOutput: async ({ chatOptions }) => {
                    sentRequests.push(chatOptions);
                    return await Promise.resolve({
                      data,
                      rawText: JSON.stringify(data),
                    });
                  },
                },
                keySource: "byok",
                modelId: "test-model",
                provider: "anthropic",
                modelOptions: {},
              }),
          }),
      ),
    );
    expect(extraction.outcomeBySourceId.get(SOURCE_ID)?.type).toBe("answered");
    const sent = JSON.stringify(sentRequests);
    expect(sent).toContain("Thirty days' written notice.");
    expect(sent).toContain(JSON.stringify(DOCX_TEXT_INSTRUCTION).slice(1, -1));
    expect(sent).not.toContain("<review-");
  });

  test("a value the model answered is kept with its outcome", async () => {
    const result = Result.unwrap(
      await extract([docx], {
        [propertyId]: { answer: "Thirty days", justification: [] },
      }),
    );

    expect(result.outcomeBySourceId.get(SOURCE_ID)).toEqual({
      type: "answered",
      content: { version: 1, type: "text", value: "Thirty days" },
      citations: [],
    });
  });

  test("a null answer is a stated absence, not a failure", async () => {
    const result = Result.unwrap(
      await extract([docx], {
        [propertyId]: { answer: null, justification: [] },
      }),
    );

    expect(result.outcomeBySourceId.get(SOURCE_ID)).toEqual({
      type: "not-stated",
    });
  });

  test("an answer the request never returned fails extraction rather than reading as absent", async () => {
    const result = await extract([docx], {});

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(WorkflowIntegrationError.is(result.error)).toBe(true);
    }
  });

  test("a cancelled review stops while its files are prepared", async () => {
    const result = await extract(
      [docx],
      { [propertyId]: { answer: null, justification: [] } },
      AbortSignal.abort(),
    );

    expect(result.isErr() && result.error.message).toBe(
      "Failed to prepare review input files",
    );
  });

  test("asks with no file the model can read fail extraction rather than reading as absent", async () => {
    const result = await extract([{ ...docx, encrypted: true }], {});

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(WorkflowIntegrationError.is(result.error)).toBe(true);
    }
  });
});
