import { useId, useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { Form } from "@stll/ui/form";
import { ChevronDownIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Skeleton } from "@stll/ui/skeleton";

import { matchesComboboxItem } from "@/components/combobox-filter.logic";
import { usePermissions } from "@/hooks/use-permissions";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  useResourceMutation,
  useResourceQuery,
} from "@/lib/workspace-realtime";
import { workspacesKeys } from "@/lib/workspaces/queries";

export const InfoSoudSection = ({ workspaceId }: { workspaceId: string }) => {
  const t = useTranslations();
  const [hasOpened, setHasOpened] = useState(false);
  return (
    <section className="shrink-0 border-b px-3 py-2">
      <Collapsible
        onOpenChange={(open) => {
          if (open) {
            setHasOpened(true);
          }
        }}
      >
        <CollapsibleTrigger
          render={<Button className="group" size="sm" variant="ghost" />}
        >
          {t("workspaces.infosoud.title")}
          <ChevronDownIcon
            aria-hidden
            className="group-data-[panel-open]:rotate-180"
          />
        </CollapsibleTrigger>
        <CollapsiblePanel hiddenUntilFound={false} keepMounted={hasOpened}>
          {hasOpened && <InfoSoudForm workspaceId={workspaceId} />}
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
};

type CaseApi = ReturnType<typeof api.workspaces>["infosoud"];
type Court = NonNullable<
  Awaited<ReturnType<CaseApi["courts"]["get"]>>["data"]
>["courts"][number];
type CaseInput = Parameters<CaseApi["lookup"]["post"]>[0];
type CaseResult = NonNullable<
  Awaited<ReturnType<CaseApi["lookup"]["post"]>>["data"]
>;

const courtLabel = ({ code, name }: Court) => `${name} (${code})`;
const COURT_MAX_AGE_MS = 60 * 60 * 1000;

const InfoSoudForm = ({ workspaceId }: { workspaceId: string }) => {
  const t = useTranslations();
  const id = useId();
  const format = useFormatter();
  const canImport = usePermissions({ entity: ["create"] });
  const [court, setCourt] = useState<Court | null>(null);
  const [fileNumber, setFileNumber] = useState("");
  const submit = useSingleFlight();
  const routes = api.workspaces({ workspaceId }).infosoud;
  const courts = useResourceQuery({
    queryKey: [...workspacesKeys.byId(workspaceId), "infosoud-courts"],
    queryFn: async ({ signal }) =>
      unwrapApiResponse(await routes.courts.get({ fetch: { signal } })).courts,
    staleTime: COURT_MAX_AGE_MS,
    retry: false,
    resourceReads: { type: "independent" },
  });
  const lookup = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "The lookup reads a court proceeding without modifying matter data.",
    },
    mutationFn: async (body: CaseInput) =>
      await invokeAppOnlyWrite("workspaces.infosoud.lookup", async () =>
        unwrapApiResponse(await routes.lookup.post(body)),
      ),
    onError: (error) => {
      notifyUserError(
        error,
        APIError.is(error) && error.status === 404
          ? t("workspaces.infosoud.notFound")
          : t("workspaces.infosoud.lookupFailed"),
      );
    },
  });
  const importAgenda = useResourceMutation({
    resource: { mutation: "importInfoSoudAgenda" },
    mutationFn: async ({
      workspaceId: targetWorkspaceId,
      ...body
    }: CaseInput & { workspaceId: string }) =>
      await invokeAppOnlyWrite("workspaces.infosoud.agenda.import", async () =>
        unwrapApiResponse(
          await api
            .workspaces({ workspaceId: targetWorkspaceId })
            .infosoud["import-agenda"].post(body),
        ),
      ),
    onError: (error) => {
      notifyUserError(error, t("workspaces.infosoud.importFailed"));
    },
  });

  const result = lookup.data;

  return (
    <div className="px-2 py-2">
      <Form
        density="snug"
        onSubmit={(event) => {
          event.preventDefault();
          const spisZn = fileNumber.trim();
          if (court === null || !spisZn) {
            return;
          }
          detached(
            submit.runSettled((onSettled) => {
              importAgenda.reset();
              lookup.mutate({ courtCode: court.code, spisZn }, { onSettled });
            }),
            "infosoud.lookup",
          );
        }}
      >
        <p className="text-muted-foreground text-xs">
          {t("workspaces.infosoud.description")}
        </p>
        <div className="grid gap-1">
          <Label htmlFor={`${id}-court`}>{t("common.court")}</Label>
          {courts.isPending && (
            <Skeleton aria-label={t("common.loading")} className="h-8 w-full" />
          )}
          {courts.isError && !courts.data && (
            <div className="flex items-center gap-2">
              <p className="text-muted-foreground text-sm" role="status">
                {t("workspaces.infosoud.courtsFailed")}
              </p>
              <Button
                onClick={() =>
                  detached(courts.refetch(), "infosoud.reload-courts")
                }
                size="sm"
                type="button"
                variant="ghost"
              >
                {t("common.retry")}
              </Button>
            </div>
          )}
          {courts.data && (
            <Combobox
              disabled={submit.pending}
              filter={(item, query) =>
                matchesComboboxItem(item, query, courtLabel)
              }
              isItemEqualToValue={(item, value) => item.code === value.code}
              items={courts.data}
              itemToStringLabel={courtLabel}
              onValueChange={(value) => {
                setCourt(value);
                lookup.reset();
                importAgenda.reset();
              }}
              value={court}
            >
              <ComboboxInput
                id={`${id}-court`}
                size="sm"
                triggerLabel={t("common.showOptions")}
              />
              <ComboboxPopup>
                <ComboboxEmpty>{t("common.noResults")}</ComboboxEmpty>
                <ComboboxList>
                  {(item: Court) => (
                    <ComboboxItem key={item.code} value={item}>
                      <span lang="cs">{courtLabel(item)}</span>
                    </ComboboxItem>
                  )}
                </ComboboxList>
              </ComboboxPopup>
            </Combobox>
          )}
        </div>
        <div className="grid gap-1">
          <Label htmlFor={`${id}-file`}>
            {t("workspaces.infosoud.fileNumber")}
          </Label>
          <Input
            disabled={submit.pending}
            id={`${id}-file`}
            onChange={(event) => {
              setFileNumber(event.target.value);
              lookup.reset();
              importAgenda.reset();
            }}
            placeholder={t("workspaces.infosoud.fileNumberExample")}
            size="sm"
            value={fileNumber}
          />
        </div>
        <Button
          className="self-start"
          disabled={court === null || !fileNumber.trim() || submit.pending}
          disabledReason={
            submit.pending
              ? t("common.loading")
              : t("workspaces.infosoud.lookupRequired")
          }
          loading={lookup.isPending}
          size="sm"
          type="submit"
        >
          {t("navigation.search")}
        </Button>
        {lookup.isPending && (
          <Skeleton aria-label={t("common.loading")} className="h-10 w-full" />
        )}
        {result && (
          <>
            <InfoSoudResult result={result} />
            {canImport && (
              <div className="grid justify-items-start gap-1">
                <p className="text-muted-foreground text-xs">
                  {t("workspaces.infosoud.trackingDescription")}
                </p>
                <Button
                  disabled={submit.pending}
                  disabledReason={t("common.loading")}
                  loading={importAgenda.isPending}
                  onClick={() => {
                    const { courtCode, caseMark } = result;
                    detached(
                      submit.runSettled((onSettled) => {
                        importAgenda.mutate(
                          { workspaceId, courtCode, spisZn: caseMark },
                          { onSettled },
                        );
                      }),
                      "infosoud.import-agenda",
                    );
                  }}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("workspaces.infosoud.importAndTrack")}
                </Button>
                {importAgenda.data && (
                  <p className="text-muted-foreground text-sm" role="status">
                    {t("workspaces.infosoud.imported", {
                      created: format.number(importAgenda.data.created),
                      skipped: format.number(importAgenda.data.skipped),
                    })}
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </Form>
    </div>
  );
};

const InfoSoudResult = ({ result }: { result: CaseResult }) => {
  const t = useTranslations();
  const format = useFormatter();
  const cancelledLabel = t("tasks.statusValues.cancelled");
  const displayDate = (date: string | null) =>
    date === null
      ? null
      : format.dateTime(
          Temporal.PlainDate.from(date).toZonedDateTime("UTC")
            .epochMilliseconds,
          {
            dateStyle: "medium",
            timeZone: "UTC",
          },
        );
  const hearingRows = result.hearings.map((hearing) => ({
    key: JSON.stringify(hearing),
    cancelled: hearing.cancelled,
    label: (
      <>
        {[displayDate(hearing.date), hearing.time].filter(Boolean).join(" ")}
        {hearing.hearingType && (
          <>
            {" "}
            · <span lang="cs">{hearing.hearingType}</span>
          </>
        )}
      </>
    ),
  }));
  const eventRows = result.events.map((event) => ({
    key: `${event.caseMark}:${String(event.order)}:${event.type}`,
    cancelled: event.cancelled,
    label: (
      <>
        {event.date && <>{displayDate(event.date)} · </>}
        <span lang="cs">{event.label}</span>
        {event.isRelatedCase && (
          <>
            {" "}
            · <bdi>{event.caseMark}</bdi>
          </>
        )}
      </>
    ),
  }));
  const relatedRows = result.relatedCases.map((related) => ({
    key: related.caseMark,
    cancelled: false,
    label: <bdi>{related.caseMark}</bdi>,
  }));

  return (
    <div className="grid gap-1 text-sm">
      <div role="status">
        <p className="font-medium" lang="cs">
          <bdi>{result.caseMark}</bdi> · {result.court}
        </p>
        {result.status && (
          <p>
            <span lang="cs">{result.status}</span>
            {result.statusDate && <> · {displayDate(result.statusDate)}</>}
          </p>
        )}
      </div>
      <InfoSoudRecords
        cancelledLabel={cancelledLabel}
        count={hearingRows.length}
        label={t("workspaces.infosoud.hearings")}
        rows={hearingRows}
        truncated={result.hearingsTruncated}
      />
      <InfoSoudRecords
        cancelledLabel={cancelledLabel}
        count={result.eventCount}
        label={t("workspaces.infosoud.events")}
        rows={eventRows}
        truncated={result.eventsTruncated}
      />
      <InfoSoudRecords
        cancelledLabel={cancelledLabel}
        count={relatedRows.length}
        label={t("workspaces.infosoud.relatedCases")}
        rows={relatedRows}
        truncated={result.relatedCasesTruncated}
      />
    </div>
  );
};

type InfoSoudRecordsProps = {
  cancelledLabel: string;
  count: number;
  label: string;
  rows: { key: string; label: ReactNode; cancelled: boolean | null }[];
  truncated: boolean;
};

const InfoSoudRecords = ({
  cancelledLabel,
  count,
  label,
  rows,
  truncated,
}: InfoSoudRecordsProps) => {
  const format = useFormatter();
  if (rows.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        {label} (<bdi>{format.number(count)}</bdi>)
      </p>
    );
  }
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={<Button className="group" size="sm" variant="ghost" />}
      >
        {label} (
        <bdi>
          {format.number(count)}
          {truncated && "+"}
        </bdi>
        )
        <ChevronDownIcon
          aria-hidden
          className="group-data-[panel-open]:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel hiddenUntilFound={false}>
        <ul className="grid gap-1 ps-2 pb-2">
          {rows.map((row) => (
            <li className="text-muted-foreground text-xs" key={row.key}>
              {row.label}
              {row.cancelled && (
                <Badge className="ms-2" size="xs">
                  {cancelledLabel}
                </Badge>
              )}
            </li>
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
};
