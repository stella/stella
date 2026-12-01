import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import type { FeedbackReportInput } from "@stll/api-contract/feedback";
import { createSha256 } from "@stll/sha256/bun";
import { stableStringify } from "@stll/stable-stringify";

import {
  checkFeedbackApproval,
  createFeedbackApproval,
  FEEDBACK_APPROVAL_TTL_MS,
} from "@/api/mcp/feedback-approval";

const KEY = new Uint8Array(32).fill(7);
const NOW = 1_800_000_000_000;

const report: FeedbackReportInput = {
  kind: "bug",
  area: "documents",
  title: "read_document answers with an empty body",
  whatHappened: "The call returned an empty string for a long PDF.",
  context: { client: "mcp", requestId: "req_01HZX8" },
};

const subject = {
  organizationId: "org_1",
  report,
  key: KEY,
  userId: "user_1",
};

const approval = createFeedbackApproval({ ...subject, now: NOW });

describe("feedback approval", () => {
  test("covers the prepared report for the same user and organization", () => {
    expect(checkFeedbackApproval({ ...subject, approval, now: NOW })).toBe(
      "valid",
    );
  });

  test("is independent of the report's key order", () => {
    const reordered: FeedbackReportInput = {
      context: { requestId: "req_01HZX8", client: "mcp" },
      whatHappened: report.whatHappened,
      title: report.title,
      area: report.area,
      kind: report.kind,
    };

    expect(
      checkFeedbackApproval({
        ...subject,
        report: reordered,
        approval,
        now: NOW,
      }),
    ).toBe("valid");
  });

  test("does not cover any change to the report", () => {
    for (const changed of [
      { ...report, whatHappened: "Something the human never saw." },
      { ...report, evidence: "Added after approval." },
      { ...report, context: { client: "mcp" as const } },
    ]) {
      expect(
        checkFeedbackApproval({
          ...subject,
          report: changed,
          approval,
          now: NOW,
        }),
      ).toBe("invalid");
    }
  });

  test("is bound to the user, the organization, and the key", () => {
    for (const other of [
      { userId: "user_2" },
      { organizationId: "org_2" },
      { key: new Uint8Array(32).fill(8) },
    ]) {
      expect(
        checkFeedbackApproval({ ...subject, ...other, approval, now: NOW }),
      ).toBe("invalid");
    }
  });

  test("expires after the approval window", () => {
    expect(
      checkFeedbackApproval({
        ...subject,
        approval,
        now: NOW + FEEDBACK_APPROVAL_TTL_MS + 1,
      }),
    ).toBe("expired");
  });

  test("refuses alternate numeric spellings even with a valid approval signature", () => {
    const [prefix, expiresAt, mac] = approval.split(".");
    if (prefix === undefined || expiresAt === undefined || mac === undefined) {
      panic(
        "The approval fixture must contain a version, expiry, and signature",
      );
    }
    for (const token of [`${expiresAt}e0`, `+${expiresAt}`, ` ${expiresAt}`]) {
      expect(
        checkFeedbackApproval({
          ...subject,
          approval: `${prefix}.${token}.${mac}`,
          now: NOW,
        }),
      ).toBe("invalid");
    }
  });

  test("rejects a forged expiry and malformed tokens", () => {
    const mac = approval.slice(approval.lastIndexOf(".") + 1);
    const extended = `fb2.${String(NOW + 10 * FEEDBACK_APPROVAL_TTL_MS)}.${mac}`;

    for (const token of [extended, "", "fb2", "fb2.x.y", `${approval}x`]) {
      expect(
        checkFeedbackApproval({ ...subject, approval: token, now: NOW }),
      ).toBe("invalid");
    }
  });

  test("refuses an approval in the previous format, signed with the auth secret", () => {
    const rootSecret = "r".repeat(32);
    const expiresAt = String(NOW + FEEDBACK_APPROVAL_TTL_MS);
    const mac = new Bun.CryptoHasher("sha256", rootSecret)
      .update(
        [
          "fb1",
          subject.userId,
          subject.organizationId,
          expiresAt,
          createSha256().update(stableStringify(report)).digest("base64url"),
        ].join(":"),
      )
      .digest("base64url");

    expect(
      checkFeedbackApproval({
        ...subject,
        approval: `fb1.${expiresAt}.${mac}`,
        now: NOW,
      }),
    ).toBe("invalid");
  });
});
