import { Result } from "better-result";
import * as v from "valibot";

import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";
import { sendManageOtp } from "@/api/lib/auth/confirmation-email";
import { TWO_FACTOR_MANAGE_OTP_PURPOSE } from "@/api/lib/confirmation-otp";
import { getUserEmailAndTwoFactorEnabled } from "@/api/lib/two-factor";

const twoFactorSendManageOtpBody = v.object({
  action: v.picklist([
    "enable",
    "disable",
    "get-totp-uri",
    "generate-backup-codes",
  ]),
});

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "account_lifecycle" },
  body: twoFactorSendManageOtpBody,
} satisfies SessionHandlerConfig;

export default createSafeSessionHandler(config, async function* (ctx) {
  const currentUserId = ctx.user.id;
  const request = ctx.request;

  // 1. Fetch the address the code goes to. Every two-factor transition is
  // gated on this code, enrollment included, so the current enablement
  // state does not decide whether a code may be requested.
  const { email: emailStr } = yield* Result.await(
    getUserEmailAndTwoFactorEnabled(currentUserId),
  );

  const sent = yield* Result.await(
    sendManageOtp({
      purpose: TWO_FACTOR_MANAGE_OTP_PURPOSE[ctx.body.action],
      email: emailStr,
      request,
    }),
  );
  return Result.ok(sent);
});
