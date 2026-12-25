import { useState } from "react";

import {
  type QueryClient,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { createFileRoute, Outlet, useMatch } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  REALTIME_EVENT_TYPE,
  type WorkspaceRealtimeEvent,
} from "@stll/api-contract/realtime-events";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { MatterIcon } from "@stll/ui/matter-icon";

import { RouteDocumentTitle } from "@/components/route-document-title";
import { WorkflowServiceTierPromptProvider } from "@/components/workspaces/workflow-service-tier-prompt";
import { WorkflowStartConfirmationPromptProvider } from "@/components/workspaces/workflow-start-confirmation-prompt";
import { useWorkspaceChatMentionRegistration } from "@/features/chat/hooks/use-workspace-chat-mention-registration";
import { SharepointFirstUseImportDialog } from "@/features/sharepoint/sharepoint-first-use-import";
import { usePermissions } from "@/hooks/use-permissions";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { loadRouteResource } from "@/lib/errors/route-resource";
import { notifyUserError } from "@/lib/errors/user-toast";
import { pageTitle, pageTitleLiteral } from "@/lib/page-title";
import { queryView } from "@/lib/query-view.logic";
import { ensureRouteQueryData, prefetchRouteQuery } from "@/lib/react-query";
import { useWorkspaceSSE } from "@/lib/workspace-sse";
import { matterRouteView } from "@/lib/workspaces/archived-matters.logic";
import { useUnarchiveWorkspace } from "@/lib/workspaces/mutations";
import {
  overviewOptions,
  workspaceOptions,
  workspacesRouteOptions,
} from "@/lib/workspaces/queries";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { workflowOptions } from "@/lib/workspaces/queries/workspace";
import { useWorkspaceStore } from "@/lib/workspaces/store";
import { useMatterPage } from "@/lib/workspaces/use-matter-access";
import {
  type CurrentWorkspaceDocument,
  getCurrentWorkspaceDocument,
} from "@/lib/workspaces/use-workspace-view-params";
import { LeafPendingView } from "@/routes/-route-pending-view";
import { routePresentation } from "@/routes/-route-presentation";
import { MatterHeaderActions } from "@/routes/_protected.workspaces/$workspaceId/-components/matter-header-actions";
import { ReportExportTracker } from "@/routes/_protected.workspaces/$workspaceId/-components/view/report-export-tracker";
import { WorkspaceDropZone } from "@/routes/_protected.workspaces/$workspaceId/-components/workspace-drop-zone";
import { loadWorkspaceRouteQueries } from "@/routes/_protected.workspaces/$workspaceId/-route-loader.logic";

const EXTRACTION_PREVIEW_CLIENT_TTL_MS = 5 * 60 * 1000;

const extractionPreviewKey = (entityId: string, propertyId: string) =>
  `${entityId}:${propertyId}`;

export const Route = createFileRoute("/_protected/workspaces/$workspaceId")({
  staticData: {
    presentation: routePresentation({ type: "entity", entity: "matter" }),
  },
  component: RouteComponent,
  // A layout: while the matter loads, its pending view is the page it leads
  // to (the view's tabs and body), not a block over the whole matter.
  pendingComponent: LeafPendingView,
  // Both layout loaders need the leaf match before starting their prefetches.
  beforeLoad: ({
    matches,
  }): { documentOnScreen: CurrentWorkspaceDocument } => ({
    documentOnScreen: getCurrentWorkspaceDocument(matches),
  }),
  loader: async ({ context, params }) => {
    const wsId = params.workspaceId;
    const qc = context.queryClient;

    const onPrefetchError = (error: unknown) => {
      // A matter opened cold that turns out archived or gone answers 404 to
      // the active-only queries; the workspace load owns that outcome.
      if (APIError.is(error) && error.status === 404) {
        return;
      }
      getAnalytics().captureError(error, {
        fingerprintKey:
          "workspaces.workspaceId.route.loader.onPrefetchError:failure",
        scope: {
          type: "request",
          method: "GET",
          routeTemplate: "/_protected/workspaces/$workspaceId",
        },
      });
    };

    // Only the workspace name blocks the breadcrumb. Start every independent
    // metadata request before awaiting it so they share the first network round.
    const knownStatus = knownMatterStatus(
      qc,
      context.user.activeOrganizationId,
      wsId,
    );
    return await loadWorkspaceRouteQueries({
      loadWorkspace: async () => {
        const workspace = await loadRouteResource({
          ids: [wsId],
          load: async () =>
            await ensureRouteQueryData(qc, workspaceOptions(wsId)),
        });
        return workspace;
      },
      isActive: (workspace) => matterRouteView(workspace.status) === "active",
      knownInactive:
        knownStatus !== undefined && matterRouteView(knownStatus) !== "active",
      startPrefetches: [
        () =>
          detached(
            prefetchRouteQuery(
              qc,
              workflowOptions({ key: { workspaceId: wsId } }),
              onPrefetchError,
            ),
            "workspaces.prefetch",
          ),
        () =>
          detached(
            prefetchRouteQuery(qc, viewsOptions(wsId), onPrefetchError),
            "workspaces.prefetch",
          ),
        () => {
          if (context.documentOnScreen !== undefined) {
            return;
          }
          detached(
            prefetchRouteQuery(
              qc,
              overviewOptions({
                workspaceId: wsId,
                organizationId: context.user.activeOrganizationId,
              }),
              onPrefetchError,
            ),
            "workspaces.prefetch",
          );
        },
        () =>
          detached(
            prefetchRouteQuery(qc, propertiesOptions(wsId), onPrefetchError),
            "workspaces.prefetch",
          ),
      ],
    });
  },
  head: ({ loaderData }) => ({
    meta: [
      {
        title: loaderData?.name
          ? pageTitleLiteral(loaderData.name)
          : pageTitle("common.matters"),
      },
    ],
  }),
});

