import type { ReactNode } from "react";

import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";
import { DocumentTypesCardPending } from "@/routes/_protected.settings/organization/-components/organization/document-types-card.pending";

export function DocumentTypesShell({ children }: { children: ReactNode }) {
  return (
    <>
      <SettingsPageHeader page="/settings/organization/document-types" />
      {children}
    </>
  );
}

export const DocumentTypesPending = framePendingView(() => (
  <SettingsPagePending area="organization">
    <DocumentTypesShell>
      <DocumentTypesCardPending />
    </DocumentTypesShell>
  </SettingsPagePending>
));
