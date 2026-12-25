import { useState } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import {
  TIME_ENTRY_REPORT_BUCKETS,
  TIME_ENTRY_REPORT_GROUPS,
} from "@stll/api-contract/time-entry-report";
import type {
  TimeEntryReport,
  TimeEntryReportBucket,
  TimeEntryReportGroupBy,
  TimeEntryReportRow,
} from "@stll/api-contract/time-entry-report";
import { compareByLocale, compareCodeUnit } from "@stll/collation";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { ContactMark } from "@stll/ui/contact-mark";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon, DownloadIcon, EllipsisIcon } from "@stll/ui/icons";
import { MatterIcon } from "@stll/ui/matter-icon";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { TableCell, TableRow } from "@stll/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@stll/ui/tabs";
import { TruncatedText } from "@stll/ui/truncated-text";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";
import { getWeekendDays } from "@stll/ui/week";

import {
  plainDateEpoch,
  SHORT_DATE,
} from "@/components/billing/format-plain-date";
import { UserIdentity } from "@/components/user-avatar";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { useMessageLocale } from "@/i18n/message-locale";
import { downloadFile } from "@/lib/utils";
import {
  formatMinutes,
  formatMinutesCompact,
} from "@/lib/workspaces/format-duration";

import {
  BUCKET_LABELS,
  GROUP_LABELS,
  REPORT_LABELS,
} from "./report-labels.logic";
import type { ReportFilter } from "./report-query";
import {
  approvalCellSearch,
  buildPivot,
  columnRange,
  isInternalReportRow,
  pivotCsv,
  REPORT_GRID_CELL_LIMIT,
  reportColumns,
  reportCsvRows,
  withoutFreeDays,
} from "./report.logic";
import {
  describeReportColumns,
  REPORT_COLUMN_DATE,
  ReportGridFrame,
} from "./report.pending";

type ReportTableProps = {
  data: TimeEntryReport;
  filter: ReportFilter;
  onChange: (filter: ReportFilter) => void;
};

const isGroupBy = (value: unknown): value is TimeEntryReportGroupBy =>
  TIME_ENTRY_REPORT_GROUPS.some((group) => group === value);

const isBucket = (value: unknown): value is TimeEntryReportBucket =>
  TIME_ENTRY_REPORT_BUCKETS.some((bucket) => bucket === value);

