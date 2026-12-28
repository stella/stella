import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { INBOX_ITEM_TYPE, INBOX_LIST } from "@stll/api-contract/inbox";
import { SIGNAL_KIND, SUGGESTION_KIND } from "@stll/api-contract/signals";
import { parsePlainDate } from "@stll/time";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

import { DismissPopover } from "@/components/inbox/dismiss-popover";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { DatePickerPopover } from "@/components/workspaces/tasks/task-metadata";
import { SUGGESTION_LABEL_KEY } from "@/features/inbox/signal-presentation";
import { usePermissions } from "@/hooks/use-permissions";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import type { InboxSignalDetail } from "@/lib/inbox/queries";
import { organizationOptions } from "@/lib/organization/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useCreateMatterStore } from "@/lib/workspaces/create-matter-store";
import { taskPeopleOptions } from "@/lib/workspaces/queries/task-comments";

import { useInboxActions } from "./-actions";
import type { InboxActions } from "./-actions";
import type { ItemProps } from "./-item";

type PeopleProps = { pass: InboxActions["pass"] };
const Choices = ({
  people,
  pass,
}: PeopleProps & {
  people: readonly { userId: string; name: string | null }[];
}) => {
  const t = useTranslations();
  const { id } = useAuthenticatedUser();
  const others = people.filter((person) => person.userId !== id);
  return others.length === 0 ? (
    <MenuItem disabled>{t("common.noResults")}</MenuItem>
  ) : (
    others.map((person) => (
      <MenuItem
        key={person.userId}
        onClick={() => detached(pass(person.userId), "inbox.pass")}
      >
        <UserText>{person.name || t("common.unknownUser")}</UserText>
      </MenuItem>
    ))
  );
};
const MatterPeople = ({
  workspaceId,
  pass,
}: PeopleProps & { workspaceId: string }) => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const result = queryView(
    useQuery(
      taskPeopleOptions({ viewer: { organizationId, userId }, workspaceId }),
    ),
  );
  useQueryViewError(result, "InboxMatterPeople:query");
  return (
    <>
      <QueryViewFeedback view={result} />
      {result.type === "items" && (
        <Choices pass={pass} people={result.items.people} />
      )}
    </>
  );
};
const FirmPeople = ({ pass }: PeopleProps) => {
  const { activeOrganizationId } = useAuthenticatedUser();
  const result = queryView(useQuery(organizationOptions(activeOrganizationId)));
  useQueryViewError(result, "InboxFirmPeople:query");
  return (
    <>
      <QueryViewFeedback view={result} />
      {result.type === "items" && (
        <Choices
          pass={pass}
          people={result.items.members.map((member) => ({
            userId: member.userId,
            name: member.user.name,
          }))}
        />
      )}
    </>
  );
};

type Props = ItemProps & {
  onOpen?: () => void;
  chosen?: string | null;
  signal?: InboxSignalDetail;
};

