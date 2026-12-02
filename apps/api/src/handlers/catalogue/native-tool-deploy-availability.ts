import { Result } from "better-result";

import { TOGGLEABLE_NATIVE_TOOL_BACKEND_SLUGS } from "@stll/catalogue";

import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";
import { isBusinessRegistryNativeToolDeployAvailable } from "@/api/lib/business-registries/dispatch";

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "deploy_mechanics" },
} satisfies SessionHandlerConfig;

const nativeToolDeployAvailability = createSafeSessionHandler(
  config,
  // oxlint-disable-next-line require-yield, typescript/require-await -- safe handlers must remain async generators for Result.gen error capture.
  async function* () {
    return Result.ok({
      unavailableNativeToolBackendSlugs:
        TOGGLEABLE_NATIVE_TOOL_BACKEND_SLUGS.filter(
          (backendSlug) =>
            !isBusinessRegistryNativeToolDeployAvailable(backendSlug),
        ),
    });
  },
);

export default nativeToolDeployAvailability;
