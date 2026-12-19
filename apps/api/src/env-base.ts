import { panic } from "better-result";

/**
 * Base environment variables shared by all entrypoints
 * (API server, ingestion scripts, CLI tools).
 *
 * API-specific variables (auth, email, gotenberg, etc.) live in env.ts;
 * document-processing settings live in env-document-processing-worker.ts;
 * log export and analytics settings live in env-telemetry.ts. Scripts that
 * only need DB + S3 should import from here to avoid requiring the full API
 * env.
 */
import { createServerEnv } from "@stll/env";
import { secretExampleInvariantViolation } from "@stll/runtime-mode";

import { authenticationPoolSettings, resolveDatabaseUrl } from "@/api/db-url";
import {
  envBaseInvariantViolation,
  envBaseServerSchema,
  resolveApiEnvironmentPlaceholders,
} from "@/api/env-base-schema";
import { resolveCorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import { resolveCorpusMemberLayout } from "@/api/lib/legal-search/corpus-member-layout";
import { runtimeMode } from "@/api/runtime-mode";

// parser-output-unchanged: startup refuses example credentials; no parser output depends on it.
const exampleViolation = secretExampleInvariantViolation({
  values: process.env,
  runtimeMode: runtimeMode(),
});
if (exampleViolation !== null) {
  panic(exampleViolation);
}

const baseRuntimeEnv = resolveApiEnvironmentPlaceholders({
  schema: envBaseServerSchema,
  values: process.env,
});
if (baseRuntimeEnv.violation !== null) {
  panic(baseRuntimeEnv.violation);
}

export const envBase = createServerEnv({
  server: envBaseServerSchema,
  emptyStringAsUndefined: true,
  runtimeEnv: {
    ...baseRuntimeEnv.runtimeEnv,
    ...authenticationPoolSettings(baseRuntimeEnv.runtimeEnv),
    DATABASE_URL: resolveDatabaseUrl(baseRuntimeEnv.runtimeEnv),
  },
});

const invariantViolation = envBaseInvariantViolation({
  ...envBase,
  runtimeMode: runtimeMode(),
});
if (invariantViolation !== null) {
  panic(invariantViolation);
}

/**
 * The single corpus-storage value consumed across the codebase. Derived from
 * CORPUS_STORAGE_MODE, falling back to the legacy boolean; read per call so a
 * test sets the mode on `envBase` instead of before this module loads.
 */
export const corpusStorageMode = () =>
  resolveCorpusStorageMode({
    mode: envBase.CORPUS_STORAGE_MODE,
    legacyEnabled: envBase.CORPUS_STORAGE_ENABLED,
  });

/**
 * How an ingestion batch lays its corpus payloads out. Unset keeps the
 * single-object layout every deployment runs today. Read per call, like
 * {@link corpusStorageMode}.
 */
export const corpusMemberLayout = () =>
  resolveCorpusMemberLayout(envBase.CORPUS_MEMBER_LAYOUT);
