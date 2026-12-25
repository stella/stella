import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { Skeleton } from "@stll/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
} from "@stll/ui/table";

import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import {
  MEDIUM_DATE_FORMAT,
  MEDIUM_DATE_SHORT_TIME_FORMAT,
  UTC_MEDIUM_DATE_FORMAT,
} from "@/lib/relative-time";
import { useResourceQuery } from "@/lib/workspace-realtime";
import { workspaceOptions, workspacesKeys } from "@/lib/workspaces/queries";

const ICON_CLASS_NAME = "text-muted-foreground mt-0.5 size-4 shrink-0";

export const SearchMatterPreview = ({
  workspaceId,
}: {
  workspaceId: string;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const { data, isError, isFetching, refetch } = useQuery(
    workspaceOptions(workspaceId),
  );

  if (isError) {
    return (
      <div className="flex flex-col items-start gap-3 p-5" role="alert">
        <p className="text-muted-foreground text-sm">
          {t("common.somethingWentWrong")}
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={isFetching}
          disabledReason={t("common.loading")}
          onClick={() => {
            detached(refetch(), "search-matter-preview.refetch");
          }}
        >
          {t("common.retry")}
        </Button>
      </div>
    );
  }

  const rows = [
    { label: "common.name", value: data?.name },
    { label: "workspaces.reference", value: data?.reference },
    {
      label: "workspaces.parties.client",
      value: data
        ? (data.client?.displayName ?? t("workspaces.parties.personalLabel"))
        : undefined,
    },
    {
      label: "workspaces.views.calendar.createdAt",
      value: data
        ? format.dateTime(new Date(data.createdAt), MEDIUM_DATE_FORMAT)
        : undefined,
    },
    {
      label: "workspaces.overview.recentActivity",
      value: data
        ? format.dateTime(
            new Date(data.lastActivityAt),
            MEDIUM_DATE_SHORT_TIME_FORMAT,
          )
        : undefined,
    },
  ] satisfies { label: TranslationKey; value: string | undefined }[];

  return (
    <div
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4"
      aria-busy={!data}
    >
      <MatterPreviewActivity workspaceId={workspaceId} />
      <Heading className="mb-3" level={3} variant="label">
        {t("workspaces.overview.matterDetails")}
      </Heading>
      <Table className="table-fixed">
        <TableBody>
          {rows.map(({ label, value }) => (
            <TableRow className="hover:bg-transparent" key={label}>
              <TableHead
                className="w-2/5 py-3 ps-0 pe-4 align-top leading-relaxed whitespace-normal"
                scope="row"
              >
                {t(label)}
              </TableHead>
              <TableCell className="py-3 ps-0 pe-0 align-top leading-relaxed wrap-break-word whitespace-normal">
                {value === undefined ? (
                  <Skeleton className="h-5 w-3/4" />
                ) : (
                  <BidiText>{value}</BidiText>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
};

const MatterPreviewActivity = ({ workspaceId }: { workspaceId: string }) => {
  const t = useTranslations();
  const format = useFormatter();
  const { data, isError, isFetching, refetch } = useResourceQuery({
    queryKey: [...workspacesKeys.byId(workspaceId), "search-preview"],
    resourceReads: {
      // Organization events left out for workspace: the matter's status and members are not shown.
      resources: [RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
    queryFn: async ({ signal }) => {
      const workspaceApi = api.workspaces({ workspaceId });
      return unwrapApiResponse(
        await workspaceApi["search-preview"].get({ fetch: { signal } }),
      );
    },
    staleTime: ROUTE_QUERY_STALE_TIME_MS,
  });
  if (isError) {
    return (
      <div
        className="mb-5 flex items-center justify-between gap-3"
        role="alert"
      >
        <p className="text-muted-foreground text-sm">
          {t("common.somethingWentWrong")}
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={isFetching}
          disabledReason={t("common.loading")}
          onClick={() => {
            detached(refetch(), "search-matter-preview.activity-retry");
          }}
        >
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  const sections = [
    {
      label: "workspaces.overview.upcomingTasks",
      empty: "search.noUpcomingDeadlines",
      items: data?.upcomingAgenda.map((item) => ({
        id: item.id,
        name: item.name,
        date: format.dateTime(new Date(item.dueDate), UTC_MEDIUM_DATE_FORMAT),
        icon: <EntityKindIcon className={ICON_CLASS_NAME} kind="task" />,
      })),
    },
    {
      label: "search.recentDocuments",
      empty: "workspaces.noDocuments",
      items: data?.recentDocuments.map((item) => ({
        id: item.id,
        name: item.name,
        date: format.dateTime(new Date(item.updatedAt), MEDIUM_DATE_FORMAT),
        icon: (
          <EntityKindIcon
            className={ICON_CLASS_NAME}
            fileName={item.name}
            kind="document"
            mimeType={item.mimeType}
          />
        ),
      })),
    },
  ] satisfies {
    label: TranslationKey;
    empty: TranslationKey;
    items:
      { id: string; name: string; date: string; icon: ReactNode }[] | undefined;
  }[];
  return (
    <div className="mb-6 space-y-5" aria-busy={!data}>
      {sections.map(({ label, empty, items }) => (
        <section key={label}>
          <Heading className="mb-2" level={3} variant="label">
            {t(label)}
          </Heading>
          {items === undefined ? (
            <Skeleton className="h-14 w-full" />
          ) : (
            <>
              {items.length === 0 && (
                <p className="text-muted-foreground text-xs">{t(empty)}</p>
              )}
              <ul className="divide-y">
                {items.map((item) => (
                  <li
                    className="flex items-baseline justify-between gap-4 py-3 text-sm"
                    key={item.id}
                  >
                    <span className="flex min-w-0 items-start gap-2">
                      {item.icon}
                      <BidiText className="min-w-0 wrap-break-word">
                        {item.name}
                      </BidiText>
                    </span>
                    <BidiText className="text-muted-foreground shrink-0 text-xs tabular-nums">
                      {item.date}
                    </BidiText>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      ))}
    </div>
  );
};