/**
 * The matter's status as the client already holds it: the matter itself, or
 * a matter list that contains it. `undefined` when nothing cached names it.
 */
const knownMatterStatus = (
  queryClient: QueryClient,
  organizationId: string,
  workspaceId: string,
) => {
  const isThisMatter = ({ id }: { id: string }) => id === workspaceId;
  return (
    queryClient.getQueryData(workspaceOptions(workspaceId).queryKey)?.status ??
    queryClient
      .getQueryData(
        workspacesRouteOptions(organizationId, WORKSPACE_STATUS.archived)
          .queryKey,
      )
      ?.workspaces.find(isThisMatter)?.status ??
    queryClient
      .getQueryData(workspacesRouteOptions(organizationId).queryKey)
      ?.workspaces.find(isThisMatter)?.status
  );
};

function RouteComponent() {
  const workspaceId = Route.useParams({
    select: (params) => params.workspaceId,
  });
  const { data: workspace } = useSuspenseQuery(workspaceOptions(workspaceId));
  useMatterPage(workspaceId);
  if (matterRouteView(workspace.status) === "archived-read-only") {
    return <ArchivedMatterView workspaceId={workspaceId} />;
  }
  return <ActiveMatterRoute />;
}

const ArchivedMatterView = ({ workspaceId }: { workspaceId: string }) => {
  // The route component already read this matter; the cached read renders.
  const { data: workspace } = useSuspenseQuery(workspaceOptions(workspaceId));
  const t = useTranslations();
  const canUpdate = usePermissions({ workspace: ["update"] });
  const unarchive = useUnarchiveWorkspace();
  return (
    <div className="flex flex-col gap-4 p-6">
      <div className="flex items-center gap-2">
        <MatterIcon className="size-5 shrink-0" matter={workspace} />
        <Heading level={1} variant="title">
          <BidiText>{workspace.name}</BidiText>
        </Heading>
      </div>
      <p className="text-muted-foreground text-sm">
        {t("workspaces.archivedReadOnly")}
      </p>
      <BidiText>{workspace.reference}</BidiText>
      <BidiText>
        {workspace.client?.displayName ?? t("workspaces.parties.personalLabel")}
      </BidiText>
      {canUpdate && (
        <Button
          className="self-start"
          disabled={unarchive.isPending}
          disabledReason={t("common.restoring")}
          onClick={() =>
            unarchive.mutate(
              { workspaceId: workspace.id },
              {
                onError: (error) => {
                  notifyUserError(error, t("errors.actionFailed"));
                },
              },
            )
          }
        >
          {t("workspaces.unarchiveMatter")}
        </Button>
      )}
    </div>
  );
};

