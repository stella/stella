import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { createUserUpdateMutation } from "@/lib/account/update-user";
import { accountSessionOptions } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";

export type CheckCitationsWhileWriting = {
  /** What a switch shows: the choice being saved, else the saved one. */
  checked: boolean;
  /**
   * Whether the document editor may check a citation nobody asked about. Such
   * a check is a model request, so it needs a known yes: a choice still
   * loading, being saved or not read again counts as no.
   */
  confirmedOn: boolean;
  isSaving: boolean;
  save: (next: boolean) => void;
};

/** The account's "Check citations while I write", read with the session. */
export const useCheckCitationsWhileWriting = (): CheckCitationsWhileWriting => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const session = queryView(useQuery(accountSessionOptions));
  const sessionUser =
    session.type === "items" && session.items?.user.id === user.id
      ? session.items.user
      : undefined;
  const saved = sessionUser?.checkCitationsWhileWriting;
  const saveChoice = createUserUpdateMutation({
    queryClient,
    owner: { userId: user.id, organizationId: user.activeOrganizationId },
    input: (checkCitationsWhileWriting: boolean) => ({
      checkCitationsWhileWriting,
    }),
  });
  const update = useMutation({
    mutationFn: saveChoice,
    onSuccess: async (_data, checkCitationsWhileWriting) => {
      // The confirmed choice stands even if the session read below fails.
      queryClient.setQueryData(sessionOptions.queryKey, (current) =>
        current?.user.id === user.id
          ? {
              ...current,
              user: { ...current.user, checkCitationsWhileWriting },
            }
          : current,
      );
      await queryClient.invalidateQueries({
        queryKey: sessionOptions.queryKey,
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  return {
    // The account default is on; a session without the field predates it.
    checked: update.isPending ? update.variables : (saved ?? true),
    confirmedOn:
      session.type === "items" &&
      session.refetchError === undefined &&
      saved === true &&
      !update.isPending,
    isSaving: update.isPending,
    save: (next) => update.mutate(next),
  };
};
