import { panic } from "better-result";

import { createServerEnv } from "@stll/env";

import { envBase } from "@/api/env-base";
import {
  documentProcessingEnvInvariantViolation,
  envDocumentProcessingWorkerServerSchema,
} from "@/api/env-document-processing-worker-schema";
import type { ProviderKeySettings } from "@/api/env-provider-key";
import { resolveConfigurationPlaceholders } from "@/api/lib/configuration-placeholders";
import { runtimeMode } from "@/api/runtime-mode";

const workerRuntimeEnv = resolveConfigurationPlaceholders({
  schema: envDocumentProcessingWorkerServerSchema,
  values: process.env,
});
if (workerRuntimeEnv.violation !== null) {
  panic(workerRuntimeEnv.violation);
}

const envDocumentProcessingWorkerSpecific = createServerEnv({
  server: envDocumentProcessingWorkerServerSchema,
  emptyStringAsUndefined: true,
  runtimeEnv: workerRuntimeEnv.runtimeEnv,
});

if (
  envDocumentProcessingWorkerSpecific.DOCUMENT_PROCESSING_CLAIM_MODE ===
  "leased"
) {
  if (envBase.DATABASE_RUNTIME_LOGIN === undefined) {
    panic("Leased claims require DATABASE_RUNTIME_LOGIN.");
  }
  if (envBase.S3_CREDENTIALS_PROVIDER !== "none") {
    panic("Leased claims require assigned storage reads only.");
  }
  // Check raw bindings independently of normalization. Even an empty binding
  // can deliver a credential on the next task revision.
  type Setting =
    | keyof typeof envBase
    | keyof typeof envDocumentProcessingWorkerSpecific
    | keyof ProviderKeySettings;
  const excluded = [
    "AI_CONFIG_ENCRYPTION_KEY",
    "API_FEATURE_ACCESS_GRANTS",
    "API_FEATURE_ACCESS_GRANTS_SSM_PARAMETER_NAME",
    "CONTENT_ENCRYPTION_KEY",
    "AUTH_DATABASE_LOGIN",
    "AUTH_DATABASE_PASSWORD",
    "PUBLIC_LAW_DATABASE_URL",
    "LOGS_OTLP_TOKEN",
    "POSTHOG_KEY",
    "REDIS_URL",
    "REDIS_USERNAME",
    "REDIS_PASSWORD",
    "S3_SCOPED_SIGNING_ROLE_ARN",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
  ] as const satisfies readonly Setting[];
  for (const key of excluded) {
    if (process.env[key] !== undefined) {
      panic(`Assigned readers cannot receive ${key}.`);
    }
  }
}

const invariantViolation = documentProcessingEnvInvariantViolation({
  leased:
    envDocumentProcessingWorkerSpecific.DOCUMENT_PROCESSING_CLAIM_MODE ===
    "leased",
  assignmentKey:
    envDocumentProcessingWorkerSpecific.DOCUMENT_PROCESSING_ASSIGNMENT_KEY,
  contentEncryptionKey:
    envDocumentProcessingWorkerSpecific.CONTENT_ENCRYPTION_KEY,
  redisUrl: envBase.REDIS_URL,
  runtimeMode: runtimeMode(),
  scheduledJobsMode: envDocumentProcessingWorkerSpecific.SCHEDULED_JOBS_MODE,
});
if (invariantViolation !== null) {
  panic(invariantViolation);
}

export const envDocumentProcessingWorker = {
  ...envBase,
  ...envDocumentProcessingWorkerSpecific,
};
