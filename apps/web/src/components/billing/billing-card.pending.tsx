import type { ReactNode } from "react";

import { Heading } from "@stll/ui/heading";

type BillingCardProps = {
  children?: ReactNode;
  /** Beside the title, at the head's end. */
  aside?: ReactNode;
  /** Under the title, still in the head. */
  note?: ReactNode;
  title: ReactNode;
};

/** A part of an invoice: its name in a head row over its rows. */
export const BillingCard = ({
  aside,
  children,
  note,
  title,
}: BillingCardProps) => (
  <section className="overflow-hidden rounded-lg border">
    <div className="flex flex-col gap-1 border-b px-4 py-3 last:border-b-0">
      <div className="flex items-center justify-between gap-3">
        <Heading level={3} variant="label">
          {title}
        </Heading>
        {aside !== undefined && (
          <div className="text-muted-foreground flex items-center gap-3 text-xs tabular-nums">
            {aside}
          </div>
        )}
      </div>
      {note}
    </div>
    {children}
  </section>
);

/** Facts, notes or fields in a card, which have no rows to line up with. */
export const BillingCardBody = ({ children }: { children: ReactNode }) => (
  <div className="flex flex-col gap-4 p-4">{children}</div>
);
