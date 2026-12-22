import { Result } from "better-result";

import { generateBBoxData } from "@/api/lib/bbox/ai-generate-b-boxes";
import { parseGeminiBBoxes } from "@/api/lib/bbox/generate-b-boxes-shared";
import type {
  GenerateBBoxesProps,
  GenerateBBoxesResult,
} from "@/api/lib/bbox/generate-b-boxes-shared";

export const generateBBoxes = async ({
  abortSignal,
  deadlineMs,
  admission,
  justificationId,
  organizationId,
  orgAIConfig,
  managedAIResidency,
  promptCachingEnabled,
  workspaceId,
  data: { prompt, fieldContent, justificationText, pdf, pageNumber },
}: GenerateBBoxesProps): Promise<GenerateBBoxesResult> => {
  const { pdfData, width, height } = pdf.extractPage(pageNumber);

  const dataResult = await generateBBoxData({
    pdfData,
    prompt,
    fieldContent,
    justificationText,
    abortSignal,
    deadlineMs,
    justificationId,
    organizationId,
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