/** Who spent how much time, by day, week or month. */
export const ReportTable = ({ data, filter, onChange }: ReportTableProps) => {
  const t = useTranslations();
  const locale = useMessageLocale();
  const formattingLocale = useFormattingLocale();
  const format = useFormatter();
  const isMobile = useIsMobile();
  const [expanded, setExpanded] = useState(new Set<string>());
  const allColumns = reportColumns(filter, filter.bucket);
  const columnLabel = (id: string) => {
    if (filter.bucket !== "week") {
      return format.dateTime(
        plainDateEpoch(id),
        REPORT_COLUMN_DATE[filter.bucket],
      );
    }
    const { from, to } = columnRange(id, filter);
    return format.dateTimeRange(
      plainDateEpoch(from),
      plainDateEpoch(to),
      SHORT_DATE,
    );
  };
  const label = (row: TimeEntryReportRow) =>
    row.rowName ??
    t(
      isInternalReportRow(row)
        ? REPORT_LABELS.internal
        : REPORT_LABELS.unassigned,
    );
  const compareNames = compareByLocale(locale);
  const pivot = buildPivot(
    data.rows,
    allColumns,
    // People are looked up by name. Work is read by size: where most of the
    // time went comes first.
    (a, b) =>
      (isPersonRow(a.row, filter) ? 0 : b.total - a.total) ||
      compareNames(label(a.row), label(b.row)) ||
      compareCodeUnit(a.row.rowId, b.row.rowId),
  );
  const columns =
    filter.bucket === "day"
      ? withoutFreeDays({
          columns: allColumns,
          totals: pivot.totals,
          weekend: getWeekendDays(formattingLocale),
        })
      : allColumns;
  const visible = pivot.rows.filter(
    ({ row }) => row.parentId === null || expanded.has(row.parentId),
  );
  // A phone has room for one figure in a row; the days stand under the name.
  const shownColumns = isMobile ? [] : columns;
  const parentCount = pivot.rows.length - pivot.childCount;
  // Past this size the grid would stall the page; the CSV holds every cell.
  const gridFits = visible.length * columns.length <= REPORT_GRID_CELL_LIMIT;
  const exportCsv = () =>
    downloadFile(
      new Blob(
        [
          pivotCsv(
            reportCsvRows({
              pivot,
              visible,
              columns: allColumns,
              text: {
                group: t(GROUP_LABELS[filter.groupBy]),
                matter: t("common.matter"),
                total: t(REPORT_LABELS.total),
                columns: allColumns.map(columnLabel),
                label,
                // A spreadsheet adds up decimals, not hours and minutes.
                hours: (minutes) =>
                  format.number(minutes / 60, { maximumFractionDigits: 2 }),
              },
            }),
          ),
        ],
        { type: "text/csv;charset=utf-8" },
      ),
      "team-time-report.csv",
    );
  const expandableOf = (rowId: string): RowNameProps["expandable"] => {
    if (pivot.childCount === 0) {
      return "never";
    }
    return pivot.parentIds.has(rowId) ? "yes" : "no";
  };
  const toggle = (rowId: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(rowId)) {
        next.add(rowId);
      }
      return next;
    });
  return (
    <ReportGridFrame
      columns={describeReportColumns(shownColumns, filter.bucket)}
      groups={
        <Tabs
          value={filter.groupBy}
          onValueChange={(groupBy) => {
            if (isGroupBy(groupBy)) {
              onChange({ ...filter, groupBy });
            }
          }}
        >
          <TabsList aria-label={t(REPORT_LABELS.groupBy)}>
            {TIME_ENTRY_REPORT_GROUPS.map((value) => (
              <TabsTrigger key={value} value={value}>
                {t(GROUP_LABELS[value])}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      }
      menu={
        <Menu>
          <MenuTrigger
            render={
              <Button
                aria-label={t("common.actions")}
                size="icon"
                variant="ghost"
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>{t(REPORT_LABELS.columns)}</MenuGroupLabel>
              <MenuRadioGroup
                value={filter.bucket}
                onValueChange={(bucket: unknown) => {
                  if (isBucket(bucket)) {
                    onChange({ ...filter, bucket });
                  }
                }}
              >
                {TIME_ENTRY_REPORT_BUCKETS.map((value) => (
                  <MenuRadioItem closeOnClick key={value} value={value}>
                    {t(BUCKET_LABELS[value])}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuGroup>
            <MenuSeparator />
            <MenuItem onClick={exportCsv}>
              <DownloadIcon />
              {t(REPORT_LABELS.exportCsv)}
            </MenuItem>
          </MenuPopup>
        </Menu>
      }
      header={(id) => {
        switch (id) {
          case "group":
            return (
              <span className="sr-only">{t(GROUP_LABELS[filter.groupBy])}</span>
            );
          case "total":
            return t(REPORT_LABELS.total);
          default:
            return columnLabel(id);
        }
      }}
    >
      {!gridFits && (
        <TableRow>
          <TableCell colSpan={shownColumns.length + 2}>
            {t(REPORT_LABELS.tooManyCells)}
          </TableCell>
        </TableRow>
      )}
      {(gridFits ? visible : []).map(({ row, cells, total }) => (
        <TableRow key={row.rowId}>
          <TableCell>
            <RowName
              label={label(row)}
              row={row}
              expandable={expandableOf(row.rowId)}
              expanded={expanded.has(row.rowId)}
              isPerson={isPersonRow(row, filter)}
              onToggle={() => toggle(row.rowId)}
            />
            {isMobile && (
              <ul className="text-muted-foreground flex flex-wrap gap-x-3 pt-1 text-xs whitespace-normal tabular-nums">
                {columns
                  .filter((column) => (cells.get(column) ?? 0) > 0)
                  .map((column) => (
                    <li className="flex gap-1 py-1" key={column}>
                      {columnLabel(column)}
                      <span className="text-foreground">
                        <CellTime
                          minutes={cells.get(column) ?? 0}
                          search={approvalCellSearch(row, column, filter)}
                        />
                      </span>
                    </li>
                  ))}
              </ul>
            )}
          </TableCell>
          {shownColumns.map((column) => (
            <TableCell key={column} numeric>
              <CellTime
                minutes={cells.get(column) ?? 0}
                search={approvalCellSearch(row, column, filter)}
              />
            </TableCell>
          ))}
          <TableCell numeric>
            <span className={cn(row.parentId === null && "font-medium")}>
              <RecordedTime minutes={total} />
            </span>
          </TableCell>
        </TableRow>
      ))}
      {/* One row is its own total. */}
      {parentCount > 1 && (
        <TableRow>
          <TableCell>
            <span className="font-medium">{t(REPORT_LABELS.total)}</span>
          </TableCell>
          {shownColumns.map((column) => (
            <TableCell key={column} numeric>
              <span className="font-medium">
                <RecordedTime minutes={pivot.totals.get(column) ?? 0} />
              </span>
            </TableCell>
          ))}
          <TableCell numeric>
            <span className="font-medium">
              <RecordedTime minutes={pivot.total} />
            </span>
          </TableCell>
        </TableRow>
      )}
    </ReportGridFrame>
  );
};

const isPersonRow = (
  row: TimeEntryReportRow,
  { groupBy }: ReportFilter,
): boolean => groupBy === "member" && row.parentId === null;

type CellTimeProps = {
  minutes: number;
  /** The entries behind the figure, where one page lists exactly those. */
  search: ReturnType<typeof approvalCellSearch>;
};

const CellTime = ({ minutes, search }: CellTimeProps) =>
  minutes === 0 || search === null ? (
    <RecordedTime minutes={minutes} />
  ) : (
    <Link
      className="underline-offset-4 hover:underline focus-visible:underline"
      to="/time/approvals"
      search={search}
    >
      <RecordedTime minutes={minutes} />
    </Link>
  );

/** Time without a unit, which the column would repeat in every row; a day
 *  without time reads as a dash, as it does in My week. */
const RecordedTime = ({ minutes }: { minutes: number }) => (
  <>
    <span
      aria-hidden="true"
      className={cn(minutes === 0 && "text-muted-foreground")}
    >
      {minutes === 0 ? "–" : formatMinutesCompact(minutes)}
    </span>
    <span className="sr-only">{formatMinutes(minutes)}</span>
  </>
);

type RowNameProps = {
  expandable: "never" | "no" | "yes";
  expanded: boolean;
  isPerson: boolean;
  label: string;
  onToggle: () => void;
  row: TimeEntryReportRow;
};

const RowName = ({
  expandable,
  expanded,
  isPerson,
  label,
  onToggle,
  row,
}: RowNameProps) => {
  const t = useTranslations();
  return (
    <div className="flex min-w-0 items-center gap-1">
      {expandable === "yes" && (
        <Button
          aria-expanded={expanded}
          aria-label={t(REPORT_LABELS[expanded ? "collapse" : "expand"], {
            name: label,
          })}
          onClick={onToggle}
          size="icon-xs"
          variant="ghost"
        >
          <DirectionalIcon
            className={cn("transition-transform", expanded && "rotate-90")}
            flip={!expanded}
            icon={ChevronRightIcon}
          />
        </Button>
      )}
      {expandable === "no" && (
        <span aria-hidden="true" className="size-6 shrink-0" />
      )}
      {isPerson ? (
        <UserIdentity avatarClassName="size-6 shrink-0" name={label} />
      ) : (
        <span
          className={cn(
            "flex min-w-0 items-center gap-2",
            row.parentId === null
              ? "font-medium"
              : "text-muted-foreground ps-8",
          )}
        >
          <WorkMark label={label} row={row} />
          <TruncatedText render={<BidiText as="span" />}>{label}</TruncatedText>
        </span>
      )}
    </div>
  );
};

/** The matter's tile or the client's mark; internal work has neither. */
const WorkMark = ({ label, row }: Pick<RowNameProps, "label" | "row">) => {
  if (row.matterId !== null) {
    return (
      <MatterIcon
        className="size-4 shrink-0"
        matter={{ id: row.matterId, color: row.matterColor, name: label }}
      />
    );
  }
  return row.clientType === null ? null : (
    <ContactMark className="size-5" name={label} type={row.clientType} />
  );
};
