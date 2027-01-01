import { useState } from "react";
import type { ReactNode } from "react";

import type { QueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";

import type { CorrespondenceHandlingState } from "@stll/api-contract/correspondence";
import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { Heading } from "@stll/ui/heading";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { PageBackIcon } from "@/components/page-back.pending";
import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { cachedCorrespondenceSummary } from "@/lib/workspaces/cached-correspondence.logic";
import type { CachedCorrespondenceSummary } from "@/lib/workspaces/cached-correspondence.logic";
import { framePendingView } from "@/routes/-pending-view.logic";

/**
 * The message page's frame: the way back, then the subject and what can be
 * done with the message, over its sections in their scroll area.
 */
export const CorrespondenceDetailShell = ({
  actions,
  bar,
  children,
  title,
}: {
  actions?: ReactNode;
  bar: ReactNode;
  children: ReactNode;
  /** The message's subject; none when it could not be read. */
  title?: ReactNode;
}) => (
  <div className="flex h-full flex-col">
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-[800px] flex-col gap-6 px-4 py-6 sm:px-10 sm:py-10">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {bar}
          {actions}
        </div>
        {title !== undefined && (
          <Heading level={1} variant="display" className="wrap-anywhere">
            {title}
          </Heading>
        )}
        {children}
      </div>
    </ScrollArea>
  </div>
);

/** Who handles the message, and the button that closes it. */
export const CorrespondenceDetailActions = ({
  children,
}: {
  children: ReactNode;
}) => (
  <div className="flex w-full min-w-0 items-center justify-between gap-1 sm:w-auto max-sm:[&_button]:px-2 max-sm:[&_button]:text-xs [&>div]:min-w-0">
    {children}
  </div>
);

/** Who handles the message, before the matter's members are read. */
export const CorrespondenceAssigneePending = () => (
  <Skeleton className="h-9 w-full rounded-lg sm:h-8 sm:w-52 pointer-coarse:min-h-11" />
);

/** Closing a new message is the page's next step; reopening one is not. */
export const HANDLING_BUTTON_VARIANT = {
  new: "default",
  handled: "ghost",
} as const satisfies Record<CorrespondenceHandlingState, string>;

/** The words the handling action reads, by the message's state. */
export const handlingActionLabelKey = (
  handlingState: CachedCorrespondenceSummary["handlingState"],
) =>
  handlingState === "new"
    ? ("correspondence.markHandled" as const)
    : ("correspondence.markNew" as const);

/** The message's facts, two to a row where there is room. */
export const CorrespondenceFields = ({ children }: { children: ReactNode }) => (
  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">{children}</div>
);

/** Who wrote, to whom and when: a line each, which need no labels. */
export const CorrespondenceHead = ({
  children,
  date,
  from,
  recipients,
}: {
  /** What stands with the head: the rest of the facts, closed. */
  children?: ReactNode;
  date?: ReactNode;
  from: ReactNode;
  recipients: ReactNode;
}) => (
  <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 border-b pb-5">
    <div className="text-muted-foreground flex flex-col gap-0.5 text-sm wrap-anywhere">
      <div>{from}</div>
      <div>{recipients}</div>
    </div>
    {date !== undefined && (
      <div className="text-muted-foreground text-sm">{date}</div>
    )}
    {children}
  </div>
);

/** The message's own text, which needs no heading to be known as one. */
export const CorrespondenceBody = ({
  children,
  label,
}: {
  children: ReactNode;
  label?: string;
}) => (
  <section aria-label={label} className="min-w-0">
    {children}
  </section>
);

/** A labelled value of the message: the label over its value. */
export const DetailField = ({
  children,
  label,
}: {
  children: ReactNode;
  label: ReactNode;
}) => (
  <div className="min-w-0 space-y-1">
    <div className="text-muted-foreground text-xs">{label}</div>
    <div className="text-sm wrap-break-word">{children}</div>
  </div>
);

const BODY_LINE_WIDTHS: readonly string[] = [
  "w-full",
  "w-11/12",
  "w-4/5",
  "w-2/3",
];

const CorrespondencePendingBody = ({
  summary,
}: {
  summary: CachedCorrespondenceSummary | null;
}) => {
  const channel = summary?.channel ?? "email";
  return (
    <>
      <CorrespondenceHead
        date={
          channel === "data_box" ? undefined : (
            <FaceLabelPending className="w-36" />
          )
        }
        from={<FaceLabelPending className="w-56" />}
        recipients={<FaceLabelPending className="w-40" />}
      >
        {channel === "data_box" && (
          <CorrespondenceFields>
            <FaceLabelPending className="h-9 w-36" />
            <FaceLabelPending className="h-9 w-36" />
          </CorrespondenceFields>
        )}
        <ButtonFace className="-ms-2.5 self-start" size="sm" variant="muted">
          <PendingText id="common.details" />
          <DisclosureChevron open={false} />
        </ButtonFace>
      </CorrespondenceHead>
      {channel !== "data_box" && (
        <CorrespondenceBody>
          <div aria-hidden="true" className="space-y-2">
            {BODY_LINE_WIDTHS.map((width) => (
              <Skeleton className={cn("h-4", width)} key={width} />
            ))}
          </div>
        </CorrespondenceBody>
      )}
    </>
  );
};

type CorrespondencePendingViewProps = {
  canUpdate: boolean;
  summary: CachedCorrespondenceSummary | null;
};

const CorrespondencePendingView = ({
  canUpdate,
  summary,
}: CorrespondencePendingViewProps) => (
  <CorrespondenceDetailShell
    actions={
      <CorrespondenceDetailActions>
        <CorrespondenceAssigneePending />
        {canUpdate && (
          <ButtonFace
            size="sm"
            variant={HANDLING_BUTTON_VARIANT[summary?.handlingState ?? "new"]}
          >
            {summary === null ? (
              <FaceLabelPending className="w-20" />
            ) : (
              <PendingText
                barClassName="w-20"
                id={handlingActionLabelKey(summary.handlingState)}
              />
            )}
          </ButtonFace>
        )}
      </CorrespondenceDetailActions>
    }
    bar={
      <span className="text-muted-foreground flex items-center gap-2 text-sm">
        <PageBackIcon />
        <PendingText id="correspondence.allMessages" />
      </span>
    }
    title={
      summary === null || summary.subject === "" ? (
        <FaceLabelPending className="w-48" />
      ) : (
        <bdi dir="auto">{summary.subject}</bdi>
      )
    }
  >
    <CorrespondencePendingBody summary={summary} />
  </CorrespondenceDetailShell>
);

type CachedPendingViewProps = {
  cache: QueryClient;
  correspondenceId: string;
  workspaceId: string;
};

/** What was known when the view was first drawn stays until the page is here:
 *  a subject read meanwhile may take more lines than its bar. */
const CachedPendingView = ({
  cache,
  correspondenceId,
  workspaceId,
}: CachedPendingViewProps) => {
  const [summary] = useState(() =>
    cachedCorrespondenceSummary(cache, { correspondenceId, workspaceId }),
  );
  return (
    <CorrespondencePendingView
      canUpdate={cachedRoleGrants(cache, { workspace: ["update"] })}
      summary={summary}
    />
  );
};

/**
 * A filed message before its read: the header row and the sections its
 * channel gives it, from what the cache already holds (the matter's list, an
 * earlier visit). A message the cache has not seen draws an email's
 * sections, with bars for what the read decides.
 */
const CorrespondenceDetailPendingView = () => {
  const { correspondenceId, workspaceId } = useParams({
    strict: false,
    select: (params) => ({
      correspondenceId: params.correspondenceId,
      workspaceId: params.workspaceId,
    }),
  });
  const cache = usePendingCache();
  if (
    cache === null ||
    correspondenceId === undefined ||
    workspaceId === undefined
  ) {
    return <CorrespondencePendingView canUpdate={false} summary={null} />;
  }
  return (
    <CachedPendingView
      cache={cache}
      correspondenceId={correspondenceId}
      key={correspondenceId}
      workspaceId={workspaceId}
    />
  );
};

export const CorrespondenceDetailPending = framePendingView(
  CorrespondenceDetailPendingView,
);
