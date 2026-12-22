import type { ComponentProps } from "react";

import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";

/** Opens the hosted usage management of an organization that has one. */
export const ManageHostedUsageButton = (
  props: Pick<ComponentProps<typeof Button>, "className" | "size" | "variant">,
) => {
  const t = useTranslations();
  const managementMutation = useMutation({
    mutationFn: createHostedUsageManagementSession,
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
    onError: (error: unknown) => {
      notifyUserError(error, t("settings.organization.usageManageError"), {
        description: userErrorFromThrown(error, t("errors.actionFailed")),
      });
    },
  });

  return (
    <Button
      {...props}
      disabled={managementMutation.isPending}
      disabledReason={t("common.loading")}
      onClick={() => managementMutation.mutate()}
    >
      {t("settings.organization.usageManage")}
    </Button>
  );
};

export const createHostedUsageManagementSession = async () =>
  await invokeAppOnlyWrite("usage.hosted.management.create", async () =>
    unwrapApiResponse(await api.usage.hosted.management.post()),
  );
