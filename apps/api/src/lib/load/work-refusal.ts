import { TaggedError } from "better-result";

import {
  declareFailureClass,
  declareFingerprintFields,
  type FailureReason,
} from "@stll/errors";

import type { WorkPool } from "./work-pools";

const WORK_REFUSAL_REASON = {
  busy: "work_capacity_unavailable",
  memory: "work_capacity_unavailable",
  aborted: "work_cancelled",
} as const satisfies Record<WorkRefusal["reason"], FailureReason>;

export type WorkRefusalPool = WorkPool | "docx-light";

export class WorkRefusal extends TaggedError("WorkRefusal")<{
  message: string;
  reason: "busy" | "memory" | "aborted";
  retryAfterMs: number;
  pool?: WorkRefusalPool | undefined;
}> {
  static {
    declareFailureClass(this, ({ reason }) => WORK_REFUSAL_REASON[reason]);
    declareFingerprintFields(this, ["reason"]);
  }
}
