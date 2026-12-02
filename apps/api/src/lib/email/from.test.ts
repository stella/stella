import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { envApiServerSchema } from "@/api/env-schema";

import {
  extractSenderMailboxAddress,
  formatTransactionalEmailFrom,
  resolveSecurityEmailFrom,
} from "./from";

describe("extractSenderMailboxAddress", () => {
  test("accepts a single bare address or Display Name <addr> header", () => {
    expect(extractSenderMailboxAddress("security@security.example.test")).toBe(
      "security@security.example.test",
    );
    expect(
      extractSenderMailboxAddress(
        "  stella Security <security@security.example.test> ",
      ),
    ).toBe("security@security.example.test");
  });

  test("rejects invalid addresses, multiple brackets, blank strings, and control characters", () => {
    expect(extractSenderMailboxAddress("")).toBeNull();
    expect(extractSenderMailboxAddress("   ")).toBeNull();
    expect(extractSenderMailboxAddress("invalid")).toBeNull();
    expect(
      extractSenderMailboxAddress("a@example.test, b@example.test"),
    ).toBeNull();
    expect(
      extractSenderMailboxAddress("stella <a@example.test> <b@example.test>"),
    ).toBeNull();
    expect(
      extractSenderMailboxAddress(
        "security@security.example.test\r\nBcc: other@example.test",
      ),
    ).toBeNull();
    expect(
      extractSenderMailboxAddress("security@security.example.test\0"),
    ).toBeNull();
  });
});

describe("SECURITY_EMAIL_FROM env schema", () => {
  test("accepts valid mailboxes and blank/unset fallback while rejecting malformed values", () => {
    expect(
      v.safeParse(envApiServerSchema.SECURITY_EMAIL_FROM, undefined).success,
    ).toBe(true);
    expect(
      v.safeParse(envApiServerSchema.SECURITY_EMAIL_FROM, "   ").success,
    ).toBe(true);
    expect(
      v.safeParse(
        envApiServerSchema.SECURITY_EMAIL_FROM,
        "security@security.example.test",
      ).success,
    ).toBe(true);
    expect(
      v.safeParse(
        envApiServerSchema.SECURITY_EMAIL_FROM,
        "stella <security@security.example.test>",
      ).success,
    ).toBe(true);
    expect(
      v.safeParse(envApiServerSchema.SECURITY_EMAIL_FROM, "invalid").success,
    ).toBe(false);
    expect(
      v.safeParse(
        envApiServerSchema.SECURITY_EMAIL_FROM,
        "security@security.example.test\nInjected: yes",
      ).success,
    ).toBe(false);
  });
});

describe("formatTransactionalEmailFrom", () => {
  test("wraps a bare address with the canonical sender name", () => {
    expect(formatTransactionalEmailFrom("noreply@example.test")).toBe(
      "stella <noreply@example.test>",
    );
  });

  test("normalizes display-name mailbox headers", () => {
    expect(
      formatTransactionalEmailFrom(
        "  Security <security@security.example.test> ",
      ),
    ).toBe("stella <security@security.example.test>");
  });
});

describe("resolveSecurityEmailFrom", () => {
  test("uses SECURITY_EMAIL_FROM when configured", () => {
    expect(
      resolveSecurityEmailFrom({
        securityEmailFrom: "security@security.example.test",
        transactionalEmailFrom: "noreply@example.test",
      }),
    ).toBe("stella <security@security.example.test>");
  });

  test("falls back to TRANSACTIONAL_EMAIL_FROM when SECURITY_EMAIL_FROM is unset or blank", () => {
    expect(
      resolveSecurityEmailFrom({
        securityEmailFrom: undefined,
        transactionalEmailFrom: "noreply@example.test",
      }),
    ).toBe("stella <noreply@example.test>");

    expect(
      resolveSecurityEmailFrom({
        securityEmailFrom: "   ",
        transactionalEmailFrom: "noreply@example.test",
      }),
    ).toBe("stella <noreply@example.test>");
  });
});
