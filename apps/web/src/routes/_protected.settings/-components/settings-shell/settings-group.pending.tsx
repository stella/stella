import type { ReactNode } from "react";

import { RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { useRowsLabel } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { settingsGroup } from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import type {
  SettingsDetail,
  SettingsGroupPath,
} from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/*
 * A grouped settings page (Security, AI, Matters and documents), drawn by
 * both phases: the sections and rows the settings map gives it, each row a
 * page of its own with that page's present value at the end. The page draws
 * each row as a link; the pending phase draws the same row at rest.
 */

type SettingsGroupPageShellProps = {
  to: SettingsGroupPath;
  /** Draws a page's row, or nothing where the member may not open it. */
  row: (page: SettingsDetail) => ReactNode;
};

export const SettingsGroupPageShell = ({
  row,
  to,
}: SettingsGroupPageShellProps) => {
  const label = useRowsLabel();
  const drawn = settingsGroup(to).sections.flatMap(({ labelKey, pages }) => {
    const all: readonly SettingsDetail[] = pages;
    const rows = all
      .map(row)
      .filter((item) => item !== null && item !== undefined);
    return rows.length === 0 ? [] : [{ labelKey, rows }];
  });
  return (
    <>
      <SettingsPageHeader page={to} />
      {drawn.map(({ labelKey, rows }) => (
        <RowsSection
          key={labelKey}
          // The page's title already names a section that stands alone.
          title={drawn.length > 1 ? label(labelKey) : undefined}
        >
          {rows}
        </RowsSection>
      ))}
    </>
  );
};

const SettingsGroupRowPending = ({ page }: { page: SettingsDetail }) => (
  <RowsSkeleton control="value" title={useRowsLabel()(page.labelKey)} />
);

/** A row at rest. One behind a gate joins once its answer is known: rows
 *  are added below the others, never taken away. */
export const settingsGroupRowPending = (page: SettingsDetail) =>
  "gate" in page ? null : <SettingsGroupRowPending key={page.to} page={page} />;

const settingsGroupPending = (to: SettingsGroupPath) =>
  framePendingView(() => (
    <SettingsPagePending area="organization">
      <SettingsGroupPageShell row={settingsGroupRowPending} to={to} />
    </SettingsPagePending>
  ));

export const SecurityGroupPending = settingsGroupPending(
  "/settings/organization/security",
);
export const AIGroupPending = settingsGroupPending("/settings/organization/ai");
export const MattersGroupPending = settingsGroupPending(
  "/settings/organization/matters",
);
