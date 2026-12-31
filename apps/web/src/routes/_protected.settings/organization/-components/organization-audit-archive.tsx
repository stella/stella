import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { DownloadIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";

import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import { useFormatter } from "@/i18n/formatting-context";
import { pageStays } from "@/lib/account/page-stays";
import { apiUrl } from "@/lib/api-url";
import type { OrganizationAuditExportStatus } from "@/lib/organization/audit-export-queries";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";

import { OrganizationAuditArchiveFrame } from "./organization-audit-archive.pending";

type OrganizationAuditArchiveProps = {
  status: OrganizationAuditExportStatus | null;
  requestPending: boolean;
  onRequest: () => void;
};

/**
 * The owner's archive of the organization's audit log, which deletion
 * requires: request it, follow its preparation, and download it.
 */
export const OrganizationAuditArchive = ({
  status,
  requestPending,
  onRequest,
}: OrganizationAuditArchiveProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const requestButton = (label: string) => (
    <Button
      disabled={requestPending}
      disabledReason={t("common.preparing")}
      loading={requestPending}
      onClick={onRequest}
      variant="outline"
    >
      {label}
    </Button>
  );

  const readyMessage = ({
    coversCurrentTrail,
    downloaded,
  }: Extract<OrganizationAuditExportStatus, { status: "ready" }>) => {
    if (!coversCurrentTrail) {
      return t("admin.auditArchiveOutdated");
    }
    return downloaded
      ? t("admin.auditArchiveReady")
      : t("admin.auditArchiveDownloadFirst");
  };

  if (status === null) {
    return (
      <OrganizationAuditArchiveFrame
        action={requestButton(t("admin.auditArchiveRequest"))}
      />
    );
  }
  switch (status.status) {
    case "requested":
    case "processing":
      return (
        <OrganizationAuditArchiveFrame>
          <div
            role="status"
            className="text-muted-foreground flex items-center gap-2 text-sm"
          >
            <Loader size="sm" variant="decorative" />
            {t("admin.auditArchiveWorking")}
          </div>
        </OrganizationAuditArchiveFrame>
      );
    case "ready":
      return (
        <OrganizationAuditArchiveFrame
          action={
            <>
              {!status.coversCurrentTrail &&
                requestButton(t("admin.auditArchiveRequestNew"))}
              <Button
                render={
                  <a
                    download
                    href={sanitizeHref(
                      apiUrl(
                        `/me/data-exports/${encodeURIComponent(status.id)}/download`,
                      ),
                    )}
                    onClick={() => pageStays("download")}
                  />
                }
                variant="outline"
              >
                <DownloadIcon className="size-3.5" />
                {t("common.download")}
              </Button>
            </>
          }
        >
          <p role="status" className="text-sm">
            {readyMessage(status)}
          </p>
          <p className="text-muted-foreground text-sm">
            {t("settings.account.personalDataExportExpiresAt", {
              expiresAt: format.dateTime(
                new Date(
                  Temporal.Instant.from(status.expiresAt).epochMilliseconds,
                ),
                MEDIUM_DATE_SHORT_TIME_FORMAT,
              ),
            })}
          </p>
        </OrganizationAuditArchiveFrame>
      );
    case "failed":
      return (
        <OrganizationAuditArchiveFrame>
          <RecoverableErrorStatus
            className="flex flex-col items-start gap-3"
            messageClassName="text-destructive text-sm"
            message={t("admin.auditArchiveFailed")}
            actions={requestButton(t("admin.auditArchiveRequestNew"))}
          />
        </OrganizationAuditArchiveFrame>
      );
    case "expired":
      return (
        <OrganizationAuditArchiveFrame
          action={requestButton(t("admin.auditArchiveRequestNew"))}
        >
          <p className="text-muted-foreground text-sm">
            {t("settings.account.personalDataExportExpired")}
          </p>
        </OrganizationAuditArchiveFrame>
      );
    default: {
      status satisfies never;
      return panic("Unhandled audit log archive status");
    }
  }
};
