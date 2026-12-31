import { panic, Result, TaggedError } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type {
  DocxFolioJustificationBlock,
  JustificationBlock,
  JustificationContent,
} from "@/api/db/schema";
import type { BoundingBox, FieldContent } from "@/api/db/schema-validators";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import type { BBoxItem } from "@/api/lib/bbox/ai-prompts";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import type { WorkflowIntegrationError } from "@/api/lib/errors/tagged-errors";
import { recordText } from "@/api/lib/fields/record-text";
import {
  type CitationPdf,
  openCitationPdf,
} from "@/api/lib/files/darkline-page-editor";
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { readS3BytesBounded } from "@/api/lib/s3";
import type { uncountedUsage } from "@/api/lib/usage/usage-attribution";

export type GenerateBBoxesProps = {
  abortSignal: AbortSignal;
  /** Bound on the page's model call; it fails as a named deadline. */
  deadlineMs: number;
  justificationId: SafeId<"justification">;
  usageMetering: ReturnType<typeof uncountedUsage>;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  orgAIConfig?: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  promptCachingEnabled: boolean;
  workspaceId: SafeId<"workspace">;
  data: {
    prompt: string;
    fieldContent: string;
    justificationText: string;
    pdf: CitationPdf;
    pageNumber: number;
  };
};

// Wraps the BoundingBox payload in a `Result` so AI provider failures
// (Anthropic 429/500, Gemini quota, etc.) can be surfaced as typed
// errors at the handler boundary instead of throwing through the
// safe-handler stack as `Panic`.
export type GenerateBBoxesResult = Result<
  BoundingBox[],
  WorkflowIntegrationError
>;

class JustificationTextError extends TaggedError("JustificationTextError")<{
  message: string;
}> {}

// Narrows a `JustificationBlock` to `DocxFolioJustificationBlock`. A
// missing `kind` (legacy rows from before the discriminator landed)
// means pdf-bates by definition, so this guard returns false for
// undefined too — and the caller continues processing the block.
const isDocxFolioBlock = (
  block: JustificationBlock,
): block is DocxFolioJustificationBlock =>
  "kind" in block && block.kind === "docx-folio";

export const extractJustificationContent = (
  justification: JustificationContent,
) => {
  const pageNumbers = new Set<number>();
  const textParts: string[] = [];

  for (const block of justification.blocks) {
    // bbox generation only applies to PDF citations. DOCX blocks
    // ship folio block IDs and are rendered by the editor, not the
    // PDF preview — skip them here.
    //
    // Backward-compat: rows persisted before the discriminator
    // landed have no `kind` field (the old `JustificationContent`
    // shape was `{ fileFieldId, statements }`). Treat a missing
    // `kind` as `pdf-bates` so historical PDF justifications still
    // produce bounding boxes.
    if (isDocxFolioBlock(block)) {
      continue;
    }
    // Playbook verdict rationales carry no document citations or page numbers,
    // and a cited decision passage is anchored in the public reader rather than
    // on a page of an uploaded file, so neither produces bounding boxes.
    if (
      block.kind === "playbook-verdict" ||
      block.kind === "decision-passage"
    ) {
      continue;
    }
    for (const statement of block.statements) {
      const text = statement.text.trim();
      if (text.length > 0) {
        textParts.push(text);
      }

      for (const citation of statement.citations) {
        // Pre-discriminator citations are always pdf-bates shape;
        // narrowing to PdfBates above guarantees `pageNumber`.
        pageNumbers.add(citation.pageNumber);
      }
    }
  }

  const justificationText = textParts.join(" ");

  if (!justificationText) {
    return Result.err(
      new JustificationTextError({
        message: "Justification doesn't contain any text",
      }),
    );
  }

  return Result.ok({
    justificationText,
    pageNumbers: [...pageNumbers],
  });
};

const GEMINI_B_BOX_SCALE = 1000;

type Page = {
  pageNumber: number;
  width: number;
  height: number;
};

