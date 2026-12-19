import { panic } from "better-result";

/**
 * Log export and product analytics settings, apart from the base environment.
 *
 * The logger and analytics capture are imported by pure planners that also
 * run as offline commands with no database or storage settings; reading these
 * few optional variables here keeps such a command bootable. The values are
 * the base schema's own, refused and resolved the same way.
 */
import { createServerEnv } from "@stll/env";
import { secretExampleInvariantViolation } from "@stll/runtime-mode";

import { envBaseServerSchema } from "@/api/env-base-schema";
import { resolveConfigurationPlaceholders } from "@/api/lib/configuration-placeholders";
import { runtimeMode } from "@/api/runtime-mode";

const envTelemetryServerSchema = {
  DEPLOY_ENVIRONMENT: envBaseServerSchema.DEPLOY_ENVIRONMENT,
  LOGS_OTLP_URL: envBaseServerSchema.LOGS_OTLP_URL,
  LOGS_OTLP_TOKEN: envBaseServerSchema.LOGS_OTLP_TOKEN,
  POSTHOG_KEY: envBaseServerSchema.POSTHOG_KEY,
  POSTHOG_HOST: envBaseServerSchema.POSTHOG_HOST,
  POSTHOG_LOCAL_DEBUG: envBaseServerSchema.POSTHOG_LOCAL_DEBUG,
};

const exampleViolation = secretExampleInvariantViolation({
  values: process.env,
  runtimeMode: runtimeMode(),
});
if (exampleViolation !== null) {
  panic(exampleViolation);
}

const resolved = resolveConfigurationPlaceholders({
  schema: envTelemetryServerSchema,
  values: process.env,
});
if (resolved.violation !== null) {
  panic(resolved.violation);
}

export const envTelemetry = createServerEnv({
  server: envTelemetryServerSchema,
  emptyStringAsUndefined: true,
  runtimeEnv: resolved.runtimeEnv,
});
