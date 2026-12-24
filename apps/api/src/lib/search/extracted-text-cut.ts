import { LIMITS } from "@/api/lib/limits";

type ExtractedTextLength = {
  charCount: number;
  maxChars?: number;
};

/**
 * Extraction cuts a text at `maxChars`, so a stored text of that length goes on
 * in its file.
 */
export const isExtractedTextCut = ({
  charCount,
  maxChars = LIMITS.extractedContentMaxChars,
}: ExtractedTextLength): boolean => charCount >= maxChars;
