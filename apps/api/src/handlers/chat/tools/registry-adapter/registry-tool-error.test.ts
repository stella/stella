import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  ACTION_ADMISSION_CODES,
  ACTION_ADMISSION_REFUSALS,
  isActionAdmissionCode,
} from "@stll/api-contract/action-admission";

import { PLAYBOOK_RUN_FAILURE_CODE } from "@/api/lib/document-review/playbook-run-refusal";
import { projectMcpRefusal } from "@/api/mcp/error-codes";
import type { InternalToolError } from "@/api/mcp/tool-types";
import { structuredErrorResult } from "@/api/mcp/tool-utils";

import {
  classifyRegistryErrorKind,
  toRegistryChatToolError,
} from "./registry-tool-error";

describe("registry tool error projection", () => {
  test("keeps public read timeouts recoverable through chat", () => {
    const error = {
      type: "structured",
      code: "public_read_timeout",
      message: "The public read exceeded its statement budget.",
      hint: "Narrow the request and retry.",
      retryable: true,
    } as const satisfies InternalToolError;

    const projected = toRegistryChatToolError(error);

    expect(projected.kind).toBe("transient");
    expect(JSON.parse(projected.message)).toEqual({
      error: {
        code: error.code,
        message: error.message,
        hint: error.hint,
        retryable: true,
      },
    });
  });

  test("preserves admission recovery fields when projecting to chat", () => {
    for (const [code, metadata] of Object.entries(ACTION_ADMISSION_REFUSALS)) {
      if (!isActionAdmissionCode(code)) {
        panic("Unknown action admission code");
      }
      const error = {
        type: "structured",
        code,
        message: metadata.message,
        hint: metadata.hint,
        retryable: metadata.retryable,
        ...(code === ACTION_ADMISSION_CODES.concurrencyBusy
          ? { retryAfterMs: 1250 }
          : {}),
        contactUrl: "https://example.test/contact",
      } as const satisfies InternalToolError;
      const projected = toRegistryChatToolError(error);
      let expectedKind: typeof projected.kind = "unavailable";
      if (code === ACTION_ADMISSION_CODES.periodExhausted) {
        expectedKind = "limit";
      }
      if (code === ACTION_ADMISSION_CODES.configurationIncomplete) {
        expectedKind = "server-defect";
      }
      if (metadata.retryable) {
        expectedKind = "transient";
      }
      expect(projected.kind).toBe(expectedKind);
      expect(JSON.parse(projected.message)).toEqual({
        error: {
          code,
          message: metadata.message,
          hint: metadata.hint,
          retryable: metadata.retryable,
          ...(code === ACTION_ADMISSION_CODES.concurrencyBusy
            ? { retryAfterMs: 1250 }
            : {}),
          contactUrl: error.contactUrl,
        },
      });
    }
  });
  test("preserves playbook issue codes and recovery fields through chat", () => {
    for (const code of Object.values(PLAYBOOK_RUN_FAILURE_CODE)) {
      const details = projectMcpRefusal({
        status: 400,
        code,
        message: "The playbook cannot run.",
        hint: "Correct the matter configuration before running it.",
        retryable: false,
      });
      const projected = toRegistryChatToolError(
        structuredErrorResult(details).error,
      );
      expect(projected.kind).toBe("invalid-input");
      expect(details.code).toBe("validation_error");
      expect(details.issues).toEqual([
        { path: "", code, message: details.message, reason: "not_admitted" },
      ]);
      expect(JSON.parse(projected.message)).toEqual({ error: details });
    }
  });

  test("keeps oversized read results recoverable through a smaller request", () => {
    const error = {
      type: "structured",
      code: "result_too_large",
      message: "The result is too large.",
      hint: "Request a smaller page.",
    } as const satisfies InternalToolError;

    expect(toRegistryChatToolError(error)).toMatchObject({
      kind: "invalid-input",
      message: JSON.stringify({
        error: {
          code: error.code,
          message: error.message,
          hint: error.hint,
        },
      }),
    });
  });

  test("preserves every structured recovery field at the chat boundary", () => {
    const error = {
      type: "structured",
      code: "validation_error",
      message: "The cursor is invalid.",
      hint: "Pass the cursor verbatim or omit it to restart pagination.",
      issues: [
        {
          path: "cursor",
          message: "Invalid cursor",
          reason: "malformed_cursor",
        },
      ],
      retryable: false,
      requestId: "request_123",
    } as const satisfies InternalToolError;

    const projected = toRegistryChatToolError(error);

    expect(projected.kind).toBe("invalid-input");
    expect(JSON.parse(projected.message)).toEqual({
      error: {
        code: "validation_error",
        message: "The cursor is invalid.",
        hint: "Pass the cursor verbatim or omit it to restart pagination.",
        issues: [
          {
            path: "cursor",
            message: "Invalid cursor",
            reason: "malformed_cursor",
          },
        ],
        retryable: false,
        requestId: "request_123",
      },
    });
  });

  test("a conflict is the model's to correct unless the same call can succeed later", () => {
    const kindOf = (retryable: boolean | undefined) =>
      classifyRegistryErrorKind(
        structuredErrorResult({
          code: "conflict",
          message: "The content is not ready.",
          retryable,
        }).error,
      );
    expect(kindOf(true)).toBe("transient");
    expect(kindOf(false)).toBe("invalid-input");
    expect(kindOf(undefined)).toBe("invalid-input");
  });

  test("keeps legacy text errors plain and conservatively correctable", () => {
    const error = {
      type: "text",
      message: "Use a supported argument combination.",
    } as const satisfies InternalToolError;

    expect(classifyRegistryErrorKind(error)).toBe("invalid-input");
    expect(toRegistryChatToolError(error)).toMatchObject({
      kind: "invalid-input",
      message: "Use a supported argument combination.",
    });
  });
});
