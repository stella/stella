import { useContext, useState } from "react";

import { QueryClientContext } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { panic } from "better-result";
import { useStore } from "zustand";

import { clientKeyedState } from "@/lib/account/query-client-state";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  createSubmitState,
  datedRequest,
  runDatedSubmit,
  runSubmit,
} from "@/lib/idempotency/idempotent-submit.logic";
import type {
  DatedSend,
  DatedSubmitRunOptions,
  RepeatableSend,
  SubmitDay,
  SubmitOptions,
  SubmitRunOptions,
  TakesRequest,
} from "@/lib/idempotency/idempotent-submit.logic";
import { SubmissionFingerprint } from "@/lib/idempotency/submission-fingerprint";
import type { FileFree } from "@/lib/idempotency/submission-fingerprint";
import { createUuid } from "@/lib/uuid";

export type IdempotentRequest = { headers: { "Idempotency-Key": string } };

/** A submission that gets its key at once, so it holds no file to read. */
type FileFreeSubmit<TBody> = SubmitOptions<TBody & FileFree<TBody>>;

const newSubmitState = () => createSubmitState(createUuid);
const sharedSubmitState = clientKeyedState(newSubmitState);

/**
 * Failed attempts retain their keys and their days; overlapping attempts
 * replay in submission order. A write under `useSharedFlight` passes the
 * flight's key as `shared`: its attempts then outlive the view like the flight
 * does, so a retry after the dialog or the page was left still repeats the
 * same submission, on the day it was first sent with.
 */
export const useIdempotentSubmit = (shared?: QueryKey) => {
  const user = useMaybeAuthenticatedUser();
  const scopeOperation = (operation: string) =>
    JSON.stringify([user?.id, user?.activeOrganizationId, operation]);
  const client = useContext(QueryClientContext);
  const [local] = useState(newSubmitState);
  const submitState = () => {
    if (shared === undefined) {
      return local;
    }
    return client === undefined
      ? panic("A shared submission needs a query client")
      : sharedSubmitState(client, shared);
  };
  const state = submitState();
  const sentDays = useStore(state.sentDays);
  return {
    /** Check whether the next attempt will reuse a request, without allocating a key. */
    hasRequest: <TBody>({ body, operation }: FileFreeSubmit<TBody>) =>
      state
        .intentOf(scopeOperation(operation))
        ?.has(SubmissionFingerprint.ofFileFree<TBody>(body).value) ?? false,
    prepare: <TBody>({ body, operation }: FileFreeSubmit<TBody>) =>
      state.prepare({
        fingerprint: SubmissionFingerprint.ofFileFree<TBody>(body),
        operation: scopeOperation(operation),
      }).request,
    /**
     * The one request of a submission that is sent later or more than once.
     * A body with unread files answers once they are read.
     */
    capture: ({
      body,
      operation,
    }: SubmitOptions<unknown>):
      IdempotentRequest | Promise<IdempotentRequest> => {
      const scoped = scopeOperation(operation);
      const prepare = (fingerprint: SubmissionFingerprint) =>
        state.prepare({ fingerprint, operation: scoped }).request;
      const read = SubmissionFingerprint.of(body);
      return read instanceof Promise ? read.then(prepare) : prepare(read);
    },
    run: async <TBody, TResult, TSend extends RepeatableSend<TBody, TResult>>({
      body,
      operation,
      request,
      send,
    }: SubmitRunOptions<TBody, TResult> & {
      send: TSend & TakesRequest<TSend>;
    }) =>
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
    runDated: async <TBody, TResult, TSend extends DatedSend<TBody, TResult>>({
      body,
      day,
      operation,
      send,
    }: DatedSubmitRunOptions<TBody, TResult> & {
      send: TSend & TakesRequest<TSend>;
    }) =>
      await runDatedSubmit({
        state,
        body,
        day,
        operation: scopeOperation(operation),
        send,
      }),
    /** Only an unconfirmed request with the same body and day is a retry. */
    sentDay: <TBody>({
      body,
      operation,
      day,
    }: FileFreeSubmit<TBody> & { day: SubmitDay }) => {
      const match = datedRequest({
        state,
        day,
        sentDays,
        fingerprint: SubmissionFingerprint.ofFileFree<TBody>(body),
        operation: scopeOperation(operation),
      });
      return match.unconfirmed ? match.sentDay : null;
    },
    reset: state.reset,
  };
};
