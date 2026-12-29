import type { ReactNode } from "react";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import type { QueryViewFeedbackProps } from "@/components/query-view-feedback";
import type { QueryView } from "@/lib/query-view.logic";

type ComposerQueryResultsProps = {
  views: Readonly<Record<string, QueryView<unknown, unknown>>>;
  feedback?: Readonly<
    Record<
      string,
      Pick<QueryViewFeedbackProps<unknown, unknown>, "message" | "retryLabel">
    >
  >;
  hasItems: boolean;
  empty: ReactNode;
  children: ReactNode;
};

/** Combined reads may show available rows, but only a complete answer is empty. */
export const ComposerQueryResults = ({
  views,
  feedback,
  hasItems,
  empty,
  children,
}: ComposerQueryResultsProps) => (
  <>
    {Object.entries(views).map(([key, view]) => (
      <QueryViewFeedback
        key={key}
        layout="menu"
        view={view}
        {...feedback?.[key]}
      />
    ))}
    {hasItems
      ? children
      : Object.values(views).every(
          (view) =>
            view.type === "empty" ||
            (view.type === "items" && view.refetchError === undefined),
        ) && empty}
  </>
);
