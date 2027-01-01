import { describe, expect, test } from "bun:test";

import {
  API_VALIDATION_ERROR_CODE,
  normalizeApiError,
  parseApiValidationIssues,
} from "./error";

describe("normalizeApiError", () => {
  test("keeps invoice refusal identities out of diagnostic details", () => {
    const code = "invoice_report_import_unsupported";
    const message = "XML unavailable";
    expect(
      normalizeApiError({
        status: 409,
        value: {
          code,
          message,
          existingInvoice: {
            invoiceId: "019ccc01-1111-7ee1-8555-123456789011",
            workspaceId: "019ccc01-1111-7ee1-8555-123456789021",
          },
          blockedInvoiceNumbers: ["001"],
          blockedInvoiceDocuments: [
            {
              invoiceId: "019ccc01-1111-7ee1-8555-123456789011",
              workspaceId: "019ccc01-1111-7ee1-8555-123456789021",
              documentType: "invoice",
              sellerName: "Alfa s.r.o.",
              number: "001",
            },
          ],
        },
      }),
    ).toEqual({ code, rawMessage: message, status: 409 });
  });

  test("keeps an empty response status-only", () => {
    expect(normalizeApiError({ status: 502, value: null })).toEqual({
      status: 502,
    });
    expect(normalizeApiError({ status: 502, value: undefined })).toEqual({
      status: 502,
    });
  });

  test("preserves a string response as the raw message", () => {
    expect(normalizeApiError({ status: 400, value: "Bad request" })).toEqual({
      rawMessage: "Bad request",
      status: 400,
    });
  });

  test("classifies and serializes validation responses", () => {
    expect(
      normalizeApiError({
        status: 422,
        value: {
          on: "body",
          summary: "Invalid request",
          type: "validation",
        },
      }),
    ).toEqual({
      code: API_VALIDATION_ERROR_CODE,
      rawMessage:
        '{"on":"body","summary":"Invalid request","type":"validation"}',
      status: 422,
    });
  });

  test("separates object codes, messages, and structured details", () => {
    expect(
      normalizeApiError({
        status: 402,
        value: {
          code: "usage_limit_exceeded",
          message: "Usage limit exceeded",
          reason: "no_entitlement",
        },
      }),
    ).toEqual({
      code: "usage_limit_exceeded",
      details: { reason: "no_entitlement" },
      rawMessage: "Usage limit exceeded",
      status: 402,
    });
  });
});

describe("parseApiValidationIssues", () => {
  test("keeps well-formed issues and their length bound", () => {
    expect(
      parseApiValidationIssues({
        issues: [
          { field: "name", constraint: "maxLength", limit: 256 },
          { field: "items.0.title", constraint: "required" },
        ],
      }),
    ).toEqual([
      { field: "name", constraint: "maxLength", limit: 256 },
      { field: "items.0.title", constraint: "required" },
    ]);
  });

  test("drops malformed entries and reads missing details as none", () => {
    expect(
      parseApiValidationIssues({
        issues: [
          { field: "name", constraint: "unknown-kind" },
          { constraint: "required" },
          "name",
          null,
        ],
      }),
    ).toEqual([]);
    expect(parseApiValidationIssues(undefined)).toEqual([]);
    expect(parseApiValidationIssues({ issues: "name" })).toEqual([]);
  });
});
