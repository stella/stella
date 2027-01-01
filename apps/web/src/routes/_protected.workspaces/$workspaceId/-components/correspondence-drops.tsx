import { useInfiniteQuery } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import {
  createColumnHelper,
  createCoreRowModel,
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
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { useKeyedState } from "@stll/ui/effects";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table";
import { useIsMobile } from "@stll/ui/use-mobile";
import { TableSkeletonRows } from "@stll/workspace-ui/table-skeleton-rows";

import { ContactReadError } from "@/components/contact-read-error";
import { drawColumnPart } from "@/components/workspaces/table/draw-column-part";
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
import { UNFILED_EMAILS_ANCHOR } from "@/lib/workspaces/view-layout";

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
  const isTarget = useLocation({
    select: ({ hash }) => hash === UNFILED_EMAILS_ANCHOR,
  });
  const [expanded, setExpanded] = useKeyedState(isTarget, isTarget);
  // Read while closed too: its count is what says that something waits here.
  // A failed read shows no count; the opened table says that it failed.
  const drops = useInfiniteQuery(correspondenceDropsOptions(workspaceId));
  const view = queryView(drops);
  useQueryViewError(view, "CorrespondenceDrops:query");
  const count =
    view.type === "items"
      ? view.items.pages.flatMap((page) => page.items).length
      : 0;
  // The list is read after the navigation, so the router's own hash scroll
  // comes too early. Stable once read, so a later refetch does not pull the
  // reader back.
  const hasArrived = isTarget && view.type !== "pending";
  const scrollIntoViewOnArrival = (node: HTMLElement | null) => {
    if (hasArrived) {
      node?.scrollIntoView({ block: "start" });
    }
  };
  return (
    <Collapsible
      id={UNFILED_EMAILS_ANCHOR}
      onOpenChange={setExpanded}
      open={expanded}
      ref={scrollIntoViewOnArrival}
    >
      <CollapsibleTrigger
        render={<Button className="w-full" variant="plain" />}
      >
        <span className="flex min-h-11 w-full items-center justify-between gap-4 py-4 text-sm font-medium">
          <span>
            {t("notifications.preferences.kinds.inboundEmailRefused.title")}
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
          <DisclosureChevron className="size-4" />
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
  const isMobile = useIsMobile();
  const receivedTime = (receivedAt: string) => (
    <time className="tabular-nums" dateTime={receivedAt}>
      {format.dateTime(new Date(receivedAt), MEDIUM_DATE_SHORT_TIME_FORMAT)}
    </time>
  );
  const receivedColumn = columnHelper.accessor("receivedAt", {
    header: t("correspondence.receivedAt"),
    cell: ({ getValue }) => receivedTime(getValue()),
  });
  const columns = columnHelper.columns([
    columnHelper.accessor("sender", {
      header: t("emailViewer.from"),
      cell: ({ getValue, row }) => (
        <div className="space-y-1 whitespace-normal">
          <p className="wrap-anywhere">
            <bdi dir="ltr">{getValue()}</bdi>
          </p>
          {isMobile && (
            <p className="text-muted-foreground text-xs">
              {receivedTime(row.original.receivedAt)}
            </p>
          )}
        </div>
      ),
    }),
    // On a phone the time stands under the sender, so the reason fits.
    ...(isMobile ? [] : [receivedColumn]),
    columnHelper.accessor("reason", {
      header: t("common.reason"),
      cell: ({ getValue, row }) => (
        <div className="space-y-1 whitespace-normal">
          <p>{t(CORRESPONDENCE_DROP_REASON_LABELS[getValue()])}</p>
          {row.original.attachmentName !== null && (
            <p className="text-muted-foreground text-xs wrap-anywhere">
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
                  {drawColumnPart(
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
                  {drawColumnPart(
                    cell.column.columnDef.cell,
                    cell.getContext(),
                  )}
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
