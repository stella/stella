import { useId } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  INBOX_ITEM_TYPE,
  INBOX_LIST,
  INBOX_REASON,
} from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";
import { SUGGESTION_KIND } from "@stll/api-contract/signals";
import { Skeleton } from "@stll/ui/skeleton";

import {
  discardTabDraft,
  updateTabDraft,
  useTabDrafts,
} from "@/components/inspector/tab-drafts";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { DatePickerPopover } from "@/components/workspaces/tasks/task-metadata";
import {
  agendaItemTabId,
  keepDueDate,
} from "@/features/inbox/agenda-tab.logic";
import type { AgendaItemRef } from "@/features/inbox/agenda-tab.logic";
import { ItemActions } from "@/features/inbox/components/item-actions";
import type {
  ItemProps,
  TaskViewState,
} from "@/features/inbox/components/item-actions";
import { ItemDay, ItemReason } from "@/features/inbox/components/item-summary";
import { usePermissions } from "@/hooks/use-permissions";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { APIError } from "@/lib/errors/api";
import type { InboxItem, InboxSignalDetail } from "@/lib/inbox/queries";
import { inboxItemOptions } from "@/lib/inbox/queries";
import { useOrganizationToday } from "@/lib/organization/organization-today";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

const FOOTER_CLASS_NAME =
  "flex shrink-0 flex-col gap-3 border-t p-3 empty:hidden";

/** Whether the row says who asked, passed it on or has it now, or when it
 *  returns, and the open view does not. A task names its people itself. */
const saysMoreThanView = (row: InboxItem, list: InboxList) =>
  row.passedOnBy !== null ||
  row.snoozedUntil !== null ||
  (row.type === INBOX_ITEM_TYPE.SIGNAL &&
    ((list === INBOX_LIST.WITH_OTHERS && row.with !== null) ||
      (row.askedBy !== null && row.reason !== INBOX_REASON.NOBODYS)));

type AgendaItemFooterProps = {
  item: AgendaItemRef;
  /** The list the item was opened from. */
  list: InboxList;
  signal?: InboxSignalDetail;
  taskView?: TaskViewState;
};

/**
 * What the reader can do about an Agenda item while it is open. An item that
 * has left its list, answered here or by someone else, asks for nothing more.
 */
export const AgendaItemFooter = ({
  item,
  list,
  signal,
  taskView = "shown",
}: AgendaItemFooterProps) => {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const calendar = useOrganizationToday();
  const query = useQuery(
    inboxItemOptions({
      organizationId: activeOrganizationId,
      userId: id,
      list,
      item,
    }),
  );
  const result = queryView(query);
  useQueryViewError(result, "AgendaItemFooter:item");
  // Deleted, or no longer the reader's to open: the view itself says so.
  if (APIError.is(query.error) && query.error.status === 404) {
    return null;
  }
  if (result.type === "pending") {
    return (
      <div aria-busy="true" className={FOOTER_CLASS_NAME}>
        <Skeleton className="h-9 w-full" />
      </div>
    );
  }
  if (result.type !== "items") {
    return (
      <div className={FOOTER_CLASS_NAME}>
        <QueryViewFeedback view={result} />
      </div>
    );
  }
  const row = result.items.item;
  if (row === null) {
    return null;
  }
  const props = {
    row,
    view: list,
    today: calendar.type === "items" ? calendar.items : null,
  };
  return (
    <div className={FOOTER_CLASS_NAME} data-slot="agenda-item-footer">
      {saysMoreThanView(row, list) && (
        <p className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm">
          <ItemReason {...props} />
          <ItemDay {...props} />
        </p>
      )}
      {signal ? (
        <SignalDecision {...props} signal={signal} />
      ) : (
        <ItemActions {...props} taskView={taskView} />
      )}
    </div>
  );
};

const SignalDecision = ({
  signal,
  ...props
}: ItemProps & { signal: InboxSignalDetail }) => {
  const t = useTranslations();
  const dateId = useId();
  const canResolve = usePermissions({ signal: ["resolve"] });
  const tabId = agendaItemTabId(props.row);
  const chosen = useTabDrafts((drafts) => drafts[tabId]?.dueDate);
  const typedDate = useTabDrafts((drafts) => drafts[tabId]?.typedDate);
  const work = signal.suggestions.find(
    (suggestion) => suggestion.kind === SUGGESTION_KIND.CREATE_TASK,
  );
  const proposed = work?.dueAt?.slice(0, 10) ?? null;
  const date = chosen ?? proposed;
  return (
    <>
      {work && canResolve && props.view === INBOX_LIST.NEEDS_YOU && (
        <div className="flex flex-wrap items-baseline gap-2 text-sm">
          <span id={dateId} className="text-muted-foreground shrink-0">
            {work.dueAt ? t("tasks.dueDate") : t("inbox.personal.optionalDate")}
          </span>
          <DatePickerPopover
            day="organization"
            className="min-w-36 flex-1"
            variant="field"
            yearlessDate="next"
            labelledBy={dateId}
            value={date}
            hideClear={Boolean(work.dueAt)}
            draftText={typedDate}
            onDraftTextChange={(text) =>
              text === null
                ? discardTabDraft(tabId, "typedDate")
                : updateTabDraft(tabId, { typedDate: text })
            }
            onChange={(day) => keepDueDate({ tabId, day, proposed })}
          />
        </div>
      )}
      <ItemActions {...props} signal={signal} chosen={date} />
    </>
  );
};
