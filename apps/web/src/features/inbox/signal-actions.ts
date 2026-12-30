import type { QueryKey } from "@tanstack/react-query";
import { Result } from "better-result";

import type { SuggestionKind } from "@stll/api-contract/signals";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";

type SignalClient = ReturnType<typeof api.signals>;

const signalClient = (signalId: string): SignalClient =>
  api.signals({ signalId: toSafeId<"signal">(signalId) });

type SignalMutationArgs = { signalId: string };

type ClientSignalAcceptanceResult = {
  type: "workspace";
  workspaceId: string;
};

const reopenSignal = async (
  { signalId }: SignalMutationArgs,
  request: IdempotentRequest,
) =>
  Result.tryPromise(async () => {
    unwrapApiResponse(
      await signalClient(signalId).reopenings.post(undefined, request),
    );
  });

const dismissSignal = async (
  { signalId, reason }: SignalMutationArgs & { reason: string | null },
  request: IdempotentRequest,
) =>
  Result.tryPromise(async () => {
    unwrapApiResponse(
      await signalClient(signalId).dismissals.post({ reason }, request),
    );
  });

const acceptSignal = async (
  {
    signalId,
    suggestionKind,
    dueDate,
    result,
  }: SignalMutationArgs & {
    suggestionKind: SuggestionKind;
    dueDate?: string;
    result?: ClientSignalAcceptanceResult;
  },
  request: IdempotentRequest,
) =>
  Result.tryPromise(async () => {
    const accepted = unwrapApiResponse(
      await signalClient(signalId).acceptances.post(
        {
          suggestionKind,
          ...(dueDate ? { dueDate } : {}),
          ...(result
            ? {
                result: {
                  type: result.type,
                  workspaceId: toSafeId<"workspace">(result.workspaceId),
                },
              }
            : {}),
        },
        request,
      ),
    );
    return accepted;
  });

/** `decisionKey` is the key of the shared flight the decisions run in. */
export const useIdempotentSignalActions = (decisionKey: QueryKey) => {
  const submit = useIdempotentSubmit(decisionKey);
  return {
    reopenSignal: async (body: SignalMutationArgs) =>
      await submit.run({
        operation: `signal-reopen:${body.signalId}`,
        body,
        send: reopenSignal,
      }),
    dismissSignal: async (body: Parameters<typeof dismissSignal>[0]) =>
      await submit.run({
        operation: `signal-dismiss:${body.signalId}`,
        body,
        send: dismissSignal,
      }),
    acceptSignal: async (body: Parameters<typeof acceptSignal>[0]) =>
      await submit.run({
        operation: `signal-accept:${body.signalId}`,
        body,
        send: acceptSignal,
      }),
  };
};
