import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import { getCoreTranslator } from "@/i18n/translator";
import { useAnalytics } from "@/lib/analytics/provider";
import { authClient } from "@/lib/auth-client";
import type { Role } from "@/lib/auth-client";
import { detached } from "@/lib/detached";
import { toAuthClientError } from "@/lib/errors/auth";
import {
  isNativeFetchFailure,
  isNativeFetchTimeout,
} from "@/lib/errors/native-fetch-failure";
import { notifyUserError } from "@/lib/errors/user-toast";
import { organizationKeys } from "@/lib/organization/queries";
import { sendInvitations } from "@/lib/organization/send-invitations";

// Better Auth exposes native fetch rejections. An interrupted reply can
// follow a committed membership change, so reconcile without replaying it.
const useDirectorySettlement = () => {
  const queryClient = useQueryClient();
  return async (_data: unknown, error: unknown) => {
    if (
      error === null ||
      isNativeFetchFailure(error) ||
      isNativeFetchTimeout(error)
    ) {
      // Group discovery is independent and can stay pending while the
      // refreshed directory already allows an explicit retry.
      detached(
        queryClient.invalidateQueries({ queryKey: organizationKeys.groups }),
        "organization.refresh-groups",
      );
      await queryClient.invalidateQueries({ queryKey: organizationKeys.all });
    }
  };
};

export const useRemoveMember = () => {
  const analytics = useAnalytics();
  const onSettled = useDirectorySettlement();
  const t = useTranslations();

  return useMutation({
    mutationFn: async (memberIdOrEmail: string) => {
      const result = await authClient.organization.removeMember({
        memberIdOrEmail,
      });

      if (result.error) {
        throw toAuthClientError(result.error);
      }

      return result.data;
    },
    onSettled,
    onSuccess: () => {
      stellaToast.add({
        title: t("success.memberRemoved"),
        type: "success",
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useRemoveMember:failure",
        scope: { type: "handler", handlerId: "useRemoveMember:failure" },
      });
    },
  });
};

type InviteMemberVars = {
  email: string;
  role: Role;
  resend?: boolean;
};

/** Sends one person's invitation again. */
export const useInviteMember = () => {
  const analytics = useAnalytics();
  const onSettled = useDirectorySettlement();

  return useMutation({
    mutationFn: async ({ email, role, resend }: InviteMemberVars) => {
      const result = await authClient.organization.inviteMember({
        email,
        role,
        resend,
      });

      if (result.error) {
        throw toAuthClientError(result.error);
      }

      return result.data;
    },
    onSettled,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useInviteMember:failure",
        scope: { type: "handler", handlerId: "useInviteMember:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

type SendInvitationsVars = Omit<
  Parameters<typeof sendInvitations>[0],
  "onError"
>;

/** Invites a list of people. What became of each address is the result, so
 *  the mutation itself only fails on a fault of ours. */
export const useSendInvitations = () => {
  const analytics = useAnalytics();
  const settleDirectory = useDirectorySettlement();

  return useMutation({
    // Offline the list ends at once instead of going out unseen later.
    networkMode: "always",
    mutationFn: async (vars: SendInvitationsVars) =>
      await sendInvitations({
        ...vars,
        onError: (error) =>
          analytics.captureError(error, {
            fingerprintKey: "useSendInvitations:failure",
            scope: {
              type: "handler",
              handlerId: "useSendInvitations:failure",
            },
          }),
      }),
    // The dialog tells the outcomes at once; the directory follows by itself.
    onSuccess: (outcomes) =>
      detached(
        settleDirectory(outcomes, null),
        "organization.refresh-directory",
      ),
  });
};

export const useCancelInvitation = () => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const onSettled = useDirectorySettlement();

  return useMutation({
    mutationFn: async (invitationId: string) => {
      const result = await authClient.organization.cancelInvitation({
        invitationId,
      });

      if (result.error) {
        throw toAuthClientError(result.error);
      }

      return result.data;
    },
    onSettled,
    onSuccess: () => {
      stellaToast.add({
        title: t("success.invitationCanceled"),
        type: "success",
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCancelInvitation:failure",
        scope: { type: "handler", handlerId: "useCancelInvitation:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

export const useUpdateMemberRole = (memberId: string) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const onSettled = useDirectorySettlement();

  return useMutation({
    mutationFn: async (role: Role) => {
      const result = await authClient.organization.updateMemberRole({
        memberId,
        role,
      });

      if (result.error) {
        throw toAuthClientError(result.error);
      }
    },
    onSettled,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useUpdateMemberRole.mutationFn:failure",
        scope: {
          type: "handler",
          handlerId: "useUpdateMemberRole.mutationFn:failure",
        },
      });
    },
    onSuccess: () => {
      stellaToast.add({ title: t("success.roleUpdated"), type: "success" });
    },
  });
};
