import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { type InvoiceStatus, RESOURCE_TYPE } from "@stll/api-contract";

import type { InvoiceDocumentType } from "@/components/billing/invoice-document-type";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import {
  allInvoicesQueryRoot,
  invoicesQueryRoot,
} from "@/lib/resource-query-roots.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const getInitialInvoicesPageParam = (): string | undefined => undefined;

type InvoiceSendsQueryScope = {
  workspaceId: string;
  invoiceId: string;
  userId: string;
};

export const invoicesKeys = {
  root: allInvoicesQueryRoot,
  all: invoicesQueryRoot,
  infinite: (
    workspaceId: string,
    limit: number,
    documentType: InvoiceDocumentType | null,
  ) => [...invoicesKeys.all(workspaceId), "infinite", { limit, documentType }],
  byId: (workspaceId: string, id: string) => [
    ...invoicesKeys.all(workspaceId),
    id,
  ],
  sends: ({ workspaceId, invoiceId, userId }: InvoiceSendsQueryScope) => [
    ...invoicesKeys.byId(workspaceId, invoiceId),
    "sends",
    userId,
  ],
};

export const INVOICES_PAGE_SIZE = 50;

/** One page of a matter's invoices; a null type lists every document. */
export const invoicesInfiniteOptions = (
  workspaceId: string,
  limit: number,
  documentType: InvoiceDocumentType | null,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: invoicesKeys.infinite(workspaceId, limit, documentType),
      queryFn: async ({ pageParam, signal }) => {
        const response = await api.invoices({ workspaceId }).get({
          query: {
            limit,
            ...(documentType === null ? {} : { documentType }),
            ...(pageParam === undefined ? {} : { cursor: pageParam }),
          },
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      initialPageParam: getInitialInvoicesPageParam(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.INVOICE],
      scope: { type: "workspace", workspaceId },
    },
  );

export const invoiceByIdOptions = (workspaceId: string, invoiceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: invoicesKeys.byId(workspaceId, invoiceId),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      queryFn: async ({ signal }) => {
        const response = await api
          .invoices({ workspaceId })({ invoiceId })
          .get({
            fetch: { signal },
          });

        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.INVOICE],
      scope: { type: "workspace", workspaceId },
    },
  );

/**
 * The emails an invoice was sent with, newest first, with the client's
 * addresses a new send starts from. Keyed under the invoice, so every
 * invoice invalidation refreshes it.
 */
export const invoiceSendsOptions = ({
  workspaceId,
  invoiceId,
  userId,
}: InvoiceSendsQueryScope) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: invoicesKeys.sends({ workspaceId, invoiceId, userId }),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      queryFn: async ({ signal }) => {
        const response = await api
          .invoices({ workspaceId })({ invoiceId })
          .sends.get({ query: {}, fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.INVOICE],
      scope: { type: "workspace", workspaceId },
    },
  );

export type InvoiceSends = Awaited<
  ReturnType<NonNullable<ReturnType<typeof invoiceSendsOptions>["queryFn"]>>
>;

export const invoiceSendsInfiniteOptions = ({
  workspaceId,
  invoiceId,
  userId,
}: InvoiceSendsQueryScope) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...invoicesKeys.sends({ workspaceId, invoiceId, userId }),
        "infinite",
      ],
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      queryFn: async ({ pageParam, signal }) => {
        const response = await api
          .invoices({ workspaceId })({ invoiceId })
          .sends.get({
            query: pageParam === undefined ? {} : { cursor: pageParam },
            fetch: { signal },
          });

        return unwrapApiResponse(response);
      },
      initialPageParam: getInitialInvoicesPageParam(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      select: (data) => data.pages.flatMap((page) => page.items),
    }),
    {
      resources: [RESOURCE_TYPE.INVOICE],
      scope: { type: "workspace", workspaceId },
    },
  );

/**
 * What a new invoice in the matter starts from: unbilled entries and
 * expenses, the seller, buyer, VAT and payment term with their sources.
 * Always refetched on open, since billing elsewhere changes what is unbilled.
 */
export const invoicePrefillOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [...invoicesKeys.all(workspaceId), "prefill"],
      staleTime: 0,
      queryFn: async ({ signal }) => {
        const response = await api
          .invoices({ workspaceId })
          .prefill.get({ query: {}, fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [
        RESOURCE_TYPE.INVOICE,
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.EXPENSE,
        RESOURCE_TYPE.SELLER_PROFILE,
        RESOURCE_TYPE.VAT_RATE,
        RESOURCE_TYPE.NUMBER_SERIES,
        RESOURCE_TYPE.CONTACT,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );

export type InvoicePrefill = Awaited<
  ReturnType<NonNullable<ReturnType<typeof invoicePrefillOptions>["queryFn"]>>
>;

export type { InvoiceStatus };

export const clientInvoicesKeys = {
  /** Every period's prefill of one client, which a saved invoice makes stale. */
  prefillRoot: (clientId: string) =>
    ["client-invoices", clientId, "prefill"] as const,
  prefill: (
    clientId: string,
    period: { periodStart: string | null; periodEnd: string | null },
  ) => [...clientInvoicesKeys.prefillRoot(clientId), period] as const,
};

export const clientInvoicePrefillOptions = (
  clientId: string,
  period: { periodStart: string | null; periodEnd: string | null },
) =>
  queryOptions({
    queryKey: clientInvoicesKeys.prefill(clientId, period),
    staleTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api["client-invoices"]({ clientId }).prefill.get({
          query: {
            ...(period.periodStart === null
              ? {}
              : { periodStart: period.periodStart }),
            ...(period.periodEnd === null
              ? {}
              : { periodEnd: period.periodEnd }),
          },
          fetch: { signal },
        }),
      ),
  });

export type ClientInvoicePrefill = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof clientInvoicePrefillOptions>["queryFn"]>
  >
>;
