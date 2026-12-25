import { useContext, useState } from "react";
import type { ComponentType, ReactNode } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { StreamdownContext } from "streamdown";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import type { AIRanOnAcrossCalls } from "@stll/api-contract/ai-execution";
import {
  isTableChartable,
  isTableChartPlanUsable,
  TABLE_CHART_KINDS,
  TABLE_CHART_LIMITS,
  type TableChartPlan,
  type TableChartRequest,
  type TableChartResponse,
  tableChartResponseSchema,
  type TableChartTable,
} from "@stll/api-contract/table-chart";
import { sha256Hex } from "@stll/sha256/browser";
import {
  ChartColumnIcon,
  ChartLineIcon,
  ChartNoAxesColumnIcon,
  ChartPieIcon,
  ChartScatterIcon,
} from "@stll/ui/icons";
import { SegmentedIconToggle } from "@stll/ui/segmented-icon-toggle";
import { TableChart } from "@stll/ui/table-chart";
import { Toggle } from "@stll/ui/toggle";

import {
  AnswerTable,
  answerTableControlId,
  useAnswerTableIdBase,
} from "@/components/ai-elements/answer-table";
import type { MarkdownTableProps } from "@/components/ai-elements/answer-table";
import {
  chartTableFromNode,
  tableChartPoints,
  tableChartValueLabel,
} from "@/components/chat/table-chart.logic";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { ranOnLine } from "@/lib/ai-execution/ran-on-line";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { classifyAPIFailureNotice } from "@/lib/errors/user-safe";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type ChatTableChartProps = MarkdownTableProps & {
  cacheScope: readonly [organizationId: string, userId: string];
  threadId: string;
  requestPlan?: (request: TableChartRequest) => Promise<TableChartResponse>;
};

const requestTableChart = async (request: TableChartRequest) =>
  v.parse(
    tableChartResponseSchema,
    unwrapApiResponse(await api.chat["table-chart"].post(request)),
  );

/**
 * A chat answer's table: the shared answer table, with a chart toggle in its
 * header strip when the table has a numeric column.
 */
export const ChatTableChart = ({
  node,
  cacheScope,
  threadId,
  requestPlan = requestTableChart,
  ...props
}: ChatTableChartProps) => {
  const table = chartTableFromNode(node);
  // A table without a numeric column has no chart, so it offers none.
  const chartable = table !== null && isTableChartable(table) ? table : null;
  return (
    <ChartableAnswerTable
      cacheScope={cacheScope}
      node={node}
      requestPlan={requestPlan}
      table={chartable}
      threadId={threadId}
      {...props}
    />
  );
};

type ChartableAnswerTableProps = Omit<ChatTableChartProps, "requestPlan"> & {
  requestPlan: NonNullable<ChatTableChartProps["requestPlan"]>;
  table: TableChartTable | null;
};

type Presentation =
  | { status: "table" }
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "refused"; message: string }
  | { status: "chart"; plan: TableChartPlan; ranOn: AIRanOnAcrossCalls };

type TableChartKind = TableChartPlan["kind"];

const KIND_OPTIONS = {
  bar: { icon: ChartColumnIcon, labelKey: "chat.tableChart.bar" },
  line: { icon: ChartLineIcon, labelKey: "chat.tableChart.line" },
  pie: { icon: ChartPieIcon, labelKey: "chat.tableChart.pie" },
  scatter: { icon: ChartScatterIcon, labelKey: "chat.tableChart.scatter" },
} as const satisfies Record<
  TableChartKind,
  { icon: ComponentType<{ className?: string }>; labelKey: TranslationKey }
>;

