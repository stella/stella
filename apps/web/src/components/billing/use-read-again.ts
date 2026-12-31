import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BILLING_STATUS } from "@stll/api-contract";
import type { TimeEntryStatus } from "@stll/api-contract/billing";

import type { TranslationKey } from "@/i18n/types";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { readUnlessOffline } from "@/lib/react-query";

/**
 * Reads for somebody who pressed for it: without a connection the cache holds
 * the read back, and that is said at once. A read the server refused is shown
 * by its own query.
 */
export const useReadForPerson = () => {
  const t = useTranslations();
  return async (read: () => Promise<unknown>) => {
    const answer = await Result.tryPromise({
      try: async () => await readUnlessOffline(read),
      catch: (error: unknown): unknown => error,
    });
    if (Result.isError(answer)) {
      notifyUserError(answer.error, t("common.loadFailed"));
    }
  };
};

/** Why a record can no longer be saved; what was typed stays, to copy. */
export type EndedEdit = "gone" | "not-draft";

export const ENDED_EDIT_KEYS = {
  gone: "billing.quickEntry.gone",
  "not-draft": "billing.quickEntry.noLongerDraft",
} as const satisfies Record<EndedEdit, TranslationKey>;

type StoredRecord = { status: TimeEntryStatus; updatedAt: string | null };

type ReadAgainOptions<Stored extends StoredRecord> = {
  /** The version the refused edit was based on. */
  refused: string | null;
  /** Asks the server; undefined when the record is nowhere to be found. */
  read: () => Promise<Stored | undefined>;
  /** What a record that is not found means where it was looked for. */
  missing: EndedEdit;
};

/**
 * Reads a record again after its edit was refused. Only what the server
 * answers now can be edited further: a read that fails, or still shows the
 * refused version, is said, and the form stays as it is.
 */
export const useReadAgain = () => {
  const t = useTranslations();
  return async <Stored extends StoredRecord>({
    refused,
    read,
    missing,
  }: ReadAgainOptions<Stored>) => {
    const answer = await Result.tryPromise({
      try: async () => await readUnlessOffline(read),
      catch: (error: unknown): unknown => error,
    });
    if (Result.isError(answer)) {
      notifyUserError(answer.error, t("billing.quickEntry.notReadAgain"));
      return { type: "unread" as const };
    }
    const stored = answer.value;
    if (stored === undefined) {
      return { type: "ended" as const, reason: missing };
    }
    if (stored.updatedAt === refused) {
      notifyUserProblem("expected", t("billing.quickEntry.notReadAgain"));
      return { type: "unread" as const };
    }
    return stored.status === BILLING_STATUS.DRAFT
      ? { type: "draft" as const, stored }
      : { type: "ended" as const, reason: "not-draft" as const };
  };
};
