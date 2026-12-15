import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { SettingsRow, settingsRowIds } from "@stll/ui/settings";

import { Switch } from "@/components/switch";
import { createUserUpdateMutation } from "@/lib/account/update-user";
import { accountSessionOptions, sessionOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";

const ROW_ID = "email-notifications";

/** The account's "Email notifications": off, stella sends no notification
 *  emails (a task assigned to the member, for now). */
export const EmailNotificationsRow = () => {
  const t = useTranslations();
  const ids = settingsRowIds(ROW_ID);
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const { data: session } = useSuspenseQuery(accountSessionOptions);
  const update = useMutation({
    mutationFn: createUserUpdateMutation({
      queryClient,
      owner: { userId: user.id, organizationId: user.activeOrganizationId },
      input: (emailNotifications: boolean) => ({ emailNotifications }),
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
  const saved = session?.user.emailNotifications ?? true;
  const checked = update.isPending ? update.variables : saved;

  return (
    <SettingsRow
      description={t("settings.account.emailNotificationsDescription")}
      id={ROW_ID}
      interaction="label"
      title={t("settings.account.emailNotifications")}
    >
      <Switch
        aria-describedby={ids.description}
        aria-labelledby={ids.label}
        checked={checked}
        disabled={update.isPending}
        disabledReason={t("common.saving")}
        id={ids.control}
        onCheckedChange={(next) => {
          update.mutate(next);
        }}
      />
    </SettingsRow>
  );
};
