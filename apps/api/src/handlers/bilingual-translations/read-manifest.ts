import { Result } from "better-result";

import { docxParserRefusalHandlerError } from "@/api/lib/errors/handler-error-resolution";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readScannedBilingualDocx } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import type { RequestBudget } from "@/api/lib/load/request-budget";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const BILINGUAL_MANIFEST_FAILURE_SINK = failureSink({
  event: "bilingual_translations.manifest_read_failed",
  expected: [],
});

type ReadBilingualManifestOptions = {
  readonly file: ScannedFile;
  readonly budget: RequestBudget;
  readonly source: string;
};

/**
 * Reads a bilingual DOCX manifest under the request's shared time budget,
 * surfacing parser refusals (busy / too large) and budget exhaustion cleanly.
 * Returns `Result.err(null)` when the document itself could not be read.
 */
export const readBilingualManifestForHandler = async ({
  file,
  budget,
  source,
}: ReadBilingualManifestOptions): Promise<
  Result<
    Awaited<ReturnType<typeof readScannedBilingualDocx>>,
    HandlerError | null
  >
> => {
  const remaining = budget.remaining();
  if (Result.isError(remaining)) {
    return Result.err(remaining.error);
  }
  const manifest = await Result.tryPromise({
    try: async () =>
      await readScannedBilingualDocx(
        file,
        "interactive",
        budget.signal,
        performance.now() + remaining.value,
      ),
    catch: (cause) => cause,
  });
  if (Result.isOk(manifest)) {
    return Result.ok(manifest.value);
  }
  const refusal = docxParserRefusalHandlerError(manifest.error);
  if (refusal !== null) {
    return Result.err(refusal);
  }
  const left = budget.remaining();
  if (Result.isError(left)) {
    return Result.err(left.error);
  }
  observeFailure(manifest.error, {
    sink: BILINGUAL_MANIFEST_FAILURE_SINK,
    ctx: { feature: source },
  });
  return Result.err(null);
};
