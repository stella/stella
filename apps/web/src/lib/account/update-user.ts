import type { QueryClient } from "@tanstack/react-query";

import {
  SESSION_CHANGE,
  signalSessionChange,
} from "@/lib/account/session-signal";
import { authClient } from "@/lib/auth-client";
import { authClientData } from "@/lib/auth-queries";
import { APIError } from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import { queryResultWithExpectedRefusal } from "@/lib/errors/query-result";
import { resourceMutation } from "@/lib/workspace-realtime";

type UserProjectionOwner = {
  userId: string;
  organizationId: string | null;
} | null;
type CreateUserUpdateMutationOptions<TVariables> = {
  queryClient: QueryClient;
  input: (variables: TVariables) => Parameters<typeof authClient.updateUser>[0];
  owner: UserProjectionOwner;
};

/** The caller binds the authenticated identity, or explicitly has no matter
 * projection during an auth transition. Cached sessions can lag those flows. */
export const createUserUpdateMutation = <TVariables = void>({
  queryClient,
  input,
  owner,
}: CreateUserUpdateMutationOptions<TVariables>) =>
  resourceMutation({
    mutation: "updateUser",
    queryClient,
    scope: {
      type: "organization-projection",
      organizationId: owner?.organizationId ?? null,
      userId: owner?.userId ?? null,
    },
    mutationFn: async (variables: TVariables) => {
      const response = await authClient.updateUser(input(variables));
      const saved = await authClientData(response);
      // The session carries these fields, and the browser's other tabs hold
      // their own copy of it. The response renewed the cookie they share, so
      // their next read answers with what was saved.
      signalSessionChange(SESSION_CHANGE.updated);
      return saved;
    },
  });

type UpdateUserResourceOptions = {
  queryClient: QueryClient;
  input: Parameters<typeof authClient.updateUser>[0];
  owner: UserProjectionOwner;
};

/** Non-mutation consumers handle an auth refusal as data; transport failures
 * retain their original rejected-promise behavior. */
export const updateUserResource = async ({
  queryClient,
  input,
  owner,
}: UpdateUserResourceOptions) =>
  await queryResultWithExpectedRefusal({
    run: async () =>
      await createUserUpdateMutation({
        queryClient,
        input: () => input,
        owner,
      })(),
    isExpectedRefusal: (error): error is AuthClientError | APIError =>
      AuthClientError.is(error) || APIError.is(error),
  });
