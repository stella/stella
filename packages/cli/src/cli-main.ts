// Application shell for the `stella` CLI (spec 051), loaded by the `cli.ts`
// entry point once its dependencies resolve. Startup builds the command
// tree from the baked-in `generatedRouteMap` (instant, offline); the runtime
// path (S5.3) swaps in a validated cached-listings tree only when a fetched
// `tools/list` has diverged, and refreshes the per-origin cache behind the
// fail-closed trust boundary (S5.5). `stella auth *` (Phase 2) resolves its own
// server from flags and is the one moment the cache is force-refreshed.

import { run } from "@stricli/core";
import type { StricliProcess } from "@stricli/core";
import { Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import {
  actionAdmissionRefusalOutput,
  type CliActionAdmissionRefusal,
} from "./action-admission-refusal.js";
import { resolveEffectiveGrants } from "./auth/command-scopes.js";
import { defaultConfigDir } from "./auth/config-dir.js";
import {
  findDefaultCredential,
  readCredentialFile,
} from "./auth/credential-store.js";
import { resolveAccessToken } from "./auth/resolve-access-token.js";
import { resolveServerUrl } from "./auth/server-resolution.js";
import { buildApp } from "./build-cli-tree.js";
import {
  bindCapabilityCatalog,
  capabilityCatalogUnreadReason,
} from "./capability-catalog-session.js";
import { normalizeProcessExitCode } from "./cli-exit-code.js";
import { buildVersionNudge } from "./cli-version-nudge.js";
import {
  checkCommandCompatibility,
  commandNeedsCompatibility,
} from "./command-compatibility.js";
import {
  argumentsBeforeTerminator,
  commandNeedsRegistry,
} from "./command-locality.js";
import { HOME, STELLA_API_KEY, XDG_CACHE_HOME } from "./env.js";
import type { CallerFeatureAccess } from "./feature-command-projection.js";
import { CLI_VERSION } from "./generated/cli-version.js";
import { generatedRouteMap } from "./generated/route-map.js";
import { detectInstallChannel, upgradeCommandFor } from "./install-channel.js";
import { buildsCapabilityCommands } from "./live-capability-catalog.js";
import { reportFatalError } from "./main-error-boundary.js";
import { EXIT_CODES, resolveMcpErrorCodeExit } from "./mcp-constants.js";
import { preparseServerFlag } from "./preparse-server-flag.js";
import { cachePathFor, readCacheFile } from "./registry-cache.js";
import { removedCommandError } from "./registry-drift.js";
import { refreshRegistryWithDiagnostics } from "./registry-refresh-output.js";
import type {
  CapabilityCatalogState,
  CurrentRegistry,
} from "./registry-refresh.js";
import {
  discardRegistryProjection,
  resolveCommandTree,
} from "./registry-refresh.js";
import { timingEnd } from "./timing.js";
import {
  capabilityCommandUnavailableCause,
  commandUnavailableExitCode,
  commandUnavailableMessage,
  resolveCommandUnavailableCause,
} from "./unavailable-command.js";

const resolvePreamble = async (
  serverFlag: string | undefined,
): Promise<{
  configDir: string;
  serverUrl: string | undefined;
  token: string | undefined;
}> => {
  const configDir = defaultConfigDir();
  if (["update", "doctor"].includes(process.argv[2] ?? "")) {
    return { configDir, serverUrl: undefined, token: undefined };
  }
  const serverUrlResult = await resolveServerUrl({
    configDir,
    flagValue: serverFlag,
  });
  const serverUrl = Result.isOk(serverUrlResult)
    ? serverUrlResult.value
    : undefined;
  if (serverUrl === undefined) {
    return { configDir, serverUrl: undefined, token: undefined };
  }

  const argv = process.argv.slice(2);
  if (!commandNeedsCompatibility(argv)) {
    // Authenticated domain help uses the caller's current feature projection.
    // Without credentials it remains local; with credentials, discovery must
    // precede token refresh and the registry request just as for execution.
    const projectsCallerHelp =
      commandNeedsRegistry(argv) &&
      argumentsBeforeTerminator(argv).some((arg) =>
        ["--help", "-h", "--schema"].includes(arg),
      );
    if (
      !projectsCallerHelp ||
      (!STELLA_API_KEY &&
        findDefaultCredential(
          await readCredentialFile(configDir),
          serverUrl,
        ) === undefined)
    ) {
      return { configDir, serverUrl, token: undefined };
    }
  }
  const compatibility = await checkCommandCompatibility({
    serverUrl,
    env: { HOME, XDG_CACHE_HOME },
    now: Temporal.Now.instant().epochMilliseconds,
  });
  if (Result.isError(compatibility)) {
    const channel = await detectInstallChannel({ configDir });
    process.stderr.write(
      `${compatibility.error.message.replace(/\s+/gu, " ")} ${Result.isError(channel) ? channel.error.message : `Run ${upgradeCommandFor(channel.value)}.`}\n`,
    );
    process.exitCode = EXIT_CODES.validation;
    return { configDir, serverUrl, token: undefined };
  }

  // The single choke point where a stored credential becomes a request token:
  // an expired/near-expiry access token is refreshed (and the rotation
  // persisted) before use, so a valid refresh token keeps commands working
  // without a re-login. A refresh failure (or no credential) yields no token,
  // so the command path's established "Not signed in" / exit-`auth` contract
  // still applies, and the startup registry refresh below is skipped rather
  // than firing a doomed request that 401-warns on a stale token.
  const tokenStarted = performance.now();
  const resolved = await resolveAccessToken({ configDir, serverUrl });
  timingEnd("token-load-refresh", tokenStarted);
  if (resolved.status === "refresh-failed") {
    // Surface the specific reason (e.g. "no refresh token, run `stella auth
    // login` again") instead of letting the command path's generic "Not
    // signed in" message stand in for it.
    process.stderr.write(`${resolved.error.message}\n`);
  }
  if (resolved.status === "ok" && resolved.persistWarning !== undefined) {
    // The refresh succeeded but couldn't be saved to disk (read-only config
    // dir, full disk); the token below is still valid for this command.
    process.stderr.write(`${resolved.persistWarning}\n`);
  }
  const token = resolved.status === "ok" ? resolved.token : undefined;
  return { configDir, serverUrl, token };
};

// SAFETY: Node's `process.exitCode` type allows an explicit `undefined`
// value (not just "absent"), which conflicts with stricli's own
// `StricliProcess.exitCode?: string | number | null` under this package's
// `exactOptionalPropertyTypes`. The real process object satisfies
// `StricliProcess` at runtime regardless (it has every field stricli reads
// or writes); this is a type-only mismatch between two independently-typed
// libraries, not an actual runtime risk. Passing the real `process` (rather
// than a constructed stand-in) matters: stricli sets `context.process.exitCode`
// on it directly, and that must land on the process that is actually exiting.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY comment above
const stricliProcess = process as unknown as StricliProcess & typeof process;

const refuseAdmission = (
  refusal: CliActionAdmissionRefusal,
  argv: readonly string[],
): void => {
  const outputIndex = argv.indexOf("--output");
  const format =
    argv.includes("--json") ||
    argv.includes("--output=json") ||
    argv.includes("--output=jsonl") ||
    (outputIndex !== -1 &&
      (argv.at(outputIndex + 1) === "json" ||
        argv.at(outputIndex + 1) === "jsonl"))
      ? "json"
      : "table";
  process.stderr.write(actionAdmissionRefusalOutput({ refusal, format }));
  process.exitCode = resolveMcpErrorCodeExit(refusal.code) ?? EXIT_CODES.server;
};

const isVersionAdmissionExempt = (argv: readonly string[]): boolean => {
  const commandArguments = argumentsBeforeTerminator(argv);
  return (
    argv.length === 0 ||
    commandArguments.includes("--help") ||
    commandArguments.includes("-h") ||
    commandArguments.includes("--version") ||
    commandArguments.at(0) === "help" ||
    commandArguments.at(0) === "update" ||
    commandArguments.at(0) === "doctor"
  );
};

const cachedUnsupportedLine = async ({
  serverUrl,
  cacheEnv,
  updateCommand,
}: {
  serverUrl: string;
  updateCommand: string;
  cacheEnv: { XDG_CACHE_HOME: string | undefined; HOME: string | undefined };
}): Promise<string | undefined> => {
  const cachedRead = await readCacheFile(cachePathFor(serverUrl, cacheEnv));
  if (cachedRead.status === "unavailable") {
    return undefined;
  }
  const cached = cachedRead.file;
  const policy = buildVersionNudge({
    updateCommand,
    current: CLI_VERSION,
    latest: cached.cliLatest,
    minimum: cached.cliMinimum,
    lastNudged: cached.lastNudgedVersion,
  });
  return policy.unsupported === true ? policy.line : undefined;
};

/** The catalog digest this process's capability calls carry, or why there is none. */
const capabilitySession = ({
  catalog,
  localBatchValidation,
  signedIn,
  discard,
}: {
  catalog: CapabilityCatalogState | undefined;
  localBatchValidation: boolean;
  signedIn: boolean;
  discard: () => Promise<void>;
}): Parameters<typeof bindCapabilityCatalog>[0] => {
  if (catalog?.status === "loaded") {
    return { status: "bound", digest: catalog.catalog.digest, discard };
  }
  if (catalog?.status === "advertised") {
    return { status: "bound", digest: catalog.digest, discard };
  }
  return {
    status: "unavailable",
    reason:
      catalog?.reason ??
      capabilityCatalogUnreadReason({ localBatchValidation, signedIn }),
  };
};

/**
 * Binds the catalog this process built its commands from, and returns it:
 * a stale refusal discards the cached projection that would rebuild them.
 */
const bindCapabilitySession = ({
  registry,
  capabilityProblem,
  localBatchValidation,
  configDir,
  serverUrl,
  token,
}: {
  registry: CurrentRegistry | undefined;
  capabilityProblem: string | undefined;
  localBatchValidation: boolean;
  configDir: string;
  serverUrl: string | undefined;
  token: string | undefined;
}): CapabilityCatalogState | undefined => {
  const catalog: CapabilityCatalogState | undefined =
    capabilityProblem === undefined
      ? registry?.capabilityCatalog
      : { status: "unavailable", reason: capabilityProblem };
  bindCapabilityCatalog(
    capabilitySession({
      catalog,
      localBatchValidation,
      signedIn: token !== undefined,
      discard: async () => {
        if (serverUrl !== undefined && token !== undefined) {
          await discardRegistryProjection({
            configDir,
            serverOrigin: serverUrl,
            token,
          });
        }
      },
    }),
  );
  return catalog;
};

/** A local `batch --dry-run` validates offline: it resolves no server or credential. */
const resolveLaunchPreamble = async (
  serverFlag: ReturnType<typeof preparseServerFlag>,
  localBatchValidation: boolean,
) =>
  localBatchValidation
    ? { configDir: defaultConfigDir(), serverUrl: undefined, token: undefined }
    : await resolvePreamble(serverFlag);

const main = async (): Promise<void> => {
  timingEnd(
    "process-start-to-main",
    performance.now() - process.uptime() * 1000,
  );
  const argv = process.argv.slice(2);
  const isAuthLogin = argv.at(0) === "auth" && argv.at(1) === "login";
  // Purely local commands (`--help`, `auth whoami`, `tools list`, ...) read no
  // server registry, so they must not pay the `tools/list` round-trip; only a
  // command that consumes the command tree triggers the pre-dispatch refresh.
  const needsRegistry = commandNeedsRegistry(argv);
  const localBatchValidation =
    argv.at(0) === "batch" && argv.includes("--dry-run");
  // A named slice of the env (read through `env.ts`) so the cache module never
  // touches the full `ProcessEnv` (whose index signature would not narrow to
  // `CacheEnv`).
  const cacheEnv = { XDG_CACHE_HOME, HOME };
  // `--server` is parsed by every command, but it has to be read here too: the
  // origin (and the credential bound to it) is resolved before stricli
  // dispatches, so an argv scan is what makes the flag work on every command
  // rather than only on the ones that resolve a server themselves.
  const serverFlag = preparseServerFlag(argv);
  const { configDir, serverUrl, token } = await resolveLaunchPreamble(
    serverFlag,
    localBatchValidation,
  );
  if (process.exitCode !== undefined && process.exitCode !== 0) {
    return;
  }
  const channel = await detectInstallChannel({ configDir });
  if (Result.isError(channel)) {
    process.stderr.write(`${channel.error.message}\n`);
    process.exitCode = EXIT_CODES.validation;
    return;
  }
  const updateCommand = upgradeCommandFor(channel.value);
  const versionExempt = isVersionAdmissionExempt(argv);
  let unsupportedLine: string | undefined;

  // Use a trusted caller projection within its short TTL; fetch on a cache
  // miss. Transport or trust failures warn and fall back to the built-in tree.
  let currentRegistry: CurrentRegistry | undefined;
  let featureAccess: CallerFeatureAccess | undefined;
  if (serverUrl !== undefined && token !== undefined && needsRegistry) {
    const registryStarted = performance.now();
    const outcome = await refreshRegistryWithDiagnostics({
      updateCommand,
      serverOrigin: serverUrl,
      token,
      env: cacheEnv,
      configDir,
      loadCapabilityCatalog: buildsCapabilityCommands({
        argv,
        tree: generatedRouteMap,
      }),
    });
    timingEnd("registry-load-refresh", registryStarted);
    if (outcome.status === "refreshed") {
      featureAccess = outcome.featureAccess;
      currentRegistry = outcome.registry;
      if (outcome.unsupported === true) {
        unsupportedLine = outcome.nudge;
      }
    }
    if (outcome.status === "incompatible") {
      process.stderr.write(`${commandUnavailableMessage(outcome.cause)}\n`);
      process.exitCode = EXIT_CODES.server;
      return;
    }
    if (outcome.status === "admission-refused") {
      refuseAdmission(outcome.refusal, argv);
      return;
    }
  }

  if (serverUrl !== undefined && currentRegistry === undefined) {
    unsupportedLine = await cachedUnsupportedLine({
      serverUrl,
      cacheEnv,
      updateCommand,
    });
  }
  if (!versionExempt && unsupportedLine !== undefined) {
    process.stderr.write(
      `${commandUnavailableMessage({ type: "protocol-incompatible", message: unsupportedLine })}\n`,
    );
    process.exitCode = EXIT_CODES.validation;
    return;
  }

  // Projection resolution itself performs no network; registry trust applies
  // equally to a fresh response and a restored caller projection.
  const {
    tree,
    known,
    drift,
    capabilityProblem,
  }: Awaited<ReturnType<typeof resolveCommandTree>> = localBatchValidation
    ? { tree: generatedRouteMap, known: generatedRouteMap }
    : await resolveCommandTree({
        serverOrigin: serverUrl,
        env: cacheEnv,
        argv,
        ...(currentRegistry === undefined ? {} : { registry: currentRegistry }),
        ...(featureAccess === undefined ? {} : { featureAccess }),
      });
  const capabilityCatalog = bindCapabilitySession({
    registry: currentRegistry,
    capabilityProblem,
    localBatchValidation,
    configDir,
    serverUrl,
    token,
  });
  const effectiveGrants = resolveEffectiveGrants({
    token,
    registry: currentRegistry,
  });
  const unavailable =
    capabilityCommandUnavailableCause({
      argv,
      tree,
      catalog: capabilityCatalog,
      signedIn: token !== undefined,
    }) ??
    resolveCommandUnavailableCause({
      argv,
      baked: known,
      current: tree,
      effectiveGrants,
      serverUrl,
      evidence: currentRegistry,
      featureAccess,
    });
  if (unavailable !== undefined) {
    process.stderr.write(`${commandUnavailableMessage(unavailable)}\n`);
    process.exitCode = commandUnavailableExitCode(unavailable);
    return;
  }
  if (drift !== undefined) {
    // The one place the drift is reported, so "once per process" is structural
    // rather than a latch. Always stderr: a `--json` caller pipes stdout into a
    // parser, and a warning mixed in there is a parse error.
    // Quieting the background noise must not quiet the one case that stops this
    // command: its tool is gone from the server. Reported whatever the command,
    // `--help` included, because there is nothing left to help with.
    const removed = removedCommandError({
      argv,
      baked: generatedRouteMap,
      delta: drift,
    });
    if (removed !== undefined) {
      process.stderr.write(removed);
      // The same class the server's own `unknown_tool` envelope maps to.
      process.exitCode = EXIT_CODES.server;
      return;
    }
  }

  await run(buildApp(tree), argv, {
    forCommand: () => ({
      configDir,
      process,
      serverUrl,
      token,
      effectiveGrants,
    }),
    process: stricliProcess,
  });
  // stricli reports its own parse failures (unknown command, bad flag) with
  // negative codes the OS folds into 251/252; the contract calls them usage
  // errors (exit 2).
  process.exitCode = normalizeProcessExitCode(process.exitCode);

  // Seed/refresh the cache right after a successful `auth login` (the one
  // explicit-network moment), using the freshly stored credential.
  if (isAuthLogin) {
    const refreshed = await resolvePreamble(serverFlag);
    if (refreshed.serverUrl !== undefined && refreshed.token !== undefined) {
      const outcome = await refreshRegistryWithDiagnostics({
        updateCommand,
        serverOrigin: refreshed.serverUrl,
        token: refreshed.token,
        env: cacheEnv,
        force: true,
        configDir,
      });
      if (outcome.status === "incompatible") {
        process.stderr.write(`${commandUnavailableMessage(outcome.cause)}\n`);
        process.exitCode = EXIT_CODES.server;
        return;
      }
      if (outcome.status === "admission-refused") {
        refuseAdmission(outcome.refusal, argv);
      }
    }
  }
};

// Top-level boundary: map anything that escapes startup I/O to the CLI's
// exit-code contract instead of letting it surface as an unhandled rejection.
main().catch((error: unknown) => reportFatalError(error, process));
