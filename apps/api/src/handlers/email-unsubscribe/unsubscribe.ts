import { Result } from "better-result";
import * as v from "valibot";

import { classifyFailure } from "@stll/errors";
import { Temporal } from "@stll/time";

import { ACCOUNT_ACCESS, createSafeTokenHandler } from "@/api/lib/api-handlers";
import type { RawRouteInput, TokenHandlerConfig } from "@/api/lib/api-handlers";
import { getAuth } from "@/api/lib/auth";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import type { SafeId } from "@/api/lib/branded-types";
import {
  checkEmailUnsubscribeToken,
  emailUnsubscribeTokenParam,
} from "@/api/lib/email/unsubscribe-token";
import type {
  EmailUnsubscribeSetting,
  EmailUnsubscribeTokenCheck,
} from "@/api/lib/email/unsubscribe-token";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isRecord } from "@/api/lib/type-guards";

/**
 * What a token proved: a person and the setting their email turns off, or
 * that the link has expired (it was once valid, so it is answered, not
 * refused).
 */
type UnsubscribeCaller = Exclude<
  EmailUnsubscribeTokenCheck,
  { status: "invalid" }
>;

/**
 * The token is the whole credential: a link that is not one stella signed is
 * refused the same way however it is malformed.
 */
const verifyUnsubscribeCaller = (
  raw: RawRouteInput,
  { key, now }: { key: Uint8Array; now: number },
): Result<UnsubscribeCaller, HandlerError<404>> => {
  const token = isRecord(raw.params) ? raw.params["token"] : undefined;
  const checked =
    typeof token === "string"
      ? checkEmailUnsubscribeToken({ key, now, token })
      : ({ status: "invalid" } as const);
  if (checked.status === "invalid") {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "email_unsubscribe_link_invalid",
        message:
          "This unsubscribe link is not valid. Sign in to stella to change your email settings.",
      }),
    );
  }
  return Result.ok(checked);
};

/** What the page shows: emails are off now, or the link has expired. */
type UnsubscribeOutcome = { status: "unsubscribed" | "expired" };

const unsubscribeOutcome = (
  status: UnsubscribeOutcome["status"],
): UnsubscribeOutcome => ({ status });

/** The account field each setting a link can name turns off. */
const SETTING_FIELD = {
  email_notifications: "emailNotifications",
} as const satisfies Record<EmailUnsubscribeSetting, string>;

type SettingField = (typeof SETTING_FIELD)[EmailUnsubscribeSetting];

/** Sets one account field to false; false when no such account exists. */
type TurnOffAccountField = (
  userId: SafeId<"user">,
  field: SettingField,
) => Promise<boolean>;

/**
 * Through the same account update the profile switch makes, so its checks
 * run and every open session of the account hears the change.
 */
const turnOffThroughAccountUpdate: TurnOffAccountField = async (
  userId: SafeId<"user">,
  field: SettingField,
) => {
  const { internalAdapter } = await getAuth().$context;
  const updated = await internalAdapter.updateUser(userId, { [field]: false });
  return updated !== null;
};

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "session_token_exchange" },
  params: v.object({ token: emailUnsubscribeTokenParam }),
  // A mail client's one-click unsubscribe posts this form field (RFC 8058);
  // the page posts nothing. Either way the token alone decides.
  body: v.optional(
    v.object({ "List-Unsubscribe": v.optional(v.literal("One-Click")) }),
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Sets one switch on the account the signed link names; no other row shares an invariant with it, and repeating it is harmless.",
  },
} satisfies TokenHandlerConfig;

/**
 * Turns notification emails off for the person a signed link names, without
 * a session: the email's own link and a mail client's unsubscribe button both
 * land here. Repeating it is harmless.
 */
export const createUnsubscribeFromEmail = ({
  turnOff = turnOffThroughAccountUpdate,
}: {
  /** How the setting is written; the account update unless a test says. */
  turnOff?: TurnOffAccountField;
} = {}) =>
  createSafeTokenHandler(
    config,
    (raw) =>
      verifyUnsubscribeCaller(raw, {
        key: deriveSigningKey("emailUnsubscribe"),
        now: Temporal.Now.instant().epochMilliseconds,
      }),
    async function* ({ caller }) {
      if (caller.status === "expired") {
        return Result.ok(unsubscribeOutcome("expired"));
      }
      yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await turnOff(caller.userId, SETTING_FIELD[caller.setting]),
          catch: (cause) =>
            classifyFailure(
              new HandlerError({
                status: 503,
                code: "service_unavailable",
                message: "Your email settings could not be saved. Try again.",
                cause,
              }),
              "email_unsubscribe_write_failed",
            ),
        }),
      );
      return Result.ok(unsubscribeOutcome("unsubscribed"));
    },
  );

export default createUnsubscribeFromEmail();
