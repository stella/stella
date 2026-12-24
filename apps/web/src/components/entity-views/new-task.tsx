import { useRef, useState } from "react";
import type { ComponentProps } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { TaskStatus } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { PlusIcon } from "@stll/ui/icons";
import { KanbanCellAction } from "@stll/ui/kanban";
import { MatterOptionLabel } from "@stll/ui/matter-option-label";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";

type NewEntityViewTaskProps = {
  organizationId: string;
  workspaceId: string | null;
  status: TaskStatus;
  agendaKind?: "task" | "deadline";
  assigneeUserId?: string | null | undefined;
  onChanged: () => Promise<void>;
  /** `row` ends a column or a table; `page` is a page's one action. */
  placement?: "row" | "page";
};

const NewTaskTrigger = ({
  children,
  placement,
  ...props
}: ComponentProps<typeof KanbanCellAction> & {
  placement: NonNullable<NewEntityViewTaskProps["placement"]>;
}) =>
  placement === "page" ? (
    <Button {...props}>
      <PlusIcon />
      {children}
    </Button>
  ) : (
    <KanbanCellAction {...props}>{children}</KanbanCellAction>
  );

export const NewEntityViewTask = ({
  organizationId,
  workspaceId,
  status,
  onChanged,
  agendaKind = "task",
  assigneeUserId,
  placement = "row",
}: NewEntityViewTaskProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { id: userId } = useAuthenticatedUser();
  const dataQuery = useQuery({
    ...workspacesNavigationOptions({ organizationId, userId }),
    enabled: !workspaceId,
  });
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "NewEntityViewTask:query");
  const data = dataView.type === "items" ? dataView.items : undefined;
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const create = async (selectedWorkspaceId: string) => {
    if (pendingRef.current) {
      return;
    }
    pendingRef.current = true;
    setPending(true);
    const result = await Result.tryPromise(async () =>
      unwrapApiResponse(
        await idempotentSubmit.run({
          operation: JSON.stringify([
            'api.tasks({workspaceId:toSafeId<"workspace">(selectedWorkspaceId)})',
            { workspaceId: toSafeId<"workspace">(selectedWorkspaceId) },
          ]),
          body: {
            name: "",
            status,
            agendaKind,
            ...(assigneeUserId === undefined
              ? {}
              : {
                  assigneeIds:
                    assigneeUserId === null
                      ? []
                      : [toSafeId<"user">(assigneeUserId)],
                }),
          },
          send: async (body, request) =>
            api
              .tasks({
                workspaceId: toSafeId<"workspace">(selectedWorkspaceId),
              })
              .put(body, request),
        }),
      ),
    );
    if (result.isErr()) {
      analytics.captureError(result.error, {
        fingerprintKey: "NewEntityViewTask.create:failure",
        scope: {
          type: "handler",
          handlerId: "NewEntityViewTask.create:failure",
        },
      });
      notifyUserError(result.error, t("common.unexpectedError"));
    } else {
      await Promise.all([
        onChanged(),
        invalidateChangedEntities({
          queryClient,
          workspaceId: selectedWorkspaceId,
          entityIds: [result.value.entityId],
        }),
      ]);
      useInspectorTabsStore.getState().openTask({
        taskId: result.value.entityId,
        workspaceId: selectedWorkspaceId,
        isNew: true,
      });
    }
    pendingRef.current = false;
    setPending(false);
  };
  const label = t(
    agendaKind === "deadline" ? "tasks.newDeadline" : "tasks.newTask",
  );
  if (workspaceId) {
    return (
      <NewTaskTrigger
        disabled={pending}
        onClick={() => detached(create(workspaceId), "entity-view.create-task")}
        placement={placement}
      >
        {label}
      </NewTaskTrigger>
    );
  }
  return (
    <Menu>
      <MenuTrigger
        render={<NewTaskTrigger disabled={pending} placement={placement} />}
      >
        {label}
      </MenuTrigger>
      <MenuPopup>
        <QueryViewFeedback view={dataView} />
        {data?.workspaces.length === 0 && (
          <p className="text-muted-foreground px-2 py-1 text-sm">
            {t("common.noResults")}
          </p>
        )}
        {data?.workspaces.map((workspace) => (
          <MenuItem
            key={workspace.id}
            onClick={() =>
              detached(create(workspace.id), "entity-view.create-task")
            }
          >
            <MatterOptionLabel
              matter={{
                color: workspace.color,
                id: workspace.id,
                name: workspace.name,
              }}
            />
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
};
