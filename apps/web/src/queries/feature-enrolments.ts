import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";

import { chatKeys } from "@/features/chat/chat-query-contract";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";

type FeatureEnrolmentsCaller = {
  userId: string;
  organizationId: string;
};

export const featureEnrolmentsOptions = ({
  userId,
  organizationId,
}: FeatureEnrolmentsCaller) =>
  queryOptions({
    queryKey: ["feature-enrolments", userId, organizationId] as const,
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api["organization-settings"]["feature-enrolments"].get({
          fetch: { signal },
        }),
      ),
  });

type FeatureEnrolmentChange = {
  featureId: SelfServeFeatureId;
  enrolled: boolean;
};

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
  const view = queryView(useQuery(options));
  const mutation = useMutation({
    mutationFn: async ({ featureId, enrolled }: FeatureEnrolmentChange) => {
      const endpoint = api["organization-settings"]["feature-enrolments"]({
        featureId,
      });
      return unwrapApiResponse(
        enrolled ? await endpoint.put() : await endpoint.delete(),
      );
    },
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
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: options.queryKey }),
        queryClient.invalidateQueries({
          queryKey: workspacesNavigationOptions({
            userId: user.id,
            organizationId: user.activeOrganizationId,
          }).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: chatKeys.localRunners(user.activeOrganizationId),
        }),
      ]);
    },
  });
  return { mutation, view };
};
