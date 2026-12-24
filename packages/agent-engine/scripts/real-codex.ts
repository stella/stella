import { writeFileSync } from "node:fs";
import path from "node:path";

/**
 * What the tests against a real Codex share: which one they run, and a
 * configuration under which it reaches nothing but 127.0.0.1.
 */

export const codexOnPath = Bun.which("codex");

/**
 * The CLIs CI installed for this run (`scripts/ci-harness-clis.sh`), each as
 * `<name>@<version>`; empty anywhere else.
 */
export const installedForTests = process.env["STELLA_REAL_HARNESS_CLIS"] ?? "";

/** Whether a missing Codex fails its tests instead of skipping them. */
export const codexRequired = installedForTests.includes("codex@");

/** No bundled model: Codex offers it every tool as a plain function. */
export const LOCAL_MODEL = "stella-local";

/**
 * The only provider is the one at `baseUrl`, which needs no sign-in, and a
 * failed request is not sent again. Codex keeps credentials in its home alone,
 * so it never asks the operating system's credential store.
 */
export const writeLocalCodexConfig = (codexHome: string, baseUrl: string) => {
  writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      `model = "${LOCAL_MODEL}"`,
      'model_provider = "local"',
      'cli_auth_credentials_store = "file"',
      'mcp_oauth_credentials_store = "file"',
      "[model_providers.local]",
      'name = "local"',
      `base_url = "${baseUrl}"`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "request_max_retries = 0",
      "stream_max_retries = 0",
    ].join("\n"),
  );
};

/** Any other host is behind a proxy that refuses. */
export const LOOPBACK_ONLY = {
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
} as const;
