import { Result } from "better-result";

import { generateBBoxData } from "@/api/lib/bbox/ai-generate-b-boxes";
import { parseGeminiBBoxes } from "@/api/lib/bbox/generate-b-boxes-shared";
import type {
  GenerateBBoxesProps,
  GenerateBBoxesResult,
} from "@/api/lib/bbox/generate-b-boxes-shared";
import { WorkflowIntegrationError } from "@/api/lib/errors/tagged-errors";
import { ModelPdf } from "@/api/lib/files/visible-pdf";

export const generateBBoxes = async ({
  abortSignal,
  deadlineMs,
  usageMetering,
  admission,
  justificationId,
  organizationId,
  orgAIConfig,
  managedAIResidency,
  promptCachingEnabled,
  workspaceId,
  data: { prompt, fieldContent, justificationText, pdf, pageNumber },
}: GenerateBBoxesProps): Promise<GenerateBBoxesResult> => {
  const page = pdf.extractPage(pageNumber);
  const { width, height } = page;
  const modelPdf = await ModelPdf.read(page.pdfData, { signal: abortSignal });
  if (modelPdf.isErr()) {
    return Result.err(
      new WorkflowIntegrationError({
        message: "Failed to prepare a PDF page for locating a quote",
        cause: modelPdf.error,
      }),
    );
  }

  const dataResult = await generateBBoxData({
    pdfData: modelPdf.value,
    prompt,
    fieldContent,
    justificationText,
    abortSignal,
    deadlineMs,
    justificationId,
    organizationId,
    usageMetering,
    admission,
    orgAIConfig: orgAIConfig ?? null,
    managedAIResidency,
    promptCachingEnabled,
    pageNumber,
    workspaceId,
  });

  if (Result.isError(dataResult)) {
    return Result.err(dataResult.error);
  }

  return Result.ok(
    parseGeminiBBoxes(dataResult.value, {
      pageNumber,
      width,
      height,
    }),
  );
};
