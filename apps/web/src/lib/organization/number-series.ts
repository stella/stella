import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { stringCursorSeed } from "@/lib/infinite-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const numberSeriesKeys = {
  all: (organizationId: string) => ["number-series", organizationId] as const,
  preview: ({
    organizationId,
    id,
    date,
  }: {
    organizationId: string;
    id: string;
    date: string;
  }) => [...numberSeriesKeys.all(organizationId), "preview", id, date] as const,
  draft: ({ organizationId, draft, today }: NumberSeriesDraftPreviewOptions) =>
    [
      ...numberSeriesKeys.all(organizationId),
      "draft",
      draft.numberSeriesId,
      draft.documentType,
      draft.pattern,
      draft.padding,
      draft.sellerProfileId,
      draft.nextSequence,
      today,
    ] as const,
};

/** A series as the form holds it, before it is saved. */
export type NumberSeriesDraft = NonNullable<
  Parameters<(typeof api)["number-series"]["preview"]["get"]>[0]
>["query"];

const listNumberSeries = async (
  cursor: string | undefined,
  signal: AbortSignal,
) =>
  unwrapApiResponse(
    await api["number-series"].get({
      query: { ...(cursor === undefined ? {} : { cursor }) },
      fetch: { signal },
    }),
  );

export const numberSeriesOptions = (organizationId: string) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: numberSeriesKeys.all(organizationId),
      initialPageParam: stringCursorSeed(),
      queryFn: async ({ pageParam, signal }) =>
        listNumberSeries(pageParam, signal),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.NUMBER_SERIES],
      scope: { type: "organization", organizationId },
    },
  );

type NumberSeriesPreviewOptions = {
  organizationId: string;
  id: string;
  date: string;
};

const getNumberSeriesPreview = async (
  options: NumberSeriesPreviewOptions,
  signal: AbortSignal,
) =>
  unwrapApiResponse(
    await api["number-series"]({
      numberSeriesId: toSafeId<"numberSeries">(options.id),
    }).preview.get({ query: { issueDate: options.date }, fetch: { signal } }),
  );

export const numberSeriesPreviewOptions = (
  options: NumberSeriesPreviewOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: numberSeriesKeys.preview(options),
      queryFn: async ({ signal }) => getNumberSeriesPreview(options, signal),
      staleTime: 0,
    }),
    {
      resources: [RESOURCE_TYPE.NUMBER_SERIES, RESOURCE_TYPE.INVOICE],
      scope: { type: "organization", organizationId: options.organizationId },
    },
  );
export type NumberSeriesPreviewData = Awaited<
  ReturnType<typeof getNumberSeriesPreview>
>;

const getNumberSeriesDraftPreview = async (
  draft: NumberSeriesDraft,
  signal: AbortSignal,
) =>
  unwrapApiResponse(
    await api["number-series"].preview.get({ query: draft, fetch: { signal } }),
  );

type NumberSeriesDraftPreviewOptions = {
  organizationId: string;
  draft: NumberSeriesDraft;
  /** The day the number is for; the API reads it itself. Null until known. */
  today: string | null;
};

export const numberSeriesDraftPreviewOptions = (
  options: NumberSeriesDraftPreviewOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: numberSeriesKeys.draft(options),
      queryFn: async ({ signal }) =>
        getNumberSeriesDraftPreview(options.draft, signal),
      // Every issue moves the count, so each look asks again.
      staleTime: 0,
    }),
    {
      // An issued or deleted invoice changes the next number.
      resources: [RESOURCE_TYPE.NUMBER_SERIES, RESOURCE_TYPE.INVOICE],
      scope: { type: "organization", organizationId: options.organizationId },
    },
  );
export type NumberSeriesDraftPreviewData = Awaited<
  ReturnType<typeof getNumberSeriesDraftPreview>
>;

export type NumberSeries = Awaited<
  ReturnType<typeof listNumberSeries>
>["items"][number];
export type NumberSeriesInput = Parameters<
  (typeof api)["number-series"]["post"]
>[0];
type NumberSeriesPatch = Parameters<
  ReturnType<(typeof api)["number-series"]>["patch"]
>[0];
export type NumberSeriesCommand =
  | { type: "create"; values: NumberSeriesInput }
  | { type: "update"; id: string; values: NumberSeriesPatch }
  | { type: "default"; id: string }
  | { type: "archive"; id: string };

export const sendNumberSeriesCommand = async (
  command: NumberSeriesCommand,
  request: IdempotentRequest,
) => {
  if (command.type === "create") {
    return unwrapApiResponse(
      await api["number-series"].post(command.values, request),
    );
  }
  const series = api["number-series"]({
    numberSeriesId: toSafeId<"numberSeries">(command.id),
  });
  switch (command.type) {
    case "update":
      return unwrapApiResponse(await series.patch(command.values));
    case "default":
      return unwrapApiResponse(await series.default.post());
    case "archive":
      return unwrapApiResponse(await series.archive.post());
    default:
      command satisfies never;
      return panic("Unexpected number series command");
  }
};
