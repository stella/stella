import { useState } from "react";
import type { Dispatch, SetStateAction } from "react";

import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DataTag, QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type {
  ReaderAnswer,
  ReaderAnswerAnchor,
} from "@stll/api-contract/reader-answers";
import { Temporal } from "@stll/time";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { useExternalSyncEffect } from "@stll/ui/effects";

import { getCoreTranslator } from "@/i18n/translator";
import { getAnalytics } from "@/lib/analytics/provider";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { APIError } from "@/lib/errors/api";
import { captureQueryError, readQueryResult } from "@/lib/errors/query-result";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import {
  allUnownedReaderClaimsExpired,
  projectExpiredReaderAnswers,
  readerAnswerClaimRemainder,
  readerAnswerPollDelay,
} from "./reader-answers-polling";
import {
  changeReaderAnswerVisibility,
  deleteReaderAnswer,
  readerAnswersOptions,
  streamReaderAnswer,
} from "./reader-answers-query";
import {
  applyReaderAnswerEvent,
  ReaderAnswerFailure,
} from "./reader-answers.logic";
import type { ReaderAnswerFailureNotice } from "./reader-answers.logic";
import { useReaderAnswerLanguage } from "./use-reader-answer-language";

// oxlint-disable-next-line no-restricted-properties -- Claim clock is used by query fetch/interval callbacks for client recovery; it does not determine rendered SSR or hydration snapshots.
const readerPollingNow = () => Temporal.Now.instant().epochMilliseconds;
const MIN_RECOVERY_REQUEST_TIMEOUT_MS = 5000;
const TERMINAL_READER_ANSWER_STATUSES = {
  streaming: false,
  complete: true,
  failed: true,
} as const satisfies Record<
  ReaderAnswer["messages"][number]["status"],
  boolean
>;

const createReaderAnswerRuntime = (scope: string) => {
  let phase: "active" | "cancelled" = "active";
  const controllers = new Set<AbortController>();
  const ownedMessageIds = new Set<string>();
  return {
    scope,
    ownedMessageIds,
    controllers,
    busy: new Set<string>(),
    settled: new Map<string, Promise<void>>(),
    isCancelled: () => phase === "cancelled",
    reactivate: () => {
      phase = "active";
    },
    cancel: () => {
      phase = "cancelled";
      ownedMessageIds.clear();
      for (const controller of controllers) {
        controller.abort();
      }
    },
  };
};
type ReaderAnswerErrorOrigin =
  { type: "operation" } | { type: "stream"; messageId: string };
type ReaderAnswerErrors = ReadonlyMap<
  string,
  ReaderAnswerErrorOrigin & { error: APIError | ReaderAnswerFailure }
>;
type ReaderAnswerFailureNoticesOptions = {
  answers: readonly ReaderAnswer[];
  failures: ReaderAnswerErrors;
  queryError: Error | null;
};
const readerAnswerFailureNotices = ({
  answers,
  failures,
  queryError,
}: ReaderAnswerFailureNoticesOptions): ReaderAnswerFailureNotice[] => {
  const notices: ReaderAnswerFailureNotice[] = [];
  const transientMessages = new Set<string>();
  for (const failure of failures.values()) {
    switch (failure.type) {
      case "operation":
        notices.push({ type: "operation", error: failure.error });
        break;
      case "stream":
        transientMessages.add(failure.messageId);
        notices.push({
          type: "message",
          messageId: failure.messageId,
          error: failure.error,
        });
        break;
      default:
        failure satisfies never;
        panic("Unknown reader answer error origin");
    }
  }
  for (const answer of answers) {
    const message = answer.messages.findLast(
      (candidate) => candidate.role === "assistant",
    );
    if (
      message?.status !== "failed" ||
      message.errorCode === null ||
      transientMessages.has(message.id)
    ) {
      continue;
    }
    notices.push({
      type: "message",
      messageId: message.id,
      error: new ReaderAnswerFailure({
        kind: "model",
        code: message.errorCode,
        message: "Reader answer generation failed",
      }),
    });
  }
  if (queryError !== null) {
    notices.push({ type: "operation", error: queryError });
  }
  return notices;
};
type ReaderAnswerOperation =
  | "explain"
  | "follow-up"
  | "regenerate"
  | "remove"
  | `visibility.${ReaderAnswer["visibility"]}`;

