import { describe, expect, test } from "bun:test";
import { createTransport } from "nodemailer";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  envApiInvariantViolation,
  envApiServerSchema,
  extractSenderMailboxAddress,
} from "@/api/env-schema";
import { webSessionSchema } from "@/api/env-session";

import {
  checkTransactionalEmailFrom,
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

/** Each value, and the address the message is sent from. */
const SENT_SENDERS = [
  ["noreply@example.com", "noreply@example.com"],
  ["noreply@example.invalid", "noreply@example.invalid"],
  ["  noreply@example.com  ", "noreply@example.com"],
  ["noreply@example.com\n", "noreply@example.com"],
  ["<a@example.com>", "a@example.com"],
  ["stella <accounts@example.com>", "accounts@example.com"],
  ['"stella" <a@example.com>', "a@example.com"],
  ['"Doe, Jane" <a@example.com>', "a@example.com"],
  ["Účetní kancelář <a@example.com>", "a@example.com"],
  ['"A <B>" <a@example.com>', "a@example.com"],
  // The configured name is dropped, so nothing in it reaches the message.
  ["a@b.com <a@example.com>", "a@example.com"],
  ["stella <x@example.com> <a@example.com>", "a@example.com"],
  ["stella\nmail <a@example.com>", "a@example.com"],
  ["a@example.com>", "a@example.com"],
  ["stella a@example.com", "a@example.com"],
  ["a@example.com (b@example.com)", "a@example.com"],
  ['"a@b"@example.com', '"a@b"@example.com'],
  ['"a,b"@example.com', '"a,b"@example.com'],
  ["noreply@localhost", "noreply@localhost"],
  ["noreply@mailhost", "noreply@mailhost"],
  ["noreply@[127.0.0.1]", "noreply@[127.0.0.1]"],
  ["noreply@xn--mnchen-3ya.example", "noreply@xn--mnchen-3ya.example"],
  ["noreply@example.xn--p1ai", "noreply@example.xn--p1ai"],
  ["noreply@münchen.example", "noreply@xn--mnchen-3ya.example"],
  ["jméno@example.com", "jméno@example.com"],
  ["o'brien@example.com", "o'brien@example.com"],
  ["a=b@example.com", "a=b@example.com"],
  ["a@my--host.example", "a@my--host.example"],
  ["a@my_host.example", "a@my_host.example"],
] as const;

const REFUSED_SENDERS = [
  "stella",
  "stella mail",
  "stella <>",
  "@example.com",
  "noreply@",
  "a@example.com, b@example.com",
  "a@example.com b@example.com",
  "stella <a@example.com, b@example.com>",
  "a@example.com\nBcc: b@example.com",
  "a\n@example.com",
] as const;

const BLANK_SENDERS = ["   ", "\n"] as const;

// The same library the SMTP transport sends with, writing the message to
// memory instead of a socket.
const sendFrom = async (value: string) =>
  await createTransport({ streamTransport: true, buffer: true }).sendMail({
    from: formatTransactionalEmailFrom(value),
    to: "to@example.com",
    text: "x",
  });

const providerEnvironment = {
  ...v.parse(webSessionSchema, {}),
  BETTER_AUTH_URL: "https://example.test",
  FRONTEND_URL: "https://example.test",
  GOTENBERG_URL: "https://example.test",
  E2E_DISABLE_AUTH_RATE_LIMIT: false,
  USE_MOCK_AI: false,
  SES_REGION: "eu-central-1",
  SMTP_HOST: "localhost",
  SMTP_PORT: 1025,
  nodeEnv: "production",
  runtimeMode: { mode: "strict" },
} as const satisfies Parameters<typeof envApiInvariantViolation>[0];

const startupIssues = (sender: string | undefined) =>
  (["ses", "smtp"] as const).map((EMAIL_PROVIDER) =>
    envApiInvariantViolation({
      ...providerEnvironment,
      EMAIL_PROVIDER,
      TRANSACTIONAL_EMAIL_FROM: sender,
    }),
  );

describe("TRANSACTIONAL_EMAIL_FROM at startup", () => {
  test.each(SENT_SENDERS)("accepts %j, which is sent", async (value, sent) => {
    expect(checkTransactionalEmailFrom(value)).toBe("usable");
    expect(startupIssues(value)).toEqual([null, null]);
    expect((await sendFrom(value)).envelope.from).toBe(sent);
  });

  test.each(REFUSED_SENDERS)(
    "refuses %j, which the mail library refuses too",
    async (value) => {
      expect(checkTransactionalEmailFrom(value)).toBe("malformed");
      for (const issue of startupIssues(value)) {
        expect(issue).toContain("TRANSACTIONAL_EMAIL_FROM must hold one");
      }
      expect(String(await rejectionOf(sendFrom(value)))).toContain(
        "Invalid sender",
      );
    },
  );

  test.each(BLANK_SENDERS)(
    "counts %j as missing, which the mail library refuses too",
    async (value) => {
      expect(checkTransactionalEmailFrom(value)).toBe("missing");
      for (const issue of startupIssues(value)) {
        expect(issue).toContain("TRANSACTIONAL_EMAIL_FROM must hold one");
      }
      expect(String(await rejectionOf(sendFrom(value)))).toContain(
        "Invalid sender",
      );
    },
  );

  test("needs a sender only when a provider is selected", () => {
    for (const issue of startupIssues(undefined)) {
      expect(issue).toContain("TRANSACTIONAL_EMAIL_FROM must hold one");
    }
    for (const sender of [undefined, "   ", "stella"]) {
      expect(
        envApiInvariantViolation({
          ...providerEnvironment,
          TRANSACTIONAL_EMAIL_FROM: sender,
        }),
      ).toBeNull();
    }
  });
});
