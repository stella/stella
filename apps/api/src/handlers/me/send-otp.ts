import { Result } from "better-result";

import { errorOutputLogger } from "@stll/errors";

import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import {
  checkUserOrganizationOwnership,
  getUserEmail,
  ORGANIZATION_OWNERSHIP,
} from "@/api/lib/delete-account";
import { stashDevOtp } from "@/api/lib/dev-otp-store";
import { sendOTPEmail } from "@/api/lib/email/email";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { extractLangFromRequest } from "@/api/lib/locale";
import { isLocalDevOpen } from "@/api/runtime-mode";

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "account_lifecycle" },
} satisfies SessionHandlerConfig;

const deleteAccountSendOtp = createSafeSessionHandler(
  config,
  async function* (ctx) {
    const currentUserId = ctx.user.id;
    const request = ctx.request;

    // 1. Fetch user details to get email
    const emailStr = yield* Result.await(getUserEmail(currentUserId));

    // 2. Check if the user is the sole owner of any organization
    const ownershipCheck = yield* Result.await(
      checkUserOrganizationOwnership(currentUserId),
    );

    if (ownershipCheck.type === ORGANIZATION_OWNERSHIP.soleOwner) {
      return Result.err(
        new HandlerError({
          code: "account_deletion_sole_owner",
          status: 400,
          message: `Cannot delete account because you are the sole owner of organization "${ownershipCheck.orgName}". Please transfer ownership or delete the organization first.`,
        }),
      );
    }

    // 3. Generate and store a cryptographically secure 6-digit OTP
    const otp = yield* Result.await(
      createConfirmationOtp({ purpose: "delete-account", email: emailStr }),
    );

    // 4. Send email (log to console and fallback in development)
    const lang = extractLangFromRequest(request);
    const emailResult = await Result.tryPromise({
      try: async () =>
        await sendOTPEmail({
          email: emailStr,
          otp,
          type: "delete-account",
          lang,
        }),
      catch: (err) => err,
    });

    if (isLocalDevOpen()) {
      stashDevOtp(emailStr, otp);
      // oxlint-disable-next-line no-console -- Local dev fallback prints OTPs when SMTP is unavailable.
      console.log(
        `\n\x1b[33m[DEV] OTP for ${emailStr}: ${otp} (type: delete-account)\x1b[0m\n`,
      );
      if (emailResult.isErr()) {
        errorOutputLogger.log(
          "warn",
          "[DEV] Failed to send email via SMTP:",
          emailResult.error,
        );
      }
    } else if (emailResult.isErr()) {
      return Result.err(
        new HandlerError({
          status: 500,
          message: "Failed to send verification email",
          cause: emailResult.error,
        }),
      );
    }

    return Result.ok({ success: true });
  },
);

export default deleteAccountSendOtp;
