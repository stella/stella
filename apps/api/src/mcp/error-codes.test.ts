import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { isAgentInputRefusalReason } from "@stll/agent-input";
import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { assertProperty, propertySeed } from "@stll/property-testing";

import {
  isMcpErrorCode,
  MCP_ERROR_CODES,
  projectMcpRefusal,
} from "@/api/mcp/error-codes";

test("legal hold refusals preserve their code and require an authorized human decision", () => {
  const refusal = projectMcpRefusal({
    status: 409,
    code: LEGAL_HOLD_ACTIVE,
    message: "An active legal hold prevents deletion.",
    retryable: true,
  });
  expect(isMcpErrorCode(LEGAL_HOLD_ACTIVE)).toBe(true);
  expect(refusal.code).toBe(LEGAL_HOLD_ACTIVE);
  expect(refusal.retryable).toBe(false);
  expect(refusal.issues).toEqual([]);
  expect(refusal.hint).toContain("authorized owner or administrator");
  expect(refusal.hint).toContain("explicit human approval");
  expect(refusal.hint).toContain("matters.legal-holds.release");
  expect(refusal.hint).toContain("entities.legal-holds.release");
  expect(refusal.hint).toContain("Do not release a hold automatically");
});

test("an unconfigured register is classified as unavailable, not as a server failure", () => {
  const refusal = projectMcpRefusal({
    status: 428,
    code: "registry_configuration_required",
    message: "Configure credentials for the 'edgar' registry before using it",
    hint: "Add the credential in organization settings.",
  });
  expect(refusal).toEqual({
    code: "feature_disabled",
    message: "Configure credentials for the 'edgar' registry before using it",
    issues: [
      {
        path: "",
        code: "registry_configuration_required",
        message:
          "Configure credentials for the 'edgar' registry before using it",
        reason: "not_admitted",
      },
    ],
    hint: "Add the credential in organization settings.",
  });
  // Another 428 keeps the status classification.
  expect(
    projectMcpRefusal({
      status: 428,
      code: "folio_collab_snapshot_revision_changed",
      message: "Collaborative snapshot revision changed.",
    }).code,
  ).toBe("internal_error");
});

test("a handler refusal that names no field is refused at the root, in its own words", () => {
  expect(
    projectMcpRefusal({
      status: 400,
      message: "InfoSoud could not identify a single court",
    }),
  ).toEqual({
    code: "validation_error",
    message: "InfoSoud could not identify a single court",
    issues: [
      {
        path: "",
        message: "InfoSoud could not identify a single court",
        reason: "not_admitted",
      },
    ],
  });
});

const handlerIssue = fc.oneof(
  fc.record(
    {
      path: fc.string(),
      message: fc.string(),
      reason: fc.oneof(
        fc.constantFrom("missing", "conflict", "unrecognized"),
        fc.string(),
      ),
      code: fc.string(),
    },
    { requiredKeys: ["path", "message"] },
  ),
  fc.anything(),
);

test("every handler refusal read as a validation error names an issue with a closed reason", async () => {
  await assertProperty(
    "every handler refusal read as a validation error names an issue with a closed reason",
    fc.property(
      fc.record(
        {
          status: fc.constantFrom(400, 404, 409, 422, 428, 429, 500),
          code: fc.oneof(fc.constantFrom(...MCP_ERROR_CODES), fc.string()),
          message: fc.string(),
          issues: fc.oneof(fc.array(handlerIssue), fc.anything()),
        },
        { requiredKeys: ["status", "message"] },
      ),
      (options) => {
        const refusal = projectMcpRefusal(options);
        if (refusal.code !== "validation_error") {
          return;
        }
        expect(refusal.issues.length).toBeGreaterThan(0);
        for (const issue of refusal.issues) {
          expect(isAgentInputRefusalReason(issue.reason)).toBe(true);
        }
      },
    ),
    { numRuns: 300, seed: propertySeed() },
  );
});
