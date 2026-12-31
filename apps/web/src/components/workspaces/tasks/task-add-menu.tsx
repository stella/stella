import { type ReactNode, useState } from "react";

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { useDebouncedValue } from "@stll/ui/effects";
import { LinkIcon, ListTreeIcon, PlusIcon, XIcon } from "@stll/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

import { matchesComboboxItem } from "@/components/combobox-filter.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { EntityOptionLabel } from "@/components/workspaces/entity-option-label";
import { getFirstFile } from "@/components/workspaces/entity-utils";
import { usePermissions } from "@/hooks/use-permissions";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import type { WorkspaceEntity } from "@/lib/types";
import { useQueryViewError } from "@/lib/use-query-view";
import { byActivity, openedDocuments } from "@/lib/workspaces/document-recency";
import {
  SUBTASK_OPERATION,
  useCreateTask,
  useLinkTask,
} from "@/lib/workspaces/mutations/tasks";
import { entitiesWindowOptions } from "@/lib/workspaces/queries/entities";

export const TaskFacts = ({ children }: { children: ReactNode }) => (
  <div className="grid grid-cols-subgrid border-t px-4 py-2">{children}</div>
);

type TaskSection = "subtasks" | "details";
export const TaskActionRow = ({
  children,
  subtasks,
  links,
  section,
  toggle,
}: {
  children: ReactNode;
  subtasks: number;
  links: number;
  section: TaskSection | "pickLink" | null;
  toggle: (next: TaskSection) => void;
}) => {
  const t = useTranslations("tasks");
  const tCommon = useTranslations("common");
  const format = useFormatter();
  return (
    <div className="flex flex-wrap items-center gap-1 ps-4 pe-3 pb-2">
      {children}
      {subtasks > 0 && (
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={section === "subtasks"}
          onClick={() => toggle("subtasks")}
        >
          <ListTreeIcon />
          {t("subtasks")} ({format.number(subtasks)})
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="ms-auto"
        aria-expanded={section === "details"}
        onClick={() => toggle("details")}
      >
        {links > 0 && <LinkIcon />}
        {links > 0 ? t("links") : tCommon("details")}
        <DisclosureChevron open={section === "details"} />
      </Button>
    </div>
  );
};

type TaskRef = { workspaceId: string; taskId: string };

export const TaskAddMenu = ({
  workspaceId,
  taskId,
  onPickLink,
}: TaskRef & { onPickLink: () => void }) => {
  const canCreate = usePermissions({ entity: ["create"] });
  const canLink = usePermissions({ entity: ["update"] });
  const key = [SUBTASK_OPERATION, workspaceId, taskId];
  const submit = useIdempotentSubmit(key);
  const create = useCreateTask({ taskId, key });
  const once = useSharedFlight(key);
  return (
    <TaskAddMenuView
      pending={once.pending}
      retry={
        !once.pending &&
        submit.hasRequest({ body: workspaceId, operation: SUBTASK_OPERATION })
      }
      onCreate={
        canCreate
          ? () =>
              detached(
                once.run(
                  async () =>
                    await Result.tryPromise(
                      async () => await create.mutateAsync(workspaceId),
                    ),
                ),
                "task-add-menu.create",
              )
          : null
      }
      onPickLink={canLink ? onPickLink : null}
    />
  );
};

export const TaskAddMenuView = ({
  pending,
  retry = false,
  onCreate,
  onPickLink,
}: {
  pending: boolean;
  retry?: boolean;
  onCreate: (() => void) | null;
  onPickLink: (() => void) | null;
}) => {
  const t = useTranslations();
  if (!onCreate && !onPickLink) {
    return null;
  }
  return (
    <Menu>
      <MenuTrigger
        nativeButton
        render={
          <Button
            size="sm"
            variant="ghost"
            className="-ms-2"
            disabled={pending}
            disabledReason={t("common.saving")}
          >
            <PlusIcon />
            {t("common.add")}
          </Button>
        }
      />
      <MenuPopup align="start">
        {onCreate && (
          <MenuItem onClick={onCreate}>
            <ListTreeIcon />
            {t("tasks.addSubtask")}
            {retry && <span>{t("common.retry")}</span>}
          </MenuItem>
        )}
        {onPickLink && (
          <MenuItem onClick={onPickLink}>
            <LinkIcon />
            {t("tasks.linkEntity")}
          </MenuItem>
        )}
      </MenuPopup>
    </Menu>
  );
};

type Choice = { id: string; label: string; entity: WorkspaceEntity };

export const TaskLinkPicker = ({
  workspaceId,
  taskId,
  linkedIds,
  onLinked,
  onCancel,
}: TaskRef & {
  linkedIds: ReadonlySet<string>;
  onLinked: () => void;
  onCancel: () => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const [input, setInput] = useState("");
  const search = useDebouncedValue(input.trim(), 250);
  const client = useQueryClient();
  const opened = openedDocuments(client, workspaceId);
  const entityIds = [...opened.keys()];
  const items = useInfiniteQuery(
    entitiesWindowOptions({
      workspaceId,
      filters: [],
      sorts: [{ propertyId: "_activity-at", desc: true }],
      search,
    }),
  );
  const recent = useInfiniteQuery({
    ...entitiesWindowOptions({
      workspaceId,
      filters: [],
      sorts: [],
      entityIds,
      search,
    }),
    enabled: entityIds.length > 0,
  });
  const recentView = queryView(recent);
  useQueryViewError(recentView, "TaskLinkPicker:recent");
  const view = queryView(items);
  useQueryViewError(view, "TaskLinkPicker:items");
  const link = useLinkTask(workspaceId, taskId);
  const available =
    view.type === "items"
      ? byActivity(
          [
            ...(recentView.type === "items"
              ? recentView.items.pages
                  .flatMap((page) => page.entities)
                  .filter((item) => opened.has(item.entityId))
              : []),
            ...view.items.pages.flatMap((page) => page.entities),
          ],
          opened,
          (item) => item.updatedAt ?? item.createdAt,
        ).filter(
          (item) =>
            item.entityId !== taskId &&
            !linkedIds.has(item.entityId) &&
            !(item.kind === "task" && item.readOnly),
        )
      : [];
  const names = new Map<string, number>();
  for (const item of available) {
    const name = item.name?.trim() ?? "";
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const choices = available.map((item) => {
    const name = item.name?.trim() ?? "";
    const label = name || t("workspaces.defaultName");
    if (name && names.get(name) === 1) {
      return { id: item.entityId, label, entity: item };
    }
    const date = format.dateTime(
      new Date(item.createdAt).getTime(),
      MEDIUM_DATE_SHORT_TIME_FORMAT,
    );
    return {
      id: item.entityId,
      entity: item,
      label: `${label} · ${date} · ${item.entityId.slice(-6)}`,
    };
  });
  return (
    <div className="flex items-center gap-1 px-4 pb-3">
      <QueryViewFeedback
        layout="compact"
        view={view}
        onRetry={
          items.isFetchNextPageError
            ? async () => await items.fetchNextPage()
            : undefined
        }
      />
      <Combobox<Choice>
        autoHighlight
        onInputValueChange={setInput}
        disabled={link.isPending}
        filter={matchesComboboxItem}
        items={choices}
        itemToStringLabel={(item) => item.label}
        onValueChange={(item) => {
          if (item) {
            link.mutate(item.id, { onSuccess: onLinked });
          }
        }}
        value={null}
      >
        <ComboboxInput
          autoFocus
          className="w-full"
          aria-label={t("tasks.linkEntity")}
          placeholder={t("common.search")}
          triggerLabel={t("common.showOptions")}
        />
        <ComboboxPopup>
          <ComboboxList>
            {(item: Choice) => {
              const file = getFirstFile(item.entity);
              return (
                <ComboboxItem key={item.id} value={item}>
                  <EntityOptionLabel
                    kind={item.entity.kind}
                    fileName={file?.fileName ?? item.entity.name}
                    mimeType={file?.mimeType ?? null}
                    status={item.entity.status}
                    label={item.label}
                  />
                </ComboboxItem>
              );
            }}
          </ComboboxList>
          <ComboboxEmpty>{t("common.noResults")}</ComboboxEmpty>
        </ComboboxPopup>
      </Combobox>
      {items.hasNextPage && (
        <Button
          variant="ghost"
          size="sm"
          loading={items.isFetchingNextPage}
          onClick={() =>
            detached(items.fetchNextPage(), "task-links.load-more")
          }
        >
          {t("common.loadMore")}
        </Button>
      )}
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={t("common.cancel")}
        onClick={onCancel}
      >
        <XIcon />
      </Button>
    </div>
  );
};
