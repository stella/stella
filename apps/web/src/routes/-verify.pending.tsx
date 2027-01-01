import type { ReactNode } from "react";

import { DocxLoadingSheet } from "@/components/docx/docx-loading-sheet";
import { framePendingView } from "@/routes/-pending-view.logic";

export function VerifyShell({ children }: { children?: ReactNode }) {
  return (
    <div className="relative flex min-h-0 flex-1">
      <DocxLoadingSheet />
      {children}
    </div>
  );
}

export const VerifyPending = framePendingView(() => <VerifyShell />);
