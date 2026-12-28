import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { ToggleRow } from "@stll/ui/rows";

import { createUserUpdateMutation } from "@/lib/account/update-user";
import { accountSessionOptions } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";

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

  return (
    <ToggleRow
      checked={checked}
      description={t("memory.useInAnswersDescription")}
      onChange={(next) => update.mutate(next)}
      state={update.isPending ? { type: "pending" } : undefined}
      title={t("memory.useInAnswers")}
    />
  );
};