export const parseGeminiBBoxes = (
  bBoxes: BBoxItem[],
  { pageNumber, width, height }: Page,
): BoundingBox[] => {
  const boundingBoxHashes = new Set<string>();
  const boundingBoxes: BoundingBox[] = [];

  for (const bBox of bBoxes) {
    const hash = `${pageNumber}-${bBox.yMin}-${bBox.xMin}-${bBox.yMax}-${bBox.xMax}`;

    // gemini sometimes returns duplicate bounding boxes
    if (boundingBoxHashes.has(hash)) {
      continue;
    }

    boundingBoxHashes.add(hash);

    boundingBoxes.push({
      pageNumber,
      yMin: Math.round((bBox.yMin / GEMINI_B_BOX_SCALE) * height),
      xMin: Math.round((bBox.xMin / GEMINI_B_BOX_SCALE) * width),
      yMax: Math.round((bBox.yMax / GEMINI_B_BOX_SCALE) * height),
      xMax: Math.round((bBox.xMax / GEMINI_B_BOX_SCALE) * width),
    });
  }

  return boundingBoxes;
};

const getFieldContentAsString = (content?: FieldContent) => {
  if (!content) {
    return null;
  }

  switch (content.type) {
    case "text":
    case "single-select":
      return content.value;
    case "multi-select":
      return content.value.join(",");
    case "date":
      return content.value;
    case "int":
      return content.currency
        ? `${content.value} ${content.currency}`
        : String(content.value);
    case "money":
      return `${content.amountCents} ${content.currency}`;
    case "person":
      return content.name;
    case "record":
      return recordText(content.state);
    case "error":
    case "pending":
    case "unsupported":
    case "file":
    case "clip":
      return null;
    default:
      content satisfies never;
      return panic(`Unhandled content: ${String(content)}`);
  }
};

class JustificationDataError extends TaggedError("JustificationDataError")<{
  justificationId: SafeId<"justification">;
  message: string;
}> {}

export const prepareJustificationData = async (
  organizationId: SafeId<"organization">,
  workspaceId: SafeId<"workspace">,
  justificationId: SafeId<"justification">,
  scopedDb: ScopedDb,
) =>
  await Result.gen(async function* () {
    const data = await scopedDb((tx) =>
      tx.query.justifications.findFirst({
        where: { id: { eq: justificationId } },
        columns: { content: true },
        with: {
          field: {
            columns: { content: true },
            with: {
              property: { columns: { tool: true } },
              entityVersion: {
                columns: {},
                with: {
                  fields: {
                    columns: { content: true },
                  },
                },
              },
            },
          },
        },
      }),
    );

    const fieldContent = getFieldContentAsString(data?.field?.content);
    const tool = data?.field?.property?.tool;
    const content = data?.content;

    if (!fieldContent || !content || tool?.type !== "ai-model" || !data.field) {
      return Result.err(
        new JustificationDataError({
          justificationId,
          message:
            "Justification is missing field content, content, an " +
            "ai-model tool, or its field",
        }),
      );
    }

    const { justificationText, pageNumbers } =
      yield* extractJustificationContent(content);

    const fileFieldContent = data.field.entityVersion?.fields.find(
      (f) => f.content.type === "file",
    )?.content;

    if (fileFieldContent?.type !== "file") {
      return Result.err(
        new JustificationDataError({
          justificationId,
          message: "Entity version has no file field content",
        }),
      );
    }

    const pdfFileId = fileFieldContent.pdfFileId ?? fileFieldContent.id;

    if (
      !fileFieldContent.pdfFileId &&
      fileFieldContent.mimeType !== PDF_MIME_TYPE
    ) {
      return Result.err(
        new JustificationDataError({
          justificationId,
          message: "File is not a PDF and has no derived PDF",
        }),
      );
    }

    const fileKey = createFileKey({
      organizationId,
      workspaceId,
      fileId: pdfFileId,
      mimeType: PDF_MIME_TYPE,
    });

    const fileBytes = await readS3BytesBounded({
      key: fileKey,
      maxBytes: FILE_SIZE_LIMIT_BYTES.document,
    });
    const pdf = await openCitationPdf(fileBytes);

    return Result.ok({
      prompt: tool.prompt,
      fieldContent,
      justificationText,
      pageNumbers,
      pdf,
    });
  });
