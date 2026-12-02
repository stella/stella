import { ListItemSkeleton } from "@stll/ui/list-shell";

import { SettingsSectionPending } from "@/routes/_protected.settings/-components/settings-section.pending";

export const SECURITY_EMAILS_PENDING_ROWS = [{ key: "a" }, { key: "b" }];

export const SecurityEmailsCardPending = () => (
  <SettingsSectionPending
    description="settings.account.security.emails.description"
    title="settings.account.security.emails.title"
  >
    {SECURITY_EMAILS_PENDING_ROWS.map((row, index) => (
      <ListItemSkeleton index={index} key={row.key} />
    ))}
  </SettingsSectionPending>
);
