import { useState } from "react";
import type { ReactNode } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { ROLE_GRANTS, roleAllows } from "@stll/permissions/role-grants";
import { SetupHeading } from "@stll/ui/setup-frame";
import { SetupFooter } from "@stll/ui/setup-screen";

import { JoinScene, OutsideScene } from "@/components/setup/onboarding-scenes";
import { StellaWordmark } from "@/components/stella-wordmark";
import { ThemeLanguagePicker } from "@/components/theme-language-picker";
import { settleBeforeSessionChange } from "@/hooks/settle-open-work";
import { useInvalidateSession } from "@/hooks/use-invalidate-session";
import { completeInvitationAcceptance } from "@/lib/account/invitation-acceptance.logic";
import type { InvitationAcceptance } from "@/lib/account/invitation-acceptance.logic";
import { changeActiveOrganization } from "@/lib/account/session-change";
import { useAnalytics } from "@/lib/analytics/provider";
import { authClient } from "@/lib/auth-client";
import { refreshAuthQueries } from "@/lib/auth-queries";
import { toAuthClientError } from "@/lib/errors/auth";
import { transformUnknownError } from "@/lib/errors/client";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { getDisplayName } from "@/lib/get-display-name";

import { InvitationShell } from "./-accept-invitation.pending";
import { InvitationClosed, InvitationRefusal } from "./-invitation-view";
import type { loadInvitationView } from "./-invitation-view.logic";

const routeApi = getRouteApi("/auth/accept-invitation/$invitationId");

export function InvitationPage() {
  const view = routeApi.useLoaderData();
  const email = routeApi.useRouteContext({ select: (c) => c.signedInEmail });

  switch (view.type) {
    case "refused":
      return (
        <Invitation picture={<OutsideScene />}>
          <InvitationRefusal code={view.code} email={email} />
        </Invitation>
      );
    case "missing":
      return (
        <Invitation picture={<OutsideScene />}>
          <InvitationClosed because="missing" />
        </Invitation>
      );
    case "invitation":
      return (
        <AcceptInvitation
          invitation={view.invitation}
          isFirstOrganization={view.isFirstOrganization}
          key={view.invitation.id}
        />
      );
    default:
      view satisfies never;
      return panic("Unknown invitation view");
  }
}

const Invitation = ({
  children,
  picture,
}: {
  children: ReactNode;
  picture: ReactNode;
}) => (
  <InvitationShell
    picker={<ThemeLanguagePicker />}
    picture={picture}
    wordmark={StellaWordmark}
  >
    {children}
  </InvitationShell>
);

type AcceptInvitationProps = {
  invitation: Extract<
    Awaited<ReturnType<typeof loadInvitationView>>,
    { type: "invitation" }
  >["invitation"];
  isFirstOrganization: boolean;
};

function AcceptInvitation({
  invitation,
  isFirstOrganization,
}: AcceptInvitationProps) {
  const name = routeApi.useRouteContext({
    select: ({ signedInEmail, signedInName }) =>
      getDisplayName(signedInName, signedInEmail) ?? signedInEmail,
  });
  const invitationId = routeApi.useParams({ select: (p) => p.invitationId });
  const analytics = useAnalytics();
  const navigate = routeApi.useNavigate();
  const queryClient = useQueryClient();
  const invalidateSession = useInvalidateSession();
  const [decision, setDecision] = useState<
    "pending" | "declined" | InvitationAcceptance
  >("pending");
  const accepted = decision === "joined" || decision === "role_kept";
  const t = useTranslations();

  const acceptInvitation = useMutation({
    // Asked before the invitation is used up: joining opens the organization.
    mutationFn: async () =>
      await settleBeforeSessionChange(async (left) => {
        const completed = await completeInvitationAcceptance({
          accepted,
          accept: async () => {
            const { data, error } =
              await authClient.organization.acceptInvitation({ invitationId });
            if (error) {
              return Result.err(toAuthClientError(error));
            }
            return Result.ok(
              roleAllows(data.member.role, ROLE_GRANTS[invitation.role])
                ? "joined"
                : "role_kept",
            );
          },
          recordAccepted: setDecision,
          activate: async () => {
            const { error } = await changeActiveOrganization(
              left,
              invitation.organizationId,
            );
            return error ? Result.err(toAuthClientError(error)) : Result.ok();
          },
          refreshSession: async () =>
            await Result.tryPromise({
              try: async () => {
                await refreshAuthQueries(queryClient);
              },
              catch: transformUnknownError,
            }),
          leaveInvitation: async () => {
            await navigate({
              to: isFirstOrganization ? "/auth/joined" : "/workspaces",
              replace: true,
            });
          },
          invalidateSession: async () =>
            await Result.tryPromise({
              try: async () => {
                await invalidateSession.mutateAsync();
              },
              catch: transformUnknownError,
            }),
        });
        if (completed.isErr()) {
          notifyUserError(completed.error, t("errors.actionFailed"));
        }
        readQueryResult(completed);
      }),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "AcceptInvitation:failure",
        scope: { type: "handler", handlerId: "AcceptInvitation:failure" },
      });
    },
  });

  const rejectInvitation = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.organization.rejectInvitation({
        invitationId,
      });

      if (error) {
        const failure = toAuthClientError(error);
        notifyUserError(failure, t("errors.actionFailed"));
        readQueryResult(Result.err(failure));
      }

      setDecision("declined");
    },

    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "AcceptInvitation:failure-2",
        scope: { type: "handler", handlerId: "AcceptInvitation:failure-2" },
      });
    },
  });

  if (decision === "declined") {
    return (
      <Invitation picture={<OutsideScene />}>
        <InvitationClosed because="declined" />
      </Invitation>
    );
  }

  if (decision === "role_kept") {
    return (
      <Invitation picture={<JoinScene name={name} />}>
        <SetupHeading
          reason={t("auth.invitation.keptRoleReason", {
            organizationName: invitation.organizationName,
            role: invitation.role,
          })}
          title={t("auth.invitation.keptRoleTitle")}
        />
        <SetupFooter
          primary={{
            busy: acceptInvitation.isPending,
            label: t("navigation.goToMatters"),
            onAct: () => acceptInvitation.mutate(),
          }}
        />
      </Invitation>
    );
  }

  return (
    <Invitation picture={<JoinScene name={name} />}>
      <SetupHeading
        reason={t("auth.invitation.joinReason", {
          inviterEmail: invitation.inviterEmail,
          role: invitation.role,
        })}
        title={t("auth.invitation.joinTitle", {
          organizationName: invitation.organizationName,
        })}
      />
      <SetupFooter
        primary={{
          busy: acceptInvitation.isPending,
          label: accepted ? t("common.tryAgain") : t("auth.invitation.join"),
          onAct: () => acceptInvitation.mutate(),
          waitingFor: rejectInvitation.isPending
            ? t("common.declining")
            : undefined,
        }}
        // Once accepted there is nothing to decline, only the rest to finish.
        secondary={
          accepted
            ? undefined
            : {
                busy: rejectInvitation.isPending,
                label: t("common.decline"),
                onAct: () => rejectInvitation.mutate(),
                waitingFor: acceptInvitation.isPending
                  ? t("common.accepting")
                  : undefined,
              }
        }
      />
    </Invitation>
  );
}
