import { useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import {
  MEMBER_REMOVAL_BUSY_CODE,
  ORGANIZATION_LEAVE_REFUSAL_CODE,
} from "@stll/api-contract/error";
import { MATTER_STEWARD_HANDOVER_REQUIRED_CODE } from "@stll/api-contract/matter-visibility";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { SettingsPanel } from "@stll/ui/settings";
import { stellaToast } from "@stll/ui/toast";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import type { OrganizationDeparture } from "@/lib/account/next-document-notice";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { fetchSession } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { notifyPageHeld } from "@/lib/errors/page-held";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { organizationAuditExportLatestOptions } from "@/lib/organization/audit-export-queries";
import { organizationListOptions } from "@/lib/organization/list-options";
import { queryView } from "@/lib/query-view.logic";
import { readUnlessOffline } from "@/lib/react-query";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SettingsFeedbackRow } from "@/routes/_protected.settings/-components/settings-feedback-row";

import { OrganizationAuditArchive } from "./organization-audit-archive";
import {
  OrganizationAuditArchiveFrame,
  OrganizationAuditArchivePending,
} from "./organization-audit-archive.pending";
import { OrganizationDangerZoneRow } from "./organization-danger-zone.pending";

type OrganizationDangerZoneProps = {
  organizationId: string;
  organizationName: string;
  isOwner: boolean;
  /** Awaited inside the mutation, so a failure reaches its error handling. */
  onSuccess: (departure: OrganizationDeparture) => Promise<void>;
};

const SUBSCRIPTION_RENEWS_CODE = "organization_subscription_renews";

const resolveRefusalMessageKey = (code: string | undefined) => {
  if (code === undefined) {
    return "errors.actionFailed";
  }
  switch (code) {
    case SUBSCRIPTION_RENEWS_CODE:
      return "admin.deleteRefusedSubscription";
    case ORGANIZATION_LEAVE_REFUSAL_CODE.onlyOwner:
      return "admin.leaveRefusedOnlyOwner";
    case PAGE_MEMBER_CHANGED_CODE:
      return "session.otherOrganization.title";
    case ORGANIZATION_LEAVE_REFUSAL_CODE.timerInLockedMonth:
      return "admin.leaveRefusedLockedMonth";
    case MATTER_STEWARD_HANDOVER_REQUIRED_CODE:
      return "admin.leaveRefusedLastAssigned";
    case MEMBER_REMOVAL_BUSY_CODE:
      return "errors.actionAdmission.concurrencyBusy";
    default:
      return "errors.actionFailed";
  }
};

type DangerZoneRefusal = { code: string | undefined; cause: Error };

const deleteOrganization = async (
  organizationId: string,
): Promise<Result<void, DangerZoneRefusal>> => {
  const { error } = await authClient.organization.delete({ organizationId });
  return error
    ? Result.err({ code: error.code, cause: toAuthClientError(error) })
    : Result.ok();
};

/** Reads the membership from the server, past every cache. */
type ReadMembership = () => Promise<"member" | "left">;

/** Leaving is the signed-in person's own decision, with no automation capability. */
const leaveOrganization = async (readMembership: ReadMembership) =>
  await invokeAppOnlyWrite(
    "organizations.leave",
    async (): Promise<Result<void, DangerZoneRefusal>> => {
      const response = await api.organizations.leave.post();
      if (!response.error) {
        return Result.ok();
      }
      const cause = toAPIError(response.error);
      const refusal = Result.err({ code: cause.code, cause });
      if (resolveRefusalMessageKey(cause.code) !== "errors.actionFailed") {
        return refusal;
      }
      // The departure can commit and its answer be lost, here or on an earlier
      // attempt. When this read fails too, the first failure is the one shown.
      const membership = await Result.tryPromise(readMembership);
      if (Result.isOk(membership) && membership.value === "left") {
        return Result.ok();
      }
      if (cause.transportKind !== undefined) {
        // Without an answer the outcome is unknown: thrown, not a refusal.
        unwrapApiResponse(response);
      }
      return refusal;
    },
  );

