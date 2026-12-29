import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { DottedDetail } from "@stll/ui/dotted-detail";
import { Switch } from "@stll/ui/switch";

import { createUserUpdateMutation } from "@/lib/account/update-user";
import { accountSessionOptions } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";

/** The account's "Use memory in answers": off, chat reads no memory and
 *  saves or suggests none. */
export const MemoryInAnswersRow = () => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const { data: session } = useSuspenseQuery(accountSessionOptions);
  const update = useMutation({
    mutationFn: createUserUpdateMutation({
      queryClient,
      owner: { userId: user.id, organizationId: user.activeOrganizationId },
      input: (memoryInAnswers: boolean) => ({ memoryInAnswers }),
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: sessionOptions.queryKey,
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
  // The account default is on; a session without the field predates it.
  const saved = session?.user.memoryInAnswers ?? true;
  const checked = update.isPending ? update.variables : saved;

  const label = t("memory.useInAnswers");
  return (
    <SettingsPageHeader
      page="/settings/account/memory"
      step={t("memory.pageTitle")}
      action={
        <div className="flex items-center gap-2 text-sm">
          <DottedDetail
            title={t("memory.pageTitle")}
            detail={t("memory.useInAnswersDescription")}
          >
            {label}
          </DottedDetail>
          <Switch
            aria-label={label}
            checked={checked}
            disabled={update.isPending}
            disabledReason={t("common.saving")}
            onCheckedChange={(next) => update.mutate(next)}
          />
        </div>
      }
      description={checked ? undefined : t("memory.off")}
    />
  );
};
