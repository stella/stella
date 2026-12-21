import { useMutation } from "@tanstack/react-query";
import type { MutateOptions, UseMutationOptions } from "@tanstack/react-query";
import { panic, Result, TaggedError } from "better-result";

import type { HandlerExceptionScope } from "@stll/errors";

import { readQueryResult } from "@/lib/errors/query-result";
import {
  IDEMPOTENT_SUBMISSION,
  MUTATION_HANDLER_ID,
} from "@/lib/idempotency/mutation-submission.logic";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";

export class MutationPreparationError extends TaggedError(
  "MutationPreparationError",
)<{
  message: string;
  cause: unknown;
}> {}

type MutationSubmission<TVariables, TData, TError, TContext> = {
  [IDEMPOTENT_SUBMISSION]: TVariables;
  [MUTATION_HANDLER_ID]: string | undefined;
  execute: () => Promise<TData>;
  lifecycle: {
    [
      K in "onMutate" | "onSuccess" | "onError" | "onSettled"
    ]: UseMutationOptions<TData, TError, TVariables, TContext | undefined>[K];
  };
};

type IdempotentMutationOptions<TData, TError, TVariables, TContext> = Omit<
  UseMutationOptions<TData, TError, TVariables, TContext | undefined>,
  "mutationFn"
> & {
  idempotencyScope?: string;
  failureScope?: (variables: TVariables) => HandlerExceptionScope;
  mutationFn: (
    variables: TVariables,
    request: IdempotentRequest,
  ) => Promise<TData>;
};

const callbacksForSubmission = <TData, TError, TVariables, TContext>(
  callbacks: MutateOptions<TData, TError, TVariables, TContext> | undefined,
) =>
  ({
    onSuccess: (data, submission, result, context) =>
      callbacks?.onSuccess?.(
        data,
        submission[IDEMPOTENT_SUBMISSION],
        result,
        context,
      ),
    onError: (error, submission, result, context) =>
      callbacks?.onError?.(
        error,
        submission[IDEMPOTENT_SUBMISSION],
        result,
        context,
      ),
    onSettled: (...args) => {
      const [data, error, submission, result, context] = args;
      return callbacks?.onSettled?.(
        data,
        error,
        submission[IDEMPOTENT_SUBMISSION],
        result,
        context,
      );
    },
  }) satisfies MutateOptions<
    TData,
    TError,
    MutationSubmission<TVariables, TData, TError, TContext>,
    TContext | undefined
  >;

const completionCallbacks = <TData, TError, TVariables, TContext>() =>
  ({
    onSuccess: (data, submission, result, context) =>
      submission.lifecycle.onSuccess?.(
        data,
        submission[IDEMPOTENT_SUBMISSION],
        result,
        context,
      ),
    onError: (error, submission, result, context) =>
      submission.lifecycle.onError?.(
        error,
        submission[IDEMPOTENT_SUBMISSION],
        result,
        context,
      ),
    onSettled: (...args) => {
      const [data, error, submission, result, context] = args;
      return submission.lifecycle.onSettled?.(
        data,
        error,
        submission[IDEMPOTENT_SUBMISSION],
        result,
        context,
      );
    },
  }) satisfies UseMutationOptions<
    TData,
    TError,
    MutationSubmission<TVariables, TData, TError, TContext>,
    TContext | undefined
  >;

/** Capture the intent before TanStack starts a mutation, so every automatic retry keeps its key. */
export const useIdempotentMutation = <
  TData,
  TError = Error,
  TVariables = void,
  TContext = unknown,
>({
  mutationFn,
  idempotencyScope = "mutation",
  failureScope,
  onMutate,
  onSuccess,
  onError,
  onSettled,
  ...options
}: IdempotentMutationOptions<TData, TError, TVariables, TContext>) => {
  const submit = useIdempotentSubmit();
  const mutation = useMutation({
    ...options,
    mutationFn: async (
      submission: MutationSubmission<TVariables, TData, TError, TContext>,
    ) => await submission.execute(),
    onMutate: async (submission, context) =>
      await submission.lifecycle.onMutate?.(
        submission[IDEMPOTENT_SUBMISSION],
        context,
      ),
    ...completionCallbacks<TData, TError, TVariables, TContext>(),
  });
  const captureSubmission = (variables: TVariables) => {
    const operation = idempotencyScope;
    const send = mutationFn;
    const prepare = () => ({
      request: submit.prepare({ body: variables, operation }),
      handlerId: failureScope?.(variables).handlerId,
    });
    // Scoped failures must reach the cache and callbacks even when no request can be sent.
    const prepared = failureScope
      ? Result.try({
          try: prepare,
          catch: (cause) =>
            new MutationPreparationError({
              message: "Failed to prepare mutation",
              cause,
            }),
        })
      : Result.ok(prepare());
    return {
      [IDEMPOTENT_SUBMISSION]: variables,
      [MUTATION_HANDLER_ID]: Result.isError(prepared)
        ? "useIdempotentMutation.prepare"
        : prepared.value.handlerId,
      // Query observers refresh pending options on rerender. The lifecycle
      // belongs to the same render that captured the request and its target.
      lifecycle: { onMutate, onSuccess, onError, onSettled },
      execute: async () => {
        const { request } = readQueryResult(prepared);
        return await submit.run({ body: variables, operation, request, send });
      },
    };
  };
  const actions = {
    mutate: (
      variables: TVariables,
      callbacks?: MutateOptions<TData, TError, TVariables, TContext>,
    ) => {
      mutation.mutate(
        captureSubmission(variables),
        callbacksForSubmission(callbacks),
      );
    },
    mutateAsync: async (
      variables: TVariables,
      callbacks?: MutateOptions<TData, TError, TVariables, TContext>,
    ) =>
      await mutation.mutateAsync(
        captureSubmission(variables),
        callbacksForSubmission(callbacks),
      ),
    reset: () => {
      submit.reset();
      mutation.reset();
    },
  };
  switch (mutation.status) {
    case "idle":
      return { ...mutation, ...actions, variables: undefined };
    case "pending":
      return {
        ...mutation,
        ...actions,
        variables: mutation.variables[IDEMPOTENT_SUBMISSION],
      };
    case "error":
      return {
        ...mutation,
        ...actions,
        variables: mutation.variables[IDEMPOTENT_SUBMISSION],
      };
    case "success":
      return {
        ...mutation,
        ...actions,
        variables: mutation.variables[IDEMPOTENT_SUBMISSION],
      };
    default:
      mutation satisfies never;
      return panic("Unhandled idempotent mutation status");
  }
};
