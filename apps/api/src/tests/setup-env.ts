import { guardEnvWrites } from "@stll/test-state/env-write-guard";

import { envApiServerSchema } from "../env-schema";
import { panicOnUnlistedEnvironmentWrite } from "./env-write-guard";
import { configureTestDatabaseEnvironment } from "./test-database-environment";

// Preserve configured providers while preventing inherited credentials from
// authenticating an unmocked model call. Derive coverage from the env owner.
const nonModelServiceKeys = new Set([
  "TAVILY_API_KEY",
  "JINA_API_KEY",
  "COMPANIES_HOUSE_API_KEY",
  "HOSTED_USAGE_PROVIDER_API_KEY",
  "AGENT_SANDBOX_HARNESS_API_KEY",
]);
// Also satisfies the WIF region schema, without naming a real AWS region.
const providerCredentialPlaceholder = "stella-test-provider-credential-0";
for (const name of Object.keys(envApiServerSchema)) {
  const isModelCredential =
    (name.endsWith("_API_KEY") && !nonModelServiceKeys.has(name)) ||
    name.startsWith("GOOGLE_AI_API_KEY_") ||
    name.startsWith("OPENROUTER_WIF_");
  // An empty value means unconfigured (the env owner parses it as absent).
  const value = process.env[name];
  if (isModelCredential && value !== undefined && value !== "") {
    process.env[name] = providerCredentialPlaceholder;
  }
}

// Postgres fixtures are non-RDS: resolve telemetry before any env owner loads.
if (
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" ||
  process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true"
) {
  process.env["DB_LOAD_GATE_EBS_SIGNAL"] = "disabled";
  delete process.env["DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER"];
}

configureTestDatabaseEnvironment(process.env);
// The API suites and the tooling that loads the API graph (catalog export,
// route guards) exercise local development capabilities, which require an
// explicit runtime opt-in. `bun test` already sets NODE_ENV=test. A test of
// strict behaviour switches the mode through `setRuntimeModeForTesting`.
process.env["DEPLOY_ENVIRONMENT"] ??= "development";
process.env.NODE_ENV ??= "development";
process.env["STELLA_LOCAL_DEV"] ??= "1";
process.env["S3_ENDPOINT"] ??= "http://localhost:9000";
process.env["S3_BUCKET"] ??= "stella";
process.env["S3_REGION"] ??= "us-east-1";
// RustFS development credentials from docker-compose.yml. Tests that build
// an S3 client (Bun or SDK v3) need these even when they only sign
// URLs in memory and never hit S3. `S3_CREDENTIALS_PROVIDER` is left
// at its default `auto` so the credential-resolution tests in
// `s3.test.ts` (which mock ECS/IMDS responses) still exercise the
// real resolver path.
process.env["S3_ACCESS_KEY_ID"] ??= "stella-rustfs-dev";
process.env["S3_SECRET_ACCESS_KEY"] ??= "stella-rustfs-dev-secret";

// Bun auto-loads the developer-local (gitignored) apps/api/.env into
// `bun test`. Real social-provider credentials there flip the auth
// capabilities endpoint to `available` and break the hermetic
// "unavailable when not configured" test in
// handlers/auth/metadata.test.ts. Force the unconfigured baseline; no
// test needs live provider credentials.
delete process.env["GOOGLE_AUTH_CLIENT_ID"];
delete process.env["GOOGLE_AUTH_CLIENT_SECRET"];
delete process.env["MICROSOFT_AUTH_CLIENT_ID"];
delete process.env["MICROSOFT_AUTH_CLIENT_SECRET"];
delete process.env["MICROSOFT_AUTH_TENANT_ID"];
delete process.env["APPLE_AUTH_CLIENT_ID"];
delete process.env["APPLE_AUTH_TEAM_ID"];
delete process.env["APPLE_AUTH_KEY_ID"];
delete process.env["APPLE_AUTH_PRIVATE_KEY"];
// Same leak, different blast radius: a developer .env that turns corpus
// object storage on sends ingestion tests down the real S3 write path, where
// they fail against a bucket the test runner has never created. Tests assert
// on the Postgres copy, so force the mode off rather than leaving hermeticity
// to whatever each machine happens to have configured.
delete process.env["CORPUS_STORAGE_MODE"];
delete process.env["CORPUS_MEMBER_LAYOUT"];
delete process.env["CORPUS_STORAGE_ENABLED"];
delete process.env["CORPUS_INDEX_Q09_ENDPOINT"];
delete process.env["CORPUS_INDEX_Q09_SEARCH_ENDPOINT"];
delete process.env["CORPUS_INDEX_Q09_INGEST_TOPOLOGY"];
delete process.env["LEGAL_SEARCH_PROVIDER"];
// A developer case-law database URL disables the local corpus-index endpoint
// through the production invariant. Unit tests stub the index transport and
// require that endpoint only to build request URLs, so keep both sides local.
delete process.env["PUBLIC_LAW_DATABASE_URL"];
delete process.env["PUBLIC_LAW_DATABASE_POOL_MAX"];

// A fixed key so suites run the real AES-GCM content encryption instead of a
// module mock; the value is test-only and derives per-organization keys the
// same way production does.
process.env["CONTENT_ENCRYPTION_KEY"] ??= "0123456789abcdef".repeat(4);

process.env["REDIS_URL"] ??= "redis://localhost:6379";
process.env["BETTER_AUTH_SECRET"] ??= "x".repeat(32);
process.env["BETTER_AUTH_URL"] ??= "http://localhost:3001";
process.env["EMAIL_PROVIDER"] ??= "smtp";
process.env["SMTP_HOST"] ??= "localhost";
process.env["SMTP_PORT"] ??= "1025";
process.env["TRANSACTIONAL_EMAIL_FROM"] ??= "test@example.com";
process.env["FRONTEND_URL"] ??= "http://localhost:3000";
process.env["OUTLOOK_ADDIN_ORIGIN"] ??= "https://outlook.stella.example";
// Never reached by tests: corpus-index tests stub global fetch and only
// assert on the request contract.
process.env["CORPUS_INDEX_Q09_ENDPOINT"] ??= "http://localhost:7290";
process.env["CORPUS_INDEX_Q09_SEARCH_ENDPOINT"] ??= "http://localhost:7291";
// The local and CI engines are one node: its router and only ingester share a
// process. Tests of another topology set it themselves.
process.env["CORPUS_INDEX_Q09_INGEST_TOPOLOGY"] ??= "single_ingester";
process.env["GOTENBERG_URL"] ??= "http://localhost:3002";
process.env["GOTENBERG_USERNAME"] ??= "test";
process.env["GOTENBERG_PASSWORD"] ??= "test";
// The web chat modules the chat harness loads parse the web environment as
// they load; these match `apps/web/src/test-setup.ts`.
process.env["VITE_API_URL"] ??= "http://localhost:3001";
process.env["VITE_DOCUMENTS_BUCKET"] ??= "stella";
process.env["VITE_DOCUMENTS_ENDPOINT"] ??= "http://localhost:9000";

// The writes above precede every parse. From here on a fixture write panics
// unless its key has a per-call reader listed: otherwise it could change only
// `process.env`, never the configuration the test runs on.
guardEnvWrites(panicOnUnlistedEnvironmentWrite);
