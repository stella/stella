import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ExpenseCategory, TimeEntryStatus } from "@stll/api-contract";
import { pushEach } from "@stll/collections";
import type { Temporal } from "@stll/time";

import { startOfWeek } from "@/i18n/week";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { visitCursorPages } from "@/lib/infinite-query";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { expensesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type ExpenseStatus = TimeEntryStatus;

type ExpensesFilters = {
  userId?: string;
  matterId?: string;
  dateFrom?: string;
  dateTo?: string;
  status?: ExpenseStatus;
  category?: ExpenseCategory;
  billable?: boolean;
};

type ExpensesListKey = {
  userId?: string | undefined;
  matterId?: string | undefined;
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  status?: ExpenseStatus | undefined;
  category?: ExpenseCategory | undefined;
  billable?: boolean | undefined;
};

const expensesKeys = {
  all: expensesQueryRoot,
  list: (workspaceId: string, key: ExpensesListKey) => [
    ...expensesKeys.all(workspaceId),
    {
      userId: key.userId,
      matterId: key.matterId,
      dateFrom: key.dateFrom,
      dateTo: key.dateTo,
      status: key.status,
      category: key.category,
      billable: key.billable,
    },
  ],
};

type ExpensesOptions = {
  workspaceId: string;
  filters?: ExpensesFilters;
};

const fetchExpensesPage = async ({
  grant,
  workspaceId,
  filters,
  cursor,
  signal,
}: Required<ExpensesOptions> & {
  grant: BillingReadGrant;
  cursor: string | undefined;
  signal: AbortSignal;
}) => {
  const { matterId, userId, ...restFilters } = filters;
  const response = await api
    .expenses({
      workspaceId: toSafeId<"workspace">(workspaceId),
    })
    .get({
      grant,
      query: {
        ...restFilters,
        ...(userId !== undefined && { userId: toSafeId<"user">(userId) }),
        ...(matterId !== undefined && {
          matterId: toSafeId<"entity">(matterId),
        }),
        ...(cursor !== undefined && { cursor }),
      },
      fetch: { signal },
    });
  return unwrapApiResponse(response);
};

export const expensesOptions = (
  grant: BillingReadGrant,
  { workspaceId, filters = {} }: ExpensesOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: expensesKeys.list(workspaceId, filters),
      // Every page, so a matter-wide filter never stops silently at the API's
      // default page size.
      queryFn: async ({ signal }) => {
        const items: Awaited<ReturnType<typeof fetchExpensesPage>>["items"] =
          [];
        await visitCursorPages({
          getPage: async (cursor) =>
            await fetchExpensesPage({
              grant,
              workspaceId,
              filters,
              cursor,
              signal,
            }),
          visit: (page) => {
            pushEach(items, page.items);
          },
        });
        return items;
      },
    }),
    {
      resources: [RESOURCE_TYPE.EXPENSE],
      scope: { type: "workspace", workspaceId },
      // An invoice bills expenses and gives them back.
      organizationReads: [RESOURCE_TYPE.EXPENSE],
    },
  );

export type ExpensesWeekRange = {
  monday: Temporal.PlainDate;
  sunday: Temporal.PlainDate;
  dateFrom: string;
  dateTo: string;
};

/**
 * Monday-Sunday week containing `referenceDate`, per the locale's first
 * weekday. Shared by the expenses route's `loader` (which prefetches
 * `expensesOptions` for the current week) and the page component's date
 * range state, so both derive an identical `expensesOptions` cache key on a
 * cold navigation instead of the component's mount-time fetch racing an
 * unprimed cache. The loader and component derive their reference day from
 * the same local calendar clock unless a midnight boundary falls between the
 * two calls, in which case the component's key simply differs and refetches
 * once.
 */
export const getExpensesWeekRange = (
  referenceDate: Date | Temporal.PlainDate,
  locale: string,
): ExpensesWeekRange => {
  const monday = startOfWeek(referenceDate, locale);
  const sunday = monday.add({ days: 6 });
  return {
    monday,
    sunday,
    dateFrom: monday.toString(),
    dateTo: sunday.toString(),
  };
};
