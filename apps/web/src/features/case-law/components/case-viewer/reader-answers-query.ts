import { queryOptions } from "@tanstack/react-query";
import { Result } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type {
  ReaderAnswer,
  ReaderAnswerStreamEvent,
} from "@stll/api-contract/reader-answers";
import { READER_ANSWER_DEADLINE_MS } from "@stll/api-contract/reader-answers";
import { pushEach } from "@stll/collections";
import {
  iterateBodyWithIdleDeadline,
  readBodyJsonWithIdleDeadline,
} from "@stll/fetch/body-reader";

import { sessionFetch } from "@/lib/account/session-fetch";
import { api } from "@/lib/api";
import { getApiRequestHeaders } from "@/lib/api-request-context";
import { apiUrl } from "@/lib/api-url";
import { APIError, toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { readQueryResult } from "@/lib/errors/query-result";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import {
  consumeReaderAnswerStream,
  ReaderAnswerFailure,
} from "./reader-answers.logic";

type ReaderAnswersKey = {
  decisionId: string;
  organizationId: string;
  userId: string;
};
export const readerAnswersOptions = ({
  decisionId,
  organizationId,
  userId,
}: ReaderAnswersKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["reader-answers", organizationId, userId, decisionId],
      queryFn: async ({ signal }): Promise<ReaderAnswer[]> => {
        const queryDecisionId = toSafeId<"caseLawDecision">(decisionId);
        const answers: ReaderAnswer[] = [];
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const pageRequest = {
            query: {
              decisionId: queryDecisionId,
              limit: 50,
              ...(cursor === undefined ? {} : { cursor }),
            },
            fetch: { signal },
          };
          const fetched = await Result.tryPromise(async () =>
            unwrapApiResponse(
              // oxlint-disable-next-line no-network-await-in-loop/no-network-await-in-loop -- The next page cursor is known only after the preceding response.
              await api.reader.answers.get(pageRequest),
            ),
          );
          if (fetched.isErr()) {
            // Preserve refused responses and programming failures; only the
            // typed network branch becomes this query's request failure.
            const { cause } = fetched.error;
            const requestCause =
              APIError.is(cause) && cause.transportKind === "network"
                ? cause.cause
                : cause;
            const failure =
              requestCause instanceof Error &&
              !(
                APIError.is(cause) &&
                cause.transportKind === "network" &&
                requestCause instanceof TypeError
              )
                ? requestCause
                : new ReaderAnswerFailure({
                    kind: "request",
                    message: "Reader answer request failed",
                    cause: requestCause,
                  });
            return readQueryResult(Result.err(failure));
          }
          const page = fetched.value;
          pushEach(answers, page.items);
          cursor = page.nextCursor ?? undefined;
          if (cursor !== undefined) {
            if (cursors.has(cursor)) {
              return readQueryResult(
                Result.err(
                  new ReaderAnswerFailure({
                    kind: "protocol",
                    message: "Reader answer pagination did not advance",
                  }),
                ),
              );
            }
            cursors.add(cursor);
          }
        } while (cursor !== undefined);
        return answers;
      },
      staleTime: 0,
    }),
    {
      resources: [RESOURCE_TYPE.CASE_LAW_DECISION],
      scope: { type: "organization", organizationId, userId },
    },
  );

type StreamReaderAnswerOptions = {
  path: string;
  body: object;
  signal: AbortSignal;
  onEvent: (event: ReaderAnswerStreamEvent) => void;
};
export const streamReaderAnswer = async ({
  path,
  body,
  signal,
  onEvent,
}: StreamReaderAnswerOptions) => {
  const fetched = await Result.tryPromise(
    async () =>
      await sessionFetch(apiUrl(`/reader/answers${path}`), {
        method: "POST",
        signal,
        timeout: { type: "headers", ms: READER_ANSWER_DEADLINE_MS },
        headers: {
          ...getApiRequestHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
  );
  if (fetched.isErr()) {
    return Result.err(fetched.error);
  }
  const response = fetched.value;
  if (!response.ok) {
    const decoded = await Result.tryPromise(
      async (): Promise<unknown> =>
        await readBodyJsonWithIdleDeadline(response, {
          idleMs: READER_ANSWER_DEADLINE_MS,
          signal,
        }),
    );
    if (decoded.isErr()) {
      return Result.err(decoded.error);
    }
    return Result.err(
      toAPIError({ status: response.status, value: decoded.value }),
    );
  }
  if (
    !response.body ||
    !response.headers.get("content-type")?.includes("text/event-stream")
  ) {
    const cancelled = await Result.tryPromise(
      async () => await response.body?.cancel(),
    );
    if (cancelled.isErr()) {
      return Result.err(cancelled.error);
    }
    return Result.err(
      new ReaderAnswerFailure({
        kind: "protocol",
        message: "Missing reader answer stream",
      }),
    );
  }
  return await consumeReaderAnswerStream({
    chunks: iterateBodyWithIdleDeadline(response, {
      idleMs: READER_ANSWER_DEADLINE_MS,
      signal,
    }),
    signal,
    onEvent,
  });
};

export const deleteReaderAnswer = async (
  answerId: string,
  signal: AbortSignal,
) =>
  unwrapApiResponse(
    await api.reader
      .answers({ answerId: toSafeId<"legalReaderAnswer">(answerId) })
      .delete({ fetch: { signal } }),
  );
export const changeReaderAnswerVisibility = async (
  answerId: string,
  visibility: ReaderAnswer["visibility"],
  signal: AbortSignal,
) =>
  unwrapApiResponse(
    await api.reader
      .answers({ answerId: toSafeId<"legalReaderAnswer">(answerId) })
      .patch({ visibility }, { fetch: { signal } }),
  );
