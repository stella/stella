import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";

import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { isUnconfirmedWriteError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { featureEnrolmentsKey } from "./feature-enrolments-key.logic";

type FeatureEnrolmentsCaller = {
  userId: string;
  organizationId: string;
};

export const featureEnrolmentsOptions = ({
  userId,
  organizationId,
}: FeatureEnrolmentsCaller) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: featureEnrolmentsKey({ userId, organizationId }),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api["organization-settings"]["feature-enrolments"].get({
            fetch: { signal },
          }),
        ),
    }),
    {
      resources: [RESOURCE_TYPE.USER],
      scope: { type: "organization", organizationId, userId },
    },
  );

type FeatureEnrolmentChange = {
  featureId: SelfServeFeatureId;
  enrolled: boolean;
};

/** Turns a feature on or off for the signed-in person alone, in the
 *  organization that is active for them. */
export const featureEnrolmentMutation = (queryClient: QueryClient) =>
  resourceMutation({
    mutation: "changeFeatureEnrolment",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ featureId, enrolled }: FeatureEnrolmentChange) => {
      const endpoint = api["organization-settings"]["feature-enrolments"]({
        featureId,
      });
      return unwrapApiResponse(
        enrolled ? await endpoint.put() : await endpoint.delete(),
      );
    },
  });

/**
 * The caller's enrolments in the self-serve features this deployment offers,
 * and the one mutation that turns any of them on or off.
 */
export const useFeatureEnrolment = () => {
  const user = useAuthenticatedUser();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const options = featureEnrolmentsOptions({
    userId: user.id,
    organizationId: user.activeOrganizationId,
  });
  const query = useQuery(options);
  const view = queryView(query);
  const mutation = useMutation({
    // Features depend on each other, so all changes are sent in one order.
    scope: { id: `feature-enrolment:${user.id}:${user.activeOrganizationId}` },
    mutationFn: featureEnrolmentMutation(queryClient),
    meta: { showsAhead: [{ queryKey: options.queryKey, exact: true }] },
    onMutate: async ({ featureId, enrolled }) => {
      await queryClient.cancelQueries({ queryKey: options.queryKey });
      const previous = queryClient.getQueryData(options.queryKey);
      // Turning a feature off also turns off every feature that requires it.
      queryClient.setQueryData(
        options.queryKey,
        (current) =>
          current && {
            ...current,
            features: current.features.map((feature) =>
              feature.featureId === featureId ||
              (!enrolled && feature.requires.includes(featureId))
                ? { ...feature, enrolled }
                : feature,
            ),
          },
      );
      return { previous };
    },
    onError: (error, _change, context) => {
      if (context) {
        queryClient.setQueryData(options.queryKey, context.previous);
      }
      notifyUserError(error, t("errors.actionFailed"));
      // A refusal can mean a feature this one requires was turned off
      // elsewhere, so the list the change was made from is read again.
      if (!isUnconfirmedWriteError(error)) {
        detached(query.refetch(), "feature-enrolment.reread-after-refusal");
      }
    },
  });
  return { mutation, view };
};