// One element whatever the table holds, so a table that becomes chartable
// while it streams keeps its shell (and its scroll position) as it is.
const ChartableAnswerTable = ({
  cacheScope,
  requestPlan,
  table,
  threadId,
  ...props
}: ChartableAnswerTableProps) => {
  const t = useTranslations();
  const formatter = useFormatter();
  const locale = useFormattingLocale();
  const queryClient = useQueryClient();
  const { isAnimating } = useContext(StreamdownContext);
  const idBase = useAnswerTableIdBase(props.node);
  // A presentation belongs to the content it was chosen for: a streamed
  // change starts over from the table instead of applying an old plan.
  const contentKey = JSON.stringify([cacheScope, threadId, table]);
  const [chosen, setChosen] = useState<{
    contentKey: string;
    presentation: Presentation;
  }>({ contentKey, presentation: { status: "table" } });
  const presentation: Presentation =
    chosen.contentKey === contentKey
      ? chosen.presentation
      : { status: "table" };
  const present = (next: Presentation) =>
    setChosen({ contentKey, presentation: next });

  if (table === null) {
    return <AnswerTable {...props} />;
  }

  const showChart = async () => {
    present({ status: "loading" });
    // The answer is for the content it was asked about: once the choice has
    // moved on to newer content, a late answer leaves that choice alone.
    const requestKey = contentKey;
    const settle = (next: Presentation) =>
      setChosen((current) =>
        current.contentKey === requestKey
          ? { contentKey: requestKey, presentation: next }
          : current,
      );
    const result = await Result.tryPromise(async () => {
      const request: TableChartRequest = { threadId, ...table };
      const hash = await sha256Hex(JSON.stringify(request));
      // The loader is bound to the complete source whose digest owns the cache entry.
      const loadPlan = async () => await requestPlan(request);
      return await queryClient.query(
        resourceQueryOptions(
          {
            queryKey: [
              "table-chart",
              cacheScope[0],
              cacheScope[1],
              threadId,
              hash,
            ],
            queryFn: loadPlan,
            staleTime: Infinity,
            gcTime: Infinity,
            retry: false,
          },
          { type: "independent" },
        ),
      );
    });
    if (Result.isError(result)) {
      const failure = classifyAPIFailureNotice(result.error);
      switch (failure.type) {
        case "expected_refusal":
          settle({ status: "refused", message: failure.message });
          return;
        case "reported_failure":
          getAnalytics().captureError(result.error, {
            fingerprintKey: "ChartableTable:showChart",
            scope: {
              type: "handler",
              handlerId: "chat.table-chart.show-chart",
            },
          });
          settle({ status: "refused", message: failure.message });
          return;
        case "unexpected":
          getAnalytics().captureError(result.error, {
            fingerprintKey: "ChartableTable:showChart",
            scope: {
              type: "handler",
              handlerId: "chat.table-chart.show-chart",
            },
          });
          settle({ status: "unavailable" });
          return;
        default:
          failure satisfies never;
          panic(`Unhandled table chart failure notice: ${String(failure)}`);
      }
    }
    const response = result.value;
    switch (response.status) {
      case "unavailable":
        settle({ status: "unavailable" });
        return;
      case "ready":
        settle(
          isTableChartPlanUsable(response.plan, table)
            ? { status: "chart", plan: response.plan, ranOn: response.ranOn }
            : { status: "unavailable" },
        );
    }
  };
  const charted = presentation.status === "chart" ? presentation : null;
  const chart = charted?.plan ?? null;
  const ranOn = charted === null ? null : ranOnLine(charted.ranOn);
  const loading = presentation.status === "loading";
  const points = chart ? tableChartPoints({ table, plan: chart, locale }) : [];
  let keyPoints = points;
  if (points.length > 6) {
    const sortedPoints = points.toSorted((a, b) => b.y - a.y);
    keyPoints = sortedPoints
      .slice(0, 3)
      .concat(sortedPoints.slice(-3).toReversed());
  }
  const summary = chart
    ? [
        t("chat.tableChart.summary", { n: points.length }),
        ...keyPoints.map(({ label, y, series }) =>
          t("chat.tableChart.values", {
            label: series ? `${label} (${series})` : label,
            value: y,
          }),
        ),
      ].join(" ")
    : "";
  const toggleLabel = loading
    ? t("chat.tableChart.loading")
    : t("chat.tableChart.showChart");
  const axis = chart?.columns.find(
    ({ role }) => role === "x" || role === "label",
  );
  let notice: ReactNode = null;
  switch (presentation.status) {
    case "unavailable":
      notice = (
        <p
          className="text-muted-foreground border-b px-3 py-2 text-sm"
          role="status"
        >
          {t("chat.tableChart.unavailable")}
        </p>
      );
      break;
    case "refused":
      notice = (
        <p className="text-destructive border-b px-3 py-2 text-sm" role="alert">
          {presentation.message}
        </p>
      );
      break;
    case "table":
    case "loading":
    case "chart":
      break;
    default:
      presentation satisfies never;
      panic(`Unhandled table chart presentation: ${String(presentation)}`);
  }

  return (
    <AnswerTable
      {...props}
      actions={
        <>
          <Toggle
            aria-label={toggleLabel}
            id={answerTableControlId(idBase, "chart")}
            disabled={isAnimating || loading}
            onPressedChange={(pressed) => {
              if (!pressed) {
                present({ status: "table" });
                return;
              }
              detached(showChart(), "chat-table-chart.choose");
            }}
            pressed={chart !== null}
            size="icon-xs"
            tooltip={toggleLabel}
            variant="ghost"
          >
            <ChartNoAxesColumnIcon aria-hidden="true" />
          </Toggle>
          {charted && (
            <div role="group" aria-label={t("chat.tableChart.kind")}>
              <SegmentedIconToggle
                onChange={(kind) =>
                  present({
                    ...charted,
                    plan: {
                      kind,
                      columns: charted.plan.columns,
                      sort: charted.plan.sort,
                      title: charted.plan.title,
                    },
                  })
                }
                options={TABLE_CHART_KINDS.filter((kind) =>
                  isTableChartPlanUsable({ ...charted.plan, kind }, table),
                ).map((kind) => ({
                  id: answerTableControlId(idBase, `chart-${kind}`),
                  value: kind,
                  icon: KIND_OPTIONS[kind].icon,
                  label: t(KIND_OPTIONS[kind].labelKey),
                }))}
                value={charted.plan.kind}
              />
            </div>
          )}
        </>
      }
      notice={notice}
      view={
        chart ? (
          <div className="p-3">
            <TableChart
              kind={chart.kind}
              points={points}
              title={
                chart.title ||
                table.headers
                  .join(" / ")
                  .slice(0, TABLE_CHART_LIMITS.titleCharacters)
              }
              summary={summary}
              xMode={axis?.role === "label" ? "category" : "numeric"}
              xLabel={table.headers.at(axis?.index ?? 0)}
              yLabel={tableChartValueLabel({ table, plan: chart })}
              formatNumber={(value) => formatter.number(value)}
            />
            {ranOn === null ? null : (
              <p className="text-muted-foreground text-2xs mt-1">
                {ranOn.key === "ai.ranOnYourComputer"
                  ? t("ai.ranOnYourComputer", ranOn.values)
                  : t("ai.ranPartlyOnYourComputer", ranOn.values)}
              </p>
            )}
          </div>
        ) : null
      }
    />
  );
};
