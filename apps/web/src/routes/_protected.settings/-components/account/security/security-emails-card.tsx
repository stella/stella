import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  SECURITY_EMAIL_LOG_RETENTION_DAYS,
  type SecurityEmailKind,
  type SecurityEmailOutcome,
} from "@stll/api-contract/security-email-log";
import {
  ItemRow,
  RowsEmpty,
  RowsPanel,
  type RowStatusTone,
} from "@stll/ui/rows";
import { RowsSkeleton } from "@stll/ui/rows-shell";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { securityEmailsOptions } from "@/lib/account/security-emails";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";
import { SecurityEmailsFrame } from "@/routes/_protected.settings/-account.security.pending";

const SECURITY_EMAIL_KIND_KEY = {
  new_device_sign_in: "settings.account.security.emails.kind.newDeviceSignIn",
  two_factor_enabled: "settings.account.security.emails.kind.twoFactorEnabled",
  two_factor_disabled:
    "settings.account.security.emails.kind.twoFactorDisabled",
  two_factor_backup_codes_regenerated:
    "settings.account.security.emails.kind.twoFactorBackupCodesRegenerated",
  sign_in_method_unlinked:
    "settings.account.security.emails.kind.signInMethodUnlinked",
  organization_role_elevated:
    "settings.account.security.emails.kind.organizationRoleElevated",
} as const satisfies Record<SecurityEmailKind, TranslationKey>;

// Whether the provider returned an id to track the message by changes nothing
// for its reader: either way it was sent.
const SECURITY_EMAIL_OUTCOME_KEY = {
  accepted: "settings.account.security.emails.outcome.accepted",
  accepted_untracked: "settings.account.security.emails.outcome.accepted",
  skipped: "settings.account.security.emails.outcome.skipped",
  failed: "settings.account.security.emails.outcome.failed",
} as const satisfies Record<SecurityEmailOutcome, TranslationKey>;

const SECURITY_EMAIL_OUTCOME_TONE = {
  accepted: "ok",
  accepted_untracked: "ok",
  skipped: "inactive",
  failed: "failure",
} as const satisfies Record<SecurityEmailOutcome, RowStatusTone>;

export const SecurityEmailsCard = () => {
  const t = useTranslations();
  const format = useFormatter();
  const { id: userId } = useAuthenticatedUser();
  const query = useQuery(securityEmailsOptions(userId));
  const view = queryView(query, {
    isEmpty: (data) => data.items.length === 0,
  });
  useQueryViewError(view, "SecurityEmailsCard:list");

  const emptyRow = (
    <RowsEmpty
      message={t("settings.account.security.emails.empty", {
        days: String(SECURITY_EMAIL_LOG_RETENTION_DAYS),
      })}
    />
  );

  const renderContent = () => {
    switch (view.type) {
      case "pending":
        return <RowsSkeleton />;
      case "error":
        return (
          <RowsPanel>
            <QueryViewFeedback view={view} />
          </RowsPanel>
        );
      case "empty":
        return emptyRow;
      case "items":
        // A failed refresh keeps the cached rows (possibly none) and adds
        // its retry row beneath them.
        return (
          <>
            {view.items.items.length === 0 && emptyRow}
            {view.items.items.map((item) => (
              <ItemRow
                key={item.id}
                title={t(SECURITY_EMAIL_KIND_KEY[item.kind])}
                description={format.dateTime(
                  new Date(item.createdAt),
                  MEDIUM_DATE_SHORT_TIME_FORMAT,
                )}
                status={{
                  tone: SECURITY_EMAIL_OUTCOME_TONE[item.outcome],
                  label: t(SECURITY_EMAIL_OUTCOME_KEY[item.outcome]),
                }}
              />
            ))}
            {view.refetchError !== undefined && (
              <RowsPanel>
                <QueryViewFeedback view={view} />
              </RowsPanel>
            )}
          </>
        );
      default:
        view satisfies never;
        return panic("Unhandled security emails view state");
    }
  };

  return <SecurityEmailsFrame>{renderContent()}</SecurityEmailsFrame>;
};
