import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createHmac } from "node:crypto";
import * as v from "valibot";

import {
  NOTIFICATION_KINDS,
  RETIRED_NOTIFICATION_KINDS,
} from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";
import { assertProperty } from "@stll/property-testing";

import {
  checkEmailUnsubscribeToken,
  createEmailUnsubscribeToken,
  EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS,
  EMAIL_UNSUBSCRIBE_TOKEN_MAX_LENGTH,
  emailUnsubscribeTokenParam,
} from "@/api/lib/email/unsubscribe-token";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";

const key = new Uint8Array(32).fill(7);
const otherKey = new Uint8Array(32).fill(8);
const now = Date.UTC(2026, 11, 15, 9, 0, 0);
const userId = mintAuthProviderId<"user">();

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const issue = (at = now, kind: NotificationKind = "task_assigned") =>
  createEmailUnsubscribeToken({ key, kind, now: at, userId });

/** A token signed with `key` over a payload of our choosing. */
const forge = (payload: unknown) => {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", key)
    .update(`eu1.${encoded}`)
    .digest("base64url");
  return `eu1.${encoded}.${signature}`;
};

describe("email unsubscribe tokens", () => {
  test("name the person and the kind of email they turn off", () => {
    for (const kind of NOTIFICATION_KINDS) {
      expect(
        checkEmailUnsubscribeToken({ key, now, token: issue(now, kind) }),
      ).toEqual({ status: "valid", kind, userId });
    }
  });

  test("a link of a retired kind stays valid and names no kind", () => {
    for (const kind of RETIRED_NOTIFICATION_KINDS) {
      const token = forge({ expiresAt: now + HOUR, kind, userId });
      expect(v.safeParse(emailUnsubscribeTokenParam, token).success).toBe(true);
      expect(checkEmailUnsubscribeToken({ key, now, token })).toEqual({
        status: "valid",
        kind: null,
        userId,
      });
    }
  });

  test("keep working until they expire, then say so", () => {
    const token = issue();
    expect(
      checkEmailUnsubscribeToken({
        key,
        now: now + EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS,
        token,
      }).status,
    ).toBe("valid");
    expect(
      checkEmailUnsubscribeToken({
        key,
        now: now + EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS + 1,
        token,
      }),
    ).toEqual({ status: "expired" });
  });

  test("a link signed on a host whose clock runs a minute ahead is valid", () => {
    expect(
      checkEmailUnsubscribeToken({ key, now, token: issue(now + MINUTE) })
        .status,
    ).toBe("valid");
  });

  test("a token signed with another key is refused", () => {
    expect(
      checkEmailUnsubscribeToken({ key: otherKey, now, token: issue() }),
    ).toEqual({ status: "invalid" });
  });

  test("a signed payload outside the format is refused", () => {
    const valid = {
      expiresAt: now + 1000,
      kind: "mention",
      userId,
    };
    for (const payload of [
      { ...valid, kind: "everything" },
      { ...valid, kind: undefined, setting: "email_notifications" },
      { ...valid, userId: "" },
      { ...valid, expiresAt: "soon" },
      { ...valid, organizationId: "org" },
      // Further out than any token this format issues, clock skew included.
      { ...valid, expiresAt: now + EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS + HOUR },
      "mention",
    ]) {
      expect(
        checkEmailUnsubscribeToken({ key, now, token: forge(payload) }),
        JSON.stringify(payload),
      ).toEqual({ status: "invalid" });
    }
  });

  test("changing any character of a token makes it invalid", async () => {
    const token = issue();
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.";
    await assertProperty(
      "changing any character of a token makes it invalid",
      fc.asyncProperty(
        fc.nat({ max: token.length - 1 }),
        fc.constantFrom(...Array.from(alphabet)),
        async (index, replacement) => {
          fc.pre(token[index] !== replacement);
          const tampered = `${token.slice(0, index)}${replacement}${token.slice(index + 1)}`;
          expect(
            checkEmailUnsubscribeToken({ key, now, token: tampered }).status,
          ).toBe("invalid");
        },
      ),
    );
  });

  test("a token for the longest user id fits its route parameter, whatever its kind", () => {
    for (const kind of NOTIFICATION_KINDS) {
      const token = createEmailUnsubscribeToken({
        key,
        kind,
        now,
        userId: brandPersistedUserId("u".repeat(128)),
      });
      expect(token.length).toBeLessThanOrEqual(
        EMAIL_UNSUBSCRIBE_TOKEN_MAX_LENGTH,
      );
      expect(v.is(emailUnsubscribeTokenParam, token)).toBe(true);
    }
  });
});
