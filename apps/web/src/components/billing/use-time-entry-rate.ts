import { useState } from "react";

import { useQueries } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { useKeyedState, useLatestCallback } from "@stll/ui/effects";

import { usePermissionGrant } from "@/hooks/use-permission-grant";
import { usePermissions } from "@/hooks/use-permissions";
import { queryView } from "@/lib/query-view.logic";
import { readUnlessOffline } from "@/lib/react-query";
import { resolvedRateOptions } from "@/lib/workspaces/queries/rates";
import type { ResolvedRateOptions } from "@/lib/workspaces/queries/rates";
import { isTimeEntryRateRequired } from "@/lib/workspaces/time-entry-rate-error.logic";

/** The rate's read, or undefined where none is needed or allowed. */
export const useResolvedRate = (lookup: ResolvedRateOptions | null) =>
  useQueries({
    queries: (lookup === null ? [] : [lookup]).map((item) =>
      resolvedRateOptions(item.grant, item),
    ),
  }).at(0);

/** What a person without a rate can do, by whether they may add one. */
export const useMissingRateMessage = () => {
  const t = useTranslations("billing");
  const canManageRates = usePermissions({ rate: ["create"] });
  return t(canManageRates ? "rates.effectiveRateRequired" : "rates.askForRate");
};

/** The same, beside a form's Billable field: clearing it is the way out. */
export const useMissingRateFieldMessage = () => {
  const t = useTranslations("billing");
  const canManageRates = usePermissions({ rate: ["create"] });
  return t(
    canManageRates ? "rates.clearBillableOrAdd" : "rates.clearBillableOrAsk",
    { billable: t("billable") },
  );
};

type TimeEntryRateOptions = {
  /** Null until a matter is chosen. */
  workspaceId: string | null;
  userId: string;
  activityCode: string | null;
  date: string;
  billable: boolean;
  keepRecordedPrice?: boolean;
};

export type TimeEntryRateStatus = "ready" | "loading" | "failed" | "missing";

/** How a form tells the person that saving failed: always one of the two. */
export type TimeEntrySaveFailure<TError> =
  /** The form's status is now "missing", which shows the notice. */
  { type: "missing-rate" } | { type: "error"; error: TError };

/**
 * Whether time can be saved as billable. Members who may read rates see a
 * missing one before saving; for everyone else the server prices the entry,
 * and its refusal, passed to `saveFailure`, is what says that none applies.
 */
export const useTimeEntryRate = ({
  workspaceId,
  userId,
  activityCode,
  date,
  billable,
  keepRecordedPrice = false,
}: TimeEntryRateOptions) => {
  const access = usePermissionGrant(BILLING_MATTER_READ_PERMISSION);
  const [refusal, setRefusal] = useState<TimeEntryRateOptions | null>(null);
  // A rate read before, during or just after the refused save says nothing
  // about it, so only the person ends a refusal: with a retry, or by changing
  // what the entry says.
  const refused =
    refusal !== null &&
    refusal.workspaceId === workspaceId &&
    refusal.userId === userId &&
    refusal.date === date &&
    refusal.activityCode === activityCode &&
    refusal.billable === billable;
  const target = { workspaceId, userId, date, activityCode, billable };
  const [competing, setCompeting] = useKeyedState<{
    hourlyRate: number;
    currency: string;
  } | null>(JSON.stringify(target), null);
  // Keep the competing price visible after an unpriced edit's refusal clears.
  const needed =
    billable &&
    workspaceId !== null &&
    (!keepRecordedPrice || refused || competing !== null);
  const query = useResolvedRate(
    needed && date.length > 0 && access.type === "granted"
      ? {
          grant: access.grant,
          workspaceId,
          userId,
          date,
          activityCode: activityCode ?? "",
        }
      : null,
  );
  // The refusal may arrive renders after the save began. Recorded for what the
  // form holds then, it is always shown.
  const recordRefusal = useLatestCallback(() =>
    setRefusal({ workspaceId, userId, activityCode, date, billable }),
  );

  const readsAsMissing = query?.data?.hourlyRate === null;
  const status = ((): TimeEntryRateStatus => {
    if (refused) {
      return "missing";
    }
    if (!needed) {
      return "ready";
    }
    if (readsAsMissing) {
      return "missing";
    }
    if (access.type === "denied" || query?.isSuccess === true) {
      return "ready";
    }
    return query?.isError === true ? "failed" : "loading";
  })();

  // Without a connection the refusal stays, also where nothing can be read and
  // only the server can decide again.
  const refresh = async () => {
    const isRead = await readUnlessOffline(
      async () => query === undefined || (await query.refetch()).isSuccess,
    );
    if (isRead) {
      setRefusal(null);
    }
  };
  return {
    refresh,
    competing,
    setCompeting,
    status,
    refused,
    target,
    verify: async (saved: { hourlyRate: number; currency: string }) => {
      if (query === undefined) {
        return false;
      }
      // The rate is saved. Without a connection it stays unverified.
      const read = await Result.tryPromise(
        async () => await readUnlessOffline(async () => await query.refetch()),
      );
      if (Result.isError(read)) {
        return false;
      }
      const result = read.value;
      if (
        !result.isSuccess ||
        result.data.hourlyRate !== saved.hourlyRate ||
        result.data.currency !== saved.currency ||
        result.data.source !== "matter"
      ) {
        return false;
      }
      setRefusal(null);
      return true;
    },
    resolvedRate:
      query?.data !== undefined && query.data.hourlyRate !== null
        ? { hourlyRate: query.data.hourlyRate, currency: query.data.currency }
        : null,
    view: query === undefined ? null : queryView(query),
    /** Takes a failed save: either the missing rate is shown from here on, or
     * the error is the form's to show. */
    saveFailure: <TError>(error: TError): TimeEntrySaveFailure<TError> => {
      if (!isTimeEntryRateRequired(error)) {
        return { type: "error", error };
      }
      recordRefusal();
      return { type: "missing-rate" };
    },
    /** Ends a refusal that no read explains: reads the rate again or, where
     * the person may not read it, lets the server decide again. Null for a
     * rate read as missing, which is read again whenever they come back. */
    retry: refused && !readsAsMissing ? refresh : null,
  };
};
