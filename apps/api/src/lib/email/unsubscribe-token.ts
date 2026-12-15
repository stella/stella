import { Result } from "better-result";
import { createHmac, timingSafeEqual } from "node:crypto";
import * as v from "valibot";

import { DAY_IN_MS } from "@stll/time";

import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

/**
 * The settings an email may turn off without signing in. A token names one of
 * them and one person; it can change nothing else.
 */
const EMAIL_UNSUBSCRIBE_SETTINGS = ["email_notifications"] as const;
export type EmailUnsubscribeSetting =
  (typeof EMAIL_UNSUBSCRIBE_SETTINGS)[number];

/**
 * How far ahead of this host the host that signed a link may run: a link
 * minted a moment ago on a host whose clock is slightly ahead stays valid.
 */
const CLOCK_SKEW_ALLOWANCE_MS = 5 * 60 * 1000;

/** How long an email's unsubscribe link keeps working after it was sent. */
export const EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS = 90 * DAY_IN_MS;

const TOKEN_VERSION = "eu1";

/** Characters of the longest id a user may have (`AUTH_PROVIDER_ID_PATTERN`). */
const USER_ID_MAX_CHARS = 128;
const PAYLOAD_MAX_LENGTH = Math.ceil(
  (Buffer.byteLength(
    JSON.stringify({
      expiresAt: Number.MAX_SAFE_INTEGER,
      setting: EMAIL_UNSUBSCRIBE_SETTINGS.toSorted(
        (a, b) => b.length - a.length,
      ).at(0),
      userId: "0".repeat(USER_ID_MAX_CHARS),
    }),
  ) *
    4) /
    3,
);
const TOKEN_PATTERN = new RegExp(
  `^${TOKEN_VERSION}\\.([A-Za-z0-9_-]{1,${String(PAYLOAD_MAX_LENGTH)}})\\.([A-Za-z0-9_-]{43})$`,
  "u",
);

/** The longest token this format produces. */
export const EMAIL_UNSUBSCRIBE_TOKEN_MAX_LENGTH =
  TOKEN_VERSION.length + 1 + PAYLOAD_MAX_LENGTH + 1 + 43;

/** The route parameter that carries a token. */
export const emailUnsubscribeTokenParam = v.pipe(
  v.string(),
  v.maxLength(EMAIL_UNSUBSCRIBE_TOKEN_MAX_LENGTH),
  v.regex(TOKEN_PATTERN),
);

const payloadSchema = v.strictObject({
  expiresAt: v.pipe(v.number(), v.safeInteger()),
  setting: v.picklist(EMAIL_UNSUBSCRIBE_SETTINGS),
  userId: v.pipe(v.string(), v.minLength(1), v.maxLength(USER_ID_MAX_CHARS)),
});

const sign = (key: Uint8Array, payload: string): string =>
  createHmac("sha256", key)
    .update(`${TOKEN_VERSION}.${payload}`)
    .digest("base64url");

/**
 * A link that turns `setting` off for `userId` only, until it expires. Signed
 * with the email-unsubscribe purpose key, so no other signature stella makes
 * can stand in for it.
 */
export const createEmailUnsubscribeToken = ({
  key,
  now,
  setting,
  userId,
}: {
  key: Uint8Array;
  now: number;
  setting: EmailUnsubscribeSetting;
  userId: SafeId<"user">;
}): string => {
  const expiresAt = now + EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS;
  const payload = Buffer.from(
    JSON.stringify({ expiresAt, setting, userId }),
  ).toString("base64url");
  return `${TOKEN_VERSION}.${payload}.${sign(key, payload)}`;
};

export type EmailUnsubscribeTokenCheck =
  | {
      status: "valid";
      setting: EmailUnsubscribeSetting;
      userId: SafeId<"user">;
    }
  | { status: "expired" }
  | { status: "invalid" };

/** Whether a token is one stella signed, for whom, and whether it still works. */
export const checkEmailUnsubscribeToken = ({
  key,
  now,
  token,
}: {
  key: Uint8Array;
  now: number;
  token: string;
}): EmailUnsubscribeTokenCheck => {
  const match = TOKEN_PATTERN.exec(token);
  const payload = match?.at(1);
  const signature = match?.at(2);
  if (payload === undefined || signature === undefined) {
    return { status: "invalid" };
  }
  const expected = Buffer.from(sign(key, payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { status: "invalid" };
  }
  const decoded = Result.try({
    try: (): unknown =>
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.from(payload, "base64url"),
        ),
      ),
    catch: (cause) => cause,
  });
  if (Result.isError(decoded)) {
    return { status: "invalid" };
  }
  const parsed = v.safeParse(payloadSchema, decoded.value);
  if (
    !parsed.success ||
    parsed.output.expiresAt >
      now + EMAIL_UNSUBSCRIBE_LINK_LIFETIME_MS + CLOCK_SKEW_ALLOWANCE_MS
  ) {
    return { status: "invalid" };
  }
  if (now > parsed.output.expiresAt) {
    return { status: "expired" };
  }
  return {
    status: "valid",
    setting: parsed.output.setting,
    userId: brandPersistedUserId(parsed.output.userId),
  };
};

/**
 * Where an email sends its reader to turn the setting off: the web page the
 * email's own link opens, and the API address a mail client's one-click
 * button posts to. The page carries the token in its fragment, which the
 * browser never sends to a server or in a referrer.
 */
export const emailUnsubscribeLinks = ({
  apiBaseUrl,
  frontendUrl,
  token,
}: {
  apiBaseUrl: string;
  frontendUrl: string;
  token: string;
}): { pageUrl: string; oneClickUrl: string } => ({
  pageUrl: new URL(`/unsubscribe#${token}`, frontendUrl).toString(),
  // Relative to the API base, so a base with a path keeps it.
  oneClickUrl: new URL(
    `public/email-unsubscribe/${encodeURIComponent(token)}`,
    apiBaseUrl.endsWith("/") ? apiBaseUrl : `${apiBaseUrl}/`,
  ).toString(),
});
