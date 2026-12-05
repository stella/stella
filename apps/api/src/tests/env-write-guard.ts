import { panic } from "better-result";
import { createRequire } from "node:module";
import path from "node:path";

import { envBaseServerSchema } from "../env-base-schema";
import { envDocumentProcessingWorkerServerSchema } from "../env-document-processing-worker-schema";
import { envFileDerivativeWorkerServerSchema } from "../env-file-derivative-worker-schema";
import { envPublicCorpusServerSchema } from "../env-public-corpus-schema";
import { envApiServerSchema } from "../env-schema";
import { converterSettingsSchema } from "../lib/files/converter-settings";

/**
 * The modules that parse `process.env` once, as they load, and the keys each
 * parses. A key one of them parsed is fixed for the module's lifetime: a later
 * `process.env` write never reaches it. Modules that read `process.env` per
 * call are absent. `env-write-guard.test.ts` binds this table to the `env*.ts`
 * modules that call `createEnv`.
 */
export const PARSED_ENVIRONMENT_OWNERS = {
  "env.ts": Object.keys(envApiServerSchema),
  "env-base.ts": Object.keys(envBaseServerSchema),
  "env-converter.ts": Object.keys(converterSettingsSchema),
  "env-db-load-gate.ts": [
    "DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER",
    "DB_LOAD_GATE_EBS_SIGNAL",
  ],
  "env-db-timeouts.ts": [
    "DATABASE_POOL_IDLE_TIMEOUT_S",
    "DATABASE_STATEMENT_TIMEOUT_MS",
  ],
  "env-document-processing-worker.ts": Object.keys(
    envDocumentProcessingWorkerServerSchema,
  ),
  "env-file-derivative-worker.ts": Object.keys(
    envFileDerivativeWorkerServerSchema,
  ),
  "env-public-corpus.ts": Object.keys(envPublicCorpusServerSchema),
} satisfies Record<string, readonly string[]>;

/**
 * Parsed keys a provider SDK also reads from `process.env` itself, by the
 * package that reads it: a fixture write reaches the SDK.
 */
export const DEPENDENCY_READ_ENVIRONMENT_KEYS = {
  ANTHROPIC_API_KEY: "@anthropic-ai/sdk",
  BEDROCK_API_KEY: "@tanstack/ai-bedrock",
  MISTRAL_API_KEY: "@tanstack/ai-mistral",
  OPENAI_API_KEY: "openai",
} as const;

/**
 * Keys a parsed environment owns that product code also reads from
 * `process.env` per call, so a fixture write still takes effect.
 * `env-write-guard.test.ts` derives this set from the source.
 */
export const SOURCE_READ_ENVIRONMENT_KEYS = [
  "COMPANIES_HOUSE_API_KEY",
  "CONTENT_ENCRYPTION_KEY",
  "DATABASE_URL",
  "DB_LOAD_GATE_EBS_SIGNAL",
  "DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER",
  "DOCUMENT_OCR_MODEL_DIR",
  "EDGAR_USER_AGENT",
  "INEGI_DENUE_API_TOKEN",
  "INGESTION_USER_AGENT",
  "MICROSOFT_AUTH_CLIENT_ID",
  "MICROSOFT_AUTH_TENANT_ID",
  "OPENAI_API_KEY",
  "SKIP_MIGRATION_CHECK",
  "SMOKE_SESSION_SECRET",
  "SOFT_LAW_FULL_TEXT_PERMITTED_SOURCES",
  "STELLA_COMMIT_SHA",
  "STELLA_OCR_PDF_FONT_PATH",
  "STELLA_VERSION",
  "STELLA_WORKER_DIR",
  "STELLA_YARA_RULES_DIR",
  "TEMPLATE_PACKS_CONTENT_DIR",
];

const LIVE_READ_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set([
  ...SOURCE_READ_ENVIRONMENT_KEYS,
  ...Object.keys(DEPENDENCY_READ_ENVIRONMENT_KEYS),
]);

const apiSourceRoot = path.join(import.meta.dir, "..");
// Bun lists every loaded module, ES modules included, in the require cache;
// an isolated test file starts from its own registry.
const loadedModules = createRequire(import.meta.url).cache;

/** The loaded module that already parsed `key`, if any. */
export const environmentOwnerThatParsed = (
  key: string,
  loaded: (modulePath: string) => boolean,
): string | undefined =>
  LIVE_READ_ENVIRONMENT_KEYS.has(key)
    ? undefined
    : Object.entries(PARSED_ENVIRONMENT_OWNERS).find(
        ([module, keys]) =>
          keys.includes(key) && loaded(path.join(apiSourceRoot, module)),
      )?.[0];

/**
 * Panics on a fixture write to a key a loaded environment module already
 * parsed: the write would change `process.env` and nothing else, so the test
 * would run on whatever configuration the module parsed instead.
 */
export const panicOnWriteAfterParse = (key: string) => {
  const owner = environmentOwnerThatParsed(
    key,
    (modulePath) => loadedModules[modulePath] !== undefined,
  );
  if (owner !== undefined) {
    panic(
      `${key} is written to process.env after src/${owner} parsed it, so the write never reaches the parsed configuration. Set it on the parsed object through the test-state helper (createTestState({ file, config: env }).setConfig("${key}", value)), or set it before any module parses the environment.`,
    );
  }
};
