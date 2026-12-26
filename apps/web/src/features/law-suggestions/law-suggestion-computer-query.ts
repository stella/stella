import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import { isLawSuggestionChangeStored } from "@stll/api-contract/law-suggestion-computer";

import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type LawSuggestionComputerCaller = {
  userId: string;
  organizationId: string;
};

const HTTP_NOT_FOUND = 404;

/**
 * Whether the member agreed that their own computer writes law change
 * suggestions, and whether it writes one now. `null` from an API that does
 * not offer it yet, while API and web revisions overlap in a rolling deploy.
 */
export const lawSuggestionComputerOptions = ({
  userId,
  organizationId,
}: LawSuggestionComputerCaller) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["law-suggestion-computer", organizationId, userId] as const,
      queryFn: async ({ signal }) => {
        const response = await api["organization-settings"][
          "my-law-suggestions"
        ].get({ fetch: { signal } });
        return response.error?.status === HTTP_NOT_FOUND
          ? null
          : unwrapApiResponse(response);
      },
    }),
    {
      // The answer is the member's; the switch it carries, the organization's.
      resources: [RESOURCE_TYPE.USER, RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );

type GetLawSuggestionComputer =
  (typeof api)["organization-settings"]["my-law-suggestions"]["get"];

/** The member's answer as the server gives it. */
export type LawSuggestionComputerState = NonNullable<
  Awaited<ReturnType<GetLawSuggestionComputer>>["data"]
>;

type LawSuggestionComputerChange =
  /** `revision` as it was read with the answer the member saw. */
  | { type: "agree"; revision: string | null }
  | { type: "decline" }
  /** Ends the running suggestion, and starts none until tomorrow. */
  | { type: "stop" };

const lawSuggestionComputerMutation = (queryClient: QueryClient) =>
  resourceMutation({
    mutation: "changeLawSuggestionsOnComputer",
    queryClient,
    scope: { type: "organization" },
    // Only the member answers for their computer, never an agent, so these
    // writes have no capability.
    mutationFn: async (change: LawSuggestionComputerChange) => {
      const endpoint = api["organization-settings"]["my-law-suggestions"];
      switch (change.type) {
        case "agree":
        case "decline":
          return await invokeAppOnlyWrite(
            "organization-settings.my-law-suggestions.update",
            async () =>
              unwrapApiResponse(
                await endpoint.post(
                  change.type === "agree"
                    ? { answer: "agreed", revision: change.revision }
                    : { answer: "declined" },
                ),
              ),
          );
        case "stop":
          return await invokeAppOnlyWrite(
            "organization-settings.my-law-suggestions.stop.create",
            async () => unwrapApiResponse(await endpoint.stop.post()),
          );
        default:
          change satisfies never;
          return panic("Unknown law suggestion change");
      }
    },
  });

/** The answer changed since it was read, in another tab or on the phone. */
const isAnswerChanged = (error: unknown) =>
  APIError.is(error) && error.code === API_VERSION_CONFLICT_ERROR_CODE;

/** The one mutation that changes the member's answer or stops a suggestion. */
export const useChangeLawSuggestionComputer = () => {
  const user = useAuthenticatedUser();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const options = lawSuggestionComputerOptions({
    userId: user.id,
    organizationId: user.activeOrganizationId,
  });
  /**
   * Refused or unanswered, what is stored may differ from what is shown, so
   * it is read first. A change whose answer was lost may be stored after all.
   */
  const settleFailure = async (
    error: Error,
    change: LawSuggestionComputerChange,
  ) => {
    const stored = await Result.tryPromise(
      async () =>
        await queryClient.query({
          ...options,
          // Offline the read fails at once instead of holding the message.
          networkMode: "always",
          staleTime: 0,
        }),
    );
    if (
      isAnswerChanged(error) ||
      (Result.isOk(stored) &&
        stored.value !== null &&
        isLawSuggestionChangeStored(change.type, stored.value))
    ) {
      return;
    }
    notifyUserError(error, t("chat.answerEdit.acceptFailed"));
  };
  return useMutation({
    // Answers reach the server in the order they were given.
    scope: {
      id: `law-suggestion-computer:${user.id}:${user.activeOrganizationId}`,
    },
    mutationFn: lawSuggestionComputerMutation(queryClient),
    onSuccess: (state) => {
      queryClient.setQueryData(options.queryKey, state);
    },
    onError: (error, change) =>
      detached(
        settleFailure(error, change),
        "law-suggestion-computer.reread-after-failure",
      ),
  });
};

/** The member's answer; `empty` from an API that does not offer it yet. */
export const useLawSuggestionComputer = () => {
  const user = useAuthenticatedUser();
  return queryView(
    useQuery(
      lawSuggestionComputerOptions({
        userId: user.id,
        organizationId: user.activeOrganizationId,
      }),
    ),
    { isEmpty: (state) => state === null },
  );
};
