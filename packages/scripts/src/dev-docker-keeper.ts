import { Result, TaggedError } from "better-result";

import { type DockerTarget, runnerDockerCommand } from "./dev-docker";
import { startupWatch } from "./dev-readiness";

const KEEPER_POLL_MS = 1000;

class DockerKeeperError extends TaggedError("DockerKeeperError")<{
  message: string;
  cause?: unknown;
}> {}

type EnsureDockerKeeperOptions = {
  label: string;
  dockerTarget: DockerTarget;
  run: (command: string[]) => boolean;
  diagnostic?: () => string;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
};

export const ensureDockerKeeper = async ({
  label,
  dockerTarget,
  run,
  diagnostic,
  now,
  sleep,
}: EnsureDockerKeeperOptions) => {
  if (!/^[A-Za-z0-9_.-]+$/u.test(label)) {
    return Result.err(
      new DockerKeeperError({ message: "Invalid Docker keeper label." }),
    );
  }
  const execute = (command: string[]) =>
    Result.try({
      try: () => run(command),
      catch: (cause) =>
        new DockerKeeperError({
          message: "Docker keeper command failed.",
          cause,
        }),
    });
  const initial = execute(runnerDockerCommand(dockerTarget, "info").cmd);
  if (initial.isErr()) {
    return initial;
  }
  if (initial.value) {
    return Result.ok(undefined);
  }
  const target = `system/${label}`;
  // No -k: a keeper may already be recovering a protected runtime.
  const started = execute(["launchctl", "kickstart", target]);
  if (started.isErr()) {
    return started;
  }
  if (!started.value) {
    return Result.err(
      new DockerKeeperError({
        message: `Cannot start Docker keeper ${label}.`,
      }),
    );
  }
  const watch = startupWatch(now);
  while (true) {
    const ready = execute(runnerDockerCommand(dockerTarget, "info").cmd);
    if (ready.isErr()) {
      return ready;
    }
    if (ready.value) {
      return Result.ok(undefined);
    }
    const lastLine = diagnostic?.() || "Docker unavailable";
    const error = watch({
      step: `Docker keeper ${label}`,
      state: lastLine,
      lastLine,
    });
    if (error) {
      return Result.err(new DockerKeeperError({ message: error }));
    }
    const waited = await Result.tryPromise({
      try: async () => sleep(KEEPER_POLL_MS),
      catch: (cause) =>
        new DockerKeeperError({ message: "Docker keeper wait failed.", cause }),
    });
    if (waited.isErr()) {
      return waited;
    }
  }
};

type DockerKeeperCommandOptions = {
  command: string[];
  platform: string;
  uid: number | undefined;
};

export const dockerKeeperCommand = ({
  command,
  platform,
  uid,
}: DockerKeeperCommandOptions) => ({
  command:
    platform === "darwin" && uid !== 0 && command.at(0) === "launchctl"
      ? ["sudo", "-n", "--", ...command]
      : command,
  cwd: "/",
});
