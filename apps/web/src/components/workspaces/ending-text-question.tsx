import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import type {
  EndingText,
  TextAuthors,
} from "@stll/api-contract/handler-refusal";

import { QueryViewFeedback } from "@/components/query-view-feedback";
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
};

/** Asks the server, for as long as the deletion's dialog is open. */
export const useEndingText = ({
  workspaceId,
  target,
  question,
}: UseEndingTextOptions): EndingTextView => {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const view = queryView(
    useQuery(
      endingTextOptions({
        organizationId: activeOrganizationId,
        userId: id,
        workspaceId,
        target,
        question,
      }),
    ),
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
