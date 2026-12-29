import type { ReactNode } from "react";

import { Heading } from "@stll/ui/heading";
import { ScrollArea } from "@stll/ui/scroll-area";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

export const SavedDraftsShell = ({ children }: { children?: ReactNode }) => (
  <ScrollArea axis="vertical" className="h-full">
    <section className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-8">
      <Heading level={1} variant="title">
        <PendingText id="fileDetail.recoveryDrafts" />
      </Heading>
      {children}
    </section>
  </ScrollArea>
);

export const SavedDraftsPending = framePendingView(() => <SavedDraftsShell />);
