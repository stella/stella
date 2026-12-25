import type { ReactNode } from "react";

import { ButtonFace, InputFace, LabelFace } from "@stll/ui/control-face";
import { FIELD_TRIGGER_CLASS_NAME } from "@stll/ui/field-trigger";
import { Heading } from "@stll/ui/heading";
import { CalendarIcon, ChevronsUpDownIcon, SearchIcon } from "@stll/ui/icons";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import { SettingsPanel, SettingsSection } from "@stll/ui/settings";
import { InlineSkeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import type { RouteRowsPhase } from "@/lib/query-view.logic";
import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsFoldPending } from "@/routes/_protected.settings/-components/settings-fold.pending";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/*
 * The activity log's one layout, drawn by both phases: its title with the
 * export, then one surface. Who and when come first on it, the rarer filters
 * stand closed under them, and the entries follow by day: what was done, who
 * did it, and the time at the end of the row.
 */

const SKELETON_ROW_COUNT = 8;

/** The filters most visits use: who, and between which days. */
export const AuditLogFiltersLayout = ({
  children,
}: {
  children: ReactNode;
}) => (
  <SettingsPanel>
    <div
      className="grid grid-cols-2 items-end gap-x-2 gap-y-3 md:grid-cols-4"
      data-slot="audit-log-filters"
    >
      {children}
    </div>
  </SettingsPanel>
);

/** One day of the log: its date over that day's entries. */
export const AuditLogDay = ({
  children,
  date,
}: {
  children: ReactNode;
  date: ReactNode;
}) => (
  <li className="min-w-0">
    <div className="px-4 pt-4 pb-1">
      <Heading level={2} tone="muted" variant="note">
        {date}
      </Heading>
    </div>
    <ul className="divide-y">{children}</ul>
  </li>
);

/** The entries' place while they load; one row where a page came back empty. */
export const AuditLogSkeletonDay = ({ rows = SKELETON_ROW_COUNT }) => (
  <AuditLogDay date={<InlineSkeleton className="inline-block h-3 w-40" />}>
    {Array.from({ length: rows }, (_, index) => (
      <ListItemSkeleton index={index} key={index} trailing="text" />
    ))}
  </AuditLogDay>
);

type AuditLogShellProps = {
  exportAction: ReactNode;
  /** The filters, then the closed fold with the rarer ones. */
  filters: ReactNode;
  phase: RouteRowsPhase;
  /** The days, or what stands in their place. */
  entries: ReactNode;
  /** The steps between pages, where there is more than one. */
  paging?: ReactNode;
};

/** The activity log's layout, in both phases. */
export const AuditLogShell = ({
  entries,
  exportAction,
  filters,
  paging,
  phase,
}: AuditLogShellProps) => (
  <>
    <SettingsPageHeader
      action={exportAction}
      description={
        <PendingText
          barClassName="w-56"
          id="settings.organization.auditLogsDescription"
        />
      }
      layout="sections"
      title={<PendingText id="settings.organization.auditLogs" />}
    />
    <SettingsSection>
      {filters}
      <SettingsPanel inset="flush">
        <ul
          aria-busy={phase !== "rows" || undefined}
          className={cn("divide-y", phase === "stale" && "opacity-56")}
          data-slot="audit-log-entries"
        >
          {entries}
        </ul>
      </SettingsPanel>
      {paging}
    </SettingsSection>
  </>
);

const FilterFace = ({
  children,
  label,
}: {
  children: ReactNode;
  label: ReactNode;
}) => (
  <div className="flex min-w-0 flex-col gap-2">
    <LabelFace variant="muted">{label}</LabelFace>
    {children}
  </div>
);

const DateFilterFace = ({ label }: { label: ReactNode }) => (
  <div className="flex min-w-0 flex-col gap-2">
    <span className="text-muted-foreground text-xs font-medium">{label}</span>
    <span
      aria-hidden="true"
      className="text-muted-foreground flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-sm opacity-64"
    >
      <CalendarIcon className="size-3.5 shrink-0" />
      <PendingText id="common.selectDate" />
    </span>
  </div>
);

const AuditLogFilterFaces = () => (
  <>
    <AuditLogFiltersLayout>
      <FilterFace
        label={<PendingText id="common.anonymizationLabels.person" />}
      >
        <InputFace fieldClassName="justify-between" icon={<SearchIcon />}>
          <PendingText id="settings.organization.auditLogsAnyone" />
          <ChevronsUpDownIcon className="-me-1 size-4.5 shrink-0 sm:size-4" />
        </InputFace>
      </FilterFace>
      <FilterFace
        label={<PendingText id="settings.organization.auditLogsPerformer" />}
      >
        <span
          aria-hidden="true"
          className={cn(FIELD_TRIGGER_CLASS_NAME, "justify-between")}
          data-disabled=""
        >
          <PendingText id="settings.organization.auditLogsPerformerPeople" />
          <ChevronsUpDownIcon className="-me-1 size-4.5 opacity-80 sm:size-4" />
        </span>
      </FilterFace>
      <DateFilterFace label={<PendingText id="search.dateFrom" />} />
      <DateFilterFace label={<PendingText id="search.dateTo" />} />
    </AuditLogFiltersLayout>
    <SettingsFoldPending label="settings.organization.auditLogsMoreFilters" />
  </>
);

export const AuditLogsPending = framePendingView(() => (
  <SettingsPagePending area="organization">
    <AuditLogShell
      entries={<AuditLogSkeletonDay />}
      exportAction={
        <ButtonFace size="default" variant="outline">
          <PendingText id="settings.organization.auditLogsExport" />
        </ButtonFace>
      }
      filters={<AuditLogFilterFaces />}
      phase="skeleton"
    />
  </SettingsPagePending>
));
