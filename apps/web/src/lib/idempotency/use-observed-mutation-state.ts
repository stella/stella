import { useMutationState } from "@tanstack/react-query";
import type {
  Mutation,
  MutationFilters,
  MutationState,
} from "@tanstack/react-query";

import { readMutationVariables } from "@/lib/idempotency/mutation-submission.logic";

type ObservedMutationStateOptions<TResult> = {
  filters?: MutationFilters;
  select: (
    state: MutationState,
    mutation: Pick<Mutation, "mutationId" | "meta" | "options">,
  ) => TResult;
};

/** Readers see submitted variables independently of the create transport envelope. */
export const useObservedMutationState = <TResult>({
  filters,
  select,
}: ObservedMutationStateOptions<TResult>) =>
  useMutationState({
    ...(filters === undefined ? {} : { filters }),
    select: (mutation) =>
      select(
        {
          ...mutation.state,
          variables: readMutationVariables(mutation.state.variables),
        },
        mutation,
      ),
  });
