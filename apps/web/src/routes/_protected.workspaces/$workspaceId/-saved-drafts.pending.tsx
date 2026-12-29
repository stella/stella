import type { ReactNode } from "react";

import { ScrollArea } from "@stll/ui/scroll-area";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

export const SavedDraftsShell = ({ children }: { children?: ReactNode }) => (
  <ScrollArea axis="vertical" className="h-full">
    <section className="mx-auto w-full max-w-5xl px-4 pt-4 pb-8">
      <h1 className="sr-only">
        <PendingText id="fileDetail.recoveryDrafts" />
      </h1>
      {children}
    </section>
  </ScrollArea>
);

export const SavedDraftsPending = framePendingView(() => <SavedDraftsShell />);
