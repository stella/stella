import * as v from "valibot";

import { deviceStorage } from "@/lib/account/browser-storage";
import { readStoredJson, writeStoredJson } from "@/lib/stored-json";

import {
  DEV_QUICK_START_PHASE,
  type DevQuickStartAttempt,
} from "./dev-quick-start.logic";

// Attempts belong to a tab; another tab must not replace its org or seed.
const DEV_QUICK_START_STORAGE_KEY = "stella.devQuickStart.attempt";

export const ATTEMPT_FIELD_MAX_LENGTH = 128;
export const ATTEMPT_EMAIL_MAX_LENGTH = 254;
const nonEmptyFieldSchema = v.pipe(v.string(), v.nonEmpty());
const attemptFieldSchema = v.pipe(
  nonEmptyFieldSchema,
  v.maxLength(ATTEMPT_FIELD_MAX_LENGTH),
);

const devQuickStartAttemptSchema = v.strictObject({
  completedPhase: v.nullable(v.picklist(Object.values(DEV_QUICK_START_PHASE))),
  identity: v.strictObject({
    email: v.pipe(nonEmptyFieldSchema, v.maxLength(ATTEMPT_EMAIL_MAX_LENGTH)),
    organizationName: attemptFieldSchema,
    organizationSlug: attemptFieldSchema,
    selectionSeed: attemptFieldSchema,
  }),
  organizationId: v.nullable(attemptFieldSchema),
});

export const parseDevQuickStartAttempt = (
  raw: string | null,
): DevQuickStartAttempt | null =>
  readStoredJson(raw, devQuickStartAttemptSchema);

export const readDevQuickStartAttempt = (): DevQuickStartAttempt | null =>
  parseDevQuickStartAttempt(
    deviceStorage("session").getItem(DEV_QUICK_START_STORAGE_KEY),
  );

export const writeDevQuickStartAttempt = (
  attempt: DevQuickStartAttempt,
): void => {
  writeStoredJson(
    deviceStorage("session"),
    DEV_QUICK_START_STORAGE_KEY,
    attempt,
  );
};
