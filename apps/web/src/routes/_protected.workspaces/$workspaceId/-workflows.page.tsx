import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { WorkflowIcon } from "@stll/ui/icons";

import { CollectionEmpty } from "@/components/collection-empty";
import { EmptyScreen } from "@/components/empty-screen";
import { WorkflowsPreview } from "@/components/empty-screen-scenes";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { detached } from "@/lib/detached";
import { FLOW_PICKER_LIMIT, flowsOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { flowRunsOptions } from "@/lib/workspaces/queries/flow-runs";
import { RunDetail } from "@/routes/_protected.workspaces/$workspaceId/-components/flows/run-detail";
import { RunLauncher } from "@/routes/_protected.workspaces/$workspaceId/-components/flows/run-launcher";
import { RunsList } from "@/routes/_protected.workspaces/$workspaceId/-components/flows/runs-list";

import { RunDetailShell } from "./-components/flows/run-detail.pending";
import { RunsSkeleton } from "./-components/flows/runs-list.pending";
import { WorkflowsFrame, WorkflowsShell } from "./-workflows.pending";

const routeApi = getRouteApi("/_protected/workspaces/$workspaceId/workflows");

const protectedRouteApi = getRouteApi("/_protected");

type View = { kind: "list" } | { kind: "detail"; runId: string };

export function WorkflowsPage() {
  const workspaceId = routeApi.useParams({ select: (p) => p.workspaceId });
  const requestedRunId = routeApi.useSearch({ select: (s) => s.run });
  // Key on the matter so navigating directly between two matters' Workflows
  // pages remounts the view: TanStack reuses this route instance across a
  // param change, which would otherwise keep the previous matter's run-detail
  // state (a `runId` from matter A requested under matter B → load failure).
  return (
    <WorkflowsView
      key={workspaceId}
      requestedRunId={requestedRunId}
      workspaceId={workspaceId}
    />
  );
}

function WorkflowsView({
  workspaceId,
  requestedRunId,
}: {
  workspaceId: string;
  requestedRunId: string | undefined;
}) {
  const organizationId = protectedRouteApi.useRouteContext({
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const navigate = routeApi.useNavigate();
  const openRun = (runId: string) => {
    detached(navigate({ search: { run: runId } }), "workflows.open-run");
  };
  const view: View =
    requestedRunId === undefined
      ? { kind: "list" }
      : { kind: "detail", runId: requestedRunId };

  const dataQuery = useQuery(flowRunsOptions({ workspaceId }));
  const { isPending } = dataQuery;
  const dataView = queryView(dataQuery, {
    isEmpty: (data) => "items" in data && data.items.length === 0,
  });
  const data = dataView.type === "items" ? dataView.items : undefined;
  const flowsView = queryView(
    useQuery(flowsOptions(organizationId, FLOW_PICKER_LIMIT)),
    { isEmpty: (flows) => "items" in flows && flows.items.length === 0 },
  );

  if (dataView.type === "error" && view.kind === "list") {
    return <QueryViewFeedback view={dataView} />;
  }

  if (view.kind === "detail") {
    return (
      <RunDetailShell>
        <RunDetail
          onBack={() => {
            detached(navigate({ search: {} }), "workflows.back-to-list");
          }}
          runId={view.runId}
          workspaceId={workspaceId}
        />
      </RunDetailShell>
    );
  }

  // With no workflow to run and none run, the page is the way to the first.
  if (dataView.type === "empty" && flowsView.type === "empty") {
    return (
      <WorkflowsFrame>
        <CollectionEmpty
          elsewhere={null}
          filters={null}
          layout="page"
          noRecords={<WorkflowFirstUseScreen />}
          search={null}
        />
      </WorkflowsFrame>
    );
  }

  const runs = data && "items" in data ? data.items : [];

  return (
    <WorkflowsShell
      feedback={
        dataView.type !== "pending" && <QueryViewFeedback view={dataView} />
      }
      launcher={
        <RunLauncher
          onStarted={openRun}
          organizationId={organizationId}
          workspaceId={workspaceId}
        />
      }
      history={
        isPending ? (
          <RunsSkeleton />
        ) : (
          <RunsList onSelect={openRun} runs={runs} />
        )
      }
    />
  );
}

const WorkflowFirstUseScreen = () => {
  const t = useTranslations();
  const navigate = routeApi.useNavigate();
  const canCreate = usePermissions({ flow: ["create"] });
  return (
    <EmptyScreen
      description={t("flows.emptyDescription")}
      disabledReason={canCreate ? undefined : t("errors.api.forbidden")}
      icon={WorkflowIcon}
      label={t("flows.createFlow")}
      onClick={() =>
        detached(
          navigate({ to: "/knowledge/workflows" }),
          "workflows.create-first",
        )
      }
      preview={<WorkflowsPreview />}
    />
  );
};
