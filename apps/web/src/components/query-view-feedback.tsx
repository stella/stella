import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";

import { detached } from "@/lib/detached";
import type { QueryView } from "@/lib/query-view.logic";

type QueryViewFeedbackProps<TData, TError> = {
  view: QueryView<TData, TError>;
  /** Names what failed ("Templates didn't load."), where the region holds
   *  more than one read; the generic line otherwise. */
  message?: string | undefined;
  /** Retries the step that failed when it is not the read itself (a next
   *  page); the read's own refetch otherwise. */
  onRetry?: (() => Promise<unknown>) | undefined;
};

export const QueryViewFeedback = <TData, TError>({
  message,
  onRetry,
  view,
}: QueryViewFeedbackProps<TData, TError>) => {
  const t = useTranslations();
  switch (view.type) {
    case "pending":
      return (
        <div
          role="status"
          className="text-muted-foreground flex items-center gap-2 text-sm"
        >
          <Loader size="sm" variant="decorative" />
          {t("common.loading")}
        </div>
      );
    case "empty":
      return null;
    case "items":
      if (view.refetchError === undefined) {
        return null;
      }
      break;
    case "error":
      break;
    default:
      view satisfies never;
      return panic("Unhandled query feedback state");
  }
  return (
    // Wraps and shrinks, whatever the container sets: a narrow or
    // single-line column (the sidebar) holds this too, and a row that cannot
    // shrink widens or overflows whatever contains it.
    <div
      role="alert"
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 whitespace-normal"
    >
      <span className="text-destructive min-w-0 text-sm">
        {message ?? t("common.somethingWentWrong")}
      </span>
      <Button
        size="xs"
        variant="ghost"
        onClick={() =>
          detached((onRetry ?? view.retry)(), "query-view-feedback.retry")
        }
      >
        {t("common.retry")}
      </Button>
    </div>
  );
};

/**
 * A read's feedback once it has settled: nothing while it is on its way,
 * where the region's own pending view (placeholder rows, a page's pending
 * phase) already stands in for what it fills, then a failure as
 * `QueryViewFeedback` shows it.
 */
export const SettledQueryViewFeedback = <TData, TError>(
  props: QueryViewFeedbackProps<TData, TError>,
) => (props.view.type === "pending" ? null : <QueryViewFeedback {...props} />);