type RecordReaderAnswerErrorOptions = {
  operation: ReaderAnswerOperation;
  key: string;
  cause: unknown;
  origin: ReaderAnswerErrorOrigin;
  setErrors: Dispatch<SetStateAction<ReaderAnswerErrors>>;
};
const recordReaderAnswerError = ({
  operation,
  key,
  cause,
  origin,
  setErrors,
}: RecordReaderAnswerErrorOptions) => {
  getAnalytics().captureError(cause, {
    fingerprintKey: "recordReaderAnswerError:cause",
    scope: {
      type: "handler",
      handlerId: `reader-answer.${origin.type}.${operation}`,
    },
  });
  const error =
    APIError.is(cause) || ReaderAnswerFailure.is(cause)
      ? cause
      : new ReaderAnswerFailure({
          kind: "request",
          message: "Reader answer request failed",
        });
  switch (origin.type) {
    case "operation":
      setErrors((current) =>
        new Map(current).set(key, { type: "operation", error }),
      );
      return;
    case "stream":
      setErrors((current) =>
        new Map(current).set(key, {
          type: "stream",
          messageId: origin.messageId,
          error,
        }),
      );
      return;
    default:
      origin satisfies never;
      panic("Unknown reader answer error origin");
  }
};
type StreamAnswerOptions = {
  operation: "explain" | "follow-up" | "regenerate";
  answerId: string | null;
  path: string;
  body: object;
  anchor?: ReaderAnswerAnchor;
  regenerate: boolean;
};
type RunStreamAnswerOptions = StreamAnswerOptions & {
  signal: AbortSignal;
  runtime: ReturnType<typeof createReaderAnswerRuntime>;
  queryClient: QueryClient;
  decisionId: string;
  userId: string;
  activateAnswer: (id: string) => void;
  setBusyAnswerIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setErrors: Dispatch<SetStateAction<ReaderAnswerErrors>>;
};
const runStreamAnswer = async (
  queryKey: DataTag<readonly unknown[], ReaderAnswer[], Error>,
  {
    answerId,
    operation,
    path,
    body,
    anchor,
    regenerate,
    signal,
    runtime,
    queryClient,
    decisionId,
    userId,
    activateAnswer,
    setBusyAnswerIds,
    setErrors,
  }: RunStreamAnswerOptions,
) => {
  let currentAnswerId = answerId;
  const ownership: { messageId: string | null } = { messageId: null };
  const streaming = await streamReaderAnswer({
    path,
    body,
    signal,
    onEvent: (event) => {
      if (runtime.isCancelled() || signal.aborted) {
        return;
      }
      if (event.type === "started") {
        currentAnswerId = event.answerId;
        runtime.ownedMessageIds.add(event.messageId);
        ownership.messageId = event.messageId;
        activateAnswer(event.answerId);
        setBusyAnswerIds((current) => new Set([...current, event.answerId]));
      }
      const id = currentAnswerId;
      if (id === null) {
        return;
      }
      // oxlint-disable-next-line no-restricted-properties -- A received SSE event timestamps an ephemeral client message; this callback never runs during SSR or hydration.
      const now = Temporal.Now.instant().toString();
      queryClient.setQueryData(
        queryKey,
        (current: ReaderAnswer[] | undefined) => {
          const answers = current ?? [];
          let answer = answers.find((item) => item.id === id);
          if (!answer && event.type === "started" && anchor) {
            answer = {
              id: event.answerId,
              decisionId: toSafeId<"caseLawDecision">(decisionId),
              authorId: toSafeId<"user">(userId),
              mine: true,
              kind: "explain",
              anchor,
              visibility: "private",
              messages: [],
              createdAt: now,
              updatedAt: now,
            };
          }
          if (!answer) {
            return answers;
          }
          const updated = applyReaderAnswerEvent({
            answer,
            event,
            regenerate,
            now,
          });
          return answers.some((item) => item.id === id)
            ? answers.map((item) => (item.id === id ? updated : item))
            : [...answers, updated];
        },
      );
      if (event.type !== "complete" && event.type !== "failed") {
        return;
      }
      runtime.ownedMessageIds.delete(event.messageId);
      if (event.type === "failed") {
        setErrors((current) =>
          new Map(current).set(id, {
            type: "stream",
            messageId: event.messageId,
            error: new ReaderAnswerFailure({
              kind: "model",
              code: event.errorCode,
              message: event.message,
            }),
          }),
        );
      }
    },
  });
  if (ownership.messageId !== null) {
    runtime.ownedMessageIds.delete(ownership.messageId);
  }
  if (runtime.isCancelled() || signal.aborted) {
    return Result.ok(undefined);
  }
  if (streaming.isErr() && currentAnswerId !== null) {
    const failedId = currentAnswerId;
    if (ownership.messageId !== null) {
      recordReaderAnswerError({
        operation,
        key: failedId,
        cause: streaming.error,
        origin: { type: "stream", messageId: ownership.messageId },
        setErrors,
      });
    }
    queryClient.setQueryData(queryKey, (current: ReaderAnswer[] | undefined) =>
      current?.map((answer) =>
        answer.id === failedId
          ? {
              ...answer,
              messages: answer.messages.map((message) =>
                message.status === "streaming"
                  ? {
                      ...message,
                      status: "failed",
                      content: "",
                      citations: [],
                      errorCode: null,
                      invalidCitationCount: 0,
                    }
                  : message,
              ),
            }
          : answer,
      ),
    );
  }
  if (currentAnswerId !== null) {
    const completedId = currentAnswerId;
    setBusyAnswerIds((current) => {
      const next = new Set(current);
      next.delete(completedId);
      return next;
    });
  }
  await queryClient.invalidateQueries({ queryKey });
  // An accepted stream's error is already surfaced; reconciliation may have cleared it.
  return ownership.messageId === null ? streaming : Result.ok(undefined);
};

