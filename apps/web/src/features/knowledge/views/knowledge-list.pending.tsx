import type { ReactElement, ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

const TITLE_WIDTHS = ["w-48", "w-40", "w-56", "w-36", "w-44"];

/** A placeholder row's title: a bar on the `text-sm` title's line. */
export const RowTitlePending = ({ index }: { index: number }) => (
  <span className="text-sm">
    <FaceLabelPending
      className={cn(TITLE_WIDTHS[index % TITLE_WIDTHS.length])}
    />
  </span>
);

/** `count` placeholder rows, each drawn by `row` (with its index). */
export const KnowledgeRowsPending = ({
  count,
  row,
}: {
  count: number;
  row: (index: number) => ReactElement;
}) => (
  <ul
    aria-hidden="true"
    className="divide-y"
    data-slot="knowledge-rows-pending"
  >
    {Array.from({ length: count }, (_, index) => row(index))}
  </ul>
);

/** A small toolbar action's face: its icon, and its label from `sm` up when
 *  the button shows it only there. */
export const ActionFace = ({
  icon,
  label,
  labelFromSm = false,
  size = "sm",
  variant,
  width,
}: {
  icon: ReactNode;
  label: PendingTextKey;
  labelFromSm?: boolean | undefined;
  /** `xs` in a collection toolbar. */
  size?: "xs" | "sm" | undefined;
  variant: "default" | "outline" | "ghost";
  /** The bar's width, roughly the label's. */
  width: string;
}) => {
  const text = <PendingText barClassName={width} id={label} />;
  return (
    <ButtonFace size={size} variant={variant}>
      {icon}
      {labelFromSm ? <span className="hidden sm:inline">{text}</span> : text}
    </ButtonFace>
  );
};