function ActiveMatterRoute() {
  const workspaceId = Route.useParams({
    select: (p) => p.workspaceId,
  });
  const workspaceView = queryView(useQuery(workspaceOptions(workspaceId)));
  const liveWorkspace =
    workspaceView.type === "items" ? workspaceView.items : undefined;
  // Lazy state singleton (mutated in place, identity stable): avoids both
  // the render-scope ref write (React Compiler bailout) and per-render
  // allocation.
  const [previewClearTimers] = useState(
    () => new Map<string, ReturnType<typeof setTimeout>>(),
  );
  const handleWorkspaceSSEEvent = (event: WorkspaceRealtimeEvent) => {
    switch (event.type) {
      case REALTIME_EVENT_TYPE.RESOURCE_UPDATED:
      case REALTIME_EVENT_TYPE.RESOURCE_DELETED:
      case REALTIME_EVENT_TYPE.RESOURCES_CHANGED:
      case REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED:
        return;
      case REALTIME_EVENT_TYPE.CORRESPONDENCE_CHANGED:
      case REALTIME_EVENT_TYPE.FLOW_RUN_UPDATE:
        return;
      case REALTIME_EVENT_TYPE.WORKFLOW_EXTRACTION_PREVIEW:
        break;
      default:
        event satisfies never;
        panic(`Unhandled event: ${String(event)}`);
    }

    const data = event.data;
    const workspaceStore = useWorkspaceStore.getState();

    // Backend sends "clear" right after the entity-invalidation
    // broadcast, but the invalidation's refetch needs a network
    // round-trip — clearing the preview synchronously here makes
    // the cell flip preview → pending skeleton → final value, with
    // the skeleton visible for the duration of the refetch. Hold
    // the preview instead: EditableField only reads it while the
    // field is still pending, so once the refetch lands and the
    // field finalises, the preview becomes invisible automatically.
    // The TTL below still cleans up if the stream is abandoned.
    if (data.status === "clear" || data.answer === null) {
      return;
    }

    const timers = previewClearTimers;
    const key = extractionPreviewKey(data.entityId, data.propertyId);
    const previousTimer = timers.get(key);
    if (previousTimer !== undefined) {
      clearTimeout(previousTimer);
    }

    workspaceStore.setExtractionPreview({
      entityId: data.entityId,
      propertyId: data.propertyId,
      answer: data.answer,
    });

    const nextTimer = setTimeout(() => {
      useWorkspaceStore
        .getState()
        .clearExtractionPreview(data.entityId, data.propertyId);
      timers.delete(key);
    }, EXTRACTION_PREVIEW_CLIENT_TTL_MS);
    timers.set(key, nextTimer);
  };

  // Subscribe to workspace SSE events for real-time query invalidation.
  const user = Route.useRouteContext({ select: (context) => context.user });
  useWorkspaceSSE(workspaceId, {
    onEvent: handleWorkspaceSSEEvent,
    identity: { userId: user.id, organizationId: user.activeOrganizationId },
  });

  // Register the matter's entities as `@`-mention sources for any
  // chat editor mounted inside this workspace (right-panel chat,
  // inspector chat tab, file-overlay chat). Picks the first view
  // automatically — entity mentions don't depend on the current
  // view, but the underlying query needs one to scope the fetch.
  useWorkspaceChatMentionRegistration(workspaceId);

  const timesheetsMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId/timesheets",
    shouldThrow: false,
  });
  const invoicesMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId/invoices",
    shouldThrow: false,
  });
  const correspondenceMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId/correspondence/$correspondenceId",
    shouldThrow: false,
  });
  // The right-side inspector pane (file viewers + chat tabs) is
  // mounted at the protected layout level (`_protected.tsx`) so
  // its mount survives matter→matter switches without flinching.
  // Timesheets, invoices, and a correspondence message bypass the
  // WorkspaceDropZone (they have their own layouts), but the inspector
  // pane is still available everywhere inside a workspace. The matter's
  // correspondence list is a view, so it sits in the drop zone like the
  // other views.
  const content =
    timesheetsMatch || invoicesMatch || correspondenceMatch ? (
      <Outlet />
    ) : (
      <WorkspaceDropZone workspaceId={workspaceId}>
        <Outlet />
      </WorkspaceDropZone>
    );

  return (
    <WorkflowStartConfirmationPromptProvider>
      {liveWorkspace?.name && (
        <RouteDocumentTitle routeId={Route.id} title={liveWorkspace.name} />
      )}
      <WorkspaceLifecycleCleanup
        key={workspaceId}
        previewClearTimers={previewClearTimers}
      />
      <ReportExportTracker workspaceId={workspaceId} />
      <MatterHeaderActions
        matter={
          liveWorkspace && {
            id: workspaceId,
            name: liveWorkspace.name,
            color: liveWorkspace.color,
            client: liveWorkspace.client,
            isArchived: liveWorkspace.status === WORKSPACE_STATUS.archived,
          }
        }
        workspaceId={workspaceId}
      />
      {/* Outlives the empty matter's first-use screen. */}
      <SharepointFirstUseImportDialog
        key={`sharepoint-import-${workspaceId}`}
        workspaceId={workspaceId}
      />
      <WorkflowServiceTierPromptProvider>
        {content}
      </WorkflowServiceTierPromptProvider>
    </WorkflowStartConfirmationPromptProvider>
  );
}

const WorkspaceLifecycleCleanup = ({
  previewClearTimers,
}: {
  previewClearTimers: Map<string, ReturnType<typeof setTimeout>>;
}) => {
  useMountEffect(() => () => {
    for (const timer of previewClearTimers.values()) {
      clearTimeout(timer);
    }
    previewClearTimers.clear();

    const workspaceStore = useWorkspaceStore.getState();
    workspaceStore.clearJustifications();
    workspaceStore.clearExtractionPreviews();
    workspaceStore.setActiveJustification(null);
    workspaceStore.resetPdfViewerState();
  });
  return null;
};
