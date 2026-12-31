import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { readFailureBrand } from "@stll/errors";

import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import { fetchAndPrepareReviewFiles } from "@/api/lib/document-review/prepare-review-files";
import type { ReviewFile } from "@/api/lib/document-review/prepare-review-files";
import { requestAbortRefusal } from "@/api/lib/errors/request-abort";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";

const FILE_ID = "00000000-0000-4000-8000-000000000001";

const file: ReviewFile = {
  fileFieldId: toSafeId<"field">("field_file"),
  fileId: FILE_ID,
  mimeType: DOCX_MIME_TYPE,
  sha256Hex: "a".repeat(64),
  encrypted: false,
  pdfFileId: null,
  workspaceId: toSafeId<"workspace">("workspace_test"),
};

/** What a handler makes of a failed preparation. */
const failureOf = async (signal: AbortSignal): Promise<HandlerError> => {
  try {
    await fetchAndPrepareReviewFiles(
      [file],
      toSafeId<"organization">("org_test"),
      signal,
    );
  } catch (error) {
    return new HandlerError({
      status: 500,
      message: "Internal server error",
      cause: error,
    });
  }
  return expect.unreachable("The preparation was not cancelled");
};

// The handler boundary answers and records a cancelled request as the caller
// having left only while the failure still carries the request's own reason.
describe("a request cancelled while its documents are read", () => {
  let store: FakeS3;

  beforeEach(() => {
    store = startFakeS3();
    store.put(
      envBase.S3_BUCKET,
      `org_test/workspace_test/${FILE_ID}.docx`,
      new Uint8Array([1]),
      DOCX_MIME_TYPE,
    );
  });

  afterEach(() => {
    store.stop();
  });

  const expectCallerLeft = (signal: AbortSignal, failure: HandlerError) => {
    const refusal = requestAbortRefusal(signal, failure);
    expect(refusal).toMatchObject({ code: "request_aborted", status: 400 });
    expect(readFailureBrand(refusal)).toMatchObject({
      reason: "client_disconnected",
    });
  };

  test("before the read starts", async () => {
    const signal = AbortSignal.abort();
    expectCallerLeft(signal, await failureOf(signal));
  });

  test("while the read is in flight", async () => {
    const caller = new AbortController();
    const held = store.holdNext({ method: "GET", keyIncludes: FILE_ID });
    const failing = failureOf(caller.signal);
    await held.reached;
    caller.abort();
    const failure = await failing;
    held.release();
    expectCallerLeft(caller.signal, failure);
  });
});
