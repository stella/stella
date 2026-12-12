import { Result } from "better-result";
import {
  expect,
  mock,
  onTestFinished,
  setDefaultTimeout,
  test,
} from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { resetWorkAdmissionForTesting } from "@/api/lib/load/work-admission";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import { handleReadFileDeliveryText } from "@/api/mcp/file-delivery-text-tool";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// timeout: each admitted read launches the isolated parser process.
setDefaultTimeout(30_000);

test("read_file_delivery_text answers a load refusal as retryable and reads the same call later", async () => {
  onTestFinished(() => resetWorkAdmissionForTesting());
  const bytes = await minimalDocx("<w:p><w:r><w:t>Terms</w:t></w:r></w:p>");
  const readFile = mock(async () => {
    await Promise.resolve();
    return Result.ok({
      bytes: Uint8Array.from(bytes).buffer,
      contentType: DOCX_MIME_TYPE,
      fileName: sanitizeFilenamePreservingExtension("agreement.docx"),
    });
  });
  const call = {
    args: {
      download_url: "https://files.example.test/delivery/agreement",
      text_cursor: 0,
    },
    context: asTestRaw<AuthorizedMcpRequestContext>({
      organizationId: "fixture-organization",
      userId: "fixture-user",
      accessibleWorkspaceIdSet: new Set(),
    }),
  };

  resetWorkAdmissionForTesting({
    readRssBytes: () => Number.MAX_SAFE_INTEGER,
  });
  expect(await handleReadFileDeliveryText(call, readFile)).toMatchObject({
    status: "error",
    error: {
      code: "action_concurrency_busy",
      retryable: true,
      hint: "Wait for active work to finish, then retry this call.",
      retryAfterMs: expect.any(Number),
    },
  });

  resetWorkAdmissionForTesting({ readRssBytes: () => 0 });
  expect(await handleReadFileDeliveryText(call, readFile)).toMatchObject({
    status: "success",
    data: { text: { status: "available", content: "Terms", nextCursor: null } },
  });
  expect(readFile).toHaveBeenCalledTimes(2);
});
