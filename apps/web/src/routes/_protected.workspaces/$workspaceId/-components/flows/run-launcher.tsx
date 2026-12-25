import { useId, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { FLOW_RUN_INPUT_ENTITIES_MAX } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { PlayIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Skeleton } from "@stll/ui/skeleton";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { RunSizeConfirmDialog } from "@/components/usage/run-size-confirm-dialog";
import { runSizeConfirmationDetail } from "@/components/usage/run-size-confirmation";
import type { RunSizeConfirmationDetail } from "@/components/usage/run-size-confirmation";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { FLOW_PICKER_LIMIT, flowsOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { entitySummariesOptions } from "@/lib/workspaces/queries/entities";
import { flowRunsKeys } from "@/lib/workspaces/queries/flow-runs";

import { filterEntitiesByName } from "./run-launcher.logic";
import { RunLauncherFrame, RunLauncherSkeleton } from "./run-launcher.pending";

type RunLauncherProps = {
  workspaceId: string;
  organizationId: string;
  onStarted: (runId: string) => void;
};

export const RunLauncher = ({
  workspaceId,
  organizationId,
  onStarted,
}: RunLauncherProps) => {
  const t = useTranslations();
  const documentFilterId = useId();
  const format = useFormatter();
  const queryClient = useQueryClient();
  const canRun = usePermissions({ flow: ["run"] });

  const [definitionId, setDefinitionId] = useState<string | null>(null);
  // A refused start whose estimated size needs an explicit go-ahead; the
  // dialog re-issues the same request with the estimate restated.
  const [sizeConfirmation, setSizeConfirmation] =
    useState<RunSizeConfirmationDetail | null>(null);
  const [selectedEntityIds, setSelectedEntityIds] = useState<string[]>([]);
  const [entityFilter, setEntityFilter] = useState("");
  const [starting, setStarting] = useState(false);
  // One id per start: a repeat after a lost reply returns the first run.
  const submit = useIdempotentSubmit();

  const flowsDataQuery = useQuery(
    flowsOptions(organizationId, FLOW_PICKER_LIMIT),
  );
  const flowsDataView = queryView(flowsDataQuery, {
    isEmpty: (data) => "items" in data && data.items.length === 0,
  });
  const flowsData =
    flowsDataView.type === "items" ? flowsDataView.items : undefined;
  const {
    data: entities,
    isError: entitiesFailed,
    refetch: refetchEntities,
  } = useQuery(entitySummariesOptions(workspaceId));

  const enabledFlows =
    flowsData && "items" in flowsData
      ? flowsData.items.filter((flow) => flow.enabled)
      : [];

  const filteredEntities =
    entities === undefined
      ? undefined
      : filterEntitiesByName(entities, entityFilter);

  const exceedsInputEntitiesLimit =
    selectedEntityIds.length > FLOW_RUN_INPUT_ENTITIES_MAX;

  const toggleEntity = (id: string, checked: boolean) => {
    setSelectedEntityIds((prev) =>
      checked ? [...prev, id] : prev.filter((existing) => existing !== id),
    );
  };

  const handleStart = async (confirmedUnits?: number) => {
    if (!definitionId || exceedsInputEntitiesLimit) {
      return;
    }
    setSizeConfirmation(null);
    setStarting(true);
    const response = await submit.run({
      operation: `flows.runs.${workspaceId}`,
      // The size go-ahead belongs to the same start, so it is left out here.
      body: { definitionId, inputEntityIds: selectedEntityIds.toSorted() },
      send: async (_start, { headers }) =>
        api
          .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .flows.runs.post({
            runId: toSafeId<"flowRun">(headers["Idempotency-Key"]),
            definitionId: toSafeId<"flowDefinition">(definitionId),
            inputEntityIds: selectedEntityIds.map((id) =>
              toSafeId<"entity">(id),
            ),
            ...(confirmedUnits === undefined ? {} : { confirmedUnits }),
          }),
    });
    setStarting(false);

    if (response.error) {
      const detail = runSizeConfirmationDetail(response.error);
      if (detail) {
        setSizeConfirmation(detail);
        return;
      }
      notifyUserError(toAPIError(response.error), t("flows.runs.startFailed"), {
        description: userErrorMessage(
          response.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    stellaToast.add({ type: "success", title: t("flows.runs.started") });
    setDefinitionId(null);
    setSelectedEntityIds([]);
    detached(
      queryClient.invalidateQueries({
        queryKey: flowRunsKeys.all(workspaceId),
      }),
      "run-launcher.invalidate",
    );
    onStarted(response.data.runId);
  };

  if (flowsDataView.type === "pending") {
    return <RunLauncherSkeleton />;
  }

  if (flowsDataView.type === "error") {
    return <QueryViewFeedback view={flowsDataView} />;
  }

  if (enabledFlows.length === 0) {
    return (
      <div className="rounded-lg border p-4">
        <QueryViewFeedback view={flowsDataView} />
        <p className="text-muted-foreground text-sm">
          {t("flows.runs.noEnabledFlows", {
            sectionName: t("navigation.knowledge"),
          })}
        </p>
      </div>
    );
  }

  const resolveWorkflowLaunchDisabledReason = () => {
    if (starting) {
      return t("flows.runs.starting");
    }
    if (!canRun) {
      return t("errors.api.forbidden");
    }
    if (!definitionId) {
      return t("flows.runs.selectFlow");
    }
    return t("flows.runs.tooManyInputDocuments", {
      max: format.number(FLOW_RUN_INPUT_ENTITIES_MAX),
    });
  };

  return (
    <RunLauncherFrame>
      <QueryViewFeedback view={flowsDataView} />
      <div className="grid gap-1.5">
        <Label htmlFor="flow-run-definition">
          {t("flows.runs.selectFlow")}
        </Label>
        <Select
          onValueChange={(value) => setDefinitionId(value)}
          value={definitionId}
        >
          <SelectTrigger id="flow-run-definition">
            <SelectValue placeholder={t("flows.runs.selectFlow")} />
          </SelectTrigger>
          <SelectPopup>
            {enabledFlows.map((flow) => (
              <SelectItem key={flow.id} value={flow.id}>
                {flow.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={documentFilterId}>
          {t("flows.runs.inputDocuments")}
        </Label>
        <Input
          id={documentFilterId}
          onChange={(e) => setEntityFilter(e.target.value)}
          placeholder={t("common.search")}
          value={entityFilter}
        />
        <div className="grid max-h-56 gap-1 overflow-y-auto rounded-md border p-2">
          {filteredEntities === undefined && !entitiesFailed && (
            <Skeleton className="m-2 h-4 w-2/3" />
          )}
          {filteredEntities === undefined && entitiesFailed && (
            <div className="flex items-center gap-2 p-2 text-xs">
              <span className="text-muted-foreground">
                {t("common.loadFailed")}
              </span>
              <Button
                onClick={() =>
                  detached(refetchEntities(), "flows.retry-run-entities")
                }
                size="sm"
                variant="ghost"
              >
                {t("common.retry")}
              </Button>
            </div>
          )}
          {filteredEntities?.length === 0 && (
            <p className="text-muted-foreground p-2 text-xs">
              {t("common.empty")}
            </p>
          )}
          {filteredEntities?.map((entity) => (
            <Label className="flex" key={entity.id}>
              <Checkbox
                checked={selectedEntityIds.includes(entity.id)}
                onCheckedChange={(checked) => toggleEntity(entity.id, checked)}
              />
              <TruncatedText className="text-sm font-normal" dir="auto">
                {entity.name}
              </TruncatedText>
            </Label>
          ))}
        </div>
        {exceedsInputEntitiesLimit && (
          <p className="text-destructive-foreground text-xs">
            {t("flows.runs.tooManyInputDocuments", {
              max: format.number(FLOW_RUN_INPUT_ENTITIES_MAX),
            })}
          </p>
        )}
      </div>

      <RunSizeConfirmDialog
        confirmLabel={t("common.start")}
        detail={sizeConfirmation}
        title={t("flows.runs.sizeConfirmTitle")}
        onConfirm={() => {
          detached(
            handleStart(sizeConfirmation?.estimatedUnits),
            "run-launcher.confirm-size",
          );
        }}
        onDismiss={() => setSizeConfirmation(null)}
      />

      <div className="flex justify-end">
        <Button
          disabled={
            !canRun || !definitionId || starting || exceedsInputEntitiesLimit
          }
          disabledReason={resolveWorkflowLaunchDisabledReason()}
          loading={starting}
          onClick={() => {
            detached(handleStart(), "run-launcher.start");
          }}
          type="button"
        >
          <PlayIcon />
          {t("common.start")}
        </Button>
      </div>
    </RunLauncherFrame>
  );
};
