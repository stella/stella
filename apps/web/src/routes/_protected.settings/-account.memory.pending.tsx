import type { ReactNode } from "react";

import { SwitchFace } from "@stll/ui/control-face";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { MemoryPanelPending } from "@/routes/_protected.settings/-components/account/memory/memory-panel.pending";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

export const MemoryPageShell = ({
  children,
  header,
}: {
  children: ReactNode;
  header?: ReactNode;
}) => (
  <>
    {header ?? (
      <SettingsPageHeader
        page="/settings/account/memory"
        step={<PendingText id="memory.pageTitle" barClassName="w-24" />}
        action={
          <div className="flex items-center gap-2">
            <PendingText id="memory.useInAnswers" barClassName="w-28" />
            <SwitchFace />
          </div>
        }
      />
    )}
    {children}
  </>
);
const MemoryPendingView = () => (
  <SettingsPagePending area="account">
    <MemoryPageShell>
      <MemoryPanelPending />
    </MemoryPageShell>
  </SettingsPagePending>
);

export const MemoryPending = framePendingView(MemoryPendingView);
