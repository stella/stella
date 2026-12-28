import { useState } from "react";

import { useInfiniteQuery } from "@tanstack/react-query";
import {
  createColumnHelper,
  createCoreRowModel,
  flexRender,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { useTranslations } from "use-intl";

import type { CorrespondenceDrop } from "@stll/api-contract/correspondence";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { ChevronDownIcon } from "@stll/ui/icons";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table";
import { TableSkeletonRows } from "@stll/workspace-ui/table-skeleton-rows";

import { ContactReadError } from "@/components/contact-read-error";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  CORRESPONDENCE_DROP_HINT_LABELS,
  CORRESPONDENCE_DROP_REASON_LABELS,
  correspondenceDropsOptions,
} from "@/lib/workspaces/queries/correspondence-drops";

const dropTableFeatures = tableFeatures({ coreRowModel: createCoreRowModel() });
const columnHelper = createColumnHelper<
  typeof dropTableFeatures,
  CorrespondenceDrop
>();

export const CorrespondenceDrops = ({
  workspaceId,
}: {
  workspaceId: string;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const [expanded, setExpanded] = useState(false);
  // Read while closed too: its count is what says that something waits here.
  // A failed read shows no count; the opened table says that it failed.
  const drops = useInfiniteQuery(correspondenceDropsOptions(workspaceId));
  const view = queryView(drops);
  useQueryViewError(view, "CorrespondenceDrops:query");
  const count =
    view.type === "items"
      ? view.items.pages.flatMap((page) => page.items).length
      : 0;
  return (
    <Collapsible onOpenChange={setExpanded} open={expanded}>
      <CollapsibleTrigger
        render={<Button className="w-full" variant="plain" />}
      >
        <span className="flex min-h-11 w-full items-center justify-between gap-4 py-4 text-sm font-medium">
          <span>
            {t("correspondence.drops.title")}
            {count > 0 && (
              <>
                {" "}
                <span className="text-muted-foreground tabular-nums">
                  {/* Pages not read yet may hold more. */}
                  {`${format.number(count)}${drops.hasNextPage ? "+" : ""}`}
                </span>
              </>
            )}
          </span>
          <ChevronDownIcon
            aria-hidden
            className="size-4 shrink-0 opacity-80 transition-transform duration-200 ease-in-out in-data-panel-open:rotate-180"
          />
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="pb-4 text-sm">
          {expanded && <CorrespondenceDropsTable workspaceId={workspaceId} />}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
};

const CorrespondenceDropsTable = ({ workspaceId }: { workspaceId: string }) => {
  const t = useTranslations();
  const format = useFormatter();
  const {
    data,
    error,
    isPending,
    isError,
    isFetchNextPageError,
    refetch,
    fetchNextPage,
    hasNextPage,
    isFetching,
  } = useInfiniteQuery(correspondenceDropsOptions(workspaceId));
  const columns = columnHelper.columns([
    columnHelper.accessor("sender", {
      header: t("emailViewer.from"),
      cell: ({ getValue }) => <bdi dir="ltr">{getValue()}</bdi>,
    }),
    columnHelper.accessor("receivedAt", {
      header: t("correspondence.receivedAt"),
      cell: ({ getValue }) => (
        <time className="tabular-nums" dateTime={getValue()}>
          {format.dateTime(new Date(getValue()), MEDIUM_DATE_SHORT_TIME_FORMAT)}
        </time>
      ),
    }),
    columnHelper.accessor("reason", {
      header: t("common.reason"),
      cell: ({ getValue, row }) => (
        <div className="space-y-1 whitespace-normal">
          <p>{t(CORRESPONDENCE_DROP_REASON_LABELS[getValue()])}</p>
          {row.original.attachmentName !== null && (
            <p className="text-muted-foreground text-xs wrap-break-word">
              <BidiText>{row.original.attachmentName}</BidiText>
            </p>
          )}
          {row.original.setupHint !== null && (
            <p className="text-muted-foreground text-xs">
              {t.rich(CORRESPONDENCE_DROP_HINT_LABELS[row.original.setupHint], {
                protocol: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
              })}
            </p>
          )}
        </div>
      ),
    }),
  ]);
  const items = data ? data.pages.flatMap((page) => page.items) : [];
  const table = useTable({
    features: dropTableFeatures,
    data: items,
    columns,
    getRowId: (row) => row.id,
  });
  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <Button
          className="min-h-11"
          disabled={isFetching}
          disabledReason={t("common.loading")}
          onClick={() => detached(refetch(), "correspondence.refresh-drops")}
          size="sm"
          variant="ghost"
        >
          {t("common.refresh")}
        </Button>
      </div>
      <Table>
        <TableHeader>
          {table.getHeaderGroups().map((group) => (
            <TableRow key={group.id}>
              {group.headers.map((header) => (
                <TableHead key={header.id}>
                  {flexRender(
                    header.column.columnDef.header,
                    header.getContext(),
                  )}
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {isPending && (
            <TableSkeletonRows
              columns={table.getAllLeafColumns()}
              rowCount={3}
            />
          )}
          {table.getRowModel().rows.map((row) => (
            <TableRow key={row.id}>
              {row.getAllCells().map((cell) => (
                <TableCell key={cell.id}>
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </TableCell>
              ))}
            </TableRow>
          ))}
          {!isPending && !isError && items.length === 0 && (
            <TableRow>
              <TableCell
                colSpan={table.getAllLeafColumns().length}
                className="text-muted-foreground"
              >
                {t("common.noResults")}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
      {isError && (
        <ContactReadError
          error={error}
          fallbackKey="common.loadFailed"
          retryDisabled={isFetching}
          onRetry={() =>
            detached(
              isFetchNextPageError ? fetchNextPage() : refetch(),
              "correspondence.retry-drops",
            )
          }
        />
      )}
      {hasNextPage && !isError && (
        <Button
          variant="ghost"
          size="sm"
          className="min-h-11"
          disabled={isFetching}
          disabledReason={t("common.loading")}
          onClick={() =>
            detached(fetchNextPage(), "correspondence.fetch-next-drops")
          }
        >
          {t("common.loadMore")}
        </Button>
      )}
    </div>
  );
};
