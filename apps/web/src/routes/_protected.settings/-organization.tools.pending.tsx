import type { ReactNode } from "react";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";
import {
  NativeToolsRowsPending,
  NativeToolsSearchFace,
} from "@/routes/_protected.settings/organization/-components/native-tools-list.pending";

export function ToolsShell({ children }: { children: ReactNode }) {
  return (
    <>
      <SettingsPageHeader
        description={
          <PendingText
            barClassName="w-96 max-w-full"
            id="admin.toolsDescription"
          />
        }
        page="/settings/organization/tools"
      />
      {children}
    </>
  );
}

export const ToolsPending = framePendingView(() => (
  <SettingsPagePending area="organization">
    <ToolsShell>
      <NativeToolsSearchFace />
      <NativeToolsRowsPending />
    </ToolsShell>
  </SettingsPagePending>
));
