import { describe, expect, test } from "bun:test";

import {
  requiresHandoffStepUpForAuthPath,
  requiresHandoffStepUpForMetadata,
  requiresHandoffStepUpForRequest,
} from "@/api/lib/auth/handoff-step-up-policy";
import type { HandoffAccessMetadata } from "@/api/lib/auth/handoff-step-up-policy";

const THREAD = "/v1/chat/threads/thread-1";

describe("which requests need a recent sign-in", () => {
  test.each([
    // Changing who may read a thread, but not reading that or leaving it.
    ["POST", `${THREAD}/shares`, true],
    ["PATCH", `${THREAD}/shares/user-1`, true],
    ["DELETE", `${THREAD}/shares/user-1`, true],
    ["DELETE", `${THREAD}/shares/me`, false],
    ["DELETE", `${THREAD}/shares/me/other`, true],
    ["PATCH", `${THREAD}/shares/me`, true],
    ["GET", `${THREAD}/shares`, false],
    ["HEAD", `${THREAD}/shares`, false],
    ["OPTIONS", `${THREAD}/shares`, false],
    ["POST", `${THREAD}/shares-summary`, false],
    // Taking data out, wherever "export" is a word of the path.
    ["GET", "/v1/exports", true],
    ["GET", "/v1/exports/export-1", true],
    ["POST", "/v1/data-exports", true],
    ["POST", "/v1/organizations/audit-export", true],
    ["POST", "/v1/contacts/selection/export", true],
    ["GET", "/v1/exporters", false],
    ["GET", "/v1/reexport", false],
    ["GET", "/v1/entities/zip", true],
    ["GET", "/v1/entities/zip/part-1", true],
    ["GET", "/v1/entities/zipped", false],
    ["GET", "/v1/invoices/invoice-1/pdf", true],
    ["GET", "/v1/invoices/invoice-1/pdf-status", false],
    ["GET", "/v1/invoices/pdf", false],
    ["GET", "/v1/style-sets/style-1/download", true],
    ["GET", "/v1/style-sets/style-1/downloads", false],
    ["GET", "/v1/style-sets/style-1", false],
    // Creating an organization, not reaching something inside one.
    ["POST", "/v1/organizations", true],
    ["GET", "/v1/organizations/organization-1", false],
    // The same route under every prefix it can be spelled with.
    ["POST", "/organizations", true],
    ["POST", "/api/organizations", true],
    ["POST", "/api/v1/organizations", true],
    ["POST", "/api/v1/organizations//", true],
    ["GET", "/api/v1", false],
    ["GET", "/", false],
  ] as const)("%s %s: %p", (method, path, needed) => {
    expect(
      requiresHandoffStepUpForRequest(
        new Request(`https://example.test${path}`, { method }),
      ),
    ).toBe(needed);
  });
});

describe("which declared access needs a recent sign-in", () => {
  // Even reading keys, settings, members or integrations counts.
  test.each([
    [{ accountAccess: "account-control" }, true],
    [{ accountAccess: "sandbox" }, false],
    [{ accountAccess: "standard" }, false],
    [{ permissions: { apiKey: ["read"] } }, true],
    [{ permissions: { organizationSettings: ["read"] } }, true],
    [{ permissions: { member: ["read"] } }, true],
    [{ permissions: { integration: ["read"] } }, true],
    [{ permissions: { organizationGroup: ["read", "update"] } }, true],
    [{ permissions: { organizationGroup: ["read"] } }, false],
    [{ permissions: { apiKey: [], organizationSettings: [] } }, false],
    [{ permissions: { member: [], integration: [] } }, false],
    [{ permissions: { workspace: ["read"] } }, false],
    [{}, false],
  ] as const satisfies readonly (readonly [HandoffAccessMetadata, boolean])[])(
    "%j: %p",
    (access, needed) => {
      expect(requiresHandoffStepUpForMetadata(access)).toBe(needed);
    },
  );
});

describe("which auth endpoints need a recent sign-in", () => {
  test.each([
    ["/change-password", true],
    ["/api-key/create", true],
    ["/organization/remove-member", true],
    ["/api/auth/list-sessions", true],
    ["/scim/v2/Users/user-1", true],
    // The ways to sign in again must stay open.
    ["/verify-password", false],
    ["/callback/provider-1", false],
    ["/reset-password/token-1", false],
    ["/get-session", false],
    ["/sign-out", false],
    // A server-only helper has no HTTP path.
    ["change-password", false],
  ] as const)("%s: %p", (path, needed) => {
    expect(requiresHandoffStepUpForAuthPath(path)).toBe(needed);
  });

  test("a path longer than its template is not taken for it", () => {
    expect(() =>
      requiresHandoffStepUpForAuthPath("/reset-password/token-1/again"),
    ).toThrow("Auth endpoint has no handoff disposition");
  });
});
