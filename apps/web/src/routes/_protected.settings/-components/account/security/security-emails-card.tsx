import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  SECURITY_EMAIL_LOG_RETENTION_DAYS,
  type SecurityEmailKind,
  type SecurityEmailOutcome,
} from "@stll/api-contract/security-email-log";
import { Badge, type BadgeTone } from "@stll/ui/badge";
import { ListEmpty } from "@stll/ui/list";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import { SettingsSection } from "@stll/ui/settings";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { securityEmailsOptions } from "@/lib/account/security-emails";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";

const SECURITY_EMAILS_PENDING_ROWS = [{ key: "a" }, { key: "b" }];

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

const SECURITY_EMAIL_OUTCOME_KEY = {
  accepted: "settings.account.security.emails.outcome.accepted",
  accepted_untracked:
    "settings.account.security.emails.outcome.acceptedUntracked",
  skipped: "settings.account.security.emails.outcome.skipped",
  failed: "settings.account.security.emails.outcome.failed",
} as const satisfies Record<SecurityEmailOutcome, TranslationKey>;

const SECURITY_EMAIL_OUTCOME_TONE = {
  accepted: "success",
  accepted_untracked: "neutral",
  skipped: "neutral",
  failed: "destructive",
} as const satisfies Record<SecurityEmailOutcome, BadgeTone>;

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
    <ListEmpty>
      {t("settings.account.security.emails.empty", {
        days: String(SECURITY_EMAIL_LOG_RETENTION_DAYS),
      })}
    </ListEmpty>
  );

  const renderContent = () => {
    switch (view.type) {
      case "pending":
        return SECURITY_EMAILS_PENDING_ROWS.map((row, index) => (
          <ListItemSkeleton index={index} key={row.key} />
        ));
      case "error":
        return (
          <ListEmpty>
            <QueryViewFeedback view={view} />
          </ListEmpty>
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
              <li
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm"
                key={item.id}
              >
                <div className="flex flex-col gap-0.5">
                  <span className="font-medium">
                    {t(SECURITY_EMAIL_KIND_KEY[item.kind])}
                  </span>
                  <span className="text-muted-foreground text-xs">
                    {format.dateTime(
                      new Date(item.createdAt),
                      MEDIUM_DATE_SHORT_TIME_FORMAT,
                    )}
                  </span>
                </div>
                <Badge tone={SECURITY_EMAIL_OUTCOME_TONE[item.outcome]}>
                  {t(SECURITY_EMAIL_OUTCOME_KEY[item.outcome])}
                </Badge>
              </li>
            ))}
            {view.refetchError !== undefined && (
              <ListEmpty>
                <QueryViewFeedback view={view} />
              </ListEmpty>
            )}
          </>
        );
      default:
        view satisfies never;
        return panic("Unhandled security emails view state");
    }
  };

  return (
    <SettingsSection
      description={t("settings.account.security.emails.description")}
      title={t("settings.account.security.emails.title")}
    >
      {renderContent()}
    </SettingsSection>
  );
};
