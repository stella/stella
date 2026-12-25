import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { type InvoiceStatus, RESOURCE_TYPE } from "@stll/api-contract";

import type { InvoiceDocumentType } from "@/components/billing/invoice-document-type";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type {
  BillingReadGrant,
  InvoicePrefillGrant,
} from "@/lib/organization/permissions/permission-grant";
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

type InvoicesInfiniteOptions = {
  workspaceId: string;
  limit: number;
  documentType: InvoiceDocumentType | null;
};

/** One page of a matter's invoices; a null type lists every document. */
export const invoicesInfiniteOptions = (
  grant: BillingReadGrant,
  { workspaceId, limit, documentType }: InvoicesInfiniteOptions,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: invoicesKeys.infinite(workspaceId, limit, documentType),
      queryFn: async ({ pageParam, signal }) => {
        const response = await api.invoices({ workspaceId }).get({
          grant,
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
      organizationReads: [RESOURCE_TYPE.INVOICE],
    },
  );

type InvoiceByIdOptions = {
  workspaceId: string;
  invoiceId: string;
};

export const invoiceByIdOptions = (
  grant: BillingReadGrant,
  invoice: InvoiceByIdOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: invoicesKeys.byId(invoice.workspaceId, invoice.invoiceId),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      queryFn: async ({ signal }) => {
        const response = await api
          .invoices({ workspaceId: invoice.workspaceId })({
            invoiceId: invoice.invoiceId,
          })
          .get({
            grant,
            fetch: { signal },
          });

        return unwrapApiResponse(response);
      },
    }),
    {
      // The work it bills, with each document's name, and how it can be taken back.
      // Not refreshed by workspace: the matter only decides which invoices are its own.
      resources: [
        RESOURCE_TYPE.INVOICE,
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.EXPENSE,
        RESOURCE_TYPE.ENTITY,
      ],
      scope: { type: "workspace", workspaceId: invoice.workspaceId },
      organizationReads: [
        RESOURCE_TYPE.INVOICE,
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.EXPENSE,
        RESOURCE_TYPE.SELLER_PROFILE,
        RESOURCE_TYPE.NUMBER_SERIES,
      ],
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
      // With the client's addresses and the sender a new email would name.
      // Not refreshed by workspace: the matter only decides which invoices are its own.
      resources: [RESOURCE_TYPE.INVOICE, RESOURCE_TYPE.CONTACT],
      scope: { type: "workspace", workspaceId },
      organizationReads: [
        RESOURCE_TYPE.INVOICE,
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.SELLER_PROFILE,
        RESOURCE_TYPE.ORGANIZATION,
      ],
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
      // With the client's addresses and the sender a new email would name.
      // Not refreshed by workspace: the matter only decides which invoices are its own.
      resources: [RESOURCE_TYPE.INVOICE, RESOURCE_TYPE.CONTACT],
      scope: { type: "workspace", workspaceId },
      organizationReads: [
        RESOURCE_TYPE.INVOICE,
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.SELLER_PROFILE,
        RESOURCE_TYPE.ORGANIZATION,
      ],
    },
  );

/**
 * Only the handoff from the preload over the loader to the page: long enough
 * to read once, too short to show work billed elsewhere since.
 */
const OPENING_READ_FRESH_MS = 2000;

type InvoicePrefillOptions = {
  workspaceId: string;
};

/**
 * What a new invoice in the matter starts from: unbilled entries and
 * expenses, the seller, buyer, VAT and payment term with their sources.
 * Billing elsewhere changes what is unbilled, so an answer serves the opening
 * it was read for (its preload, loader and page) and no later one.
 */
export const invoicePrefillOptions = (
  grant: InvoicePrefillGrant,
  { workspaceId }: InvoicePrefillOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [...invoicesKeys.all(workspaceId), "prefill"],
      staleTime: OPENING_READ_FRESH_MS,
      queryFn: async ({ signal }) => {
        const response = await api
          .invoices({ workspaceId })
          .prefill.get({ grant, query: {}, fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      // Organization events left out for workspace: a matter's status and members set no line of a new invoice.
      // Organization events left out for rate_table: the billing arrangement is the matter's own.
      resources: [
        RESOURCE_TYPE.INVOICE,
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.EXPENSE,
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.RATE_TABLE,
      ],
      scope: { type: "workspace", workspaceId },
      organizationReads: [
        RESOURCE_TYPE.INVOICE,
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.EXPENSE,
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.SELLER_PROFILE,
        RESOURCE_TYPE.VAT_RATE,
        RESOURCE_TYPE.NUMBER_SERIES,
        RESOURCE_TYPE.ORGANIZATION,
      ],
    },
  );

export type InvoicePrefill = Awaited<
  ReturnType<NonNullable<ReturnType<typeof invoicePrefillOptions>["queryFn"]>>
>;

export type { InvoiceStatus };

const clientInvoicesKeys = {
  prefill: (
    clientId: string,
    period: { periodStart: string | null; periodEnd: string | null },
  ) => ["client-invoices", clientId, "prefill", period] as const,
};

type ClientInvoicePrefillOptions = {
  organizationId: string;
  userId: string;
  clientId: string;
  period: { periodStart: string | null; periodEnd: string | null };
};

export const clientInvoicePrefillOptions = (
  grant: InvoicePrefillGrant,
  { organizationId, userId, clientId, period }: ClientInvoicePrefillOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: clientInvoicesKeys.prefill(clientId, period),
      staleTime: 0,
      // An answer kept after the sheet closed would show on reopening, before
      // the current one lands.
      gcTime: 0,
      refetchOnWindowFocus: false,
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api["client-invoices"]({ clientId }).prefill.get({
            grant,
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
    }),
    {
      // Unbilled work of every matter of the client, priced and addressed as
      // an invoice created now would be.
      resources: [
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.EXPENSE,
        RESOURCE_TYPE.INVOICE,
        RESOURCE_TYPE.RATE_TABLE,
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.SELLER_PROFILE,
        RESOURCE_TYPE.VAT_RATE,
        RESOURCE_TYPE.NUMBER_SERIES,
        RESOURCE_TYPE.ORGANIZATION,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

export type ClientInvoicePrefill = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof clientInvoicePrefillOptions>["queryFn"]>
  >
>;
