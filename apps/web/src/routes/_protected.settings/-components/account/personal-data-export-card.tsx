import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Temporal } from "@stll/time";
import { DownloadIcon } from "@stll/ui/icons";
import { ItemRow, type RowAction, RowsPanel, RowsSection } from "@stll/ui/rows";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { accountDataExportLatestOptions } from "@/lib/account/account-data-export-queries";
import type { AccountDataExportStatus as AccountDataExportStatusData } from "@/lib/account/account-data-export-queries";
import { pageStays } from "@/lib/account/page-stays";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { apiUrl } from "@/lib/api-url";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";

import { PersonalDataExportCardPending } from "./personal-data-export-card.pending";

export const PersonalDataExportCard = () => {
  const t = useTranslations();
  const format = useFormatter();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { id: userId } = useAuthenticatedUser();
  const latestOptions = accountDataExportLatestOptions(userId);
  const latestQuery = useQuery(latestOptions);
  const latestView = queryView(latestQuery, {
    isEmpty: (data) => data === null,
  });
  useQueryViewError(latestView, "PersonalDataExportCard:latest");

  const requestExport = useMutation({
    meta: { showsAhead: [] },
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: latestOptions.queryKey });
    },
    mutationFn: async () =>
      await invokeCapability("account-exports.create", async (request) =>
        unwrapApiResponse(
          await api.me["data-exports"].post(undefined, request),
        ),
      ),
    onSuccess: async (status) => {
      queryClient.setQueryData(latestOptions.queryKey, status);
      await queryClient.invalidateQueries({ queryKey: latestOptions.queryKey });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "PersonalDataExportCard:request",
        scope: { type: "handler", handlerId: "PersonalDataExportCard:request" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  const requestButton = (label: string): RowAction => ({
    kind: "button",
    label,
    pending: requestExport.isPending,
    onPress: () => requestExport.mutate(),
  });

  const exportState = (status: AccountDataExportStatusData): ExportState => {
    switch (status.status) {
      case "requested":
      case "processing":
        return {
          action: "preparing",
          line: t("settings.account.personalDataExportWorking"),
          tone: "normal",
        };
      case "ready":
        return {
          action: "download",
          id: status.id,
          line: t("settings.account.personalDataExportReady", {
            expiresAt: format.dateTime(
              new Date(
                Temporal.Instant.from(status.expiresAt).epochMilliseconds,
              ),
              MEDIUM_DATE_SHORT_TIME_FORMAT,
            ),
          }),
          tone: "normal",
        };
      case "failed":
        return {
          action: "prepareAgain",
          line: t("settings.account.personalDataExportFailed"),
          tone: "failed",
        };
      case "expired":
        return {
          action: "prepareAgain",
          line: t("settings.account.personalDataExportExpired"),
          tone: "normal",
        };
      default:
        status satisfies never;
        return panic("Unhandled personal data export status");
    }
  };

  const exportAction = (state: ExportState): RowAction => {
    switch (state.action) {
      case "download":
        return {
          kind: "link",
          download: true,
          href:
            sanitizeHref(
              apiUrl(
                `/me/data-exports/${encodeURIComponent(state.id)}/download`,
              ),
            ) ?? panic("Invalid export download URL"),
          onClick: () => pageStays("download"),
          label: t("common.download"),
          icon: DownloadIcon,
        };
      case "preparing":
        return {
          kind: "button",
          pending: true,
          label: t("settings.account.personalDataExportPreparing"),
          onPress: () => requestExport.mutate(),
        };
      case "prepareAgain":
        return requestButton(
          t("settings.account.personalDataExportRequestNew"),
        );
      default:
        state satisfies never;
        return panic("Unhandled personal data export action");
    }
  };

  if (latestView.type === "pending") {
    return <PersonalDataExportCardPending />;
  }
  const state =
    latestView.type === "items" && latestView.items !== null
      ? exportState(latestView.items)
      : undefined;
  const action =
    state === undefined
      ? requestButton(t("settings.account.personalDataExportRequest"))
      : exportAction(state);
  const firstLine =
    state === undefined
      ? t("settings.account.personalDataExportDescription")
      : state.line;
  const otherChats = t("settings.account.personalDataExportOtherChats");
  return (
    <div aria-live="polite">
      <RowsSection title={t("settings.account.security.yourData")}>
        <ItemRow
          title={t("settings.account.personalDataExportTitle")}
          media={{ type: "icon", icon: DownloadIcon }}
          description={
            // A failure has its own place under the row.
            state?.tone === "failed" ? otherChats : `${firstLine} ${otherChats}`
          }
          state={
            state?.tone === "failed"
              ? { type: "error", message: state.line }
              : undefined
          }
          actions={latestView.type === "error" ? undefined : [action]}
        />
        {(latestView.type === "error" ||
          (latestView.type === "items" &&
            latestView.refetchError !== undefined)) && (
          <RowsPanel>
            <QueryViewFeedback view={latestView} />
          </RowsPanel>
        )}
      </RowsSection>
    </div>
  );
};

/** What an export's state says, and the one step it offers next. */
type ExportState = {
  line: string;
  tone: "normal" | "failed";
} & (
  | { action: "download"; id: string }
  | { action: "preparing" }
  | { action: "prepareAgain" }
);
