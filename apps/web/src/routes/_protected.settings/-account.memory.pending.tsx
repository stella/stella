import type { ReactNode } from "react";

import { SettingsSection } from "@stll/ui/settings";

import { framePendingView } from "@/routes/-pending-view.logic";
import { MemoryPanelPending } from "@/routes/_protected.settings/-components/account/memory/memory-panel.pending";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsSwitchRowPending } from "@/routes/_protected.settings/-components/settings-section.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/** The memory page's layout, in both phases: the heading, the account's
 *  "Use memory in answers" row, then the panel. */
export const MemoryPageShell = ({
  children,
  preference,
}: {
  children: ReactNode;
  preference: ReactNode;
}) => (
  <>
    <SettingsPageHeaderPending
      description="memory.pageDescription"
      title="memory.pageTitle"
    />
    <SettingsSection>{preference}</SettingsSection>
    {children}
  </>
);

const MemoryPendingView = () => (
  <SettingsPagePending area="account">
    <MemoryPageShell
      preference={
        <SettingsSwitchRowPending
          description="memory.useInAnswersDescription"
          title="memory.useInAnswers"
        />
      }
    >
      <MemoryPanelPending />
    </MemoryPageShell>
  </SettingsPagePending>
);

export const MemoryPending = framePendingView(MemoryPendingView);
