import type { ReactNode } from "react";

import {
  ToolsCataloguePageColumn,
  ToolsCataloguePending as ToolsCataloguePendingView,
} from "@/features/knowledge/views/tools/tools-catalogue-view.pending";
import { framePendingView } from "@/routes/-pending-view.logic";

/** The published tools' list, which the loaded page fills. */
export const ToolsCatalogueShell = ({ children }: { children: ReactNode }) => (
  <ToolsCataloguePageColumn>{children}</ToolsCataloguePageColumn>
);

/** The published tools' list while it loads. */
export const ToolsCataloguePending = framePendingView(() => (
  <ToolsCatalogueShell>
    <ToolsCataloguePendingView addAction="addSkill" />
  </ToolsCatalogueShell>
));