export const OrganizationDangerZone = ({
  organizationId,
  organizationName,
  isOwner,
  onSuccess,
}: OrganizationDangerZoneProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { id: userId } = useAuthenticatedUser();
  const auditExportOptions = organizationAuditExportLatestOptions(
    organizationId,
    userId,
  );
  // Deleting the organization deletes its audit log; the confirmation
  // recommends a current archive of it but does not require one.
  const auditExportView = queryView(
    useQuery({ ...auditExportOptions, enabled: isOwner }),
    { isEmpty: (data) => data === null },
  );
  useQueryViewError(auditExportView, "OrganizationDangerZone:auditArchive");
  const auditArchive =
    auditExportView.type === "items" ? auditExportView.items : null;
  // A failed refresh leaves the last archive on screen, but its coverage is
  // no longer confirmed, so the confirmation still recommends taking one.
  const auditArchiveCurrent =
    auditExportView.type === "items" &&
    auditExportView.refetchError === undefined &&
    auditArchive?.status === "ready" &&
    auditArchive.coversCurrentTrail &&
    auditArchive.downloaded;
  const requestAuditArchive = useMutation({
    meta: { showsAhead: [] },
    onMutate: async () => {
      await queryClient.cancelQueries({
        queryKey: auditExportOptions.queryKey,
      });
    },
    // Organization deletion is a signed-in owner's decision in the web app,
    // so the archive request has no automation capability.
    mutationFn: async () =>
      await invokeAppOnlyWrite("organizations.audit-export.create", async () =>
        unwrapApiResponse(await api.organizations["audit-export"].post()),
      ),
    onSuccess: async (status) => {
      queryClient.setQueryData(auditExportOptions.queryKey, status);
      await queryClient.invalidateQueries({
        queryKey: auditExportOptions.queryKey,
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "OrganizationDangerZone.auditArchive:failure",
        scope: {
          type: "handler",
          handlerId: "OrganizationDangerZone.auditArchive:failure",
        },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
  const readMembership = async () => {
    // Also replaces the cached session cookie the lost answer would have set.
    await fetchSession({ bypassCookieCache: true });
    const organizations = await readUnlessOffline(
      async () =>
        await queryClient.query({
          ...organizationListOptions(userId),
          staleTime: 0,
        }),
    );
    return organizations.some(({ id }) => id === organizationId)
      ? "member"
      : "left";
  };
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [outcome, setOutcome] = useState<
    | { status: "active" }
    | { status: "refused"; code: string | undefined }
    | { status: "completed" }
  >({ status: "active" });
  const mutation = useMutation({
    mutationFn: resourceMutation({
      mutation: "deleteOrganization",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (action: OrganizationDeparture) => {
        setOutcome({ status: "active" });
        const result =
          action === "delete"
            ? await deleteOrganization(organizationId)
            : await leaveOrganization(readMembership);
        if (Result.isError(result)) {
          // A refusal is an outcome the section shows, not a thrown failure.
          analytics.captureError(result.error.cause, {
            fingerprintKey: "OrganizationDangerZone.refused:failure",
            scope: {
              type: "handler",
              handlerId: "OrganizationDangerZone.refused:failure",
            },
          });
          setOutcome(
            notifyPageHeld(result.error.cause)
              ? { status: "active" }
              : { status: "refused", code: result.error.code },
          );
          if (action === "leave") {
            setLeaveOpen(false);
          }
          return "refused" as const;
        }
        setOutcome({ status: "completed" });
        setLeaveOpen(false);
        setDeleteOpen(false);
        // Raised before the app leaves the organization's pages: the toaster
        // outlives them, and the outcome stands if that navigation fails.
        stellaToast.success(
          action === "leave"
            ? t("admin.organizationLeft")
            : t("admin.organizationDeleted"),
        );
        await onSuccess(action);
        return "completed" as const;
      },
    }),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "OrganizationDangerZone.mutation:failure",
        scope: {
          type: "handler",
          handlerId: "OrganizationDangerZone.mutation:failure",
        },
      });
    },
  });
  const confirmLeave = async (): Promise<DestructiveConfirmOutcome> => {
    await mutation.mutateAsync("leave");
    return "done";
  };
  // The dialog awaits this and keeps itself open on a refusal it shows.
  const confirmDelete = async (): Promise<DestructiveConfirmOutcome> => {
    const result = await mutation.mutateAsync("delete");
    return result === "refused" ? "keep-open" : "done";
  };
  const organizationMutationReason =
    mutation.variables === "leave"
      ? t("admin.leavingOrganization")
      : t("common.deleting");
  const refusalMessage = t(
    resolveRefusalMessageKey(
      outcome.status === "refused" ? outcome.code : undefined,
    ),
  );

  return (
    <>
      <ul className="divide-y">
        <OrganizationDangerZoneRow
          action={
            <Button
              disabled={mutation.isPending || outcome.status === "completed"}
              disabledReason={
                mutation.isPending
                  ? organizationMutationReason
                  : t("admin.organizationChangeCompleted")
              }
              loading={mutation.isPending && mutation.variables === "leave"}
              onClick={() => setLeaveOpen(true)}
              variant="outline"
            >
              {t("admin.leaveOrganization")}
            </Button>
          }
          title="settings.organization.accessSummary"
          description="settings.organization.leaveSummary"
        />
        {isOwner && (
          <>
            {auditExportView.type === "error" && (
              <OrganizationAuditArchiveFrame>
                <QueryViewFeedback view={auditExportView} />
              </OrganizationAuditArchiveFrame>
            )}
            {auditExportView.type === "items" && (
              <SettingsFeedbackRow view={auditExportView} />
            )}
            {auditExportView.type === "pending" && (
              <OrganizationAuditArchivePending />
            )}
            {(auditExportView.type === "empty" ||
              auditExportView.type === "items") && (
              <OrganizationAuditArchive
                status={auditArchive}
                requestPending={requestAuditArchive.isPending}
                onRequest={() => requestAuditArchive.mutate()}
              />
            )}
          </>
        )}
        {isOwner && (
          <OrganizationDangerZoneRow
            action={
              <Button
                disabled={mutation.isPending || outcome.status === "completed"}
                disabledReason={
                  mutation.isPending
                    ? organizationMutationReason
                    : t("admin.organizationChangeCompleted")
                }
                onClick={() => setDeleteOpen(true)}
                variant="destructive"
              >
                {t("admin.deleteOrganization")}
              </Button>
            }
            title="settings.organization.organizationData"
            description="settings.organization.deleteSummary"
          />
        )}
        {outcome.status === "refused" && (
          <SettingsPanel>
            <div role="alert" className="flex flex-col gap-2 text-sm">
              <p>{refusalMessage}</p>
              {outcome.code === SUBSCRIPTION_RENEWS_CODE && (
                <Link className="underline" to="/settings/organization/usage">
                  {t("admin.planAndUsage")}
                </Link>
              )}
            </div>
          </SettingsPanel>
        )}
      </ul>
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={organizationName}
        confirmLabel={t("admin.leaveOrganization")}
        description={t("admin.leaveDescription")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("common.typeNameToConfirm")}
        loading={mutation.isPending && mutation.variables === "leave"}
        onConfirm={confirmLeave}
        onOpenChange={setLeaveOpen}
        open={leaveOpen}
        phrase="in-title"
        title={t("admin.leaveOrganizationTitle", {
          name: isolatedText(organizationName),
        })}
      />
      {isOwner && (
        <DestructiveConfirmDialog
          cancelLabel={t("common.cancel")}
          confirmation={organizationName}
          confirmLabel={t("admin.deleteOrganization")}
          description={
            <>
              {t("admin.deleteDescription")}
              {!auditArchiveCurrent && (
                <span className="mt-2 block">
                  {t("admin.deleteWithoutAuditArchive")}
                </span>
              )}
              {outcome.status === "refused" && (
                <span className="mt-2 block" role="alert">
                  {refusalMessage}
                  {outcome.code === SUBSCRIPTION_RENEWS_CODE && (
                    <Link
                      className="ms-2 underline"
                      to="/settings/organization/usage"
                    >
                      {t("admin.planAndUsage")}
                    </Link>
                  )}
                </span>
              )}
            </>
          }
          describeFailure={(error) =>
            describeUserError(error, t("errors.actionFailed"))
          }
          inputLabel={t("common.typeNameToConfirm")}
          loading={mutation.isPending}
          onConfirm={confirmDelete}
          onOpenChange={setDeleteOpen}
          open={deleteOpen}
          phrase="in-title"
          title={t("admin.deleteOrganizationTitle", {
            name: isolatedText(organizationName),
          })}
        />
      )}
    </>
  );
};
