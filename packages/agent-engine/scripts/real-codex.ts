import { panic } from "better-result";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * What the tests against a real Codex share: which one they run, homes that
 * are never the developer's, and a configuration under which it reaches
 * nothing but 127.0.0.1.
 */

const named = Bun.which("codex");

/** By its real path, as the desktop app starts it. */
export const codexOnPath = named === null ? null : realpathSync(named);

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
 * so it never asks the operating system's credential store. `features` turns
 * on features of Codex by name; `settings` are further top-level lines.
 */
export const writeLocalCodexConfig = (
  codexHome: string,
  baseUrl: string,
  features: readonly string[] = [],
  settings: readonly string[] = [],
) => {
  writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      `model = "${LOCAL_MODEL}"`,
      'model_provider = "local"',
      'cli_auth_credentials_store = "file"',
      'mcp_oauth_credentials_store = "file"',
      ...settings,
      "[model_providers.local]",
      'name = "local"',
      `base_url = "${baseUrl}"`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "request_max_retries = 0",
      "stream_max_retries = 0",
      "[features]",
      ...features.map((feature) => `${feature} = true`),
    ].join("\n"),
  );
};

/** Any other host is behind a proxy that refuses. */
export const LOOPBACK_ONLY = {
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
} as const;

type CodexHomes = { home: string; codexHome: string };

/** The whole environment of a real Codex: nothing of the developer's homes. */
export const codexEnvironment = ({ home, codexHome }: CodexHomes) => ({
  PATH: process.env["PATH"] ?? "",
  HOME: home,
  CODEX_HOME: codexHome,
  ...LOOPBACK_ONLY,
});

/** Runs one command of the Codex on PATH to its end, in a new empty home. */
export const runCodex = (...args: readonly string[]) => {
  const executable = codexOnPath ?? panic("Codex is not on PATH");
  // Codex may read and write its home whatever it is asked.
  const home = mkdtempSync(path.join(tmpdir(), "stella-codex-command-"));
  try {
    return Bun.spawnSync([executable, ...args], {
      env: codexEnvironment({ home, codexHome: home }),
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};
