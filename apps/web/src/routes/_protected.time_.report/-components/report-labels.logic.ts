import type {
  TimeEntryReportBucket,
  TimeEntryReportGroupBy,
} from "@stll/api-contract/time-entry-report";

import type { TranslationKey } from "@/i18n/types";

import type { ReportPeriod } from "./report.logic";

export const PERIOD_LABELS = {
  week: "workspaces.views.calendar.week",
  month: "workspaces.views.calendar.month",
  custom: "search.timeFilterCustom",
} as const satisfies Record<ReportPeriod, TranslationKey>;

/** What a row of the table stands for. */
export const GROUP_LABELS = {
  member: "settings.organization.auditLogsPerformerPeople",
  matter: "common.matters",
  client: "contacts.title",
} as const satisfies Record<TimeEntryReportGroupBy, TranslationKey>;

export const BUCKET_LABELS = {
  day: "caseLaw.browse.days",
  week: "billing.timeReport.buckets.week",
  month: "billing.timeReport.buckets.month",
} as const satisfies Record<TimeEntryReportBucket, TranslationKey>;

export const REPORT_LABELS = {
  title: "billing.timeReport.title",
  period: "billing.timeReport.period",
  groupBy: "billing.timeReport.groupBy",
  columns: "billing.timeReport.columns",
  from: "search.dateFrom",
  to: "search.dateTo",
  total: "billing.timeReport.total",
  recordedBy: "billing.timeReport.recordedBy",
  billableShare: "billing.timeReport.billableShare",
  notInvoiced: "billing.timeReport.notInvoiced",
  review: "billing.timeReport.review",
  waiting: "billing.timeReport.waiting",
  waitingForOthers: "billing.timeReport.waitingForOthers",
  privacy: "billing.timeReport.privacy",
  empty: "billing.timeReport.empty",
  tooManyCells: "billing.timeReport.tooManyCells",
  tooLargeToLoad: "billing.timeReport.tooLargeToLoad",
  unassigned: "common.unassigned",
  internal: "billing.timeReport.internal",
  exportCsv: "workspaces.views.exportCsv",
  expand: "billing.timeReport.expand",
  collapse: "billing.timeReport.collapse",
} as const;

/** How a finished period compares with as many days right before it: for a
 *  month those are not the calendar month before. */
export const COMPARISON_LABELS = {
  week: {
    more: "billing.timeReport.comparison.week.more",
    less: "billing.timeReport.comparison.week.less",
  },
  month: {
    more: "billing.timeReport.comparison.custom.more",
    less: "billing.timeReport.comparison.custom.less",
  },
  custom: {
    more: "billing.timeReport.comparison.custom.more",
    less: "billing.timeReport.comparison.custom.less",
  },
} as const satisfies Record<
  ReportPeriod,
  Record<"less" | "more", TranslationKey>
>;
