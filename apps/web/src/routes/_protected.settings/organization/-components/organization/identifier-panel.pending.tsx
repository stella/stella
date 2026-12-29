import type { ReactNode } from "react";

import { SettingsRow } from "@stll/ui/settings";

type IdentifierRowProps = {
  title: ReactNode;
  /** One line on what the identifier is for, where its name does not say. */
  description?: ReactNode;
  /** The handle or organization ID. */
  value: ReactNode;
  /** The row's one action (copy), when the member has it. */
  action?: ReactNode;
};

/** An identifier and its copy action. */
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
