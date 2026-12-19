/**
 * Builds the API server bundle the way apps/api/Dockerfile builds it, into a
 * directory of the caller's choosing, so the served pull request journeys
 * (scripts/served-mcp-journeys.sh) boot the artifact the release image runs.
 *
 * The command is read from the Dockerfile, never restated: only its output
 * path changes. Both builds set NODE_ENV to production.
 *
 * Usage: bun apps/api/scripts/build-server-bundle.ts <output-directory>
 */
import { panic } from "better-result";
import path from "node:path";

import { childExitStatus } from "../../../packages/scripts/src/child-exit-status";
import { scanBundledConsumers } from "../../../scripts/bundled-consumers";

const DOCKERFILE = "apps/api/Dockerfile";
const SERVER_ENTRY = "apps/api/src/server.ts";
const SERVER_OUTPUT = "/app/bundles/server.aot";

/** The Dockerfile's server build as argv, writing to `outdir` instead. */
export const serverBundleArgv = (
  dockerfile: string,
  outdir: string,
): string[] => {
  const commands = scanBundledConsumers([
    { path: DOCKERFILE, contents: dockerfile },
  ])
    .map(({ command }) => command)
    .filter((command) => command.includes(SERVER_ENTRY));
  const [command] = commands;
  if (commands.length !== 1 || command === undefined) {
    return panic(
      `${DOCKERFILE} must hold exactly one server bundle build (${SERVER_ENTRY}); found ${String(commands.length)}`,
    );
  }
  // Run as argv, never through a shell: a token a shell would reinterpret
  // means the command is no longer the plain flag list this reads.
  const argv = command.split(" ");
  if (argv.some((token) => /["'`$\\|&;<>(){}*?!~]/u.test(token))) {
    return panic(
      `${DOCKERFILE}'s server bundle build is no longer plain flags; update ${import.meta.file}`,
    );
  }
  const position = argv.indexOf("--outfile");
  if (
    position === -1 ||
    position !== argv.lastIndexOf("--outfile") ||
    argv[position + 1] !== SERVER_OUTPUT
  ) {
    return panic(
      `${DOCKERFILE}'s server bundle build must pass --outfile ${SERVER_OUTPUT} exactly once`,
    );
  }
  argv[position + 1] = path.join(outdir, "server.aot");
  return argv;
};

if (import.meta.main) {
  const [target, ...rest] = process.argv.slice(2);
  if (target === undefined || rest.length > 0) {
    panic(
      "Usage: bun apps/api/scripts/build-server-bundle.ts <output-directory>",
    );
  }
  const root = path.resolve(import.meta.dir, "../../..");
  const outdir = path.resolve(target);
  const argv = serverBundleArgv(
    await Bun.file(path.join(root, DOCKERFILE)).text(),
    outdir,
  );
  const build = Bun.spawn(argv, {
    cwd: root,
    env: { ...process.env, NODE_ENV: "production" },
    stdout: "inherit",
    stderr: "inherit",
  });
  await build.exited;
  const status = childExitStatus(build);
  if (status !== 0) {
    panic(`Server bundle build exited with ${String(status)}`);
  }
}
