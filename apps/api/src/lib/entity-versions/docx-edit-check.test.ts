import { Result } from "better-result";
import { expect, spyOn, test } from "bun:test";

import { checkScannedDocx } from "@/api/lib/entity-versions/docx-edit-check";
import {
  DOCUMENT_PARSER_LIMIT_MESSAGE,
  DocumentParserLimitError,
} from "@/api/lib/file-scan/docx-parser-errors";
import { getDocxLightWorkerHost } from "@/api/lib/file-scan/docx-parser-host";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";

const file = testDocxFile(new Uint8Array(8));

const outOf = (reason: "memory" | "timeout") =>
  Result.err(
    new DocumentParserLimitError({
      message: DOCUMENT_PARSER_LIMIT_MESSAGE,
      reason,
      op: "editCheck",
    }),
  );

test("only a new worker decides that a document needs too much memory", async () => {
  const execute = spyOn(getDocxLightWorkerHost(), "execute");
  try {
    execute
      .mockResolvedValueOnce(outOf("memory"))
      .mockResolvedValueOnce(Result.ok({ editable: true }));
    expect(await checkScannedDocx(file, "interactive")).toEqual(
      Result.ok(true),
    );

    execute
      .mockResolvedValueOnce(outOf("memory"))
      .mockResolvedValueOnce(outOf("memory"));
    expect(await checkScannedDocx(file, "interactive")).toMatchObject({
      error: { reason: "memory" },
    });

    // A check that ran out of time is not asked twice in one request.
    execute.mockResolvedValueOnce(outOf("timeout"));
    expect(await checkScannedDocx(file, "interactive")).toMatchObject({
      error: { reason: "timeout" },
    });
    expect(execute).toHaveBeenCalledTimes(5);
  } finally {
    execute.mockRestore();
  }
});
