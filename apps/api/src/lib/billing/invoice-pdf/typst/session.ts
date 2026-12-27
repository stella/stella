import {
  createInvoicePrintSession,
  type TypstRenderLimits,
  type TypstSessionOptions,
} from "@stll/invoicing/print-session";

import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";
import { drainStreamTail } from "@/api/lib/subprocess";

const rendererPath = () =>
  resolveRuntimeWorkerPath({
    outputFile: RUNTIME_WORKER_FILES.typstRenderer,
    sourceDir: import.meta.dir,
    sourceFile: "worker.ts",
  });

export const openTypstSession = (
  limits?: TypstRenderLimits,
  options?: TypstSessionOptions,
) =>
  createInvoicePrintSession({
    limits,
    options,
    host: {
      drainStreamTail,
      launch: ({ maxMemoryGrowthBytes, ipc, onExit }) =>
        Bun.spawn({
          cmd: [process.execPath, rendererPath(), String(maxMemoryGrowthBytes)],
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          ipc,
          onExit,
        }),
    },
  });
