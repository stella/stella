/**
 * Run by script-process.test.ts as a parent to be killed: it opens the script
 * worker, gives it an endless script, and prints its pid.
 */
import { panic, Result } from "better-result";

import type { HostMessage } from "@/api/handlers/chat/tools/execute/sandbox/sandbox-protocol";
import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";
import { openMessageWorker } from "@/api/lib/subprocess";

const opened = openMessageWorker({
  workerPath: resolveRuntimeWorkerPath({
    outputFile: RUNTIME_WORKER_FILES.chatScript,
    sourceDir: import.meta.dir,
    sourceFile: "script-worker.ts",
  }),
  maxRssBytes: 1024 * 1024 * 1024,
  maxLineBytes: 1024 * 1024,
  // The only line before the script blocks: the engine is up.
  onLine: () => {
    process.stdout.write(`${worker.pid}\n`);
  },
});
if (Result.isError(opened)) {
  panic("The script worker did not open", opened.error);
}
const worker = opened.value;
worker.send(
  JSON.stringify({
    type: "run",
    script: "while (true) {}",
    guided: [],
    limits: {
      maxMemoryBytes: 64 * 1024 * 1024,
      maxStackBytes: 256 * 1024,
      maxReturnBytes: 1024,
    },
  } satisfies HostMessage),
);
const ended = await worker.readToExit();
if (Result.isError(ended)) {
  panic("The script worker ended before its parent", ended.error);
}
