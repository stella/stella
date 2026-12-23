import { useContext, useState } from "react";

import { QueryClientContext } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { panic } from "better-result";

import { clientKeyedState } from "@/lib/account/query-client-state";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { createSubmitFingerprint } from "@/lib/idempotency/idempotent-submit-fingerprint";
import { createSubmitIntent } from "@/lib/idempotency/idempotent-submit.logic";
import { createUuid } from "@/lib/uuid";

export type IdempotentRequest = { headers: { "Idempotency-Key": string } };

type SubmitIntentOptions<TBody> = { body: TBody; operation: string };
type IdempotentSubmitOptions<TBody, TResult> = SubmitIntentOptions<TBody> & {
  request?: IdempotentRequest;
  send: (body: TBody, request: IdempotentRequest) => Promise<TResult>;
};

const createSubmitState = () => ({
  fingerprint: createSubmitFingerprint(createUuid),
  intents: new Map<string, ReturnType<typeof createSubmitIntent>>(),
  pending: new Map<string, Promise<void>>(),
});

const sharedSubmitState = clientKeyedState(createSubmitState);

/**
 * Failed attempts retain their keys; overlapping attempts replay in submission
 * order. A write under `useSharedFlight` passes the flight's key as `shared`:
 * its attempts then outlive the view like the flight does, so a retry after
 * the dialog or the page was left still repeats the same submission.
 */
export const useIdempotentSubmit = (shared?: QueryKey) => {
  const user = useMaybeAuthenticatedUser();
  const scopeOperation = (operation: string) =>
    JSON.stringify([user?.id, user?.activeOrganizationId, operation]);
  const client = useContext(QueryClientContext);
  const [local] = useState(createSubmitState);
  const submitState = () => {
    if (shared === undefined) {
      return local;
    }
    return client === undefined
      ? panic("A shared submission needs a query client")
      : sharedSubmitState(client, shared);
  };
  const { fingerprint, intents, pending } = submitState();
  const prepare = <TBody>({ body, operation }: SubmitIntentOptions<TBody>) => {
    const scope = scopeOperation(operation);
    let intent = intents.get(scope);
    if (intent === undefined) {
      intent = createSubmitIntent(createUuid);
      intents.set(scope, intent);
    }
    return {
      intent,
      request: intent.request(fingerprint(body)),
    };
  };
  return {
    prepare: <TBody>(options: SubmitIntentOptions<TBody>) =>
      prepare(options).request,
    run: async <TBody, TResult>({
      body,
      operation,
      request,
      send,
    }: IdempotentSubmitOptions<TBody, TResult>) => {
      const prepared =
        request === undefined
          ? prepare({ body, operation })
          : { intent: intents.get(scopeOperation(operation)), request };
      const capturedRequest = request ?? prepared.request;
      const key = capturedRequest.headers["Idempotency-Key"];
      const previous = pending.get(key);
      const execute = async () => {
        const result = await send(body, capturedRequest);
        if (!(
          typeof result === "object" &&
          result !== null &&
          "error" in result &&
          result.error !== null
        )) {
          prepared.intent?.complete(key);
        }
        return result;
      };
      const execution =
        previous === undefined ? execute() : previous.then(execute);
      const clear = (): void => {
        if (pending.get(key) === settled) {
          pending.delete(key);
        }
      };
      // Each execution reaches its caller; waiters only need its settlement to replay or retry.
      const settled = Promise.allSettled([execution]).then(clear);
      pending.set(key, settled);
      return await execution;
    },
    reset: () => intents.clear(),
  };
};
