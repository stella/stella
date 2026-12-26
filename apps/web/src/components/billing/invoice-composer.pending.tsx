import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ArrowRightIcon } from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";
import { StepProgress } from "@stll/ui/step-progress";
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
  TableSkeletonRows,
} from "@stll/ui/table-shell";
import { cn } from "@stll/ui/utils";

import { BillingCard } from "@/components/billing/billing-card.pending";
import { PendingText } from "@/components/pending-text";

export const COMPOSER_STEPS = [
  { id: "items", label: "billing.invoiceComposer.steps.items" },
  { id: "details", label: "common.details" },
  { id: "issue", label: "billing.invoiceComposer.steps.issue" },
] as const satisfies readonly {
  id: string;
  label: Parameters<typeof PendingText>[0]["id"];
}[];

export type ComposerStep = (typeof COMPOSER_STEPS)[number]["id"];

const COMPOSER_WIDTH_CLASS = "mx-auto w-full max-w-5xl px-4 sm:px-6";

export const ComposerFrame = ({
  children,
  lead,
  navigation,
  footer,
}: {
  children: ReactNode;
  /** What the invoice comes to so far. */
  lead: ReactNode;
  navigation: ReactNode;
  footer: ReactNode;
}) => (
  <div className="flex min-h-full flex-col">
    <div
      className={cn(COMPOSER_WIDTH_CLASS, "flex flex-1 flex-col gap-6 py-6")}
    >
      {lead}
      {navigation}
      {children}
    </div>
    {footer}
  </div>
);

/** The total so far, and what of it is tax. */
export const ComposerLead = ({
  children,
  detail,
}: {
  children: ReactNode;
  detail?: ReactNode;
}) => (
  <div className="flex min-h-14 flex-col gap-1 tabular-nums">
    <Heading level={2} variant="title">
      {children}
    </Heading>
    {detail !== undefined && (
      <p className="text-muted-foreground text-sm">{detail}</p>
    )}
  </div>
);

/** The steps in their order; the ones `openStep` answers for can be opened. */
export const ComposerSteps = ({
  current,
  openStep,
}: {
  current: ComposerStep;
  openStep?: (
    step: ComposerStep,
    position: "before" | "after",
  ) => { onOpen: () => void; disabledReason: string | undefined };
}) => {
  const position = COMPOSER_STEPS.findIndex(({ id }) => id === current);
  return (
    <StepProgress
      currentStep={position}
      steps={COMPOSER_STEPS.map(({ id, label }, index) => ({
        key: id,
        label: <PendingText id={label} />,
        ...openStep?.(id, index < position ? "before" : "after"),
      }))}
    />
  );
};

export const ComposerFooterFrame = ({ children }: { children: ReactNode }) => (
  <div className="bg-background sticky bottom-0 border-t py-3">
    <div
      className={cn(
        COMPOSER_WIDTH_CLASS,
        "flex flex-wrap items-center justify-end gap-3",
      )}
    >
      {children}
    </div>
  </div>
);

const TIME_COLUMNS = [
  { id: "include", label: "billing.invoiceComposer.include", bar: "size-4" },
  { id: "date", label: "common.date", bar: "h-5 w-16" },
  { id: "narrative", label: "billing.narrative", bar: "h-5 w-28" },
  {
    id: "billedHours",
    label: "billing.invoiceComposer.billedHours",
    bar: "h-5 w-12",
    align: "end",
  },
  {
    id: "rate",
    label: "billing.invoiceComposer.rate",
    bar: "h-5 w-12",
    align: "end",
  },
  { id: "amount", label: "billing.amount", bar: "h-5 w-16", align: "end" },
  {
    id: "noCharge",
    label: "billing.invoiceComposer.noCharge",
    bar: "h-5 w-10",
  },
] as const satisfies readonly {
  id: string;
  label: Parameters<typeof PendingText>[0]["id"];
  bar: string;
  align?: "end";
}[];

export const ComposerTimeEntriesTable = ({
  children,
  renderLabel,
}: {
  children: ReactNode;
  renderLabel: (label: (typeof TIME_COLUMNS)[number]["label"]) => ReactNode;
}) => (
  <Table inset="card">
    <TableHeader>
      <TableRow>
        {TIME_COLUMNS.map((column) =>
          column.id === "include" ? (
            <TableHead className="w-10" key={column.id}>
              <span className="sr-only">{renderLabel(column.label)}</span>
            </TableHead>
          ) : (
            <TableHead
              align={"align" in column ? column.align : undefined}
              key={column.id}
            >
              {renderLabel(column.label)}
            </TableHead>
          ),
        )}
      </TableRow>
    </TableHeader>
    <TableBody>{children}</TableBody>
  </Table>
);

/** The entries where a table has no room: one under the other. */
export const ComposerEntryStack = ({ children }: { children: ReactNode }) => (
  <ul className="divide-y px-4">{children}</ul>
);

/** What was done and its amount, then who did it, then what can be set. */
export const ComposerStackedEntry = ({
  controls,
  detail,
  include,
  title,
  worth,
}: {
  controls?: ReactNode;
  detail: ReactNode;
  include: ReactNode;
  title: ReactNode;
  /** Its amount, ready to show. */
  worth: ReactNode;
}) => (
  <li className="flex gap-3 py-4 text-sm">
    <div className="flex h-5 items-center">{include}</div>
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">{title}</div>
        <div className="shrink-0 tabular-nums">{worth}</div>
      </div>
      <div className="text-muted-foreground text-xs tabular-nums">{detail}</div>
      {controls !== undefined && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 tabular-nums">
          {controls}
        </div>
      )}
    </div>
  </li>
);

const StackedEntrySkeleton = () => (
  <ComposerStackedEntry
    controls={<Skeleton className="h-8 w-full" />}
    detail={<Skeleton className="h-4 w-24" />}
    include={<Skeleton className="size-4" />}
    title={<Skeleton className="h-5 w-full" />}
    worth={<Skeleton className="h-5 w-20" />}
  />
);

export const InvoiceComposerSkeleton = () => (
  <ComposerFrame
    lead={
      <ComposerLead>
        <FaceLabelPending className="w-40" />
      </ComposerLead>
    }
    navigation={<ComposerSteps current="items" />}
    footer={
      <ComposerFooterFrame>
        <ButtonFace size="default" variant="default">
          <PendingText id="billing.invoiceComposer.continueToDetails" />
          <DirectionalIcon className="size-4" icon={ArrowRightIcon} />
        </ButtonFace>
      </ComposerFooterFrame>
    }
  >
    <div className="flex flex-col gap-4">
      <BillingCard
        aside={<Skeleton className="h-4 w-24" />}
        title={<PendingText id="billing.invoiceComposer.timeEntries" />}
      >
        <div className="hidden md:block">
          <ComposerTimeEntriesTable
            renderLabel={(id) => <PendingText id={id} />}
          >
            <TableSkeletonRows columns={TIME_COLUMNS} count={3} />
          </ComposerTimeEntriesTable>
        </div>
        <div className="md:hidden">
          <ComposerEntryStack>
            <StackedEntrySkeleton />
            <StackedEntrySkeleton />
            <StackedEntrySkeleton />
          </ComposerEntryStack>
        </div>
      </BillingCard>
    </div>
  </ComposerFrame>
);
