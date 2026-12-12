import { Result } from "better-result";
import path from "node:path";

import { keepStepOutput, stepOutputRunDir } from "./step-outputs";
import { createStepUploads } from "./step-uploads";

/** Path to this worker script for spawning real SIGKILL child processes in crash-consistency tests. */
export const CRASH_WORKER_PATH = import.meta.filename;

/** Canonical UUID run id matching the desktop runner's discovery schema. */
export const CRASH_TEST_RUN_ID = "01950000-0000-7000-8000-000000000001";

const CRASH_MODES = [
  "midUpload",
  "afterUploadBeforeUnlink",
  "afterLeave",
] as const;

export type CrashMode = (typeof CRASH_MODES)[number];

const isCrashMode = (value: string | undefined): value is CrashMode =>
  CRASH_MODES.some((m) => m === value);

const runWorker = async () => {
  const [root, modeArg, serverUrl] = process.argv.slice(2);
  if (root === undefined || !isCrashMode(modeArg)) {
    process.stderr.write("Invalid worker arguments\n");
    process.exit(2);
  }
  const mode: CrashMode = modeArg;
  const runDir = stepOutputRunDir(root, CRASH_TEST_RUN_ID);
  const pendingDir = `${runDir}.pending`;
  const awaitedDir = `${runDir}.awaited`;

  const keptKeys: string[] = [];
  const toolIds =
    mode === "afterLeave" ? ["call-1", "call-2", "call-3"] : ["call-1"];
  for (const toolCallId of toolIds) {
    const kept = await keepStepOutput({
      stepOutputDir: root,
      workspaceDir: root,
      runId: CRASH_TEST_RUN_ID,
      toolCallId,
      output: {
        type: "command",
        output: `output-for-${toolCallId}`,
      },
    });
    if (Result.isError(kept) || kept.value === null) {
      process.stderr.write("Failed to keep step output\n");
      process.exit(3);
    }
    keptKeys.push(kept.value.stepKey);
  }

  const uploads = createStepUploads({
    pendingDir,
    awaitedDir,
    keptFile: (stepKey) => path.join(runDir, stepKey),
    log: () => undefined,
    upload: async (step) => {
      if (mode === "midUpload") {
        // Hard kill mid-upload before the server answers.
        process.kill(process.pid, "SIGKILL");
      }
      if (mode === "afterUploadBeforeUnlink") {
        if (serverUrl !== undefined) {
          const res = await fetch(`${serverUrl}/steps/${step.stepKey}`, {
            method: "PUT",
            body: new Uint8Array(step.content ?? []),
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) {
            process.stderr.write(`Unexpected status ${String(res.status)}\n`);
            process.exit(6);
          }
        }
        // Server persisted the step, but the sidecar dies before returning "done" / unlinking marker.
        process.kill(process.pid, "SIGKILL");
      }
      return "retry";
    },
  });

  for (const stepKey of keptKeys) {
    await uploads.send({ stepKey, kind: "command" }, 10_000);
  }

  if (mode === "afterLeave") {
    const left = await uploads.leave(2);
    if (Result.isError(left)) {
      process.stderr.write("leave() failed\n");
      process.exit(4);
    }
    process.kill(process.pid, "SIGKILL");
  }

  // Should never reach here: every mode SIGKILLs itself at its boundary.
  process.stderr.write(`Worker did not reach SIGKILL for mode ${mode}\n`);
  process.exit(5);
};

if (import.meta.main) {
  await runWorker();
}