export const ItemActions = ({
  row,
  today,
  view,
  onOpen,
  chosen,
  signal,
}: Props) => {
  const t = useTranslations();
  const actions = useInboxActions(row);
  const canEdit = usePermissions({ entity: ["update"] });
  const canResolve = usePermissions({ signal: ["resolve"] });
  const task = row.type === INBOX_ITEM_TYPE.TASK;
  const canChange = task ? canEdit && row.finishable : canResolve;
  const hearing = row.signalKind === SIGNAL_KIND.HEARING_CHANGED;
  const seen = hearing || (task && !row.finishable);
  const done = view === INBOX_LIST.DONE;
  const delegated = view === INBOX_LIST.WITH_OTHERS;
  const deferred = view === INBOX_LIST.LATER;
  const tomorrow = today
    ? parsePlainDate(today)?.add({ days: 1 }).toString()
    : undefined;
  const workspaceId = row.workspaceId;
  const pending = {
    disabled: actions.busy,
    disabledReason: t("common.loading"),
  };
  const primary = (label: string, run: () => Promise<boolean>) => (
    <Button
      {...pending}
      className="relative"
      size={onOpen ? "sm" : "default"}
      variant={onOpen ? "outline" : "default"}
      onClick={() => detached(run(), "inbox.decide")}
    >
      {label}
    </Button>
  );
  const open = onOpen ? (
    <Button className="relative" size="sm" variant="outline" onClick={onOpen}>
      {t("common.open")}
    </Button>
  ) : null;
  const action = () => {
    if (delegated) {
      return open;
    }
    if (deferred && row.snoozedUntil) {
      return null;
    }
    if (deferred) {
      return primary(
        t("inbox.personal.bringBack"),
        async () => await actions.later(null),
      );
    }
    if (done) {
      if (row.outcome === "seen") {
        return primary(t("common.undo"), async () => await actions.seen(false));
      }
      if (!canChange) {
        return open;
      }
      if (task && workspaceId) {
        return primary(
          row.restoreStatus ? t("common.undo") : t("inspector.review.reopen"),
          async () =>
            await actions.task(workspaceId, row.restoreStatus ?? "open"),
        );
      }
      if (
        row.outcome === "accepted" &&
        (!signal || signal.acceptedResult?.result.type !== "none")
      ) {
        return open;
      }
      return primary(t("common.undo"), actions.undo);
    }
    if (seen) {
      return primary(
        t("inbox.personal.markSeen"),
        async () => await actions.seen(true),
      );
    }
    if (!canChange) {
      return open;
    }
    if (task && workspaceId) {
      if (row.taskAction === "acknowledge") {
        return primary(
          t("tasks.acknowledge"),
          async () => await actions.acknowledge(workspaceId),
        );
      }
      if (row.taskAction !== "done") {
        return (
          open ?? (
            <Button
              onClick={() =>
                useInspectorTabsStore
                  .getState()
                  .openTask({ taskId: row.id, workspaceId, label: row.title })
              }
            >
              {t("common.openInSidePanel")}
            </Button>
          )
        );
      }
      return primary(
        t("common.done"),
        async () => await actions.task(workspaceId, "done"),
      );
    }
    return signal ? (
      <Accept chosen={chosen ?? null} signal={signal} actions={actions} />
    ) : (
      open
    );
  };
  if (onOpen) {
    return action();
  }
  if (delegated || (deferred && row.snoozedUntil)) {
    return null;
  }
  const waiting = !done && !deferred;
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t p-3">
      {waiting && !task && canResolve && !hearing && (
        <div className="me-auto">
          <DismissPopover
            showLabel
            disabled={actions.busy}
            onDismiss={actions.dismiss}
          />
        </div>
      )}

      {waiting && tomorrow && (!row.day || row.day >= tomorrow) && (
        <DatePickerPopover
          day="organization"
          value={null}
          disabled={actions.busy}
          variant="toolbar"
          minDate={tomorrow}
          maxDate={row.day ?? undefined}
          triggerLabel={t("inbox.personal.later")}
          hideClear
          showIcon={false}
          onChange={(date) => {
            if (date) {
              detached(actions.later(date), "inbox.later");
            }
          }}
        />
      )}
      {waiting && canChange && row.signalKind !== SIGNAL_KIND.LAW_CHANGE && (
        <Menu>
          <MenuTrigger render={<Button {...pending} variant="ghost" />}>
            {t("inbox.personal.passOn")}
          </MenuTrigger>
          <MenuPopup>
            {workspaceId ? (
              <MatterPeople workspaceId={workspaceId} pass={actions.pass} />
            ) : (
              <FirmPeople pass={actions.pass} />
            )}
          </MenuPopup>
        </Menu>
      )}
      {action()}
    </div>
  );
};

const Accept = ({
  chosen,
  signal,
  actions,
}: {
  chosen: string | null;
  signal: InboxSignalDetail;
  actions: InboxActions;
}) => {
  const t = useTranslations();
  const createMatter = useCreateMatterStore((state) => state.openDialog);

  const work = signal.suggestions.find(
    (s) =>
      s.kind === SUGGESTION_KIND.CREATE_TASK ||
      s.kind === SUGGESTION_KIND.CREATE_DEADLINE,
  );
  const promotion = signal.suggestions.find(
    (s) => s.kind === SUGGESTION_KIND.PROMOTE_TO_WORKSPACE,
  );
  if (work) {
    const fixed = work.kind === SUGGESTION_KIND.CREATE_DEADLINE;
    const dueDate = chosen ?? work.dueAt?.slice(0, 10);
    return (
      <Button
        disabled={actions.busy}
        disabledReason={t("common.loading")}
        onClick={() =>
          detached(
            actions.accept({
              suggestionKind: work.kind,
              ...(!fixed && dueDate ? { dueDate } : {}),
            }),
            "inbox.accept",
          )
        }
      >
        {t("common.accept")}
      </Button>
    );
  }
  if (!promotion) {
    return null;
  }
  return (
    <Button
      disabled={actions.busy}
      disabledReason={t("common.loading")}
      onClick={(event) =>
        createMatter({
          opener: event.currentTarget,
          onCreated: async (workspaceId) => {
            await actions.accept({
              suggestionKind: promotion.kind,
              result: { type: "workspace", workspaceId },
            });
          },
        })
      }
    >
      {t(SUGGESTION_LABEL_KEY[promotion.kind])}
    </Button>
  );
};
