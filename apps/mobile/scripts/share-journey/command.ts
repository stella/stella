import { Result, TaggedError } from "better-result";
import path from "node:path";

import { childExitStatus } from "@stll/scripts/src/child-exit-status";

const APP_ROOT = path.resolve(import.meta.dir, "../..");
export const FLOWS = path.join(import.meta.dir, "ios");

const COMMAND_LIMIT_MS = 120_000;
/** Ends only a Maestro that hangs: longer than every wait a flow allows itself. */
const FLOW_LIMIT_MS = 900_000;

export class CommandError extends TaggedError("CommandError")<{
  message: string;
}> {}

type Command = { cmd: string[]; limitMs?: number };

/** Runs a command in the open and says whether it failed or its limit ended it. */
export const runCommand = async ({
  cmd,
  limitMs = COMMAND_LIMIT_MS,
}: Command): Promise<Result<void, CommandError>> => {
  const limit = AbortSignal.timeout(limitMs);
  const child = Bun.spawn(cmd, {
    cwd: APP_ROOT,
    stdout: "inherit",
    stderr: "inherit",
    signal: limit,
  });
  await child.exited;
  const line = cmd.join(" ");
  if (limit.aborted) {
    return Result.err(
      new CommandError({
        message: `Ended by its limit of ${limitMs / 1000} s: ${line}`,
      }),
    );
  }
  const status = childExitStatus(child);
  return status === 0
    ? Result.ok()
    : Result.err(
        new CommandError({ message: `Failed with ${status}: ${line}` }),
      );
};

type Flow = {
  udid: string;
  name: "sign-in" | "look-sheet-before" | "look-sheet-after" | "look-tasks" | "look-toast" | "look-keyboard" | "look-chat" | "fresh" | "send" | "share" | "restored";
  values: Record<`MAESTRO_${string}`, string>;
};

export const maestroFlow = ({ name, udid, values }: Flow) => ({
  cmd: [
    "maestro",
    "--device",
    udid,
    "test",
    ...Object.entries(values).flatMap(([key, value]) => [
      "-e",
      `${key}=${value}`,
    ]),
    path.join(FLOWS, `${name}.yaml`),
  ],
  limitMs: FLOW_LIMIT_MS,
});

/** The log's times between this line and Maestro's first are its start. */
export const runFlow = async (flow: Flow) => {
  process.stdout.write(`Starting Maestro for ${flow.name}.\n`);
  return await runCommand(maestroFlow(flow));
};
