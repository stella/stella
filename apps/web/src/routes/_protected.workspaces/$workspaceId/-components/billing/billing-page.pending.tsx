import type { ComponentProps, ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { ListSurface } from "@stll/ui/list-shell";
import { ScrollArea } from "@stll/ui/scroll-area";

import { EntryDaysSkeleton } from "@/components/billing/entry-row.pending";
import {
  CollectionCreateContent,
  CollectionToolbarShell,
} from "@/components/collection-toolbar.pending";
import { PendingText } from "@/components/pending-text";

/*
 * What a matter's billing pages (timesheets, expenses, invoices) share, for
 * both phases: the toolbar row, the month and the line that lead the page, and
 * its rows.
 */

/** What leads the page, then its lists. */
const BILLING_BODY_CLASS = "flex flex-col gap-6";

type PendingLabel = ComponentProps<typeof PendingText>["id"];

type BillingPageShellProps = {
  /** The page's name. The bar above shows it, so here it is only spoken. */
  title: PendingLabel;
  viewSwitch?: ReactNode;
  /** Which month the page shows, read with the headline under it. */
  period?: ReactNode;
  actions?: ReactNode;
  create: ReactNode;
  children: ReactNode;
};

export const BillingPageShell = ({
  title,
  viewSwitch,
  period,
  actions,
  create,
  children,
}: BillingPageShellProps) => {
  // A page that only shows what it is for has nothing to put in the row.
  const hasToolbar = [viewSwitch, actions, create].some(Boolean);
  return (
    <div className="@container/collection-toolbar flex h-full flex-col">
      <h1 className="sr-only">
        <PendingText id={title} />
      </h1>
      {hasToolbar && (
        <CollectionToolbarShell
          actions={actions}
          create={create}
          edge="space"
          slot="billing-toolbar"
          viewSwitch={viewSwitch}
        />
      )}
      <ScrollArea axis="vertical" className="flex-1">
        <div className="mx-auto w-full max-w-5xl px-4 pt-4 pb-8 tabular-nums">
          <div className="flex flex-col gap-1">
            {period}
            <div className={BILLING_BODY_CLASS}>{children}</div>
          </div>
        </div>
      </ScrollArea>
    </div>
  );
};

export const BillingCreateFace = ({ label }: { label: PendingLabel }) => (
  <ButtonFace size="sm" variant="default">
    <CollectionCreateContent label={<PendingText id={label} />} />
  </ButtonFace>
);

/** The page's one answer, and one quiet line that supports it. */
export const BillingLead = ({
  children,
  detail,
}: {
  children: ReactNode;
  detail?: ReactNode;
}) => (
  <div className="flex flex-col gap-1">
    <Heading level={2} variant="title">
      {children}
    </Heading>
    {detail !== undefined && (
      <p className="text-muted-foreground text-sm">{detail}</p>
    )}
  </div>
);

export const BillingLeadPending = ({ detail }: { detail: boolean }) => (
  <BillingLead
    detail={detail ? <FaceLabelPending className="w-40" /> : undefined}
  >
    <FaceLabelPending className="w-64 max-w-full" />
  </BillingLead>
);

/** One list of the page under its own name, with what can be done to it. */
export const BillingSection = ({
  actions,
  children,
  detail,
  title,
  titleId,
}: {
  actions?: ReactNode;
  children: ReactNode;
  detail?: ReactNode;
  title: ReactNode;
  titleId?: string;
}) => (
  <section aria-labelledby={titleId}>
    <ListSurface>
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-4 py-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <Heading id={titleId} level={3} variant="label">
            {title}
          </Heading>
          {detail !== undefined && (
            <p className="text-muted-foreground text-xs">{detail}</p>
          )}
        </div>
        {actions}
      </div>
      {children}
    </ListSurface>
  </section>
);

/** The last line of a list with more to load. */
export const BillingListFooter = ({ children }: { children: ReactNode }) => (
  <div className="flex justify-center p-2">{children}</div>
);

/** A month of entries while it loads. */
export const BillingMonthSkeleton = () => (
  <div aria-busy="true" aria-hidden="true" className={BILLING_BODY_CLASS}>
    <BillingLeadPending detail />
    <ListSurface>
      <EntryDaysSkeleton />
    </ListSurface>
  </div>
);
