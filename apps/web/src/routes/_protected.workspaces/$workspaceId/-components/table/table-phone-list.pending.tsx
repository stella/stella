import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { cn } from "@stll/ui/utils";

import { usePortraitRevealed } from "@/lib/workspaces/portrait-reveal-store";
import type { PortraitRevealRef } from "@/lib/workspaces/portrait-reveal-store";

/** One row of the list, up to its content. */
export const PHONE_LIST_ROW_CLASS =
  "flex items-start gap-3 px-4 py-3 text-start whitespace-normal";

/** The table itself, which waits behind the list until it is asked for. */
export const PhoneListTable = ({
  children,
  revealed,
}: {
  children: ReactNode;
  revealed: boolean;
}) => (
  <div
    className={cn(
      "contents",
      !revealed && "max-md:portrait:pointer-coarse:hidden",
    )}
  >
    {children}
  </div>
);

/** Rows enough for a tall phone; the area cuts off what does not fit. */
const ROWS = ["w-56", "w-64", "w-48", "w-60", "w-52", "w-64", "w-44", "w-56"];

/**
 * A matter table loading on a phone held upright: rows of the list it will
 * show, or the table's own loading view where the reader chose the table.
 */
export const TablePhoneListFace = ({
  children,
  view,
}: {
  children: ReactNode;
  view: PortraitRevealRef;
}) => {
  const revealed = usePortraitRevealed(view);
  return (
    <>
      {!revealed && (
        <div
          aria-hidden="true"
          className="hidden size-full min-h-0 overflow-hidden max-md:portrait:pointer-coarse:flex"
          data-slot="table-phone-list-face"
        >
          <ul className="w-full divide-y">
            {ROWS.map((width, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- a fixed list that never reorders
              <li className={PHONE_LIST_ROW_CLASS} key={index}>
                <FaceLabelPending className="mt-0.5 size-4 shrink-0" />
                <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <FaceLabelPending className={width} />
                  <FaceLabelPending className="w-20" />
                  <FaceLabelPending className="w-40" />
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <PhoneListTable revealed={revealed}>{children}</PhoneListTable>
    </>
  );
};
