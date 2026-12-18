import { panic } from "better-result";

import { createServerEnv } from "@stll/env";

import { envBase } from "@/api/env-base";
import {
  documentProcessingEnvInvariantViolation,
  envDocumentProcessingWorkerServerSchema,
} from "@/api/env-document-processing-worker-schema";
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
    "leased" &&
  envBase.DATABASE_RUNTIME_LOGIN === undefined
) {
  panic("Leased claims require DATABASE_RUNTIME_LOGIN.");
}

if (
  envDocumentProcessingWorkerSpecific.DOCUMENT_PROCESSING_CLAIM_MODE ===
    "leased" &&
  (envBase.S3_CREDENTIALS_PROVIDER !== "none" ||
    envBase.S3_SCOPED_SIGNING_ROLE_ARN ||
    envBase.S3_ACCESS_KEY_ID ||
    envBase.S3_SECRET_ACCESS_KEY)
) {
  panic("Leased claims require assigned storage reads only.");
}

if (
  envDocumentProcessingWorkerSpecific.DOCUMENT_PROCESSING_CLAIM_MODE ===
    "leased" &&
  (envBase.REDIS_USERNAME !== undefined || envBase.REDIS_PASSWORD !== undefined)
) {
  panic("Assigned readers cannot receive queue credentials.");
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
