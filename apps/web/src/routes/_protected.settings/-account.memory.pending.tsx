import type { ReactNode } from "react";

import { RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { useRowsLabel } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { MemoryPanelPending } from "@/routes/_protected.settings/-components/account/memory/memory-panel.pending";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

export const MemoryPageShell = ({
  children,
  preference,
}: {
  children: ReactNode;
  preference?: ReactNode;
}) => {
  const label = useRowsLabel();
  return (
    <>
      <SettingsPageHeaderPending page="/settings/account/memory" />
      <RowsSection>
        {preference ?? (
          <RowsSkeleton
            control="toggle"
            description={label("memory.useInAnswersDescription")}
            title={label("memory.useInAnswers")}
          />
        )}
      </RowsSection>
      {children}
    </>
  );
};

const MemoryPendingView = () => (
  <SettingsPagePending area="account">
    <MemoryPageShell>
      <MemoryPanelPending />
    </MemoryPageShell>
  </SettingsPagePending>
);

export const MemoryPending = framePendingView(MemoryPendingView);
