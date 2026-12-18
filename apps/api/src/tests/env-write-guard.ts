import { panic } from "better-result";

/**
 * Code that reads an environment key from `process.env` each time it runs,
 * so a test's write still reaches it. A `source` or `dependency` reader is the
 * exported function `symbol` of `file` (relative to `apps/api` or to the
 * installed package); `env-write-guard.test.ts` writes two values and calls it
 * after each. An `observed` reader is the runtime or a client the test drives
 * as production does.
 */
type EnvironmentReader =
  | { readonly type: "source"; readonly file: string; readonly symbol: string }
  | {
      readonly type: "dependency";
      readonly package: string;
      readonly version: string;
      readonly file: string;
      readonly symbol: string;
    }
  | { readonly type: "observed"; readonly reader: string };

const euCompletionTick = {
  type: "source",
  file: "src/env-eu-completion.ts",
  symbol: "readEuCompletionTickEnvironment",
} as const;
const replayTick = {
  type: "source",
  file: "src/env-replay.ts",
  symbol: "readReplayTickEnvironment",
} as const;
const openAIClient = {
  type: "dependency",
  package: "@tanstack/openai-base",
  version: "1.2.1",
  file: "dist/esm/client/client.js",
  symbol: "createOpenAIClient",
} as const;
const BUSINESS_REGISTRY_DISPATCH = "src/lib/business-registries/dispatch.ts";
const RUNTIME_WORKER_PATH = "src/lib/runtime-worker-path.ts";

/**
 * The only environment keys a test may write once the preload has set the
 * environment up, each with its per-call reader. Any other key is parsed once
 * or not read at all, so a write would leave the configuration the test runs
 * on unchanged; `env-write-guard.test.ts` checks every cited reader.
 */
export const WRITABLE_ENVIRONMENT_KEYS = {
  // @aws-sdk/client-bedrock-runtime: a BedrockRuntimeClient reads it at its
  // first request and keeps that endpoint. The Bedrock adapter builds its
  // client on its first request, and model resolution builds an adapter per
  // call, so a write before a turn's model is resolved reaches that turn.
  AWS_ENDPOINT_URL_BEDROCK_RUNTIME: {
    type: "observed",
    reader:
      "@aws-sdk/client-bedrock-runtime BedrockRuntimeClient first request",
  },
  // src/env-eu-completion.ts:readEuCompletionTickEnvironment
  CASE_LAW_EU_COMPLETION_ENABLED: euCompletionTick,
  CASE_LAW_EU_COMPLETION_KILL_SWITCH: euCompletionTick,
  CASE_LAW_EU_COMPLETION_MAX_ROWS: euCompletionTick,
  CASE_LAW_EU_COMPLETION_MODE: euCompletionTick,
  // src/env-parsed-input-state-backfill.ts:readParsedInputStateBackfillEnvironment
  CASE_LAW_PARSED_INPUT_STATE_BACKFILL_KILL_SWITCH: {
    type: "source",
    file: "src/env-parsed-input-state-backfill.ts",
    symbol: "readParsedInputStateBackfillEnvironment",
  },
  // src/env-replay.ts:readReplayTickEnvironment
  CASE_LAW_REPLAY_DISABLED_SOURCES: replayTick,
  CASE_LAW_REPLAY_ENABLED: replayTick,
  CASE_LAW_REPLAY_KILL_SWITCH: replayTick,
  // src/lib/business-registries/dispatch.ts:requireCompaniesHouseApiKey
  COMPANIES_HOUSE_API_KEY: {
    type: "source",
    file: BUSINESS_REGISTRY_DISPATCH,
    symbol: "requireCompaniesHouseApiKey",
  },
  // src/lib/business-registries/dispatch.ts:requireEdgarUserAgent
  EDGAR_USER_AGENT: {
    type: "source",
    file: BUSINESS_REGISTRY_DISPATCH,
    symbol: "requireEdgarUserAgent",
  },
  // src/lib/business-registries/dispatch.ts:requireDenueApiToken
  INEGI_DENUE_API_TOKEN: {
    type: "source",
    file: BUSINESS_REGISTRY_DISPATCH,
    symbol: "requireDenueApiToken",
  },
  // @tanstack/openai-base@1.2.1 dist/esm/client/client.js:createOpenAIClient,
  // which reads it whenever a client is built without an apiKey
  OPENAI_API_KEY: openAIClient,
  // @tanstack/openai-base@1.2.1 dist/esm/client/client.js:createOpenAIClient,
  // which reads it whenever a client is built without a baseURL
  OPENAI_BASE_URL: openAIClient,
  // @tanstack/openai-base@1.2.1 dist/esm/client/client.js:createOpenAIClient,
  // which reads these whenever a client is built without the matching option
  OPENAI_CUSTOM_HEADERS: openAIClient,
  OPENAI_LOG: openAIClient,
  OPENAI_ORG_ID: openAIClient,
  OPENAI_PROJECT_ID: openAIClient,
  // @tanstack/ai-openrouter@1.2.0 dist/esm/client/http.js:createCaller, whose
  // caller picks its debug logger on every request
  OPENROUTER_DEBUG: {
    type: "dependency",
    package: "@tanstack/ai-openrouter",
    version: "1.2.0",
    file: "dist/esm/client/http.js",
    symbol: "createCaller",
  },
  // src/lib/version.ts:resolveStamp
  RAILWAY_GIT_COMMIT_SHA: {
    type: "source",
    file: "src/lib/version.ts",
    symbol: "resolveStamp",
  },
  // src/env-soft-law.ts:readSoftLawFullTextPermittedSources
  SOFT_LAW_FULL_TEXT_PERMITTED_SOURCES: {
    type: "source",
    file: "src/env-soft-law.ts",
    symbol: "readSoftLawFullTextPermittedSources",
  },
  // src/lib/runtime-worker-path.ts:runtimeOcrPdfFontPath
  STELLA_OCR_PDF_FONT_PATH: {
    type: "source",
    file: RUNTIME_WORKER_PATH,
    symbol: "runtimeOcrPdfFontPath",
  },
  // src/lib/runtime-worker-path.ts:runtimeWorkerDir
  STELLA_WORKER_DIR: {
    type: "source",
    file: RUNTIME_WORKER_PATH,
    symbol: "runtimeWorkerDir",
  },
  // src/lib/runtime-worker-path.ts:runtimeYaraRulesDir
  STELLA_YARA_RULES_DIR: {
    type: "source",
    file: RUNTIME_WORKER_PATH,
    symbol: "runtimeYaraRulesDir",
  },
  // Bun: assigning `process.env.TZ` resets the local time zone at once.
  TZ: { type: "observed", reader: "Bun local-time Date methods" },
} as const satisfies Record<string, EnvironmentReader>;

/**
 * Panics on a fixture write to an environment key with no per-call reader
 * listed: the write would change `process.env` and nothing else, so the test
 * would run on whatever configuration was parsed instead.
 */
export const panicOnUnlistedEnvironmentWrite = (key: string) => {
  if (!Object.hasOwn(WRITABLE_ENVIRONMENT_KEYS, key)) {
    panic(
      `${key} is written to process.env during a test, where the write never reaches a configuration parsed from it. Set it on the parsed object through the test-state helper (createTestState({ file, config: env }).setConfig("${key}", value)), or set it in src/tests/setup-env.ts before any module parses the environment. If code reads ${key} from process.env on every call, list that reader in WRITABLE_ENVIRONMENT_KEYS (src/tests/env-write-guard.ts).`,
    );
  }
};
