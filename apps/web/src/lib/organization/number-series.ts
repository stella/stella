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
};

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
) => {
  const result = unwrapApiResponse(
    await api["number-series"]({
      numberSeriesId: toSafeId<"numberSeries">(options.id),
    }).preview.get({ query: { issueDate: options.date }, fetch: { signal } }),
  );
  const { availability } = result;
  if (availability !== "available" && availability !== "already_allocated") {
    panic("Unexpected number series preview availability");
  }
  return { ...result, availability };
};

export const numberSeriesPreviewOptions = (
  options: NumberSeriesPreviewOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: numberSeriesKeys.preview(options),
      queryFn: async ({ signal }) => getNumberSeriesPreview(options, signal),
    }),
    {
      resources: [RESOURCE_TYPE.NUMBER_SERIES],
      scope: { type: "organization", organizationId: options.organizationId },
    },
  );
export type NumberSeriesPreviewData = Awaited<
  ReturnType<typeof getNumberSeriesPreview>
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
