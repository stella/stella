import * as v from "valibot";

import { DEV_QUICK_START_STORAGE } from "@stll/api-contract/browser-storage";

import { deviceStorage } from "@/lib/account/browser-storage";
import { readStoredJson, writeStoredJson } from "@/lib/stored-json";

import {
  DEV_QUICK_START_PHASE,
  type DevQuickStartAttempt,
} from "./dev-quick-start.logic";

const nonEmptyFieldSchema = v.pipe(v.string(), v.nonEmpty());
const attemptFieldSchema = v.pipe(
  nonEmptyFieldSchema,
  v.maxLength(DEV_QUICK_START_STORAGE.fieldMaxLength),
);

const devQuickStartAttemptSchema = v.strictObject({
  completedPhase: v.nullable(v.picklist(Object.values(DEV_QUICK_START_PHASE))),
  identity: v.strictObject({
    email: v.pipe(
      nonEmptyFieldSchema,
      v.maxLength(DEV_QUICK_START_STORAGE.emailMaxLength),
    ),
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
    deviceStorage("session").getItem(DEV_QUICK_START_STORAGE.key),
  );

export const writeDevQuickStartAttempt = (
  attempt: DevQuickStartAttempt,
): void => {
  writeStoredJson(
    deviceStorage("session"),
    DEV_QUICK_START_STORAGE.key,
    attempt,
  );
};
