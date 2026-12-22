import { Result } from "better-result";
import { sleep } from "bun";

import { parseGeminiBBoxes } from "@/api/lib/bbox/generate-b-boxes-shared";
import type {
  GenerateBBoxesProps,
  GenerateBBoxesResult,
} from "@/api/lib/bbox/generate-b-boxes-shared";

export const generateBBoxesMock = async ({
  data: { pdf, pageNumber },
}: GenerateBBoxesProps): Promise<GenerateBBoxesResult> => {
  await sleep(3000);

  const page = pdf.extractPage(pageNumber);

  return Result.ok(
    parseGeminiBBoxes([{ yMin: 100, xMin: 100, yMax: 300, xMax: 900 }], {
      pageNumber,
      width: page.width,
      height: page.height,
    }),
  );
};
