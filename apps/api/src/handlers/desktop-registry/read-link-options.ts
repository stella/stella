import { Result } from "better-result";

import type {
  DesktopLinkKeyAlgorithm,
  DesktopLinkOptions,
} from "@stll/api-contract/desktop-registry";

import { env } from "@/api/env";
import { NO_CACHE } from "@/api/http/cache";
import {
  ACCOUNT_ACCESS,
  createSafePublicHandler,
} from "@/api/lib/api-handlers";

/** Read before the desktop makes a key, so before it has any credential. */
export const createReadLinkOptions = (keyAlgorithm: DesktopLinkKeyAlgorithm) =>
  createSafePublicHandler(
    {
      effect: "unverified",
      contract: "patch",
      cache: NO_CACHE,
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "auth_plumbing" },
    },
    // oxlint-disable-next-line require-yield, typescript/require-await -- safe handlers must remain async generators for Result.gen error capture.
    async function* () {
      return Result.ok({ keyAlgorithm } satisfies DesktopLinkOptions);
    },
  );

export default createReadLinkOptions(env.DESKTOP_LINK_KEY_ALGORITHM);
