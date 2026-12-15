import type { ReactNode } from "react";

import { RowsPage, RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { useRowsLabel } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { MemoryPanelPending } from "@/routes/_protected.settings/-components/account/memory/memory-panel.pending";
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
    <RowsPage title={label("memory.pageTitle")}>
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
    </RowsPage>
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
