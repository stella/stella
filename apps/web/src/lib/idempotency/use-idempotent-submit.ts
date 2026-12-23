import { useState } from "react";

import { useStore } from "zustand";

import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  createSubmitState,
  runDatedSubmit,
  runSubmit,
} from "@/lib/idempotency/idempotent-submit.logic";
import type {
  DatedSubmitRunOptions,
  SubmitOptions,
  SubmitRunOptions,
} from "@/lib/idempotency/idempotent-submit.logic";
import { createUuid } from "@/lib/uuid";

export type IdempotentRequest = { headers: { "Idempotency-Key": string } };

/** Failed attempts retain their keys; overlapping attempts replay in submission order. */
export const useIdempotentSubmit = () => {
  const user = useMaybeAuthenticatedUser();
  const scopeOperation = (operation: string) =>
    JSON.stringify([user?.id, user?.activeOrganizationId, operation]);
  const [state] = useState(() => createSubmitState(createUuid));
  const sentDays = useStore(state.sentDays);
  return {
    prepare: <TBody>({ body, operation }: SubmitOptions<TBody>) =>
      state.prepare({ body, operation: scopeOperation(operation) }).request,
    run: async <TBody, TResult>({
      body,
      operation,
      request,
      send,
    }: SubmitRunOptions<TBody, TResult>) =>
      await runSubmit({
        state,
        body,
        operation: scopeOperation(operation),
        request,
        send,
      }),
    /**
     * Sends a request that has a day. `send` gets the day to write into it:
     * the picked one, or for an automatic day the one the same request was
     * first sent with while it is unconfirmed, and today otherwise.
     */
    runDated: async <TBody, TResult>({
      body,
      day,
      operation,
      send,
    }: DatedSubmitRunOptions<TBody, TResult>) =>
      await runDatedSubmit({
        state,
        body,
        day,
        operation: scopeOperation(operation),
        send,
      }),
    /**
     * The day `runDated` keeps for this request while it is unconfirmed, or
     * null when it would be sent with today. A form shows it as its date.
     */
    sentDay: <TBody>({ body, operation }: SubmitOptions<TBody>) =>
      sentDays.get(
        state.undatedRequest({ body, operation: scopeOperation(operation) }),
      )?.day ?? null,
    reset: state.reset,
  };
};
