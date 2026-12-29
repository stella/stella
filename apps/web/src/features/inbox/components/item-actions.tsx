import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { INBOX_ITEM_TYPE, INBOX_LIST } from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";
import { SIGNAL_KIND, SUGGESTION_KIND } from "@stll/api-contract/signals";
import { parsePlainDate } from "@stll/time";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

import { DatePickerPopover } from "@/components/date-picker-popover";
import {
  discardTabDraft,
  updateTabDraft,
  useTabDrafts,
} from "@/components/inspector/tab-drafts";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { env } from "@/env";
import { agendaItemTabId } from "@/features/inbox/agenda-tab.logic";
import { DismissPopover } from "@/features/inbox/components/dismiss-popover";
import { SUGGESTION_LABEL_KEY } from "@/features/inbox/signal-presentation";
import { useInboxActions } from "@/features/inbox/use-inbox-actions";
import type { InboxActions } from "@/features/inbox/use-inbox-actions";
import { usePermissions } from "@/hooks/use-permissions";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import type { InboxItem, InboxSignalDetail } from "@/lib/inbox/queries";
import { inboxRecipientOptions } from "@/lib/inbox/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useCreateMatterStore } from "@/lib/workspaces/create-matter-store";

export type ItemProps = {
  row: InboxItem;
  view: InboxList;
  today: string | null;
};

const Recipients = ({
  row,
  pass,
}: Pick<ItemProps, "row"> & { pass: InboxActions["pass"] }) => {
  const t = useTranslations();
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const result = queryView(
    useQuery(inboxRecipientOptions(activeOrganizationId, id, row)),
  );
  useQueryViewError(result, "InboxRecipients:query");
  if (result.type !== "items") {
    return <QueryViewFeedback view={result} />;
  }
  return result.items.people.length === 0 ? (
    <MenuItem disabled>{t("common.noResults")}</MenuItem>
  ) : (
    result.items.people.map((person) => (
      <MenuItem
        key={person.userId}
        onClick={() => detached(pass(person.userId), "inbox.pass")}
      >
        <UserText>{person.name || t("common.unknownUser")}</UserText>
      </MenuItem>
    ))
  );
};

type Props = ItemProps & {
  /** Opens the row's item. Set on a row, which offers one quick action. */
  onOpen?: () => void;
  chosen?: string | null;
  signal?: InboxSignalDetail;
  /** `failed`: the task's own view has nothing to answer with. */
  taskView?: TaskViewState;
};

export type TaskViewState = "shown" | "failed";

const canDeferUntilTomorrow = (
  day: ItemProps["row"]["day"],
  tomorrow: string | undefined,
) => Boolean(tomorrow && (!day || day >= tomorrow));

export const ItemActions = ({
  row,
  today,
  view,
  onOpen,
  chosen,
  signal,
  taskView = "shown",
}: Props) => {
  const t = useTranslations();
  const actions = useInboxActions(row);
  const tabId = agendaItemTabId(row);
  const dismissReason = useTabDrafts((drafts) => drafts[tabId]?.dismissReason);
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
        // The open task asks for this itself, above its fields.
        if (
          !onOpen &&
          taskView === "shown" &&
          env.VITE_FEATURE_GOVERNED_WORKFLOW
        ) {
          return null;
        }
        return primary(
          t("tasks.acknowledge"),
          async () => await actions.acknowledge(workspaceId),
        );
      }
      if (row.taskAction !== "done") {
        return open;
      }
      return primary(
        t("common.done"),
        async () => await actions.task(workspaceId, "done"),
      );
    }
    if (!signal) {
      return open;
    }
    const acceptable = acceptableSuggestion(signal);
    return (
      acceptable && (
        <Accept
          chosen={chosen ?? null}
          suggestion={acceptable}
          actions={actions}
        />
      )
    );
  };
  if (onOpen) {
    return action();
  }
  if (delegated || (deferred && row.snoozedUntil)) {
    return null;
  }
  const waiting = !done && !deferred && !delegated;
  const canDismiss = waiting && !task && canResolve && !hearing;
  const canPutOff = waiting && canDeferUntilTomorrow(row.day, tomorrow);
  const canPassOn =
    waiting && canChange && row.signalKind !== SIGNAL_KIND.LAW_CHANGE;
  const main = action();
  if (!canDismiss && !canPutOff && !canPassOn && main === null) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {canDismiss && (
        <div className="me-auto">
          <DismissPopover
            disabled={actions.busy}
            reason={dismissReason ?? ""}
            onReasonChange={(reason) =>
              reason
                ? updateTabDraft(tabId, { dismissReason: reason })
                : discardTabDraft(tabId, "dismissReason")
            }
            onDismiss={actions.dismiss}
          />
        </div>
      )}

      {canPutOff && (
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
      {canPassOn && (
        <Menu>
          <MenuTrigger
            render={<Button {...pending} size="sm" variant="ghost" />}
          >
            {t("inbox.personal.passOn")}
          </MenuTrigger>
          <MenuPopup>
            <Recipients row={row} pass={actions.pass} />
          </MenuPopup>
        </Menu>
      )}
      {main}
    </div>
  );
};

type SuggestionOf<Kind extends string> = Extract<
  InboxSignalDetail["suggestions"][number],
  { kind: Kind }
>;
type AcceptableSuggestion = SuggestionOf<
  | typeof SUGGESTION_KIND.CREATE_TASK
  | typeof SUGGESTION_KIND.CREATE_DEADLINE
  | typeof SUGGESTION_KIND.PROMOTE_TO_WORKSPACE
>;

/** What accepting the item does: its work, or else a matter to put it in. */
const acceptableSuggestion = ({
  suggestions,
}: InboxSignalDetail): AcceptableSuggestion | null =>
  suggestions.find(
    (suggestion) =>
      suggestion.kind === SUGGESTION_KIND.CREATE_TASK ||
      suggestion.kind === SUGGESTION_KIND.CREATE_DEADLINE,
  ) ??
  suggestions.find(
    (suggestion) => suggestion.kind === SUGGESTION_KIND.PROMOTE_TO_WORKSPACE,
  ) ??
  null;

const Accept = ({
  chosen,
  suggestion,
  actions,
}: {
  chosen: string | null;
  suggestion: AcceptableSuggestion;
  actions: InboxActions;
}) => {
  const t = useTranslations();
  const createMatter = useCreateMatterStore((state) => state.openDialog);

  if (suggestion.kind !== SUGGESTION_KIND.PROMOTE_TO_WORKSPACE) {
    const fixed = suggestion.kind === SUGGESTION_KIND.CREATE_DEADLINE;
    const dueDate = chosen ?? suggestion.dueAt?.slice(0, 10);
    return (
      <Button
        disabled={actions.busy}
        disabledReason={t("common.loading")}
        onClick={() =>
          detached(
            actions.accept({
              suggestionKind: suggestion.kind,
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
  return (
    <Button
      disabled={actions.busy}
      disabledReason={t("common.loading")}
      onClick={(event) =>
        createMatter({
          opener: event.currentTarget,
          onCreated: async (workspaceId) => {
            await actions.accept({
              suggestionKind: suggestion.kind,
              result: { type: "workspace", workspaceId },
            });
          },
        })
      }
    >
      {t(SUGGESTION_LABEL_KEY[suggestion.kind])}
    </Button>
  );
};
