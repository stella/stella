import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

// A company record in both phases (a pending-safe module): the loaded preview
// renders this frame with the record, its pending phase with placeholders on
// the same lines.

/** Where a record stands: a panel or a result beside other work, or a page of
 *  its own, which the company's name leads. */
export type CompanyRecordPlacement = "panel" | "page";

/** The company's name, at its place's size. */
export const CompanyRecordName = ({
  children,
  placement,
}: {
  children: ReactNode;
  placement: CompanyRecordPlacement;
}) =>
  placement === "page" ? (
    <Heading level={1} variant="display" dir="auto">
      {children}
    </Heading>
  ) : (
    <Heading level={2} variant="section" dir="auto">
      {children}
    </Heading>
  );

/** The record's column: who the company is, then what is said about it. */
export const CompanyRegistryPreviewFrame = ({
  children,
  className,
}: {
  children: ReactNode;
  /** How the loaded record scrolls; the pending one does not. */
  className?: string | undefined;
}) => <div className={cn("h-full space-y-6 p-5", className)}>{children}</div>;

/** The card of the finished text: the text, then its controls with Copy at
 *  the end. */
export const CompanySpecificationCard = ({
  children,
  controls,
  action,
}: {
  action?: ReactNode;
  children: ReactNode;
  controls: ReactNode;
}) =>
  action !== undefined ? (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-1">{controls}</div>
      <div className="border-s-2 ps-5">{children}</div>
      <div className="flex justify-end">{action}</div>
    </div>
  ) : (
    <div className="bg-background ring-border rounded-xl p-5 shadow-xs/5 ring-1">
      {children}
      <div className="mt-5 flex flex-wrap items-center gap-2">{controls}</div>
    </div>
  );

/** One line of the list of facts: its label and its value. */
const CompanyFactPending = ({ valueClassName }: { valueClassName: string }) => (
  <div className="flex h-10 items-center">
    <div className="w-32 shrink-0 sm:w-48">
      <Skeleton className="h-4 w-20" />
    </div>
    <div className="min-w-0 flex-1">
      <Skeleton className={cn("h-4", valueClassName)} />
    </div>
  </div>
);

/** The record before the registry has answered: the name, the finished
 *  text's card and the list of facts, each on its own lines. */
export const CompanyRegistryPreviewPending = ({
  placement = "panel",
}: {
  placement?: CompanyRecordPlacement | undefined;
}) => (
  <CompanyRegistryPreviewFrame
    className={cn(placement === "page" && "px-4 py-6 sm:p-10")}
  >
    <div aria-hidden="true">
      <CompanyRecordName placement={placement}>
        <FaceLabelPending className="w-2/3" />
      </CompanyRecordName>
    </div>
    <div aria-hidden="true">
      <CompanySpecificationCard
        action={
          placement === "page" ? <Skeleton className="h-9 w-36" /> : undefined
        }
        controls={
          <>
            <Skeleton className="h-4 w-24" />
            {placement !== "page" && (
              <Skeleton className="ms-auto h-9 w-20 rounded-lg sm:h-8" />
            )}
          </>
        }
      >
        <CompanySpecificationTextPending />
      </CompanySpecificationCard>
    </div>
    <div aria-hidden="true" className="divide-y">
      <CompanyFactPending valueClassName="w-24" />
      <CompanyFactPending valueClassName="w-2/3" />
      <CompanyFactPending valueClassName="w-1/2" />
      <CompanyFactPending valueClassName="w-1/3" />
    </div>
  </CompanyRegistryPreviewFrame>
);

/** The finished text's lines before it is made. */
export const CompanySpecificationTextPending = () => (
  <div className="space-y-3 py-1.5">
    <Skeleton className="h-5 w-full" />
    <Skeleton className="h-5 w-4/5" />
  </div>
);
