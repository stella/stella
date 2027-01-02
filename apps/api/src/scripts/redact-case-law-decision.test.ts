import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { formatRedactionCliReport } from "@/api/scripts/redact-case-law-decision";

const DECISION_ID = "0190c6a4-0000-7000-8000-000000000001";

describe("redact-case-law-decision report", () => {
  test("never reports done when older source-wide raw objects remain pending", () => {
    const report = formatRedactionCliReport(
      DECISION_ID,
      Result.ok({
        redaction: {
          type: "redacted",
          erasure: "deleted",
          legacyRaw: "pending",
        },
        holders: [],
        holdsSettled: true,
      }),
    );

    expect(report.exitCode).toBe(1);
    expect(report.message).not.toContain("across all stores");
    expect(report.message).not.toContain(
      "deleted by the source's legacy sweep",
    );
    expect(report.message.toLowerCase()).toContain("pending");
  });

  test("reports done with exit code 0 when no older raw objects remain", () => {
    const report = formatRedactionCliReport(
      DECISION_ID,
      Result.ok({
        redaction: {
          type: "redacted",
          erasure: "deleted",
          legacyRaw: "none",
        },
        holders: [],
        holdsSettled: true,
      }),
    );

    expect(report.exitCode).toBe(0);
    expect(report.message).toContain("across all stores");
  });
});
