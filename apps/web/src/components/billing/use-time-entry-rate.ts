import { useState } from "react";

import { useQueries } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { usePermissions } from "@/hooks/use-permissions";
import { useRateReadAccess } from "@/hooks/use-rate-read-access";
import { queryView } from "@/lib/query-view.logic";
import { resolvedRateOptions } from "@/lib/workspaces/queries/rates";
import type { ResolvedRateOptions } from "@/lib/workspaces/queries/rates";

/** The rate's read, or undefined where none is needed or allowed. */
export const useResolvedRate = (lookup: ResolvedRateOptions | null) =>
  useQueries({
    queries: (lookup === null ? [] : [lookup]).map((item) =>
      resolvedRateOptions(item),
    ),
  }).at(0);

/** What a person without a rate can do, by whether they may add one. */
export const useMissingRateMessage = () => {
  const t = useTranslations("billing");
  const canManageRates = usePermissions({ rate: ["create"] });
  return t(canManageRates ? "rates.effectiveRateRequired" : "rates.askForRate");
};

type TimeEntryRateOptions = {
  /** Null until a matter is chosen. */
  workspaceId: string | null;
  userId: string;
  activityCode: string | null;
  date: string;
  billable: boolean;
};

export type TimeEntryRateStatus = "ready" | "loading" | "failed" | "missing";

type RateRefusal = Omit<TimeEntryRateOptions, "billable"> & {
  /** When the rate the server refused was read; a later read supersedes it. */
  dataUpdatedAt: number;
};

/**
 * Whether time can be saved as billable. Members who may read rates see a
 * missing one before saving; for everyone else the server prices the entry,
 * and its refusal, recorded here, is what says that none applies.
 */
export const useTimeEntryRate = ({
  workspaceId,
  userId,
  activityCode,
  date,
  billable,
}: TimeEntryRateOptions) => {
  const access = useRateReadAccess();
  const [refusal, setRefusal] = useState<RateRefusal | null>(null);
  const needed = billable && workspaceId !== null;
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
  const dataUpdatedAt = query?.dataUpdatedAt ?? 0;
  const refused =
    refusal !== null &&
    refusal.workspaceId === workspaceId &&
    refusal.userId === userId &&
    refusal.date === date &&
    refusal.activityCode === activityCode &&
    refusal.dataUpdatedAt >= dataUpdatedAt;

  const status = ((): TimeEntryRateStatus => {
    if (!needed) {
      return "ready";
    }
    if (refused || query?.data?.hourlyRate === null) {
      return "missing";
    }
    if (access.type === "denied" || query?.isSuccess === true) {
      return "ready";
    }
    return query?.isError === true ? "failed" : "loading";
  })();

  return {
    status,
    resolvedRate:
      query?.data !== undefined && query.data.hourlyRate !== null
        ? { hourlyRate: query.data.hourlyRate, currency: query.data.currency }
        : null,
    view: query === undefined ? null : queryView(query),
    recordRefusal: () =>
      setRefusal({ workspaceId, userId, date, activityCode, dataUpdatedAt }),
    /** Reads the rate again; without a read, lets the server decide again. */
    retry: async () => {
      if (query === undefined) {
        setRefusal(null);
        return;
      }
      await query.refetch();
    },
  };
};
