import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

/*
 * One of the organization's identifiers (its slug, its id) as the General
 * page shows it: a row with its name, at most one line on what it is for, and at the
 * end the value in monospace with its one action. The slug card and the id
 * render `IdentifierRow`; the pending phase renders `IdentifierRowPending`,
 * with a bar where the value will be.
 */

type IdentifierRowProps = {
  title: ReactNode;
  /** One line on what the identifier is for, where its name does not say. */
  description?: ReactNode;
  /** The value, or a bar while it waits on data. */
  value: ReactNode;
  /** The row's one action (change, copy), when the member has it. */
  action?: ReactNode;
};

/** An identifier's row, in both phases. */
export const IdentifierRow = ({
  action,
  description,
  title,
  value,
}: IdentifierRowProps) => (
  <SettingsRow control="fill" description={description} title={title}>
    {/* The value reads in its own direction, its box in the page's. */}
    <span>
      <bdi className="font-mono text-sm break-all">{value}</bdi>
    </span>
    {action}
  </SettingsRow>
);

/** The row before its value is known: the real title and line, a bar, the
 *  action's face. */
export const IdentifierRowPending = ({
  action,
  description,
  title,
}: {
  title: PendingTextKey;
  description?: PendingTextKey;
  action: ReactNode;
}) => (
  <IdentifierRow
    action={action}
    description={
      description === undefined ? undefined : (
        <PendingText barClassName="w-72 max-w-full" id={description} />
      )
    }
    title={<PendingText barClassName="w-32" id={title} />}
    value={<FaceLabelPending className="w-32 max-w-full" />}
  />
);
