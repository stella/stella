import { Result } from "better-result";
import * as v from "valibot";

import { NOTIFICATION_CHANNEL } from "@stll/api-contract/notification-preferences";
import type { NotificationKind } from "@stll/api-contract/notifications";
import { classifyFailure } from "@stll/errors";
import { Temporal } from "@stll/time";

import { ACCOUNT_ACCESS, createSafeTokenHandler } from "@/api/lib/api-handlers";
import type { RawRouteInput, TokenHandlerConfig } from "@/api/lib/api-handlers";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import type { SafeId } from "@/api/lib/branded-types";
import { changeOwnNotificationOverrides } from "@/api/lib/db/account-row";
import {
  checkEmailUnsubscribeToken,
  emailUnsubscribeTokenParam,
} from "@/api/lib/email/unsubscribe-token";
import type { EmailUnsubscribeTokenCheck } from "@/api/lib/email/unsubscribe-token";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  withEveryEmailOff,
  withNotificationChannel,
} from "@/api/lib/notifications/notification-preferences";
import type { NotificationOverrides } from "@/api/lib/notifications/notification-preferences";
import { isRecord } from "@/api/lib/type-guards";

/**
 * What a token proved: a person and the kind of email they turn off, or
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

/** What turning email off covers: the link's kind, or every kind. */
const UNSUBSCRIBE_SCOPES = ["kind", "all"] as const;
type UnsubscribeScope = (typeof UNSUBSCRIBE_SCOPES)[number];

/**
 * What the page shows: which emails are off now, or that the link expired.
 * The kind is null for a retired one, which has no name to show.
 */
type UnsubscribeOutcome =
  | {
      status: "unsubscribed";
      kind: NotificationKind | null;
      scope: UnsubscribeScope;
    }
  | { status: "expired" };

/** Changes one person's notification preferences; null when no account. */
type ChangeNotificationOverrides = (
  userId: SafeId<"user">,
  change: (current: NotificationOverrides) => NotificationOverrides,
) => Promise<NotificationOverrides | null>;

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "session_token_exchange" },
  params: v.object({ token: emailUnsubscribeTokenParam }),
  // A mail client's one-click unsubscribe posts this form field (RFC 8058),
  // which turns off the link's kind; the page names the scope it offers.
  body: v.optional(
    v.object({
      "List-Unsubscribe": v.optional(v.literal("One-Click")),
      scope: v.optional(v.picklist(UNSUBSCRIBE_SCOPES)),
    }),
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Sets email off on the account the signed link names, under that account's row lock; no other row shares an invariant with it, and repeating it is harmless.",
  },
} satisfies TokenHandlerConfig;

/**
 * Turns email off for the kind of notification a signed link came with, or
 * for every kind, for the person it names, without a session: the email's own
 * link and a mail client's unsubscribe button both land here. Repeating it is
 * harmless.
 */
export const createUnsubscribeFromEmail = ({
  changeOverrides = changeOwnNotificationOverrides,
}: {
  /** How the preferences are written; the account owner unless a test says. */
  changeOverrides?: ChangeNotificationOverrides;
} = {}) =>
  createSafeTokenHandler(
    config,
    (raw) =>
      verifyUnsubscribeCaller(raw, {
        key: deriveSigningKey("emailUnsubscribe"),
        now: Temporal.Now.instant().epochMilliseconds,
      }),
    async function* ({ body, caller }) {
      if (caller.status === "expired") {
        return Result.ok<UnsubscribeOutcome>({ status: "expired" });
      }
      const { kind, userId } = caller;
      const scope = body?.scope ?? "kind";
      if (kind === null && scope === "kind") {
        // No email of a retired kind is sent, so there is nothing to turn off.
        return Result.ok<UnsubscribeOutcome>({
          status: "unsubscribed",
          kind,
          scope,
        });
      }
      yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await changeOverrides(userId, (current) =>
              kind === null || scope === "all"
                ? withEveryEmailOff(current)
                : withNotificationChannel(
                    current,
                    kind,
                    NOTIFICATION_CHANNEL.EMAIL,
                    false,
                  ),
            ),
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
      return Result.ok<UnsubscribeOutcome>({
        status: "unsubscribed",
        kind,
        scope,
      });
    },
  );

export default createUnsubscribeFromEmail();
