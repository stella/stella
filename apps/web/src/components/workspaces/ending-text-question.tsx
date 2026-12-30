import { useRef, useState } from "react";
import type { PropsWithChildren } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import {
  endingTextPeople,
  joinNames,
} from "@stll/api-contract/ending-text-people";
import type {
  EndingText,
  TextAuthors,
} from "@stll/api-contract/handler-refusal";
import { Button } from "@stll/ui/button";

import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { formatListWithMore } from "@/i18n/list-format";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { endingTextOptions } from "@/lib/workspaces/queries/ending-text";
import type { EndingTarget } from "@/lib/workspaces/queries/ending-text";

export type EndingTextView = QueryView<
  { endingText: EndingText | null },
  unknown
>;

type UseEndingTextOptions = {
  workspaceId: string;
  target: EndingTarget;
  question: number;
  /** False while a dialog that stays mounted is closed. */
  enabled?: boolean;
};

/** Asks the server, for as long as the deletion's dialog is open. */
export const useEndingText = ({
  workspaceId,
  target,
  question,
  enabled = true,
}: UseEndingTextOptions): EndingTextView => {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const view = queryView(
    useQuery({
      ...endingTextOptions({
        organizationId: activeOrganizationId,
        userId: id,
        workspaceId,
        target,
        question,
      }),
      enabled,
    }),
    { isEmpty: ({ endingText }) => endingText === null },
  );
  useQueryViewError(view, "EndingText:query");
  return view;
};

/** The question on screen; a failed read is not "nothing there". */
export const shownEndingText = (view: EndingTextView): EndingText | null =>
  view.type === "items" && queryViewError(view) === undefined
    ? view.items.endingText
    : null;

/**
 * Says whose unpublished text a deletion would end and what becomes of it,
 * never what the text says.
 */
export const EndingTextQuestion = ({ view }: { view: EndingTextView }) => {
  const t = useTranslations();
  const authorsOf = useAuthors();
  const text = shownEndingText(view);
  if (text === null) {
    return (
      // The retry's own padding would indent it once it wraps below the words.
      <div className="[&_button]:-ms-2">
        <QueryViewFeedback
          message={t("workspaces.endingText.failed")}
          view={view}
        />
      </div>
    );
  }
  const { documents, kept, keptDays, lost } = text;
  const keptBy = authorsOf(kept);
  const lostBy = authorsOf(lost);
  return (
    <div className="space-y-2 text-sm" role="status">
      {documents > 1 && (
        <p>{t("workspaces.endingText.documents", { count: documents })}</p>
      )}
      {kept.own && (
        <p>{t("workspaces.endingText.keptOwn", { days: keptDays })}</p>
      )}
      {keptBy !== null && (
        <p>{t("workspaces.endingText.kept", { ...keptBy, days: keptDays })}</p>
      )}
      {lost.own && <p>{t("workspaces.endingText.lostOwn")}</p>}
      {lostBy !== null && <p>{t("workspaces.endingText.lost", lostBy)}</p>}
    </div>
  );
};

/**
 * The same before a whole matter goes: all of it ends for good, so one line
 * says whose it is. Stands beside an action that a failed check keeps off.
 */
export const EndingMatterTextQuestion = ({
  view,
}: {
  view: EndingTextView;
}) => {
  const t = useTranslations("workspaces.deleteMatter");
  const text = shownEndingText(view);
  if (queryViewError(view) !== undefined) {
    return (
      <SettledQueryViewFeedback
        message={t("checkFailed")}
        retryVariant="outline"
        view={view}
      />
    );
  }
  return (
    <div className="text-sm empty:hidden" role="status">
      {view.type === "pending" && t("checking")}
      {text !== null && <EndingPeople lost={text.lost} />}
    </div>
  );
};

const EndingPeople = ({ lost }: { lost: TextAuthors }) => {
  const t = useTranslations("workspaces.deleteMatter");
  const [unfolded, setUnfolded] = useState(false);
  const line = useRef<HTMLParagraphElement>(null);
  const people = endingTextPeople(lost, { unfolded });
  if (people === null) {
    return null;
  }
  switch (people.type) {
    case "own":
      return t("own");
    case "unnamed":
      return t("unnamed", { count: people.count });
    case "people": {
      const names = joinNames(
        [
          ...(people.own ? [t("yours")] : []),
          ...people.names.map((name) => isolatedText(name)),
        ],
        (before, name) => t("nextName", { names: before, name }),
      );
      return (
        <p className="wrap-anywhere outline-none" ref={line} tabIndex={-1}>
          {people.more === 0
            ? t("people", { names })
            : t.rich("peopleAndMore", {
                names,
                count: people.more,
                more: (words) => (
                  <MorePeople
                    onUnfold={
                      people.canUnfold
                        ? () => {
                            setUnfolded(true);
                            // The button goes; its reader stays with the names.
                            line.current?.focus();
                          }
                        : undefined
                    }
                  >
                    {words}
                  </MorePeople>
                ),
              })}
        </p>
      );
    }
    default:
      people satisfies never;
      return panic("Unhandled kind of people");
  }
};

/** The people left out; a button while some of them have a name to show. */
const MorePeople = ({
  children,
  onUnfold,
}: PropsWithChildren<{ onUnfold: (() => void) | undefined }>) =>
  onUnfold === undefined ? (
    <span>{children}</span>
  ) : (
    <Button
      aria-expanded={false}
      onClick={onUnfold}
      size="inline"
      variant="link"
    >
      {children}
    </Button>
  );

/** Other people as one phrase with their number, or null for nobody. */
const useAuthors = () => {
  const t = useTranslations();
  const format = useFormatter();
  return ({ names, others }: TextAuthors) => {
    const count = names.length + others;
    if (count === 0) {
      return null;
    }
    return {
      count,
      names: formatListWithMore({
        items: names.map((name) => isolatedText(name)),
        additionalCount: others,
        formatList: (items) => format.list(items),
        formatMore: (more) =>
          names.length === 0
            ? t("workspaces.endingText.unnamed", { count: more })
            : t("workspaces.endingText.more", { count: more }),
      }),
    };
  };
};
