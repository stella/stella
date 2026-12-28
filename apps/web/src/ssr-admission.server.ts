import { panic } from "better-result";

import { scheduleTimeout } from "@stll/concurrency/schedule-timeout";

import {
  createRenderReportLog,
  createSsrAdmission,
  createSsrRefusalLog,
  readSsrAdmissionLimits,
  SSR_SLOT_OVERDUE_MS,
} from "./ssr-admission";
import { createSharedRenderRefusalLog } from "./ssr-single-flight";

const REFUSAL_LOG_INTERVAL_MS = 10_000;

const writeDiagnostic = (line: string) => {
  process.stderr.write(line);
};

export const reportSharedRenderRefusal = createSharedRenderRefusalLog({
  intervalMs: REFUSAL_LOG_INTERVAL_MS,
  schedule: scheduleTimeout,
  writeDiagnostic,
});

// The bound is an operational setting of the server process, read once when
// the server entry loads; the web app's other settings are build-time.
const configuredLimits = readSsrAdmissionLimits(process.env);
const limits = configuredLimits.isErr()
  ? panic(configuredLimits.error.message, configuredLimits.error)
  : configuredLimits.value;

/** The server's single render admission; `server.ts` sends every render through it. */
export const ssrAdmission = createSsrAdmission({
  limits,
  schedule: scheduleTimeout,
  onRefused: createSsrRefusalLog({
    limits,
    intervalMs: REFUSAL_LOG_INTERVAL_MS,
    schedule: scheduleTimeout,
    writeDiagnostic,
  }),
  onRendered: createRenderReportLog({
    writeDiagnostic,
    memory: () => process.memoryUsage(),
  }),
  onOverdue: (state) => {
    writeDiagnostic(
      `${JSON.stringify({
        severity: "ERROR",
        message: "ssr.admission_overdue",
        overdueMs: SSR_SLOT_OVERDUE_MS,
        running: state.running,
        queued: state.queued,
      })}\n`,
    );
  },
});
