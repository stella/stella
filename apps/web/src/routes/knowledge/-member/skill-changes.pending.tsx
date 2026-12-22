import type { ReactNode } from "react";

import { FileTreeRowPending } from "@/components/file-tree/file-tree.pending";
import { framePendingView } from "@/routes/-pending-view.logic";

/** The column a review fills. */
export const SkillChangesShell = ({ children }: { children?: ReactNode }) => (
  <div className="flex min-h-0 flex-1 flex-col">{children}</div>
);

/** A review before its list of changes is read. */
export const SkillChangesPending = framePendingView(() => (
  <SkillChangesShell>
    <div aria-hidden="true" className="flex min-h-0 flex-1 flex-col">
      <div className="h-12 border-b" />
      <div className="flex min-h-0 flex-1">
        <div className="hidden w-72 border-e p-2 md:block lg:w-80">
          <FileTreeRowPending nameClassName="w-24" />
        </div>
      </div>
    </div>
  </SkillChangesShell>
));
