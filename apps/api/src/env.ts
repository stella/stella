import { panic } from "better-result";
import { existsSync, statSync } from "node:fs";

import { createServerEnv } from "@stll/env";

import { envDocumentProcessingWorker } from "@/api/env-document-processing-worker";
import { envFeatureAccess } from "@/api/env-feature-access";
import { envKillSwitches } from "@/api/env-kill-switches";
import { providerKeyViolation } from "@/api/env-provider-key";
import {
  envApiInvariantViolation,
  envApiServerSchema,
  resolveEmailProvider,
} from "@/api/env-schema";
import { resolveConfigurationPlaceholders } from "@/api/lib/configuration-placeholders";
import { bindDeploymentFlagReader } from "@/api/lib/feature-access/deployment-flag-binding";
import { bindActionSizeLimitsReader } from "@/api/lib/rate-limit/action-size-settings";
import { bindRateLimitBudgetReader } from "@/api/lib/rate-limit/budget-config";
import {
  isLocalDevOpen,
  runtimeMode,
  runtimeNodeEnv,
} from "@/api/runtime-mode";

const apiRuntimeEnv = resolveConfigurationPlaceholders({
  schema: envApiServerSchema,
  values: process.env,
});
if (apiRuntimeEnv.violation !== null) {
  panic(apiRuntimeEnv.violation);
}

/**
 * API-specific environment variables. These are only required when the full
 * API server boots. The side-effect-free schema lives in env-schema.ts so
 * repository tooling can inspect it without initializing the application.
 */
const envApi = createServerEnv({
  server: envApiServerSchema,
  emptyStringAsUndefined: true,
  runtimeEnv: apiRuntimeEnv.runtimeEnv,
});

const keyViolation = providerKeyViolation(
  envApi,
  envDocumentProcessingWorker.CONTENT_ENCRYPTION_KEY,
);
if (keyViolation !== null) {
  panic(keyViolation);
}

const emailProvider = resolveEmailProvider(envApi);
const invariantViolation = envApiInvariantViolation({
  ...envApi,
  EMAIL_PROVIDER: emailProvider,
  nodeEnv: runtimeNodeEnv(),
  runtimeMode: runtimeMode(),
});
if (invariantViolation !== null) {
  panic(invariantViolation);
}
if (
  envApi.REPORT_SPECS_DIR !== undefined &&
  !(
    existsSync(envApi.REPORT_SPECS_DIR) &&
    statSync(envApi.REPORT_SPECS_DIR).isDirectory()
  )
) {
  panic(
    `REPORT_SPECS_DIR does not point at a directory: ${envApi.REPORT_SPECS_DIR}`,
  );
}

const validatedEnv = {
  ...envDocumentProcessingWorker,
  ...envApi,
  EMAIL_PROVIDER: emailProvider,
  get API_FEATURE_ACCESS_GRANTS() {
    return envFeatureAccess.API_FEATURE_ACCESS_GRANTS;
  },
  set API_FEATURE_ACCESS_GRANTS(grants) {
    envFeatureAccess.API_FEATURE_ACCESS_GRANTS = grants;
  },
  get KILL_SWITCHES() {
    return envKillSwitches.KILL_SWITCHES;
  },
  set KILL_SWITCHES(overrides) {
    envKillSwitches.KILL_SWITCHES = overrides;
  },
};

// Read per call: local tests switch flags on the open-mode object.
bindDeploymentFlagReader((flag) => validatedEnv[flag]);
bindRateLimitBudgetReader(() => validatedEnv);
bindActionSizeLimitsReader(() => validatedEnv);

// Bun owns process.env and may expose it through a runtime proxy. Freeze the
// validated application boundary instead of mutating the runtime object.
if (!isLocalDevOpen()) {
  Object.freeze(validatedEnv);
}

export const env = validatedEnv;