type PerformReaderAnswerOperationOptions = Pick<
  RunStreamAnswerOptions,
  "runtime" | "queryClient" | "setBusyAnswerIds" | "setErrors"
> & {
  id: string | null;
  operationId: ReaderAnswerOperation;
  /** Who tells the person that the operation failed. */
  errorOwner: "notice" | "dialog";
  operation: (signal: AbortSignal) => Promise<void | Result<void, Error>>;
  enabled: boolean;
  authenticated: boolean;
  setIsCreating: Dispatch<SetStateAction<boolean>>;
};
type ReaderAnswerOperationResult =
  | { status: "started" }
  | { status: "failed"; error: unknown }
  | { status: "queued"; settled: Promise<void> }
  | {
      status: "refused";
      reason: "disabled" | "unauthenticated" | "cancelled" | "streaming";
    };
const performReaderAnswerOperation = async (
  queryKey: DataTag<readonly unknown[], ReaderAnswer[], Error>,
  {
    id,
    operationId,
    errorOwner,
    operation,
    enabled,
    authenticated,
    runtime,
    queryClient,
    setIsCreating,
    setBusyAnswerIds,
    setErrors,
  }: PerformReaderAnswerOperationOptions,
): Promise<ReaderAnswerOperationResult> => {
  if (!enabled) {
    return { status: "refused", reason: "disabled" };
  }
  if (!authenticated) {
    return { status: "refused", reason: "unauthenticated" };
  }
  if (runtime.isCancelled()) {
    return { status: "refused", reason: "cancelled" };
  }
  await queryClient.cancelQueries({ queryKey });
  if (runtime.isCancelled()) {
    return { status: "refused", reason: "cancelled" };
  }
  const busyKey = id ?? "create";
  if (runtime.busy.has(busyKey)) {
    return {
      status: "queued",
      settled:
        runtime.settled.get(busyKey) ??
        panic("Busy reader answer operation must have a settlement promise"),
    };
  }
  if (
    id !== null &&
    queryClient
      .getQueryData(queryKey)
      ?.find((answer) => answer.id === id)
      ?.messages.some((message) => message.status === "streaming")
  ) {
    return { status: "refused", reason: "streaming" };
  }
  runtime.busy.add(busyKey);
  let settleOperation: () => void = () => undefined;
  runtime.settled.set(
    busyKey,
    new Promise<void>((resolve) => {
      settleOperation = resolve;
    }),
  );
  const controller = new AbortController();
  runtime.controllers.add(controller);
  if (id === null) {
    setIsCreating(true);
  } else {
    setBusyAnswerIds((current) => new Set([...current, id]));
  }
  setErrors((current) => {
    const next = new Map(current);
    next.delete(busyKey);
    return next;
  });
  const outcome = await Result.tryPromise({
    try: async () => await operation(controller.signal),
    catch: (cause) => cause,
  });
  runtime.controllers.delete(controller);
  runtime.busy.delete(busyKey);
  runtime.settled.delete(busyKey);
  settleOperation();
  if (runtime.isCancelled() || controller.signal.aborted) {
    return { status: "refused", reason: "cancelled" };
  }
  const result = outcome.andThen((value) => value ?? Result.ok(undefined));
  if (result.isErr() && errorOwner === "notice") {
    recordReaderAnswerError({
      operation: operationId,
      key: busyKey,
      cause: result.error,
      origin: { type: "operation" },
      setErrors,
    });
  }
  if (id === null) {
    setIsCreating(false);
  } else {
    setBusyAnswerIds((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }
  return result.isErr()
    ? { status: "failed", error: result.error }
    : { status: "started" };
};

type ReaderAnswersRecoveryOptions = {
  decisionId: string;
  organizationId: string;
  userId: string;
  runtime: ReturnType<typeof createReaderAnswerRuntime>;
  queryClient: QueryClient;
  setErrors: Dispatch<SetStateAction<ReaderAnswerErrors>>;
};
const readerAnswersRecoveryOptions = ({
  runtime,
  queryClient,
  setErrors,
  ...key
}: ReaderAnswersRecoveryOptions) => {
  const options = readerAnswersOptions(key);
  return resourceQueryOptions(
    queryOptions({
      ...options,
      retry: false,
      networkMode: "always",
      refetchIntervalInBackground: true,
      refetchInterval: ({ state }) =>
        readerAnswerPollDelay({
          answers: state.data ?? [],
          ownedMessageIds: runtime.ownedMessageIds,
          now: readerPollingNow(),
        }),
      queryFn: async (context) => {
        const cached = queryClient.getQueryData(options.queryKey) ?? [];
        const polling = {
          answers: cached,
          ownedMessageIds: runtime.ownedMessageIds,
          now: readerPollingNow(),
        };
        const remaining = readerAnswerClaimRemainder(polling);
        const signal =
          remaining === null
            ? context.signal
            : AbortSignal.any([
                context.signal,
                // A cached deadline cannot establish whether the server finished while unmounted.
                AbortSignal.timeout(
                  Math.max(MIN_RECOVERY_REQUEST_TIMEOUT_MS, remaining),
                ),
              ]);
        const read = options.queryFn;
        if (typeof read !== "function") {
          return panic("Reader answers query must own a fetch function");
        }
        const fetched = await Result.tryPromise({
          try: async () => await read({ ...context, signal }),
          catch: (cause) =>
            cause instanceof Error
              ? cause
              : new ReaderAnswerFailure({
                  kind: "request",
                  message: "Reader answer request failed",
                }),
        });
        const now = readerPollingNow();
        if (fetched.isOk()) {
          if (!context.signal.aborted && !runtime.isCancelled()) {
            setErrors((current) => {
              const next = new Map(current);
              for (const answer of fetched.value) {
                const failure = current.get(answer.id);
                if (failure?.type !== "stream") {
                  continue;
                }
                const assistant = answer.messages.findLast(
                  (message) => message.role === "assistant",
                );
                if (
                  assistant?.id === failure.messageId &&
                  TERMINAL_READER_ANSWER_STATUSES[assistant.status]
                ) {
                  next.delete(answer.id);
                }
              }
              return next.size === current.size ? current : next;
            });
          }
          return projectExpiredReaderAnswers({
            answers: fetched.value,
            ownedMessageIds: runtime.ownedMessageIds,
            now,
          });
        }
        if (context.signal.aborted || runtime.isCancelled()) {
          return readQueryResult(fetched);
        }
        captureQueryError(fetched.error, {
          fingerprintKey: "readerAnswersRecoveryOptions.queryFn:failure",
          scope: {
            type: "handler",
            handlerId: "readerAnswersRecoveryOptions.queryFn:failure",
          },
        });
        // A failed recovery may time out expired claims, but must preserve newer terminal cache data.
        const current = {
          ...polling,
          answers: queryClient.getQueryData(options.queryKey) ?? cached,
          now,
        };
        const projected = projectExpiredReaderAnswers(current);
        queryClient.setQueryData(options.queryKey, projected);
        if (allUnownedReaderClaimsExpired(current)) {
          return projected;
        }
        return readQueryResult(fetched);
      },
    }),
    {
      resources: [RESOURCE_TYPE.CASE_LAW_DECISION],
      scope: {
        type: "organization",
        organizationId: key.organizationId,
        userId: key.userId,
      },
    },
  );
};

type SaveReaderAnswerLanguageOptions = {
  language: ReturnType<typeof useReaderAnswerLanguage>;
  nextLanguage: string;
  answerId: string | undefined;
  run: (input: StreamAnswerOptions) => Promise<ReaderAnswerOperationResult>;
};

/** Persist before regeneration so subsequent turns use the same preference. */
const saveReaderAnswerLanguage = async ({
  language,
  nextLanguage,
  answerId,
  run,
}: SaveReaderAnswerLanguageOptions) => {
  const result = await language.saveLanguage(nextLanguage);
  if (result.isErr()) {
    notifyUserError(result.error, getCoreTranslator()("errors.actionFailed"));
    return;
  }
  const saved = result.value;
  switch (saved.status) {
    case "pending":
    case "superseded":
      return;
    case "saved": {
      if (answerId === undefined) {
        return;
      }
      const input = {
        answerId,
        operation: "regenerate",
        path: `/${encodeURIComponent(answerId)}/regenerate`,
        body: saved.locale === undefined ? {} : { locale: saved.locale },
        regenerate: true,
      } satisfies StreamAnswerOptions;
      let regeneration = await run(input);
      while (regeneration.status === "queued") {
        await regeneration.settled;
        regeneration = await run(input);
      }
      if (regeneration.status === "refused") {
        notifyUserError(
          new ReaderAnswerFailure({
            kind: "request",
            message: `Reader answer regeneration refused: ${regeneration.reason}`,
          }),
          getCoreTranslator()("errors.actionFailed"),
        );
      }
      return;
    }
    default:
      saved satisfies never;
      panic("Unhandled reader answer language save status");
  }
};

/** How a removal ended, for the dialog that asked. */
const removalOutcome = (
  result: Awaited<ReturnType<typeof performReaderAnswerOperation>>,
): DestructiveConfirmOutcome => {
  const fallback = getCoreTranslator()("errors.actionFailed");
  switch (result.status) {
    case "started":
      return "done";
    case "failed": {
      const message = describeUserError(result.error, fallback);
      return message === null ? "keep-open" : { type: "failed", message };
    }
    case "queued":
      return { type: "failed", message: fallback };
    case "refused":
      return result.reason === "cancelled"
        ? "keep-open"
        : { type: "failed", message: fallback };
    default:
      result satisfies never;
      return panic("Unhandled reader answer removal");
  }
};

export type UseReaderAnswersOptions = {
  decisionId: string;
  generationMode: "enabled" | "gated";
  documentLanguage?: string;
};
export const useReaderAnswers = ({
  decisionId,
  generationMode,
  documentLanguage,
}: UseReaderAnswersOptions) => {
  const user = useMaybeAuthenticatedUser();
  const language = useReaderAnswerLanguage(documentLanguage);
  const { locale, languagePreference, isSavingLanguage } = language;
  const queryClient = useQueryClient();
  const options = readerAnswersOptions({
    decisionId,
    organizationId: user?.activeOrganizationId ?? "",
    userId: user?.id ?? "",
  });
  const scope = `${user?.activeOrganizationId ?? "guest"}:${user?.id ?? "guest"}:${decisionId}:${generationMode}`;
  const [prevScope, setPrevScope] = useState(scope);
  const [runtime, setRuntime] = useState(() =>
    createReaderAnswerRuntime(scope),
  );
  const [activation, setActivation] = useState<{
    id: string | null;
    revision: number;
  }>({ id: null, revision: 0 });
  const activateAnswer = (id: string) =>
    setActivation((current) => ({ id, revision: current.revision + 1 }));
  const [busyAnswerIds, setBusyAnswerIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [isCreating, setIsCreating] = useState(false);
  const [failures, setErrors] = useState<ReaderAnswerErrors>(new Map());
  const errors = new Map(
    Array.from(failures, ([id, { error }]) => [id, error] as const),
  );
  // A list refetch must not replace another thread's still-unsettled deltas.
  const query = useQuery({
    ...readerAnswersRecoveryOptions({
      decisionId,
      organizationId: user?.activeOrganizationId ?? "",
      userId: user?.id ?? "",
      runtime,
      queryClient,
      setErrors,
    }),
    enabled: user !== null && !isCreating && busyAnswerIds.size === 0,
  });
  if (prevScope !== scope) {
    setPrevScope(scope);
    runtime.cancel();
    setRuntime(createReaderAnswerRuntime(scope));
    setActivation({ id: null, revision: 0 });
    setBusyAnswerIds(new Set());
    setIsCreating(false);
    setErrors(new Map());
  }
  useExternalSyncEffect(() => {
    runtime.reactivate();
    return () => runtime.cancel();
  }, [runtime]);

  type PerformReaderAnswerArgs = {
    operationId: ReaderAnswerOperation;
    run: PerformReaderAnswerOperationOptions["operation"];
    errorOwner?: "notice" | "dialog";
  };
  const perform = async (
    id: string | null,
    {
      operationId,
      run: operation,
      errorOwner = "notice",
    }: PerformReaderAnswerArgs,
  ) =>
    await performReaderAnswerOperation(options.queryKey, {
      id,
      operationId,
      errorOwner,
      operation,
      enabled: generationMode === "enabled",
      authenticated: user !== null,
      runtime,
      queryClient,
      setIsCreating,
      setBusyAnswerIds,
      setErrors,
    });
  const run = async (input: StreamAnswerOptions) =>
    await perform(input.answerId, {
      operationId: input.operation,
      run: async (signal) =>
        await runStreamAnswer(options.queryKey, {
          ...input,
          signal,
          runtime,
          queryClient,
          decisionId,
          userId: user?.id ?? "",
          activateAnswer,
          setBusyAnswerIds,
          setErrors,
        }),
    });
  const answers = query.data ?? [];
  return {
    answers,
    languagePreference,
    isSavingLanguage,
    isLanguagePending: isCreating || isSavingLanguage,
    setAnswerLanguage: async (nextLanguage: string, answerId?: string) =>
      await saveReaderAnswerLanguage({ language, nextLanguage, answerId, run }),
    failureNotices: readerAnswerFailureNotices({
      answers,
      failures,
      queryError: query.error ?? language.error ?? null,
    }),
    activeAnswerId: activation.id,
    openRevision: activation.revision,
    activateAnswer,
    busyAnswerIds,
    isCreating,
    errors,
    error: errors.get("create") ?? query.error ?? language.error ?? null,
    isLoading: query.isLoading,
    createExplain: async (anchor: ReaderAnswerAnchor) => {
      await run({
        answerId: null,
        operation: "explain",
        path: "",
        body: {
          decisionId: toSafeId<"caseLawDecision">(decisionId),
          kind: "explain",
          anchor,
          ...(locale === undefined ? {} : { locale }),
        },
        anchor,
        regenerate: false,
      });
    },
    followUp: async (answerId: string, question: string) => {
      await run({
        answerId,
        operation: "follow-up",
        path: `/${encodeURIComponent(answerId)}/messages`,
        body: { question, ...(locale === undefined ? {} : { locale }) },
        regenerate: false,
      });
    },
    regenerate: async (answerId: string) => {
      await run({
        answerId,
        operation: "regenerate",
        path: `/${encodeURIComponent(answerId)}/regenerate`,
        body: locale === undefined ? {} : { locale },
        regenerate: true,
      });
    },
    remove: async (answerId: string): Promise<DestructiveConfirmOutcome> => {
      const result = await perform(answerId, {
        operationId: "remove",
        errorOwner: "dialog",
        run: async (signal) => {
          await deleteReaderAnswer(answerId, signal);
          if (runtime.isCancelled() || signal.aborted) {
            return;
          }
          queryClient.setQueryData(
            options.queryKey,
            (current: ReaderAnswer[] | undefined) =>
              current?.filter((answer) => answer.id !== answerId),
          );
          setActivation((current) =>
            current.id === answerId
              ? { id: null, revision: current.revision }
              : current,
          );
        },
      });
      return removalOutcome(result);
    },
    setVisibility: async (
      answerId: string,
      visibility: ReaderAnswer["visibility"],
    ) =>
      await perform(answerId, {
        operationId: `visibility.${visibility}`,
        run: async (signal) => {
          await changeReaderAnswerVisibility(answerId, visibility, signal);
          if (runtime.isCancelled() || signal.aborted) {
            return;
          }
          queryClient.setQueryData(
            options.queryKey,
            (current: ReaderAnswer[] | undefined) =>
              current?.map((answer) =>
                answer.id === answerId ? { ...answer, visibility } : answer,
              ),
          );
        },
      }),
  };
};
