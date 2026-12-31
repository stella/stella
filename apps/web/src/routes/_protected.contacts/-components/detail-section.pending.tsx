import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import {
  ListGroup,
  ListGroupAction,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
} from "@stll/ui/list-shell";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

/*
 * A detail page's description-list sections (a contact's identity, billing,
 * owners): a heading over one surface of label and value rows. The
 * loaded page draws its sections from `DetailSection` and `DetailRow`, and
 * its loading view draws `DetailSectionSkeleton` from the same two, so a
 * section that replaces its skeleton lands in the same box.
 */

/**
 * What holds a section's content: `card` for rows of labels and values, or
 * `bare` for content that already has a surface of its own (a list, a text
 * field).
 */
type DetailSectionSurface = "card" | "bare";

/** A titled section of a detail page: its heading, its one quiet action and
 *  its content. Without content the heading and the action stand alone. */
export const DetailSection = ({
  action,
  children,
  className,
  notice,
  surface = "card",
  title,
}: {
  /** At the end of the heading's line. */
  action?: ReactNode;
  children?: ReactNode;
  className?: string | undefined;
  /** Above the heading: a read's failure, which pushes the section down. */
  notice?: ReactNode;
  surface?: DetailSectionSurface | undefined;
  title: ReactNode;
}) => (
  <ListGroup className={className}>
    {notice}
    <ListGroupHeader className="min-h-7">
      <ListGroupHeading>
        <ListGroupTitle>{title}</ListGroupTitle>
      </ListGroupHeading>
      {action !== undefined && <ListGroupAction>{action}</ListGroupAction>}
    </ListGroupHeader>
    {surface === "card" && children !== undefined && (
      <div className="bg-background ring-border min-w-0 rounded-xl px-4 py-3 shadow-xs/5 ring-1">
        {children}
      </div>
    )}
    {surface === "bare" && children}
  </ListGroup>
);

/** A section's rows, one rhythm for every row inside. */
export const DetailRows = ({
  children,
  className = "space-y-2",
}: {
  children: ReactNode;
  /** The gap between rows: a row of pickers sits looser. */
  className?: string | undefined;
}) => <div className={cn("text-sm", className)}>{children}</div>;

/** The label column every row of a detail section shares. */
export const DETAIL_ROW_LABEL_CLASS =
  "text-muted-foreground w-28 shrink-0 wrap-break-word";

/** One label and its value, on a line. */
export const DetailRow = ({
  align = "baseline",
  children,
  label,
}: {
  /** `center` for a value drawn in a control (a picker, a select). */
  align?: "baseline" | "center" | undefined;
  children: ReactNode;
  label: ReactNode;
}) => (
  <div
    className={cn(
      "flex gap-2",
      align === "center" ? "items-center" : "items-baseline",
    )}
  >
    <span className={DETAIL_ROW_LABEL_CLASS}>{label}</span>
    {children}
  </div>
);

const SKELETON_ROW_KEYS = ["a", "b", "c"];

/**
 * A detail section before its data: the heading (its words when they are
 * static, else a bar) and its rows as bars: which rows it has only the data
 * says.
 */
export const DetailSectionSkeleton = ({
  className,
  rowCount,
  title,
}: {
  className?: string | undefined;
  rowCount: 2 | 3;
  title: PendingTextKey | null;
}) => (
  <DetailSection
    className={className}
    title={
      title === null ? (
        <FaceLabelPending className="w-28" />
      ) : (
        <PendingText barClassName="w-28" id={title} />
      )
    }
  >
    <DetailRows>
      {SKELETON_ROW_KEYS.slice(0, rowCount).map((key) => (
        <DetailRow key={key} label={<FaceLabelPending className="w-20" />}>
          <FaceLabelPending className="w-32" />
        </DetailRow>
      ))}
    </DetailRows>
  </DetailSection>
);
