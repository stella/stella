import type { ReactNode } from "react";

import { useSearch } from "@tanstack/react-router";

import { Heading } from "@stll/ui/heading";
import { ScrollArea } from "@stll/ui/scroll-area";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

import {
  RunDetailShell,
  RunDetailSkeleton,
} from "./-components/flows/run-detail.pending";
import { RunLauncherSkeleton } from "./-components/flows/run-launcher.pending";
import { RunsSkeleton } from "./-components/flows/runs-list.pending";

type WorkflowsFrameProps = {
  children: ReactNode;
  feedback?: ReactNode;
};

/** The page's title over its scrolling body. */
export const WorkflowsFrame = ({ children, feedback }: WorkflowsFrameProps) => (
  <div className="flex h-full flex-col">
    {feedback}
    <header className="flex items-center justify-between border-b px-4 py-3">
      <Heading level={1} variant="label">
        <PendingText id="common.workflows" />
      </Heading>
    </header>
    <ScrollArea axis="vertical" className="flex-1">
      {children}
    </ScrollArea>
  </div>
);

export const WorkflowsShell = ({
  launcher,
  history,
  feedback,
}: {
  launcher: ReactNode;
  history: ReactNode;
  feedback?: ReactNode;
}) => (
  <WorkflowsFrame feedback={feedback}>
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 sm:p-6">
      <section className="space-y-2">
        <Heading level={2} variant="label">
          <PendingText id="flows.runs.launch" />
        </Heading>
        {launcher}
      </section>
      <section className="space-y-2">
        <Heading level={2} variant="label">
          <PendingText id="flows.runs.history" />
        </Heading>
        {history}
      </section>
    </div>
  </WorkflowsFrame>
);

export const WorkflowsPending = framePendingView(() => {
  const run = useSearch({ strict: false, select: (search) => search.run });
  return run === undefined ? (
    <WorkflowsShell
      launcher={<RunLauncherSkeleton />}
      history={<RunsSkeleton />}
    />
  ) : (
    <RunDetailShell>
      <RunDetailSkeleton />
    </RunDetailShell>
  );
});
