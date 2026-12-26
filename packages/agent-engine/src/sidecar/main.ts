import { Result } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { endSession } from "../harness/session-end";
import { runNativeHost } from "./browser/native-host";
import {
  extraBrowserExtensionIds,
  harnessEnvironment,
  homeFolder,
  mcpStdioBridgeConfig,
  protocolLogSetting,
  sidecarVersion,
  stellaBrowserDevHost,
  stellaBrowserTestHooks,
} from "./env";
import {
  HOLDER_HELLO_TIMEOUT_MS,
  HOLDER_IDLE_EXIT_MS,
  HOLDER_PROCESS_GRANT_TIMEOUT_MS,
  HOLDER_RUN_LIMITS,
  HOLDER_UNACKED_RETENTION_MS,
} from "./holder";
import { startHolderServer } from "./holder-server";
import { runMcpStdioBridge } from "./mcp-stdio-bridge";

/**
 * The harness sidecar: `bun build --compile` turns this file into
 * `stella-agent-sidecar-<target triple>`, and debug builds run it with `bun`
 * directly. The desktop starts it detached, as the holder of its runs:
 *
 *   stella-agent-sidecar --dir <version folder> --endpoint <socket or pipe>
 *
 * It serves the protocol (`protocol.ts`) on the endpoint and logs to
 * `holder.log` in the folder, with the protocol log when the environment
 * turns it on (`env.ts`), and keeps running when the desktop goes away;
 * see `holder.ts` for when it exits. A second start while a holder answers
 * on the endpoint exits at once.
 *
 * Chrome starts it as the stella extension's native messaging host, through
 * the script the holder registers (`browser/native-host-manifest.ts`):
 *
 *   stella-agent-sidecar --native-host --browser-endpoint <socket>
 *     --browser-secret-file <file> <caller origin>
 *
 * On macOS and Linux the watcher beside each agent starts it to end what the
 * agent left behind when the holder went away (`harness/process-tree.ts`):
 *
 *   stella-agent-sidecar --end-session <pid> --grace-seconds <seconds>
 */

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    endpoint: { type: "string" },
    "native-host": { type: "boolean" },
    "mcp-stdio-bridge": { type: "boolean" },
    "browser-endpoint": { type: "string" },
    "browser-secret-file": { type: "string" },
    "end-session": { type: "string" },
    "grace-seconds": { type: "string" },
  },
  // Chrome passes the calling extension's origin.
  allowPositionals: true,
  strict: true,
});

/** Retries a holder that is not there yet, while Chrome keeps the host. */
const NATIVE_HOST_RETRY_MS = 2000;

if (values["end-session"] !== undefined) {
  const ended = await endSession({
    leader: values["end-session"],
    graceSeconds: values["grace-seconds"],
  });
  process.exit(Result.isOk(ended) ? 0 : 1);
}

if (values["mcp-stdio-bridge"] === true) {
  const bridgeConfig = mcpStdioBridgeConfig();
  if (bridgeConfig === null) {
    process.stderr.write(
      "usage: STELLA_MCP_URL=<url> STELLA_MCP_TOKEN=<token> stella-agent-sidecar --mcp-stdio-bridge\n",
    );
    process.exit(2);
  }
  const bridged = await runMcpStdioBridge({
    url: bridgeConfig.url,
    token: bridgeConfig.token,
    input: process.stdin,
    output: (line) => {
      process.stdout.write(line);
    },
  });
  process.exit(Result.isOk(bridged) ? 0 : 1);
}

if (values["native-host"] === true) {
  const endpoint = values["browser-endpoint"];
  const secretFile = values["browser-secret-file"];
  if (endpoint === undefined || secretFile === undefined) {
    process.stderr.write(
      "usage: stella-agent-sidecar --native-host --browser-endpoint <socket> --browser-secret-file <file>\n",
    );
    process.exit(2);
  }
  const secret = Result.try(() => readFileSync(secretFile, "utf-8").trim());
  if (Result.isError(secret)) {
    process.exit(1);
  }
  await runNativeHost({
    endpoint,
    input: process.stdin,
    output: (frame) => {
      process.stdout.write(frame);
    },
    retryMs: NATIVE_HOST_RETRY_MS,
    secret: secret.value,
  });
  process.exit(0);
}

if (values.dir === undefined || values.endpoint === undefined) {
  process.stderr.write(
    "usage: stella-agent-sidecar --dir <folder> --endpoint <socket>\n",
  );
  process.exit(2);
}

const started = await startHolderServer({
  dir: values.dir,
  endpoint: values.endpoint,
  sidecarVersion: sidecarVersion(),
  environment: harnessEnvironment(),
  protocolLog: protocolLogSetting(),
  idleExitMs: HOLDER_IDLE_EXIT_MS,
  helloTimeoutMs: HOLDER_HELLO_TIMEOUT_MS,
  unackedRetentionMs: HOLDER_UNACKED_RETENTION_MS,
  processGrantTimeoutMs: HOLDER_PROCESS_GRANT_TIMEOUT_MS,
  limits: HOLDER_RUN_LIMITS,
  browser: {
    // A compiled sidecar's entry point is inside its executable; in
    // development Bun runs this file.
    command: existsSync(Bun.main)
      ? [process.execPath, Bun.main]
      : [process.execPath],
    extraExtensionIds: extraBrowserExtensionIds(),
    home: homeFolder(),
    platform: process.platform,
    // The version folder is `<app data>/agent-holder/<version>`; the stella
    // browser's profiles live beside `agent-holder`, which the desktop prunes.
    stellaBrowser: stellaBrowserDevHost()
      ? {
          environment: harnessEnvironment(),
          profileRoot: path.join(
            path.dirname(path.dirname(values.dir)),
            "browser",
          ),
          testHooks: stellaBrowserTestHooks(),
        }
      : null,
  },
});
if (Result.isError(started)) {
  process.exit(started.error.reason === "already_running" ? 0 : 1);
}
const server = started.value;
// A session ending (logout) stops the runs instead of orphaning harnesses.
process.once("SIGTERM", () => {
  server.holder.stop();
});
await server.exited;
process.exit(0);
